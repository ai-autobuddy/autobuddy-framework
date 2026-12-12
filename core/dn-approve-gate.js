// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/* ============================================================================
 * dn-approve-gate.js —— 审批闸内核 v1.0.0
 *
 * 管什么：一次工具调用遇到判「需要确认(ask)」时，
 *   ① 该不该弹窗；② 弹完「仅这次 / 本会话不再问 / 拒绝」怎么算；
 *   ③ 批准后重试一次；④ 关窗、超时、弹窗自身报错，一律按拒绝（fail-closed）。
 *
 * 不干什么（刻意切开，为了能离线全覆盖）：
 *   · 不建窗口、不发 IPC、不 require('electron')；
 *   · 不写策略判定（那是 tool-policy 的事）、不写账本（那是的事）。
 *   ⇒ 所以本模块在纯 Node 里就能跑，30+ 用例不需要起 Electron。
 *
 * 三条铁律
 *   ① **fail-closed**：弹窗关掉 / 超时 / 弹窗自己抛错 ⇒ 一律当「拒绝」。宁可不给，不给错。
 *   ② **只重试一次**：批准后重试恰好一次；若重试又被判 ask，直接报错，绝不进循环
 *      （否则「批准→又 ask→再批准」能把用户锁死在弹窗里）。
 *   ③ **「本会话不再问」精确到「工具 + 目标」**：不是「同类工具全放」。
 *      批了一个路径，不等于把整个 fs.write 放开。
 * ---------------------------------------------------------------------------
 */

const VERSION = '1.0.0';

/** 审批窗口默认等待时长：120s。到点自动拒绝，绝不无限挂着调用方 */
const DEFAULT_TTL_MS = 120000;

/** 本次弹窗的三种结论 */
const VERDICTS = ['once', 'session', 'deny'];

/**
 * 本会话已批准表的容量上限。
 * 为什么要上限：这张表活到进程退出。手机远程审批每换一种说法就是一条新记录，
 *   客户天天用、一天几十条，跑一周能攒出上千条 —— 那是内存泄漏，不是功能。
 *   满了按「最早记的先生效出局」腾位（Map 天然按插入顺序，取第一个删）。
 *   值取 200：远超一般人一天点「不再问」的次数，真到 200 说明他确实在用，不是异常。
 */
const SESSION_CAP = 200;

function mkErr(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra && typeof extra === 'object') {
    for (const k of Object.keys(extra)) { if (k !== 'code') e[k] = extra[k]; }
  }
  e.code = code;
  return e;
}

/* ---------------------------------------------------------------- key 归一化 */
/**
 * 把「工具 + 目标」压成一个稳定的 key。
 * 为什么要归一化：同一个文件，UI 传 C:\A\b.txt、策略传 c:/a/b.txt、
 *   宿主回 C:\A\B.TXT —— 三者是同一个目标，key 必须相同，否则「本会话不再问」形同虚设。
 *   Windows 大小写不敏感 ⇒ 统一小写；分隔符统一 /；去掉尾分隔符与多余的 . / ..
 */
function normTarget(p) {
  if (p === undefined || p === null) return '';
  let s = String(p).trim();
  if (!s) return '';
  s = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  // 折叠 ./ 与 ../
  const abs = s.charAt(0) === '/';
  const outParts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (outParts.length) outParts.pop(); continue; }
    outParts.push(seg);
  }
  s = (abs ? '/' : '') + outParts.join('/');
  // 盘符统一大写再整体小写，等价于「大小写不敏感」
  s = s.replace(/^([a-zA-Z]):/, (_m, d) => d.toUpperCase() + ':');
  s = s.toLowerCase();
  if (s.length > 1 && s.charAt(s.length - 1) === '/') s = s.slice(0, -1);
  return s;
}

/** cmd 只做空白与引号归一，不折叠路径（命令本身要原样对比） */
function normCmd(c) {
  if (c === undefined || c === null) return '';
  return String(c).trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * 一个调用的身份：tool + 目标 + **参数指纹**。
 * 目标优先级：path > root > cmd > cwd（与策略层 toPolicyRequest 的口径一致，别各说各话）
 *
 * 🔴 为什么必须带参数指纹（2026-12-12 修8）：
 *   原来 key = tool + 目标，**完全不含参数**。于是「本会话不再问」记的是：
 *     写文件 D:\报告.md → 已批准
 *   之后同一个路径、同样的 key、但 content 完全不同的写入，会被自动放行 ——
 *   客户批的是「把这个内容写进去」，实际批准的是「今后对这个文件的任何写入」。
 *   content 才是动作的实质，不参与身份判定等于把一次授权放大成无限次。
 * 口径：把「动作性参数」（content/text/append/files/edits/args/env 之类）规范化后取 sha256 前 16 位。
 *   只取动作性参数，不取 path/root/cmd/cwd（它们已在 target 里），否则同一目标反复算哈希。
 *   参数完全没给（undefined）⇒ 退回旧行为（只按目标），保证纯查询类调用不被误伤。
 */
const ACTION_PARAM_KEYS = ['content', 'text', 'append', 'files', 'edits', 'replacements', 'editsList',
  'args', 'argv', 'env', 'input', 'stdin', 'body', 'data', 'patch', 'diff', 'newText', 'oldText'];

function cryptoHash16(s) {
  try {
    // 懒加载：本模块要在纯 Node 里离线跑，但没必要为此在顶部多 require 一个模块
    return require('crypto').createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
  } catch (_) {
    // 极端环境（crypto 不可用）也不放行：退化成「参数长度 + 首尾片段」的弱指纹，仍参与区分
    const t = String(s);
    return 'w' + t.length.toString(36) + ':' + t.slice(0, 8) + ':' + t.slice(-8);
  }
}

/** 动作性参数的稳定指纹（空 ⇒ 返回空串，表示「这次调用没有动作参数」） */
function actionFingerprint(p) {
  const params = p || {};
  const picked = {};
  let any = false;
  for (const k of ACTION_PARAM_KEYS) {
    const v = params[k];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v === '') continue;
    picked[k] = v;
    any = true;
  }
  if (!any) return '';
  let json;
  try { json = JSON.stringify(picked, Object.keys(picked).sort()); }
  catch (_) { json = String(picked); }
  // 路径类参数已进 target；这里把 path 类归一化规则同样用在文本上（换行/空白差异不该改变身份）
  json = json.replace(/\r\n/g, '\n');
  return cryptoHash16(json);
}

function keyOf(method, params) {
  const tool = String(method || '').trim();
  if (!tool) throw mkErr('BAD_ARG', 'method 必须是非空字符串');
  const p = params || {};
  let target = '';
  let kind = 'none';
  if (p.path !== undefined && p.path !== null && p.path !== '') { target = normTarget(p.path); kind = 'path'; }
  else if (p.root !== undefined && p.root !== null && p.root !== '') { target = normTarget(p.root); kind = 'root'; }
  else if (p.cmd !== undefined && p.cmd !== null && p.cmd !== '') { target = normCmd(p.cmd); kind = 'cmd'; }
  else if (p.cwd !== undefined && p.cwd !== null && p.cwd !== '') { target = normTarget(p.cwd); kind = 'cwd'; }
  const fp = actionFingerprint(p);
  return {
    key: tool + '|' + kind + '|' + target + (fp ? '|#' + fp : ''),
    tool, kind, target, fp,
  };
}

/* ------------------------------------------- 远程审批（手机发起 · 电脑拍板）的会话身份 */
/**
 * 补遗留 —— 为什么远程审批原先记不住「本会话不再问」：
 *   闸的会话表按 keyOf(method, params) 存，而手机发来的只有**一段人话**（标题＋动作），
 *   没有 method/params ⇒ 根本没有 key 可存，点完「不再问」下次照样弹窗。
 * 这里给远程请求一个**与本地工具同格式**的身份：tool = 标题、kind 固定 'remote'、target = 动作。
 *   ▪ 沿用 normCmd 归一（去空白差、大小写不敏感）＋ 反斜杠统一成正斜杠
 *     ⇒ 同一句话多打一个空格、或写 C:\tmp 与 c:/tmp，都命中同一条记忆
 *     （这里只是**比字面**，不执行文本，所以折叠分隔符没有副作用）；
 *   ▪ kind 用 'remote' 这个本地策略**永远不会产出**的值 ⇒ 与任何本地「工具+目标」都不撞号，
 *     远程的放行绝不会顺手放开某个本地工具，反过来也一样。
 * ⚠️ 身份只看「标题＋动作」，不看 detail —— 那是描述，不是目标。所以调用方要保证
 *    action 为空时退到 detail（见 main.js），否则「同名不同事」会被当成同一件。
 */
function remoteKeyOf(title, action) {
  const normText = (s) => normCmd(String(s === undefined || s === null ? '' : s).replace(/\\/g, '/'));
  const tool = normText(title) || 'remote';
  const target = normText(action);
  return tool + '|remote|' + target;
}

/** 这个错误是不是「策略要求确认」 */
function isNeedsConfirm(e) {
  return !!(e && e.code === 'POLICY_NEEDS_CONFIRM');
}

/* ---------------------------------------------------------------- 主体 */
class ApproveGate {
  /**
   * @param {object} opts
   *   ask       async ({tool, target, kind, reason, tier, rulePath, ruleIndex, key, timeoutMs})
   *                → 'once' | 'session' | 'deny'    （窗口那头的结论；关窗/超时由调用方转成 'deny'）
   *   ttlMs     单次等待上限，默认 120s
   *   now       注入时钟（测试用）
   *   onEvent   观测回调 (evt) => void，审计/日志用，抛错不影响主流程
   */
  constructor(opts) {
    const o = opts || {};
    if (typeof o.ask !== 'function') throw mkErr('BAD_ARG', 'ask 必须是函数');
    this.ask = o.ask;
    this.ttlMs = Number(o.ttlMs) > 0 ? Number(o.ttlMs) : DEFAULT_TTL_MS;
    this.now = typeof o.now === 'function' ? o.now : Date.now;
    this.onEvent = typeof o.onEvent === 'function' ? o.onEvent : null;

    /** 本会话已批准：key → {at, tool, target} */
    this._session = new Map();
    /** 串行队列：一次只弹一个窗，后来的排前面那个后面（避免一屏弹五个） */
    this._chain = Promise.resolve();
    this._pending = 0;
    this._stats = {
      calls: 0, asked: 0, retried: 0,
      approvedOnce: 0, approvedSession: 0, autoSession: 0, deniedByUser: 0,
      timeouts: 0, askErrors: 0, doubleAsk: 0, nonAskErrors: 0,
    };
  }

  _emit(evt) {
    try { if (this.onEvent) this.onEvent(Object.assign({ at: this.now() }, evt)); } catch (_) { /* 观测失败绝不影响主流程 */ }
  }

  /** 本会话已批准过这个「工具+目标」吗 */
  isSessionAllowed(method, params) {
    const k = keyOf(method, params).key;
    return this._session.has(k);
  }

  /** 按**裸 key** 查本会话是否已批准。
   *  与 isSessionAllowed 的区别：那个按 (method, params) 现算 key，只有本地工具调用有；
   *  手机远程审批只有一段人话，key 由 remoteKeyOf 预先算好，故只能按裸 key 查。 */
  hasSessionKey(key) {
    const k = String(key || '').trim();
    return !!k && this._session.has(k);
  }

  /** 把一条「工具+目标」直接记进本会话（外部入口用，如手机远程审批）。
   *  🔴 走到这里的前置条件只有一个：**电脑前的人**在本机窗口里点了「本会话不再问」。
   *     手机侧无论发什么请求都写不进这张表 —— 手机永远只能发起和看结果。
   *  🔴 表满按最早记录出局，不让它无限长（见 SESSION_CAP）。 */
  rememberSession(key, meta) {
    const k = String(key || '').trim();
    if (!k) return { ok: false, error: 'bad_key' };
    const m = meta || {};
    if (this._session.size >= SESSION_CAP && !this._session.has(k)) {
      const oldest = this._session.keys().next();
      if (!oldest.done) this._session.delete(oldest.value);
    }
    this._session.set(k, {
      at: this.now(),
      tool: String(m.tool || ''),
      target: String(m.target || ''),
      remote: !!m.remote,
    });
    this._stats.approvedSession++;
    this._emit({
      t: 'approved-session', key: k, remote: !!m.remote,
      tool: String(m.tool || ''), target: String(m.target || ''),
    });
    return { ok: true, key: k, size: this._session.size };
  }

  /** 清空本会话已批准（UI 上给一颗「清空」按钮，客户能反悔） */
  resetSession() {
    const n = this._session.size;
    this._session.clear();
    this._emit({ t: 'session-reset', cleared: n });
    return { ok: true, cleared: n };
  }

  /** 当前已批准清单（给 UI 展示：批了哪几个目标） */
  listSession() {
    const out = [];
    for (const [k, v] of this._session) out.push({ key: k, tool: v.tool, target: v.target, at: v.at });
    return out;
  }

  stats() {
    return Object.assign({}, this._stats, {
      sessionAllowed: this._session.size,
      pending: this._pending,
      version: VERSION,
    });
  }

  /** 弹窗串行化：把 ask 包进链上，返回值仍是那三种结论之一 */
  _askSerial(req) {
    const run = this._chain.then(() => this._askOnce(req));
    // 链本身不能因为某一次失败而断掉：无论成败都续上
    this._chain = run.then(() => undefined, () => undefined);
    return run;
  }

  async _askOnce(req) {
    this._pending++;
    try {
      let timer = null;
      // 这里**绝不能** timer.unref()：超时兜底一旦只是"唯一还活着的句柄"，
      // unref 会让事件循环直接空掉、Node 静默退出（exit 0，调用方永远等不到结果），
      // 那就把 fail-closed 变成了 fail-hang。定时器必须保持强引用。
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve('__timeout__'), req.timeoutMs);
      });
      const answered = Promise.resolve()
        .then(() => this.ask(req))
        .then((v) => (v === undefined || v === null ? '__bad__' : v))
        .catch((e) => ({ __err: e }));
      const v = await Promise.race([answered, timeout]);
      clearTimeout(timer);

      if (v === '__timeout__') { this._stats.timeouts++; this._emit({ t: 'timeout', key: req.key }); return 'deny'; }
      if (v && v.__err) { this._stats.askErrors++; this._emit({ t: 'ask-error', key: req.key, message: String(v.__err && v.__err.message) }); return 'deny'; }
      if (VERDICTS.indexOf(v) < 0) {
        // 弹窗回了看不懂的东西 ⇒ 当拒绝（绝不因为"看不懂"就放行）
        this._stats.askErrors++;
        this._emit({ t: 'ask-bad-verdict', key: req.key, got: String(v) });
        return 'deny';
      }
      return v;
    } finally {
      this._pending--;
    }
  }

  /**
   * 跑一次调用（含至多一次审批重试）。
   * @param {function} callFn (method, params, opts) => Promise<result>
   *        opts.approved = true 表示「用户已批准」，桥据此放行 ask
   */
  async exec(callFn, method, params, opts) {
    if (typeof callFn !== 'function') throw mkErr('BAD_ARG', 'callFn 必须是函数');
    const o = opts || {};
    const id = keyOf(method, params);
    this._stats.calls++;

    // ⓪ 本会话已批准 ⇒ 直接带 approved 打，连弹窗都不弹
    if (this._session.has(id.key)) {
      this._stats.autoSession++;
      this._emit({ t: 'auto-session', key: id.key, tool: id.tool, target: id.target });
      return callFn(method, params, Object.assign({}, o.callOpts, { approved: true }));
    }

    // ① 先按原样打
    try {
      return await callFn(method, params, o.callOpts);
    } catch (e) {
      if (!isNeedsConfirm(e)) { this._stats.nonAskErrors++; throw e; }   // 真错误：不弹窗，原样上抛
      this._stats.asked++;

      const pv = (e && e.policy) || {};
      const verdict = await this._askSerial({
        key: id.key, tool: id.tool, target: id.target, kind: id.kind,
        method: String(method),
        reason: pv.reason || (e && e.message) || '需要确认',
        tier: pv.tier || '', rulePath: pv.rulePath || '', ruleIndex: pv.ruleIndex,
        timeoutMs: this.ttlMs,
      });

      // ② 拒绝：不重试、不进白名单，抛一个「用户拒绝」丢给上层
      if (verdict === 'deny') {
        this._stats.deniedByUser++;
        this._emit({ t: 'denied', key: id.key, tool: id.tool, target: id.target });
        throw mkErr('POLICY_DENY_BY_USER',
          '用户拒绝：' + (id.tool || '调用') + (id.target ? ' → ' + id.target : ''),
          { method, target: id.target, policy: pv, userDenied: true });
      }

      // ③ 记住「本会话不再问」（只记这一个「工具+目标」）
      if (verdict === 'session') {
        this._session.set(id.key, { at: this.now(), tool: id.tool, target: id.target });
        this._stats.approvedSession++;
        this._emit({ t: 'approved-session', key: id.key, tool: id.tool, target: id.target });
      } else {
        this._stats.approvedOnce++;
        this._emit({ t: 'approved-once', key: id.key, tool: id.tool, target: id.target });
      }

      // ④ 批准后**只重试一次**。重试还 ask ⇒ 说明 approved 没生效，报错收场，绝不进循环。
      this._stats.retried++;
      try {
        return await callFn(method, params, Object.assign({}, o.callOpts, { approved: true }));
      } catch (e2) {
        if (isNeedsConfirm(e2)) {
          this._stats.doubleAsk++;
          this._emit({ t: 'double-ask', key: id.key });
          throw mkErr('APPROVE_NOT_EFFECTIVE',
            '已批准但策略仍要求确认（approved 未生效，疑似接线错误）：' + (id.tool || ''),
            { method, target: id.target, policy: (e2 && e2.policy) || null });
        }
        throw e2;
      }
    }
  }
}

module.exports = {
  VERSION,
  DEFAULT_TTL_MS,
  SESSION_CAP,
  VERDICTS,
  normTarget,
  normCmd,
  keyOf,
  remoteKeyOf,
  isNeedsConfirm,
  ApproveGate,
  /** 便于单测：工厂 */
  create(opts) { return new ApproveGate(opts); },
};

/* ---------------------------------------------------------------- 离线自测入口 */
if (require.main === module && process.argv.includes('--selftest')) {
  require('./dn-approve-gate.selftest.js').run(module.exports);
}
