// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/*
 * P8 · Unified Agent Runtime —— 智能体接管框架 · 基础运行时（P8a：注册表 + 只读探测 + 授权状态）
 * ---------------------------------------------------------------------------------------------
 * 设计目标：让"子系统"从"自家 Web 子系统的陈列柜"升级为"统一接管外部智能体的入口"。
 * 本模块是 P8a 阶段的落地骨架，**只做只读能力**：加载清单 → 探测本机 → 记录授权状态。
 * 不执行任何外部智能体命令（执行能力属 P8b 的 proc-host + Adapter，默认关闭）。
 *
 * 用法（程序内）：
 *   const { createAgentRuntime } = require('./agent-runtime');
 *   const rt = createAgentRuntime({ shellRoot: __dirname, log: console.log });
 *   await rt.init();
 *   rt.list();                       // [{id,name,kind,installed,path,granted,permission}]
 *   await rt.detect();               // 重新探测全部
 *   rt.grant('claude', 'confirm');   // 记录授权（写本机 registry.json）
 *
 * 用法（命令行自检，零依赖）：
 *   node agent-runtime.js list            # 列出内置清单 + 安装/授权状态
 *   node agent-runtime.js detect          # 只读探测本机已安装智能体
 *   node agent-runtime.js detect claude   # 探测单个
 *
 * 安全基线：仅 `where`/`which` 与路径存在性检查；参数数组化；凭据不落盘；全程不发网络请求。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SPEC_DEFAULT = {
  registryDir: path.join(os.homedir(), '.autobuddy', 'agents'),
  defaultPermission: 'confirm',
  permissionLevels: ['readonly', 'confirm', 'trusted'],
};

// 展开 %ENV% (Windows) 与 ~ (跨平台)；不支持时原样返回
function expandVars(p) {
  if (!p) return p;
  let s = String(p);
  s = s.replace(/%([^%]+)%/g, (_, n) => process.env[n] || process.env[n.toUpperCase()] || '');
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    s = path.join(os.homedir(), s.slice(1));
  }
  return s;
}

// 只读命令探测：Windows 用 where；优先返回可 spawn 的 .cmd/.exe（与 main.js detectCmd 同策略）
function which(name) {
  return new Promise((resolve) => {
    const bin = process.platform === 'win32' ? 'where' : 'which';
    execFile(bin, [name], { timeout: 3000 }, (err, stdout) => {
      const lines = (err || !stdout || !stdout.trim())
        ? []
        : stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      let cmd = null;
      // 1) 优先真实存在的 .cmd / .exe
      for (const c of lines) {
        if (/\.(cmd|exe)$/i.test(c) && fs.existsSync(c)) { cmd = c; break; }
      }
      // 2) 兜底：同目录 .cmd 变体，最后用真实存在的原文件
      if (!cmd) {
        for (const c of lines) {
          const alt = c + '.cmd';
          if (fs.existsSync(alt)) { cmd = alt; break; }
          if (fs.existsSync(c)) { cmd = c; break; }
        }
      }
      resolve(cmd);
    });
  });
}

function safeReadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); return true; } catch (e) { return false; }
}

function createAgentRuntime(opts) {
  opts = opts || {};
  const shellRoot = opts.shellRoot || __dirname;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const bundledFile = opts.bundledFile || path.join(shellRoot, 'vendor', 'autobuddy', 'agent-adapters', 'builtin.json');

  const state = {
    spec: null,
    adapters: new Map(),   // id -> manifest
    user: {},              // id -> { granted, level, path, installed, detectedAt }
    probes: {},            // id -> { installed, path, lastProbe }
    ready: false,
  };

  function loadSpec() {
    const doc = safeReadJson(bundledFile);
    if (!doc || !Array.isArray(doc.adapters)) {
      throw new Error('无法加载内置适配器清单: ' + bundledFile);
    }
    state.spec = {
      ...SPEC_DEFAULT,
      ...(doc.runtime || {}),
    };
    state.spec.registryDir = expandVars(state.spec.registryDir);
    state.spec.registryFile = state.spec.registryFile
      ? expandVars(state.spec.registryFile)
      : path.join(state.spec.registryDir, 'registry.json');
    for (const a of doc.adapters) {
      if (a && a.id) state.adapters.set(a.id, a);
    }
    // 合并用户自定义/覆盖（~/.autobuddy/agents/user/*.json）
    const userDir = state.spec.userDir ? expandVars(state.spec.userDir) : path.join(state.spec.registryDir, 'user');
    try {
      if (fs.existsSync(userDir)) {
        for (const f of fs.readdirSync(userDir)) {
          if (!/\.json$/i.test(f)) continue;
          const m = safeReadJson(path.join(userDir, f));
          if (m && m.id) state.adapters.set(m.id, m); // 用户覆盖内置
        }
      }
    } catch (e) { log('[agent-runtime] 读取用户适配器失败: ' + e.message); }
  }

  function loadUserState() {
    const f = state.spec.registryFile;
    state.user = safeReadJson(f) || {};
    if (typeof state.user !== 'object' || Array.isArray(state.user)) state.user = {};
  }

  function saveUserState() {
    try {
      ensureDir(state.spec.registryDir);
      fs.writeFileSync(state.spec.registryFile, JSON.stringify(state.user, null, 2), 'utf8');
      return true;
    } catch (e) { log('[agent-runtime] 写注册表失败: ' + e.message); return false; }
  }

  // 只读探测单个适配器（不执行、不安装）
  async function probeOne(id) {
    const m = state.adapters.get(id);
    if (!m) return null;
    const det = m.detect || {};
    let found = null;
    // 1) 命令名探测（首选）
    for (const name of (det.cmd || [])) {
      if (!name) continue;
      const p = await which(name);
      if (p) { found = p; break; }
    }
    // 2) 常见路径兜底
    if (!found) {
      for (const raw of (det.paths || [])) {
        const p = expandVars(raw);
        try { if (p && fs.existsSync(p)) { found = p; break; } } catch (e) { /* noop */ }
      }
    }
    state.probes[id] = { installed: !!found, path: found, lastProbe: Date.now() };
    return state.probes[id];
  }

  const api = {
    async init() {
      loadSpec();
      loadUserState();
      state.ready = true;
      return api.list();
    },

    // 同步返回当前快照（含探测结果 + 授权状态）；探测需先 await detect()
    list() {
      const out = [];
      for (const [id, m] of state.adapters) {
        const u = state.user[id] || {};
        const pr = state.probes[id] || {};
        out.push({
          id,
          name: m.name || id,
          vendor: m.vendor || '',
          kind: m.kind || 'cli',
          icon: m.icon || 'i-bot',
          capabilities: m.capabilities || [],
          permission: (m.permission && m.permission.level) || state.spec.defaultPermission,
          installed: pr.installed != null ? pr.installed : (u.installed || false),
          path: pr.path || u.path || null,
          granted: !!u.granted,
          level: u.level || null,
          builtin: !!(m.notes !== undefined || true),
        });
      }
      return out.sort((a, b) => (b.installed - a.installed) || a.name.localeCompare(b.name));
    },

    // 探测全部（或指定），只读
    async detect(ids) {
      const targets = ids && ids.length ? ids : Array.from(state.adapters.keys());
      const res = [];
      for (const id of targets) {
        const r = await probeOne(id);
        if (r) res.push({ id, ...r });
      }
      return res;
    },

    // 记录授权（P8a：仅状态；P8b 才据此放行执行）
    grant(id, level) {
      if (!state.adapters.has(id)) return { ok: false, err: 'unknown-agent' };
      const lv = state.spec.permissionLevels.includes(level) ? level : state.spec.defaultPermission;
      state.user[id] = Object.assign({}, state.user[id], { granted: true, level: lv, grantedAt: Date.now() });
      const ok = saveUserState();
      return { ok, id, level: lv };
    },

    revoke(id) {
      if (state.user[id]) {
        state.user[id].granted = false;
        saveUserState();
      }
      return { ok: true, id };
    },

    get(id) { return state.adapters.get(id) || null; },
    userState() { return state.user; },
    _state: state,
  };

  return api;
}

module.exports = { createAgentRuntime, which, expandVars };

// ---------------------------------------------------------------------------
// 命令行自检入口（仅在直接运行时触发；被 require 时不执行）
// ---------------------------------------------------------------------------
if (require.main === module) {
  (async () => {
    const rt = createAgentRuntime({ shellRoot: __dirname, log: (m) => console.log(m) });
    await rt.init();
    const cmd = process.argv[2] || 'list';

    const pad = (s, n) => { s = String(s == null ? '' : s); return s + ' '.repeat(Math.max(0, n - s.length)); };

    if (cmd === 'detect') {
      const only = process.argv.slice(3);
      const res = await rt.detect(only);
      console.log('\n== 只读探测结果 ==');
      for (const r of res) {
        console.log(`${r.installed ? '[✓]' : '[ ]'} ${pad(r.id, 16)} ${r.path || '(未安装)'}`);
      }
      const hit = res.filter((r) => r.installed).length;
      console.log(`\n命中: ${hit} / ${res.length}`);
      return;
    }

    // 默认 list：先探测再展示
    await rt.detect();
    const rows = rt.list();
    console.log('\n== Agent Runtime · 内置清单（P8a 只读） ==');
    console.log(`${pad('ID', 18)}${pad('名称', 20)}${pad('类型', 6)}${pad('已装', 6)}${pad('授权', 6)}路径`);
    console.log('-'.repeat(90));
    for (const r of rows) {
      console.log(`${pad(r.id, 18)}${pad(r.name, 20)}${pad(r.kind, 6)}${pad(r.installed ? 'Y' : '-', 6)}${pad(r.granted ? r.level : '-', 6)}${r.path || ''}`);
    }
    console.log(`\n共 ${rows.length} 个内置适配器；本机已装 ${rows.filter((r) => r.installed).length} 个。`);
    console.log(`注册表: ${rt._state.spec.registryFile}`);
  })().catch((e) => { console.error('[agent-runtime] 运行失败:', e.message); process.exit(1); });
}
