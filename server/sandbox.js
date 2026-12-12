// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/**
 * sandbox.js —— 逐路径沙箱：任务级快照 + 整体回滚
 *
 * 解决的问题（改前实测）：
 *   local-tools.js 只有「单文件覆盖前 .bak-<时间戳>」——AI 一轮任务改了 5 个文件、
 *   新建了 3 个，客户想「把刚才那次改动全撤了」只能自己一个个找 .bak 手动还原。
 *   fs_edit / append / exec_command / skill_script_run 全线没有「任务前状态」这个概念。
 *
 * 本模块的边界（只做快照与还原，不做权限判断）：
 *   · 权限/路径合法性仍由 local-tools.pathGuard 把关，本模块是**第二道保险**（排除清单）
 *   · 在 AsyncLocalStorage 作用域内记录；不在作用域内的写盘不记录（BFF 自身状态不污染快照）
 *   · 任何异常一律吞掉：快照失败绝不能让客户的正常写盘失败
 *
 * 数据布局：<dataDir>/sandbox/<cpId>/
 *   manifest.json          条目表（含 partial/skipped/统计）
 *   blobs/<sha1(abs)>      原文件内容（回滚目标）
 *   trash/<sha1(abs)>.<ts> 回滚时被删掉的新建文件（留证据，不直接销毁）
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

// ---------- 上限（超限降级为 partial，并如实告知客户「哪些没保住」） ----------
const SB_MAX_FILES = 400;                       // 单个 checkpoint 最多记多少个文件
const SB_MAX_BYTES = 256 * 1024 * 1024;         // 单个 checkpoint 最多存多少字节
const SB_TREE_MAX_FILES = 2000;                 // 目录快照最多扫多少个文件
const SB_TREE_MAX_BYTES = 128 * 1024 * 1024;    // 目录快照最多复制多少字节
const SB_TREE_MAX_DEPTH = 3;                    // 目录快照递归深度
const SB_TREE_TIMEOUT_MS = 8000;                // 目录快照总耗时上限（到点就停，标 partial）
const SB_KEEP = 20;                             // 最多保留多少个 checkpoint
const SB_TTL_MS = 7 * 24 * 3600 * 1000;         // 超过 7 天的 checkpoint 自动清

// 目录快照跳过：依赖/构建产物/版本库/缓存 —— 复制它们只会把磁盘写满，且回滚它们没有意义
const SKIP_DIR_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', 'env', '.cache', '.idea', '.vscode', 'coverage',
  'AppData', '$RECYCLE.BIN', 'System Volume Information',
]);

// 绝对不碰的目录（系统/程序目录）—— 与 local-tools 的 blockDirs 同口径，这里是第二道保险
function hardBlockRoots() {
  const roots = [];
  if (process.platform === 'win32') {
    const sys = process.env.SystemRoot || 'C:\\Windows';
    roots.push(sys, path.join(sys, 'System32'), path.join(sys, 'SysWOW64'));
    for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]) {
      if (pf) roots.push(pf);
    }
  } else {
    roots.push('/etc', '/usr', '/bin', '/sbin', '/boot', '/var/lib', '/System', '/Library');
  }
  return roots.map((r) => path.resolve(r));
}

const BLOCK_ROOTS = hardBlockRoots();

function isUnder(p, root) {
  const a = path.resolve(p);
  const b = path.resolve(root);
  return a === b || a.startsWith(b + path.sep);
}

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

function stamp() {
  const d = new Date();
  const z = (v) => String(v).padStart(2, '0');
  return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
}

function cpIdOf() {
  return 'cp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

class SandboxHub {
  constructor(opts) {
    opts = opts || {};
    this.dataDir = opts.dataDir || path.join(os.homedir(), '.autobuddy');
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.root = path.join(this.dataDir, 'sandbox');
    this.als = new AsyncLocalStorage();
    this.ready = false;
    this._cache = new Map();      // cpId -> manifest（内存态，写盘由 _save 负责）
  }

  // index.js 拿到真实 DATA_DIR 后调它接管单例（env 只是兜底）
  configure(opts) {
    opts = opts || {};
    if (opts.dataDir) {
      this.dataDir = opts.dataDir;
      this.root = path.join(this.dataDir, 'sandbox');
      this._cache.clear();
      this.ready = false;
    }
    if (typeof opts.log === 'function') this.log = opts.log;
    return this;
  }

  init() {
    if (this.ready) return this;
    try { fs.mkdirSync(this.root, { recursive: true }); } catch (_) {}
    this.ready = true;
    // 启动顺手清一轮过期 checkpoint（失败不影响启动）
    try { this.cleanup(); } catch (_) {}
    return this;
  }

  // ---------- 作用域 ----------
  // 用法：sandbox.runScope({ sessionId, deviceId, taskId }, () => agentLoop(...))
  // 整条 await 链都能读到同一个 store ⇒ 并发多任务不会串味（这是不用全局变量的原因）
  runScope(meta, fn) {
    const m = meta || {};
    const ctx = {
      cpId: cpIdOf(),
      sessionId: String(m.sessionId || ''),
      deviceId: String(m.deviceId || ''),
      taskId: String(m.taskId || ''),
      createdAt: Date.now(),
    };
    return this.als.run(ctx, fn);
  }

  current() {
    try { return this.als.getStore() || null; } catch (_) { return null; }
  }

  // ---------- 内部：manifest 读写 ----------
  /**
   * cpId 合法性闸（唯一入口）。
   * 为什么必须在这一层拦：`_dir()` 是 `path.join(root, cpId)`，cpId 一旦能带
   * `..`（或绝对路径），join 会把它**整个跳出去**——`discard('../../..')` 就变成
   * 对 root 之外的目录递归强删。cpId 来自调用方（任务/会话），不是可信常量，
   * 所以只在拼路径处拦已经晚了，必须在最上游一次性判死。
   * 取值口径：checkpoint id 由本模块自己生成，格式恒为 [a-z0-9_-]{1,64}，
   *   收紧到这个字符集不会拒掉任何合法 id。
   */
  _assertId(cpId) {
    const id = String(cpId == null ? '' : cpId);
    if (!/^[a-z0-9_-]{1,64}$/i.test(id)) {
      const e = new Error('checkpoint id 不合法：' + JSON.stringify(id).slice(0, 80));
      e.code = 'SB_BAD_ID';
      throw e;
    }
    // 双保险：拼出来的目录必须仍在 root 之下（防未来有人放宽上面的字符集）
    const dir = path.resolve(this.root, id);
    const base = path.resolve(this.root);
    if (dir !== base && dir.indexOf(base + path.sep) !== 0) {
      const e = new Error('checkpoint 目录越界：' + dir);
      e.code = 'SB_BAD_ID';
      throw e;
    }
    return { id, dir };
  }

  _dir(cpId) { return this._assertId(cpId).dir; }

  _fallbackManifest(ctx) {
    return {
      id: ctx.cpId,
      sessionId: ctx.sessionId,
      deviceId: ctx.deviceId,
      taskId: ctx.taskId,
      createdAt: ctx.createdAt,
      closedAt: null,
      partial: false,
      skipped: 0,
      bytes: 0,
      entries: {},        // abs -> { kind:'modify'|'create', blob, size, mtimeMs, at }
      trees: [],          // [{ root, files, bytes, partial }]
    };
  }

  _load(cpId) {
    if (this._cache.has(cpId)) return this._cache.get(cpId);
    const f = path.join(this._dir(cpId), 'manifest.json');
    try {
      const m = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (m && m.id) { this._cache.set(cpId, m); return m; }
    } catch (_) {}
    return null;
  }

  // 外部传入的 id 一律先过闸：非法就当作「没有这个 checkpoint」，绝不抛到调用栈上
  //   （对外接口的约定是「查不到就返回 null / ok:false」，不该因为入参脏而抛异常）
  _safeLoad(cpId) {
    try { return this._load(this._assertId(cpId).id); } catch (_) { return null; }
  }

  _save(m) {
    try {
      const dir = this._dir(m.id);
      fs.mkdirSync(dir, { recursive: true });
      const f = path.join(dir, 'manifest.json');
      const tmp = f + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(m));
      fs.renameSync(tmp, f);
      this._cache.set(m.id, m);
      return true;
    } catch (e) {
      this.log('manifest 落盘失败', e && e.message);
      return false;
    }
  }

  _manifestFor(ctx) {
    let m = this._load(ctx.cpId);
    if (!m) {
      m = this._fallbackManifest(ctx);
      this._save(m);
    }
    return m;
  }

  // ---------- 排除判定 ----------
  _excluded(abs) {
    const p = path.resolve(abs);
    if (isUnder(p, this.root)) return 'sandbox 自身目录';
    if (isUnder(p, this.dataDir)) return 'BFF 数据目录';
    for (const r of BLOCK_ROOTS) {
      if (isUnder(p, r)) return '系统/程序目录';
    }
    return '';
  }

  // ---------- 核心：写前登记 ----------
  // 必须在真正的写盘之前调用：记的是「原状」，即回滚目标
  async track(abs, opts) {
    try {
      const ctx = this.current();
      if (!ctx) return false;                  // 无作用域（BFF 内部写盘）⇒ 不记录
      const p = path.resolve(String(abs || ''));
      if (!p) return false;
      if (this._excluded(p)) return false;

      const m = this._manifestFor(ctx);
      if (m.entries[p]) return true;           // 同一 checkpoint 内只记第一次（那才是原状）
      if (Object.keys(m.entries).length >= SB_MAX_FILES) {
        m.partial = true; m.skipped += 1; this._save(m);
        return false;
      }

      let st = null;
      try { st = await fsp.stat(p); } catch (_) {}
      if (st && st.isDirectory()) return false;  // 目录不按文件处理

      const dir = this._dir(ctx.cpId);
      const blobDir = path.join(dir, 'blobs');
      fs.mkdirSync(blobDir, { recursive: true });

      if (!st) {
        // 原本不存在 ⇒ 回滚 = 删掉
        m.entries[p] = { kind: 'create', blob: '', size: 0, mtimeMs: 0, at: Date.now() };
        this._save(m);
        return true;
      }
      if (st.size > SB_MAX_BYTES || m.bytes + st.size > SB_MAX_BYTES) {
        m.partial = true; m.skipped += 1; this._save(m);
        return false;
      }
      const blob = path.join(blobDir, sha1(p));
      try {
        await fsp.copyFile(p, blob);
      } catch (e) {
        m.partial = true; m.skipped += 1; this._save(m);
        return false;
      }
      m.entries[p] = { kind: 'modify', blob: path.basename(blob), size: st.size, mtimeMs: st.mtimeMs || 0, at: Date.now() };
      m.bytes += st.size;
      this._save(m);
      return true;
    } catch (e) {
      this.log('track 异常（已忽略，不影响写盘）', e && e.message);
      return false;
    }
  }

  // ---------- 目录快照（exec_command / 技能脚本这类「不知道会改哪个文件」的路径） ----------
  async snapshotTree(root, opts) {
    try {
      const ctx = this.current();
      if (!ctx) return false;
      const o = opts || {};
      const base = path.resolve(String(root || ''));
      if (!base || this._excluded(base)) return false;
      const m = this._manifestFor(ctx);
      const t0 = Date.now();
      const budgetBytes = SB_TREE_MAX_BYTES;
      // 深度可按调用方收紧（exec_command 无 cwd 时只扫顶层，避免把客户主目录整个复制一遍）
      const maxDepth = Math.min(Math.max(parseInt(o.depth, 10) || SB_TREE_MAX_DEPTH, 1), 6);
      const tree = { root: base, files: 0, bytes: 0, partial: false, at: Date.now() };
      let count = 0;
      let bytes = 0;
      const self = this;

      async function walk(dir, depth) {
        if (depth > maxDepth) return;
        if (Date.now() - t0 > SB_TREE_TIMEOUT_MS) { tree.partial = true; return; }
        let items = [];
        try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
        for (const it of items) {
          if (Date.now() - t0 > SB_TREE_TIMEOUT_MS) { tree.partial = true; return; }
          const full = path.join(dir, it.name);
          if (self._excluded(full)) continue;
          if (it.isDirectory()) {
            if (SKIP_DIR_NAMES.has(it.name)) continue;
            await walk(full, depth + 1);
            continue;
          }
          if (!it.isFile()) continue;
          if (count >= SB_TREE_MAX_FILES) { tree.partial = true; return; }
          if (m.entries[full]) continue;                  // 已被精确登记过，以那份为准
          let st;
          try { st = await fsp.stat(full); } catch (_) { continue; }
          if (st.size > 8 * 1024 * 1024) { tree.partial = true; continue; }  // 单文件 >8MB 不复制
          if (bytes + st.size > budgetBytes) { tree.partial = true; return; }
          const dirCp = self._dir(ctx.cpId);
          const blobDir = path.join(dirCp, 'blobs');
          fs.mkdirSync(blobDir, { recursive: true });
          const blob = path.join(blobDir, sha1(full));
          try { await fsp.copyFile(full, blob); } catch (_) { tree.partial = true; continue; }
          m.entries[full] = { kind: 'modify', blob: path.basename(blob), size: st.size, mtimeMs: st.mtimeMs || 0, at: Date.now(), via: 'tree' };
          m.bytes += st.size;
          bytes += st.size;
          count += 1;
        }
      }

      await walk(base, 1);
      tree.files = count;
      tree.bytes = bytes;
      if (tree.partial) m.partial = true;
      m.trees.push(tree);
      this._save(m);
      return true;
    } catch (e) {
      this.log('snapshotTree 异常（已忽略）', e && e.message);
      return false;
    }
  }

  // ---------- 查询 ----------
  list(opts) {
    const o = opts || {};
    const out = [];
    let names = [];
    try { names = fs.readdirSync(this.root, { withFileTypes: true }).filter((d) => d.isDirectory() && /^cp[a-z0-9]+$/.test(d.name)).map((d) => d.name); } catch (_) {}
    for (const id of names) {
      const m = this._load(id);
      if (!m) continue;
      if (o.sessionId && m.sessionId !== o.sessionId) continue;
      const entries = Object.keys(m.entries || {});
      const changed = entries.length;
      const created = entries.filter((p) => m.entries[p].kind === 'create').length;
      out.push({
        id: m.id,
        sessionId: m.sessionId,
        taskId: m.taskId,
        createdAt: m.createdAt,
        closedAt: m.closedAt,
        changed,
        created,
        modified: changed - created,
        bytes: m.bytes,
        partial: !!m.partial,
        skipped: m.skipped || 0,
        files: entries.slice(0, 50),
      });
    }
    out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return out;
  }

  get(cpId) {
    const m = this._safeLoad(cpId);
    if (!m) return null;
    const entries = Object.keys(m.entries || {}).map((p) => ({
      path: p, kind: m.entries[p].kind, size: m.entries[p].size, via: m.entries[p].via || 'track',
    }));
    return { id: m.id, sessionId: m.sessionId, taskId: m.taskId, createdAt: m.createdAt, partial: !!m.partial, bytes: m.bytes, entries };
  }

  // ---------- 回滚 ----------
  // 口径：modify ⇒ 用 blob 覆盖回原状（回滚前先把「当前内容」存进 trash 当后悔药）
  //       create ⇒ 删掉（不硬删，移进 trash，客户还能捡回来）
  async rollback(cpId) {
    const m = this._safeLoad(cpId);
    if (!m) return { ok: false, error: 'checkpoint_not_found', restored: 0, removed: 0, failed: [] };
    const dir = this._dir(m.id);
    const trashDir = path.join(dir, 'trash');
    const failed = [];
    let restored = 0;
    let removed = 0;

    for (const p of Object.keys(m.entries || {})) {
      const e = m.entries[p];
      try {
        if (e.kind === 'modify') {
          const blob = path.join(dir, 'blobs', String(e.blob || ''));
          if (!e.blob || !fs.existsSync(blob)) { failed.push({ path: p, reason: 'blob_missing' }); continue; }
          // 后悔药：回滚前把当前内容留一份
          try {
            if (fs.existsSync(p)) {
              fs.mkdirSync(trashDir, { recursive: true });
              fs.copyFileSync(p, path.join(trashDir, sha1(p) + '.' + stamp() + '.before-rollback'));
            }
          } catch (_) {}
          const parent = path.dirname(p);
          try { fs.mkdirSync(parent, { recursive: true }); } catch (_) {}
          const tmp = path.join(parent, '.ab-rb-' + process.pid + '-' + Date.now() + '.tmp');
          await fsp.copyFile(blob, tmp);
          await fsp.rename(tmp, p);
          try { if (e.mtimeMs) await fsp.utimes(p, new Date(), new Date(e.mtimeMs)); } catch (_) {}
          restored += 1;
        } else if (e.kind === 'create') {
          if (!fs.existsSync(p)) continue;
          try {
            fs.mkdirSync(trashDir, { recursive: true });
            fs.renameSync(p, path.join(trashDir, sha1(p) + '.' + stamp() + '.new-file'));
          } catch (_) {
            await fsp.unlink(p);
          }
          removed += 1;
        }
      } catch (err) {
        failed.push({ path: p, reason: (err && err.message) || 'error' });
      }
    }

    m.closedAt = Date.now();
    m.rolledBackAt = Date.now();
    this._save(m);

    // 留痕：回滚也是一次动作，必须可审计
    try {
      fs.appendFileSync(path.join(this.dataDir, 'sandbox-audit.jsonl'), JSON.stringify({
        at: Date.now(), op: 'rollback', cpId: m.id, sessionId: m.sessionId, taskId: m.taskId,
        restored, removed, failed: failed.length,
      }) + '\n');
    } catch (_) {}

    return {
      ok: failed.length === 0,
      cpId: m.id,
      restored,
      removed,
      failed,
      partial: !!m.partial,
      skipped: m.skipped || 0,
    };
  }

  discard(cpId) {
    let id;
    try {
      id = this._assertId(cpId).id;     // 非法 id 在这里就被拒，绝不让 rmSync 拿到
      fs.rmSync(this._dir(id), { recursive: true, force: true });
      this._cache.delete(id);
      return { ok: true, cpId: id };
    } catch (e) {
      return { ok: false, cpId: id || String(cpId || ''), error: (e && e.message) || 'error', code: (e && e.code) || 'SB_ERR' };
    }
  }

  // 只清磁盘上已过期的；内存缓存同步丢弃
  cleanup() {
    let names = [];
    try { names = fs.readdirSync(this.root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return 0; }
    const now = Date.now();
    const alive = [];
    for (const n of names) {
      const m = this._load(n);
      const born = m ? m.createdAt : (() => { try { return fs.statSync(path.join(this.root, n)).mtimeMs; } catch (_) { return now; } })();
      if (now - born > SB_TTL_MS) {
        try { fs.rmSync(path.join(this.root, n), { recursive: true, force: true }); } catch (_) {}
        this._cache.delete(n);
      } else {
        alive.push({ n, born });
      }
    }
    // 超过保留数：最旧的先清
    alive.sort((a, b) => a.born - b.born);
    while (alive.length > SB_KEEP) {
      const x = alive.shift();
      try { fs.rmSync(path.join(this.root, x.n), { recursive: true, force: true }); } catch (_) {}
      this._cache.delete(x.n);
    }
    return alive.length;
  }
}

// 单例：index.js 启动时 init({ dataDir })，local-tools.js 直接 require 复用同一个实例
const hub = new SandboxHub({
  dataDir: (() => {
    try { return process.env.BFF_DATA_DIR || path.join(os.homedir(), '.autobuddy'); } catch (_) { return path.join(os.homedir(), '.autobuddy'); }
  })(),
});

module.exports = {
  SandboxHub,
  sandbox: hub,
  SB_MAX_FILES,
  SB_MAX_BYTES,
  SB_KEEP,
};
