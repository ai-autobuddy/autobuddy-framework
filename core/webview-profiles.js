// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// B3（C.801）—— WebView/WebContentsView 统一权限档位表（resource-manager 与 subsystem-host 共用）
// 设计：缺省最严档（sandbox:true、preload:false、nodeIntegration:false）。
// 任何子系统确需旧能力（特权桥 preload、VM 稳定性关沙箱）必须在 WEBVIEW_PROFILES 显式登记，
// 由宿主自行确认并承担 WARN 留痕；未登记=最严档。此表仅宿主源码修改，不开放远程/文件改写。
'use strict';

const WEBVIEW_PROFILES = {
  // 过渡档示例（仅当宿主确需时开启，删注释即生效）：
  // welcome: { sandbox: false, preload: true, nodeIntegration: false },
};

// 安全档默认实现
function webviewProfile(id) {
  const p = WEBVIEW_PROFILES[String(id || '')];
  return p || { sandbox: true, preload: false, nodeIntegration: false };
}

// 把一个档位应用到 webPreferences（就地修改，返回改动摘要供日志）
function applyProfile(webPreferences, prof, preloadPath) {
  const out = [];
  if (webPreferences.sandbox !== (prof.sandbox !== false)) {
    webPreferences.sandbox = prof.sandbox !== false;
    if (!webPreferences.sandbox) out.push('sandbox=false');
  }
  webPreferences.nodeIntegration = prof.nodeIntegration === true;
  webPreferences.contextIsolation = true;
  if (prof.preload) {
    if (!webPreferences.preload && preloadPath) webPreferences.preload = preloadPath;
  } else {
    // 非过渡档：渲染侧自带 preload 一律剥离，堵住 <webview preload=...> 旁路
    if (webPreferences.preload) out.push('preload-stripped');
    delete webPreferences.preload;
  }
  return out;
}

module.exports = { WEBVIEW_PROFILES, webviewProfile, applyProfile };
