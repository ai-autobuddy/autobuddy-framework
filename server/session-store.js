// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// AutoBuddy SQLite 会话存储（D9）
// 用法：const store = new SessionStore(); store.save(sessionId, messages); store.load(sessionId);

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

let Database;
try {
  Database = require('better-sqlite3');
} catch {
  Database = null;
}

// v307 P9d：会话标签工具（JSON 存数组；SQLite 存逗号分隔字符串）。
// 统一规范：最多 6 个标签，每个去空白后 ≤12 字。
function _normTags(tags) {
  return (Array.isArray(tags) ? tags : [])
    .map(x => String(x || '').trim().slice(0, 12))
    .filter(Boolean)
    .slice(0, 6);
}
function _parseTags(v) {
  if (Array.isArray(v)) return _normTags(v);
  const s = String(v == null ? '' : v).trim();
  if (!s) return [];
  return _normTags(s.split(','));
}

/**
 * 会话库落盘位置（2026-12-12 修9）
 * 原先是 path.join(__dirname, 'sessions.db') —— 也就是**程序安装目录**。
 * 三个问题：
 *   ① 安装目录在 Windows 上常是 C:\Program Files\... 或只读介质（U 盘发行）⇒ 写不进去，
 *      于是静默退化成内存/JSON，用户以为「会话丢了」；
 *   ② 会话正文里必然有用户的提问内容，存进程序目录会被整目录备份/打包/上传带走；
 *   ③ 升级覆盖安装时，旧会话库可能被安装器一并删掉。
 * 正确位置是用户数据目录（各平台惯例位置），并按目录权限只给当前用户。
 */
function resolveDataDir() {
  const fromEnv = process.env.BFF_DATA_DIR || process.env.AB_DATA_DIR;
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
  const home = (() => { try { return require('node:os').homedir(); } catch (_) { return ''; } })();
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
    if (base) return path.join(base, 'DaNiuAI', 'AutoBuddy');
    return path.join(home || '.', '.autobuddy');
  }
  if (process.platform === 'darwin') return path.join(home || '.', 'Library', 'Application Support', 'DaNiuAI', 'AutoBuddy');
  const xdg = process.env.XDG_DATA_HOME || (home ? path.join(home, '.local', 'share') : '');
  return path.join(xdg || '.', 'daniuai', 'autobuddy');
}

/** 目录建好并收紧权限（Windows 走 ACL 语义的 mode 参数是空操作，靠用户目录本身隔离） */
function ensurePrivateDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  } catch (e) {
    const err = new Error('无法创建或收紧会话数据目录权限: ' + dir + '（' + e.message + '）');
    err.code = 'SESSION_DATA_DIR_ERROR';
    err.cause = e;
    throw err;
  }
  return dir;
}

function persistenceError(action, file, cause) {
  const err = new Error('会话' + action + '失败: ' + file + '（' + cause.message + '）');
  err.code = action === '读取' ? 'SESSION_READ_FAILED'
    : action === '删除' ? 'SESSION_DELETE_FAILED' : 'SESSION_SAVE_FAILED';
  err.cause = cause;
  return err;
}

class SessionStore {
  constructor(dbPath) {
    // 显式传入的路径优先（测试/多实例用）；没传就落到用户数据目录，绝不再往程序目录写
    this.dataDir = null;
    if (!dbPath) {
      this.dataDir = ensurePrivateDir(resolveDataDir());
      dbPath = path.join(this.dataDir, 'sessions.db');
    }
    this.dbPath = dbPath || path.join(__dirname, 'sessions.db');
    this.db = null;
    this.useSqlite = false;

    // 显式传入 .json 路径时只能走 JSON 存储：better-sqlite3 会无视后缀直接在
    // 该路径建出 SQLite 库，紧接着 JSON 读取把二进制库当坏 JSON 隔离并抛错。
    // 没装 better-sqlite3 时（如未编译原生模块）一律 JSON，与平台无关。
    const jsonOnly = /\.json$/i.test(this.dbPath);
    if (Database && !jsonOnly) {
      try {
        this.db = new Database(this.dbPath);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            created_at INTEGER DEFAULT (strftime('%s', 'now')),
            updated_at INTEGER DEFAULT (strftime('%s', 'now')),
            data TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);
        `);
        // 2026-09-18 补列：title / pinned（幂等，老库自动升级）
        // 此前 rename/pin 只写 jsonData，SQLite 模式下 list 不读 jsonData → 重命名/置顶"看似没生效"
        try { this.db.exec(`ALTER TABLE sessions ADD COLUMN title TEXT DEFAULT ''`); } catch (_) {}
        try { this.db.exec(`ALTER TABLE sessions ADD COLUMN pinned INTEGER DEFAULT 0`); } catch (_) {}
        // v307 P9d 补列：收藏 / 标签（幂等，老库自动升级）
        try { this.db.exec(`ALTER TABLE sessions ADD COLUMN starred INTEGER DEFAULT 0`); } catch (_) {}
        try { this.db.exec(`ALTER TABLE sessions ADD COLUMN tags TEXT DEFAULT ''`); } catch (_) {}
        this.useSqlite = true;
        console.log(`[SessionStore] SQLite 模式: ${this.dbPath}`);
      } catch (e) {
        console.warn(`[SessionStore] SQLite 初始化失败: ${e.message}，fallback 到 JSON 文件`);
        try { if (this.db) this.db.close(); } catch (_) {}
        this.db = null;
        this.useSqlite = false;
      }
    } else if (jsonOnly) {
      console.log('[SessionStore] JSON 会话存储: ' + this.dbPath);
    } else {
      console.log('[SessionStore] better-sqlite3 未安装，fallback 到 JSON 文件');
    }

    // JSON fallback
    this.jsonPath = this.dbPath.replace(/\.db$/, '.json');
    this.jsonData = this._loadJson();
  }

  _loadJson() {
    if (!fs.existsSync(this.jsonPath)) return {};
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.jsonPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('会话 JSON 顶层必须是对象');
      return parsed;
    } catch (e) {
      // 原文件保留证据，绝不把损坏当成空库后由下一次保存覆盖。恢复副本也做解析校验，
      // 防止坏副本重新把故障掩盖掉；没有可用副本就明确抛错，由用户/宿主决定如何恢复。
      const quarantine = this.jsonPath + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(4).toString('hex');
      try { fs.copyFileSync(this.jsonPath, quarantine, fs.constants.COPYFILE_EXCL); } catch (_) {}
      const backup = this.jsonPath + '.bak';
      try {
        const restored = JSON.parse(fs.readFileSync(backup, 'utf8'));
        if (!restored || typeof restored !== 'object' || Array.isArray(restored)) throw new Error('备份顶层必须是对象');
        console.error('[SessionStore] 会话 JSON 损坏，已隔离到 ' + quarantine + '，从已验证备份恢复: ' + backup);
        return restored;
      } catch (backupError) {
        const err = persistenceError('读取', this.jsonPath, e);
        err.code = 'SESSION_JSON_CORRUPT';
        err.quarantinePath = quarantine;
        err.backupPath = backup;
        throw err;
      }
    }
  }

  _atomicWriteJson(data) {
    const dir = path.dirname(this.jsonPath);
    ensurePrivateDir(dir);
    const text = JSON.stringify(data, null, 2);
    const tmp = this.jsonPath + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
    let fd = null;
    const cleanup = () => { try { fs.unlinkSync(tmp); } catch (_) {} };
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = null;

      // 保留上一份完整文件。tmp/backup 均独占创建，不能跟随攻击者预置的链接。
      const backup = this.jsonPath + '.bak';
      if (fs.existsSync(this.jsonPath)) {
        const backupTmp = backup + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
        try {
          fs.copyFileSync(this.jsonPath, backupTmp, fs.constants.COPYFILE_EXCL);
          try { fs.chmodSync(backupTmp, 0o600); } catch (_) {}
          try { fs.renameSync(backupTmp, backup); }
          catch (e) {
            if (process.platform !== 'win32' || !fs.existsSync(backup)) throw e;
            fs.unlinkSync(backup);
            fs.renameSync(backupTmp, backup);
          }
        } finally { try { fs.unlinkSync(backupTmp); } catch (_) {} }
      }
      try { fs.renameSync(tmp, this.jsonPath); }
      catch (e) {
        // Windows 的 rename 不覆盖既有目标。替换失败后旧文件仍在，不返回假成功。
        if (process.platform !== 'win32' || !fs.existsSync(this.jsonPath)) throw e;
        fs.unlinkSync(this.jsonPath);
        fs.renameSync(tmp, this.jsonPath);
      }
      try {
        const dfd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      } catch (_) { /* 部分 Windows 文件系统不支持目录 fsync；文件 fsync 已完成 */ }
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
      cleanup();
      throw persistenceError('保存', this.jsonPath, e);
    }
  }

  _saveJson() {
    // 快照序列化成功后才改内存；写盘失败时调用方恢复旧值，保证“内存成功、磁盘失败”不会伪装成已保存。
    const text = JSON.stringify(this.jsonData, null, 2);
    this._atomicWriteJson(JSON.parse(text));
  }

  _commitJson(sessionId, previous, hadPrevious) {
    try { this._saveJson(); }
    catch (e) {
      if (hadPrevious) this.jsonData[sessionId] = previous;
      else delete this.jsonData[sessionId];
      throw e;
    }
    return true;
  }

  save(sessionId, messages) {
    const data = JSON.stringify(messages);
    const now = Math.floor(Date.now() / 1000);

    if (this.useSqlite) {
      try {
        const stmt = this.db.prepare(`
          INSERT INTO sessions (id, data, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET data=?, updated_at=?
        `);
        stmt.run(sessionId, data, now, data, now);
        return true;
      } catch (e) {
        // SQLite 故障不能先改内存再悄悄退回 JSON；显式报错，让上层保留原会话状态。
        throw persistenceError('保存', this.dbPath, e);
      }
    }

    const hadPrevious = Object.prototype.hasOwnProperty.call(this.jsonData, sessionId);
    const previous = this.jsonData[sessionId];
    this.jsonData[sessionId] = Object.assign({}, previous || {}, { data: messages, updated_at: now });
    return this._commitJson(sessionId, previous, hadPrevious);
  }

  delete(sessionId) {
    if (this.useSqlite) {
      try {
        const result = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
        return result.changes > 0;
      } catch (e) { throw persistenceError('删除', this.dbPath, e); }
    }
    if (!Object.prototype.hasOwnProperty.call(this.jsonData, sessionId)) return false;
    const previous = this.jsonData[sessionId];
    delete this.jsonData[sessionId];
    return this._commitJson(sessionId, previous, true);
  }

  load(sessionId) {
    if (this.useSqlite) {
      try {
        const row = this.db.prepare('SELECT data FROM sessions WHERE id = ?').get(sessionId);
        if (row) return JSON.parse(row.data);
      } catch (e) {
        console.error(`[SessionStore] SQLite 读取失败: ${e.message}`);
      }
    }

    const entry = this.jsonData[sessionId];
    return entry ? entry.data : [];
  }

  list(limit = 20) {
    if (this.useSqlite) {
      try {
        // 置顶优先，再按时间倒序；title/pinned 直接读列（2026-09-18 修复：此前漏读 title 导致重命名后界面无变化）
        const rows = this.db.prepare('SELECT id, updated_at, data, title, pinned, starred, tags FROM sessions ORDER BY starred DESC, pinned DESC, updated_at DESC LIMIT ?').all(limit);
        return rows.map(r => ({ id: r.id, updated_at: r.updated_at, title: r.title || '', pinned: !!r.pinned, starred: !!r.starred, tags: _parseTags(r.tags), preview: JSON.parse(r.data).slice(-1)[0]?.content?.slice(0, 60) || '' }));
      } catch {}
    }

    const entries = Object.entries(this.jsonData)
      .sort((a, b) => {
        // v307 P9d：收藏优先 → 置顶优先 → 时间倒序
        if ((b[1].starred ? 1 : 0) !== (a[1].starred ? 1 : 0)) return (b[1].starred ? 1 : 0) - (a[1].starred ? 1 : 0);
        // 置顶优先，再按时间倒序
        if ((b[1].pinned ? 1 : 0) !== (a[1].pinned ? 1 : 0)) return (b[1].pinned ? 1 : 0) - (a[1].pinned ? 1 : 0);
        return (b[1].updated_at || 0) - (a[1].updated_at || 0);
      })
      .slice(0, limit);
    return entries.map(([id, v]) => ({
      id,
      updated_at: v.updated_at,
      pinned: !!v.pinned,
      starred: !!v.starred,
      tags: _parseTags(v.tags),
      title: v.title || '',
      preview: v.data?.slice(-1)[0]?.content?.slice(0, 60) || ''
    }));
  }

  // ============ v397 全局搜索（P20-a）：标题 + 正文跨会话检索 ============
  // 修复：/sessions/search 端点自 v175 起引用 store.search，但该方法从未实现 →
  //       端点一直抛 TypeError（前端只能靠 localStorage 兜底）。此处补齐。
  search(query, limit = 30) {
    const q = String(query == null ? '' : query).trim();
    if (!q) return [];
    const ql = q.toLowerCase();
    const out = [];
    const snipOf = (text) => {
      const s = String(text == null ? '' : text);
      const i = s.toLowerCase().indexOf(ql);
      if (i < 0) return '';
      const a = Math.max(0, i - 40), b = Math.min(s.length, i + q.length + 80);
      return (a > 0 ? '…' : '') + s.slice(a, b).replace(/\s+/g, ' ').trim() + (b < s.length ? '…' : '');
    };
    const take = (id, messages, title, updated_at) => {
      const msgs = Array.isArray(messages) ? messages : [];
      const hitTitle = title ? String(title).toLowerCase().includes(ql) : false;
      let snippet = '';
      for (const m of msgs) {
        const c = String((m && m.content) || '');
        if (c && c.toLowerCase().includes(ql)) { snippet = snipOf(c); break; }
      }
      if (!hitTitle && !snippet) return;
      let t = title;
      if (!t) {
        const lastUser = [...msgs].reverse().find(m => m && m.role === 'user' && m.content);
        t = lastUser ? String(lastUser.content) : (msgs[0] ? String(msgs[0].content || '') : '');
      }
      out.push({ id, title: String(t || '历史会话').slice(0, 40), snippet: snippet || String(t || '').slice(0, 80), updated_at: updated_at || 0 });
    };
    if (this.useSqlite) {
      try {
        const rows = this.db.prepare('SELECT id, data, title, updated_at FROM sessions ORDER BY updated_at DESC').all();
        for (const r of rows) {
          let msgs = []; try { msgs = JSON.parse(r.data); } catch (e) {}
          take(r.id, msgs, r.title, r.updated_at);
          if (out.length >= limit) break;
        }
        return out;
      } catch (e) { console.error('[SessionStore] SQLite search 失败: ' + e.message); }
    }
    const entries = Object.entries(this.jsonData).sort((a, b) => (b[1].updated_at || 0) - (a[1].updated_at || 0));
    for (const [id, v] of entries) {
      take(id, v && v.data, v && v.title, v && v.updated_at);
      if (out.length >= limit) break;
    }
    return out;
  }

  // ============ 记忆管理增强（D11）============

  /** 置顶/取消置顶会话 */
  pin(sessionId, pinned = true) {
    if (this.useSqlite) {
      // 2026-09-18 修复：SQLite 模式真正 UPDATE pinned 列（此前只写 jsonData → 置顶无效）
      try {
        const r = this.db.prepare('UPDATE sessions SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, sessionId);
        if (r.changes > 0) return true;
      } catch (e) { throw persistenceError('保存置顶状态', this.dbPath, e); }
    }
    const entry = this.jsonData[sessionId];
    if (entry) {
      const previous = Object.assign({}, entry);
      entry.pinned = !!pinned;
      return this._commitJson(sessionId, previous, true);
    }
    return false;
  }

  /** 重命名会话 */
  rename(sessionId, title) {
    const t = String(title).slice(0, 50);
    if (this.useSqlite) {
      // 2026-09-18 修复：SQLite 模式真正 UPDATE title 列（此前只写 jsonData → 界面无变化）
      try {
        const r = this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(t, sessionId);
        if (r.changes > 0) return true;
      } catch (e) { throw persistenceError('保存重命名', this.dbPath, e); }
    }
    const entry = this.jsonData[sessionId];
    if (entry) {
      const previous = Object.assign({}, entry);
      entry.title = t;
      return this._commitJson(sessionId, previous, true);
    }
    return false;
  }

  /** 收藏 / 取消收藏（v307 P9d） */
  star(sessionId, starred = true) {
    if (this.useSqlite) {
      try {
        const r = this.db.prepare('UPDATE sessions SET starred = ? WHERE id = ?').run(starred ? 1 : 0, sessionId);
        if (r.changes > 0) return true;
      } catch (e) { throw persistenceError('保存收藏状态', this.dbPath, e); }
    }
    const entry = this.jsonData[sessionId];
    if (entry) {
      const previous = Object.assign({}, entry);
      entry.starred = !!starred;
      return this._commitJson(sessionId, previous, true);
    }
    return false;
  }

  /** 设置会话标签（v307 P9d）：最多 6 个、每个 ≤12 字 */
  setTags(sessionId, tags) {
    const t = _normTags(tags);
    if (this.useSqlite) {
      try {
        const r = this.db.prepare('UPDATE sessions SET tags = ? WHERE id = ?').run(t.join(','), sessionId);
        if (r.changes > 0) return true;
      } catch (e) { throw persistenceError('保存标签', this.dbPath, e); }
    }
    const entry = this.jsonData[sessionId];
    if (entry) {
      const previous = Object.assign({}, entry);
      entry.tags = t;
      return this._commitJson(sessionId, previous, true);
    }
    return false;
  }

  /** 导出会话为 Markdown */
  export(sessionId) {
    const messages = this.load(sessionId);
    if (!messages || messages.length === 0) return null;
    // 2026-09-18：SQLite 模式从库里读 title（此前只读 jsonData → 导出走默认 id 标题）
    let title = sessionId, updated_at = 0;
    if (this.useSqlite) {
      try {
        const row = this.db.prepare('SELECT title, updated_at FROM sessions WHERE id = ?').get(sessionId);
        if (row) { title = row.title || sessionId; updated_at = row.updated_at || 0; }
      } catch {}
    } else {
      const entry = this.jsonData[sessionId];
      title = entry?.title || sessionId; updated_at = entry?.updated_at || 0;
    }
    const date = new Date(updated_at * 1000).toLocaleString('zh-CN');
    let md = `# ${title}\n\n> 导出时间：${date} · 共 ${messages.length} 条消息\n\n---\n\n`;
    for (const msg of messages) {
      const role = msg.role === 'user' ? '👤 用户' : '🤖 AutoBuddy';
      md += `## ${role}\n\n${msg.content}\n\n---\n\n`;
    }
    return md;
  }

  close() {
    if (this.db) {
      try { this.db.close(); } catch {}
    }
  }
}

module.exports = { SessionStore, resolveDataDir, ensurePrivateDir };
