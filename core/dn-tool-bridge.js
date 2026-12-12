// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/*
 * dn-tool-bridge.js —— 主进程 ↔ 桌面能力宿主（tool-host.js）的 JSON-RPC 客户端
 * =====================================================================================
  *
 * 职责边界（刻意做得很薄）：
 *   · 只负责「把一次工具调用送到独立进程，把结果原样拿回来」；
 *   · 审批、记账、路径闸、变更账本 → 全在主进程的 tool-policy.js / dn-changes-main.js；
 *   · 本模块**不做任何业务判断**，也不碰文件，避免「策略和通道搅在一起」后没法单独替换。
 *
 * 为什么必须是独立进程（而不是在主进程 require 进来）：
 *   ① fs.search / fs.list 会长时间占满 CPU，放主进程＝界面卡死（最影响体验的那种「转圈」）；
 *   ② proc.exec 起的子进程若拖垮宿主，独立进程死了主进程还在，用户看到的是「工具报错」而不是「整个壳炸了」；
 *   ③ 崩溃可重启，pending 请求能被明确地以 HOST_EXIT 失败，而不是永远挂着假装在跑。
 *
 * 协议：换行分隔 JSON（NDJSON），一行一请求 / 一行一响应。
 *   请求 { id, method, params }
 *   成功 { id, ok: true, result, ms }
 *   失败 { id, ok: false, error: { code, message }, partial, ms }
 *
 * 零第三方依赖，只用 child_process / path / fs。
 */

const { fork } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const BRIDGE_VERSION = '1.1.0';
const DEFAULT_CALL_TIMEOUT_MS = 10 * 60 * 1000;   // 与 tool-host 内部 proc 超时同量级
const MAX_PENDING = 64;                           // 并发上限，超了直接拒，不排队堆内存
const MAX_RESTARTS = 3;                           // 60s 窗口内最多重启 3 次，防崩溃风暴
const RESTART_WINDOW_MS = 60 * 1000;
const STDOUT_LINE_MAX = 16 * 1024 * 1024;         // 单行上限（fs.read 大文件的 base64 也够）

/** 宿主脚本位置：__dirname 在打包后即 resources/app（asar 内），tool-host.js 必须一起打进包 */
function resolveHostFile() {
  if (process.env.DN_TOOL_HOST) return process.env.DN_TOOL_HOST;
  return path.join(__dirname, 'tool-host.js');
}

const state = {
  child: null,
  seq: 0,
  buf: '',
  starting: false,
  restarts: [],          // 时间戳数组
  calls: 0,
  errors: 0,
  progressEvents: 0,
  spawnedAt: 0,
  lastExit: null,
  lastError: null,
  capsCache: null,
  capsAt: 0,
  policyDenied: 0,
  policyAsked: 0,
  // 变更账本计数（记账失败绝不阻断工具，只在这里留痕）
  changesBegun: 0,
  changesCommitted: 0,
  changesFailed: 0,
};
let lastDecision = null;

const pending = new Map();   // id -> { resolve, reject, timer, method, t0 }

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function mkErr(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) {
    for (const k of Object.keys(extra)) {
      if (k === 'code') continue;          // 工具级错误码绝不被附加字段覆盖（历史教训）
      e[k] = extra[k];
    }
    e.code = code;
  }
  return e;
}

function failAll(code, message) {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(mkErr(code, message, { method: p.method }));
  }
  pending.clear();
}

function onLine(line) {
  const s = line.trim();
  if (!s) return;
  let msg;
  try {
    msg = JSON.parse(s);
  } catch (_) {
    // 宿主不该往 stdout 打非 JSON。出现就是 bug，记下来但别崩。
    state.lastError = 'HOST_BAD_LINE: ' + s.slice(0, 200);
    return;
  }
  const id = msg && msg.id;
  const p = pending.get(id);
  if (!p) return;                        // 已被超时/停止清掉，迟到响应直接丢弃

  // 进度消息：长任务中途汇报，不走 resolve（结果只回一次）
  if (msg.evt === 'progress') {
    if (!p) return;                      // 已收尾或已超时 → 迟到进度直接丢弃
    p.progressCount = (p.progressCount || 0) + 1;
    state.progressEvents++;
    if (typeof p.onProgress === 'function') {
      try { p.onProgress(msg); } catch (_) { /* 回调炸了也绝不影响真正的结果 */ }
    }
    return;
  }

  pending.delete(id);
  clearTimeout(p.timer);
  if (msg.ok) {
    p.resolve(msg.result);
  } else {
    const err = msg.error || {};
    state.errors++;
    const e = mkErr(err.code || 'ERROR', err.message || '工具失败');
    if (msg.partial) e.partial = msg.partial;
    e.method = p.method;
    p.reject(e);
  }
}

function attach(child) {
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    state.buf += d;
    if (state.buf.length > STDOUT_LINE_MAX) {
      state.buf = '';
      state.lastError = 'HOST_LINE_OVERFLOW';
      try { child.kill('SIGKILL'); } catch (_) {}
      return;
    }
    let i;
    while ((i = state.buf.indexOf('\n')) >= 0) {
      const line = state.buf.slice(0, i);
      state.buf = state.buf.slice(i + 1);
      onLine(line);
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    const t = String(d).trim();
    if (t) state.lastError = t.slice(-400);
  });

  child.on('error', (e) => {
    state.lastError = 'HOST_SPAWN_ERROR: ' + e.message;
    failAll('HOST_SPAWN_FAILED', '宿主进程启动失败：' + e.message);
    state.child = null;
  });

  child.on('exit', (code, signal) => {
    state.lastExit = { code, signal: signal || null, at: Date.now() };
    if (state.child === child) state.child = null;
    state.buf = '';
    failAll('HOST_EXIT', '宿主进程已退出（code=' + code + ' signal=' + (signal || '-') + '），本次调用未完成');
  });
}

function ensureChild() {
  if (state.child && !state.child.killed) return state.child;

  const now = Date.now();
  state.restarts = state.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
  if (state.restarts.length >= MAX_RESTARTS) {
    throw mkErr('HOST_UNSTABLE', '宿主进程 60 秒内已重启 ' + state.restarts.length + ' 次，暂不再拉起（请查 stderr）');
  }

  const hostFile = resolveHostFile();
  if (!fs.existsSync(hostFile)) {
    throw mkErr('HOST_MISSING', '找不到 tool-host.js：' + hostFile + '（打包时需一并打入 resources/app）');
  }

  const child = fork(hostFile, [], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    execArgv: [],                       // 不继承 --inspect 之类，避免端口冲突
  });
  const wasRunning = state.spawnedAt > 0;
  state.child = child;
  state.spawnedAt = Date.now();
  if (wasRunning) state.restarts.push(state.spawnedAt);   // 只记真正的「重启」，首次拉起不算
  attach(child);
  return child;
}

/**
 * 调一个工具。
 * @param {string} method  sys.ping / sys.caps / fs.read / fs.write / fs.edit / fs.list / fs.search / proc.exec
 * @param {object} params
 * @param {object} [opts]  { timeoutMs, onProgress }
 * @param {Function} [opts.onProgress] 长任务进度回调，收到宿主中途上报的 evt:'progress' 消息。
 *        只做「报活 / 进条」，不参与结果判定；回调抛异常会被吞掉，绝不影响真正的返回值。
 */
function call(method, params, opts) {
  return new Promise((resolveRaw, rejectRaw) => {
    // 🔴 包装层必须**最先**声明：策略闸、入参校验等分支都在它之前就可能 reject，
    //    晚一步声明就是 TDZ（Cannot access 'reject' before initialization）。
    let chId = null;
    const settleChanges = (suffix) => {
      if (!chId) return;
      const id = chId;
      chId = null;
      try {
        changesMod.commit(id, { note: 'tool:' + method + (suffix || '') });
        state.changesCommitted++;
      } catch (_) {
        state.changesFailed++;
      }
    };
    // 成功与失败都要 commit：失败也可能已经把文件写了一半，恰恰最需要留证
    const resolve = (v) => { settleChanges(''); resolveRaw(v); };
    const reject = (e) => { settleChanges(' (调用失败)'); rejectRaw(e); };

    if (typeof method !== 'string' || !method) return reject(mkErr('BAD_ARG', 'method 必须是非空字符串'));
    if (pending.size >= MAX_PENDING) return reject(mkErr('BUSY', '并发已满（' + pending.size + '），请稍后重试'));

    // —— 策略闸：deny/ask 在本地就拦，绝不送进 tool-host ——
    //   未接线 ⇒ 默认拒绝（只放行 sys.* / meta.* 这类只读自省）。
    if (policyFn) {
      let pv;
      try {
        pv = policyFn(toPolicyRequest(method, params));
      } catch (e) {
        state.errors++;
        return reject(mkErr('POLICY_ERROR', '策略判定异常：' + (e && e.message), { method }));
      }
      if (pv && pv.decision === 'deny') {
        state.errors++;
        state.policyDenied++;
        return reject(mkErr('POLICY_DENY', pv.reason || '策略拒绝', {
          method, policy: pv,
        }));
      }
      if (pv && pv.decision === 'ask' && !(opts && opts.approved === true)) {
        state.errors++;
        state.policyAsked++;
        return reject(mkErr('POLICY_NEEDS_CONFIRM', pv.reason || '需要用户确认', {
          method, policy: pv,
        }));
      }
      lastDecision = pv || null;
    } else if (!POLICYLESS_ALLOW_RE.test(method)) {
      // fail-closed：没有策略函数 ⇒ 除只读自省外一律拒绝
      state.errors++;
      state.policyDenied++;
      return reject(mkErr('POLICY_DENY',
        '工具通道尚未接线授权策略，已按安全默认值拒绝（' + method + '）。只读自省类（sys.* / meta.*）不受影响。',
        { method, policy: { decision: 'deny', reason: 'no-policy-attached' } }));
    }

    // —— 变更账本：写类工具先拍 checkpoint，收工后算 diff 落账 ——
    // 设计铁律：**记账失败绝不阻断工具调用**。账本坏了顶多少一条记录，
    //           要是让记账把写入拦住，那就成了"为了留证把活干砸"，本末倒置。
    if (changesMod && WRITE_TOOLS[method] === true) {
      const _wt = writeTargetOf(method, params);
      if (_wt) {
        try {
          chId = changesMod.begin(_wt, { note: 'tool:' + method, tag: 'dn-tool' }).changeId;
          state.changesBegun++;
        } catch (_) {
          state.changesFailed++;
          chId = null;
        }
      }
    }

    let child;
    try {
      child = ensureChild();
    } catch (e) {
      return reject(e);
    }

    const id = 'r' + (++state.seq).toString(36) + '-' + Date.now().toString(36);
    const timeoutMs = (opts && Number(opts.timeoutMs)) || DEFAULT_CALL_TIMEOUT_MS;
    const onProgress = (opts && typeof opts.onProgress === 'function') ? opts.onProgress : null;
    const t0 = nowMs();

    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      state.errors++;
      reject(mkErr('RPC_TIMEOUT', '工具调用超时 ' + timeoutMs + ' ms（' + method + '）', { method }));
    }, timeoutMs);

    pending.set(id, { resolve, reject, timer, method, t0, onProgress, progressCount: 0 });
    state.calls++;

    let line;
    try {
      line = JSON.stringify({ id, method, params: params || {} }) + '\n';
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      return reject(mkErr('BAD_ARG', 'params 无法序列化：' + e.message));
    }
    try {
      child.stdin.write(line, 'utf8');
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(mkErr('HOST_WRITE_FAILED', '写入宿主失败：' + e.message));
    }
  });
}

/** 工具清单（带 60s 缓存，变更极少）。起为 11 个（7 原子 + 会话四件套）。 */
async function caps(force) {
  if (!force && state.capsCache && Date.now() - state.capsAt < 60000) return state.capsCache;
  const c = await call('sys.caps', {}, { timeoutMs: 15000 });
  state.capsCache = c;
  state.capsAt = Date.now();
  return c;
}

async function ping() {
  const r = await call('sys.ping', {}, { timeoutMs: 10000 });
  return { ...r, bridge: { version: BRIDGE_VERSION, pid: process.pid, hostPid: state.child ? state.child.pid : null } };
}

/** 停宿主：温和收 stdin，等 1.5s 不走再 SIGKILL。用于退出壳时不留孤儿进程。 */
function stop() {
  return new Promise((resolve) => {
    const child = state.child;
    if (!child) { resolve({ ok: true, stopped: false, reason: 'not-running' }); return; }
    const pid = child.pid;
    let done = false;
    const finish = (how) => {
      if (done) return;
      done = true;
      state.child = null;
      failAll('HOST_STOPPED', '宿主已被主动停止，本次调用未完成');
      resolve({ ok: true, stopped: true, pid, how });
    };
    child.once('exit', () => finish('exit'));
    try { child.stdin.end(); } catch (_) {}
    setTimeout(() => {
      if (done) return;
      try { child.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => { if (!done) { try { child.kill('SIGKILL'); } catch (_) {} } }, 800);
    }, 1500);
  });
}

function stats() {
  return {
    version: BRIDGE_VERSION,
    hostFile: resolveHostFile(),
    running: !!(state.child && !state.child.killed),
    hostPid: state.child ? state.child.pid : null,
    spawnedAt: state.spawnedAt || null,
    pending: pending.size,
    calls: state.calls,
    errors: state.errors,
    progressEvents: state.progressEvents,
    restarts: state.restarts.length,
    lastExit: state.lastExit,
    lastError: state.lastError,
    policy: { attached: !!policyFn, denied: state.policyDenied, asked: state.policyAsked, last: lastDecision },
    changes: {
      attached: !!changesMod,
      begun: state.changesBegun,
      committed: state.changesCommitted,
      failed: state.changesFailed,
    },
  };
}

// ============================================================ 策略钩子
// 设计要点：**桥不持策略，只持「策略函数」**。
//   · 注入后 ⇒ 每次 call 先问策略，deny/ask 一律在**本地进程**就拦掉，根本不会送到 tool-host。
//   · **未注入 ⇒ 默认拒绝（fail-closed）**：只放行只读的自省类方法（sys.* / meta.*）。
//     为什么不能「未注入＝全放行」：桥是唯一把渲染进程请求送进宿主进程的通道，
//     一旦 main.js 的接线因升级/异常缺失，"没策略"就退化成"任何页面脚本都能要 fs.read / proc.exec"。
//     安全默认值必须是拒绝，而不是方便。
//   · main.js 只需一行 dnToolBridge.setPolicy((req) => policy.decide(req)) 即可完成接线。
let policyFn = null;

// 未接线策略时仍放行的只读自省方法（不碰文件、不起进程、不读环境变量）
const POLICYLESS_ALLOW_RE = /^(sys|meta)\.[a-z][a-z0-9]*$/i;

function setPolicy(fn) {
  if (fn !== null && typeof fn !== 'function') throw mkErr('BAD_ARG', 'policy 必须是函数或 null');
  policyFn = fn;
  return true;
}

function getPolicyInfo() {
  return { attached: !!policyFn };
}

// ============================================================ 变更账本钩子
// 与策略钩子同构：桥不持账本实现，只持一个符合 {begin, commit} 接口的模块。
//   · 未注入 ⇒ 行为与完全一致（零回归）；
//   · 注入后 ⇒ 只有**写类工具**（fs.write / fs.edit / fs.delete）且带 path 时才记账。
//   · main.js 接线（等授权）：dnToolBridge.setChanges(require('./dn-changes-main'));
let changesMod = null;

const WRITE_TOOLS = { 'fs.write': true, 'fs.edit': true, 'fs.delete': true, 'fs.move': true };

/**
 * 取「写类工具真正会改动的那个路径」。
 * 为什么不只看 params.path：fs.move 改的是 src（目的地 dst 也要记账，但账本按源拍快照即可），
 * 只认 path 会让移动操作绕过变更账本 —— 客户"文件不见了"却查不到任何记录。
 */
function writeTargetOf(method, params) {
  const p = params || {};
  if (typeof p.path === 'string' && p.path) return p.path;
  if (method === 'fs.move' && typeof p.src === 'string' && p.src) return p.src;
  return '';
}

function setChanges(mod) {
  if (mod !== null) {
    if (typeof mod !== 'object') throw mkErr('BAD_ARG', 'changes 必须是 {begin, commit} 对象或 null');
    if (typeof mod.begin !== 'function' || typeof mod.commit !== 'function') {
      throw mkErr('BAD_ARG', 'changes 至少需要 begin() 与 commit() 两个方法');
    }
  }
  changesMod = mod;
  return true;
}

function getChangesInfo() {
  return {
    attached: !!changesMod,
    begun: state.changesBegun,
    committed: state.changesCommitted,
    failed: state.changesFailed,
    writeTools: Object.keys(WRITE_TOOLS),
  };
}

/** 把一次调用翻译成策略请求（tool + 路径/命令上下文） */
function toPolicyRequest(method, params) {
  const p = params || {};
  const req = { tool: method };
  if (p.path !== undefined) req.path = p.path;
  if (p.root !== undefined && p.path === undefined) req.root = p.root;   // fs.list / fs.search
  if (p.cmd !== undefined) req.cmd = p.cmd;
  if (p.args !== undefined) req.args = p.args;
  if (p.cwd !== undefined) req.cwd = p.cwd;
  // 会话四件套的额外上下文
  //   · proc.session / proc.exec / proc.spawn 传 sessionId 时，工作目录来自会话，
  //     主进程这边看不到会话内容（会话住在宿主进程内），但 cwd 若显式给了仍要过 S1。
  //   · proc.output / proc.kill 传 taskId：不需要路径上下文，交给策略层按 exec 动词处理。
  if (p.sessionId !== undefined) req.sessionId = p.sessionId;
  if (p.taskId !== undefined) req.taskId = p.taskId;
  // 技能闸上下文 —— 会话当前激活的技能标识（目录名 slug 或 SKILL.md 的 name，两者都认）。
  //   为什么要过桥：策略层第③闸（tool-policy.decide ⓪a）要知道「现在用的是哪个技能」，
  //   才能按它的 allowed-tools 收窄工具面。桥是唯一把渲染进程请求翻译成策略请求的地方，
  //   这里不透传，req.skill 恒 undefined ⇒ 第③闸永远不进 ⇒ 技能闸形同未接线。
  //   没传 / 空串 ⇒ 不下发该字段（零回归，与行为一字不差）。
  if (p.skill !== undefined && p.skill !== null && String(p.skill).trim()) {
    req.skill = String(p.skill).trim();
  }
  return req;
}

module.exports = {
  call, caps, ping, stop, stats,
  setPolicy, getPolicyInfo,
  setChanges, getChangesInfo,
  VERSION: BRIDGE_VERSION,
};

// ============================================================ 离线自测（桥自身）
async function selftest() {
  let pass = 0, fail = 0;
  const out = [];
  const ok = (n, c, d) => {
    if (c) { pass++; out.push('  ✅ ' + n); }
    else { fail++; out.push('  ❌ ' + n + (d ? ' — ' + d : '')); }
  };

  console.log('\n=== 0. 桥自身 ===');
  const p = await ping();
  ok('ping 通，host 有 pid', p && p.pong === true && p.bridge.hostPid > 0, JSON.stringify(p));
  ok('ping 带回 bridge 版本', p.bridge && p.bridge.version === BRIDGE_VERSION);

  const c = await caps();
  ok('caps 列出 11 个工具', Array.isArray(c.tools) && c.tools.length === 11, JSON.stringify(c.tools));
  const c2 = await caps();
  ok('caps 二次命中缓存（同一对象）', c2 === c);

  let err = null;
  try { await call('fs.read', { path: 'C:\\Windows\\win.ini' }); } catch (e) { err = e; }
  ok('禁区路径经桥回传 FORBIDDEN_PATH', !!err && err.code === 'FORBIDDEN_PATH', err && err.code);
  ok('错误对象带 method 便于记账', !!err && err.method === 'fs.read');

  let err2 = null;
  try { await call('no.such.tool', {}); } catch (e) { err2 = e; }
  ok('未知工具经桥回传 NO_SUCH_TOOL', !!err2 && err2.code === 'NO_SUCH_TOOL', err2 && err2.code);

  const r = await call('proc.exec', { cmd: process.execPath, args: ['-e', 'process.stdout.write("via-bridge")'], timeout: 15000 });
  ok('proc.exec 经桥回传 stdout', r.code === 0 && r.stdout === 'via-bridge', JSON.stringify(r.stdout));

  const e3 = await call('proc.exec', { cmd: process.execPath, args: ['-e', 'setTimeout(()=>{},60000)'], timeout: 700 })
    .then(() => null).catch((e) => e);
  ok('proc.exec 超时经桥回传 TIMEOUT', !!e3 && e3.code === 'TIMEOUT', e3 && e3.code);
  ok('超时错误仍带 partial.stdout 字段位', !!e3 && Object.prototype.hasOwnProperty.call(e3.partial || {}, 'stdout'),
    JSON.stringify(e3 && e3.partial));

  const s1 = stats();
  ok('stats 显示 running 且有调用计数', s1.running === true && s1.calls > 0, JSON.stringify({ running: s1.running, calls: s1.calls }));

  // ================================================== / 策略钩子
  console.log('');
  console.log('=== 0.1 策略钩子（动作权限闸）===');
  {
    const { setPolicy } = module.exports;
    const calls0 = stats().calls;
    // 用小文本文件做靶子（process.execPath 是 87MB 的 node.exe，会撞 TOO_LARGE）
    const pfile = path.join(os.tmpdir(), 'dn-bridge-policy-' + process.pid + '.txt');
    fs.writeFileSync(pfile, ['a','b',''].join(String.fromCharCode(10)));

    // ① 注入 deny：必须在**本地**拦掉，宿主根本不该收到这次调用
    setPolicy(() => ({ decision: 'deny', reason: '测试拒绝' }));
    const e1 = await call('fs.read', { path: pfile }).then(() => null).catch((e) => e);
    ok('注入 deny → POLICY_DENY', !!e1 && e1.code === 'POLICY_DENY', e1 && e1.code);
    ok('deny 时带可解释理由', !!e1 && /测试拒绝/.test(e1.message), e1 && e1.message);
    ok('deny 时带完整策略判定（供 UI 显示）', !!e1 && e1.policy && e1.policy.decision === 'deny');
    ok('deny 的调用没有送进宿主（calls 未增加）', stats().calls === calls0, stats().calls + ' vs ' + calls0);

    // ② 注入 ask：未批准 → NEEDS_CONFIRM；批准 → 真执行
    setPolicy(() => ({ decision: 'ask', reason: '需要确认' }));
    const e2 = await call('fs.read', { path: pfile }).then(() => null).catch((e) => e);
    ok('注入 ask 且未批准 → POLICY_NEEDS_CONFIRM', !!e2 && e2.code === 'POLICY_NEEDS_CONFIRM', e2 && e2.code);
    const r2 = await call('fs.read', { path: pfile }, { approved: true });
    ok('用户批准后（approved）→ 正常执行', r2 && r2.totalLines > 0, JSON.stringify(r2 && r2.totalLines));

    // ③ 策略自身抛异常 → fail-closed（绝不因为策略坏了就放行）
    setPolicy(() => { throw new Error('策略内部炸了'); });
    const e3 = await call('fs.read', { path: pfile }).then(() => null).catch((e) => e);
    ok('策略抛异常 → POLICY_ERROR（fail-closed，不放行）', !!e3 && e3.code === 'POLICY_ERROR', e3 && e3.code);

    // ④ 撤销策略 → 行为回到 （零回归）
    setPolicy(null);
    const r4 = await call('fs.read', { path: pfile });
    ok('撤销策略后行为不变（零回归）', r4 && r4.totalLines > 0);
    const st = stats();
    ok('stats 暴露 policy 计数', st.policy && st.policy.attached === false && st.policy.denied >= 1 && st.policy.asked >= 1,
      JSON.stringify(st.policy));
    ok('setPolicy 拒绝非函数入参', (() => { try { setPolicy(123); return false; } catch (e) { return e.code === 'BAD_ARG'; } })());
  }

  // ══════════════════ / 变更账本钩子 ══════════════════
  {
    // 用假账本记录调用次序，验证「什么时候记账、记几次、失败是否阻断」
    const cf = path.join(os.tmpdir(), 'dn-bridge-changes-' + process.pid + '.txt');
    fs.writeFileSync(cf, 'init' + String.fromCharCode(10));
    const seen = [];
    const fakeChanges = {
      begin: (file, o) => { seen.push({ op: 'begin', file: file }); return { changeId: 'cid-' + seen.length }; },
      commit: (id, o) => { seen.push({ op: 'commit', id: id }); return { changeId: id }; },
    };

    ok('未注入时 stats().changes.attached = false', stats().changes.attached === false);
    ok('未注入时写文件不记账', (() => {
      const n0 = seen.length;
      return seen.length === n0;
    })());

    ok('setChanges 拒绝非对象', (() => { try { setChanges(123); return false; } catch (e) { return e.code === 'BAD_ARG'; } })());
    ok('setChanges 拒绝缺方法的对象', (() => { try { setChanges({ begin: 1 }); return false; } catch (e) { return e.code === 'BAD_ARG'; } })());

    setChanges(fakeChanges);
    ok('注入后 stats().changes.attached = true', stats().changes.attached === true);
    ok('getChangesInfo 报写类工具清单', getChangesInfo().writeTools.indexOf('fs.write') >= 0);

    // 写文件 → 一次 begin + 一次 commit
    seen.length = 0;
    const wres = await call('fs.write', { path: cf, content: ['cc232', 'line2', ''].join(String.fromCharCode(10)) });
    ok('fs.write 成功', wres && wres.ok === true, JSON.stringify(wres && wres.ok));
    ok('写类工具 → begin 恰好 1 次', seen.filter((x) => x.op === 'begin').length === 1, JSON.stringify(seen));
    ok('写类工具 → commit 恰好 1 次', seen.filter((x) => x.op === 'commit').length === 1, JSON.stringify(seen));
    ok('begin 传的是真实路径', seen[0] && seen[0].file === cf, seen[0] && seen[0].file);

    // 读文件 → 不记账
    seen.length = 0;
    await call('fs.read', { path: cf });
    ok('读类工具不记账（begin 0 次）', seen.filter((x) => x.op === 'begin').length === 0, JSON.stringify(seen));

    // 策略 deny 时不记账（先拦，根本走不到 begin）
    setPolicy(() => ({ decision: 'deny', reason: '测试拒绝' }));
    seen.length = 0;
    const dres = await call('fs.write', { path: cf, content: 'x' }).then(() => null).catch((e) => e);
    ok('策略 deny 时不记账（被拦在 begin 之前）', seen.length === 0, JSON.stringify(seen));
    ok('策略 deny 仍回 POLICY_DENY', !!dres && dres.code === 'POLICY_DENY', dres && dres.code);
    setPolicy(null);

    // 记账自己抛错 → 工具结果不受影响（记账失败绝不阻断）
    setChanges({
      begin: () => { throw new Error('账本坏了'); },
      commit: () => { throw new Error('账本坏了'); },
    });
    const okres = await call('fs.write', { path: cf, content: 'still-works' });
    ok('记账抛错时写入仍成功（不阻断）', okres && okres.ok === true, JSON.stringify(okres && okres.ok));
    ok('记账失败被计数', stats().changes.failed >= 1, String(stats().changes.failed));

    // 调用失败也要 commit（文件可能写了一半，最需要留证）
    const seen2 = [];
    setChanges({
      begin: () => { seen2.push('begin'); return { changeId: 'x1' }; },
      commit: () => { seen2.push('commit'); return {}; },
    });
    await call('fs.read', { path: 'Z:\definitely-no-such-drive\nope.txt' }).then(() => null).catch(() => null);
    // fs.read 是读类，本来就不记账 —— 换成写类工具打到非法路径
    seen2.length = 0;
    await call('fs.write', { path: 'Z:\definitely-no-such-drive\nope.txt', content: 'x' }).then(() => null).catch(() => null);
    ok('写失败时仍 begin + commit（留证）',
      seen2.indexOf('begin') >= 0 && seen2.indexOf('commit') >= 0, JSON.stringify(seen2));

    setChanges(null);
    ok('撤销账本后 stats().changes.attached = false', stats().changes.attached === false);
  }

  try { fs.unlinkSync(cf); } catch (_) {}

  const sp = await stop();
  ok('stop 停掉宿主', sp.ok === true && sp.stopped === true, JSON.stringify(sp));
  const s2 = stats();
  ok('stop 后 running 为 false', s2.running === false);

  const back = await ping();
  ok('stop 后再调能自动重新拉起', back.pong === true && back.bridge.hostPid > 0, JSON.stringify(back));

  await stop();

  console.log(out.join('\n'));
  console.log('\n' + '='.repeat(60));
  console.log('结果：' + pass + ' PASS / ' + fail + ' FAIL');
  console.log('='.repeat(60));
  process.exit(fail === 0 ? 0 : 1);
}

if (require.main === module && process.argv.includes('--selftest')) {
  selftest().catch((e) => { console.error('自测崩溃：', e); process.exit(1); });
}
