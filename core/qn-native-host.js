// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/**
 * C.066 · 千牛客户端集成（照原厂路线）—— P1 定位/启动 + P2 窗口吸附
 * ============================================================================
 * 设计依据：《原厂千牛客户端集成-落地方案》五层模型（P1~P5）。
 *
 *   P1（本模块）定位/启动
 *     · 候选路径对齐原厂 sa()：%YUNDUO_QIANNIU_EXE% → C:\QN\AliWorkbench.exe
 *       → C:\QN\9.96.00N\ → C:\QN\QN\；再回落到壳已有的 ykFindClientExe（含 E:\qianniu 与注册表兜底）
 *     · 千牛 = CEF 内核 ⇒ 启动时带 --remote-debugging-port（供后续 P3 走 CDP 注入 JS）
 *
 *   P2（本模块）窗口吸附
 *     · 直接用**原厂源码** resources/win32/YunduoWin32Host.cs（纯 Win32·零网络 API·已审计）
 *     · 运行时用 .NET Framework csc.exe 编译成 exe，按源码 sha1 缓存（对齐原厂 vT()）
 *     · 命令式协议（stdin/stdout·Tab 分隔·每命令一行回执）：
 *         PING / ENUM / PLACE / FOLLOW / ZORDER / WAKE / RELEASE / ALIVE / SHOW / KEYHOOK / QUIT
 *     · 宿主自带 Per-Monitor DPI ⇒ **传入的必须是屏幕物理像素**
 *
 * 🔴 安全红线（老板 2026-10-17 明令）：**不引入原厂任何二进制**
 *     （不引 qn.exe 注入器 / 不引 qnpy-service.exe 桥服务 / 不连原厂后端——其地址已在本项目内清除）。
 *     本模块只复用原厂的 **.cs 源码**（已审计：仅调 user32.dll 发本机窗口消息·零网络）。
 * ============================================================================
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const QN_PROCESS = 'AliWorkbench';
const DEFAULT_DEBUG_PORT = 9333;

function createQnNativeHost(opts) {
  const o = opts || {};
  const log = typeof o.log === 'function' ? o.log : () => {};
  const findExe = typeof o.findExe === 'function' ? o.findExe : () => null;
  const getMainWindow = typeof o.getMainWindow === 'function' ? o.getMainWindow : () => null;

  let hostProc = null;
  let hostBuf = '';
  let pending = [];          // [{ resolve, reject, timer }] 与宿主逐行回执一一对应
  let attached = null;       // { hwnd, rect }
  let lastStart = null;      // { exePath, debugPort, at }

  // ---------------------------------------------------------------- 工具
  function sha1text(s) {
    return crypto.createHash('sha1').update(String(s), 'utf8').digest('hex');
  }

  function userDataDir() {
    try {
      const e = require('electron');
      if (e && e.app && typeof e.app.getPath === 'function') return e.app.getPath('userData');
    } catch (_) { /* 非 electron 环境 */ }
    return path.join(os.tmpdir(), 'DaNiuAI-qn');
  }

  // ---------------------------------------------------------------- P1 定位
  /** 千牛 exe 候选路径（对齐原厂 sa() 顺序，再并入壳既有检测） */
  function candidates() {
    const list = [];
    const env = String(process.env.YUNDUO_QIANNIU_EXE || process.env.DN_QIANNIU_EXE || '').trim();
    if (env) list.push(env);
    list.push(path.join('C:\\QN', 'AliWorkbench.exe'));
    list.push(path.join('C:\\QN', '9.96.00N', 'AliWorkbench.exe'));
    list.push(path.join('C:\\QN', 'QN', 'AliWorkbench.exe'));
    try {
      const viaShell = findExe('qianniu');
      if (viaShell) list.push(viaShell);
    } catch (_) { /* ignore */ }
    return list;
  }

  function locate() {
    for (const p of candidates()) {
      try { if (p && fs.existsSync(p)) return p; } catch (_) { /* ignore */ }
    }
    return null;
  }

  /** 千牛主进程是否在跑（tasklist 精确匹配，避免误判同名窗口） */
  function isRunning() {
    try {
      const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${QN_PROCESS}.exe`, '/NH'], {
        encoding: 'utf8', timeout: 6000, windowsHide: true,
      });
      return new RegExp(`${QN_PROCESS}\\.exe`, 'i').test(out || '');
    } catch (_) { return false; }
  }

  /**
   * P1：启动千牛。debugPort>0 时带 CDP 参数（为 P3 注入铺路）。
   * 已在运行则不重复拉起（对齐原厂「已注入则不重复拉起」）。
   */
  function start(optsStart) {
    const s = optsStart || {};
    const debugPort = Number.isFinite(Number(s.debugPort)) ? Number(s.debugPort) : DEFAULT_DEBUG_PORT;
    if (isRunning()) {
      return { ok: true, already: true, msg: '千牛已在运行' };
    }
    const exe = locate();
    if (!exe) return { ok: false, msg: '未检测到千牛客户端（AliWorkbench.exe）' };
    const args = [];
    if (debugPort > 0) {
      args.push(`--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*');
    }
    try {
      const child = spawn(exe, args, {
        cwd: path.dirname(exe) || undefined,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      lastStart = { exePath: exe, debugPort, at: new Date().toISOString() };
      log('INFO', `[QN] 已拉起千牛: ${exe}${debugPort > 0 ? ` (CDP :${debugPort})` : ''}`);
      return { ok: true, exePath: exe, debugPort, already: false };
    } catch (e) {
      return { ok: false, msg: String((e && e.message) || e) };
    }
  }

  // ---------------------------------------------------------------- P2 宿主编译
  function csSourcePath() {
    return path.join(__dirname, 'resources', 'win32', 'YunduoWin32Host.cs');
  }

  function hostExePath(srcText) {
    const dir = path.join(userDataDir(), 'win32');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* ignore */ }
    return path.join(dir, `DaNiuWin32Host-${sha1text(srcText).slice(0, 12)}.exe`);
  }

  function findCsc() {
    const win = process.env.WINDIR || 'C:\\Windows';
    const cands = [
      path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ];
    for (const c of cands) {
      try { if (fs.existsSync(c)) return c; } catch (_) { /* ignore */ }
    }
    return null;
  }

  /** 运行时编译 .cs → exe（按源码 sha1 缓存）；对齐原厂 vT() */
  function ensureHostExe() {
    const src = csSourcePath();
    if (!fs.existsSync(src)) throw new Error(`缺少宿主源码: ${src}`);
    const text = fs.readFileSync(src, 'utf8');
    const dest = hostExePath(text);
    if (fs.existsSync(dest)) return dest;
    const csc = findCsc();
    if (!csc) throw new Error('未找到 csc.exe（需 .NET Framework 4.x）');
    execFileSync(csc, ['/nologo', '/optimize+', '/platform:x64', '/target:exe', `/out:${dest}`, src], {
      windowsHide: true, timeout: 90000,
    });
    if (!fs.existsSync(dest)) throw new Error('宿主编译产物未生成');
    log('INFO', `[QN] Win32Host 编译完成: ${path.basename(dest)}`);
    return dest;
  }

  // ---------------------------------------------------------------- P2 宿主进程
  function hostAlive() {
    return !!(hostProc && !hostProc.killed && hostProc.exitCode === null);
  }

  function startHost() {
    if (hostAlive()) return Promise.resolve();
    const exe = ensureHostExe();
    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        hostProc = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (e) { reject(e); return; }
      hostProc.stdout.setEncoding('utf8');
      hostProc.stdout.on('data', (chunk) => {
        hostBuf += chunk;
        let idx;
        while ((idx = hostBuf.indexOf('\n')) >= 0) {
          const line = hostBuf.slice(0, idx).replace(/\r$/, '');
          hostBuf = hostBuf.slice(idx + 1);
          const w = pending.shift();
          if (w) {
            clearTimeout(w.timer);
            if (/^ERR/.test(line)) w.resolve(line); else w.resolve(line);
          }
        }
      });
      hostProc.stderr.setEncoding('utf8');
      hostProc.stderr.on('data', (d) => log('WARN', `[QN] host stderr: ${String(d).trim()}`));
      hostProc.on('error', (e) => {
        log('ERROR', `[QN] host error: ${e && e.message}`);
        if (!settled) { settled = true; reject(e); }
      });
      hostProc.on('exit', (code) => {
        log('INFO', `[QN] host 退出 code=${code}`);
        hostProc = null;
        hostBuf = '';
        const q = pending; pending = [];
        q.forEach((w) => { clearTimeout(w.timer); w.resolve('ERR\thost exited'); });
        if (!settled) { settled = true; reject(new Error(`host 退出 code=${code}`)); }
      });
      // 首行握手
      sendRaw('PING', 8000).then(() => { settled = true; resolve(); }).catch((e) => {
        if (!settled) { settled = true; reject(e); }
      });
    });
  }

  /** 发送一条命令，等一行回执（超时 reject） */
  function sendRaw(cmd, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!hostAlive()) { reject(new Error('宿主未运行')); return; }
      const timer = setTimeout(() => {
        const i = pending.findIndex((w) => w.timer === timer);
        if (i >= 0) pending.splice(i, 1);
        reject(new Error(`宿主命令超时: ${String(cmd).split('\t')[0]}`));
      }, timeoutMs || 6000);
      pending.push({ resolve, reject, timer });
      try { hostProc.stdin.write(String(cmd) + '\n'); }
      catch (e) { clearTimeout(timer); reject(e); }
    });
  }

  // ---------------------------------------------------------------- HWND 取值
  /** Electron BrowserWindow → 十进制 HWND 字符串（BigInt 精确，避免 64 位精度丢失） */
  function hwndOf(win) {
    try {
      if (!win || win.isDestroyed()) return '0';
      const buf = win.getNativeWindowHandle();
      if (!buf) return '0';
      if (buf.length >= 8) return buf.readBigUInt64LE(0).toString();
      return String(buf.readUInt32LE(0));
    } catch (_) { return '0'; }
  }

  /** ENUM 找千牛可见主窗（同进程取面积最大者） */
  async function findQianniuWindow() {
    const line = await sendRaw(['ENUM', QN_PROCESS, '千牛'].join('\t'), 8000);
    const m = /\t(\[.*\])\s*$/.exec(line);
    if (!m) return null;
    let rows = [];
    try { rows = JSON.parse(m[1]); } catch (_) { return null; }
    if (!Array.isArray(rows) || !rows.length) return null;
    rows.sort((a, b) => (Number(b.area) || 0) - (Number(a.area) || 0));
    return rows[0] || null;
  }

  // ---------------------------------------------------------------- P2 对外
  function status() {
    return {
      installed: !!locate(),
      exePath: locate() || '',
      running: isRunning(),
      hostRunning: hostAlive(),
      lastStart,
      attached: attached ? { hwnd: String(attached.hwnd) } : null,
    };
  }

  /** 吸附：把千牛窗口贴到给定**屏幕物理像素**矩形，并抬到主窗之上 */
  async function attach(rect) {
    const r = rect || {};
    const x = Math.round(Number(r.x) || 0);
    const y = Math.round(Number(r.y) || 0);
    const w = Math.max(120, Math.round(Number(r.width) || 0));
    const h = Math.max(120, Math.round(Number(r.height) || 0));
    await startHost();
    const win = await findQianniuWindow();
    if (!win) throw new Error('未找到千牛主窗口（可能仍在启动中）');
    const main = hwndOf(getMainWindow());
    const hwnd = String(win.hwnd);
    // PLACE hwnd x y w h mainHwnd activate allowRestore cover
    const resp = await sendRaw(['PLACE', hwnd, x, y, w, h, main, 1, 1, 0].join('\t'), 8000);
    if (/^ERR/.test(resp)) throw new Error(resp.replace(/^ERR\t?/, ''));
    await sendRaw(['WAKE', hwnd].join('\t'), 6000);
    attached = { hwnd, rect: { x, y, width: w, height: h } };
    return { ok: true, hwnd, process: win.process, title: win.title };
  }

  /** 跟随：只改几何（拖动/改尺寸热路径，不做 Z 序，降卡顿） */
  async function follow(rect) {
    if (!attached || !hostAlive()) return { ok: false, msg: '未吸附' };
    const r = rect || {};
    const x = Math.round(Number(r.x) || 0);
    const y = Math.round(Number(r.y) || 0);
    const w = Math.max(120, Math.round(Number(r.width) || 0));
    const h = Math.max(120, Math.round(Number(r.height) || 0));
    const main = hwndOf(getMainWindow());
    const resp = await sendRaw(['FOLLOW', String(attached.hwnd), x, y, w, h, main].join('\t'), 6000);
    if (/^ERR/.test(resp)) return { ok: false, msg: resp };
    attached.rect = { x, y, width: w, height: h };
    return { ok: true };
  }

  /** 抬 Z 序（主窗被点击激活后防止盖住客户端） */
  async function zorder() {
    if (!attached || !hostAlive()) return { ok: false };
    const main = hwndOf(getMainWindow());
    await sendRaw(['ZORDER', String(attached.hwnd), main].join('\t'), 6000);
    return { ok: true };
  }

  /** 解除吸附：最小化千牛窗（对齐原厂切店语义） */
  async function release() {
    if (!hostAlive() || !attached) { attached = null; return { ok: true, msg: '无吸附' }; }
    try { await sendRaw(['RELEASE', String(attached.hwnd)].join('\t'), 6000); } catch (_) { /* ignore */ }
    attached = null;
    return { ok: true };
  }

  function stopHost() {
    try { if (hostAlive()) hostProc.stdin.write('QUIT\n'); } catch (_) { /* ignore */ }
    setTimeout(() => {
      try { if (hostProc && !hostProc.killed) hostProc.kill(); } catch (_) { /* ignore */ }
      hostProc = null;
    }, 300);
  }

  function dispose() {
    attached = null;
    stopHost();
  }

  return {
    locate, isRunning, start, status,
    attach, follow, zorder, release,
    ensureHostExe, csSourcePath, hostExePath: () => { try { return hostExePath(fs.readFileSync(csSourcePath(), 'utf8')); } catch (_) { return ''; } },
    dispose,
  };
}

module.exports = { createQnNativeHost, DEFAULT_DEBUG_PORT, QN_PROCESS };
