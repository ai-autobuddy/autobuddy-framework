// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/**
 * ============ 本地文件与命令工具（桌面端专属） ============
 * 约定：
 *   ① 先上「读文件 / 写文件 / 列目录 / 查文件 / 执行命令」5 个，桌面端；
 *   ② 执行口径照「先读 → 再执行 → 再写」，无需二次确认（原话：复杂任务不可能一直等二次三次四次确认）。
 *
 * 与既有的 shell:writeLocalFile 同源同口径，不另造一套规矩：
 *   · 必须绝对路径（相对路径一律拒，防止按 cwd 瞎猜）
 *   · 系统目录 / 程序目录 / 客户端自身目录一律禁写
 *   · 可执行 / 驱动类后缀（exe dll sys scr msi com pif cpl drv ocx efi lnk）一律禁写
 *   · 父目录必须已存在（不自动建目录）
 *   · 覆盖前先整份备份 <原名>.bak-<时间戳>
 *   · 先写同目录 .tmp 再 rename（断电/报错不留半个坏文件）
 *
 * 与既有实现的差异（本次设计要求）：
 *   · 不再弹二次确认 —— 改由「物理硬约束 + 写前自动备份」兜底，用户不被反复打断
 *   · 新增命令执行，按「黑名单 + 超时 + 输出截断」兜底，而不是逐条问
 *
 * 只在桌面壳内启用（AB_DESKTOP=1 或 AB_LOCAL_TOOLS=1）；网页版无写盘/执行能力。
 *
 * ============ ：批量多文件编辑 ============
 * 约定：「按 A 起」——扩展现有的写文件工具一次收多个文件、产出一份合并差异，
 * **不新增工具名**（工具数仍 11，不动主进程 main.js 的白名单）。
 *
 * 为什么不是「一个文件一条调用」：用户说「把这三个页面的标题都改一下」时，
 *   模型要发 3 次调用、看 3 份回执、还要自己拼「到底总共改了多少」；一旦第 2 个文件
 *   失败，前面那个已经落盘了 —— 用户拿到的是「改了一半」的现场。
 *
 * 本次的硬规矩：
 *   · **先全量预检，全部通过才落盘**；任一文件不合法 ⇒ 一个都不写，并逐条报出哪个为什么不合法
 *   · 每个文件仍然单独走 pathGuard（绝对路径 / 系统目录 / 可执行后缀）+ 父目录须存在 +
 *     大小上限 + 覆盖前 .bak-<时间戳> + 原子写 + sandbox.track，一条都没省
 *   · fs_edit 的多条替换按提交顺序在同一份内容上串行预演，每条仍要求唯一命中，
 *     报错要指到「第几处 · 哪个文件」
 *   · 差异用零依赖的行级 LCS 生成统一差异（@@ -a,b +c,d @@），多文件按 --- / +++ 分段，
 *     整体设字符上限，超了只给统计不给正文
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { exec } = require('child_process');

// 逐路径沙箱（任务级快照 + 整体回滚）。只取单例，dataDir 由 index.js 注入。
const { sandbox } = require('./sandbox');

// 只读命令 —— 不改磁盘，执行前不做目录快照（省掉绝大多数开销）
const READONLY_CMD_RE = /^\s*(dir|ls|ll|cat|type|head|tail|more|less|find|findstr|grep|rg|where|which|pwd|echo|node\s+-[vV]|python\s+--?[vV]|npm\s+(ls|list|view|v)\b|git\s+(status|log|diff|show|branch|remote|config\s+--get))/i;

const LOCAL_ENABLED = process.env.AB_DESKTOP === '1' || process.env.AB_LOCAL_TOOLS === '1';

// ---------- 限额 ----------
const MAX_READ_BYTES = 8 * 1024 * 1024;    // 单次读上限 8MB
const MAX_WRITE_BYTES = 8 * 1024 * 1024;   // 单次写上限 8MB（与既有实现对齐）
const MAX_CMD_OUTPUT = 30000;              // 命令输出截断阈值（字符）
// 设计要求「15 秒根本就不够」—— 默认给 3 分钟，硬上限 10 分钟。
//   复杂任务里一条 npm install / mvn package / 全量测试本来就该跑几分钟，
//   卡在 60s/300s 等于把「真干活」这条路堵死。真要防挂死靠的是超时终止 + 输出截断，不是压短时限。
const DEFAULT_TIMEOUT = 180 * 1000;
const MAX_TIMEOUT = 600 * 1000;
const DEFAULT_LIST_MAX = 500;
const DEFAULT_SEARCH_MAX = 50;

const EXEC_EXT = /\.(exe|dll|sys|scr|msi|com|pif|cpl|drv|ocx|efi|lnk)$/i;

// 目录遍历时跳过的重目录（避免列一次目录把整台机器扫一遍）
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.next', '.nuxt',
  'target', 'out', '__pycache__', '.venv', 'venv', '.idea', '.vscode', 'coverage', '.cache',
  '$Recycle.Bin', 'System Volume Information', 'Windows', 'Program Files', 'Program Files (x86)']);

// ---------- 凭据硬禁（读也必须拦） ----------
// 为什么写也要有、读更必须有：
//   · 写守的是「别把系统搞坏」，所以拦系统目录；
//   · 读守的是「别把凭据送出去」，所以拦的是**长什么样**，不是长在哪 ——
//     密钥文件可以出现在桌面、下载目录、项目根的任意一层，按目录拦一定漏。
// 判定只看 basename（不区分大小写），不整路径匹配，避免误伤 data/.env.example 这类说明文件。
const CRED_NAME_EXACT = new Set([
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa.pub', 'id_dsa.pub', 'id_ecdsa.pub', 'id_ed25519.pub',
  '.netrc', '_netrc', '.pgpass', '.my.cnf', 'shadow', '.htpasswd',
  'credentials', 'credentials.json', 'service-account.json', 'service_account.json',
  'secrets.json', 'secret.json', 'keystore', 'keystore.json', 'wallet.dat',
]);
const CRED_NAME_RE = [
  /^\.env(\.[\w-]+)?$/i,             // .env / .env.local / .env.production …
  /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg)$/i,
  /^(token|tokens|auth|authinfo|credential|credentials|secret|secrets|passwd|password|passwords|apikey|api-key|api_key)(\.[\w-]+)?$/i,
  /\.(npmrc|pypirc|dockercfg)$/i,
  /^\.aws$|^\.ssh$/i,
];
// 免检白名单：示例/模板类文件不含真凭据，拦了只会让「照文档配环境」这一步卡死
const CRED_ALLOW_RE = /\.(example|sample|template|dist|md|mdx|txt|rst)$/i;

function isCredentialFile(abs) {
  const base = path.basename(abs);
  if (!base) return false;
  if (CRED_ALLOW_RE.test(base)) return false;
  const low = base.toLowerCase();
  if (CRED_NAME_EXACT.has(low)) return true;
  for (const re of CRED_NAME_RE) { if (re.test(base)) return true; }
  // 双扩展名兜底：my.env.bak / prod.key.old 这类改动过尾巴的
  const stem = low.replace(/\.(bak|old|orig|tmp|copy|save|swp|~\d+|\d{8,14})$/, '');
  if (stem !== low) return isCredentialFile(path.join(path.dirname(abs), stem));
  return false;
}

// ---------- 路径守卫 ----------
function blockDirs() {
  const out = [];
  const add = (v) => {
    if (!v || !String(v).trim()) return;
    let p = path.resolve(String(v)).replace(/[\\/]+$/, '');
    // Windows 短路径、映射目录和链接必须展开到最终真实位置再比较。
    try { p = fs.realpathSync.native(p).replace(/[\\/]+$/, ''); } catch (_) {}
    out.push(p);
  };
  if (process.platform === 'win32') {
    add(process.env.SystemRoot || process.env.windir || 'C:\\Windows');
    add(process.env.ProgramFiles || 'C:\\Program Files');
    add(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)');
    add(process.env.ProgramW6432 || 'C:\\Program Files');
    add(process.env.ProgramData || 'C:\\ProgramData');
    add('C:\\$Recycle.Bin');
    add('C:\\System Volume Information');
  } else {
    ['/System', '/usr', '/bin', '/sbin', '/etc', '/var', '/private', '/Library', '/boot', '/dev', '/proc', '/sys']
      .forEach(add);
  }
  // 环境变量显式声明的受保护目录（非 Windows 上只有显式设置才生效）。
  // 自定义安装位置时宿主可覆盖；也让「写保护区逃逸」用例在非 Windows 上同样可验。
  ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'SystemRoot', 'windir']
    .forEach((k) => { if (process.env[k]) add(process.env[k]); });
  // 本程序自己的地盘：bff → autobuddy → vendor → 壳根
  try { add(path.resolve(__dirname, '..', '..', '..')); } catch (_) {}
  try { add(path.resolve(__dirname)); } catch (_) {}
  return Array.from(new Set(out.filter(Boolean)));
}

// kind: 'write' | 'read'
function pathGuard(rawPath, kind, realTarget) {
  const s = String(rawPath == null ? '' : rawPath).trim();
  if (!s) return { ok: false, code: 'EMPTY', msg: '路径为空' };
  if (s.indexOf('\0') >= 0) return { ok: false, code: 'BAD_PATH', msg: '路径含非法字符' };
  let p = s;
  if (p === '~' || p.indexOf('~/') === 0 || p.indexOf('~\\') === 0) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) {
    return { ok: false, code: 'NOT_ABSOLUTE', msg: '必须给完整路径（带盘符），例如 D:\\资料\\报告.md；收到的是相对路径：' + s };
  }
  const abs = path.resolve(p);
  if (kind === 'write' && EXEC_EXT.test(abs)) {
    return { ok: false, code: 'EXEC_BLOCKED', msg: '这是可执行 / 驱动类文件（' + path.extname(abs) + '），写入接口不碰这类文件。文档、代码、表格、数据文件都可以写。' };
  }
  // 读写的共同底线：凭据类文件一律不碰（两个方向都拦，避免「读出来再传出去」）
  if (isCredentialFile(abs)) {
    return {
      ok: false, code: 'CREDENTIAL_BLOCKED',
      msg: '这是凭据 / 密钥类文件（' + path.basename(abs) + '），本机工具不读不写。需要配置请让用户本人操作。',
    };
  }
  if (kind === 'write') {
    const low = abs.toLowerCase();
    for (const d of blockDirs()) {
      const dl = String(d).toLowerCase();
      if (low === dl || low.indexOf(dl + path.sep.toLowerCase()) === 0) {
        return { ok: false, code: 'BLOCKED_DIR', msg: '这个位置属于系统目录或本程序目录（' + d + '），不允许写入。请换到桌面、文档或数据盘。' };
      }
    }
  }
  return { ok: true, target: abs };
}

// 字符串路径合法不代表真实目标合法：Windows junction、目录链接、文件符号链接
// 都可能把已放行的别名带到另一个目录。已存在目标直接 realpath；新文件则解析
// 最近的已存在父目录，再拼回尚未创建的尾段。权限或系统解析失败一律拒绝。
async function realPathGuard(rawPath, kind) {
  const first = pathGuard(rawPath, kind);
  if (!first.ok) return first;
  const abs = first.target;
  let resolved = '';
  try { resolved = fs.realpathSync.native(abs); }
  catch (e) {
    if (e.code !== 'ENOENT') return { ok: false, code: 'REALPATH_FAILED', msg: '无法核验路径的真实目标，已拒绝操作：' + abs };
    let parent = path.dirname(abs);
    const tail = [path.basename(abs)];
    while (true) {
      try {
        const root = fs.realpathSync.native(parent);
        resolved = path.join(root, ...tail.reverse());
        break;
      } catch (pe) {
        if (pe.code !== 'ENOENT') return { ok: false, code: 'REALPATH_FAILED', msg: '无法核验父目录的真实位置，已拒绝操作：' + parent };
        const up = path.dirname(parent);
        if (up === parent) return { ok: false, code: 'REALPATH_FAILED', msg: '找不到可核验的已存在父目录：' + abs };
        tail.push(path.basename(parent));
        parent = up;
      }
    }
  }
  const second = pathGuard(resolved, kind, true);
  if (!second.ok) {
    return { ok: false, code: second.code, msg: '路径的真实目标未通过安全检查：' + second.msg };
  }
  return { ok: true, target: path.resolve(resolved), requested: abs };
}

function humanSize(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(2) + ' GB';
}

function stamp() {
  const d = new Date();
  const z = (v) => String(v).padStart(2, '0');
  return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds());
}

function sameRealPath(a, b) {
  const aa = path.resolve(a);
  const bb = path.resolve(b);
  return process.platform === 'win32' ? aa.toLowerCase() === bb.toLowerCase() : aa === bb;
}

// 在真正打开文件前再核验一次，避免检查后链接被替换。已存在文件必须使用
// 不带 follow 的句柄读取或追加；覆盖写随后用 rename 替换目录项，绝不跟随文件链接。
async function openVerifiedFile(abs, kind, flags) {
  const g = await realPathGuard(abs, kind);
  if (!g.ok) throw new Error(g.msg);
  const h = await fsp.open(g.target, flags);
  const again = await realPathGuard(abs, kind);
  if (!again.ok || !sameRealPath(again.target, g.target)) {
    await h.close();
    throw new Error('文件位置在操作前发生变化，已中止，请重试：' + abs);
  }
  return { handle: h, path: g.target };
}

async function readVerifiedFile(abs, kind) {
  const opened = await openVerifiedFile(abs, kind, 'r');
  try { return { buf: await opened.handle.readFile(), path: opened.path }; }
  finally { await opened.handle.close(); }
}

async function appendVerifiedFile(abs, buf) {
  const opened = await openVerifiedFile(abs, 'write', 'a');
  try { await opened.handle.writeFile(buf); }
  finally { await opened.handle.close(); }
}

// 原子写：先写 .tmp 再 rename。返回备份文件名（无则空串）
async function atomicWrite(abs, buf) {
  const checked = await realPathGuard(abs, 'write');
  if (!checked.ok) throw new Error(checked.msg);
  abs = checked.target;
  // 写前把「原状」记进本次任务沙箱。任何失败都不影响写入；
  //   不在任务作用域内（BFF 自身状态写盘）时 track 自动返回 false。
  try { await sandbox.track(abs); } catch (_) {}
  const dir = path.dirname(abs);
  const tmp = path.join(dir, '.ab-w-' + process.pid + '-' + Date.now() + '.tmp');
  let bak = '';
  let exists = false;
  try { const st = await fsp.stat(abs); exists = st.isFile(); } catch (_) {}
  if (exists) {
    bak = abs + '.bak-' + stamp();
    try { await fsp.copyFile(abs, bak); } catch (e) { throw new Error('写前备份失败，已中止写入（原文件未动）：' + e.message); }
  }
  try {
    const recheck = await realPathGuard(abs, 'write');
    if (!recheck.ok || !sameRealPath(recheck.target, abs)) throw new Error('写入目标在落盘前发生变化，已中止：' + abs);
    const h = await fsp.open(tmp, 'wx');
    try { await h.writeFile(buf); } finally { await h.close(); }
    await fsp.rename(tmp, abs);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch (_) {}
    throw e;
  }
  return { bak, existed: exists };
}

// ============ 批量多文件 ============
const MAX_BATCH_FILES = 50;        // 一次最多写多少个文件
const MAX_BATCH_EDITS = 200;       // 一次最多提交多少处替换
const DIFF_CTX = 3;                // 差异上下文行数（与 git 默认一致）
const DIFF_MAX_CHARS = 20000;      // 整份合并差异的字符上限，超出只给统计
const DIFF_MAX_CELLS = 4000000;    // LCS 动态规划单元格上限，超出退化为「整段删 + 整段加」

function normNL(s) { return String(s == null ? '' : s).replace(/\r\n/g, '\n'); }
// 按行切，但「以换行结尾」不产生一个幻影空行 —— 否则 3 行的文件会被算成 4 行
function splitLines(s) {
  const t = normNL(s);
  if (t === '') return [];
  const out = t.split('\n');
  if (out[out.length - 1] === '') out.pop();
  return out;
}

// 行级 LCS → 操作序列 [{op:' '|'-'|'+', line}]
// 先掐掉公共前后缀把规模压下来：改一个文件的几行，中间段通常只有几十行。
function diffOps(a, b) {
  const n = a.length, m = b.length;
  let head = 0;
  while (head < n && head < m && a[head] === b[head]) head++;
  let ae = n, be = m;
  while (ae > head && be > head && a[ae - 1] === b[be - 1]) { ae--; be--; }
  const A = a.slice(head, ae);
  const B = b.slice(head, be);
  const ops = [];
  for (let i = 0; i < head; i++) ops.push({ op: ' ', line: a[i] });
  if (!A.length || !B.length || A.length * B.length > DIFF_MAX_CELLS) {
    // 一边整段没了，或规模太大不值得算 —— 直接整段删 + 整段加（结果仍然正确，只是不够精细）
    for (const l of A) ops.push({ op: '-', line: l });
    for (const l of B) ops.push({ op: '+', line: l });
  } else {
    const rows = A.length + 1;
    const dp = new Array(rows);
    for (let i = 0; i < rows; i++) dp[i] = new Int32Array(B.length + 1);
    for (let i = A.length - 1; i >= 0; i--) {
      const row = dp[i], nxt = dp[i + 1];
      for (let j = B.length - 1; j >= 0; j--) {
        row[j] = A[i] === B[j] ? nxt[j + 1] + 1 : (nxt[j] >= row[j + 1] ? nxt[j] : row[j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < A.length && j < B.length) {
      if (A[i] === B[j]) { ops.push({ op: ' ', line: A[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ op: '-', line: A[i] }); i++; }
      else { ops.push({ op: '+', line: B[j] }); j++; }
    }
    while (i < A.length) { ops.push({ op: '-', line: A[i] }); i++; }
    while (j < B.length) { ops.push({ op: '+', line: B[j] }); j++; }
  }
  for (let i = ae; i < n; i++) ops.push({ op: ' ', line: a[i] });
  return ops;
}

// 统一差异：返回 {text, added, removed, hunks}
function unifiedDiff(oldText, newText) {
  // 空文件按「零行」算（不是「一个空行」），这样新建文件的块头是 @@ -0,0 +1,n @@，与 git 一致
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = diffOps(a, b);
  let pa = 0, pb = 0, added = 0, removed = 0;
  const meta = [];
  for (const o of ops) {
    meta.push({ op: o.op, line: o.line, aBefore: pa, bBefore: pb });
    if (o.op === ' ') { pa++; pb++; }
    else if (o.op === '-') { pa++; removed++; }
    else { pb++; added++; }
  }
  if (!added && !removed) return { text: '', added: 0, removed: 0, hunks: 0 };
  // 变更点各自带 DIFF_CTX 行上下文，挨着的合并成一块
  const ranges = [];
  let cur = null;
  for (let i = 0; i < meta.length; i++) {
    if (meta[i].op === ' ') continue;
    const lo = Math.max(0, i - DIFF_CTX);
    const hi = Math.min(meta.length - 1, i + DIFF_CTX);
    if (cur && lo <= cur.hi + 1) { if (hi > cur.hi) cur.hi = hi; }
    else { if (cur) ranges.push(cur); cur = { lo, hi }; }
  }
  if (cur) ranges.push(cur);
  const out = [];
  for (const r of ranges) {
    const seg = meta.slice(r.lo, r.hi + 1);
    let aCnt = 0, bCnt = 0;
    for (const x of seg) { if (x.op !== '+') aCnt++; if (x.op !== '-') bCnt++; }
    const aStart = seg[0].aBefore + (aCnt ? 1 : 0);
    const bStart = seg[0].bBefore + (bCnt ? 1 : 0);
    out.push('@@ -' + aStart + ',' + aCnt + ' +' + bStart + ',' + bCnt + ' @@');
    for (const x of seg) out.push(x.op + x.line);
  }
  return { text: out.join('\n'), added, removed, hunks: ranges.length };
}

// 把多个文件的差异拼成一份，整体控长
function composeDiff(entries) {
  const parts = [];
  let totalAdd = 0, totalDel = 0;
  let budget = DIFF_MAX_CHARS, clipped = false;
  for (const e of entries) {
    totalAdd += e.added || 0;
    totalDel += e.removed || 0;
    if (!e.diff || budget <= 0) { if (e.diff && budget <= 0) clipped = true; continue; }
    let seg = '--- ' + e.path + '\n+++ ' + e.path + '\n' + e.diff;
    if (seg.length > budget) {
      seg = seg.slice(0, budget) + '\n…（后面的差异过长已省略，以文件实际内容为准）';
      clipped = true;
    }
    budget -= seg.length;
    parts.push(seg);
  }
  return { text: parts.join('\n\n'), totalAdd, totalDel, clipped };
}

// ---------- 读文件 ----------
async function fsRead(args) {
  const g = await realPathGuard(args.path || args.file_path || args.file, 'read');
  if (!g.ok) throw new Error(g.msg);
  const p = g.target;
  let st;
  try { st = await fsp.stat(p); } catch (e) { throw new Error('读不到这个文件：' + p + '（' + (e.code || e.message) + '）'); }
  if (st.isDirectory()) throw new Error('这是一个目录，不是文件：' + p + '。要看里面有什么，用 fs_list。');
  if (st.size > MAX_READ_BYTES) throw new Error('文件 ' + humanSize(st.size) + '，超过单次读取上限 ' + humanSize(MAX_READ_BYTES) + '。请用 offset/limit 分段读。');
  const raw = (await readVerifiedFile(p, 'read')).buf;
  // 粗判二进制：前 8KB 出现 NUL 即视为二进制
  const probe = raw.subarray(0, 8192);
  if (probe.indexOf(0) >= 0) throw new Error('这是二进制文件，不是文本，读出来没有意义：' + p);
  const text = raw.toString('utf8');
  const lines = text.split(/\r?\n/);
  const total = lines.length;
  const offset = Math.max(0, parseInt(args.offset, 10) || 0);
  const limit = Math.min(Math.max(parseInt(args.limit, 10) || 2000, 1), 5000);
  const slice = lines.slice(offset, offset + limit);
  const end = offset + slice.length;
  const body = slice.map((ln, i) => String(offset + i + 1).padStart(6, ' ') + '\t' + ln).join('\n');
  const tail = end < total ? '\n\n…（还有 ' + (total - end) + ' 行未显示，需要续读请传 offset=' + end + '）' : '';
  const numbered = (offset > 0 ? '（从第 ' + (offset + 1) + ' 行开始）\n' : '') + body + tail;
  return {
    summary: '已读取 ' + slice.length + ' 行 / ' + humanSize(raw.length) + (total > slice.length ? '（共 ' + total + ' 行）' : ''),
    content: numbered || '（空文件）',
    raw: { path: p, total, offset, limit, bytes: raw.length },
  };
}

// ---------- 写文件 ----------
async function fsWrite(args) {
  // 一次写多个文件
  const many = Array.isArray(args.files) ? args.files : null;
  if (many) {
    if (!many.length) throw new Error('files 是空的，没有要写的文件。');
    return await fsWriteBatch(many);
  }
  if (!(args.path || args.file_path || args.file)) {
    throw new Error('缺少 path（要写的文件完整路径）；一次要写多个文件请传 files 数组。');
  }
  const g = await realPathGuard(args.path || args.file_path || args.file, 'write');
  if (!g.ok) throw new Error(g.msg);
  const p = g.target;
  const content = args.content != null ? String(args.content) : (args.text != null ? String(args.text) : '');
  const append = args.append === true;
  const buf = Buffer.from(content, 'utf8');
  if (buf.length > MAX_WRITE_BYTES) throw new Error('要写入 ' + humanSize(buf.length) + '，超过单次上限 ' + humanSize(MAX_WRITE_BYTES) + '（可拆成几份分别写）');
  const dir = path.dirname(p);
  let dst;
  try { dst = await fsp.stat(dir); } catch (_) { throw new Error('上一级目录不存在：' + dir + '（不自动建目录，请先建好或换已有目录）'); }
  if (!dst.isDirectory()) throw new Error('上一级不是目录：' + dir);
  let tst = null;
  try { tst = await fsp.stat(p); } catch (_) {}
  if (tst && tst.isDirectory()) throw new Error('同名位置是个目录，不能当文件写：' + p);
  if (append) {
    if (tst && tst.size + buf.length > MAX_WRITE_BYTES) throw new Error('追加后超过单次上限 ' + humanSize(MAX_WRITE_BYTES));
    try { await sandbox.track(p); } catch (_) {}
    await appendVerifiedFile(p, buf);
    const lines = content.split(/\r?\n/).length;
    return { summary: '已追加 ' + lines + ' 行 +' + lines + ' → ' + p, content: '已追加写入：' + p + '\n本次 +' + lines + ' 行', raw: { path: p, append: true, bytes: buf.length } };
  }
  const { bak, existed } = await atomicWrite(p, buf);
  const lines = content.split(/\r?\n/).length;
  return {
    summary: (existed ? '已覆盖写入' : '已新建') + ' +' + lines + ' → ' + p,
    content: (existed ? '已覆盖写入（原文件已备份为 ' + path.basename(bak) + '）' : '已新建文件') + '\n路径：' + p + '\n本次 +' + lines + ' 行 / ' + humanSize(buf.length),
    raw: { path: p, existed, backup: bak, bytes: buf.length },
  };
}

// 一次写多个文件 —— 先全部预检，全过才落盘，最后给一份合并差异
async function fsWriteBatch(list) {
  if (list.length > MAX_BATCH_FILES) {
    throw new Error('一次最多写 ' + MAX_BATCH_FILES + ' 个文件，这次收到 ' + list.length + ' 个，请分批提交。');
  }

  // ===== 第一步：全量预检（这一阶段一个字节都不写）=====
  const problems = [];
  const plan = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const it = list[i] || {};
    const rawPath = it.path || it.file_path || it.file;
    const no = '第 ' + (i + 1) + ' 个' + (rawPath ? '（' + String(rawPath) + '）' : '');
    const g = await realPathGuard(rawPath, 'write');
    if (!g.ok) { problems.push(no + '：' + g.msg); continue; }
    const p = g.target;
    if (seen.has(p)) { problems.push(no + '：和前面某个文件是同一个路径，重复了（同一文件的多处改动请用 fs_edit 的 edits）'); continue; }
    seen.add(p);
    const content = it.content != null ? String(it.content) : (it.text != null ? String(it.text) : null);
    if (content == null) { problems.push(no + '：缺少 content（整个文件要写入的完整内容）'); continue; }
    const append = it.append === true;
    const buf = Buffer.from(content, 'utf8');
    if (buf.length > MAX_WRITE_BYTES) {
      problems.push(no + '：内容 ' + humanSize(buf.length) + '，超过单次写上限 ' + humanSize(MAX_WRITE_BYTES));
      continue;
    }
    const dir = path.dirname(p);
    let dst;
    try { dst = await fsp.stat(dir); } catch (_) { problems.push(no + '：上一级目录不存在 ' + dir + '（不自动建目录）'); continue; }
    if (!dst.isDirectory()) { problems.push(no + '：上一级不是目录 ' + dir); continue; }
    let tst = null;
    try { tst = await fsp.stat(p); } catch (_) {}
    if (tst && tst.isDirectory()) { problems.push(no + '：同名位置是个目录，不能当文件写'); continue; }
    if (append && tst && tst.size + buf.length > MAX_WRITE_BYTES) { problems.push(no + '：追加后超过单次上限 ' + humanSize(MAX_WRITE_BYTES)); continue; }

    // 旧内容只为出差异；读不了/二进制就标上，不让它拖垮整个批次
    // 新建文件走「空 → 全文」的差异，绝不能算成二进制
    let oldText = '', binary = false;
    if (tst && tst.isFile()) {
      if (tst.size > MAX_READ_BYTES) binary = true;
      else {
        try {
          const r = (await readVerifiedFile(p, 'read')).buf;
          if (r.subarray(0, 4096).indexOf(0) >= 0) binary = true;
          else oldText = r.toString('utf8');
        } catch (_) { binary = true; }
      }
    }
    plan.push({ no, path: p, content, append, buf, existed: !!(tst && tst.isFile()), oldText, binary });
  }
  if (problems.length) {
    throw new Error('批量写入前检查没通过，**一个文件都没动**：\n' + problems.map((s) => '· ' + s).join('\n') +
      '\n改好后重新提交整批即可（已经合法的那些不用改）。');
  }

  // ===== 第二步：逐个落盘（每个文件仍然单走 pathGuard 口径 + 备份 + 原子写）=====
  const done = [];
  const failed = [];
  for (const it of plan) {
    try {
      if (it.append) {
        try { await sandbox.track(it.path); } catch (_) {}
        await appendVerifiedFile(it.path, it.buf);
        const d = it.binary ? { text: '', added: 0, removed: 0 } : unifiedDiff(it.oldText, it.oldText + it.content);
        done.push({ path: it.path, added: d.added, removed: d.removed, diff: d.text, backup: '',
          existed: it.existed, mode: 'append', binary: it.binary });
      } else {
        const r = await atomicWrite(it.path, it.buf);
        const d = it.binary ? { text: '', added: 0, removed: 0 } : unifiedDiff(it.oldText, it.content);
        done.push({ path: it.path, added: d.added, removed: d.removed, diff: d.text, backup: r.bak,
          existed: r.existed, mode: 'write', binary: it.binary });
      }
    } catch (e) {
      failed.push('· ' + it.path + '：' + ((e && e.message) || String(e)));
    }
  }
  if (!done.length) {
    throw new Error('这些文件一个都没写成功：\n' + failed.join('\n'));
  }

  // ===== 第三步：一份合并差异 =====
  const cd = composeDiff(done);
  const head = '一次写 ' + done.length + ' 个文件' + (failed.length ? '（另有 ' + failed.length + ' 个失败）' : '') +
    '，改动合计 +' + cd.totalAdd + ' -' + cd.totalDel + ' 行。';
  const body = [];
  body.push(head);
  body.push('');
  for (const c of done) {
    const tags = [];
    if (c.mode === 'append') tags.push(c.existed ? '追加' : '追加新建');
    else tags.push(c.existed ? '覆盖' : '新建');
    if (c.binary) tags.push('二进制或超大，未出差异');
    if (c.backup) tags.push('已备份 ' + path.basename(c.backup));
    body.push('· ' + c.path + '  +' + c.added + ' -' + c.removed + '  （' + tags.join(' · ') + '）');
  }
  if (failed.length) {
    body.push('');
    body.push('【没写成功的 —— 原文件未动】');
    body.push(failed.join('\n'));
  }
  if (cd.text) {
    body.push('');
    body.push('【合并差异】');
    body.push(cd.text);
    if (cd.clipped) body.push('…（差异过长已截断，以各文件实际内容为准）');
  }
  return {
    summary: '一次写入 ' + done.length + ' 个文件 · +' + cd.totalAdd + ' -' + cd.totalDel,
    content: body.join('\n'),
    raw: {
      batch: true, count: done.length, failed: failed.length,
      totalAdd: cd.totalAdd, totalDel: cd.totalDel, diffClipped: cd.clipped,
      files: done.map((c) => ({ path: c.path, added: c.added, removed: c.removed, mode: c.mode, backup: c.backup })),
    },
  };
}

// ---------- 精确替换 ----------
async function fsEdit(args) {
  // 一次提交多处替换（可跨多个文件）
  const many = Array.isArray(args.edits) ? args.edits : null;
  if (many) {
    if (!many.length) throw new Error('edits 是空的，没有要改的地方。');
    return await fsEditBatch(many);
  }
  if (!(args.path || args.file_path || args.file)) {
    throw new Error('缺少 path（要改的文件完整路径）；一次要改多处或跨多个文件请传 edits 数组。');
  }
  const g = await realPathGuard(args.path || args.file_path || args.file, 'write');
  if (!g.ok) throw new Error(g.msg);
  const p = g.target;
  const oldText = String(args.old_text != null ? args.old_text : (args.oldText != null ? args.oldText : (args.old_string != null ? args.old_string : '')));
  const newText = String(args.new_text != null ? args.new_text : (args.newText != null ? args.newText : (args.new_string != null ? args.new_string : '')));
  if (!oldText) throw new Error('缺少 old_text（要替换掉的原文本）');
  let raw;
  try { raw = (await readVerifiedFile(p, 'read')).buf.toString('utf8'); } catch (e) { throw new Error('读不到这个文件：' + p + '（' + (e.code || e.message) + '）'); }
  // 统一行尾后再匹配，避免「看着一样却匹配不上」
  const normRaw = raw.replace(/\r\n/g, '\n');
  const normOld = oldText.replace(/\r\n/g, '\n');
  const crlf = /\r\n/.test(raw);
  let count = 0;
  let idx = 0;
  while (true) {
    const j = normRaw.indexOf(normOld, idx);
    if (j < 0) break;
    count++; idx = j + normOld.length;
    if (count > 2000) break;
  }
  if (count === 0) throw new Error('文件里找不到要替换的原文本。请先 fs_read 确认原文（注意空格与缩进必须一致）。');
  const replaceAll = args.replace_all === true || args.replaceAll === true;
  if (count > 1 && !replaceAll) throw new Error('要替换的原文本在文件里出现了 ' + count + ' 次，不唯一。请把 old_text 写长一些（带上前后文）让它唯一，或传 replace_all=true 全部替换。');
  const nextNorm = replaceAll ? normRaw.split(normOld).join(newText.replace(/\r\n/g, '\n')) : normRaw.replace(normOld, newText.replace(/\r\n/g, '\n'));
  const out = crlf ? nextNorm.replace(/\n/g, '\r\n') : nextNorm;
  const buf = Buffer.from(out, 'utf8');
  if (buf.length > MAX_WRITE_BYTES) throw new Error('改完超过单次上限 ' + humanSize(MAX_WRITE_BYTES));
  const { bak } = await atomicWrite(p, buf);
  const addN = newText ? newText.split(/\r?\n/).length : 0;
  const delN = oldText ? oldText.split(/\r?\n/).length : 0;
  // 单文件也给一眼差异（短就带上，长就只报行数，避免把回复撑爆）
  const d = unifiedDiff(normRaw, nextNorm);
  const dLines = d.text ? d.text.split('\n').length : 0;
  const showDiff = d.text && dLines <= 30 && d.text.length <= 3000;
  const content = '已修改：' + p + '\n替换 ' + (replaceAll ? count : 1) + ' 处，+' + addN + ' -' + delN + ' 行\n原文件已备份为 ' + path.basename(bak) +
    (showDiff ? '\n\n【差异】\n--- ' + p + '\n+++ ' + p + '\n' + d.text : (d.text ? '\n（差异 ' + dLines + ' 行，较长未展开）' : ''));
  return {
    summary: '已修改 ' + (replaceAll ? count : 1) + ' 处 +' + addN + ' -' + delN + ' → ' + p,
    content,
    raw: { path: p, replaced: replaceAll ? count : 1, backup: bak, diff: d.text ? (showDiff ? d.text : null) : '', diffLines: dLines },
  };
}

// 一次提交多处替换 —— 逐文件串行预演，全部合法才落盘，最后给一份合并差异
async function fsEditBatch(list) {
  if (list.length > MAX_BATCH_EDITS) {
    throw new Error('一次最多提交 ' + MAX_BATCH_EDITS + ' 处替换，这次收到 ' + list.length + ' 处，请分批提交。');
  }

  // ===== 第一步：全量预检（这一阶段一个字节都不写）=====
  const problems = [];
  const order = [];
  const groups = new Map();
  for (let i = 0; i < list.length; i++) {
    const it = list[i] || {};
    const rawPath = it.path || it.file_path || it.file;
    const no = '第 ' + (i + 1) + ' 处' + (rawPath ? '（' + String(rawPath) + '）' : '');
    const g = await realPathGuard(rawPath, 'write');
    if (!g.ok) { problems.push(no + '：' + g.msg); continue; }
    const p = g.target;
    const oldText = String(it.old_text != null ? it.old_text : (it.oldText != null ? it.oldText : (it.old_string != null ? it.old_string : '')));
    const newText = String(it.new_text != null ? it.new_text : (it.newText != null ? it.newText : (it.new_string != null ? it.new_string : '')));
    if (!oldText) { problems.push(no + '：缺少 old_text（要替换掉的原文本）'); continue; }
    if (!groups.has(p)) { groups.set(p, []); order.push(p); }
    groups.get(p).push({
      no, oldText, newText,
      replaceAll: it.replace_all === true || it.replaceAll === true,
    });
  }

  const plan = [];
  let noop = 0;
  for (const p of order) {
    let raw;
    try { raw = (await readVerifiedFile(p, 'read')).buf.toString('utf8'); }
    catch (e) { problems.push('文件读不到：' + p + '（' + (e.code || e.message) + '）'); continue; }
    const items = groups.get(p);
    const crlf = /\r\n/.test(raw);
    const original = normNL(raw);
    let cur = original;
    let ok = true;
    // 按提交顺序在同一份内容上串行替换 —— 与真正落盘的最终结果完全一致
    for (const e of items) {
      const needle = normNL(e.oldText);
      let count = 0, idx = 0;
      while (true) { const j = cur.indexOf(needle, idx); if (j < 0) break; count++; idx = j + needle.length; if (count > 2000) break; }
      if (count === 0) {
        problems.push(e.no + '：文件里找不到这段原文本 —— 可能是前面某处已经改过它，或空格/缩进不一致。请先 fs_read 核对原文');
        ok = false; break;
      }
      if (count > 1 && !e.replaceAll) {
        problems.push(e.no + '：这段原文本在文件里出现 ' + count + ' 次，不唯一。请把 old_text 写长一些带上前后文，或传 replace_all=true');
        ok = false; break;
      }
      const rep = normNL(e.newText);
      cur = e.replaceAll ? cur.split(needle).join(rep) : cur.replace(needle, rep);
    }
    if (!ok) continue;
    if (cur === original) { noop += items.length; continue; }   // 新旧一样，等于没改，跳过不写
    const out = crlf ? cur.replace(/\n/g, '\r\n') : cur;
    const buf = Buffer.from(out, 'utf8');
    if (buf.length > MAX_WRITE_BYTES) {
      problems.push('文件 ' + p + '：改完 ' + humanSize(buf.length) + '，超过单次上限 ' + humanSize(MAX_WRITE_BYTES));
      continue;
    }
    plan.push({ path: p, buf, original, next: cur, edits: items.length });
  }
  if (problems.length) {
    throw new Error('批量修改前检查没通过，**一个文件都没动**：\n' + problems.map((s) => '· ' + s).join('\n') +
      '\n改好后重新提交整批即可（已经合法的那些不用改）。');
  }
  if (!plan.length) throw new Error('这些替换都不会改变文件内容（新文本和原文本一样），没有可执行的动作。');

  // ===== 第二步：逐个落盘 =====
  const done = [];
  const failed = [];
  for (const it of plan) {
    try {
      const r = await atomicWrite(it.path, it.buf);
      const d = unifiedDiff(it.original, it.next);
      done.push({ path: it.path, added: d.added, removed: d.removed, diff: d.text, backup: r.bak, edits: it.edits });
    } catch (e) {
      failed.push('· ' + it.path + '：' + ((e && e.message) || String(e)));
    }
  }
  if (!done.length) throw new Error('这些文件一个都没改成功：\n' + failed.join('\n'));

  // ===== 第三步：一份合并差异 =====
  const cd = composeDiff(done);
  const body = [];
  body.push('一次改完 ' + done.length + ' 个文件' + (failed.length ? '（另有 ' + failed.length + ' 个失败）' : '') +
    '，改动合计 +' + cd.totalAdd + ' -' + cd.totalDel + ' 行。' + (noop ? '（另有 ' + noop + ' 处新旧一样，已跳过）' : ''));
  body.push('');
  for (const c of done) {
    body.push('· ' + c.path + '  ' + c.edits + ' 处 · +' + c.added + ' -' + c.removed +
      (c.backup ? '  （已备份 ' + path.basename(c.backup) + '）' : ''));
  }
  if (failed.length) {
    body.push('');
    body.push('【没改成功的 —— 原文件未动】');
    body.push(failed.join('\n'));
  }
  if (cd.text) {
    body.push('');
    body.push('【合并差异】');
    body.push(cd.text);
    if (cd.clipped) body.push('…（差异过长已截断，以各文件实际内容为准）');
  }
  return {
    summary: '一次修改 ' + done.length + ' 个文件 · +' + cd.totalAdd + ' -' + cd.totalDel,
    content: body.join('\n'),
    raw: {
      batch: true, count: done.length, failed: failed.length, noop,
      totalAdd: cd.totalAdd, totalDel: cd.totalDel, diffClipped: cd.clipped,
      files: done.map((c) => ({ path: c.path, edits: c.edits, added: c.added, removed: c.removed, backup: c.backup })),
    },
  };
}

// ---------- 列目录 ----------
async function fsList(args) {
  const g = await realPathGuard(args.path || args.dir || args.directory, 'read');
  if (!g.ok) throw new Error(g.msg);
  const root = g.target;
  let st;
  try { st = await fsp.stat(root); } catch (e) { throw new Error('读不到这个目录：' + root + '（' + (e.code || e.message) + '）'); }
  const depth = Math.min(Math.max(parseInt(args.depth, 10) || 2, 1), 4);
  const showHidden = args.show_hidden === true || args.showHidden === true;
  const max = Math.min(Math.max(parseInt(args.max, 10) || DEFAULT_LIST_MAX, 1), 2000);
  const out = [];
  let dirN = 0, fileN = 0, truncated = false;

  async function walk(dir, level, prefix) {
    if (out.length >= max) { truncated = true; return; }
    let list;
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { out.push(prefix + '（无法读取：' + (e.code || e.message) + '）'); return; }
    list.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    for (const d of list) {
      if (out.length >= max) { truncated = true; return; }
      if (!showHidden && (d.name.startsWith('.') || d.name.startsWith('$'))) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        dirN++;
        out.push(prefix + d.name + path.sep);
        if (level < depth && !SKIP_DIRS.has(d.name)) await walk(full, level + 1, prefix + '  ');
        else if (level < depth && SKIP_DIRS.has(d.name)) out.push(prefix + '  （目录较大，已跳过内部）');
      } else {
        fileN++;
        let sz = '';
        try { const s = await fsp.stat(full); sz = humanSize(s.size); } catch (_) {}
        out.push(prefix + d.name + (sz ? '  ' + sz : ''));
      }
    }
  }
  if (st.isFile()) throw new Error('这是一个文件，不是目录：' + root + '。要看内容用 fs_read。');
  await walk(root, 1, '');
  const head = root + '  （' + dirN + ' 个目录 · ' + fileN + ' 个文件）';
  const tail = truncated ? '\n…（已达显示上限 ' + max + ' 条，请缩小范围或调大 max）' : '';
  return {
    summary: dirN + ' 个目录 · ' + fileN + ' 个文件',
    content: head + '\n' + (out.join('\n') || '（空目录）') + tail,
    raw: { path: root, dirs: dirN, files: fileN, truncated },
  };
}

// ---------- 查文件（按名 / 按内容） ----------
function globToRe(pat) {
  let s = String(pat || '').trim();
  if (!s) s = '*';
  // 只取末段做文件名匹配，路径部分忽略
  const seg = s.split(/[\\/]/).filter(Boolean).pop() || '*';
  let re = '';
  for (const ch of seg) {
    if (ch === '*') re += '[^\\\\/]*';
    else if (ch === '?') re += '.';
    else if ('.+^$()[]{}|\\'.indexOf(ch) >= 0) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp('^' + re + '$', 'i');
}

async function fsSearch(args) {
  const g = await realPathGuard(args.path || args.dir || args.directory, 'read');
  if (!g.ok) throw new Error(g.msg);
  const root = g.target;
  const pattern = String(args.pattern || args.query || args.keyword || '').trim();
  if (!pattern) throw new Error('缺少 pattern（要找的文件名通配符，或要检索的文本）');
  const mode = String(args.mode || 'both').toLowerCase();
  const max = Math.min(Math.max(parseInt(args.max_results, 10) || DEFAULT_SEARCH_MAX, 1), 300);
  const byName = mode === 'name' || mode === 'both';
  const byContent = mode === 'content' || mode === 'both';
  const reName = globToRe(pattern);
  const reContent = (() => { try { return new RegExp(pattern, 'i'); } catch (_) { return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); } })();
  const isWild = /[\*\?]/.test(pattern);

  const hits = [];
  let scanned = 0;

  async function walk(dir, level) {
    if (hits.length >= max || level > 6) return;
    let list;
    try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const d of list) {
      if (hits.length >= max) return;
      if (d.name.startsWith('.') || d.name.startsWith('$')) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        await walk(full, level + 1);
        continue;
      }
      // dirent 不跟随链接，不能把它当作普通文件直接读；目录链接也不递归。
      if (d.isSymbolicLink()) continue;
      scanned++;
      // 按文件名
      if (byName && reName.test(d.name)) {
        let sz = '';
        try { const s = await fsp.stat(full); sz = humanSize(s.size); } catch (_) {}
        hits.push({ kind: 'name', file: full, text: d.name + (sz ? '  ' + sz : '') });
        continue;
      }
      // 按内容（有通配符时默认不在正文里搜通配符，除非 mode 明确 content）
      if (byContent && (!isWild || mode === 'content')) {
        let st;
        try { st = await fsp.stat(full); } catch (_) { continue; }
        if (st.size > 2 * 1024 * 1024 || st.size === 0) continue;
        let raw;
        try { raw = (await readVerifiedFile(full, 'read')).buf; } catch (_) { continue; }
        if (raw.subarray(0, 4096).indexOf(0) >= 0) continue;   // 跳过二进制
        const text = raw.toString('utf8');
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (reContent.test(lines[i])) {
            hits.push({ kind: 'content', file: full, line: i + 1, text: String(lines[i]).trim().slice(0, 200) });
            if (hits.length >= max) return;
          }
        }
      }
    }
  }
  await walk(root, 1);

  const nameHits = hits.filter(h => h.kind === 'name');
  const contHits = hits.filter(h => h.kind === 'content');
  const fmt = (h) => h.kind === 'name' ? h.file : h.file + ':' + h.line + '  ' + h.text;
  const body = [];
  if (nameHits.length) body.push('【文件名命中 ' + nameHits.length + ' 个】\n' + nameHits.map(fmt).join('\n'));
  if (contHits.length) body.push('【内容命中 ' + contHits.length + ' 处】\n' + contHits.map(fmt).join('\n'));
  const content = body.length ? body.join('\n\n') : '（在 ' + root + ' 下扫了 ' + scanned + ' 个文件，没找到「' + pattern + '」）';
  return {
    summary: '命中 ' + hits.length + ' 处（扫描 ' + scanned + ' 个文件）',
    content,
    raw: { path: root, pattern, mode, scanned, hits: hits.length },
  };
}

// ---------- 执行命令 ----------
// 黑名单：只在「会造成不可逆破坏 / 关机 / 改账户 / 动引导」时才拒，其余一律放行（讲效率，不逐条问）
const DANGER_PATTERNS = [
  { re: /\bmkfs(\.\w+)?\b/i, why: '格式化文件系统' },
  { re: /\bformat\s+[a-z]:/i, why: '格式化磁盘' },
  { re: /\bdiskpart\b/i, why: '磁盘分区工具' },
  { re: /\bbcdedit\b/i, why: '修改启动引导' },
  { re: /\bvssadmin\s+delete/i, why: '删除卷影副本' },
  { re: /\bcipher\s+\/w/i, why: '擦除磁盘空闲空间' },
  { re: /\b(shutdown|reboot|halt|poweroff)\s/i, why: '关机 / 重启' },
  { re: /\bdd\s+if=[^|]*of=\/dev\//i, why: '裸写磁盘设备' },
  { re: />\s*\/dev\/(sd|nvme|hd)/i, why: '裸写磁盘设备' },
  { re: /\bnet\s+user\s+\S+\s+\S+\s+\/add\b/i, why: '新增系统账户' },
  { re: /\bnet\s+localgroup\s+administrators\s+.*\/add\b/i, why: '提权到管理员组' },
  { re: /\breg\s+delete\s+(hklm|hkey_local_machine)/i, why: '删除系统注册表项' },
  { re: /Remove-Item\s+[^|]*-Recurse[^|]*-Force\s+["']?[a-z]:\s*["']?\s*$/i, why: '递归强删整个盘' },
  { re: /\brm\s+(-[a-zA-Z]*\s+)*(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+["']?(\/|\/\*|[a-z]:[\\/]?\*?)["']?\s*$/i, why: '递归强删根目录' },
  { re: /\b(rd|rmdir)\s+\/s\s+\/q\s+["']?[a-z]:[\\/]?["']?\s*$/i, why: '递归强删整个盘' },
  { re: /\bdel\s+\/[fsq]\s+(\/[fsq]\s+)*["']?[a-z]:[\\/]?\*?\.?\*?["']?\s*$/i, why: '强删整个盘的文件' },
  { re: /\btakeown\s+\/f\s+[a-z]:\\windows/i, why: '夺取系统目录所有权' },
  { re: /\bicacls\s+[a-z]:\\windows/i, why: '改系统目录权限' },
  { re: /\btaskkill\b[^|]*\/im\s+(csrss|winlogon|lsass|services|wininit|smss)\.exe/i, why: '杀系统关键进程' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, why: 'fork 炸弹' },
  { re: /\bbcdedit|\bbootrec\s+\/fixmbr/i, why: '重写主引导记录' },
];

function runCommand(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const opts = {
      cwd: cwd || os.homedir(),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      // 环境变量白名单：只给「跑命令最小可用」的那一批。
      //   原先整份 process.env 透传，等于把客户端自己的凭据（API Key、令牌、代理口令）
      //   直接交给子进程 —— 子进程可能是 npm install 拉来的任意第三方脚本。
      env: childEnv(),
    };
    exec(command, opts, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || ''), ms: Date.now() - t0 });
    });
  });
}

// 子进程环境白名单：PATH 家族 + 语言运行时 + 终端/临时目录 + 少量日常必需。
//   · 不取整份 env；
//   · 明确剔除 ELECTRON_RUN_AS_NODE / NODE_OPTIONS（可被注入预加载脚本）；
//   · 名字里带 KEY / TOKEN / SECRET / PASSWORD / CREDENTIAL 的一律不放行，即使它在白名单模式里。
const ENV_KEEP = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'USERNAME', 'USER', 'LOGNAME', 'COMPUTERNAME', 'HOSTNAME', 'NUMBER_OF_PROCESSORS',
  'OS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'LANG', 'LC_ALL',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMW6432',
  'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'PUBLIC', 'PSModulePath',
  'NODE_PATH', 'NPM_CONFIG_PREFIX', 'JAVA_HOME', 'PYTHONIOENCODING', 'PYTHONUTF8',
  'GIT_TERMINAL_PROMPT', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'TERM', 'COLUMNS', 'LINES', 'SHELL',
];
const ENV_DENY_NAME = /(KEY|K3Y|TOKEN|SECRET|SECR3T|PASSW|PASSWORD|PASSWD|PWD|CREDENTIAL|COOKIE|SESSION|AUTH|PRIVATE|SALT|CERT|API[-_]?BASE|LICEN[SC]E[-_]?KEY)/i;
const ENV_DENY_EXACT = new Set(['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE',
  'NODE_EXTRA_CA_CERTS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'PROMPT_COMMAND',
  'PS4', 'PYTHONSTARTUP', 'PYTHONPATH']);

/**
 * 命令里「像凭据」的变量引用：$TOKEN / ${OPENAI_API_KEY} / %OPENAI_API_KEY%
 * 走白名单后子进程本来就看不到这些变量，但**报错信息与命令行本身会进对话与日志**，
 * 所以这里提前拒，避免「明明拿不到值，却把名字摆出来试探」这种来回。
 * 只拒「变量名像凭据」的引用，不动 $PATH / %TEMP% 这类正常用法。
 */
function credentialRefInCommand(cmd) {
  const re = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?|%([A-Za-z_][A-Za-z0-9_]*)%/g;
  let m;
  while ((m = re.exec(cmd))) {
    const name = m[1] || m[2] || '';
    if (!name) continue;
    if (ENV_DENY_NAME.test(name)) return name;
  }
  return '';
}

function childEnv() {
  const out = {};
  for (const k of ENV_KEEP) {
    const v = process.env[k];
    if (v === undefined) continue;
    if (ENV_DENY_EXACT.has(k) || ENV_DENY_NAME.test(k)) continue;
    out[k] = v;
  }
  // Windows 上缺 SystemRoot 会导致大量命令起不来，兜底补上（不含凭据）
  if (process.platform === 'win32') {
    if (!out.SystemRoot && !out.SYSTEMROOT) out.SystemRoot = process.env.SystemRoot || 'C:\\Windows';
    if (!out.ComSpec && !out.COMSPEC) out.ComSpec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    if (!out.PATHEXT) out.PATHEXT = '.COM;.EXE;.BAT;.CMD';
  }
  out.GIT_TERMINAL_PROMPT = '0';   // 防止 git 卡在交互式要密码
  return out;
}

async function execCommand(args) {
  const command = String(args.command || args.cmd || '').trim();
  if (!command) throw new Error('缺少 command（要执行的命令）');
  const timeout = Math.min(Math.max(parseInt(args.timeout, 10) || DEFAULT_TIMEOUT, 1000), MAX_TIMEOUT);
  let cwd = '';
  if (args.cwd) {
    const g = pathGuard(args.cwd, 'read');
    if (!g.ok) throw new Error('工作目录不合法：' + g.msg);
    cwd = g.target;
    try { const s = await fsp.stat(cwd); if (!s.isDirectory()) throw new Error('not dir'); }
    catch (_) { throw new Error('工作目录不存在或不是目录：' + cwd); }
  }
  for (const d of DANGER_PATTERNS) {
    if (d.re.test(command)) {
      throw new Error('这条命令被安全策略拒绝：' + d.why + '。这属于不可逆的系统级破坏操作，本机执行接口不接管。');
    }
  }
  // 凭据引用闸：子进程已拿不到这些变量（环境白名单），这里再提前拒掉「像在探测凭据」的命令行
  const credRef = credentialRefInCommand(command);
  if (credRef) {
    throw new Error('这条命令引用了凭据类环境变量（' + credRef + '）。子进程不继承任何密钥类变量，请改用别的方式完成任务。');
  }
  // 命令改哪些文件无法预知 ⇒ 执行前对整个工作目录做有界快照。
  //   有 cwd 扫 3 层；无 cwd（默认主目录）只扫顶层，避免把用户主目录整份复制。
  //   只读命令直接跳过 —— 每条命令都等几秒快照是不可接受的体验。
  //   ⚠️ 只读判定必须先排除「带重定向/管道/串联」的命令：echo hi > a.txt 写盘但 echo 本身是"只读"，
  //      单看命令名会漏掉——含 > | && ; $( 一律按"可能写盘"处理。
  try {
    const _mayWrite = /[>]|\||&&|;|\$\(/.test(command);
    if (_mayWrite || !READONLY_CMD_RE.test(command)) {
      await sandbox.snapshotTree(cwd || os.homedir(), { depth: cwd ? 3 : 1 });
    }
  } catch (_) {}
  const r = await runCommand(command, cwd, timeout);
  const clip = (s) => s.length > MAX_CMD_OUTPUT ? s.slice(0, MAX_CMD_OUTPUT) + '\n…（输出过长已截断，共 ' + s.length + ' 字符）' : s;
  const out = clip(r.stdout);
  const errOut = clip(r.stderr);
  const code = r.err ? (typeof r.err.code === 'number' ? r.err.code : (r.err.killed ? 'TIMEOUT' : 'ERR')) : 0;
  const parts = [];
  parts.push('$ ' + command);
  if (cwd) parts.push('（工作目录：' + cwd + '）');
  parts.push('');
  if (out.trim()) parts.push(out.trimEnd());
  if (errOut.trim()) parts.push('\n[stderr]\n' + errOut.trimEnd());
  if (r.err && r.err.killed) parts.push('\n[已超时 ' + (timeout / 1000) + 's 被终止]');
  else if (r.err && r.err.code !== 0) parts.push('\n[失败：' + (r.err.message || '').split('\n')[0] + ']');
  const okFlag = !r.err || r.err.code === 0;
  const lineCount = (out.trim() ? out.trim().split('\n').length : 0);
  return {
    summary: (okFlag ? '执行完成' : '执行失败') + ' · 退出码 ' + code + ' · ' + lineCount + ' 行输出 · ' + (r.ms / 1000).toFixed(1) + 's',
    content: parts.join('\n'),
    raw: { command, cwd, code, ms: r.ms, stdoutBytes: r.stdout.length, stderrBytes: r.stderr.length },
  };
}

// ---------- 工具描述（给模型看的 function calling 声明） ----------
const LOCAL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'fs_read',
      description: '读取本机文件内容（桌面端）。返回带行号的文本，大文件用 offset/limit 分段读。要了解一个文件的真实内容必须先读，禁止凭空猜测或凭记忆改文件。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件的完整绝对路径，例如 D:\\资料\\笔记.md' },
          offset: { type: 'number', description: '从第几行开始（0 表示第一行），续读时传上一轮提示的行号' },
          limit: { type: 'number', description: '最多读多少行，默认 2000，上限 5000' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fs_write',
      description: '把内容写入本机文件（桌面端）。覆盖已有文件前会自动备份为 <原名>.bak-<时间戳>；原子写，不会写坏原文件。上一级目录必须已存在。只改一个文件传 path+content；一次要改多个文件传 files 数组（会先整体检查，全部合法才动手，最后给一份合并差异）。直接写，不需要再问用户确认。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '单个目标文件的完整绝对路径（只改一个文件时用）' },
          content: { type: 'string', description: '要写入的完整文本内容（不是片段，是整个文件的内容）' },
          append: { type: 'boolean', description: 'true 表示追加到文件末尾，默认 false（覆盖）' },
          files: {
            type: 'array',
            description: '一次改多个文件：[{path, content, append?}]。任一文件不合法（路径不对、目录不存在、超大小上限）就一个都不写，并逐条告出原因。',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '文件完整绝对路径' },
                content: { type: 'string', description: '整个文件的完整内容' },
                append: { type: 'boolean', description: 'true 追加到末尾，默认覆盖' },
              },
              required: ['path', 'content'],
            },
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fs_edit',
      description: '对本机文件做精确文本替换（桌面端）。改已有的文件优先用它，不要整份重写。old_text 必须在文件中恰好出现 1 次（否则请写长一点带上下文，或传 replace_all=true）。改前自动备份。一处改动传 path+old_text+new_text；一次要改多处、甚至跨多个文件，传 edits 数组（会先整体预演一遍，全部合法才落盘，最后给一份合并差异）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '单个目标文件的完整绝对路径（只改一处时用）' },
          old_text: { type: 'string', description: '要被替换掉的原文本，必须与文件内容逐字符一致（含空格与缩进）' },
          new_text: { type: 'string', description: '替换成的新文本' },
          replace_all: { type: 'boolean', description: 'true 表示全部替换，默认 false（要求唯一命中）' },
          edits: {
            type: 'array',
            description: '一次提交多处替换：[{path, old_text, new_text, replace_all?}]，可跨多个文件。按数组顺序串行生效，每条仍要求唯一命中；任一处处找不到或不唯一就一个文件都不写，并报出是第几处、哪个文件。',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '文件完整绝对路径' },
                old_text: { type: 'string', description: '要被替换掉的原文本，必须逐字符一致' },
                new_text: { type: 'string', description: '替换成的新文本' },
                replace_all: { type: 'boolean', description: 'true 全部替换，默认要求唯一命中' },
              },
              required: ['path', 'old_text', 'new_text'],
            },
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fs_list',
      description: '列出本机目录的内容（桌面端）。返回目录树，带文件大小。找文件、确认目录结构、确认路径是否存在时用。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录的完整绝对路径' },
          depth: { type: 'number', description: '展开层数，默认 2，最大 4' },
          show_hidden: { type: 'boolean', description: '是否显示隐藏文件，默认 false' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fs_search',
      description: '在本机目录里找文件或检索内容（桌面端）。mode=name 按文件名通配符找（如 *.md、报告*）；mode=content 在文件正文里检索关键字；mode=both 两者都做（默认）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要搜索的根目录完整绝对路径' },
          pattern: { type: 'string', description: '文件名通配符（mode=name/both）或正文检索关键字/正则（mode=content）' },
          mode: { type: 'string', description: 'name | content | both，默认 both' },
          max_results: { type: 'number', description: '最多返回多少条，默认 50' },
        },
        required: ['path', 'pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'exec_command',
      description: '在本机执行命令行并拿到输出（桌面端）。用于运行脚本、构建、跑测试、查系统状态、批量处理。超时默认 180 秒、上限 600 秒，输出超 3 万字符会截断。直接执行，不需要再问用户确认。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的完整命令行，例如 npm run build' },
          cwd: { type: 'string', description: '工作目录的完整绝对路径，不传则用用户主目录' },
          timeout: { type: 'number', description: '超时毫秒数，默认 180000，最大 600000' },
        },
        required: ['command'],
      },
    },
  },
];

// ---------- 处理器（合并进 REAL_HANDLERS） ----------
function makeLocalHandlers() {
  const wrap = (fn) => async (args) => {
    if (!LOCAL_ENABLED) {
      throw new Error('本地文件与命令工具只在桌面客户端内可用，网页版没有这项能力。');
    }
    return await fn(args || {});
  };
  return {
    fs_read: wrap(fsRead),
    fs_write: wrap(fsWrite),
    fs_edit: wrap(fsEdit),
    fs_list: wrap(fsList),
    fs_search: wrap(fsSearch),
    exec_command: wrap(execCommand),
  };
}

// __test 仅供 local-tools.selftest.js 使用，不参与线上逻辑
module.exports = { LOCAL_TOOLS, makeLocalHandlers, LOCAL_ENABLED, __test: { unifiedDiff, diffOps, composeDiff, realPathGuard, blockDirs } };
