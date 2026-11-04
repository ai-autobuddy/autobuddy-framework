// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// udl-preload.js —— 只给「超级直播」子系统视图用的 preload
//
// 为什么单独一个 preload：
//   subsystem-host.js 创建的 WebContentsView 默认不带 preload（完全隔离），
//   而面板需要①引擎根目录 ②侧车令牌 ③拉起/停止侧车的能力。
//   与其把这些能力开放给所有子系统，不如只给 udl 这一个视图挂最小面。
//
// 安全边界：
//   · 只暴露 4 个方法，无可执行任意代码的通道；
//   · 令牌只能通过 getToken() 取，且仅在本视图内可见，不写 localStorage；
//   · 不做任何 DOM 注入，面板逻辑全在页面侧。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('udlAPI', {
  // 拉起引擎侧车（幂等：已在跑会直接返回同一个端口）
  start: (opts) => ipcRenderer.invoke('udl:bridge-start', opts || {}),
  // 停止侧车及其子进程树
  stop: () => ipcRenderer.invoke('udl:bridge-stop'),
  // 运行状态：{alive, port, engineRoot, uptimeMs, lastErr}
  status: () => ipcRenderer.invoke('udl:bridge-status'),
  // 本次会话的随机令牌（仅内存，不落盘）
  getToken: () => ipcRenderer.invoke('udl:bridge-token'),
  // 【C.038R 2026-11-02】壳内一号通登录态（只读）
  getYhtToken: () => ipcRenderer.invoke('yht:token'),
  // 本机原生「选文件 / 选目录」对话框（2026-11-01 新增）
  // 契约与 pywebview 的 select_file 一致：{status:'success', file_path} / {status:'cancel'}
  // 用途：原厂 SPA 的「本地上传 / 叠加视频」等按钮靠它拿绝对路径；
  // 引擎跑成无头侧车后没有 pywebview 窗口，只能由壳主进程代弹。
  pickFile: (opts) => ipcRenderer.invoke('udl:pick-file', opts || {}),
  // 是否跑在桌面壳里（浏览器直开面板时为 undefined）
  isShell: true
});
