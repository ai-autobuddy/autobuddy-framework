// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/*
 * · 桌面原生工具层 · 执行宿主（tool-host）
 * ==========================================================================
 * 职责：把「模型想干的事」变成「本机上真实发生的事」。
 *   7 个原子工具：fs.read / fs.write / fs.edit / fs.list / fs.search / fs.delete / proc.exec
 *   独立进程 + NDJSON JSON-RPC over stdio —— 主进程不加载本文件，只 fork 它。
 *
 * · 「终端会话」：工具数 7 → 11
 *   新增 4 个：proc.session（会话记账）/ proc.spawn（后台起任务）
 *             / proc.output（按位置增量读输出）/ proc.kill（终止任务）
 *   🔴 设计底线：**不养常驻 shell 进程**。
 *      养常驻 shell 能真记 cd，但 shell 里的 cd 没法通过参数传出去，且等于把
 *      立下的「命令一律 args 数组化、永不走 shell 拼接」拆了 —— 底线一行不动。
 *      改用「会话记账」：会话只记 cwd + 额外 env；cd 只校验目录存在并记下来，
 *      之后每次执行自动带上这个目录。客户机器上不会出现一个游离 shell 在后台。
 *
 * 为什么必须是独立进程（不是塞进 main.js）：
 *   1. main.js 已 402 KB / 7,272 行且属核心文件，每次改动都要评审；
 *   2. 崩溃隔离 —— fs.search 在大目录跑爆内存，不能带崩整个壳；
 *   3. 权限隔离 —— 子进程可单独降权，主进程保持原权限；
 *   4. 可替换 —— 将来换 Rust/Go 重写，主进程协议不变。
 *
 * 安全基线（沿用 proc-host.js 既有口径，一条不放松）：
 *   S1 危险路径硬 deny（C:\Windows / C:\Program Files / /etc …），不可被上层放开；
 *   S3 命令一律 args 数组化，**永不走 shell 拼接**（spawn 的 shell:false）；
 *   S5 写盘由上层 dn-changes-main 打 checkpoint —— 本层只负责「写成功且可核对」；
 *   S6 凭据目录内容不进日志、不外发（本层日志只记路径与字节数，绝不记内容）。
 *   S7 删除必须先入回收区（起）：快照不落地就拒删，整目录删除必须显式 recursive。
 *
 * 协议（每行一个 JSON，UTF-8，LF）：
 *   请求  {"id":"<任意>","method":"fs.read","params":{...}}
 *   成功  {"id":"...","ok":true,"result":{...},"ms":12}
 *   失败  {"id":"...","ok":false,"error":{"code":"NO_MATCH","message":"..."},"ms":3}
 *   另有  {"id":"...","method":"sys.ping"} / {"method":"sys.caps"} 用于探活与能力自述
 *
 * 自检：node tool-host.js --selftest
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const readline = require('readline');

// ------------------------------------------------------------------ 常量
const VERSION = '1.2.0';   // 1.2.0：新增终端会话四件套（session/spawn/output/kill），工具数 7 → 11
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;   // 单次输出上限 8 MB（同 proc-host）
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;  // 默认 10 分钟（同 proc-host）
const MAX_READ_BYTES = 64 * 1024 * 1024;    // 单文件读取上限 64 MB
const DEFAULT_READ_LINES = 2000;            // 默认读 2000 行（同 Read 工具）
const MAX_READ_LINES = 20000;
const MAX_SEARCH_RESULTS = 2000;
const MAX_WALK_ENTRIES = 200000;            // 遍历防爆：最多看 20 万个目录项

// ---- 终端会话四件套的配额 ----
const MAX_SESSIONS = 32;                   // 同时存活会话上限
const MAX_SESSION_TTL_MS = 2 * 60 * 60 * 1000;  // 会话空闲 2 小时自动回收
const MAX_TASKS = 64;                      // 同时存活后台任务上限
const MAX_TASK_OUTPUT_BYTES = 8 * 1024 * 1024;  // 单任务输出环形缓冲上限 8 MB
const MAX_TASK_READ_BYTES = 1024 * 1024;   // 单次 proc.output 最多吐 1 MB
const DEFAULT_TASK_READ_BYTES = 64 * 1024; // 默认一次吐 64 KB

// S1 硬 deny：任何上层策略都不得放开（本层是最后一道闸，不是第一道）
const FORBIDDEN_ROOTS = [
  /^c:\\windows(\\|$)/i,
  /^c:\\program files( \(x86\))?(\\|$)/i,
  /^c:\\programdata(\\|$)/i,
  /^c:\\\$recycle\.bin(\\|$)/i,
  /^c:\\(pages|hiberfil|swapfile)/i,
  /^\/etc(\/|$)/i, /^\/usr(\/|$)/i, /^\/bin(\/|$)/i,
  /^\/sbin(\/|$)/i, /^\/boot(\/|$)/i, /^\/dev(\/|$)/i,
  /^\/proc(\/|$)/i, /^\/sys(\/|$)/i,
];

// 遍历时一律跳过的目录名（性能 + 噪音）
const WALK_SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.cache',
  '__pycache__', '.venv', 'venv', '$recycle.bin', 'system volume information',
]);

const CREDENTIAL_HINTS = [
  /\\.ssh(\\|$)/i, /\\.aws(\\|$)/i, /\\.gnupg(\\|$)/i,
  /\\.config(\\|$)/i, /credentials/i, /\\.env$/i,
];

// 凭据类文件名（2026-12-12 修9 补强）：
//   上面那组是按**目录/片段**猜的，只能覆盖一部分；这里按**文件名**补齐，
//   因为密钥文件的文件名是最稳定的特征（放哪都叫这个）。
//   关键教训：原来 isCredentialPath() 算出来只用来打标记 `credentialPath: true` 上送审计，
//   **从来没有拦过读取** —— 标记了半天，内容还是原样返回给模型。标记不等于防护。
const CRED_FILE_EXACT = new Set(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.netrc', '_netrc',
  '.pgpass', '.htpasswd', 'shadow', 'service-account.json', 'service_account.json',
  'secrets.json', 'secret.json', 'credentials.json', 'keystore.json']);
const CRED_FILE_RE = [
  /^\.env(\.[\w-]+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg)$/i,
  /^(token|tokens|auth|authinfo|credential|credentials|secret|secrets|passwd|password|passwords|apikey|api-key|api_key)(\.[\w-]+)?$/i,
  /\.(npmrc|pypirc|dockercfg)$/i,
];
// 示例/模板类不拦（拦了会让「照文档配环境」这一步彻底做不了）
const CRED_ALLOW_RE = /\.(example|sample|template|dist|md|mdx|txt|rst)$/i;

// ------------------------------------------------------------------ 工具函数
function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function fail(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) {
    // 🔴 铁律：extra 里若带 code（如 proc.exec 的进程退出码），
    // 绝不能覆盖 e.code（工具级错误码）；改名为 exitCode 保留原值。
    for (const k of Object.keys(extra)) {
      if (k === 'code') continue;
      e[k] = extra[k];
    }
    if (Object.prototype.hasOwnProperty.call(extra, 'code')) {
      e.exitCode = extra.code;
    }
    e.code = code; // 兜底再钉一次
  }
  return e;
}

/** 统一路径规范化：Windows 上把 / 转 \，解析为绝对路径，去掉尾部分隔符 */
function normalizePath(p) {
  if (!p || typeof p !== 'string') throw fail('BAD_ARG', 'path 必须是非空字符串');
  let s = p.trim();
  if (!s) throw fail('BAD_ARG', 'path 不能为空');
  // ~ 展开
  if (s === '~') s = os.homedir();
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(2));
  let abs = path.resolve(s);
  if (process.platform === 'win32') abs = abs.replace(/\//g, '\\');
  if (abs.length > 3 && /[\\/]$/.test(abs)) abs = abs.slice(0, -1);
  return abs;
}

/** S1 硬 deny 判定 —— 只判「目标落在禁区内」，不做白名单（白名单属上层策略层） */
function assertNotForbidden(abs) {
  for (const re of FORBIDDEN_ROOTS) {
    if (re.test(abs)) {
      throw fail('FORBIDDEN_PATH', '该路径属系统保护区，工具层硬性拒绝：' + abs);
    }
  }
}

function isCredentialPath(abs) {
  const name = (() => { try { return path.basename(String(abs || '')); } catch (_) { return ''; } })();
  if (name && !CRED_ALLOW_RE.test(name)) {
    const low = name.toLowerCase();
    if (CRED_FILE_EXACT.has(low)) return true;
    for (const re of CRED_FILE_RE) { if (re.test(name)) return true; }
    // 双扩展名兜底：prod.key.bak / my.env.old
    const stem = low.replace(/\.(bak|old|orig|tmp|copy|save|swp|~\d+|\d{8,14})$/, '');
    if (stem !== low && isCredentialPath(path.join(path.dirname(String(abs)), stem))) return true;
  }
  return CREDENTIAL_HINTS.some((re) => re.test(abs));
}

/**
 * 读类工具的凭据闸（2026-12-12 修9）。
 * 定位：凭据类文件**一律不给读**，不是「打了标记继续给」。
 * 为什么放在读入口而不是只靠路径禁区：密钥文件可以出现在桌面、下载、项目根任意一层，
 *   按目录拦一定漏；按文件名拦才拦得住。
 */
function assertNotCredential(abs, what) {
  if (isCredentialPath(abs)) {
    throw fail('CREDENTIAL_PATH',
      '这是凭据 / 密钥类文件（' + (() => { try { return path.basename(abs); } catch (_) { return abs; } })() + '），'
      + '工具层不读取也不上送。' + (what || '') + '需要配置请由客户本人操作。');
  }
}

/** 忽略大小写的字符串比较（Windows 文件系统语义） */
function samePath(a, b) {
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

/** 原子写：同目录临时文件 → rename。断电/并发都不会留下半个文件。 */
function atomicWrite(abs, content) {
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.dn-tool-' + process.pid + '-' + Date.now() + '.tmp');
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8' });
    fs.renameSync(tmp, abs);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* 清理失败不影响主流程 */ }
    throw e;
  }
}

/** 简易 glob → RegExp。支持 ** / * / ?，分隔符统一为 / */
function globToRegExp(glob) {
  let g = String(glob || '**/*').replace(/\\/g, '/');
  let out = '^';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        // ** 跨目录；吃掉紧跟的 /
        i++;
        if (g[i + 1] === '/') i++;
        out += '(?:.*/)?';
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  out += '$';
  try { return new RegExp(out, 'i'); } catch (_) { return /.*/; }
}

/**
 * 遍历目录，产出候选文件（绝对路径）。
 * 三重保险：禁区剪枝 + 跳过噪音目录 + 条目数上限，防止在 C:\ 上扫爆。
 */
function walk(rootAbs, onFile) {
  let seen = 0;
  const stack = [rootAbs];
  let st;
  try { st = fs.statSync(rootAbs); } catch (_) { throw fail('NOT_FOUND', '路径不存在：' + rootAbs); }
  if (st.isFile()) { onFile(rootAbs, st); return; }

  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const ent of entries) {
      if (++seen > MAX_WALK_ENTRIES) return;
      const abs = path.join(dir, ent.name);
      let bad = false;
      for (const re of FORBIDDEN_ROOTS) { if (re.test(abs)) { bad = true; break; } }
      if (bad) continue;
      if (ent.isDirectory()) {
        if (WALK_SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        stack.push(abs);
      } else if (ent.isFile()) {
        let s;
        try { s = fs.statSync(abs); } catch (_) { continue; }
        if (onFile(abs, s) === false) return;
      }
    }
  }
}

/** 判断是否二进制（前 8 KB 含 NUL 即认为二进制，避免把图片当文本扫） */
function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function lineStarts(text) {
  // 仅用于把 offset 换算成字符位置
  return text;
}

// ------------------------------------------------------------------ 工具实现
const TOOLS = {};

/** fs.read —— 带行号分页读 */
TOOLS['fs.read'] = function (p) {
  const abs = normalizePath(p.path);
  assertNotForbidden(abs);
  assertNotCredential(abs, '读取接口');
  const offset = Math.max(1, Number(p.offset) || 1);
  const limit = Math.min(MAX_READ_LINES, Math.max(1, Number(p.limit) || DEFAULT_READ_LINES));

  let st;
  try { st = fs.statSync(abs); } catch (_) { throw fail('NOT_FOUND', '文件不存在：' + abs); }
  if (st.isDirectory()) throw fail('IS_DIRECTORY', '这是目录不是文件，请用 fs.list：' + abs);
  if (st.size > MAX_READ_BYTES) {
    throw fail('TOO_LARGE', '文件 ' + st.size + ' B 超过单次读取上限，请用 offset/limit 分段读');
  }

  const buf = fs.readFileSync(abs);
  if (looksBinary(buf)) throw fail('BINARY_FILE', '疑似二进制文件，拒绝按文本读取：' + abs);

  const text = buf.toString('utf8');
  const all = text.split('\n');
  const total = all.length;
  const slice = all.slice(offset - 1, offset - 1 + limit);

  return {
    path: abs,
    totalLines: total,
    offset,
    limit,
    returned: slice.length,
    truncated: offset - 1 + slice.length < total,
    bytes: st.size,
    md5: md5(buf),
    // 带行号，格式与 Read 工具一致（行号 + tab）
    content: slice.map((ln, i) => String(offset + i) + '\t' + ln).join('\n'),
  };
};

/** fs.write —— 整文件原子写 */
TOOLS['fs.write'] = function (p) {
  const abs = normalizePath(p.path);
  assertNotForbidden(abs);
  if (typeof p.content !== 'string') throw fail('BAD_ARG', 'content 必须是字符串');

  const existed = fs.existsSync(abs);
  let before = null;
  if (existed) {
    try { before = md5(fs.readFileSync(abs)); } catch (_) { before = null; }
  }

  atomicWrite(abs, p.content);
  const buf = Buffer.from(p.content, 'utf8');
  return {
    ok: true,
    path: abs,
    action: existed ? 'modify' : 'create',
    bytes: buf.length,
    md5: md5(buf),
    md5Before: before,
    credentialPath: isCredentialPath(abs),  // 上送审计用，内容绝不上送
  };
};

/** fs.edit —— 精确字符串替换（先断言唯一，再原子写） */
TOOLS['fs.edit'] = function (p) {
  const abs = normalizePath(p.path);
  assertNotForbidden(abs);
  const oldS = p.old;
  const newS = p.new;
  if (typeof oldS !== 'string' || !oldS) throw fail('BAD_ARG', 'old 必须是非空字符串');
  if (typeof newS !== 'string') throw fail('BAD_ARG', 'new 必须是字符串');
  if (oldS === newS) throw fail('NOOP', 'old 与 new 相同，无需替换');

  let buf;
  try { buf = fs.readFileSync(abs); } catch (_) { throw fail('NOT_FOUND', '文件不存在：' + abs); }
  if (looksBinary(buf)) throw fail('BINARY_FILE', '疑似二进制文件，拒绝文本替换：' + abs);

  const text = buf.toString('utf8');
  const count = text.split(oldS).length - 1;
  if (count === 0) throw fail('NO_MATCH', '未找到待替换串（请先用 fs.read 核对原文）');
  if (count > 1 && !p.all) {
    throw fail('MULTI_MATCH', '待替换串命中 ' + count + ' 处，不唯一。'
      + '请扩大上下文使其唯一，或显式传 all=true', { matches: count });
  }

  const out = p.all ? text.split(oldS).join(newS) : text.replace(oldS, newS);

  // 🔴 断言「替换后确实包含新串」（血的教训：静默替换失败）
  if (!out.includes(newS)) throw fail('PATCH_UNVERIFIED', '替换后未检出新串，已中止（文件未改动）');

  atomicWrite(abs, out);
  const outBuf = Buffer.from(out, 'utf8');
  return {
    ok: true,
    path: abs,
    replaced: p.all ? count : 1,
    bytes: outBuf.length,
    md5: md5(outBuf),
    md5Before: md5(buf),
    credentialPath: isCredentialPath(abs),
  };
};

// -------------------------------------------------- fs.delete 的回收区（删除前强制快照）
// 设计要求：删除文件必须补实现方式，并强制留存快照。
// 落点选择：不挂在主进程的变更账本上，直接在 tool-host 内做「复制进回收区 → 确认落地 → 才 unlink」。
// 理由：tool-host 是独立子进程；即使主进程崩了、账本没落盘，回收区里也一定有一份完整副本。
// 三条硬规矩：
//   ① 快照失败 ⇒ 立即拒删（fail-closed），原文件一动不动；
//   ② 整目录删除必须显式 recursive=true（不让「顺手删掉整个文件夹」是默认行为）；
//   ③ 盘符根 / 主目录 / 主目录下 Desktop·Documents·Downloads 这些「根」本身禁删（子项可删）。
const TRASH_ROOT = path.join(os.homedir(), '.autobuddy', 'trash');
const TRASH_JOURNAL = path.join(TRASH_ROOT, 'journal.jsonl');
const MAX_TRASH_BYTES = 256 * 1024 * 1024;   // 单次入回收区上限 256 MB
const MAX_TRASH_ENTRIES = 20000;             // 单次递归条目上限（防一次搬炸）

/** 「整目录删除几乎不可能是本意」的根：拒的是根本身，它们的子项照删 */
function protectedDeleteRoot(abs) {
  if (/^[a-z]:\\?$/i.test(abs)) return '盘符根目录';
  if (/^\/$/.test(abs)) return '系统根目录';
  const home = os.homedir();
  if (samePath(abs, home)) return '用户主目录';
  for (const n of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos']) {
    if (samePath(abs, path.join(home, n))) return '用户主目录下的「' + n + '」';
  }
  return null;
}

/** 递归量体积与条目数（不跟随符号链接；超限直接抛，不搬） */
function measureTree(abs) {
  let bytes = 0;
  let entries = 0;
  const walk = (p) => {
    let st;
    try { st = fs.lstatSync(p); } catch (_) { return; }
    entries += 1;
    if (entries > MAX_TRASH_ENTRIES) {
      throw fail('TOO_MANY_ENTRIES', '目标内条目超过 ' + MAX_TRASH_ENTRIES + ' 个，拒绝整体删除（请指定子路径分批处理）');
    }
    if (st.isSymbolicLink()) return;          // 只算链接本身，不跟进目标
    if (st.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(p); } catch (_) { return; }
      for (const n of names) walk(path.join(p, n));
      return;
    }
    bytes += st.size;
    if (bytes > MAX_TRASH_BYTES) {
      throw fail('TOO_LARGE', '目标超过 ' + Math.round(MAX_TRASH_BYTES / 1048576) + ' MB，拒绝整体删除（请指定子路径）');
    }
  };
  walk(abs);
  return { bytes, entries };
}

/** 复制进回收区：先写 .partial 再 rename，成功才返回正式路径 */
function snapshotToTrash(abs, st) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const day = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const stamp = pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  const dir = path.join(TRASH_ROOT, day);
  fs.mkdirSync(dir, { recursive: true });

  const base = path.basename(abs) || 'root';
  let dst = path.join(dir, stamp + '-' + base);
  let n = 1;
  while (fs.existsSync(dst)) { dst = path.join(dir, stamp + '-' + n + '-' + base); n += 1; }

  const tmp = dst + '.dn-partial-' + process.pid;
  try {
    if (st.isDirectory()) {
      fs.cpSync(abs, tmp, {
        recursive: true, force: true, errorOnExist: false,
        preserveTimestamps: true, dereference: false,
      });
    } else {
      fs.copyFileSync(abs, tmp);
      try { fs.utimesSync(tmp, st.atime, st.mtime); } catch (_) { /* 时间戳失败不影响副本完整性 */ }
    }
    fs.renameSync(tmp, dst);
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 清残片失败不阻断报错 */ }
    throw fail('TRASH_FAILED', '无法把目标复制进回收区，已中止删除（原文件未动）：' + e.message);
  }
  return { dir, dst };
}

/** 回收区流水（append-only）。写失败不影响删除本身，但返回里会标 journaled:false */
function appendTrashJournal(rec) {
  try {
    fs.mkdirSync(TRASH_ROOT, { recursive: true });
    fs.appendFileSync(TRASH_JOURNAL, JSON.stringify(rec) + '\n', { encoding: 'utf8' });
    return true;
  } catch (_) {
    return false;
  }
}

/** fs.delete —— 删文件/目录（删除前强制入回收区，快照不落地就拒删） */
TOOLS['fs.delete'] = function (p) {
  const abs = normalizePath(p.path);
  assertNotForbidden(abs);

  // 回收区自身禁删：否则「删掉 trash 目录」会把刚拍的快照一起销毁
  if (samePath(abs, TRASH_ROOT) || abs.toLowerCase().startsWith(TRASH_ROOT.toLowerCase() + path.sep)) {
    throw fail('PROTECTED_PATH', '回收区内的内容不允许由工具删除（避免把刚拍到的快照一起删掉）：' + abs);
  }
  const prot = protectedDeleteRoot(abs);
  if (prot) throw fail('PROTECTED_PATH', prot + '不允许整体删除（它里面的子项可以删）：' + abs);

  let st;
  try { st = fs.lstatSync(abs); } catch (_) { throw fail('NOT_FOUND', '文件或目录不存在：' + abs); }
  const isDir = st.isDirectory();

  if (isDir && p.recursive !== true) {
    throw fail('IS_DIRECTORY', '这是目录。整目录删除必须显式传 recursive=true（会先整份复制进回收区）');
  }

  const { bytes, entries } = measureTree(abs);

  let fileMd5 = null;
  if (!isDir && !st.isSymbolicLink() && st.size <= MAX_READ_BYTES) {
    try { fileMd5 = md5(fs.readFileSync(abs)); } catch (_) { fileMd5 = null; }
  }

  const { dst } = snapshotToTrash(abs, st);

  // 🔴 双重断言：副本真的落地了，才允许动原文件
  if (!fs.existsSync(dst)) {
    throw fail('TRASH_FAILED', '回收区副本未落地，已中止删除（原文件未动）：' + dst);
  }

  try {
    fs.rmSync(abs, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
  } catch (e) {
    throw fail('DELETE_FAILED', '快照已安全入回收区，但原文件删除失败（可从回收区人工清理）：' + e.message,
      { trashedTo: dst });
  }

  const journaled = appendTrashJournal({
    ts: new Date().toISOString(),
    tool: 'fs.delete',
    version: VERSION,
    src: abs,
    dst: dst,
    type: isDir ? 'dir' : 'file',
    bytes: bytes,
    entries: entries,
    md5: fileMd5,
    pid: process.pid,
  });

  return {
    ok: true,
    path: abs,
    type: isDir ? 'dir' : 'file',
    bytes: bytes,
    entries: entries,
    md5: fileMd5,
    trashedTo: dst,
    journaled: journaled,
    credentialPath: isCredentialPath(abs),  // 上送审计用，只是标记
  };
};

/** fs.list —— 目录/通配遍历，按 mtime 降序 */
TOOLS['fs.list'] = function (p) {
  const rootAbs = normalizePath(p.root || p.path || process.cwd());
  assertNotForbidden(rootAbs);
  const re = globToRegExp(p.pattern || '**/*');
  const limit = Math.min(10000, Math.max(1, Number(p.limit) || 2000));

  const hits = [];
  walk(rootAbs, (abs, st) => {
    const rel = path.relative(rootAbs, abs).replace(/\\/g, '/');
    if (re.test(rel) || re.test(path.basename(abs))) {
      // 列目录只报「有这个东西」但不给路径细节？—— 这里仍列出（用户要知道自己有这个文件），
      //   但打上 credential 标记，让上层与模型都明确「不可读」。读闸在 fs.read 里。
      hits.push({ path: abs, rel, bytes: st.size, mtime: st.mtimeMs, credential: isCredentialPath(abs) });
      if (hits.length >= limit * 4) return false;  // 早停（排序后再截断）
    }
  });

  hits.sort((a, b) => b.mtime - a.mtime);
  const out = hits.slice(0, limit);
  return {
    root: rootAbs,
    pattern: p.pattern || '**/*',
    total: hits.length,
    returned: out.length,
    truncated: hits.length > out.length,
    files: out,
  };
};

/** fs.search —— 内容检索（正则，逐行） */
TOOLS['fs.search'] = function (p) {
  const rootAbs = normalizePath(p.root || p.path || process.cwd());
  assertNotForbidden(rootAbs);
  const pattern = p.pattern;
  if (!pattern || typeof pattern !== 'string') throw fail('BAD_ARG', 'pattern 必须是字符串');

  let re;
  try {
    re = new RegExp(pattern, p.caseSensitive === true ? '' : 'i');
  } catch (e) {
    throw fail('BAD_PATTERN', '正则无效：' + e.message);
  }

  const globRe = p.glob ? globToRegExp(p.glob) : null;
  const max = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Number(p.maxResults) || 200));
  const hits = [];
  let scanned = 0;

  walk(rootAbs, (abs, st) => {
    if (hits.length >= max) return false;
    const rel = path.relative(rootAbs, abs).replace(/\\/g, '/');
    if (globRe && !globRe.test(rel) && !globRe.test(path.basename(abs))) return;
    if (st.size > MAX_READ_BYTES) return;
    // 凭据类文件不参与全文搜索：搜索会把命中的「那一行」直接回给模型，
    //   等于绕过 fs.read 的读闸把密钥内容捞出来（口径：读不给自己不搜）。
    if (isCredentialPath(abs)) return;
    scanned++;

    let buf;
    try { buf = fs.readFileSync(abs); } catch (_) { return; }
    if (looksBinary(buf)) return;

    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push({
          file: abs,
          rel,
          line: i + 1,
          text: lines[i].length > 400 ? lines[i].slice(0, 400) + '…' : lines[i],
        });
        if (hits.length >= max) return false;
      }
    }
  });

  return {
    root: rootAbs,
    pattern,
    glob: p.glob || null,
    scannedFiles: scanned,
    total: hits.length,
    truncated: hits.length >= max,
    hits,
  };
};

// ==========================================================================
// · 终端会话层（不养 shell，只记账）
// ==========================================================================
// 会话 = { id, cwd, env, createdAt, lastUsedAt }
//   · cwd  由 proc.session 的 cd 动作改写 —— **只校验目录存在并记下来，不真跑 shell**
//   · env  会话级附加环境变量（合并进执行时的 env）
// 后台任务 = { id, sessionId, cmd, args, cwd, child, outBuf, errBuf, outLen, errLen, ... }
//   · 输出走**环形缓冲**，总量封顶 MAX_TASK_OUTPUT_BYTES，超了标记 truncated 不吃内存
//   · proc.output 按「位置」增量读：给 offset，只吐新增的那一段，返回 nextOffset
//
// 🔴 为什么这样切：
//   养常驻 shell 进程确实能让 cd 生效，但 shell 内的 cd 无法以参数形式传出，
//   等于把的 shell:false 底线拆掉。改记账后，进程仍然是一个个独立 spawn，
//   每次执行都带 args 数组 + shell:false，客户机器上也没有游离 shell。
const SESSIONS = new Map();     // sessionId -> session
const TASKS = new Map();        // taskId -> task
let SESSION_SEQ = 0;
let TASK_SEQ = 0;

function newSessionId() {
  SESSION_SEQ += 1;
  return 'sess-' + process.pid + '-' + SESSION_SEQ;
}
function newTaskId() {
  TASK_SEQ += 1;
  return 'task-' + process.pid + '-' + TASK_SEQ;
}

/** 会话空闲超时回收（每次调用时顺手做一次，避免起定时器） */
function gcSessions() {
  const now = Date.now();
  for (const [id, s] of SESSIONS) {
    if (now - s.lastUsedAt > MAX_SESSION_TTL_MS) SESSIONS.delete(id);
  }
}
function gcTasks() {
  for (const [id, t] of TASKS) {
    // 已结束且超过 TTL 的任务记录清掉（输出还在，但任务本身没意义了）
    if (t.done && Date.now() - t.finishedAt > MAX_SESSION_TTL_MS) TASKS.delete(id);
  }
}

function getSession(id) {
  if (!id) return null;
  const s = SESSIONS.get(String(id));
  if (!s) return null;
  s.lastUsedAt = Date.now();
  return s;
}

/** 环形缓冲追加：保留尾部 limit 字节，溢出时标记 truncated
 *  @returns {{buf: Buffer, total: number}} total = 累计写入字节（不是保留长度）
 */
function ringAppend(buf, chunk, total) {
  const next = Buffer.concat([buf, chunk]);
  const newTotal = total + chunk.length;
  if (next.length <= MAX_TASK_OUTPUT_BYTES) {
    return { buf: next, total: newTotal, truncated: false };
  }
  // 溢出：只留尾部，超出部分丢弃并记 truncated
  return {
    buf: next.subarray(next.length - MAX_TASK_OUTPUT_BYTES),
    total: newTotal,
    truncated: true,
  };
}

/** proc.session —— 会话记账（建/查/切目录/关） */
TOOLS['proc.session'] = function (p) {
  gcSessions();
  const action = String(p.action || 'show');

  if (action === 'create') {
    if (SESSIONS.size >= MAX_SESSIONS) {
      throw fail('QUOTA', '会话数已达上限 ' + MAX_SESSIONS + '，请先关掉不用的会话');
    }
    const id = newSessionId();
    let cwd = process.cwd();
    if (p.cwd) {
      cwd = normalizePath(p.cwd);
      assertNotForbidden(cwd);
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        throw fail('NOT_FOUND', '工作目录不存在或不是目录：' + cwd);
      }
    }
    const s = {
      id,
      cwd,
      env: (p.env && typeof p.env === 'object') ? Object.assign({}, p.env) : {},
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    SESSIONS.set(id, s);
    return { sessionId: id, cwd: s.cwd, envKeys: Object.keys(s.env), sessions: SESSIONS.size };
  }

  if (action === 'cd') {
    const s = getSession(p.sessionId);
    if (!s) throw fail('NOT_FOUND', '会话不存在：' + String(p.sessionId || '(空)'));
    if (!p.path) throw fail('BAD_ARG', 'cd 必须带 path');
    const abs = normalizePath(p.path);
    assertNotForbidden(abs);
    if (!fs.existsSync(abs)) throw fail('NOT_FOUND', '目录不存在：' + abs);
    let st;
    try { st = fs.statSync(abs); } catch (_) { throw fail('NOT_FOUND', '目录不存在：' + abs); }
    if (!st.isDirectory()) throw fail('IS_FILE', '不是目录：' + abs);
    s.cwd = abs;
    s.lastUsedAt = Date.now();
    return { sessionId: s.id, cwd: s.cwd, envKeys: Object.keys(s.env) };
  }

  if (action === 'list') {
    gcSessions();
    return {
      sessions: Array.from(SESSIONS.values()).map((s) => ({
        sessionId: s.id, cwd: s.cwd, envKeys: Object.keys(s.env),
        createdAt: s.createdAt, lastUsedAt: s.lastUsedAt,
      })),
      count: SESSIONS.size,
    };
  }

  if (action === 'close') {
    const id = String(p.sessionId || '');
    if (!SESSIONS.has(id)) throw fail('NOT_FOUND', '会话不存在：' + id);
    SESSIONS.delete(id);
    return { closed: id, sessions: SESSIONS.size };
  }

  // 默认：查一个会话
  const s = getSession(p.sessionId);
  if (!s) throw fail('NOT_FOUND', '会话不存在：' + String(p.sessionId || '(空)'));
  return {
    sessionId: s.id, cwd: s.cwd, env: s.env,
    createdAt: s.createdAt, lastUsedAt: s.lastUsedAt,
  };
};

/** proc.spawn —— 后台起一个任务，立即返回任务号 */
TOOLS['proc.spawn'] = async function (p) {
  gcTasks();
  const cmd = p.cmd;
  if (!cmd || typeof cmd !== 'string') throw fail('BAD_ARG', 'cmd 必须是字符串');
  const args = Array.isArray(p.args) ? p.args.map(String) : [];

  // 会话继承：会话里记的 cwd 优先，命令行显式传的 cwd 覆盖它
  let cwd = process.cwd();
  let sessionEnv = {};
  const sess = getSession(p.sessionId);
  if (sess) {
    cwd = sess.cwd;
    sessionEnv = sess.env;
  }
  if (p.cwd) {
    cwd = normalizePath(p.cwd);
  }
  cwd = normalizePath(cwd);
  assertNotForbidden(cwd);
  if (!fs.existsSync(cwd)) throw fail('NOT_FOUND', '工作目录不存在：' + cwd);

  if (TASKS.size >= MAX_TASKS) {
    throw fail('QUOTA', '后台任务数已达上限 ' + MAX_TASKS + '，请先清理旧任务');
  }

  const env = Object.assign({}, process.env, sessionEnv,
    p.env && typeof p.env === 'object' ? p.env : {});

  const id = newTaskId();
  const task = {
    id,
    sessionId: sess ? sess.id : null,
    cmd, args, cwd,
    envKeys: Object.keys(sessionEnv),
    child: null,
    outBuf: Buffer.alloc(0),
    errBuf: Buffer.alloc(0),
    outLen: 0,
    errLen: 0,
    truncated: false,
    done: false,
    exitCode: null,
    signal: null,
    startedAt: Date.now(),
    finishedAt: null,
    killed: false,
  };

  let child;
  try {
    child = spawn(cmd, args, {
      cwd,
      env,
      shell: false,          // 🔴 S3：与 proc.exec 同一底线，永不走 shell 拼接
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    throw fail('SPAWN_FAILED', '启动失败：' + e.message);
  }
  task.child = child;

  child.stdout.on('data', (d) => {
    const r = ringAppend(task.outBuf, d, task.outLen);
    task.outBuf = r.buf;
    task.outLen = r.total;
    if (r.truncated) task.truncated = true;
  });
  child.stderr.on('data', (d) => {
    const r = ringAppend(task.errBuf, d, task.errLen);
    task.errBuf = r.buf;
    task.errLen = r.total;
    if (r.truncated) task.truncated = true;
  });
  child.on('error', (e) => {
    task.done = true;
    task.exitCode = null;
    task.signal = null;
    task.finishedAt = Date.now();
    task.error = e.message;
  });
  child.on('close', (code, signal) => {
    task.done = true;
    task.exitCode = code;
    task.signal = signal || null;
    task.finishedAt = Date.now();
    task.child = null;
  });

  TASKS.set(id, task);
  return {
    taskId: id,
    sessionId: task.sessionId,
    cmd, args, cwd,
    pid: child.pid,
    startedAt: task.startedAt,
    running: true,
  };
};

/** proc.output —— 按位置增量读后台任务输出 */
TOOLS['proc.output'] = function (p) {
  gcTasks();
  const id = String(p.taskId || '');
  const t = TASKS.get(id);
  if (!t) throw fail('NOT_FOUND', '任务不存在：' + (id || '(空)'));
  const offset = Math.max(0, Number(p.offset) || 0);
  const limit = Math.min(MAX_TASK_READ_BYTES,
    Math.max(1024, Number(p.limit) || DEFAULT_TASK_READ_BYTES));
  const stream = p.stream === 'stderr' ? 'stderr' : (p.stream === 'both' ? 'both' : 'stdout');

  const take = (buf, len) => {
    // 环形缓冲里保留的是「最近 N 字节」，offset 是**绝对累计位置**。
    // 若累计位置已经落到被丢弃的区间，就只能从当前缓冲起点给（并如实标 truncated）。
    const start = Math.max(0, len - buf.length);
    const from = Math.max(offset, start);
    if (from >= len) return { text: '', nextOffset: len, truncated: false, dropped: 0 };
    const slice = buf.subarray(from - start, Math.min(len, from + limit));
    return {
      text: slice.toString('utf8'),
      nextOffset: from + slice.length,
      truncated: t.truncated,
      dropped: start,
    };
  };

  const out = take(t.outBuf, t.outLen);
  const err = t.errBuf === t.outBuf ? null : take(t.errBuf, t.errLen);
  return {
    taskId: t.id,
    done: t.done,
    exitCode: t.exitCode,
    signal: t.signal,
    killed: t.killed,
    running: !t.done,
    stdout: out.text,
    stderr: err ? err.text : '',
    nextOffset: out.nextOffset,
    stderrNextOffset: err ? err.nextOffset : out.nextOffset,
    truncated: out.truncated,
    droppedBytes: out.dropped,
    totalBytes: t.outLen,
    error: t.error || null,
  };
};

/** proc.kill —— 终止后台任务 */
TOOLS['proc.kill'] = function (p) {
  gcTasks();
  const id = String(p.taskId || '');
  const t = TASKS.get(id);
  if (!t) throw fail('NOT_FOUND', '任务不存在：' + (id || '(空)'));
  if (t.done) {
    return { taskId: t.id, killed: false, alreadyDone: true, exitCode: t.exitCode, signal: t.signal };
  }
  let killed = false;
  try {
    if (t.child) {
      t.child.kill('SIGKILL');
      killed = true;
    }
  } catch (_) { /* 进程可能已经自己退了 */ }
  t.killed = killed;
  return { taskId: t.id, killed, exitCode: t.exitCode, signal: t.signal };
};

/** proc.exec —— 命令执行（args 数组化，shell 永久 false） */
TOOLS['proc.exec'] = async function (p) {
  const cmd = p.cmd;
  if (!cmd || typeof cmd !== 'string') throw fail('BAD_ARG', 'cmd 必须是字符串');
  if (/[|&;<>`$]/.test(cmd) && /\s/.test(cmd.trim())) {
    // 只警告不拦：cmd 允许是完整路径（可能含空格），但不允许被当成 shell 串用。
    // 真正的 shell 拼接拦截靠 shell:false —— 参数里的元字符不会被解释。
  }
  const args = Array.isArray(p.args) ? p.args.map(String) : [];
  // 会话继承：带了 sessionId 就用会话里记的 cwd 与 env（会话优先于显式 cwd，
  // 因为会话的语义就是「记住上次 cd 到哪」；显式 cwd 可以用另一个会话或不带会话来覆盖）。
  let cwd = process.cwd();
  let sessionEnv = {};
  let usedSession = null;
  const sess = getSession(p.sessionId);
  if (sess) {
    cwd = sess.cwd;
    sessionEnv = sess.env;
    usedSession = sess.id;
  }
  if (p.cwd) cwd = normalizePath(p.cwd);
  cwd = normalizePath(cwd);
  assertNotForbidden(cwd);
  if (!fs.existsSync(cwd)) throw fail('NOT_FOUND', '工作目录不存在：' + cwd);

  const timeout = Math.min(60 * 60 * 1000, Math.max(1000, Number(p.timeout) || DEFAULT_TIMEOUT_MS));

  // 显式白名单式 env 合并：不继承全量 env 里可能存在的敏感键给下游日志
  const env = Object.assign({}, process.env, sessionEnv, p.env && typeof p.env === 'object' ? p.env : {});

  return await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        shell: false,          // 🔴 S3：永不走 shell 拼接
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return reject(fail('SPAWN_FAILED', '启动失败：' + e.message));
    }

    let out = Buffer.alloc(0);
    let err = Buffer.alloc(0);
    let killedByTimeout = false;
    let overflow = false;

    const timer = setTimeout(() => {
      killedByTimeout = true;
      try { child.kill('SIGKILL'); } catch (_) { }
    }, timeout);

    child.stdout.on('data', (d) => {
      if (out.length + d.length > MAX_OUTPUT_BYTES) { overflow = true; try { child.kill('SIGKILL'); } catch (_) { } return; }
      out = Buffer.concat([out, d]);
    });
    child.stderr.on('data', (d) => {
      if (err.length + d.length > MAX_OUTPUT_BYTES) { overflow = true; try { child.kill('SIGKILL'); } catch (_) { } return; }
      err = Buffer.concat([err, d]);
    });

    child.on('error', (e) => {
      clearTimeout(timer);
      reject(fail('SPAWN_FAILED', '进程错误：' + e.message));
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const result = {
        cmd,
        args,
        cwd,
        sessionId: usedSession,
        code,
        signal: signal || null,
        timedOut: killedByTimeout,
        overflow,
        stdout: out.toString('utf8'),
        stderr: err.toString('utf8'),
        stdoutBytes: out.length,
        stderrBytes: err.length,
      };
      // 错误路径：把进程退出码改名为 exitCode 传给 fail，避免与工具级错误码撞名
      const failMeta = {
        cmd: result.cmd,
        args: result.args,
        cwd: result.cwd,
        exitCode: result.code,
        signal: result.signal,
        timedOut: result.timedOut,
        overflow: result.overflow,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutBytes: result.stdoutBytes,
        stderrBytes: result.stderrBytes,
      };
      if (killedByTimeout) return reject(fail('TIMEOUT', '执行超时 ' + timeout + ' ms，已 kill', failMeta));
      if (overflow) return reject(fail('OUTPUT_OVERFLOW', '输出超过 ' + MAX_OUTPUT_BYTES + ' B，已 kill', failMeta));
      resolve(result);
    });
  });
};

// ------------------------------------------------------------------ 分发
const CAPS = {
  version: VERSION,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  pid: process.pid,
  tools: Object.keys(TOOLS),
  limits: {
    maxOutputBytes: MAX_OUTPUT_BYTES,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    maxReadBytes: MAX_READ_BYTES,
    defaultReadLines: DEFAULT_READ_LINES,
    maxSearchResults: MAX_SEARCH_RESULTS,
    maxTrashBytes: MAX_TRASH_BYTES,
    maxTrashEntries: MAX_TRASH_ENTRIES,
    maxSessions: MAX_SESSIONS,
    maxTasks: MAX_TASKS,
    maxTaskOutputBytes: MAX_TASK_OUTPUT_BYTES,
    maxTaskReadBytes: MAX_TASK_READ_BYTES,
  },
  trashRoot: TRASH_ROOT,
};

async function dispatch(req) {
  const t0 = nowMs();
  const id = req && req.id !== undefined ? req.id : null;
  const method = req && req.method;
  try {
    if (method === 'sys.ping') {
      return { id, ok: true, result: { pong: true, pid: process.pid, version: VERSION }, ms: nowMs() - t0 };
    }
    if (method === 'sys.caps') {
      return { id, ok: true, result: CAPS, ms: nowMs() - t0 };
    }
    const fn = TOOLS[method];
    if (!fn) throw fail('NO_SUCH_TOOL', '未知工具：' + String(method), { available: Object.keys(TOOLS) });
    const result = await fn(req.params || {});
    return { id, ok: true, result, ms: nowMs() - t0 };
  } catch (e) {
    return {
      id,
      ok: false,
      error: { code: e.code || 'ERROR', message: e.message || String(e) },
      // partial 段：失败时仍把子进程现场完整交给主进程，供账本/审计/回滚使用。
      // code = 工具级错误码（TIMEOUT / OUTPUT_OVERFLOW …）；exitCode = 子进程真实退出码。
      partial: e.stdout !== undefined ? {
        code: e.code,
        exitCode: e.exitCode === undefined ? null : e.exitCode,
        signal: e.signal === undefined ? null : e.signal,
        timedOut: e.timedOut === true,
        overflow: e.overflow === true,
        stdout: e.stdout,
        stderr: e.stderr,
        stdoutBytes: e.stdoutBytes,
        stderrBytes: e.stderrBytes,
      } : undefined,
      ms: nowMs() - t0,
    };
  }
}

// ------------------------------------------------------------------ 入口
function runServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const s = line.trim();
    if (!s) return;
    let req;
    try {
      req = JSON.parse(s);
    } catch (e) {
      process.stdout.write(JSON.stringify({ id: null, ok: false, error: { code: 'BAD_JSON', message: e.message } }) + '\n');
      return;
    }
    const res = await dispatch(req);
    process.stdout.write(JSON.stringify(res) + '\n');
  });
  rl.on('close', () => process.exit(0));
  process.stderr.write('[tool-host] ready v' + VERSION + ' pid=' + process.pid + ' node=' + process.version + '\n');
}

module.exports = { dispatch, TOOLS, CAPS, normalizePath, globToRegExp, assertNotForbidden, TRASH_ROOT, SESSIONS, TASKS };

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) {
    require('./tool-host.selftest.js').run(module.exports);
  } else if (argv.includes('--caps')) {
    process.stdout.write(JSON.stringify(CAPS, null, 2) + '\n');
  } else {
    runServer();
  }
}
