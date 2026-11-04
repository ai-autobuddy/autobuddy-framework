// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P1/P2 资源管家（2026-08-31）
// 职责：
//   1. 追踪各子系统 webview 渲染进程（按 partition 识别归属）
//   2. 内存水位快照（供底部监控面板展示）
//   3. 崩溃事件记录 + 熔断计数（10 分钟内 >=3 次标记 unhealthy）
//   4. webview 弹窗护栏：guest 的 window.open 一律转系统浏览器，杜绝野 popup
// 参数（用户确认 2026-08-31）：
//   活动上限 10 / 超 6 软回收 / 单进程 800MB 水位 / 熔断阈值 10min 3次
const { app, session, shell } = require('electron');
const path = require('path');

// P4 收敛：熔断判定不再本模块自行维护，统一委托 subsystem-host 的跨宿主崩溃总账（单一决策点）。
// 这里仍保留 registry 追踪 wc/内存，但 crashes 计数与 fused 判定以 subsystem-host 为准。
let _host = null; try { _host = require('./subsystem-host'); } catch (_) { _host = null; }
const fs = require('fs');

// ===== 单一权威源（P3-② 统一注册表，2026-09-20）=====
// 子系统清单以 dist/config/subsystems.json 为准（主壳菜单也从它派生），
// 避免此处手工清单与 JSON 漂移导致新子系统漏注册 partition（熔断失效）。
// 读不到 JSON 时回退到内置保底清单（含历史 20 条 + 后补 3 条）。
const SUB_IDS_FALLBACK = ['welcome', 'ullm', 'upush', 'usv', 'udl', 'u-deepseek', 'uclaw',
  'uhermes', 'u_chatgpt', 'u_claude', 'ai_staff_plaza', 'ugeo', 'ai-drama',
  'aiCustomerService', 'aitoolnav', 'dashboard', 'plugin_system', 'aiedu',
  'aitools', 'guide', 'superskills', 'daren-bd', 'log_viewer'];
function loadSubIds() {
  try {
    const p = path.join(__dirname, 'dist', 'config', 'subsystems.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const ids = (j.subsystems || []).filter((s) => s && s.enabled && s.id).map((s) => String(s.id));
    if (ids.length) return ids;
  } catch (e) { /* 读不到则用保底 */ }
  return SUB_IDS_FALLBACK;
}
const SUB_IDS = loadSubIds();

// 用户参数
const PARAMS = {
  MAX_ACTIVE: 10,          // 活动子系统上限，超过停止新开
  SOFT_LIMIT: 6,           // 超过 6 个软回收最久未使用
  MEM_SOFT_MB: 800,        // 单进程 800MB 水位（软回收线）
  CRASH_WINDOW_MS: 600000, // 熔断观察窗 10 分钟
  CRASH_LIMIT: 3,          // 窗口内崩溃 >=3 次熔断
};

const registry = new Map();   // id -> { wc, crashes: [{ts, reason}] }
const partitionSessions = new Map(); // id -> session 对象（用于 webview 归属识别）
let _log = () => {};

function initResourceManager(log) {
  _log = log || _log;
  // partition session 必须在 app ready 后创建（Electron 43 限制），改为 ready 后初始化
  const doInit = () => {
    for (const id of SUB_IDS) {
      try {
        const s = session.fromPartition('persist:sub-' + id);
        // 关键修复（2026-08-31 第三起事故）：给每个 webview partition session 注入 preload。
        // 之前 preload 只注册在 session.defaultSession，而 webview 用的是独立 partition（persist:sub-<id>），
        // 独立 session 拿不到 defaultSession 的 preload → guest 里没有 dshBridge/clawAPI/hermesAPI 桥，
        // 导致 U-DeepSeek/U-Claw/U-Hermes 等真实本地子系统降级成「演示模式」。
        // 这里给每个 partition 单独注册 preload，恢复真实本地运行。
        try {
          s.registerPreloadScript({
            filePath: path.join(__dirname, 'preload.js'),
            type: 'frame',
          });
        } catch (e) { _log('WARN', `[RM] partition ${id} preload 注入失败: ${e.message}`); }
        partitionSessions.set(id, s);
      }
      catch (e) { _log('WARN', `[RM] partition 创建失败 ${id}: ${e.message}`); }
    }
    _log('INFO', `[RM] 资源管家已启动：${SUB_IDS.length} 个子系统 partition（已注入 preload），上限${PARAMS.MAX_ACTIVE} 软限${PARAMS.SOFT_LIMIT} 水位${PARAMS.MEM_SOFT_MB}MB 熔断${PARAMS.CRASH_LIMIT}次/10min`);
  };
  if (app.isReady()) doInit();
  else app.whenReady().then(doInit).catch((e) => _log('ERROR', `[RM] whenReady init fail: ${e.message}`));

  // 双保险（2026-08-31）：显式给 webview 的 webPreferences 注入 preload。
  // session.registerPreloadScript 对 webview guest 的注入受 sandbox 限制可能不稳定，
  // 这里通过 will-attach-webview 直接给每个 webview 指定 preload 路径，确保 dshBridge/clawAPI/hermesAPI 一定注入。
  app.on('will-attach-webview', (_e, webPreferences, _params) => {
    try {
      if (!webPreferences.preload) {
        webPreferences.preload = path.join(__dirname, 'preload.js');
      }
      // 根因修复（2026-09-05 welcome 反复 killed 老问题）：VM/无独显环境下，
      // webview guest 的渲染进程沙箱不稳定，会被系统以 SIGKILL 终止（reason='killed', exitCode=1）。
      // 对所有子系统 webview 显式关闭沙箱。preload 走 unsandboxed 路径，注入也更稳定。
      webPreferences.sandbox = false;
    } catch (e) { _log('WARN', `[RM] will-attach-webview 配置失败: ${e.message}`); }
  });


  app.on('web-contents-created', (_e, wc) => {
    try {
      if (wc.getType() !== 'webview') return;
      const hit = SUB_IDS.find((id) => partitionSessions.get(id) === wc.session);
      if (!hit) return;
      registry.set(hit, { wc, crashes: registry.get(hit)?.crashes || [] });
      _log('INFO', `[RM] 子系统 webview 已挂载: ${hit} (pid=${wc.getOSProcessId ? wc.getOSProcessId() : '?'})`);

      // 【C.197-b】超级直播 webview 一挂上就预热引擎侧车（不阻塞界面）。
      //   为什么补在这里：子系统实际是 <webview> 挂载路径进来的（本文件），
      //   main.js 的 openSubsystem 在这条链路上不执行 ⇒ 原来放在那儿的预热根本没跑，
      //   客户点「登录」时引擎还没 listen 5056 ⇒ 报「get_token — Failed to fetch」。
      //   （udl-bridge 是 node 模块缓存里的同一实例，重复 start 幂等。）
      if (hit === 'udl') {
        try {
          const udlBridge = require('./udl-bridge');
          Promise.resolve(udlBridge.start({})).then((r) => {
            if (r && r.ok) _log('INFO', `[C.197-b] 超级直播引擎预热就绪 port=${r.port}${r.already ? '（复用）' : ''}`);
            else _log('WARN', `[C.197-b] 引擎预热失败: ${(r && r.msg) || 'unknown'}`);
          }).catch((e) => _log('WARN', `[C.197-b] 引擎预热异常: ${e.message}`));
        } catch (e) { _log('WARN', `[C.197-b] 引擎预热调用失败: ${e.message}`); }
      }

      // 根因侦测：把 guest 生命周期关键事件写进主进程日志（不依赖 stdout，落盘可靠）。
      wc.on('did-start-loading', () => _log('INFO', `[RM] ${hit} did-start-loading`));
      wc.on('did-finish-load', () => _log('INFO', `[RM] ${hit} did-finish-load OK`));
      wc.on('dom-ready', () => _log('INFO', `[RM] ${hit} dom-ready`));
      wc.on('unresponsive', () => _log('ERROR', `[RM] ${hit} unresponsive（渲染进程无响应，疑似死循环/被系统挂起）`));
      wc.on('responsive', () => _log('INFO', `[RM] ${hit} responsive（恢复响应）`));
      wc.on('console-message', (_e, level, message, line, sourceId) => {
        try {
          const msg = (message || '').slice(0, 300);
          // 只记录错误级和告警级，避免刷日志
          if (level >= 2) _log('WARN', `[RM] ${hit} console: ${msg} (${sourceId}:${line})`);
        } catch (_) {}
      });
      wc.on('preload-error', (_e, preloadPath, error) => {
        _log('ERROR', `[RM] ${hit} preload-error: ${preloadPath} -> ${error && error.message ? error.message : error}`);
      });

      wc.on('render-process-gone', (_ev, details) => {
        const reason = details && details.reason;
        // 单一决策点：计数与熔断判定统一走 subsystem-host 跨宿主总账
        if (_host && _host.reportCrash) {
          const r = _host.reportCrash(hit, reason || 'render-process-gone');
          _log('ERROR', `[RM] 子系统 ${hit} 渲染进程退出: ${JSON.stringify(details)}（10min内第${r.crashes}次${r.fused ? '，已熔断' : ''}）`);
          return;
        }
        // 兜底（subsystem-host 未加载时）：本地计数，保持原行为
        const rec = registry.get(hit);
        const now = Date.now();
        if (rec) {
          rec.crashes = rec.crashes.filter((c) => now - c.ts < PARAMS.CRASH_WINDOW_MS);
          rec.crashes.push({ ts: now, reason });
        }
        const n = rec ? rec.crashes.length : 0;
        const fused = n >= PARAMS.CRASH_LIMIT;
        _log('ERROR', `[RM] 子系统 ${hit} 渲染进程退出: ${JSON.stringify(details)}（10min内第${n}次${fused ? '，已熔断' : ''}）`);
      });
      wc.on('did-fail-load', (_ev, code, desc, url) => {
        if (code !== -3) _log('WARN', `[RM] 子系统 ${hit} 加载失败 code=${code} ${desc} ${url}`);
      });
      wc.once('destroyed', () => {
        _log('INFO', `[RM] 子系统 ${hit} 进程已销毁回收`);
        // 不删 registry 的 crashes（熔断记忆要保留），只清 wc
        const rec = registry.get(hit);
        if (rec) rec.wc = null;
      });

      // 弹窗护栏：webview guest 的 window.open 一律转系统浏览器
      wc.setWindowOpenHandler(({ url }) => {
        if (/^https?:/i.test(url || '')) { try { shell.openExternal(url); } catch (_) {} }
        return { action: 'deny' };
      });
    } catch (e) { _log('WARN', `[RM] web-contents-created 处理异常: ${e.message}`); }
  });
}

// 内存快照：[{ id, memoryMB, crashes }]
function getMemSnapshot() {
  const byPid = new Map();
  try {
    for (const m of app.getAppMetrics()) {
      byPid.set(m.pid, (m.memory && m.memory.workingSetSize ? m.memory.workingSetSize : 0) / 1024); // KB -> MB
    }
  } catch (_) {}
  const out = [];
  for (const [id, rec] of registry) {
    const now = Date.now();
    const recent = rec.crashes ? rec.crashes.filter((c) => now - c.ts < PARAMS.CRASH_WINDOW_MS).length : 0;
    if (!rec.wc || rec.wc.isDestroyed()) { out.push({ id, memoryMB: 0, crashes: recent }); continue; }
    const pid = rec.wc.getOSProcessId ? rec.wc.getOSProcessId() : null;
    const mb = pid != null ? byPid.get(pid) : null;
    out.push({ id, memoryMB: mb != null ? Math.round(mb) : 0, crashes: recent });
  }
  return out;
}

function isUnhealthy(id) {
  // 单一决策点：优先查 subsystem-host 跨宿主总账；未加载时回退本地计数
  if (_host && _host.isFused) return _host.isFused(id);
  const rec = registry.get(id);
  if (!rec) return false;
  const now = Date.now();
  return rec.crashes.filter((c) => now - c.ts < PARAMS.CRASH_WINDOW_MS).length >= PARAMS.CRASH_LIMIT;
}

function getParams() { return PARAMS; }

module.exports = { initResourceManager, getMemSnapshot, isUnhealthy, getParams, SUB_IDS };
