// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P3-① 统一 WebView 生命周期管理器（2026-09-20）
// 职责（把原先散落在 main.js 的 4 套宿主实现收编成 1 套）：
//   1. 单实例：同一 id 的宿主只创建一次，重复 ensure 复用（杜绝叠加多份 view）
//   2. 统一挂载/显隐/定位/置顶：attach → setBounds → setVisible → toFront 一步到位
//   3. 崩溃自愈：render-process-gone 自动重载（带 10min 熔断，默认 3 次）
//   4. 挂起看门狗：show 后 8s 仍停在 about:blank 则重发 loadURL（修 WebContentsView 首载挂起）
//   5. 弹窗护栏：guest 的 window.open 默认交系统浏览器；onWindowOpen:'self' 时在同视图内打开
//   6. 导航节流：同站点永不拽回 + 跨站点 N 秒内防抖（扫码登录等一次性跳转场景）
//   7. 可观测：list()/snapshot() 供监控面板与真机体检读取全部宿主状态
//
// 宿主两类：
//   - WebContentsView 宿主（主进程托管的原生视图）：本模块创建或登记（registerView）
//   - <webview> 子系统：由渲染进程创建，主进程侧治理在 resource-manager.js（分区/preload/熔断），
//     二者通过 list() 统一暴露，P3-② 起逐步迁移创建路径。
'use strict';
const { WebContentsView, shell } = require('electron');

// P4-①：崩溃/宿主事件接消息总线（非破坏，多发一条事件供编排/通知消费）
let _eb = null; try { _eb = require('./event-bus'); } catch (_) { _eb = null; }
const _pub = (topic, payload) => { try { if (_eb) _eb.publish(topic, payload, 'subsystem-host'); } catch (_) {} };

let _log = () => {};
let _win = null;                 // 宿主容器（主窗）
// B3（C.801）：统一权限档位表（与 resource-manager 共用）。缺省最严档：
// 沙箱开、无 Node 集成；宿主确需旧能力须在 webview-profiles 显式登记过渡档。
// ensureView 的 opts.webPreferences 仍可显式覆盖（兼容既有调用），但缺省不再是 sandbox:false。
let _wp = null; try { _wp = require('./webview-profiles'); } catch (_) { _wp = null; }

const hosts = new Map();          // id -> rec
const DEFAULT_CRASH_WINDOW = 600000; // 10min
const DEFAULT_CRASH_LIMIT = 3;
const DEFAULT_NAV_THROTTLE = 90 * 1000;

// rec: { id, kind:'view', view, external, attached, visible, meta, url, lastNav:{url,ts}, crashes:[ts], bounds, hangTimer }

function initSubsystemHost(opts) {
  if (opts && opts.log) _log = opts.log;
  if (opts && opts.window) _win = opts.window;
  // 故障现场回调：壳级崩溃时把「这个子系统崩之前最后在报什么」一并带出去。
  // 默认是空函数 —— 不传 onFault 时行为与改动前逐字等价，老调用点零影响。
  if (opts && typeof opts.onFault === 'function') _onFault = opts.onFault;
}
// 故障上报钩子：子系统 id + 起因 + 是否熔断。
let _onFault = () => {};
function _fault(id, why, fused) { try { _onFault(String(id || ''), String(why || ''), !!fused); } catch (_) {} }
function setWindow(win) { _win = win || null; }
function _ok() { return !!(_win && !_win.isDestroyed()); }
function _wcAlive(view) { try { return !!(view && view.webContents && !view.webContents.isDestroyed()); } catch (_) { return false; } }
function _hostOf(u) { try { return new URL(u).host; } catch (_) { return ''; } }

function _attach(rec) {
  if (!_ok() || !rec.view) return false;
  try {
    const cv = _win.contentView;
    if (!cv.children.includes(rec.view)) cv.addChildView(rec.view);
    rec.attached = true;
    return true;
  } catch (e) { _log('WARN', `[HOST] ${rec.id} attach 失败: ${e.message}`); return false; }
}
function _toFront(rec) {
  if (!_ok() || !rec.view || !rec.attached) return;
  try { _win.contentView.removeChildView(rec.view); _win.contentView.addChildView(rec.view); } catch (_) {}
}

function _shouldNav(rec, url, throttleMs) {
  try {
    const cur = rec.view.webContents.getURL();
    if (!cur || cur === 'about:blank') return true;              // 首次/空 → 加载
    if (!url || _hostOf(cur) === _hostOf(url)) return false;     // 同站点/无新址 → 不动（保留平台跳转与登录态）
    const last = rec.lastNav;
    const thr = (typeof throttleMs === 'number') ? throttleMs : DEFAULT_NAV_THROTTLE;
    if (last && last.url === url && Date.now() - last.ts < thr) return false; // 窗口内重复 → 节流
    return true;
  } catch (_) { return false; }
}

function _installHooks(rec, opts) {
  const wc = rec.view.webContents;
  // 弹窗护栏
  try {
    wc.setWindowOpenHandler(({ url }) => {
      if (opts && opts.onWindowOpen === 'self') { try { wc.loadURL(url).catch(() => {}); } catch (_) {} return { action: 'deny' }; }
      if (/^https?:/i.test(url || '')) { try { shell.openExternal(url); } catch (_) {} }
      return { action: 'deny' };
    });
  } catch (_) {}
  // 加载失败救活（-3 = ABORTED 重定向，忽略）
  wc.on('did-fail-load', (_e, code, desc, validated) => {
    if (code === -3) return;
    _log('WARN', `[HOST] ${rec.id} load fail code=${code} ${desc} ${validated || ''}`);
    if (opts && opts.reloadOnFail) {
      const url = rec.url || (opts && opts.url);
      if (url) setTimeout(() => { try { if (!wc.isDestroyed()) wc.loadURL(url).catch(() => {}); } catch (_) {} }, 1500);
    }
  });
  // 崩溃自愈 + 熔断
  wc.on('render-process-gone', (_e, details) => {
    const now = Date.now();
    rec.crashes = (rec.crashes || []).filter((t) => now - t < DEFAULT_CRASH_WINDOW);
    rec.crashes.push(now);
    const n = rec.crashes.length;
    const limit = (opts && opts.crashLimit) || DEFAULT_CRASH_LIMIT;
    const fused = n >= limit;
    _log('ERROR', `[HOST] ${rec.id} 渲染进程退出: ${JSON.stringify(details)}（10min第${n}次${fused ? '，已熔断' : ''}）`);
    _pub('host.crash', { id: rec.id, kind: 'view', reason: details && details.reason, crashes: n, fused });
    // 崩溃瞬间把现场带出去 —— 页面内存随进程一起没了，这是唯一能抢救现场的时刻。
    _fault(rec.id, 'render-process-gone:' + ((details && details.reason) || 'unknown'), fused);
    if (!fused && opts && opts.autoReload !== false) {
      setTimeout(() => {
        try {
          if (wc.isDestroyed()) return;
          const url = rec.url || (opts && opts.url);
          if (url) wc.loadURL(url).catch(() => {}); else wc.reload();
        } catch (_) {}
      }, 1200);
    }
  });
  wc.on('unresponsive', () => {
    _log('ERROR', `[HOST] ${rec.id} unresponsive（渲染进程无响应）`);
    // 无响应往往发生在死循环/大计算，此前的日志就是唯一线索
    _fault(rec.id, 'unresponsive', false);
  });
}

// 登记一个「已在别处创建」的 WebContentsView，纳入统一管理
function registerView(id, view, opts = {}) {
  if (!view) return null;
  const existing = hosts.get(id);
  const attached = _ok() ? _win.contentView.children.includes(view) : false;
  const rec = { id, kind: 'view', view, external: true, attached, visible: false, meta: opts.meta || {}, url: opts.url || null, lastNav: null, crashes: [], bounds: null, hangTimer: null };
  if (!existing) { try { _installHooks(rec, opts); } catch (_) {} }
  hosts.set(id, rec);
  return rec;
}

// 创建/复用 WebContentsView 宿主（单实例）
function ensureView(id, opts = {}) {
  let rec = hosts.get(id);
  if (rec && _wcAlive(rec.view)) return rec;
  const explicit = (opts.webPreferences && typeof opts.webPreferences === 'object') ? opts.webPreferences : null;
  const webPreferences = Object.assign(
    { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: opts.partition || ('persist:host-' + String(id).replace(/[^a-zA-Z0-9_-]/g, '_')) },
    explicit || {}
  );
  // B3：按宿主子系统 id 套权限档位。缺省最严（沙箱开、无 Node 集成、无 preload）；
  // 档位表登记的过渡档才放宽；调用方显式传的 sandbox/nodeIntegration/preload 视为宿主本意，保留并 WARN。
  if (_wp) {
    try {
      const prof = _wp.webviewProfile(id);
      const changed = _wp.applyProfile(webPreferences, prof, null);
      if (explicit) {
        let restored = false;
        if ('sandbox' in explicit && webPreferences.sandbox !== explicit.sandbox) { webPreferences.sandbox = explicit.sandbox; restored = true; }
        if ('nodeIntegration' in explicit && webPreferences.nodeIntegration !== explicit.nodeIntegration) { webPreferences.nodeIntegration = explicit.nodeIntegration; restored = true; }
        if ('preload' in explicit && webPreferences.preload !== explicit.preload) { webPreferences.preload = explicit.preload; restored = true; }
        if (restored) _log('WARN', `[HOST] ${id} 调用方显式覆盖档位（保留宿主本意）`);
      }
      if (webPreferences.sandbox === false) _log('WARN', `[HOST] ${id} WebContentsView 沙箱关闭（过渡档/显式覆盖），非缺省安全配置`);
      if (changed.length) _log('WARN', `[HOST] ${id} 档位调整：${changed.join('、')}`);
    } catch (_) {}
  }
  let view;
  try { view = new WebContentsView({ webPreferences }); }
  catch (e) { _log('ERROR', `[HOST] ${id} WebContentsView 创建失败: ${e.message}`); return null; }
  try { if (opts.background) view.setBackgroundColor(opts.background); } catch (_) {}
  if (opts.disableBackgroundThrottling) { try { view.webContents.setBackgroundThrottling(false); } catch (_) {} }
  rec = { id, kind: 'view', view, external: false, attached: false, visible: false, meta: opts.meta || {}, url: opts.url || null, lastNav: null, crashes: [], bounds: null, hangTimer: null };
  try { _installHooks(rec, opts); } catch (_) {}
  hosts.set(id, rec);
  if (opts.url) { try { view.webContents.loadURL(opts.url).catch(() => {}); } catch (_) {} }
  _log('INFO', `[HOST] ${id} WebContentsView 已创建 (partition=${webPreferences.partition})`);
  return rec;
}

// 显示：attach → setBounds → setVisible(true) → 置顶 → 挂起看门狗
function show(id, bounds, opts = {}) {
  const rec = hosts.get(id);
  if (!rec) return { ok: false, msg: 'no host ' + id };
  if (!_attach(rec)) return { ok: false, msg: 'no window' };
  if (bounds) { try { rec.view.setBounds(bounds); rec.bounds = bounds; } catch (_) {} }
  try { rec.view.setVisible(true); } catch (_) {}
  _toFront(rec);
  rec.visible = true;
  if (rec.url) {
    clearTimeout(rec.hangTimer);
    rec.hangTimer = setTimeout(() => {
      try {
        if (!_wcAlive(rec.view)) return;
        const cur = rec.view.webContents.getURL();
        if (!cur || cur === 'about:blank') { _log('WARN', `[HOST] ${id} hang detected, re-navigating`); rec.view.webContents.loadURL(rec.url).catch(() => {}); }
      } catch (_) {}
    }, opts.hangMs || 8000);
  }
  return { ok: true };
}

function hide(id) { const rec = hosts.get(id); if (rec && rec.view) { try { rec.view.setVisible(false); } catch (_) {} rec.visible = false; } return { ok: true }; }
function hideAll(filter) { for (const [id, rec] of hosts) { if (!filter || filter(id, rec)) { try { rec.view.setVisible(false); } catch (_) {} rec.visible = false; } } return { ok: true }; }
function setBounds(id, bounds) { const rec = hosts.get(id); if (rec && rec.view && bounds) { try { rec.view.setBounds(bounds); rec.bounds = bounds; } catch (_) {} } return { ok: true }; }

// 只读取用出口：拿某个宿主真实活着的 WebContentsView。
// 为什么需要：ai-browse（壳内浏览引擎）要把 AI 的手伸进「用户眼前这一页」，
//   而 `list()` 只吐 id/url/bounds 这些可观测字段，不吐 view 实例 —— 没有 view 就没法操作同一页。
//   只吐「活着的」，视图已销毁一律 null，避免调用方拿到僵尸对象。
function getView(id) { const rec = hosts.get(id); return rec && _wcAlive(rec.view) ? rec.view : null; }
// 主窗只读出口（ai-browse 算内容区 bounds、发气泡用），未 setWindow 或已销毁一律 null
function getWin() { return _ok() ? _win : null; }
function reload(id) { const rec = hosts.get(id); if (rec && _wcAlive(rec.view)) { try { rec.view.webContents.reload(); } catch (_) {} } return { ok: true }; }

function navigate(id, url, opts = {}) {
  const rec = hosts.get(id);
  if (!rec || !url || !_wcAlive(rec.view)) return { ok: false };
  rec.url = url;
  if (_shouldNav(rec, url, opts.throttleMs)) {
    rec.lastNav = { url, ts: Date.now() };
    try { rec.view.webContents.loadURL(url).catch(() => {}); } catch (_) {}
    return { ok: true, navigated: true };
  }
  return { ok: true, navigated: false };
}

function bringToFront(id) { const rec = hosts.get(id); if (rec) _toFront(rec); return { ok: true }; }
function destroy(id) {
  const rec = hosts.get(id);
  if (!rec) return { ok: true };
  clearTimeout(rec.hangTimer);
  try { if (_ok() && rec.view && _win.contentView.children.includes(rec.view)) _win.contentView.removeChildView(rec.view); } catch (_) {}
  try { if (_wcAlive(rec.view)) rec.view.webContents.close(); } catch (_) {}
  hosts.delete(id);
  return { ok: true };
}
// ===== P3-②③④：渲染进程宿主（<webview>/iframe）登记 + 跨宿主崩溃总账 + 焦点互斥 =====
// 渲染进程侧的 <webview>(wvMap) / iframe(pageFrames) 由主壳管理（LRU/自愈已稳定），
// 这里只做「状态登记 + 可观测 + 跨宿主崩溃合并计数」，不接管其创建/销毁（非破坏收编）。

// 登记一个渲染进程侧宿主（kind='webview'|'iframe'），进入统一可观测面
function registerExternal(id, opts = {}) {
  const existing = hosts.get(id);
  const rec = existing || {
    id, kind: opts.kind || 'webview', external: true, rendererManaged: true,
    attached: true, visible: false, meta: opts.meta || {}, url: opts.url || null,
    lastNav: null, crashes: [], bounds: null, hangTimer: null,
  };
  if (opts.meta) rec.meta = Object.assign({}, rec.meta, opts.meta);
  if (opts.url) rec.url = opts.url;
  hosts.set(id, rec);
  return rec;
}
function unregisterExternal(id) {
  const rec = hosts.get(id);
  if (rec && rec.rendererManaged) hosts.delete(id);
}
// 渲染进程上报显隐（焦点互斥的可观测面）；未登记的渲染宿主自动登记（kind 由调用方 meta 给）
function setExternalVisible(id, visible, url, kind) {
  let rec = hosts.get(id);
  if (!rec) rec = registerExternal(id, { kind: kind || 'webview', url });
  rec.visible = !!visible;
  if (url) rec.url = url;
  return { ok: true };
}
// 跨宿主崩溃总账：<webview> 崩溃也进 hosts 的 crashes，与 WebContentsView 合并计数统一熔断
// —— 这里是【唯一】的熔断判定决策点（P4 收敛：resource-manager 不再自行判定，统一查这里）
function reportCrash(id, reason) {
  const rec = hosts.get(id) || registerExternal(id, { kind: 'webview' });
  const now = Date.now();
  rec.crashes = (rec.crashes || []).filter((t) => now - t < DEFAULT_CRASH_WINDOW);
  rec.crashes.push(now);
  const n = rec.crashes.length;
  const fused = n >= DEFAULT_CRASH_LIMIT;
  _log('ERROR', `[HOST] ${id} 崩溃上报（跨宿主总账）：reason=${reason}（10min第${n}次${fused ? '，已熔断' : ''}）`);
  // fused=true = 已达熔断上限（管理器侧兜底策略：渲染进程据此停止自动恢复）
  _pub('host.crash', { id, kind: rec.kind, reason, crashes: n, fused, crossHost: true });
  _fault(id, 'webview-crash:' + (reason || 'unknown'), fused);
  return { ok: true, crashes: n, fused };
}
// 熔断状态查询（单一决策点的读出口）：供 resource-manager / 监控复用同一判定，避免双标准
function isFused(id) {
  const rec = hosts.get(id);
  if (!rec) return false;
  const now = Date.now();
  const n = (rec.crashes || []).filter((t) => now - t < DEFAULT_CRASH_WINDOW).length;
  return n >= DEFAULT_CRASH_LIMIT;
}
function crashCount(id) {
  const rec = hosts.get(id);
  if (!rec) return 0;
  const now = Date.now();
  return (rec.crashes || []).filter((t) => now - t < DEFAULT_CRASH_WINDOW).length;
}
// 焦点互斥：显示某宿主时，隐藏同组的其它可见覆盖层/宿主（管理器侧的 WebContentsView）
function showExclusive(id, filter) {
  let rec = hosts.get(id);
  if (!rec) rec = registerExternal(id, { kind: 'webview' });   // 未登记自动登记，保证互斥语义生效
  for (const [oid, o] of hosts) {
    if (oid === id) continue;
    if (o.rendererManaged) { o.visible = false; continue; }     // 渲染宿主互斥：仅更新可观测面（DOM 由主壳管）
    if (filter && !filter(oid, o)) continue;                    // 只互斥指定组（如覆盖层）
    if (o.visible) { try { o.view && o.view.setVisible(false); } catch (_) {} o.visible = false; }
  }
  rec.visible = true;
  return { ok: true };
}

function status(id) { const rec = hosts.get(id); return rec ? { ok: true, ready: rec.rendererManaged ? true : _wcAlive(rec.view), attached: !!rec.attached, visible: !!rec.visible, url: (rec.rendererManaged ? (rec.url || '') : (_wcAlive(rec.view) ? (rec.view.webContents.getURL() || '') : '')) } : { ok: false, ready: false, attached: false, visible: false }; }
function list() {
  const out = [];
  for (const [id, rec] of hosts) {
    const now = Date.now();
    const recent = (rec.crashes || []).filter((t) => now - t < DEFAULT_CRASH_WINDOW);
    out.push({
      id, kind: rec.kind, external: !!rec.rendererManaged, attached: !!rec.attached, visible: !!rec.visible,
      url: (rec.rendererManaged ? (rec.url || '') : (_wcAlive(rec.view) ? (rec.view.webContents.getURL() || '') : '')),
      crashes: recent.length,
      // 【MON-001 第2批 · 】最近一次异常时间（真机时点，null=窗口内无异常）
      //   为什么加：方案第 6 步「单体详情」要求显示「最近一次异常时间」，而原来只给次数，
      //   次数是窗口内聚合值，看不出「什么时候出的」。这里只读 rec.crashes 里的时间戳，不新增状态。
      lastCrashAt: recent.length ? Math.max.apply(null, recent) : null,
      // 【MON-001 第2批 · 补丁 · 2026-10-31】熔断标志（潜伏 bug 的修复）
      //   为什么必须补：面板的宿主列表来自 p3:hosts → snapshot() → 本函数，而 fused 原先只在
      //   memSnapshot() 里算 —— list() 不吐 fused，面板拿到的 h.fused 恒为 undefined，
      //   于是五态灯里「已熔断（红）」分支永远进不去，崩溃达阈值也只会显示成「黄（异常N次）」；
      //   摘要条的「熔断 N」也因 filter(h => h.fused) 恒空而永远显示 0。
      //   取值走 isFused(id)（P4 收敛后的单一决策点），不在这里另立一套阈值判定。
      fused: isFused(id),
      // 宿主在窗口里占的实际位置（setBounds 时已存在 rec.bounds，原先没吐出来）。
      //   为什么必须吐：WebContentsView 是原生层，CDP 截页面图截不到它，光看截图无法判断有没有越界。
      //   本次「托管的原生视图顶部压住子系统 tab 那一行」就是只能靠这个字段量的 —— y 必须等于
      //   AB_TOP_OFFSET(=32 菜单栏 + 44 顶栏 = 76)，写死 44 就会盖住顶栏。真机体检/监控面板同样用得上。
      bounds: rec.bounds || null,
      meta: rec.meta || {},
    });
  }
  return out;
}
// crashPolicy 一并下发：面板要如实写出「几次/多久内算熔断」，不能让用户猜
function snapshot() { return { count: hosts.size, hosts: list(), crashPolicy: { limit: DEFAULT_CRASH_LIMIT, windowMs: DEFAULT_CRASH_WINDOW } }; }

// 【MON-001 第1批 · · 2026-10-31】宿主内存快照 —— 补上「资源管家空账本」
//   为什么需要：resource-manager.js:171 getMemSnapshot() 遍历的是它自己的 registry（本壳从未往里注册），
//   而真实宿主登记在本模块的 hosts 里 —— 两套册子互不相通，故 rm.snapshot().mem 恒为 []。
//   这里【不合并两套账】（那要改软限/不健康判定/崩溃窗口，风险高），只做「按宿主 OS 进程号取工作集内存」的只读出口。
//   取不到一律给 null，前端显示「—」，绝不补 0 假装有数（用户看到的必须是真值或明确的「取不到」）。
//   注：iframe / <webview> 型宿主由渲染进程托管（rendererManaged），跑在主窗渲染进程里，
//       拿不到独立 pid ⇒ 这两类 memoryMB 为 null 属正常，不代表接口坏。
function memSnapshot() {
  let app = null;
  try { app = require('electron').app; } catch (_) { app = null; }
  const byPidMem = new Map();   // pid -> MB
  const byPidCpu = new Map();   // pid -> %
  let totalMB = 0, mainMB = null, rendererCount = 0;
  try {
    if (app) {
      for (const m of app.getAppMetrics()) {
        const mb = ((m.memory && m.memory.workingSetSize) ? m.memory.workingSetSize : 0) / 1024; // KB -> MB
        totalMB += mb;
        byPidMem.set(m.pid, mb);
        byPidCpu.set(m.pid, (m.cpu && typeof m.cpu.percentCPUUsage === 'number') ? m.cpu.percentCPUUsage : null);
        if (m.type === 'Browser') mainMB = Math.round(mb);
        if (m.type === 'Tab' || m.type === 'renderer') rendererCount++;
      }
    }
  } catch (_) {}
  const out = [];
  for (const [id, rec] of hosts) {
    const recent = (rec.crashes || []).filter((t) => Date.now() - t < DEFAULT_CRASH_WINDOW).length;
    let pid = null, memoryMB = null, cpuPercent = null;
    if (!rec.rendererManaged && _wcAlive(rec.view)) {
      try { pid = rec.view.webContents.getOSProcessId(); } catch (_) { pid = null; }
      if (pid != null) {
        if (byPidMem.has(pid)) memoryMB = Math.round(byPidMem.get(pid));
        if (byPidCpu.has(pid)) cpuPercent = byPidCpu.get(pid);
      }
    }
    out.push({
      id, kind: rec.kind, external: !!rec.rendererManaged, attached: !!rec.attached, visible: !!rec.visible,
      pid, memoryMB, cpuPercent, crashes: recent, fused: isFused(id),
    });
  }
  return { hosts: out, summary: { totalMB: Math.round(totalMB), mainMB, rendererCount, at: Date.now() } };
}

module.exports = {
  initSubsystemHost, setWindow, registerView, ensureView,
  show, hide, hideAll, setBounds, reload, navigate, bringToFront, destroy,
  registerExternal, unregisterExternal, setExternalVisible, reportCrash, showExclusive,
  isFused, crashCount,
  status, list, snapshot, memSnapshot,
  getView, getWin,   // 壳内浏览引擎专用只读出口（见上方注释）
};

// ===== 壳内浏览引擎自举 =====
// 【为什么挂在这里而不是 main.js】
//   main.js 属于核心文件（整文件覆盖会导致壳无法启动），且改动面大
//   （补审批闸「本会话不再问」）。本文件 main.js 早已 require + init，
//   在这里 require 一次 ai-browse 就等于「壳启动时自动带上浏览引擎」，而 main.js 一行不动。
// 【失败不影响宿主】ai-browse 只起一个 127.0.0.1 内部端点（listen(0) 随机端口），
//   任何异常都被吞掉并记账，宿主的挂载/显隐/崩溃自愈能力完全不受影响。
try {
  require('./ai-browse').install({
    list: list,
    getView: getView,
    getWin: getWin,
    ensureView: ensureView,
    show: show,
    hide: hide,
    setBounds: setBounds,
    // 多标签要能「真关掉」—— 只 hide 会把页留在宿主册子里，列表永远显示还在
    destroy: destroy,
    // 用包装函数而不是直接传 _log：_log 会被 initSubsystemHost 替换，传引用会永远指向空函数
    log: (lv, m) => { try { _log(lv, m); } catch (_) {} },
  });
} catch (e) {
  try { _log('WARN', '[HOST] 壳内浏览引擎挂载失败（不影响子系统宿主）: ' + (e && e.message)); } catch (_) {}
}
