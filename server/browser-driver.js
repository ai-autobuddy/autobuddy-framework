// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// ============================================================================
// （P1-④）：浏览器自动化驱动层 —— 零第三方依赖
//
// 【为什么自写而不装 playwright】
//   客户机不许多装运行时（既有红线）。Chromium 系浏览器本身就带 CDP（调试协议），
//   只要用 --remote-debugging-port=0 拉起、从 stderr 读出实际端口，
//   再用 WebSocket 说话，就能做到导航 / 点击 / 填字 / 截图 / 提取正文。
//   实测（Windows + Chrome 120+）：拉起 398ms、建连 649ms、全链路 3.1s。
//
// 【与既有 renderFetchHtml 的关系】
//   renderFetchHtml（v353）是「一次性 spawn --dump-dom 再退出」的**只读抓取**；
//   本模块是「常驻进程 + 长连接」的**可驱动交互**。两者共用 resolveBrowserBin()，
//   顺带修掉一个真实缺陷：旧代码写死 spawn('chromium')，Windows 上恒 ENOENT。
//
// 【安全边界】
//   ▪ 只在桌面客户端启用（AB_DESKTOP=1），线上共享服务端不开放 —— 不做公共抓取代理
//   ▪ 禁 file:// 、javascript: 、data: 之外的本地协议；只放行 http/https
//   ▪ 会话上限 2 个，闲置 3 分钟自动收尸，进程随会话关闭而 kill
// ============================================================================
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const DEFAULT_IDLE_MS = 3 * 60 * 1000;   // 闲置 3 分钟自动关闭
const MAX_SESSIONS = 2;                  // 同时最多 2 个会话
const CMD_TIMEOUT_MS = 20000;            // 单条协议命令超时
const NAV_TIMEOUT_MS = 30000;            // 导航整体超时
const MAX_READ_CHARS = 12000;            // 单次取正文上限

// ---------- 一、浏览器可执行文件解析（全平台） ----------
// 旧版只有 6 条硬编码路径，用户装的是 360 / QQ / 搜狗 / Brave 就报「没找到浏览器」。
//   现在的查找顺序：① 环境变量显式指定 ② 各家的常见安装路径
//   ③ 注册表 StartMenuInternet（系统「默认应用」里的全部浏览器，国产壳最全）
//   ④ 注册表 App Paths ⑤ PATH。
//   ③④ 只在前两步全落空时才查（约 +0.3 秒，且结果单独缓存 5 分钟），命中率高、平时不付代价。
//   另：没找到时只缓存 60 秒 —— 用户中途装好浏览器，不必重启客户端。
const BIN_CACHE_TTL = 60 * 1000;
const REG_CACHE_TTL = 5 * 60 * 1000;
const _binCache = { v: undefined, at: 0 };
const _regCache = { at: 0, list: null };

function _isFile(p) { try { return !!p && fs.statSync(p).isFile(); } catch (_) { return false; } }

function shotTarget(raw) {
  const dir = path.resolve(process.env.AB_BROWSER_SHOTS || path.join(os.homedir(), 'AutoBuddy截图'));
  const name = String(raw == null ? '' : raw).trim();
  if (name && (path.isAbsolute(name) || name !== path.basename(name)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/i.test(name) || name.includes('..'))) {
    throw new Error('截图路径只能是截图目录里的 .png 文件名，不能包含目录、绝对路径或连续点');
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = path.join(dir, name || ('AB-' + stamp + '.png'));
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.realpathSync(dir);
  const rel = path.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('截图目标越出默认目录，已拒绝');
  }
  const parent = fs.realpathSync(path.dirname(target));
  if (parent.toLowerCase() !== root.toLowerCase()) throw new Error('截图真实父目录越出默认目录，已拒绝');
  try {
    const actual = fs.realpathSync(target);
    if (process.platform === 'win32' ? actual.toLowerCase() !== target.toLowerCase() : actual !== target) throw new Error('截图真实目标越出默认目录，已拒绝');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return target;
}

// 明确不支持 CDP 的（Firefox / IE 系）—— 查到也不返回，免得给用户「找到了却用不了」
const _EXE_DENY = [
  'firefox.exe', 'iexplore.exe', 'netscape.exe', 'palemoon.exe',
  'waterfox.exe', 'librewolf.exe', 'seamonkey.exe',
];

// Chromium 内核（含国产壳）—— 命中就排在候选队首
const _EXE_PREFER = [
  'chrome.exe', 'msedge.exe', 'chromium.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe',
  '360chrome.exe', '360chromex.exe', '360se6.exe', '360se.exe',
  'qqbrowser.exe', 'sogouexplorer.exe', 'liebao.exe', '2345explorer.exe',
  'maxthon.exe', 'ucbrowser.exe', 'yandex.exe', 'whale.exe',
];

function _regQuery(args) {
  try {
    const { execFileSync } = require('child_process');
    return String(execFileSync('reg', args, { encoding: 'utf8', timeout: 2500, windowsHide: true }) || '');
  } catch (_) { return ''; }
}

// reg query 的输出是「HKEY_…键路径」+「缩进的名字  REG_SZ  值」两种行，这里拆成 [{key,name,value}]
function _regRows(txt) {
  const rows = [];
  let key = '';
  for (const raw of String(txt || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line) continue;
    const head = line.trim();
    if (/^HKEY_/i.test(head) && head.indexOf('REG_') < 0) { key = head; continue; }
    const m = /^\s+(.+?)\s{2,}REG_SZ\s{2,}(.*)$/.exec(line);
    if (m) rows.push({ key: key, name: m[1].trim(), value: m[2].trim() });
  }
  return rows;
}

// 「"C:\Program Files\…\chrome.exe" --single-argument %1」→「C:\Program Files\…\chrome.exe」
function _exeFromCmd(s) {
  const t = String(s || '').trim();
  if (!t) return '';
  let p = '';
  if (t.charAt(0) === '"') {
    const j = t.indexOf('"', 1);
    if (j > 1) p = t.slice(1, j);
  } else {
    const m = /^(.+?\.exe)(?=\s|$)/i.exec(t);
    if (m) p = m[1];
  }
  p = p.trim();
  return /\.exe$/i.test(p) ? p : '';
}

function _baseName(p) { return String(p || '').split(/[\\/]/).pop().toLowerCase(); }

// 系统「默认应用 → 网页浏览器」里登记过的全部浏览器，取它们 shell\open\command 的真实 exe
function _regStartMenu() {
  const out = [];
  for (const root of [
    'HKLM\\SOFTWARE\\Clients\\StartMenuInternet',
    'HKCU\\SOFTWARE\\Clients\\StartMenuInternet',
    'HKLM\\SOFTWARE\\WOW6432Node\\Clients\\StartMenuInternet',
  ]) {
    for (const r of _regRows(_regQuery(['query', root, '/s', '/ve']))) {
      if (!/\\shell\\open\\command$/i.test(r.key)) continue;
      const exe = _exeFromCmd(r.value);
      if (exe) out.push(exe);
    }
  }
  return out;
}

// 有些壳只登记在 App Paths（绿色版 / 免安装版常见）
function _regAppPaths() {
  const out = [];
  for (const root of [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths',
  ]) {
    for (const r of _regRows(_regQuery(['query', root, '/s', '/ve']))) {
      const exe = _exeFromCmd(r.value);
      if (!exe) continue;
      if (_EXE_DENY.indexOf(_baseName(exe)) >= 0) continue;
      out.push(exe);
    }
  }
  return out;
}

// 注册表扫描结果单独缓存 5 分钟：避免「没装浏览器」的机器每 60 秒重扫一遍拖慢主进程
function _regBrowsers() {
  const now = Date.now();
  if (_regCache.list && now - _regCache.at < REG_CACHE_TTL) return _regCache.list;
  const list = _regStartMenu().concat(_regAppPaths());
  _regCache.list = list;
  _regCache.at = now;
  return list;
}

// PATH 上找（win 用 where，其他用 which），找不到返回 ''
function _whichSync(names) {
  const tool = process.platform === 'win32' ? 'where' : 'which';
  const { execFileSync } = require('child_process');
  for (const n of names) {
    try {
      const r = execFileSync(tool, [n], { encoding: 'utf8', timeout: 2000, windowsHide: true });
      const l = String(r || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
      if (_isFile(l)) return l;
    } catch (_) { /* 这个不存在，试下一个 */ }
  }
  return '';
}

function _uniq(list) {
  const seen = Object.create(null);
  const out = [];
  for (const p of list) {
    const k = String(p || '').toLowerCase();
    if (!k || seen[k]) continue;
    seen[k] = 1;
    out.push(p);
  }
  return out;
}

function _candidates() {
  const out = [];
  if (process.env.AB_BROWSER_BIN) out.push(process.env.AB_BROWSER_BIN);
  if (process.env.CHROMIUM_BIN) out.push(process.env.CHROMIUM_BIN);
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pw = process.env['ProgramW6432'] || pf;
  const local = process.env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = process.env['APPDATA'] || path.join(os.homedir(), 'AppData', 'Roaming');
  if (process.platform === 'win32') {
    out.push(
      // 一、Chrome / Edge 的标准落点（覆盖绝大多数机器，命中就不查注册表）
      path.join(pw, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),

      // 二、国产与其他 Chromium 壳的常见落点
      path.join(pf86, '360', '360Chrome', 'Chrome', 'Application', '360chrome.exe'),
      path.join(pf86, '360', '360ChromeX', 'Chrome', 'Application', '360ChromeX.exe'),
      path.join(local, '360Chrome', 'Chrome', 'Application', '360chrome.exe'),
      path.join(local, '360ChromeX', 'Chrome', 'Application', '360ChromeX.exe'),
      path.join(pf, 'Tencent', 'QQBrowser', 'QQBrowser.exe'),
      path.join(pf86, 'Tencent', 'QQBrowser', 'QQBrowser.exe'),
      path.join(pf86, 'SogouExplorer', 'SogouExplorer.exe'),
      path.join(pf, 'SogouExplorer', 'SogouExplorer.exe'),
      path.join(local, 'SogouExplorer', 'SogouExplorer.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(pf, 'Vivaldi', 'Application', 'vivaldi.exe'),
      path.join(local, 'Vivaldi', 'Application', 'vivaldi.exe'),
      path.join(roaming, 'Opera Software', 'Opera Stable', 'opera.exe'),
      path.join(local, 'Programs', 'Opera', 'opera.exe'),
      path.join(local, 'Chromium', 'Application', 'chrome.exe')
    );

    // 三、注册表 —— 只在上面全部落空时才查
    let hit = false;
    for (const c of out) { if (_isFile(c)) { hit = true; break; } }
    if (!hit) {
      const good = [];
      const rest = [];
      for (const p of _regBrowsers()) {
        const b = _baseName(p);
        if (_EXE_DENY.indexOf(b) >= 0) continue;
        if (_EXE_PREFER.indexOf(b) >= 0) good.push(p); else rest.push(p);
      }
      out.push.apply(out, good);
      out.push.apply(out, rest);
    }
  } else if (process.platform === 'darwin') {
    out.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'
    );
  } else {
    out.push(
      '/usr/bin/chromium-browser', '/usr/bin/chromium',
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge', '/usr/bin/brave-browser',
      '/snap/bin/chromium', '/usr/lib/chromium/chromium'
    );
  }
  return _uniq(out);
}

// 返回可用的浏览器绝对路径；找不到返回 ''（调用方给用户可读提示，不抛错）
// force=true 跳过缓存 —— 用户刚装好浏览器，可立刻重试，不必等 60 秒
function resolveBrowserBin(force) {
  const now = Date.now();
  if (!force && _binCache.v !== undefined) {
    if (_binCache.v) return _binCache.v;                  // 找到过就一直用（浏览器不会自己消失）
    if (now - _binCache.at < BIN_CACHE_TTL) return '';     // 没找到：60 秒内不重复扫盘／查注册表
  }
  let found = '';
  for (const c of _candidates()) { if (_isFile(c)) { found = c; break; } }
  if (!found) {
    found = process.platform === 'win32'
      ? _whichSync(['chrome.exe', 'msedge.exe', 'chromium.exe', '360chrome.exe', 'QQBrowser.exe', 'SogouExplorer.exe'])
      : _whichSync(['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']);
  }
  _binCache.v = found;
  _binCache.at = now;
  return found;
}

// 供「用户刚装好浏览器、想立刻重试」时清缓存
function resetBrowserCache() { _binCache.v = undefined; _binCache.at = 0; _regCache.list = null; _regCache.at = 0; }

// ---------- 二、URL 安全闸 ----------
function safeUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) throw new Error('缺少网址 url');
  let u;
  try { u = new URL(s); } catch (_) {
    // 没写协议头时补 https://（用户常直接说 www.xxx.com）
    try { u = new URL('https://' + s); } catch (_) { throw new Error('网址格式不对：' + s.slice(0, 80)); }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('只支持 http / https 网址，不接受 ' + u.protocol + '（本机文件与脚本协议一律拒绝）');
  }
  return u.toString();
}

// ---------- 三、CDP 会话 ----------
let _sessionSeq = 0;

// ---------- 三·补、临时配置目录清理 ----------
// 为什么要退避重试：Windows 上 proc.kill('SIGKILL') 之后浏览器进程的文件句柄并不会立刻释放，
//   紧接着 rmSync 会 EBUSY/EPERM；旧写法用 try/catch 一吞就完事 ⇒ 每用一次都在临时目录留 6MB 左右垃圾
//   （实测用了 7 次、残留 45MB）。这里改成「先试一次，失败就退避重试」，并在首次启动时清扫死进程的旧目录。
function _rmUdir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch (_) { return false; }
}

function _cleanUdir(dir) {
  if (!dir) return;
  if (_rmUdir(dir)) return;
  [400, 1200, 2500].forEach((ms) => {
    const t = setTimeout(() => { _rmUdir(dir); }, ms);
    if (t.unref) t.unref();
  });
}

// 清扫「进程已死」的旧目录：命名 ab-browser-<pid>-<n>，pid 不在了就是垃圾
let _swept = false;
function sweepStaleUdirs() {
  if (_swept) return 0;
  _swept = true;
  let n = 0;
  try {
    const tmp = os.tmpdir();
    for (const name of fs.readdirSync(tmp)) {
      if (name.indexOf('ab-browser-') !== 0) continue;
      const m = /^ab-browser-(\d+)-\d+$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!pid || pid === process.pid) continue;
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (_) { alive = false; }
      if (alive) continue;
      if (_rmUdir(path.join(tmp, name))) n++;
    }
  } catch (_) {}
  return n;
}

function _httpJson(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: 5000 }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { reject(new Error('调试端口返回的不是 JSON')); } });
    });
    req.on('timeout', () => { req.destroy(new Error('调试端口无响应')); });
    req.on('error', (e) => reject(e));
  });
}

class BrowserSession {
  constructor(key) {
    this.key = key;
    this.proc = null;
    this.ws = null;
    this.port = 0;
    this.ud = '';
    this.pending = new Map();
    this._id = 0;
    this.lastHit = Date.now();
    this.starting = null;
    this.lastUrl = '';
  }

  get alive() {
    try { return !!(this.ws && this.ws.readyState === 1 && this.proc && this.proc.exitCode === null); }
    catch (_) { return false; }
  }

  async start() {
    if (this.alive) return;
    if (this.starting) return this.starting;
    this.starting = this._doStart().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _doStart() {
    if (typeof WebSocket === 'undefined') {
      throw new Error('当前运行时没有 WebSocket 能力，无法连接浏览器调试端口（需要 Node 22 以上或 Electron 43 以上）');
    }
    const bin = resolveBrowserBin();
    if (!bin) {
      throw new Error('本机没找到可用的浏览器。装一个 Chrome 或 Edge 就能用这项能力（360 / QQ / 搜狗 等 Chromium 内核浏览器也支持）。');
    }
    sweepStaleUdirs();
    this.ud = path.join(os.tmpdir(), 'ab-browser-' + process.pid + '-' + (++_sessionSeq));
    const headless = process.env.AB_BROWSER_HEADLESS === '0' ? [] : ['--headless=new'];
    const args = headless.concat([
      '--remote-debugging-port=0',
      '--user-data-dir=' + this.ud,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-default-apps',
      '--disable-sync',
      '--mute-audio',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      // 去掉自动化标记 —— 实测这一条能把 navigator.webdriver 从 true 变成 false
      '--disable-blink-features=AutomationControlled',
      '--window-size=1440,900',
      'about:blank',
    ]);

    const port = await new Promise((resolve, reject) => {
      let settled = false;
      let errBuf = '';
      let child;
      try {
        child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) {
        return reject(new Error('浏览器启动失败：' + (e && e.message)));
      }
      this.proc = child;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch (_) {}
        reject(new Error('浏览器启动超时（15 秒内没拿到调试端口）'));
      }, 15000);
      child.stderr.on('data', (d) => {
        errBuf += d.toString('utf8');
        if (settled) return;
        const m = errBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) { settled = true; clearTimeout(timer); resolve(Number(m[1])); }
      });
      child.stdout.on('data', () => {});
      child.on('error', (e) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        reject(new Error('浏览器进程起不来：' + (e && e.message)));
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        reject(new Error('浏览器提前退出（code=' + code + '）' + (errBuf ? '：' + errBuf.slice(0, 160) : '')));
      });
    });

    this.port = port;
    const list = await _httpJson(port, '/json/list');
    const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pages.length) throw new Error('浏览器已启动但没有可用页面');
    const ws = new WebSocket(pages[0].webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器调试通道超时')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接浏览器调试通道失败')); });
    });
    this.ws = ws;

    ws.addEventListener('message', (ev) => {
      let o;
      try { o = JSON.parse(ev.data); } catch (_) { return; }
      if (!o || typeof o.id !== 'number') return;      // 事件帧（非命令回执）直接忽略
      const p = this.pending.get(o.id);
      if (!p) return;
      this.pending.delete(o.id);
      clearTimeout(p.timer);
      if (o.error) p.reject(new Error(p.method + ' 失败：' + (o.error.message || '未知')));
      else p.resolve(o.result || {});
    });
    ws.addEventListener('close', () => {
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('浏览器连接已断开')); }
      this.pending.clear();
    });

    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this._deHeadless();      // 把头显模式的 UA 痕迹抹掉（见方法注释）
    this.lastHit = Date.now();
  }

  // headless 新版的 UA 里挂着一个 "HeadlessChrome/…"，不少网站据此直接拦人。
  //   这里不硬编码版本号 —— 取浏览器自报的真实 UA，只把 "HeadlessChrome" 换成 "Chrome"、
  //   抹掉独立的 "Headless" 词，版本号与平台串原样保留，改完和真人在用的 Chrome 一模一样。
  //   （实测比壳内浏览器还干净：壳内 UA 固定带 "Electron/43.4.1" 指纹。）
  //   UA 覆盖失败不影响导航／点击／截图，只是少一层伪装，所以整体吞错不抛。
  async _deHeadless() {
    try {
      const ua = String((await this.eval('navigator.userAgent')) || '');
      if (!ua || ua.indexOf('Headless') === -1) return;   // 有头启动（AB_BROWSER_HEADLESS=0）原样不动
      const clean = ua.replace(/HeadlessChrome/g, 'Chrome').replace(/Headless\s*\//g, '').replace(/\s*Headless\b/g, '');
      try { await this.send('Network.enable', {}, 5000); } catch (_) { /* 部分版本无需单独开 */ }
      await this.send('Network.setUserAgentOverride', {
        userAgent: clean,
        acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
      }, 5000);
      this.ua = clean;
    } catch (_) { /* 静默：伪装不是主流程 */ }
  }

  send(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) return reject(new Error('浏览器连接不可用'));
      const id = ++this._id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + ' 超时（' + Math.round((timeoutMs || CMD_TIMEOUT_MS) / 1000) + 's）'));
      }, timeoutMs || CMD_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.ws.send(JSON.stringify({ id, method, params: params || {} })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(new Error('命令发送失败：' + e.message)); }
    });
  }

  // 在页面里求值，返回真实值（不是远程对象引用）
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (r && r.exceptionDetails) {
      const msg = (r.exceptionDetails.exception && r.exceptionDetails.exception.description)
        || r.exceptionDetails.text || '页面脚本执行出错';
      throw new Error(String(msg).split('\n')[0].slice(0, 200));
    }
    return r && r.result ? r.result.value : undefined;
  }

  async _waitReady(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || NAV_TIMEOUT_MS);
    while (Date.now() < deadline) {
      try {
        const st = await this.eval('document.readyState');
        if (st === 'complete' || st === 'interactive') return true;
      } catch (_) { /* 导航中页面上下文会短暂失效，重试即可 */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  async goto(rawUrl) {
    const url = safeUrl(rawUrl);
    await this.start();
    this.lastHit = Date.now();
    let res;
    try { res = await this.send('Page.navigate', { url }, NAV_TIMEOUT_MS); }
    catch (e) { throw new Error('打开网页失败：' + e.message); }
    if (res && res.errorText) throw new Error('打开网页失败：' + res.errorText);
    await this._waitReady(NAV_TIMEOUT_MS);
    await new Promise((r) => setTimeout(r, 350));   // 给首屏异步渲染一点时间
    this.lastUrl = url;
    let meta = { url: url, title: '', ready: '' };
    try {
      meta = await this.eval('(function(){return {url:location.href,title:document.title||"",ready:document.readyState}})()') || meta;
    } catch (_) { /* 取不到元信息不影响主流程 */ }
    return meta;
  }

  async waitFor(selector, timeoutMs) {
    const sel = String(selector || '').trim();
    if (!sel) return false;
    const deadline = Date.now() + Math.min(Math.max(Number(timeoutMs) || 8000, 500), 30000);
    const lit = JSON.stringify(sel);
    while (Date.now() < deadline) {
      try {
        const ok = await this.eval('!!document.querySelector(' + lit + ')');
        if (ok) return true;
      } catch (_) { /* 忽略单次失败 */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  async click(selector) {
    const sel = String(selector || '').trim();
    if (!sel) throw new Error('缺少要点击的元素 selector');
    await this.waitFor(sel, 8000);
    const lit = JSON.stringify(sel);
    const box = await this.eval(
      '(function(){var el=document.querySelector(' + lit + ');if(!el)return null;' +
      'el.scrollIntoView({block:"center",inline:"center"});' +
      'var r=el.getBoundingClientRect();' +
      'return {x:r.left+r.width/2,y:r.top+r.height/2,w:Math.round(r.width),h:Math.round(r.height),' +
      'tag:el.tagName,text:((el.innerText||el.value||el.getAttribute("aria-label")||"")+"").slice(0,60)};})()'
    );
    if (!box) throw new Error('页面上找不到这个元素：' + sel);
    if (box.w < 1 || box.h < 1) throw new Error('元素存在但不可见（宽高大 0），没法点：' + sel);
    const x = box.x, y = box.y;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 40));
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 300));
    this.lastHit = Date.now();
    return box;
  }

  async type(selector, text) {
    const sel = String(selector || '').trim();
    if (!sel) throw new Error('缺少要填写的输入框 selector');
    const val = String(text == null ? '' : text);
    await this.waitFor(sel, 8000);
    const lit = JSON.stringify(sel);
    const ok = await this.eval(
      '(function(){var el=document.querySelector(' + lit + ');if(!el)return 0;' +
      'el.scrollIntoView({block:"center",inline:"center"});el.focus();' +
      'if(el.setSelectionRange){try{el.setSelectionRange(0,(el.value||"").length)}catch(_){}}' +
      'return 1;})()'
    );
    if (!ok) throw new Error('页面上找不到这个输入框：' + sel);
    if (val) await this.send('Input.insertText', { text: val });
    await new Promise((r) => setTimeout(r, 160));
    this.lastHit = Date.now();
    const got = await this.eval(
      '(function(){var el=document.querySelector(' + lit + ');return el?((el.value!==undefined?el.value:el.innerText)+""):null})()'
    );
    return { filled: String(got == null ? '' : got).slice(0, 200) };
  }

  async press(key) {
    const k = String(key || 'Enter').trim() || 'Enter';
    const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39 };
    const vk = codes[k] || 0;
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await new Promise((r) => setTimeout(r, 250));
    this.lastHit = Date.now();
    return k;
  }

  async read(selector, maxChars) {
    const cap = Math.min(Math.max(Number(maxChars) || MAX_READ_CHARS, 200), MAX_READ_CHARS);
    const sel = String(selector || '').trim();
    const expr = sel
      ? '(function(){var el=document.querySelector(' + JSON.stringify(sel) + ');if(!el)return "";return (el.innerText||el.textContent||"")+"";})()'
      : '(function(){var b=document.body;if(!b)return "";return (b.innerText||b.textContent||"")+"";})()';
    const raw = await this.eval(expr);
    let text = String(raw == null ? '' : raw);
    // 逐行清理：折叠 3 个以上空行、去掉首尾空白
    text = text.split('\n').map((l) => l.replace(/[\t ]+/g, ' ').trim()).filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n').trim();
    const total = text.length;
    if (text.length > cap) text = text.slice(0, cap) + '\n…（正文过长已截断）';
    this.lastHit = Date.now();
    return { text, chars: total };
  }

  async shot(filePath, fullPage) {
    const r = await this.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: !!fullPage,
      fromSurface: true,
    }, 30000);
    if (!r || !r.data) throw new Error('截图失败：浏览器没有返回图像数据');
    const target = shotTarget(filePath);
    const buf = Buffer.from(r.data, 'base64');
    fs.writeFileSync(target, buf, { flag: 'wx' });
    if (fs.lstatSync(target).isSymbolicLink()) {
      try { fs.unlinkSync(target); } catch (_) {}
      throw new Error('截图目标不能是符号链接');
    }
    this.lastHit = Date.now();
    return { path: target, bytes: buf.length };
  }

  async back() {
    // 先查历史栈：没有上一条就直接返回当前页，不要盲调 history.back()
    //   （盲调会让页面发生导航，正在飞的 Runtime.evaluate 立刻报 target navigated）
    let moved = false;
    try {
      const h = await this.send('Page.getNavigationHistory');
      const idx = Number(h && h.currentIndex) - 1;
      const entries = (h && Array.isArray(h.entries)) ? h.entries : [];
      if (idx >= 0 && entries[idx]) {
        await this.send('Page.navigateToHistoryEntry', { entryId: entries[idx].id });
        moved = true;
      }
    } catch (_) { /* 拿不到历史栈就按「没得退」处理 */ }
    if (!moved) {
      try { return await this.info(); } catch (_) { return { url: this.lastUrl, title: '' }; }
    }
    await this._waitReady(12000);
    await new Promise((r) => setTimeout(r, 300));
    this.lastHit = Date.now();
    try { return await this.eval('(function(){return {url:location.href,title:document.title||""}})()'); }
    catch (_) { return { url: this.lastUrl, title: '' }; }
  }

  async info() {
    try {
      return await this.eval('(function(){return {url:location.href,title:document.title||"",ready:document.readyState}})()');
    } catch (_) { return { url: this.lastUrl, title: '', ready: '?' }; }
  }

  close() {
    try { if (this.ws) this.ws.close(); } catch (_) {}
    const proc = this.proc;
    const ud = this.ud;
    this.ws = null; this.proc = null; this.ud = '';
    if (!proc) { _cleanUdir(ud); return; }
    try {
      if (proc.exitCode === null) {
        // 等子进程真的退干净再删；Windows 上句柄不释放时 rmSync 会抛，_cleanUdir 里还有退避重试
        proc.once('exit', () => { setTimeout(() => { _cleanUdir(ud); }, 250); });
        proc.kill('SIGKILL');
        return;
      }
    } catch (_) {}
    _cleanUdir(ud);
  }
}

// ---------- 四、会话池 ----------
const _pool = new Map();
let _reaper = null;

function _ensureReaper() {
  if (_reaper) return;
  _reaper = setInterval(() => {
    const now = Date.now();
    for (const [k, s] of _pool) {
      if (now - s.lastHit > DEFAULT_IDLE_MS) { s.close(); _pool.delete(k); }
    }
    if (!_pool.size && _reaper) { clearInterval(_reaper); _reaper = null; }
  }, 60000);
  if (_reaper.unref) _reaper.unref();
}

function getSession(key) {
  const k = String(key || '__local').slice(0, 64);
  let s = _pool.get(k);
  if (s && s.alive) { s.lastHit = Date.now(); return s; }
  if (s) { s.close(); _pool.delete(k); }
  // 超上限先踢最久没动的
  if (_pool.size >= MAX_SESSIONS) {
    let oldest = null, oldestKey = '';
    for (const [kk, ss] of _pool) { if (!oldest || ss.lastHit < oldest.lastHit) { oldest = ss; oldestKey = kk; } }
    if (oldest) { oldest.close(); _pool.delete(oldestKey); }
  }
  s = new BrowserSession(k);
  _pool.set(k, s);
  _ensureReaper();
  return s;
}

function closeSession(key) {
  const k = String(key || '__local').slice(0, 64);
  const s = _pool.get(k);
  if (!s) return false;
  s.close();
  _pool.delete(k);
  return true;
}

function closeAll() {
  for (const [, s] of _pool) s.close();
  _pool.clear();
}

function poolStatus() {
  const out = [];
  for (const [k, s] of _pool) out.push({ key: k, alive: s.alive, port: s.port, url: s.lastUrl, idleMs: Date.now() - s.lastHit });
  return { count: _pool.size, sessions: out, bin: resolveBrowserBin() };
}

module.exports = {
  resolveBrowserBin,
  resetBrowserCache,
  safeUrl,
  getSession,
  closeSession,
  closeAll,
  poolStatus,
  sweepStaleUdirs,
  MAX_SESSIONS,
  DEFAULT_IDLE_MS,
};
