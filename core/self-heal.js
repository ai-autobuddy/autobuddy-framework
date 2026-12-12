// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— 卡死自愈
//
// 设计要求（2026-11-02）：
//   ① 壳卡死 / 子系统卡死都要有自愈，卡死多久没恢复就自动重启；
//   ② 重启前先弹 3 秒倒计时提示（「先弹 3 秒倒计时提示再重启」）；
//   ③ 熔断：30 分钟内同一对象最多重启 2 次（沿用原值）；
//   ④ 重启后要能回现场，任务给「继续」按钮，客户点了才重跑（不自动重跑，防重复扣积分/重复推流）。
//
// 与既有能力的分工（不重复造轮子，也不互相打架）：
//   - main.js  setupCrashRecovery：管**崩溃**（render-process-gone，进程没了）→ 1s 重载 ×3 次；
//   - subsystem-host.js          ：管**崩溃**（webview/View 的 render-process-gone）→ 1.2s 重载 + 10min 熔断；
//   - 本文件：只管**卡死**（进程还在、但主线程不动了）→ 三级阶梯 + 30min/2次熔断 + 回现场。
//   三套互不接管对方的信号源，所以不会出现「两条路同时重载」的抖动。
//
// 为什么卡死判定要「双确认」（这是本模块最核心的一个决定，别改）：
//   单靠心跳会误报 —— 窗口最小化 / 失焦 / 系统省电时，Chromium 会把渲染进程的定时器
//   降到 1 次/分钟（background timer throttling），2 秒一次的心跳自然就「断了」，
//   此时页面完全正常，只按心跳判死会天天误重启。所以：
//     第一关 · 心跳超时（12s 没来）→ 只是「疑似」，不动手；
//     第二关 · 主进程亲自敲一次门（executeJavaScript 探针，5s 超时）→ 敲不开才叫真卡死。
//   两关都过才动手，且窗口不可见时整条判断链直接跳过。
//
// 为什么主窗卡死时不能用页面弹提示：
//   渲染进程都卡死了，它自己画不出任何 DOM 浮层。所以倒计时提示用**独立小窗**
//   （主进程自建 BrowserWindow，不依赖被卡住的那个渲染进程）—— 壳卡死了提示照样显示。
'use strict';

const path = require('path');
const fs = require('fs');

// ---------- 阈值（全部集中在这里，改参数只改这一块） ----------
const WATCH_MS = 3000;          // 看门狗巡检周期
const BEAT_TIMEOUT = 12000;     // 心跳超过这么久没来 → 疑似卡死（第一关）
const PROBE_TIMEOUT = 5000;     // 探针超时 → 确认卡死（第二关）
const LEVEL1_WAIT = 15000;      // 第 1 级（重载）观察窗
const LEVEL2_WAIT = 15000;      // 第 2 级（销毁重建）观察窗
const COUNTDOWN_SEC = 3;        // 重启前倒计时（3 秒）
const FUSE_WINDOW = 30 * 60 * 1000; // 熔断窗口 30 分钟
const FUSE_MAX = 2;             // 窗口内最多【重启壳】2 次
const LADDER_MAX = FUSE_MAX + 3; // 阶梯轮次兜底 5 轮：只为防「每 30 秒救一次救到天荒地老」的死循环，
                                 //   不是业务熔断 —— 普通重载/强杀不能被它挡住（见 _ladder 里的两本账说明）

let _log = () => {};
let _app = null;
let _getMainWindow = () => null;
let _dataDir = '';

// 运行态
const state = {
  lastBeat: 0,
  currentPage: '',
  currentUrl: '',
  healing: null,        // 正在自愈的对象 key（同一时刻只救一个，避免连环抢救把机器拖死）
  healCount: 0,
  lastHealAt: null,
  lastReason: '',
  fused: {},            // key -> true
  history: [],          // 最近 30 条
  countdownWin: null,
};
const fuseBook = new Map(); // key -> [ts...]
const tracked = new Set();  // 已挂载监听的 webContents.id

// 本机时间（YYYY-MM-DD HH:mm:ss）。绝对不能用 toISOString()：那是 UTC，
//   会给客户显示成「00:11」而他的表是「08:11」—— 提示条上的时间必须是他自己的表。
function _nowTag() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function _say(level, msg) { try { _log(level, '[HEAL] ' + msg); } catch (_) {} }
function _sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------- 目标对象 ----------
// 'shell' = 主窗；'wc:<id>' = 其它 webContents（webview guest / WebContentsView 宿主）
function _mainWc() {
  const win = _getMainWindow();
  if (!win || win.isDestroyed()) return null;
  try { return win.webContents; } catch (_) { return null; }
}

// ---------- IPC 来源校验 ----------
// 为什么必须有：preload 一旦被挂到子系统页 / 外部网页，任何渲染进程都能调 heal:selftest
//   往主窗注入死循环、或调 heal:take 读回客户现场。把来源收窄到壳自身页面，是这两条路唯一的阀门。
// 只认三类来源：主窗 / 提示条小窗 / 倒计时小窗。其余一律拒。
function _isTrustedSender(e) {
  try {
    const s = e && e.sender;
    if (!s) return false;
    const mwc = _mainWc();
    if (mwc && s === mwc) return true;
    if (_barWin && !_barWin.isDestroyed() && _barWin.webContents && s === _barWin.webContents) return true;
    if (state && state.countdownWin && !state.countdownWin.isDestroyed()
        && state.countdownWin.webContents && s === state.countdownWin.webContents) return true;
    return false;
  } catch (_) { return false; }
}

/** 不通过时统一拒绝并留痕（handler 直接 return，on 只记日志不 return） */
function _denySender(chan, e) {
  let who = 'unknown';
  try { who = (e && e.sender && e.sender.getURL && e.sender.getURL()) || 'unknown'; } catch (_) {}
  _say('WARN', `拒绝 IPC ${chan}：来源不可信（${String(who).slice(0, 120)}）`);
}
function _keyOf(wc) {
  const mwc = _mainWc();
  if (mwc && wc === mwc) return 'shell';
  return 'wc:' + (wc && wc.id);
}
function _labelOf(key) {
  if (key === 'shell') return '主窗口';
  const hit = state.history.find((h) => h.key === key && h.url);
  return (hit && hit.url) ? hit.url : key;
}

// ---------- 熔断 ----------
function _fuseTimes(key) {
  const arr = (fuseBook.get(key) || []).filter((t) => Date.now() - t < FUSE_WINDOW);
  fuseBook.set(key, arr);
  return arr;
}
function _isFused(key) { return _fuseTimes(key).length >= FUSE_MAX; }
// 「重启壳」的次数账本键 —— 与阶梯轮次分开记（见 _ladder 里的两本账说明）
const _kRestart = (k) => '@restart:' + k;
const _kLadder = (k) => '@ladder:' + k;

// 熔断计数必须落盘（2026-11-02 修）：
//   它原来只存在内存 Map 里，而「重启壳」这个动作本身会把进程换掉 ⇒ 计数器跟着一起清零 ⇒
//   30 分钟 2 次的上限永远数不到第 3 次，等于熔断形同虚设（会无限重启）。
//   所以每次记完都写 heal-fuse.json，启动时读回来，只保留窗口内的记录。
function _fuseFile() {
  const base = _dataDir || (() => { try { return _app.getPath('userData'); } catch (_) { return process.cwd(); } })();
  return path.join(base, 'heal-fuse.json');
}
function _loadFuseBook() {
  try {
    const j = JSON.parse(fs.readFileSync(_fuseFile(), 'utf8'));
    Object.keys(j || {}).forEach((k) => {
      const v = j[k];
      if (!Array.isArray(v)) return;
      const keep = v.filter((t) => typeof t === 'number' && Date.now() - t < FUSE_WINDOW);
      if (keep.length) fuseBook.set(k, keep);
    });
    if (fuseBook.size) _say('INFO', '熔断计数已从磁盘恢复：' + [...fuseBook.keys()].join(', '));
  } catch (_) { /* 首次运行/文件坏了都当空账本 */ }
}
function _persistFuseBook() {
  try {
    const o = {};
    fuseBook.forEach((v, k) => { if (v && v.length) o[k] = v; });
    fs.writeFileSync(_fuseFile(), JSON.stringify(o), 'utf8');
  } catch (_) {}
}
// 记一次。返回窗口内的累计次数。
//   注意：fuseBook 里同时存两类键（'@restart:*' 重启账 / '@ladder:*' 阶梯账），
//   语义不同、上限不同，调用方各自判断，不要混用。
function _recordHeal(key) {
  const arr = _fuseTimes(key);
  arr.push(Date.now());
  fuseBook.set(key, arr);
  _persistFuseBook();
  return arr.length;
}

// ---------- 自愈状态落盘（重启回现场用） ----------
function _statePath() {
  const base = _dataDir || (() => { try { return _app.getPath('userData'); } catch (_) { return process.cwd(); } })();
  return path.join(base, 'heal-state.json');
}
function writeHealState(patch) {
  const rec = Object.assign({
    at: Date.now(),
    atText: _nowTag(),
    reason: '',
    key: '',
    page: state.currentPage || '',
    url: state.currentUrl || '',
    // 草稿：由前端在 beat 里顺带上报（输入框里没发出去的字），重启后回填用。
    //   没有就是空字符串 —— 不编造「已保存草稿」。
    draft: '',
    taskHint: '',
  }, patch || {});
  try { fs.writeFileSync(_statePath(), JSON.stringify(rec, null, 2), 'utf8'); } catch (e) { _say('ERROR', '写回现场文件失败: ' + e.message); return null; }
  _say('WARN', `回现场已落盘：page=${rec.page || '-'} reason=${rec.reason || '-'}`);
  return rec;
}
function takeHealState() {
  const p = _statePath();
  try {
    if (!fs.existsSync(p)) return null;
    const raw = fs.readFileSync(p, 'utf8');
    fs.unlinkSync(p); // 只消费一次，避免每次启动都弹「上次异常」
    const obj = JSON.parse(raw);
    // 太老的（>12h）当作历史垃圾，不打扰客户
    if (!obj || !obj.at || (Date.now() - obj.at) > 12 * 3600 * 1000) return null;
    return obj;
  } catch (e) { _say('WARN', '读回现场文件失败: ' + e.message); try { fs.unlinkSync(p); } catch (_) {} return null; }
}

// 状态对象只在这里拼一份：IPC 与模块导出共用，避免两处各写一份、改了这头忘那头
//   （2026-11-02 就因为两处各拼一份，新加的 bar 字段只出现在其中一处，验收时读不到）。
function _statusObject() {
  return {
    ok: true,
    lastBeat: state.lastBeat,
    currentPage: state.currentPage,
    currentUrl: state.currentUrl,
    healCount: state.healCount,
    lastHealAt: state.lastHealAt,
    lastReason: state.lastReason,
    healing: state.healing,
    history: state.history.slice(-10),
    fused: Object.keys(state.fused),
    policy: {
      beatMs: BEAT_TIMEOUT, probeMs: PROBE_TIMEOUT,
      level1Ms: LEVEL1_WAIT, level2Ms: LEVEL2_WAIT,
      fuseMax: FUSE_MAX, fuseWindowMin: FUSE_WINDOW / 60000,
      countdownSec: COUNTDOWN_SEC, ladderMax: LADDER_MAX,
    },
    // 提示条窗口实况（真机验收要能机器核验它真的存在、在哪、多大）
    bar: (() => {
      try {
        if (!_barWin || _barWin.isDestroyed()) return null;
        return { visible: _barWin.isVisible(), bounds: _barWin.getBounds(), ctx: _barCtx };
      } catch (_) { return null; }
    })(),
  };
}

// ---------- 独立倒计时小窗（主窗卡死时唯一能显示的提示） ----------
function _showCountdown(title, detail, onDone) {
  let BrowserWindow = null;
  try { BrowserWindow = require('electron').BrowserWindow; } catch (_) { BrowserWindow = null; }
  if (!BrowserWindow) { try { onDone(); } catch (_) {} return null; }
  let win = null;
  try {
    win = new BrowserWindow({
      width: 440, height: 176, frame: false, resizable: false, movable: true,
      alwaysOnTop: true, skipTaskbar: true, show: false,
      backgroundColor: '#ffffff',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
  } catch (e) { _say('WARN', '倒计时小窗创建失败: ' + e.message); try { onDone(); } catch (_) {} return null; }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;font-family:"Microsoft YaHei",system-ui,sans-serif;background:#fff;color:#1f2328;
      -webkit-user-select:none;user-select:none;border:1px solid #d8dee4;border-radius:8px;box-sizing:border-box}
    .wrap{display:flex;flex-direction:column;justify-content:center;height:100%;padding:16px 18px;box-sizing:border-box}
    .t{font-size:15px;font-weight:600;display:flex;align-items:center;gap:8px}
    .dot{width:9px;height:9px;border-radius:50%;background:#d1242f;flex:0 0 auto}
    .d{font-size:12px;color:#57606a;margin-top:8px;line-height:1.6;word-break:break-all}
    .bar{margin-top:14px;height:4px;background:#eef1f4;border-radius:2px;overflow:hidden}
    .bar i{display:block;height:100%;width:100%;background:#d1242f;transform-origin:left;animation:shrink ${COUNTDOWN_SEC}s linear forwards}
    @keyframes shrink{from{transform:scaleX(1)}to{transform:scaleX(0)}}
    .n{font-size:12px;color:#8b949e;margin-top:8px}
  </style></head><body><div class="wrap">
    <div class="t"><span class="dot"></span><span>${esc(title)}</span></div>
    <div class="d">${esc(detail)}</div>
    <div class="bar"><i></i></div>
    <div class="n">${COUNTDOWN_SEC} 秒后自动重启，重启后会回到原来的页面</div>
  </div></body></html>`;

  try {
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.once('ready-to-show', () => { try { win.show(); } catch (_) {} });
    win.setAlwaysOnTop(true, 'screen-saver');
  } catch (e) { _say('WARN', '倒计时小窗加载失败: ' + e.message); }

  try { state.countdownWin = win; } catch (_) {}
  setTimeout(() => {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) {}
    state.countdownWin = null;
    try { onDone(); } catch (_) {}
  }, COUNTDOWN_SEC * 1000);
  return win;
}

// ---------- 独立提示条小窗（回现场「继续」/ 熔断通知） ----------
// 为什么不能把提示条画在页面 DOM 里（2026-11-02 真机发现「出现了但被页面挡住、顶部露一半」）：
//   壳里的内容区有三种宿主，后两种都是**独立原生层**，恒定盖在所有 HTML 之上，CSS z-index 再高也没用：
//     ① iframe（welcome）      —— 真 DOM，画在页面里能看见；
//     ② <webview>（usv/udl…）  —— guest 视图是原生层，HTML 浮层盖不住；
//     ③ WebContentsView（AI超级员工广场）—— 主进程按 y=44 硬定位的原生视图，更盖不住。
//   所以提示条必须也是「一个窗口」，跟倒计时小窗同一思路：只有窗能盖住窗。
const BAR_H = 52;          // 提示条高度（压在内容区最上沿，不盖顶栏）
let _barWin = null;        // 当前提示条窗口
let _barCtx = null;        // { pageId, kind } —— 按钮点下去要干什么

function _barBounds() {
  const win = _getMainWindow();
  if (!win || win.isDestroyed()) return null;
  let cb = null;
  try { cb = win.getContentBounds(); } catch (_) { cb = null; }
  if (!cb) { try { cb = win.getBounds(); } catch (_) { return null; } }
  if (!cb) return null;
  // 🔴 2026-11-02这里原来写 44，错在「以为内容区从顶栏顶边算起」。
  //   实际主壳内容区从**窗口内容区顶端**算起，上面还压着两层：32px 系统菜单栏 + 44px 业务顶栏，
  //   业务顶栏（带子系统 tab 那一行）的底边在内容区坐标里是 76，不是 44。
  //   写 44 的后果：提示条顶在 44，正好盖住顶栏下半截（和超级员工广场视图越界是同一个错）。
  //   判据：任何贴「内容区最上沿」的层，top 一律取 76 = 32 + 44。
  const top = 76;   // = 32 系统菜单栏 + 44 业务顶栏；提示条正好贴在顶栏下沿、不盖顶栏
  return { x: Math.round(cb.x), y: Math.round(cb.y + top), width: Math.max(320, Math.round(cb.width)), height: BAR_H };
}

function _placeBar() {
  if (!_barWin || _barWin.isDestroyed()) return;
  const b = _barBounds();
  if (!b) return;
  try { _barWin.setBounds(b); } catch (_) {}
}

function _closeNotice() {
  if (_barWin && !_barWin.isDestroyed()) { try { _barWin.destroy(); } catch (_) {} }
  _barWin = null;
  _barCtx = null;
}

function _esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// o = { title, detail, actionText, action, pageId }
function showNotice(o) {
  o = o || {};
  const win = _getMainWindow();
  if (!win || win.isDestroyed()) return { ok: false, msg: 'no main window' };
  let BrowserWindow = null;
  try { BrowserWindow = require('electron').BrowserWindow; } catch (_) { BrowserWindow = null; }
  if (!BrowserWindow) return { ok: false, msg: 'no BrowserWindow' };

  _closeNotice();
  // 兜底也用 76（32 菜单栏 + 44 顶栏）：拿不到窗口 bounds 时至少别压在顶栏上
  const b = _barBounds() || { x: 0, y: 76, width: 900, height: BAR_H };

  // 安全边界说明：这里用 nodeIntegration 只是因为要收按钮点击（内容是我们自己拼的 data: URL，
  //   不联网、不加载任何外部资源）；同时下面把「跳转」和「开新窗」全部禁死，
  //   所以不存在「被页面内容劫持成任意 IPC 发送端」的入口。
  try {
    _barWin = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, show: false, parent: win, alwaysOnTop: false,
      backgroundColor: '#ffffff',
      webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false, spellcheck: false, devTools: false },
    });
  } catch (e) { _say('WARN', '提示条窗口创建失败: ' + e.message); _barWin = null; return { ok: false, msg: e.message }; }

  _barCtx = { pageId: String(o.pageId || ''), kind: String(o.action || 'continue') };

  try { _barWin.setMenu(null); } catch (_) {}
  try { _barWin.webContents.on('will-navigate', (e) => e.preventDefault()); } catch (_) {}
  try { if (_barWin.webContents.setWindowOpenHandler) _barWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch (_) {}

  const title = _esc(o.title || '提示');
  const detail = _esc(o.detail || '');
  const act = _esc(o.actionText || '继续');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;overflow:hidden;font-family:"Microsoft YaHei",system-ui,sans-serif;
      background:#fff;color:#1f2328;-webkit-user-select:none;user-select:none}
    .bar{display:flex;align-items:center;gap:10px;height:100%;padding:0 12px;box-sizing:border-box;
      border-bottom:1px solid #d8dee4;background:linear-gradient(180deg,#f6f9fc,#eef3f8)}
    .ico{flex:0 0 auto;width:18px;height:18px;stroke:#1f6feb;stroke-width:1.6;fill:none;
      stroke-linecap:round;stroke-linejoin:round}
    .main{flex:1 1 auto;min-width:0}
    .t{font-size:13px;font-weight:600;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .d{font-size:11.5px;color:#57606a;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px}
    .acts{flex:0 0 auto;display:flex;gap:8px}
    button{appearance:none;font-family:inherit;font-size:12px;border-radius:6px;padding:5px 12px;cursor:pointer;
      border:1px solid #d0d7de;background:#fff;color:#1f2328;white-space:nowrap}
    button:hover{background:#f3f4f6}
    button.primary{background:#1f883d;border-color:#1a7f37;color:#fff}
    button.primary:hover{background:#1a7f37}
  </style></head><body>
  <div class="bar">
    <svg class="ico" viewBox="0 0 24 24"><path d="M12 8v5"/><circle cx="12" cy="16.2" r=".9" fill="#1f6feb" stroke="none"/><path d="M10.3 3.9 2.6 17.2A2 2 0 0 0 4.3 20.2h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>
    <div class="main"><div class="t">${title}</div><div class="d">${detail}</div></div>
    <div class="acts">
      <button class="primary" onclick="__dnBar('go')">${act}</button>
      <button onclick="__dnBar('close')">关闭</button>
    </div>
  </div>
  <script>
    function __dnBar(a){ try{ require('electron').ipcRenderer.send('heal:bar-action', a); }catch(e){} }
  </script></body></html>`;

  try {
    _barWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    _barWin.once('ready-to-show', () => {
      try { _placeBar(); _barWin.showInactive(); } catch (_) {}   // showInactive：不抢客户正在打字的焦点
    });
  } catch (e) { _say('WARN', '提示条加载失败: ' + e.message); }
  _barWin.on('closed', () => { _barWin = null; });
  return { ok: true };
}

// 主窗动，提示条跟着动；主窗最小化/隐藏时提示条也收起来（否则桌面上会留一条孤儿窗）
function _bindBarTracking() {
  const win = _getMainWindow();
  if (!win || win.isDestroyed()) return;
  const follow = () => _placeBar();
  ['move', 'resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen']
    .forEach((ev) => { try { win.on(ev, follow); } catch (_) {} });
  const hideBar = () => { if (_barWin && !_barWin.isDestroyed()) { try { _barWin.hide(); } catch (_) {} } };
  const showBar = () => { if (_barWin && !_barWin.isDestroyed()) { _placeBar(); try { _barWin.showInactive(); } catch (_) {} } };
  try { win.on('minimize', hideBar); win.on('hide', hideBar); } catch (_) {}
  try { win.on('restore', showBar); win.on('show', showBar); } catch (_) {}
}

// ---------- 重启壳 ----------
function _relaunchShell(reason, detail) {
  _say('ERROR', `准备重启壳：${reason}（30 分钟内壳重启第 ${_fuseTimes(_kRestart('shell')).length} 次，上限 ${FUSE_MAX}）`);
  writeHealState({ reason: reason, key: 'shell', detail: detail || '' });
  state.healCount++;
  state.lastHealAt = Date.now();
  state.lastReason = reason;

  _showCountdown('检测到界面无响应', (detail || reason) + ' · 正在自动重启', () => {
    try {
      // relaunch 会把当前 argv 带过去；--remote-debugging-port 等参数保持
      _app.relaunch({ args: process.argv.slice(1) });
    } catch (e) { _say('ERROR', 'relaunch 失败: ' + e.message); }
    try { _app.quit(); } catch (_) {}
    // 兜底强退：若 before-quit 被某个窗口拦下（卡死场景常见），2.5s 后硬退出
    setTimeout(() => { try { _app.exit(0); } catch (_) {} }, 2500);
  });
}

// ---------- 探针（第二关：主进程亲自敲门） ----------
function _probe(wc) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (ok) => { if (done) return; done = true; resolve(ok); };
    const timer = setTimeout(() => fin(false), PROBE_TIMEOUT);
    try {
      const p = wc.executeJavaScript('(function(){window.__DN_HEAL_PROBE__=Date.now();return window.__DN_HEAL_PROBE__})()', true);
      if (p && typeof p.then === 'function') {
        p.then(() => { clearTimeout(timer); fin(true); }).catch(() => { clearTimeout(timer); fin(false); });
      } else { clearTimeout(timer); fin(true); }
    } catch (_) { clearTimeout(timer); fin(false); }
  });
}

// ---------- 阶梯自愈 ----------
// 返回 true = 已救回；false = 需要继续升级
async function _ladder(wc, key) {
  const isShell = (key === 'shell');
  const label = _labelOf(key);
  const pageToRestore = state.currentPage;

  // 计数分两本账（2026-11-02 真机后修）：
  //   ① 阶梯账（本对象 30 分钟内跑了几轮自愈）—— 只作日志文字 + 防死循环兜底，**不挡重载**；
  //   ② 重启账（只数「重启壳」）—— 「30 分钟内同一对象最多重启 2 次」管的是这一本。
  //   早前两本混成一本，后果是第 3 次卡死时连一次普通重载都被熔断挡掉：明明能救回来却直接不管客户了。
  const attempts = _recordHeal(_kLadder(key));
  if (attempts > LADDER_MAX) {
    _say('ERROR', `${label} 已熔断（30 分钟内已自愈 ${attempts - 1} 次），停止自动恢复，等人工处理`);
    state.fused[key] = true;
    _pubFused(key, label);
    return true; // 视为「已处理完毕，不再升级」
  }
  _say('WARN', `${label} 第 1 级：重载页面（30 分钟内第 ${attempts} 轮自愈）`);
  try { wc.reload(); } catch (e) { _say('WARN', 'reload 抛出: ' + e.message); }
  if (await _observe(wc, LEVEL1_WAIT)) {
    _say('INFO', `${label} 第 1 级救回`);
    if (isShell) _restorePage(pageToRestore);   // 异步补回原页面，不阻塞
    return true;
  }

  // 第 2 级：强杀渲染进程再重载 —— 主窗也走这一级。
  //   为什么必须加：实测「主线程死循环」时 wc.reload() 根本发不下去（渲染进程不接命令），
  //   第 1 级必然失败。以前只能直接重启整个壳（窗口闪一下、BFF 重启、登录态重载），太重。
  //   forcefullyCrashRenderer 是把卡死的渲染进程**杀掉**，主进程与 BFF 完全不受影响，
  //   相当于「只重启界面」——这才是客户要的「重启子系统」该有的粒度。
  _say('WARN', `${label} 第 1 级未救回，第 2 级：强杀渲染进程并重载（不动主进程）`);
  try {
    if (wc && typeof wc.forcefullyCrashRenderer === 'function') wc.forcefullyCrashRenderer();
  } catch (e) { _say('WARN', 'forcefullyCrashRenderer 抛出: ' + e.message); }
  await _sleep(1200);
  try {
    const wc2 = isShell ? _mainWc() : _wcByKey(key);
    if (wc2) wc2.reload();
  } catch (e) { _say('WARN', '第 2 级 reload 抛出: ' + e.message); }
  if (await _observeByKey(key, LEVEL2_WAIT)) {
    _say('INFO', `${label} 第 2 级救回`);
    if (isShell) _restorePage(pageToRestore);   // 异步补回原页面，不阻塞
    return true;
  }
  _say('WARN', `${label} 第 2 级未救回`);

  // 第 2.5 级：仅子系统 —— 让主壳把这个 <webview> 销毁并按原地址重建（观察 8 秒）。
  //   有些子系统卡在自建的 JS 状态里，光重载页面还是回到同一个坏状态，必须整块换掉。
  if (!isShell) {
    if (await _rebuildSub(wc, key)) {
      if (await _observeByKey(key, 8000)) { _say('INFO', `${label} 第 2.5 级（销毁重建）救回`); return true; }
    }
    _say('WARN', `${label} 销毁重建也未救回`);
  }

  // 第 3 级：重启壳（子系统两级没救回也走这里 —— 「自动重启壳和子系统」）
  _escalateToShellRestart(
    isShell ? '主窗口卡死，两级恢复无效' : ('子系统 ' + label + ' 卡死，两级恢复无效'),
    isShell
      ? ('界面无响应超过 ' + Math.round((BEAT_TIMEOUT + PROBE_TIMEOUT + LEVEL1_WAIT) / 1000) + ' 秒')
      : label
  );
  return true;
}

// 第 3 级收口：熔断闸 + 重启壳。阶梯与自检钩子共用这一段，避免两份逻辑走岔。
//   熔断只数「重启壳」这一本账：30 分钟内最多 FUSE_MAX(=2) 次，第 3 次起只提示不再动手。
//   返回 true = 真的重启了；false = 被熔断挡住。
function _escalateToShellRestart(reason, detail) {
  // 先判再记：被挡住的那一次不能也写进账本，否则计数会越滚越大、日志里的「第 N 次」也失真。
  const used = _fuseTimes(_kRestart('shell')).length;
  if (used >= FUSE_MAX) {
    _say('ERROR', `壳 30 分钟内已重启 ${used} 次，超熔断上限（${FUSE_MAX} 次/30 分钟），不再重启`);
    state.fused['shell'] = true;
    _pubFused('shell', '主窗口');
    return false;
  }
  _recordHeal(_kRestart('shell'));
  _relaunchShell(reason, detail);
  return true;
}

// 重载 / 强杀救回后，把客户送回他原来那个页面。
//   为什么必须有：reload 等于重新加载整个 index.html，页面状态归零、直接跳回首页 ——
//   客户正在用的子系统就「消失」了，自愈反而像 bug。这里等页面表就绪后补一次 loadPage。
//   注意：这是「尽力而为」，5xx 毫秒轮询窗口内没成功就算了（不阻塞后续流程、不抛错）。
async function _restorePage(page) {
  const pid = String(page || '');
  if (!pid || pid === 'welcome') return;
  const wc = _mainWc();
  if (!wc) return;
  // 窗口刻意做短（8 次 × 800ms ≈ 6.4 秒）：这段时间足够等主壳首屏兜底跑完并把页面抢回来，
  //   又短到客户来不及在这期间主动切页 —— 所以不需要（也没法可靠地）判断「客户是否已自行切页」：
  //   reload 之后心跳上报的页面本身就会回落到 welcome，拿它当判据会立刻误判成「客户切走了」。
  for (let i = 0; i < 8; i++) {
    await _sleep(800);
    try {
      const ok = await wc.executeJavaScript(
        '(function(){try{var p=' + JSON.stringify(pid) + ';' +
        'if(typeof window.loadPage!=="function")return "no-loadPage";' +
        'window.loadPage(p);return "called"' +
        '}catch(e){return "ERR "+e.message}})()',
        true
      );
      if (ok !== 'called') continue;

      // 自校验：主壳首屏兜底会 loadPage('welcome') 把我们顶回首页（真机踩过）。
      //   判据必须分三种宿主，2026-11-02 真机踩到了第一种写法的坑：
      //     ① webview 型（usv/udl/upush…）→ DOM 元素 id 是 page-<pid>，可见判据 rm-visible/visibility
      //     ② iframe 型（welcome）        → DOM 元素 id 是 frame-<pid>，可见判据 display!=none
      //     ③ view 型（AI超级员工广场 ai_staff_plaza…）→ 原生 WebContentsView，DOM 里【压根没有元素】，
      //        只按容器显隐判会永远拿到空串 ⇒ 自愈成功也报失败、且再也不会重试（这次就是这个 bug）。
      //        view 型唯一可靠判据是 document.title —— loadPage 无条件设 title = page.title + ' - DaNiu-AI'，
      //        被首页兜底顶回来时 title 会变成「首页 - DaNiu-AI」，所以标题能分辨到底停在哪一页。
      const verifyExpr = _verifyPageExpr(pid);
      await _sleep(1500);
      let ok1 = false, ok2 = false;
      try { ok1 = (await wc.executeJavaScript(verifyExpr, true)) === true; } catch (_) { ok1 = false; }
      if (ok1) {
        // 再等 1.5 秒确认一次：首页兜底落在 2~3 秒处，单次采样有可能正好采样在它之前。
        await _sleep(1500);
        try { ok2 = (await wc.executeJavaScript(verifyExpr, true)) === true; } catch (_) { ok2 = false; }
      }
      if (ok1 && ok2) {
        // 顺带把菜单高亮也对上，否则客户看着像还在首页
        try {
          await wc.executeJavaScript(
            '(function(){try{var p=' + JSON.stringify(pid) + ';var a=document.querySelectorAll(".nav-item");' +
            'for(var i=0;i<a.length;i++){a[i].classList.toggle("active",a[i].getAttribute("data-page")===p)}}catch(e){}})()',
            true
          );
        } catch (_) {}
        _say('INFO', '已把客户送回原页面：' + pid);
        return;
      }
    } catch (_) {}
  }
  _say('WARN', '回原页面未成功（页面表未就绪或该页已不可用）：' + pid);
}

// 生成「当前是否真的停在 pid 这一页」的判定表达式（三宿主分别判，见 _restorePage 注释）
function _verifyPageExpr(pid) {
  return '(function(){try{' +
    'var p=' + JSON.stringify(pid) + ';' +
    'var box=document.getElementById("pageContainer");' +
    'if(box){var k=box.children;var shown="";' +
    'for(var i=0;i<k.length;i++){var el=k[i];var tg=(el.tagName||"").toLowerCase();' +
    'if(tg==="webview"){if(el.style.visibility!=="hidden"&&!(el.classList&&el.classList.contains("rm-hidden")))' +
    'shown=String(el.id||"").replace(/^page-/,"");}' +
    'else if(tg==="iframe"){if(el.style.display!=="none")shown=String(el.id||"").replace(/^frame-/,"");}' +
    '}' +
    'if(shown)return shown===p;' +   // 有 DOM 宿主可见 ⇒ 直接按 id 判，不猜
    '}' +
    'var conf=(typeof pages!=="undefined"&&pages)?pages[p]:null;' +   // pages 是模块作用域，不在 window 上
    'if(conf&&conf.view){return String(document.title||"")===String(conf.title||"")+" - DaNiu-AI";}' +
    'return false' +
    '}catch(e){return false}})()';
}

// 观察：等心跳/响应恢复
async function _observe(wc, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await _sleep(1500);
    try { if (!wc || wc.isDestroyed()) return false; } catch (_) { return false; }
    if (await _probe(wc)) return true;
  }
  return false;
}
async function _observeByKey(key, ms) {
  const wc = _wcByKey(key);
  if (!wc) return false;
  return await _observe(wc, ms);
}

// 子系统销毁重建：主壳有 wvMap，只有它知道怎么重建 <webview>
function _wcByKey(key) {
  // 主窗的 key 是 'shell'，不是 'wc:<id>' —— 这里必须单独认，否则观察窗直接拿到 null、
  //   第 2 级会在 1 秒内被误判成「没救回」然后白重启一次整个壳（2026-11-02 真机踩到）。
  if (key === 'shell') return _mainWc();
  const id = Number(String(key).replace('wc:', ''));
  if (!isFinite(id)) return null;
  try {
    const { webContents } = require('electron');
    const all = webContents.getAllWebContents() || [];
    for (const wc of all) { try { if (wc.id === id && !wc.isDestroyed()) return wc; } catch (_) {} }
  } catch (_) {}
  return null;
}
async function _rebuildSub(wc, key) {
  const mainWc = _mainWc();
  if (!mainWc) return false;
  let url = '';
  try { url = wc.getURL() || ''; } catch (_) {}
  if (!url) return false;
  try {
    // 让主壳按 url 找到对应 wvMap 条目：销毁 → loadPage 重建
    const ok = await mainWc.executeJavaScript(
      '(function(){try{return !!(window.__DN_HEAL_REBUILD__ && window.__DN_HEAL_REBUILD__(' + JSON.stringify(url) + '))}catch(e){return false}})()',
      true
    );
    if (ok) { _say('INFO', `${_labelOf(key)} 已由主壳销毁重建`); return true; }
  } catch (e) { _say('WARN', '请主壳重建失败: ' + e.message); }
  // 主壳不配合时的兜底：强行强导航一次
  try { wc.loadURL(url); return true; } catch (_) { return false; }
}

function _pubFused(key, label) {
  const mainWc = _mainWc();
  if (!mainWc) return;
  try { mainWc.send('heal:fused', { key: key, label: label, limit: FUSE_MAX, windowMin: FUSE_WINDOW / 60000 }); } catch (_) {}
}

// ---------- 心跳 ----------
function beat(page, draft) {
  state.lastBeat = Date.now();
  if (page) state.currentPage = String(page);
  if (typeof draft === 'string') state.lastDraft = draft.slice(0, 4000);
  const wc = _mainWc();
  if (wc) { try { state.currentUrl = wc.getURL() || state.currentUrl; } catch (_) {} }
}

// ---------- 看门狗 ----------
let _watchTimer = null;
function _tick() {
  if (state.healing) return;                // 正在救，别叠加
  if (state.countdownWin) return;           // 倒计时中，别重复弹
  const win = _getMainWindow();
  if (!win || win.isDestroyed()) return;
  const mwc = _mainWc();
  if (!mwc) return;

  // 窗口不可见 / 最小化 → 不判（避免后台节流误报）
  let visible = true;
  try { visible = !win.isMinimized() && win.isVisible(); } catch (_) {}
  if (!visible) { state.lastBeat = Date.now(); return; }

  // 页面还在加载时给宽限（首次启动、刚切页面）
  let loading = false;
  try { loading = mwc.isLoading(); } catch (_) {}
  if (loading) { state.lastBeat = Date.now(); return; }

  // 第一关：心跳超时
  if (!state.lastBeat) return;
  const gap = Date.now() - state.lastBeat;
  if (gap < BEAT_TIMEOUT) return;

  // 第二关：亲自敲门（异步，不阻塞 tick）
  state.healing = 'shell';
  _say('WARN', `主窗口 ${Math.round(gap / 1000)} 秒无心跳，发探针确认...`);
  _probe(mwc).then((alive) => {
    if (alive) {
      _say('INFO', '探针有回应 → 判定为定时器被节流，不是卡死，不做任何动作');
      state.lastBeat = Date.now();
      state.healing = null;
      return;
    }
    _say('ERROR', `探针 ${PROBE_TIMEOUT / 1000} 秒无回应 → 确认主窗口卡死`);
    state.history.push({ at: Date.now(), key: 'shell', url: state.currentUrl || '', reason: 'heartbeat+probe' });
    if (state.history.length > 30) state.history.shift();
    Promise.resolve()
      .then(() => _ladder(mwc, 'shell'))
      .catch((e) => _say('ERROR', '自愈流程异常: ' + e.message))
      .then(() => { state.healing = null; state.lastBeat = Date.now(); });
  }).catch(() => { state.healing = null; });
}

// ---------- webContents 监听挂载 ----------
function _hook(wc) {
  if (!wc) return;
  let id = null;
  try { id = wc.id; } catch (_) { return; }
  if (tracked.has(id)) return;
  tracked.add(id);

  // unresponsive：Electron 原生信号（渲染进程 30s 未响应）。这里只当「加强线索」，
  //   不单独据此重启 —— 真正的判定仍走心跳+探针双确认，避免与原生阈值叠加误判。
  try {
    wc.on('unresponsive', () => {
      const key = _keyOf(wc);
      const label = _labelOf(key);
      _say('ERROR', `${label} unresponsive（原生信号：渲染进程无响应）`);
      // 原生已经判定无响应 → 直接进探针，敲不开就按卡死走阶梯
      if (state.healing) return;
      state.healing = key;
      _probe(wc).then((alive) => {
        if (alive) { _say('INFO', `${label} 探针仍有回应，继续观察`); state.healing = null; return; }
        _say('ERROR', `${label} 原生 unresponsive + 探针无回应 → 确认卡死`);
        state.history.push({ at: Date.now(), key: key, url: (() => { try { return wc.getURL() || ''; } catch (_) { return ''; } })(), reason: 'unresponsive+probe' });
        if (state.history.length > 30) state.history.shift();
        Promise.resolve().then(() => _ladder(wc, key))
          .catch((e) => _say('ERROR', '自愈流程异常: ' + e.message))
          .then(() => { state.healing = null; });
      }).catch(() => { state.healing = null; });
    });
    wc.on('responsive', () => { _say('INFO', `${_labelOf(_keyOf(wc))} 已恢复响应`); });
  } catch (_) {}
}

function initSelfHeal(opts) {
  opts = opts || {};
  if (opts.log) _log = opts.log;
  if (opts.app) _app = opts.app;
  if (opts.getMainWindow) _getMainWindow = opts.getMainWindow;
  if (opts.dataDir) _dataDir = opts.dataDir;

  const { app, ipcMain } = require('electron');
  if (!_app) _app = app;

  // 先把上次（可能就在几秒前被重启掉的那次）的熔断计数读回来，否则上限永远数不满
  _loadFuseBook();

  // 所有 webContents（含后续动态创建的 webview guest）统一挂钩
  try {
    app.on('web-contents-created', (_e, wc) => { try { _hook(wc); } catch (_) {} });
    // 启动时已存在的（主窗可能已建）也要补挂
    const list = require('electron').webContents.getAllWebContents() || [];
    list.forEach((wc) => { try { _hook(wc); } catch (_) {} });
  } catch (e) { _say('WARN', 'web-contents-created 挂钩失败: ' + e.message); }

  // IPC：前端心跳 / 查询状态 / 消费回现场 / 手工触发（真机验收用）
  try {
    ipcMain.on('heal:beat', (e, page, draft) => {
      try { if (e.sender === _mainWc()) beat(page, draft); } catch (_) {}
    });
    ipcMain.handle('heal:status', (e) => {
      if (!_isTrustedSender(e)) { _denySender('heal:status', e); return { ok: false, msg: 'forbidden' }; }
      return _statusObject();
    });
    ipcMain.handle('heal:take', (e) => {
      if (!_isTrustedSender(e)) { _denySender('heal:take', e); return null; }
      try { return takeHealState(); } catch (_) { return null; }
    });
    // 真机验收专用：真往主窗里注入一个死循环（只在本机验收用，不对外暴露入口）
    ipcMain.handle('heal:selftest', (e, kind) => {
      if (!_isTrustedSender(e)) { _denySender('heal:selftest', e); return { ok: false, msg: 'forbidden' }; }
      const mwc = _mainWc();
      if (!mwc) return { ok: false, msg: 'no main window' };
      const k = String(kind || 'loop');
      if (k === 'loop') {
        try { mwc.executeJavaScript('setTimeout(function(){while(true){}},10)').catch(() => {}); } catch (_) {}
        return { ok: true, kind: k, note: '已在主窗注入死循环，预期 ' + Math.round((BEAT_TIMEOUT + PROBE_TIMEOUT) / 1000) + ' 秒内判定卡死' };
      }
      // 自检专用：跳过前两级、直接跑第 3 级（倒计时小窗 → 写回现场 → relaunch）。
      //   为什么要留这个口子：主线程死循环必然被第 2 级（强杀渲染进程）救回，真机上无法自然走到第 3 级，
      //   而第 3 级恰恰是「倒计时窗 + relaunch + 回现场」这套最容易出事的组合，必须能单独验。
      //   仅主窗渲染层（壳自己的本地页面）可调，与 loop 同一信任级，不对外暴露任何新攻击面。
      if (k === 'relaunch') {
        // 走与阶梯完全相同的收口函数（含熔断闸），这样自检验的就是产品真实路径
        const fired = _escalateToShellRestart('【自检】手动触发第 3 级', 'selftest');
        return {
          ok: true, kind: k,
          note: fired
            ? ('已触发第 3 级：' + COUNTDOWN_SEC + ' 秒倒计时后重启壳，并回现场')
            : ('已达熔断上限（30 分钟内已重启壳 ' + FUSE_MAX + ' 次），本次不再重启'),
          fired: fired,
        };
      }
      return { ok: false, msg: 'unknown kind' };
    });

    // 提示条：由主进程开独立小窗（DOM 浮层盖不住 webview / WebContentsView，见 _barBounds 注释）
    ipcMain.handle('heal:notice', (e, o) => {
      if (!_isTrustedSender(e)) { _denySender('heal:notice', e); return { ok: false, msg: 'forbidden' }; }
      try { return showNotice(o || {}); } catch (err) { return { ok: false, msg: err.message }; }
    });
    ipcMain.handle('heal:notice-close', (e) => {
      if (!_isTrustedSender(e)) { _denySender('heal:notice-close', e); return { ok: false, msg: 'forbidden' }; }
      _closeNotice(); return { ok: true };
    });
    // 提示条按钮：客户点了才动手（「给继续按钮，客户点了才重跑」）
    ipcMain.on('heal:bar-action', (e, action) => {
      if (!_isTrustedSender(e)) { _denySender('heal:bar-action', e); return; }
      const a = String(action || '');
      const ctx = _barCtx || { pageId: '', kind: '' };
      _say('INFO', `提示条点击：${a}（页面 ${ctx.pageId || '—'}）`);
      _closeNotice();
      const wc = _mainWc();
      if (a === 'close') return;
      if (a === 'go') {
        // 「继续」＝把客户原来那个子系统页面重新挂载一次，让后端在跑的任务重新接上前端
        //   不自动重跑任何产生费用的动作（不重复扣积分、不重复推流）—— 这条是约定：明确要求。
        if (ctx.pageId) { _restorePage(ctx.pageId); }
        else { try { if (wc) wc.reload(); } catch (_) {} }
        return;
      }
      if (a === 'reload') {
        // 熔断提示条用：真重载一次主窗，再补回原来那一页
        const pid = ctx.pageId || state.currentPage || '';
        try { if (wc) wc.reload(); } catch (_) {}
        if (pid) setTimeout(() => { try { _restorePage(pid); } catch (_) {} }, 3000);
        return;
      }
    });
  } catch (e) { _say('ERROR', 'IPC 挂载失败: ' + e.message); }

  // 主窗动，提示条跟着动（窗口位置写死就漂走了）
  try { _bindBarTracking(); } catch (_) {}

  if (_watchTimer) clearInterval(_watchTimer);
  _watchTimer = setInterval(() => { try { _tick(); } catch (e) { _say('WARN', 'tick 异常: ' + e.message); } }, WATCH_MS);

  _say('INFO', `自愈看门狗已启动（心跳 ${BEAT_TIMEOUT}ms 超时 · 探针 ${PROBE_TIMEOUT}ms · 熔断 ${FUSE_MAX}次/${FUSE_WINDOW / 60000}分钟）`);
  return { ok: true };
}

function stopSelfHeal() {
  if (_watchTimer) { clearInterval(_watchTimer); _watchTimer = null; }
  try { if (state.countdownWin && !state.countdownWin.isDestroyed()) state.countdownWin.destroy(); } catch (_) {}
  state.countdownWin = null;
}

module.exports = {
  initSelfHeal, stopSelfHeal,
  writeHealState, takeHealState,
  status: () => _statusObject(),
  policy: { WATCH_MS, BEAT_TIMEOUT, PROBE_TIMEOUT, LEVEL1_WAIT, LEVEL2_WAIT, COUNTDOWN_SEC, FUSE_WINDOW, FUSE_MAX },
};
