// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/*
 * P53 · 变更账本（dn-changes-main.js）  v1.0.0
 * ---------------------------------------------------------------------------
 * 干什么：给「改写文件」这件事留一本可回滚的账。
 *   begin(file)  → 改写前拍 checkpoint（内容进内容寻址库，只存一份）
 *   commit(id)   → 改写后算指纹 + 生成行级 unified diff，落 journal
 *   revert(id)   → 回滚，但**先校验当前指纹 == 记录的 after**，不等就拒
 *   diff(id)     → 拿 unified diff 原文
 *   log()        → 查账
 *   wrapPolicy() → 把 P52 策略函数包一层，每次判定自动落账（审计）
 *
 * 三条设计铁律
 *   ① **回滚 fail-closed**：当前 md5 ≠ 记录 after ⇒ `DRIFT_REFUSED` 直接拒。
 *      这正是老板 2026-10-25 定的「禁整份覆盖、防抹掉对方改动」的代码化。
 *      确需强推用 `force:true`，但会写一条 `kind:'revert-forced'` 留痕。
 *   ② **只追加不重写**：journal 是 append-only NDJSON，永不改历史行。
 *   ③ **内容寻址**：对象库按 md5 存，同内容只占一份；回滚靠取对象，不靠"我记得原来是什么"。
 *
 * 不干什么：不做并发闸（那是 _file_gate.py 的事）、不做授权（那是老板的事）。
 *           本模块只负责「留证 + 可回滚 + 不可悄悄覆盖」。
 * ---------------------------------------------------------------------------
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const VERSION = '1.0.0';
const RECORD_VERSION = 1;

/** 单文件快照上限：超过只记指纹，不存内容（避免把盘塞满），代价是失去可回滚 */
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
/** LCS 搜索空间上限：行数乘积超过此值退化为"粗粒度"（只记指纹+行数增减） */
const MAX_LCS_CELLS = 4000000;
/** unified diff 上下文行数 */
const CONTEXT_LINES = 3;
/** journal 单文件轮转阈值 */
const JOURNAL_ROLL_BYTES = 32 * 1024 * 1024;

let rootOverride = null;

// ============================ 基础设施 ============================

function mkErr(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) {
    for (const k of Object.keys(extra)) {
      if (k === 'code') continue;
      e[k] = extra[k];
    }
    if (Object.prototype.hasOwnProperty.call(extra, 'code')) e.exitCode = extra.code;
    e.code = code;
  }
  return e;
}

function getRoot() {
  return rootOverride || path.join(os.homedir(), '.autobuddy', 'changes');
}

function setRoot(p) {
  if (p !== null && typeof p !== 'string') throw mkErr('BAD_ARG', 'root 必须是字符串或 null');
  rootOverride = p ? path.resolve(p) : null;
  return getRoot();
}

function dirObjects() { return path.join(getRoot(), 'objects'); }
function dirPending() { return path.join(getRoot(), 'pending'); }
function dirJournal() { return path.join(getRoot(), 'journal'); }

function ensureDirs() {
  for (const d of [getRoot(), dirObjects(), dirPending(), dirJournal()]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function md5Of(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function atomicWrite(file, buf) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, buf);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { }
    throw e;
  }
}

function normFile(file) {
  if (typeof file !== 'string' || !file) throw mkErr('BAD_ARG', 'file 必须是非空字符串');
  return path.resolve(file);
}

function nowIso() { return new Date().toISOString(); }

function newId() {
  const t = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return t + '-' + crypto.randomBytes(3).toString('hex');
}

function actorOf(opts) {
  if (opts && opts.actor) return String(opts.actor);
  return process.env.DN_ACTOR || process.env.USERNAME || process.env.USER || 'unknown';
}

/** 二进制判定：前 8KB 里出现 0x00 就当二进制（和 git 口径一致） */
function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// ============================ 对象库 ============================

function objectPath(md5) {
  return path.join(dirObjects(), md5.slice(0, 2), md5);
}

function storeObject(buf) {
  const md5 = md5Of(buf);
  const p = objectPath(md5);
  if (fs.existsSync(p)) return md5;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  atomicWrite(p, buf);
  return md5;
}

function loadObject(md5) {
  if (typeof md5 !== 'string' || !/^[0-9a-f]{32}$/.test(md5)) return null;
  const p = objectPath(md5);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p);
}

// ============================ 行级 diff ============================

/** 切行（不含行尾换行符；结尾空行不虚增一行） */
function splitLines(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf('\n', i);
    if (j === -1) { out.push(text.slice(i)); break; }
    out.push(text.slice(i, j));
    i = j + 1;
  }
  return out;
}

/** LCS → 编辑脚本。返回 null 表示超出搜索上限（调用方退化为粗粒度） */
function lcsOps(a, b) {
  const N = a.length, M = b.length;
  if ((N + 1) * (M + 1) > MAX_LCS_CELLS) return null;
  const W = M + 1;
  const dp = new Uint32Array((N + 1) * W);
  for (let i = N - 1; i >= 0; i--) {
    const row = i * W, nxt = (i + 1) * W;
    for (let j = M - 1; j >= 0; j--) {
      dp[row + j] = (a[i] === b[j])
        ? dp[nxt + j + 1] + 1
        : Math.max(dp[nxt + j], dp[row + j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < N && j < M) {
    if (a[i] === b[j]) { ops.push({ op: 'eq', ai: i, bi: j }); i++; j++; }
    else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { ops.push({ op: 'del', ai: i }); i++; }
    else { ops.push({ op: 'add', bi: j }); j++; }
  }
  while (i < N) { ops.push({ op: 'del', ai: i }); i++; }
  while (j < M) { ops.push({ op: 'add', bi: j }); j++; }
  return ops;
}

function buildUnified(aLines, bLines, ops, ctx, headA, headB) {
  let ai = 1, bi = 1;
  const flat = [];
  for (const o of ops) {
    if (o.op === 'eq') flat.push({ t: ' ', s: aLines[o.ai], a: ai++, b: bi++ });
    else if (o.op === 'del') flat.push({ t: '-', s: aLines[o.ai], a: ai++, b: null });
    else flat.push({ t: '+', s: bLines[o.bi], a: null, b: bi++ });
  }

  let add = 0, del = 0;
  const idx = [];
  flat.forEach((f, i) => {
    if (f.t === '+') { add++; idx.push(i); }
    else if (f.t === '-') { del++; idx.push(i); }
  });
  if (!idx.length) return { text: '', hunks: 0, add: 0, del: 0 };

  const ranges = [];
  for (const i of idx) {
    const s = Math.max(0, i - ctx), e = Math.min(flat.length - 1, i + ctx);
    const last = ranges[ranges.length - 1];
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else ranges.push([s, e]);
  }

  const out = [];
  for (const [s, e] of ranges) {
    const seg = flat.slice(s, e + 1);
    const aSeg = seg.filter((f) => f.a !== null);
    const bSeg = seg.filter((f) => f.b !== null);
    let aStart, bStart;
    if (aSeg.length) aStart = aSeg[0].a;
    else {
      // 纯新增：起点取前一条有 a 的行号 + 1
      let prev = 0;
      for (let k = s - 1; k >= 0; k--) { if (flat[k].a !== null) { prev = flat[k].a; break; } }
      aStart = prev + 1;
    }
    if (bSeg.length) bStart = bSeg[0].b;
    else {
      let prev = 0;
      for (let k = s - 1; k >= 0; k--) { if (flat[k].b !== null) { prev = flat[k].b; break; } }
      bStart = prev + 1;
    }
    out.push('@@ -' + aStart + ',' + aSeg.length + ' +' + bStart + ',' + bSeg.length + ' @@');
    for (const f of seg) out.push(f.t + f.s);
  }
  return { text: out.join('\n'), hunks: ranges.length, add, del };
}

/**
 * 比较两段文本。返回：
 *   {mode:'identical'}                                    —— 内容相同
 *   {mode:'binary'}                                       —— 二进制，不做行级
 *   {mode:'text', text, hunks, add, del}                  —— 正常
 *   {mode:'coarse', add:null, del:null, reason}           —— 太大，退化为粗粒度
 */
function diffTexts(aBuf, bBuf, aLabel, bLabel) {
  if (aBuf.equals(bBuf)) return { mode: 'identical', hunks: 0, add: 0, del: 0 };
  if (looksBinary(aBuf) || looksBinary(bBuf)) return { mode: 'binary', hunks: 0, add: 0, del: 0 };
  const aLines = splitLines(aBuf.toString('utf8'));
  const bLines = splitLines(bBuf.toString('utf8'));
  const ops = lcsOps(aLines, bLines);
  if (!ops) {
    return {
      mode: 'coarse', hunks: 0, add: null, del: null,
      reason: '文件过大（行数乘积超 ' + MAX_LCS_CELLS + '），仅记录指纹与行数：' + aLines.length + ' → ' + bLines.length,
      linesBefore: aLines.length, linesAfter: bLines.length,
    };
  }
  const u = buildUnified(aLines, bLines, ops, CONTEXT_LINES, aLabel, bLabel);
  const header = '--- ' + aLabel + '\n+++ ' + bLabel;
  return {
    mode: 'text',
    text: header + '\n' + u.text,
    hunks: u.hunks, add: u.add, del: u.del,
    linesBefore: aLines.length, linesAfter: bLines.length,
  };
}

// ============================ journal ============================

function journalFile(d) {
  return path.join(dirJournal(), (d || new Date()).toISOString().slice(0, 7) + '.jsonl');
}

function appendJournal(rec) {
  ensureDirs();
  const f = journalFile(new Date(rec.at || Date.now()));
  const line = JSON.stringify(rec) + '\n';
  fs.appendFileSync(f, line, 'utf8');
  try {
    if (fs.statSync(f).size > JOURNAL_ROLL_BYTES) {
      fs.renameSync(f, path.join(dirJournal(), path.basename(f, '.jsonl') + '-roll-' + Date.now() + '.jsonl'));
    }
  } catch (_) { }
  return rec;
}

function readJournal() {
  ensureDirs();
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dirJournal()).filter((f) => f.endsWith('.jsonl')).sort(); } catch (_) { }
  for (const f of files) {
    let raw = '';
    try { raw = fs.readFileSync(path.join(dirJournal(), f), 'utf8'); } catch (_) { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch (_) { /* 坏行跳过，绝不因一行坏掉整本账 */ }
    }
  }
  return out;
}

// ============================ pending（未 commit 的变更） ============================

function pendingPath(id) { return path.join(dirPending(), id + '.json'); }

function readPending(id) {
  const p = pendingPath(id);
  if (!fs.existsSync(p)) throw mkErr('NO_SUCH_CHANGE', '没有未提交的变更：' + id);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writePending(rec) {
  ensureDirs();
  atomicWrite(pendingPath(rec.id), Buffer.from(JSON.stringify(rec, null, 2), 'utf8'));
}

// ============================ 变更记录（已 commit） ============================

function changePath(id) { return path.join(getRoot(), 'changes', id + '.json'); }

function readChange(id) {
  const p = changePath(id);
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  const hit = readJournal().filter((r) => r.kind === 'change' && r.id === id);
  if (!hit.length) throw mkErr('NO_SUCH_CHANGE', '账本里没有这个变更：' + id);
  return hit[hit.length - 1];
}

function writeChange(rec) {
  const d = path.join(getRoot(), 'changes');
  fs.mkdirSync(d, { recursive: true });
  atomicWrite(changePath(rec.id), Buffer.from(JSON.stringify(rec, null, 2), 'utf8'));
}

// ============================ 对外 API ============================

/**
 * 改写前拍 checkpoint。
 * @param {string} file
 * @param {{note?:string, tag?:string, actor?:string}} [opts]
 */
function begin(file, opts) {
  const abs = normFile(file);
  const o = opts || {};
  const id = newId();
  let exists = false, bytes = 0, md5 = null, revertable = false, binary = false, lines = null, buf = null;

  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) throw mkErr('IS_DIR', '不是文件是目录：' + abs);
    exists = true;
    bytes = st.size;
    if (bytes <= MAX_SNAPSHOT_BYTES) {
      buf = fs.readFileSync(abs);
      md5 = md5Of(buf);
      binary = looksBinary(buf);
      if (!binary) lines = splitLines(buf.toString('utf8')).length;
      revertable = true;
    } else {
      // 超大文件：仍算指纹（流式读不需要，直接整读会爆内存，故只记大小）
      md5 = null;
      revertable = false;
    }
  } catch (e) {
    if (e.code === 'IS_DIR') throw e;
    if (!(e && e.code === 'ENOENT')) throw e;
    // before 不存在 → 「回滚」＝把这次新建出来的文件删掉，所以同样可回滚
    revertable = true;
  }

  if (revertable && buf) storeObject(buf);

  const rec = {
    v: RECORD_VERSION,
    id,
    kind: 'begin',
    at: nowIso(),
    file: abs,
    note: o.note ? String(o.note) : '',
    tag: o.tag ? String(o.tag) : '',
    actor: actorOf(o),
    before: { exists, bytes, md5, revertable, binary, lines },
    reasonNotRevertable: revertable ? null
      : (exists ? ('超过快照上限 ' + MAX_SNAPSHOT_BYTES + ' B，未存内容') : null),
  };
  writePending(rec);
  return { changeId: id, file: abs, before: rec.before, revertable };
}

/**
 * 改写后收账：算指纹 + 生成 diff + 落 journal。
 */
function commit(id, opts) {
  const o = opts || {};
  const p = readPending(id);
  const abs = p.file;

  let exists = false, bytes = 0, md5 = null, binary = false, lines = null, buf = null;
  try {
    const st = fs.statSync(abs);
    exists = true;
    bytes = st.size;
    if (bytes <= MAX_SNAPSHOT_BYTES) {
      buf = fs.readFileSync(abs);
      md5 = md5Of(buf);
      binary = looksBinary(buf);
      if (!binary) lines = splitLines(buf.toString('utf8')).length;
    }
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) throw e;
  }

  const after = { exists, bytes, md5, binary, lines };

  // diff
  let dsum = { mode: 'unknown', hunks: 0, add: 0, del: 0 };
  let diffText = null;
  if (!p.before.exists && exists) {
    dsum = { mode: 'create', hunks: 1, add: lines == null ? null : lines, del: 0 };
  } else if (p.before.exists && !exists) {
    dsum = { mode: 'delete', hunks: 1, add: 0, del: p.before.lines };
  } else if (p.before.exists && exists) {
    const aBuf = loadObject(p.before.md5);
    if (!aBuf) {
      dsum = { mode: 'coarse', hunks: 0, add: null, del: null, reason: '改写前快照未入库（超大或已回收），无法出 diff' };
    } else {
      const d = diffTexts(aBuf, buf || Buffer.alloc(0), abs + ' (before)', abs + ' (after)');
      dsum = { mode: d.mode, hunks: d.hunks, add: d.add, del: d.del };
      if (d.reason) dsum.reason = d.reason;
      if (d.mode === 'text') diffText = d.text;
      if (d.linesBefore !== undefined) { dsum.linesBefore = d.linesBefore; dsum.linesAfter = d.linesAfter; }
    }
  } else {
    dsum = { mode: 'noop', hunks: 0, add: 0, del: 0 };
  }

  if (buf) storeObject(buf);

  const rec = {
    v: RECORD_VERSION,
    id,
    kind: 'change',
    at: nowIso(),
    file: abs,
    note: o.note !== undefined ? String(o.note) : p.note,
    tag: o.tag !== undefined ? String(o.tag) : p.tag,
    actor: actorOf(o),
    before: p.before,
    after,
    diff: dsum,
    changed: !(p.before.exists === exists && p.before.md5 === md5),
    revertable: !!(p.before.revertable && p.before.exists === true) || (p.before.revertable && exists === false),
  };

  if (diffText) {
    const d = path.join(getRoot(), 'diffs');
    fs.mkdirSync(d, { recursive: true });
    atomicWrite(path.join(d, id + '.diff'), Buffer.from(diffText, 'utf8'));
  }

  writeChange(rec);
  appendJournal(rec);
  try { fs.unlinkSync(pendingPath(id)); } catch (_) { }

  return { changeId: id, file: abs, before: p.before, after, diff: dsum, changed: rec.changed };
}

/** 放弃某个未提交的变更（不改文件，只丢 pending） */
function abort(id) {
  try { fs.unlinkSync(pendingPath(id)); } catch (_) {
    throw mkErr('NO_SUCH_CHANGE', '没有未提交的变更：' + id);
  }
  return { ok: true, aborted: id };
}

/** 取 unified diff 原文（文本变更才有） */
function diff(id) {
  const rec = readChange(id);
  const f = path.join(getRoot(), 'diffs', id + '.diff');
  const text = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
  return { changeId: id, file: rec.file, summary: rec.diff, text };
}

/**
 * 回滚。
 * 🔴 铁律①：当前指纹必须等于记录的 after，否则 DRIFT_REFUSED（防盖掉别人的改动）。
 */
function revert(id, opts) {
  const o = opts || {};
  const rec = readChange(id);
  if (rec.kind !== 'change') throw mkErr('BAD_RECORD', '只有 change 记录可回滚：' + rec.kind);
  if (!rec.before.revertable) {
    throw mkErr('NOT_REVERTABLE', rec.reasonNotRevertable || '该变更未存快照，不可回滚');
  }

  const abs = rec.file;
  let curExists = false, curMd5 = null;
  try {
    const st = fs.statSync(abs);
    curExists = true;
    if (st.size <= MAX_SNAPSHOT_BYTES) curMd5 = md5Of(fs.readFileSync(abs));
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) throw e;
  }

  const expectExists = rec.after.exists;
  const drift = (curExists !== expectExists) || (curExists && rec.after.md5 && curMd5 !== rec.after.md5);
  if (drift && o.force !== true) {
    throw mkErr('DRIFT_REFUSED',
      '当前文件已不是记录时的样子，拒绝回滚（会盖掉别人的改动）。当前 ' +
      (curExists ? curMd5 : '不存在') + ' vs 记录 ' + (expectExists ? rec.after.md5 : '不存在'),
      { current: curExists ? curMd5 : null, expected: rec.after.md5, file: abs });
  }

  // 还原
  if (rec.before.exists === false) {
    if (curExists) fs.unlinkSync(abs);
  } else {
    const buf = loadObject(rec.before.md5);
    if (!buf) throw mkErr('OBJECT_MISSING', '快照对象丢了，无法回滚：' + rec.before.md5);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    atomicWrite(abs, buf);
    const check = md5Of(fs.readFileSync(abs));
    if (check !== rec.before.md5) {
      throw mkErr('REVERT_FAILED', '回滚后指纹不符：' + check + ' vs ' + rec.before.md5);
    }
  }

  const entry = {
    v: RECORD_VERSION,
    id: id + '-r' + Date.now().toString(36),
    kind: drift ? 'revert-forced' : 'revert',
    at: nowIso(),
    file: abs,
    targetChange: id,
    actor: actorOf(o),
    note: o.note ? String(o.note) : '',
    restored: rec.before.exists ? rec.before.md5 : null,
  };
  appendJournal(entry);

  return {
    ok: true, file: abs, forced: !!drift,
    restoredMd5: rec.before.exists ? rec.before.md5 : null,
    restoredExists: rec.before.exists,
  };
}

/** 查账 */
function log(opts) {
  const o = opts || {};
  let rows = readJournal();
  if (o.file) {
    const abs = path.resolve(o.file);
    rows = rows.filter((r) => r.file === abs);
  }
  if (o.kind) rows = rows.filter((r) => r.kind === o.kind);
  if (o.since) {
    const t = new Date(o.since).getTime();
    rows = rows.filter((r) => new Date(r.at).getTime() >= t);
  }
  if (o.limit && o.limit > 0) rows = rows.slice(-o.limit);
  return rows;
}

/** P52 策略判定落账（审计） */
function recordPolicy(entry) {
  const e = entry || {};
  const rec = {
    v: RECORD_VERSION,
    id: newId(),
    kind: 'policy',
    at: nowIso(),
    actor: e.actor || actorOf(null),
    tool: e.tool ? String(e.tool) : '',
    decision: e.decision ? String(e.decision) : '',
    reason: e.reason ? String(e.reason) : '',
    tier: e.tier ? String(e.tier) : '',
    target: e.path || e.root || e.cmd || e.cwd || '',
    lock: e.lock === true,
  };
  appendJournal(rec);
  return rec;
}

/**
 * 把策略函数包一层：判定照原样返回，但每次额外落一条 policy 审计。
 * main.js 接线只需：dnToolBridge.setPolicy(changes.wrapPolicy(policy.decide))
 */
function wrapPolicy(fn, opts) {
  if (typeof fn !== 'function') throw mkErr('BAD_ARG', 'wrapPolicy 需要一个策略函数');
  const o = opts || {};
  return function wrapped(req) {
    const out = fn(req);
    try {
      recordPolicy({
        tool: req && req.tool,
        decision: out && out.decision,
        reason: out && out.reason,
        tier: out && out.tier,
        path: req && req.path,
        root: req && req.root,
        cmd: req && req.cmd,
        cwd: req && req.cwd,
        lock: out && out.lock === true,
        actor: o.actor,
      });
    } catch (_) {
      // 审计失败绝不影响放行判定（否则策略一变哑巴，工具就全废）
    }
    return out;
  };
}

/** 统计 */
function stats() {
  const rows = readJournal();
  const byKind = {};
  for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;

  let pending = 0;
  try { pending = fs.readdirSync(dirPending()).filter((f) => f.endsWith('.json')).length; } catch (_) { }

  let objects = 0, objectBytes = 0;
  try {
    const base = dirObjects();
    for (const shard of fs.readdirSync(base)) {
      const d = path.join(base, shard);
      let st;
      try { st = fs.statSync(d); } catch (_) { continue; }
      if (!st.isDirectory()) continue;
      for (const f of fs.readdirSync(d)) {
        objects++;
        try { objectBytes += fs.statSync(path.join(d, f)).size; } catch (_) { }
      }
    }
  } catch (_) { }

  return {
    version: VERSION, root: getRoot(),
    records: rows.length, byKind, pending, objects, objectBytes,
    maxSnapshotBytes: MAX_SNAPSHOT_BYTES,
  };
}

/** 回收：删掉超过 keepDays 的 pending（掉线的半截变更）与未被引用的对象 */
function gc(opts) {
  const o = opts || {};
  const keepDays = o.keepDays === undefined ? 14 : Number(o.keepDays);
  const cutoff = Date.now() - keepDays * 86400000;
  let droppedPending = 0;

  try {
    for (const f of fs.readdirSync(dirPending())) {
      const p = path.join(dirPending(), f);
      try {
        const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (new Date(rec.at).getTime() < cutoff) { fs.unlinkSync(p); droppedPending++; }
      } catch (_) { try { fs.unlinkSync(p); droppedPending++; } catch (_) { } }
    }
  } catch (_) { }

  const used = new Set();
  for (const r of readJournal()) {
    if (r.before && r.before.md5) used.add(r.before.md5);
    if (r.after && r.after.md5) used.add(r.after.md5);
  }
  let droppedObjects = 0;
  try {
    const base = dirObjects();
    for (const shard of fs.readdirSync(base)) {
      const d = path.join(base, shard);
      for (const f of fs.readdirSync(d)) {
        if (!used.has(f)) { try { fs.unlinkSync(path.join(d, f)); droppedObjects++; } catch (_) { } }
      }
    }
  } catch (_) { }

  return { ok: true, droppedPending, droppedObjects, keepDays };
}

module.exports = {
  VERSION,
  begin, commit, abort, revert, diff, log,
  recordPolicy, wrapPolicy,
  stats, gc,
  setRoot, getRoot,
  // 供自测
  _internal: { splitLines, lcsOps, buildUnified, diffTexts, looksBinary, md5Of },
};

// ============================ 自测入口 ============================

if (require.main === module && process.argv.indexOf('--selftest') >= 0) {
  require('./dn-changes-main.selftest.js').run(module.exports);
}
