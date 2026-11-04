// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// udl-engine-guide-preload.js —— 只给「超级直播引擎安装向导」窗口用
//
// 安全边界：只暴露 14 个方法，全部是 invoke（请求-响应），没有事件通道、没有任意代码执行面。
//   · 不碰文件系统写操作（读探测结果、打开目录、选文件夹、开浏览器，仅此而已）；
//     唯一的写盘动作是 installStart —— 它只在客户明确点了「一键装好」并选了文件夹之后才被调用，
//     且合并/解压/就位的每一步都在主进程里受约束（不删原始分卷、目标非空不覆盖）。
//   · 不把整块 ipcRenderer 交出去，页面拿不到其它通道名。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('udlEngineAPI', {
  // 全量探测：装机状态 / 缺失项 / 磁盘 / 显卡 / 分卷清单（全部实测）
  probe: () => ipcRenderer.invoke('udl-engine:probe'),
  // 重新探测（「我已装好，检查一下」）
  recheck: () => ipcRenderer.invoke('udl-engine:recheck'),
  // 在资源管理器里打开引擎目录（可传具体路径，不传则打开引擎根）
  reveal: (p) => ipcRenderer.invoke('udl-engine:reveal', p || ''),
  // 选一个文件夹（只取路径填进命令文本，不写盘、不创建）
  pickDir: () => ipcRenderer.invoke('udl-engine:pick-dir'),
  // 用系统默认浏览器打开一条直链（只允许 https）
  openUrl: (url) => ipcRenderer.invoke('udl-engine:open-url', url),
  // 关窗并进入直播系统
  enter: () => ipcRenderer.invoke('udl-engine:enter'),
  // 只关窗
  close: () => ipcRenderer.invoke('udl-engine:close'),
  // 写系统剪贴板（走主进程：窗口失焦时浏览器的 clipboard API 会被拒，会变成假成功）
  copy: (text) => ipcRenderer.invoke('udl-engine:copy', text),
  // ---- 半自动收尾：选好文件夹后一键装好（合并 / 校验 / 解压 / 就位）
  installStart: (dir) => ipcRenderer.invoke('udl-engine:install-start', dir || ''),
  installStatus: () => ipcRenderer.invoke('udl-engine:install-status'),
  installCancel: () => ipcRenderer.invoke('udl-engine:install-cancel'),
  // ---- 检查更新（C.303）：查（只读远端清单）／装（后台跑，立刻返回）／查进度（轮询）
  //   三者仍是纯 invoke，没有事件订阅，边界与上面 11 条一致。
  checkUpdate: () => ipcRenderer.invoke('udl-engine:check-update'),
  applyUpdate: () => ipcRenderer.invoke('udl-engine:apply-update'),
  updateStatus: () => ipcRenderer.invoke('udl-engine:update-status'),
  isShell: true,
});
