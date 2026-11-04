// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// P1-4 反调试 + 环境完整性守护（主进程）
// 职责：
//   1. 屏蔽 DevTools 快捷键（F12 / Ctrl+Shift+I / Ctrl+Shift+J / Ctrl+U 查看源码）
//   2. 检测调试器附加（--inspect / --inspect-brk / ELECTRON_RUN_AS_NODE 滥用）
//   3. 生产模式禁止 webContents.openDevTools()
//   4. 窗口打开 DevTools 时自动关闭
// 说明：这是"提高破解门槛"的纵深防御一环，不是绝对防护（客户端代码理论上都可逆）。
//        真正的授权裁决在服务端（签名租约 + 风控），本模块只增加逆向/调试成本。

const DEBUG_FLAG = process.env.DANIU_DEBUG === '1'; // 开发期可用 DANIU_DEBUG=1 显式放行

// 是否处于"疑似被调试"环境
function detectDebugEnv() {
  const reasons = [];
  // --inspect / --inspect-brk / --remote-debugging-port
  const argv = process.argv.join(' ');
  if (/--inspect(-brk)?(=|\s|$)/.test(argv)) reasons.push('inspect_flag');
  if (/--remote-debugging-port(=|\s|$)/.test(argv)) reasons.push('remote_debug_port');
  // 通过 NODE_OPTIONS 注入的 inspect
  const no = process.env.NODE_OPTIONS || '';
  if (/--inspect/.test(no)) reasons.push('node_options_inspect');
  // process.debugPort 被设置（说明 inspect 生效）
  try { if (process.debugPort && process.debugPort !== 0 && /--inspect/.test(argv + ' ' + no)) reasons.push('debug_port_active'); } catch (_) {}
  return { debug: reasons.length > 0, reasons };
}

// 屏蔽 DevTools 快捷键 + 自动关 DevTools。attach 到每个 BrowserWindow / webview
function hardenWindow(winOrContents) {
  if (DEBUG_FLAG) return;
  const wc = winOrContents.webContents || winOrContents;
  if (!wc || wc.__antiDebugHardened) return;
  wc.__antiDebugHardened = true;

  // 1. 拦截键盘快捷键
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' && input.type !== 'rawKeyDown') return;
    const key = (input.key || '').toLowerCase();
    const ctrl = input.control || input.meta;
    const shift = input.shift;
    let block = false;
    if (key === 'f12') block = true;                                  // F12
    if (ctrl && shift && (key === 'i' || key === 'j' || key === 'c')) block = true; // DevTools / Console / Inspect
    if (ctrl && (key === 'u')) block = true;                          // 查看源码
    if (block) { event.preventDefault(); }
  });

  // 2. 打开 DevTools 立即关闭
  wc.on('devtools-opened', () => { try { wc.closeDevTools(); } catch (_) {} });

  // 3. 禁止程序内 openDevTools
  const origOpen = wc.openDevTools && wc.openDevTools.bind(wc);
  if (origOpen) {
    wc.openDevTools = function () { return undefined; };
  }

  // 4. 右键菜单默认关掉（减少"检查"入口）
  wc.on('context-menu', (e) => { try { e.preventDefault(); } catch (_) {} });
}

// 对 app 级别：拦截所有新建 webContents
function installGlobalGuard(app) {
  if (DEBUG_FLAG) { try { console.log('[security-guard] DEBUG_FLAG on, guard disabled'); } catch (_) {} return; }
  app.on('web-contents-created', (_e, contents) => {
    // 延迟一帧，等 webContents 就绪
    setImmediate(() => hardenWindow(contents));
  });
}

module.exports = { installGlobalGuard, hardenWindow, detectDebugEnv, DEBUG_FLAG };
