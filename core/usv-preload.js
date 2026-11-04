// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// usv-preload.js —— 短视频子系统专用 preload（C.183 P1）
//
// 为什么需要单独一个：
//   子系统在壳内是 <webview partition="persist:sub-usv">，独立分区拿不到全局 preload
//   （壳 index.html:1030 自己写了这条注释）；Electron 43 的 registerPreloadScript(type:'frame')
//   也不注入子页面（main.js:507 实测）。所以只能给这个 webview 单独挂 preload 属性。
//
// 职责边界：
//   · 只暴露短视频真正用到的那批能力，不做「大而全的 $mapi 复刻」
//   · 所有通道统一 usv: 前缀，与壳原有通道隔离，互不污染
//   · 事件订阅（onXxx）**必须同步返回取消函数**——前端 onUnmounted 直接调用它，
//     返回 Promise 或 undefined 都会在切页时报错
//   · 不做任何授权判定。授权/水印/品牌校验全在主进程，页面改不了
const { contextBridge, ipcRenderer } = require('electron');

const inv = (ch, ...args) => ipcRenderer.invoke('usv:' + ch, ...args);

// 订阅：同步返回取消函数
function subscribe(ch, cb) {
  const h = (_e, payload) => { try { if (typeof cb === 'function') cb(payload); } catch (_) {} };
  ipcRenderer.on('usv-evt:' + ch, h);
  return () => { try { ipcRenderer.removeListener('usv-evt:' + ch, h); } catch (_) {} };
}

const api = {
  // ---------- 引擎（真正的本地推理服务） ----------
  server: {
    isSupport: (info) => inv('server.isSupport', info),
    start: (info) => inv('server.start', info),
    stop: (info) => inv('server.stop', info),
    ping: (info) => inv('server.ping', info),
    cancel: (info) => inv('server.cancel', info),
    listGpus: () => inv('server.listGpus'),
    runningServerCount: () => inv('server.runningServerCount'),
    callFunction: (info, fn, params) => inv('server.callFunction', info, fn, params),
    config: (info) => inv('server.config', info),
  },

  // ---------- 本地二进制与命令 ----------
  app: {
    platformName: process.platform,
    platformArch: process.arch,
    spawnBinary: (name, args, opts) => inv('app.spawnBinary', String(name || ''), args || [], opts || {}),
    getResourcesPath: () => inv('app.getResourcesPath'),
    getPreload: () => inv('app.getPreload'),
    openPath: (p) => inv('app.openPath', String(p || '')),
    showItemInFolder: (p) => inv('app.showItemInFolder', String(p || '')),
    quit: () => inv('app.quit'),
    windowHide: () => inv('app.windowHide'),
    isDarkMode: () => inv('app.isDarkMode'),
  },

  shell: {
    getPythonPath: () => inv('shell.getPythonPath'),
    executeFFmpeg: (cmdOrJson) => inv('shell.executeFFmpeg', String(cmdOrJson || '')),
    exec: (cmd, args) => inv('shell.exec', String(cmd || ''), args || []),
    showItemInFolder: (p) => inv('shell.showItemInFolder', String(p || '')),
  },

  file: {
    temp: (ext) => inv('file.temp', String(ext || '')),
    exists: (p) => inv('file.exists', String(p || '')),
    read: (p, opts) => inv('file.read', String(p || ''), opts || {}),
    write: (p, data) => inv('file.write', String(p || ''), data),
    copy: (a, b) => inv('file.copy', String(a || ''), String(b || '')),
    deletes: (list) => inv('file.deletes', Array.isArray(list) ? list : [list]),
    pathToName: (p, keepExt) => inv('file.pathToName', String(p || ''), keepExt !== false),
    fullPath: (p) => inv('file.fullPath', String(p || '')),
    ext: (p) => inv('file.ext', String(p || '')),
    openFile: (opts) => inv('file.openFile', opts || {}),
    openDirectory: (opts) => inv('file.openDirectory', opts || {}),
    textToName: (t) => inv('file.textToName', String(t || '')),
    clean: (p) => inv('file.clean', String(p || '')),
    cacheSet: (k, v) => inv('file.cacheSet', String(k || ''), v),
    cacheGetPath: (k) => inv('file.cacheGetPath', String(k || '')),
    hubSave: (p, opts) => inv('file.hubSave', String(p || ''), opts || {}),
  },

  // ---------- 本地配置与存储 ----------
  config: {
    get: (k) => inv('config.get', String(k || '')),
    set: (k, v) => inv('config.set', String(k || ''), v),
  },
  storage: {
    get: (ns, k, dflt) => inv('storage.get', String(ns || ''), String(k || ''), dflt),
    set: (ns, k, v) => inv('storage.set', String(ns || ''), String(k || ''), v),
  },

  // ---------- 本地库 ----------
  db: {
    select: (table, where) => inv('db.select', String(table || ''), where || null),
    first: (table, where) => inv('db.first', String(table || ''), where || null),
    insert: (table, row) => inv('db.insert', String(table || ''), row || {}),
    execute: (sql, params) => inv('db.execute', String(sql || ''), params || []),
    delete: (table, where) => inv('db.delete', String(table || ''), where || null),
  },

  // ---------- 日志 ----------
  log: {
    info: (msg, data) => inv('log.write', 'info', String(msg || ''), data),
    error: (msg, data) => inv('log.write', 'error', String(msg || ''), data),
    debug: (msg, data) => inv('log.write', 'debug', String(msg || ''), data),
  },

  // ---------- 安装进度（引导页用） ----------
  updater: {
    getLatestStatus: () => inv('updater.getLatestStatus'),
    onUpdaterStatus: (cb) => subscribe('updater.status', cb),
  },

  // ---------- 引擎就绪探测（引导页用，只读） ----------
  engine: {
    // 五项体检：一次拿全，避免前端串行调用把首屏拖慢
    probe: () => inv('engine.probe'),
    // 触发安装（主进程负责下载/校验/解压，前端只管显示进度）
    install: (ids) => inv('engine.install', Array.isArray(ids) ? ids : null),
    onProgress: (cb) => subscribe('engine.progress', cb),
    openInstallDir: () => inv('engine.openInstallDir'),
    // 打开 engine\models（不存在自动创建），网盘解压指引用
    openModelsDir: () => inv('engine.openModelsDir'),
    // 打开安装向导窗口（引擎未装齐时由本 preload 自动触发，也可由页面按钮手动调用）
    openGuide: (auto) => inv('engine.openGuide', !!auto),
  },

  // ---------- 声音/字体资源 ----------
  soundEffect: {
    getFilePath: (id) => inv('soundEffect.getFilePath', String(id || '')),
    getAllEffects: () => inv('soundEffect.getAllEffects'),
  },
  fontManager: {
    getAllFonts: () => inv('fontManager.getAllFonts'),
    findFontPath: (name) => inv('fontManager.findFontPath', String(name || '')),
    onFontsChanged: (cb) => subscribe('fontManager.changed', cb),
  },
};

// 明确的语言与版本标记，供页面判断"当前在真客户端里"
api.app.locale = 'zh-CN';
api.app.isDesktop = true;

contextBridge.exposeInMainWorld('$mapi', api);
// 独立标记：页面/SHIM 用它判断原生桥已就绪，避免两边互相覆盖
contextBridge.exposeInMainWorld('__DANIU_NATIVE__', { ready: true, layer: 'usv-preload', version: 1 });

// ---------- 进来先看一眼本地引擎装没装 ----------
// 时机：本 preload 只在短视频子系统 webview 创建时执行一次，等价于「用户点了短视频」。
// 只查必需项（视频处理核心 + 推理运行时）；音频大模型 22 GB 属于可选项，不拦。
// 是否真的弹窗由主进程判定（auto 模式同一台机器只弹一次），这里只负责上报。
setTimeout(() => {
  try {
    ipcRenderer.invoke('usv:engine.probe').then((r) => {
      const items = (r && r.items) || [];
      const miss = items.filter((i) => (i.id === 'ffmpeg' || i.id === 'runtime') && !i.ok);
      if (miss.length) ipcRenderer.invoke('usv:engine.openGuide', true);
    }).catch(() => {});
  } catch (_) {}
}, 1500);
