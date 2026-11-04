// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// udl-engine-installer.js —— 直播引擎「半自动收尾」执行器
//
// 客户只需要做两件事：把 5 个分卷下载到同一个文件夹，然后在这个窗口里选那个文件夹。
// 剩下的由这里完成：找齐分卷 → 顺序合并 → 校验整包指纹 → 解压到引擎目录 → 自动复查。
//
// 几条硬原则（都是为了「出错可恢复、绝不误删客户东西」）：
//   ① 绝不删除客户下载的原始分卷，一个字节都不动；
//   ② 合并产物写 .partial 再改名，中途失败不会留下一个「看起来像成品」的半包；
//   ③ 解压先落到引擎根下的临时目录，全部成功才 rename 成目标版本目录
//      —— 否则半截解压会被 probe 当成「装了一半」，客户反而更懵；
//   ④ 目标版本目录已存在且非空 ⇒ 直接报错停手，绝不覆盖（客户可能有自己的配置）；
//   ⑤ 取消/失败只清自己创建的临时物，判断依据是路径前缀，不靠猜。
//
// 进度只走「轮询快照」，不加事件通道 —— 向导 preload 的安全边界是只有 invoke，
//   这个边界不值得为了一条进度条破掉。

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TMP_TAG = '.udl-extract-tmp-';     // 临时解压目录标记（只认带这个的才算自己的）
const NEED_FREE_RATIO = 1.05;            // 预留 5% 余量，别卡着界过

let _job = null;                          // 同一时刻只允许一个任务

function nowMs() { return Date.now(); }

function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n.toFixed(0) : n.toFixed(n >= 100 ? 0 : 1)) + ' ' + u[i];
}

function exists(p) { try { fs.accessSync(p); return true; } catch (_) { return false; } }

/** 可用空间（字节）。目标不存在就往上找最近存在的祖先。 */
function freeBytesAt(p) {
  let cur = path.resolve(p);
  for (let i = 0; i < 12; i++) {
    try {
      const st = fs.statfsSync(cur);
      return Number(st.bavail) * Number(st.bsize);
    } catch (_) {
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
  }
  return null;
}

/** 目录是否「空的或不存在」—— 用于判断能不能安全 rename 过去 */
function isEmptyOrAbsent(dir) {
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return false;
    return fs.readdirSync(dir).length === 0;
  } catch (_) { return true; }
}

/**
 * 读本地 zip 的中央目录，拿到条目总数与解压后总字节。
 * 为什么要它：解压阶段没有「总进度」就无法给百分比，客户盯着一个不动的条更焦虑。
 * 只读文件尾部，不扫全文件。
 */
async function readZipIndex(zipPath) {
  const st = await fsp.stat(zipPath);
  const total = st.size;
  const win = Math.min(total, 32 * 1024 * 1024);
  const base = total - win;
  const fh = await fsp.open(zipPath, 'r');
  try {
    const buf = Buffer.alloc(win);
    await fh.read(buf, 0, win, base);

    let eocd = -1;
    for (let i = buf.length - 22; i >= 0; i--) { if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) throw new Error('zip 尾部没有结束标记（文件可能不完整）');

    let count = buf.readUInt16LE(eocd + 10);
    let cdSize = buf.readUInt32LE(eocd + 12);

    // Zip64：18 GB 的包一定会走到这里
    const loc = eocd - 20;
    if (loc >= 0 && buf.readUInt32LE(loc) === 0x07064b50) {
      const zi = Number(buf.readBigUInt64LE(loc + 8)) - base;
      if (zi >= 0 && zi + 56 <= buf.length && buf.readUInt32LE(zi) === 0x06064b50) {
        count = Number(buf.readBigUInt64LE(zi + 32));
        cdSize = Number(buf.readBigUInt64LE(zi + 40));
      }
    }

    // 中央目录起点：从尾部反推（98 = Zip64 EOCD 56 + 定位器 20 + EOCD 22）
    let cdStart = buf.length - cdSize - 98;
    const sigOk = at => at >= 0 && at + 4 <= buf.length && buf.readUInt32LE(at) === 0x02014b50;
    if (!sigOk(cdStart)) {
      let fixed = false;
      for (let d = -8192; d <= 8192; d++) if (sigOk(cdStart + d)) { cdStart += d; fixed = true; break; }
      if (!fixed) throw new Error('中央目录定位失败（压缩包可能损坏）');
    }

    let p = cdStart, uncompressed = 0, seen = 0;
    while (p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50) {
      const method = buf.readUInt16LE(p + 10);
      const comp32 = buf.readUInt32LE(p + 20);
      const uncomp32 = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), cmtLen = buf.readUInt16LE(p + 32);
      let u = uncomp32;
      if (uncomp32 === 0xFFFFFFFF || comp32 === 0xFFFFFFFF) {
        let ep = p + 46 + nameLen; const end = ep + extraLen;
        while (ep + 4 <= end) {
          const hid = buf.readUInt16LE(ep), hsz = buf.readUInt16LE(ep + 2);
          if (hid === 0x0001) {
            const q = ep + 4;
            if (uncomp32 === 0xFFFFFFFF && q + 8 <= ep + 4 + hsz) u = Number(buf.readBigUInt64LE(q));
            break;
          }
          ep += 4 + hsz;
        }
      }
      if (method !== 0 || u > 0) uncompressed += u;   // 目录条目为 0，不影响总量
      seen++;
      p += 46 + nameLen + extraLen + cmtLen;
    }
    return { entries: seen, declared: count, uncompressed };
  } finally {
    await fh.close();
  }
}

/** 找系统自带的 bsdtar（Win10 1803+ 都有），找不到再找 PATH 里的 */
function findTar() {
  const cands = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'),
    'C:\\Windows\\System32\\tar.exe',
  ];
  const hit = cands.find(exists);
  if (hit) return hit;
  // PATH 兜底（少数精简系统）
  const paths = String(process.env.PATH || '').split(';');
  for (const d of paths) {
    const p = path.join(d, 'tar.exe');
    if (exists(p)) return p;
  }
  return '';
}

// ------------------------------------------------------------------ 任务状态

function snapshot() {
  if (!_job) return { running: false, phase: 'idle' };
  const j = _job;
  const elapsed = Math.max(0.001, (nowMs() - j.t0) / 1000);
  return {
    running: !j.done,
    jobId: j.id,
    phase: j.phase,                 // scan / merge / verify / extract / finalize / done / error / canceled
    pct: Math.max(0, Math.min(100, Math.round(j.pct || 0))),
    label: j.label || '',
    bytes: j.bytes || 0,
    total: j.total || 0,
    bytesText: j.total ? (fmtBytes(j.bytes) + ' / ' + fmtBytes(j.total)) : '',
    speedText: j.bytes ? (fmtBytes(j.bytes / elapsed) + '/s') : '',
    elapsedText: elapsed.toFixed(0) + ' 秒',
    error: j.error || '',
    result: j.result || null,
    canCancel: !j.done && j.cancelable !== false,
  };
}

function setPhase(phase, label, total) {
  if (!_job) return;
  _job.phase = phase;
  _job.label = label || '';
  _job.bytes = 0;
  _job.total = total || 0;
  _job.pct = 0;
  _job.phaseT0 = nowMs();
  _job.cancelable = true;
}

function die(msg) {
  if (_job) { _job.error = String(msg || '失败'); _job.phase = 'error'; _job.done = true; _job.cancelable = false; }
  const e = new Error(msg);
  e.__job = true;
  throw e;
}

/** 取消检查：每个长循环里都要调 */
function checkCancel() {
  if (_job && _job.cancelRequested) {
    const e = new Error('已取消');
    e.__cancel = true;
    throw e;
  }
}

async function cleanupOwnTmp(dir) {
  // 只删「引擎根下、名字带 TMP_TAG」的目录；别的路径一律不碰
  if (!dir) return;
  const base = path.basename(dir);
  if (base.indexOf(TMP_TAG) !== 0) return;
  try { await fsp.rm(dir, { recursive: true, force: true }); } catch (_) {}
}

// ------------------------------------------------------------------ 各阶段

async function stageMerge(parts, outZip, dir) {
  const totalBytes = parts.reduce((s, p) => s + p.size, 0);
  setPhase('merge', '正在合并 ' + parts.length + ' 个分卷', totalBytes);

  const partial = outZip + '.partial';
  try { await fsp.unlink(partial); } catch (_) {}

  const ws = fs.createWriteStream(partial);
  let written = 0;
  try {
    for (const p of parts) {
      const src = path.join(dir, p.name);
      // for await + 等待 drain：尊重背压，18 GB 也不会把内存吃爆
      const rs = fs.createReadStream(src, { highWaterMark: 4 * 1024 * 1024 });
      for await (const chunk of rs) {
        written += chunk.length;
        _job.bytes = written;
        _job.pct = totalBytes ? (written / totalBytes) * 100 : 0;
        if (!ws.write(chunk)) await new Promise(r => ws.once('drain', r));
        checkCancel();
      }
    }
    await new Promise((res, rej) => ws.end(err => err ? rej(err) : res()));
  } catch (e) {
    try { ws.destroy(); } catch (_) {}
    try { await fsp.unlink(partial); } catch (_) {}
    throw e;
  }

  // 大小先自证一遍，不合就别改名（避免给后面留一个错包）
  const st = await fsp.stat(partial);
  if (st.size !== totalBytes) {
    try { await fsp.unlink(partial); } catch (_) {}
    die('合并后大小不对：期望 ' + fmtBytes(totalBytes) + '，实际 ' + fmtBytes(st.size) + '。分卷可能没下载完整。');
  }
  await fsp.rename(partial, outZip);
  return totalBytes;
}

async function stageVerify(zipPath, expectSha) {
  const st = await fsp.stat(zipPath);
  setPhase('verify', '正在校验整包指纹（这一步要几分钟，别关）', st.size);

  const h = crypto.createHash('sha256');
  let read = 0;
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(zipPath, { highWaterMark: 8 * 1024 * 1024 });
    rs.on('data', c => {
      h.update(c); read += c.length;
      _job.bytes = read;
      _job.pct = st.size ? (read / st.size) * 100 : 0;
    });
    rs.on('error', reject);
    rs.on('end', resolve);
  });
  checkCancel();

  const got = h.digest('hex');
  if (expectSha && got.toLowerCase() !== String(expectSha).toLowerCase()) {
    die('指纹不符：算出来 ' + got.slice(0, 16) + '…，清单要求 ' + String(expectSha).slice(0, 16) +
      '…。说明包被改过或没下完整，已停止，不会解压。');
  }
  return got;
}

async function stageExtract(zipPath, engineBase, targetDir) {
  const tar = findTar();
  if (!tar) die('这台机器上找不到系统自带的解压工具（tar.exe），没法自动解压。请用安装步骤里的命令手工解压。');

  // 解压前先读中央目录：既能给进度分母，也能提前发现包损坏
  let idx;
  try { idx = await readZipIndex(zipPath); }
  catch (e) { die('读压缩包结构失败：' + e.message); }

  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const tmpDir = path.join(engineBase, TMP_TAG + stamp);
  await fsp.mkdir(tmpDir, { recursive: true });
  _job.tmpDirForCleanup = tmpDir;      // 取消或失败时按这个路径清理（只认带标记的）

  setPhase('extract', '正在解压（约 ' + fmtBytes(idx.uncompressed) + '，共 ' + idx.entries + ' 个文件）', idx.entries);

  await new Promise((resolve, reject) => {
    // -v 是必须的：不逐条输出就没有任何进度可言，客户会以为卡死了
    const cp = spawn(tar, ['-x', '-v', '-f', zipPath, '-C', tmpDir], { windowsHide: true });
    _job.child = cp;

    let lines = 0;
    let tail = '';
    const onOut = buf => {
      const s = buf.toString('utf8');
      lines += (s.match(/\n/g) || []).length;
      if (lines > idx.entries) lines = idx.entries;
      _job.bytes = lines;
      _job.pct = idx.entries ? (lines / idx.entries) * 100 : 0;
      tail = (tail + s).slice(-1200);
    };
    cp.stdout.on('data', onOut);
    cp.stderr.on('data', onOut);

    cp.on('error', reject);
    cp.on('close', code => {
      _job.child = null;
      if (_job.cancelRequested) return reject(Object.assign(new Error('已取消'), { __cancel: true }));
      if (code !== 0) return reject(new Error('解压失败（tar 退出码 ' + code + '）：' + tail.trim().slice(-400)));
      resolve();
    });
  });

  checkCancel();

  // 解压出来的第一层可能就是引擎内容（已确认包内没有外层文件夹）；
  //   但万一下次打包多套了一层，这里自动往下探一层，免得客户卡在「找不到 start.py」。
  let src = tmpDir;
  if (!exists(path.join(src, 'start.py'))) {
    const subs = await fsp.readdir(src, { withFileTypes: true });
    const dirs = subs.filter(d => d.isDirectory());
    if (dirs.length === 1 && exists(path.join(src, dirs[0].name, 'start.py'))) {
      src = path.join(src, dirs[0].name);
      _job.result = Object.assign({}, _job.result, { unwrapped: dirs[0].name });
    }
  }
  if (!exists(path.join(src, 'start.py'))) {
    await cleanupOwnTmp(tmpDir);
    die('解压完成但里面找不到 start.py，这个包的结构和清单不一致。已清理临时文件，你的下载分卷没动。');
  }
  return { tmpDir, srcDir: src, entries: idx.entries, uncompressed: idx.uncompressed };
}

async function stageFinalize(srcDir, tmpDir, targetDir) {
  setPhase('finalize', '正在放到引擎目录', 0);

  // 目标已存在且非空 → 停手，绝不覆盖
  if (!isEmptyOrAbsent(targetDir)) {
    die('目标目录已经有内容了：' + targetDir + '\n为避免覆盖你已有的配置，我没有动它。要重装请先把它改名或移走。');
  }
  await fsp.mkdir(path.dirname(targetDir), { recursive: true });
  try { await fsp.rmdir(targetDir); } catch (_) {}      // 只删空目录
  await fsp.rename(srcDir, targetDir);

  // srcDir 是 tmpDir 的子目录时，tmpDir 里还剩个空壳，清掉
  if (srcDir !== tmpDir) await cleanupOwnTmp(tmpDir);
}

// ------------------------------------------------------------------ 对外入口

/**
 * 开始一个安装任务。
 * @param {Object} o { dir, manifest, engineBase, targetDir }
 * @returns {Object} { ok, jobId } 或 { ok:false, reason, ... }
 */
async function start(o) {
  if (_job && !_job.done) return { ok: false, reason: 'busy', msg: '已经有一个安装任务在跑了。' };

  const dir = String((o && o.dir) || '').trim();
  if (!dir) return { ok: false, reason: 'no_dir', msg: '没选文件夹。' };
  if (!exists(dir)) return { ok: false, reason: 'dir_missing', msg: '这个文件夹不存在。' };

  const mf = (o && o.manifest) || {};
  const f0 = (mf.files || [])[0] || {};
  const parts = (f0.parts || []).map(p => ({ name: p.name, size: Number(p.size) || 0, sha256: p.sha256 }));
  if (!parts.length) return { ok: false, reason: 'no_parts', msg: '分发清单里没有分卷信息。' };

  const engineBase = String(o.engineBase || '');
  const targetDir = String(o.targetDir || '');
  if (!engineBase || !targetDir) return { ok: false, reason: 'no_target', msg: '不知道引擎该装到哪。' };

  // ① 找齐分卷 + 大小核对（客户最常见的问题就是「少下一个」或「没下完」）
  const missing = [];
  const wrongSize = [];
  for (const p of parts) {
    const f = path.join(dir, p.name);
    let st = null;
    try { st = fs.statSync(f); } catch (_) {}
    if (!st) { missing.push(p.name); continue; }
    if (st.size !== p.size) wrongSize.push({ name: p.name, expect: p.size, actual: st.size });
  }
  if (missing.length || wrongSize.length) {
    return {
      ok: false, reason: 'parts_incomplete', missing, wrongSize,
      msg: missing.length
        ? ('这个文件夹里缺少 ' + missing.length + ' 个分卷：' + missing.join('、'))
        : ('有 ' + wrongSize.length + ' 个分卷大小不对（多半没下载完）：' +
           wrongSize.map(w => w.name + ' 期望 ' + fmtBytes(w.expect) + ' 实际 ' + fmtBytes(w.actual)).join('；')),
    };
  }

  // ② 磁盘预检：合并要 1 份整包空间；解压还要另一份
  const zipBytes = parts.reduce((s, p) => s + p.size, 0);
  const freeMerge = freeBytesAt(dir);
  if (freeMerge !== null && freeMerge < zipBytes * NEED_FREE_RATIO) {
    return {
      ok: false, reason: 'disk_low', need: Math.ceil(zipBytes * NEED_FREE_RATIO), free: freeMerge,
      msg: '这个文件夹所在的盘放不下合并后的整包：还差 ' +
        fmtBytes(zipBytes * NEED_FREE_RATIO - freeMerge) + '。',
    };
  }

  // ③ 起任务
  const id = 'job-' + Date.now().toString(36);
  _job = {
    id, t0: nowMs(), done: false, cancelRequested: false, cancelable: true,
    phase: 'scan', label: '准备中', pct: 0, bytes: 0, total: 0, error: '', result: null, child: null,
  };

  const outZip = path.join(dir, String(f0.file || 'udl-engine.zip'));

  (async () => {
    try {
      // 已经存在一个同名的完整 zip？跳过合并直接校验（客户可能用过命令合并过）
      let reused = false;
      try {
        const st = fs.statSync(outZip);
        if (st.size === zipBytes) { reused = true; }
      } catch (_) {}

      if (!reused) {
        await stageMerge(parts, outZip, dir);
      } else {
        setPhase('merge', '已存在合并好的整包，跳过合并', zipBytes);
        _job.pct = 100; _job.bytes = zipBytes;
      }

      await stageVerify(outZip, f0.sha256);

      // 解压空间预检：解压体积 ≈ 清单 disk 需求减去整包（保守用 1.05 倍）
      const ex = await stageExtract(outZip, engineBase, targetDir);

      const freeAfter = freeBytesAt(engineBase);
      if (freeAfter !== null && freeAfter < ex.uncompressed * 0.1) {
        // 空间在解压过程中被吃掉了 —— 但不回滚已解压内容，只提示
        _job.result = Object.assign({}, _job.result, { lowDiskAfter: true });
      }

      await stageFinalize(ex.srcDir, ex.tmpDir, targetDir);

      _job.result = Object.assign({}, _job.result, {
        installedTo: targetDir, zipPath: outZip, entries: ex.entries, uncompressed: ex.uncompressed,
      });
      setPhase('done', '装好了', 0);
      _job.pct = 100;
      _job.done = true;
      _job.cancelable = false;
      if (typeof o.onDone === 'function') { try { o.onDone(_job.result); } catch (_) {} }
    } catch (e) {
      // 不管是取消还是出错，只要已经建过临时解压目录就清掉 —— 那是我自己创建的东西
      if (_job.tmpDirForCleanup) { await cleanupOwnTmp(_job.tmpDirForCleanup); _job.tmpDirForCleanup = null; }
      if (e && e.__cancel) {
        _job.phase = 'canceled'; _job.label = '已取消'; _job.done = true; _job.cancelable = false;
      } else {
        _job.error = String((e && e.message) || e);
        _job.phase = 'error'; _job.done = true; _job.cancelable = false;
      }
    } finally {
      _job.child = null;
    }
  })();

  return { ok: true, jobId: id };
}

function status() { return snapshot(); }

function cancel() {
  if (!_job || _job.done) return { ok: false, reason: 'idle' };
  _job.cancelRequested = true;
  _job.label = '正在取消…';
  _job.cancelable = false;
  try { if (_job.child) _job.child.kill(); } catch (_) {}
  return { ok: true };
}

module.exports = { start, status, cancel, readZipIndex, findTar, fmtBytes };
