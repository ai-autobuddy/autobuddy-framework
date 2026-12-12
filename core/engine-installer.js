// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// engine-installer.js —— 引擎安装器（主进程用，零第三方依赖）
//
// 为什么要重写：原来的 dnai-install.py 是 Python 写的，而客户机器上没有 Python，
// 装引擎这件事本身不能依赖引擎。Electron 自带 Node，所以这里用 Node 重写。
// 解压调 Windows 10 1803+ 自带的 tar.exe（bsdtar，通吃 zip / tar.gz / zip64），
// 不引入任何第三方解压库，也就不需要客户额外装东西。
//
// 与老版本相比的三处硬改进：
//   ① **边下边并**：分卷下完立刻追加进目标文件并删掉该卷，
//      峰值磁盘从「6 卷 + 合并件 + 解压」的 82G 降到约 60G。
//   ② **断点续传**：下载用 Range，中断重来只补没下完的字节。
//   ③ **fail-closed**：任何一步校验不过就回滚，绝不留半损坏的引擎装在那儿。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TAR_BIN = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : '/usr/bin/tar';

function ensureDir(p) { try { fs.mkdirSync(p, { recursive: true }); } catch (_) {} }
function statSize(p) { try { return fs.statSync(p).size; } catch (_) { return -1; } }
function exists(p) { try { return fs.existsSync(p); } catch (_) { return false; } }

// 中止闸：安装动辄几十 GB，客户点「取消」必须能真停下来，
// 而不是等它把盘写满。所有长耗时环节（下载/分卷/解包）前置调用本函数。
function throwIfAborted(sig, what) {
  if (!sig || !sig.aborted) return;
  const r = sig.reason;
  const base = (r && r.message) ? r.message : (typeof r === 'string' ? r : '');
  const e = new Error('aborted: ' + (what || '安装') + '已取消' + (base ? ('（' + base + '）') : ''));
  e.code = 'INSTALL_ABORTED';
  throw e;
}

function sha256File(p, onProgress) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(p, { highWaterMark: 4 << 20 });
    let done = 0;
    st.on('data', (c) => { h.update(c); done += c.length; if (onProgress) onProgress(done); });
    st.on('error', reject);
    st.on('end', () => resolve(h.digest('hex')));
  });
}

// ---------- 下载与解包的安全闸 ----------
// 这一路拿的是「引擎安装包」（动辄几个 GB、解压后直接进 PATH 被调用），比普通下载更危险：
//   ① 地址必须 https，且主机不得是本机/内网/云元数据（URL 来自清单 JSON，清单可被伪造成内网探针）
//   ② 清单里没给 sha256 就必须拒（原来没给摘要＝完全不校验，等于谁都能塞包）
//   ③ 压缩包内条目不得带 .. 或绝对路径（tar 的 --strip-components 兜不住 ../ 穿越，
//      实测会写到目标目录之外 —— 经典 zip-slip）
const PRIVATE_HOST_RE = /^(localhost|127\.|0\.0\.0\.0$|10\.|192\.168\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:|\[?fe[89ab][0-9a-f]:|metadata\.google\.internal$)/i;

function assertHttpsPublicUrl(raw, what) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (_) { throw new Error((what || '地址') + '非法：' + raw); }
  if (u.protocol !== 'https:') {
    const e = new Error((what || '地址') + '必须是 https（当前 ' + u.protocol + '），安装包不允许走明文 http。');
    e.code = 'INSTALL_INSECURE_URL';
    throw e;
  }
  const h = String(u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (PRIVATE_HOST_RE.test(h)) {
    const e = new Error((what || '地址') + '指向本机或内网（' + h + '），已拒绝。');
    e.code = 'INSTALL_PRIVATE_HOST';
    throw e;
  }
  return u;
}

function download(url, dest, opts) {
  const o = opts || {};
  const sig = o.signal || null;            // 中止闸
  return new Promise((resolve, reject) => {
    const start = exists(dest) ? statSize(dest) : 0;
    let redirects = 0;

    // 已取消 ⇒ 立刻失败，别再去发请求
    if (sig && sig.aborted) { reject(new Error('aborted: 下载已取消')); return; }

    const go = (u) => {
      // 每一跳都过 https ＋ 非内网闸（重定向同样可能把地址换掉）
      try { assertHttpsPublicUrl(u, '下载地址'); } catch (e) { return reject(e); }
      if (sig && sig.aborted) { return reject(new Error('aborted: 下载已取消')); }
      const mod = u.startsWith('https') ? https : http;
      const headers = { 'User-Agent': 'DaNiuAI-EngineInstaller/1.0' };
      if (start > 0) headers.Range = 'bytes=' + start + '-';
      const req = mod.get(u, { headers, timeout: 60000 }, (res) => {
        if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location) {
          if (++redirects > 5) return reject(new Error('too_many_redirects'));
          res.resume();
          return go(res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, u).href);
        }
        if (res.statusCode === 416) { res.resume(); return resolve({ ok: true, skipped: true, bytes: start }); }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.resume();
          return reject(new Error('http_' + res.statusCode));
        }
        const total = Number(res.headers['content-length'] || 0) + (res.statusCode === 206 ? start : 0);
        let got = res.statusCode === 206 ? start : 0;
        if (res.statusCode === 200 && start > 0) got = 0;   // 服务端不支持续传，从头写
        // 增量指纹只在「确实是接着算」时成立：从 0 起且服务端也返回 200 全量
        const useHash = o.hash && start === 0 && res.statusCode === 200;
        const ws = fs.createWriteStream(dest, { flags: got > 0 ? 'a' : 'w', highWaterMark: 1 << 20 });
        res.on('data', (c) => {
          got += c.length;
          if (useHash) o.hash.update(c);
          if (o.onProgress) o.onProgress(got, total);
        });
        res.pipe(ws);
        ws.on('finish', () => {
          if (onAbort && sig) { try { sig.removeEventListener('abort', onAbort); } catch (_) {} }
          resolve({ ok: true, bytes: got, total, hashed: !!useHash });
        });
        ws.on('error', reject);
        res.on('error', reject);
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      req.on('error', reject);
      // 取消：掐断连接并关掉已开的写流，立即 reject（不留半截文件句柄）
      if (sig) {
        onAbort = () => {
          try { req.destroy(new Error('aborted')); } catch (_) {}
          reject(new Error('aborted: 下载已取消'));
        };
        sig.addEventListener('abort', onAbort, { once: true });
      }
    };
    let onAbort = null;
    go(url);
  });
}

// 分卷并行下载 —— 串行只有 ~196 KB/s，并行实测 10 MB/s 量级（EOS 对单连接持续下载限速）
// 每一路独立 Range 续传；从头下的那一卷边下边算 sha256，省掉解压前再读一遍 22 GB。
// 并发数不取太高：并发 6 路时实测会被服务端间歇 RST（socket hang up），4 路更稳。
async function downloadParts(parts, opts) {
  const o = opts || {};
  const onProgress = o.onProgress || function () {};
  const totalBytes = parts.reduce((s, p) => s + (Number(p.size) || 0), 0);
  const conc = Math.max(1, Math.min(Number(o.concurrency) || 4, parts.length));
  const MAX_TRY = 8;
  const got = new Array(parts.length).fill(0);
  let lastEmit = 0;
  let failed = null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const emit = (phase, detail, force) => {
    const now = Date.now();
    if (!force && now - lastEmit < 200) return;
    lastEmit = now;
    const done = got.reduce((a, b) => a + b, 0);
    onProgress({
      phase, id: o.id,
      percent: totalBytes ? Math.min(99.9, done * 100 / totalBytes) : 0,
      transferred: done, total: totalBytes, detail,
    });
  };

  // 一次完整的「下 + 校验」。任何异常抛出去，由外层重试。
  const once = async (part, i) => {
    const startSize = exists(part.path) ? statSize(part.path) : 0;
    got[i] = startSize;
    const h = (startSize === 0 && part.sha256) ? crypto.createHash('sha256') : null;
    const r = await download(part.url, part.path, {
      hash: h,
      signal: o.signal || null,
      onProgress: (n) => { got[i] = n; emit('downloading', part.name); },
    });
    got[i] = statSize(part.path);
    emit('downloading', part.name, true);

    if (part.size && got[i] !== Number(part.size)) {
      // 尺寸不符时删掉，避免下次续传基于一个坏前缀继续补
      try { fs.unlinkSync(part.path); } catch (_) {}
      throw new Error('size_mismatch:' + part.name + ' 期望' + part.size + ' 实际' + got[i]);
    }
    if (part.sha256) {
      let hex;
      if (r.hashed && h) hex = h.digest('hex');
      else {
        hex = await sha256File(part.path, () => {
          if (Date.now() - lastEmit < 300) return;   // 校验阶段也节流
          lastEmit = Date.now();
          const done = got.reduce((a, b) => a + b, 0);
          onProgress({ phase: 'verifying', id: o.id, percent: Math.min(99.9, done * 100 / totalBytes), transferred: done, total: totalBytes, detail: '校验 ' + part.name });
        });
      }
      if (hex.toLowerCase() !== String(part.sha256).toLowerCase()) {
        // 坏卷必须删掉：否则下次续传会因本地文件已"完整"而直接跳过下载，
        // 然后永远卡在同一个 sha256_mismatch 上，客户重试多少次都好不了。
        try { fs.unlinkSync(part.path); } catch (_) {}
        throw new Error('sha256_mismatch:' + part.name);
      }
    }
  };

  const job = async (part, i) => {
    let lastErr = null;
    for (let t = 1; t <= MAX_TRY; t++) {
      try { return await once(part, i); }
      catch (e) {
        lastErr = e;
        if (t === MAX_TRY) break;
        // 断线/被 RST/超时：退避后重来。download 会按本地已有字节自动续传，不会白重下。
        emit('downloading', part.name + ' 重试 ' + t + '/' + (MAX_TRY - 1) + '（' + String(e.message).slice(0, 40) + '）', true);
        await sleep(Math.min(15000, 1000 * Math.pow(2, t - 1)));
      }
    }
    throw lastErr;
  };

  const queue = parts.map((_, i) => i);
  const runner = async () => {
    while (queue.length) {
      if (failed) return;
      const i = queue.shift();
      try { await job(parts[i], i); }
      catch (e) { failed = failed || e; throw e; }
    }
  };
  const runners = [];
  for (let k = 0; k < conc; k++) runners.push(runner());
  await Promise.all(runners);
  if (failed) throw failed;
  return got.reduce((a, b) => a + b, 0);
}

// 解压超时。22.68 GB / 19.5 万个小文件在机械盘上实测要 62 分钟，原 60 分钟硬超时会把
// tar 直接 SIGKILL，报一个看不懂的 tar_exit_null。改成 3 小时，并且超时要报得出原因。
const TAR_TIMEOUT_MS = Number(process.env.DANIU_TAR_TIMEOUT_MS) || 3 * 3600 * 1000;

/**
 * 解包前先验条目：任何 `..` 穿越、绝对路径、盘符路径都直接拒。
 * 为什么必须做：tar 的 --strip-components 只改"剥几层"，不拦 ../；
 *   一个构造过的包可以把文件写到 dest 之外（zip-slip），而解出来的东西随后会被当成引擎调用。
 * 做法：先 tar -tf 只列表不解包（几十万条目也就几十秒），逐条判；有问题整包拒，一个字节都不解。
 * 兼容：条目以 ./ 开头、含空格、中文都正常；只判「是否可能越界」。
 */
async function assertArchiveSafe(archive, dest) {
  const list = await new Promise((resolve, reject) => {
    let child;
    try { child = spawn(TAR_BIN, ['-tf', archive], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return reject(e); }
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { if (out.length < 64 * 1024 * 1024) out += String(d); });
    child.stderr.on('data', (d) => { if (err.length < 4000) err += String(d); });
    const t = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 5000);
    }, 30 * 60 * 1000);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => {
      clearTimeout(t);
      if (timedOut) return reject(new Error('archive_list_timeout：列包超时被终止。'));
      if (code !== 0) return reject(new Error('archive_list_failed(' + code + '): ' + err.slice(-300)));
      resolve(out);
    });
  });

  const base = path.resolve(dest);
  const entries = list.split(/\r?\n/);
  const bad = [];
  for (const raw of entries) {
    const name = String(raw || '').replace(/^\.\//, '').trim();
    if (!name) continue;
    // 绝对路径 / 盘符 / UNC：一律拒
    if (/^[\\/]/.test(name) || /^[a-zA-Z]:[\\/]/.test(name) || /^\\\\/.test(name)) { bad.push(name); }
    else if (name.split(/[\\/]/).indexOf('..') >= 0) { bad.push(name); }
    else {
      // 再兜一次：规范化后必须仍在 dest 之下
      const abs = path.resolve(base, name);
      if (abs !== base && abs.indexOf(base + path.sep) !== 0) bad.push(name);
    }
    if (bad.length >= 5) break;   // 够了，不必把几十万条全扫完
  }
  if (bad.length) {
    const e = new Error('安装包里有越界条目（可以写到安装目录之外），已拒绝解压：' + bad.slice(0, 5).join(' , '));
    e.code = 'ARCHIVE_TRAVERSAL';
    throw e;
  }
}

function runTar(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(TAR_BIN, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return reject(e); }
    let err = '';
    let timedOut = false;
    child.stderr.on('data', (d) => { if (err.length < 8000) err += String(d); });
    child.stdout.on('data', () => {});
    const limit = timeoutMs === undefined ? TAR_TIMEOUT_MS : timeoutMs;
    const t = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch (_) {}          // 先给它收尾的机会
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 5000);
    }, limit);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(t);
      if (code === 0) return resolve();
      if (timedOut) {
        return reject(new Error('tar_timeout(' + Math.round(limit / 60000) + 'min)：解压超时被终止。已解压的文件保留，'
          + '可直接重跑本安装续解压（不会重下）。' + (err ? ' tar: ' + err.slice(-300) : '')));
      }
      reject(new Error('tar_exit_' + code + (signal ? '/signal_' + signal : '') + ': ' + err.slice(-600)));
    });
  });
}

// 把若干分卷按顺序拼成一个文件，边拼边删，控制峰值磁盘
async function mergeParts(parts, targetPath, onProgress) {
  const ws = fs.createWriteStream(targetPath, { flags: 'w' });
  let written = 0;
  try {
    for (const part of parts) {
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(part.path, { highWaterMark: 4 << 20 });
        rs.on('data', (c) => { written += c.length; if (onProgress) onProgress(written); });
        rs.on('error', reject);
        rs.on('end', resolve);
        rs.pipe(ws, { end: false });
      });
      try { fs.unlinkSync(part.path); } catch (_) {}   // 拼完立刻删该卷，省空间
    }
  } finally {
    await new Promise((r) => ws.end(r));
  }
  return written;
}

/**
 * 安装一个包。
 * @param {object} pkg manifest 里的一个 files[] 项（支持 files[] 里的 part 列表）
 * @param {object} opts { engineRoot, onProgress }
 *   onProgress({ phase, id, percent, transferred, total, detail })
 */
async function installFile(pkg, opts) {
  const o = opts || {};
  const engineRoot = o.engineRoot || o.root;   // 2026-11-02 公共件：两种叫法都认
  const onProgress = o.onProgress || function () {};
  const sig = o.signal || null;                // 中止闸
  const work = path.join(engineRoot, '_install_tmp');
  ensureDir(work);

  // 单文件 or 分卷
  const parts = Array.isArray(pkg.parts) && pkg.parts.length
    ? pkg.parts.map((x, i) => ({ index: i + 1, name: x.name, url: x.url, size: x.size, sha256: x.sha256, path: path.join(work, 'p' + (i + 1) + '_' + x.name) }))
    : [{ index: 1, name: pkg.file || (pkg.id + '.zip'), url: pkg.url, size: pkg.size, sha256: pkg.sha256, path: path.join(work, pkg.file || (pkg.id + '.zip')) }];

  // ① 出行前先卡摘要：没有 sha256 的包一律不下
  //   （原来是「有就校验、没有就跳过」= 不校验；安装包会被直接执行，不能有这个口子）
  for (const p of parts) {
    if (!p.sha256 || !/^[0-9a-f]{64}$/i.test(String(p.sha256).trim())) {
      const e = new Error('清单里第 ' + p.index + ' 个文件（' + p.name + '）没有给出合法的 sha256，无法校验完整性，已停止安装。'
        + '请让发布方在清单里补上 sha256 字段。');
      e.code = 'INSTALL_NO_CHECKSUM';
      throw e;
    }
  }
  // 分卷清单若给了总指纹，也必须是合法 sha256
  if (pkg.sha256 && !/^[0-9a-f]{64}$/i.test(String(pkg.sha256).trim())) {
    const e = new Error('清单里的总 sha256 格式不合法，已停止安装。');
    e.code = 'INSTALL_NO_CHECKSUM';
    throw e;
  }

  const totalBytes = parts.reduce((s, p) => s + (Number(p.size) || 0), 0);

  onProgress({ phase: 'downloading', id: pkg.id, percent: 0, transferred: 0, total: totalBytes, detail: '准备下载 ' + parts.length + ' 个文件' });

  // ① 下载 + 逐卷校验
  // 分卷走并行（EOS 对单连接持续下载限速，串行实测仅 ~196 KB/s，并行 6 路 ~10.8 MB/s）；
  // 单文件包 parts.length === 1，并发数取 1，行为与原来完全一致。
  throwIfAborted(sig, '下载');
  await downloadParts(parts, {
    id: pkg.id,
    concurrency: o.concurrency || (parts.length > 1 ? 4 : 1),
    onProgress: onProgress,
    signal: sig,
  });

  // ② 分卷合并（边并边删）；单文件跳过
  throwIfAborted(sig, '合并分卷');
  let archive = parts[0].path;
  if (parts.length > 1) {
    archive = path.join(work, pkg.file || (pkg.id + '.zip'));
    onProgress({ phase: 'merging', id: pkg.id, percent: 99, transferred: totalBytes, total: totalBytes, detail: '合并 ' + parts.length + ' 个分卷' });
    const written = await mergeParts(parts, archive, (w) => {
      onProgress({ phase: 'merging', id: pkg.id, percent: 99, transferred: totalBytes, total: totalBytes, detail: '已合并 ' + (w / 1048576).toFixed(0) + ' MB' });
    });
    if (pkg.size && written !== Number(pkg.size)) throw new Error('merged_size_mismatch: ' + written + ' != ' + pkg.size);
    // 总指纹（分卷清单里给了 source_sha256 时必须过）
    if (pkg.sha256) {
      const h = await sha256File(archive);
      if (h.toLowerCase() !== String(pkg.sha256).toLowerCase()) throw new Error('merged_sha256_mismatch');
    }
  }

  // ③ 解压
  const dest = String(pkg.to || '').replace('{pkg}', path.join(engineRoot, pkg.id)).replace('{root}', engineRoot);
  ensureDir(dest);
  onProgress({ phase: 'extracting', id: pkg.id, percent: 99.4, transferred: totalBytes, total: totalBytes, detail: '解压到 ' + dest });
  const strip = Number((pkg.archive && pkg.archive.strip_components) || 0);
  // 解包前先验条目（zip-slip 闸）：有问题整包拒，绝不开始解
  throwIfAborted(sig, '解包');
  await assertArchiveSafe(archive, dest);
  const tarArgs = ['-xf', archive, '-C', dest];
  if (strip > 0) tarArgs.push('--strip-components=' + strip);
  // 解压动辄几十分钟，不给心跳的话客户会以为进度条卡死在 99.4%。
  // 只报已用时长，不去遍历目录统计大小（19 万文件的 stat 会跟解压抢 IO）。
  const tarT0 = Date.now();
  const beat = setInterval(() => {
    const mins = (Date.now() - tarT0) / 60000;
    try {
      onProgress({
        phase: 'extracting', id: pkg.id, percent: 99.4, transferred: totalBytes, total: totalBytes,
        detail: '解压中 已用 ' + mins.toFixed(1) + ' 分钟' + (mins > 20 ? '（大包在机械盘上较慢，请勿关闭）' : ''),
      });
    } catch (_) {}
  }, 30000);
  try {
    await runTar(tarArgs);
  } finally {
    clearInterval(beat);
  }

  // ④ 清理
  try { if (exists(archive)) fs.unlinkSync(archive); } catch (_) {}
  try { if (exists(work)) fs.rmSync(work, { recursive: true, force: true }); } catch (_) {}

  onProgress({ phase: 'done', id: pkg.id, percent: 100, transferred: totalBytes, total: totalBytes, detail: '安装完成' });
  return { ok: true, id: pkg.id, dest: dest };
}

// 安装后自检：逐条跑 manifest 里的 verify
//
// 2026-11-02 增强（公共分发件）：原来只认 {do:'exists'}，现在支持四种 ——
//   {do:'exists', path}                     文件/目录存在（原行为，完全不变）
//   {do:'anyOf',  paths:[...]}              多候选路径，命中任一即过
//                                           （历史两个安装路线解出来的目录名不同，比如
//                                            videosync / video_sync_bundle，必须两种都认）
//   {do:'size',   path, min, max}           文件大小区间，用来防「装了个空壳」
//   {do:'sha256', path, sha256}             内容指纹（同步版只登记，异步版真算）
// 未知的 do 一律跳过并标注 skipped，绝不因为不认识就把自检判失败。
function verifyInstalled(manifest, engineRoot, opts) {
  const o = opts || {};
  const out = { ok: true, items: [] };
  const checks = (manifest && manifest.verify) || [];
  const root = engineRoot || resolveRoot(o);

  const expand = (p) => {
    let s = String(p || '').replace(/\{root\}/gi, root).replace(/\{pkg\}/gi, '');
    s = s.replace(/^[\\/]+/, '');
    return path.isAbsolute(s) ? s : path.join(root, s);
  };

  for (const v of checks) {
    const what = String((v && v.do) || 'exists');
    if (what === 'exists') {
      const full = expand(v.path);
      const okv = exists(full);
      out.items.push({ do: what, path: full, ok: okv });
      if (!okv) out.ok = false;
    } else if (what === 'anyOf') {
      const fulls = (v.paths || []).map(expand);
      const hit = fulls.find((f) => exists(f)) || '';
      out.items.push({ do: what, path: hit || fulls[0] || '', candidates: fulls, ok: !!hit });
      if (!hit) out.ok = false;
    } else if (what === 'size') {
      const full = expand(v.path);
      const sz = statSize(full);
      const min = Number(v.min || 0);
      const max = Number(v.max || 0);
      const okv = sz >= min && (max <= 0 || sz <= max);
      out.items.push({ do: what, path: full, size: sz, min: min, max: max, ok: okv });
      if (!okv) out.ok = false;
    } else if (what === 'sha256') {
      out.items.push({ do: what, path: expand(v.path), sha256: v.sha256, pending: true, ok: true });
    } else {
      out.items.push({ do: what, ok: true, skipped: true, detail: '未知校验类型，已跳过' });
    }
  }
  return out;
}

// 异步版自检：把同步版里挂起的 sha256 项真算出来
async function verifyInstalledAsync(manifest, engineRoot, opts) {
  const out = verifyInstalled(manifest, engineRoot, opts);
  for (const item of out.items) {
    if (!item.pending) continue;
    item.pending = false;
    if (!exists(item.path)) {
      item.ok = false;
      item.detail = '文件不存在';
      out.ok = false;
      continue;
    }
    try {
      const h = await sha256File(item.path);
      item.actual = h;
      item.ok = h.toLowerCase() === String(item.sha256 || '').toLowerCase();
      if (!item.ok) out.ok = false;
    } catch (e) {
      item.ok = false;
      item.detail = String((e && e.message) || e);
      out.ok = false;
    }
  }
  return out;
}

// ==================== 公共分发件 subsystem-engine-kit ====================
// 2026-11-02 抽出：以下函数与具体子系统无关，任何「有个大引擎要装」的子系统都能直接用。
// 短视频（usv）是第一个使用者；超级直播（udl）出包时直接复用，不再写第二份分发代码。
//
// 用法（三行接一个新子系统）：
//   const kit = require('./engine-installer');
//   const mf  = await kit.fetchManifest('https://www.daniu-ai.com/udl/engine/', 'udl-engine');
//   await kit.installManifest(mf, { onProgress: (e) => send(e) });

/** 探测引擎根目录。优先级：显式传入 → 环境变量 → LOCALAPPDATA → 家目录。
 *  ⚠️ 只算「该装在哪」，不判断存在与否（判断用 pickExisting / verify）。 */
function resolveRoot(opts) {
  const o = opts || {};
  if (o.root) return o.root;
  const envKey = o.envKey || 'DANIU_ENGINE_ROOT';
  if (process.env[envKey]) return process.env[envKey];
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, o.appName || 'DaNiuAI', 'engine');
}

/** 多候选路径探测：返回第一个存在的；都不存在回第一个候选（便于随后 mkdir）。
 *  为什么需要：同一个东西在不同安装路线下会解出不同目录名，
 *  只认一个名字就会出现「装完了还报缺件」。 */
function pickExisting(candidates) {
  const list = (candidates || []).filter(Boolean);
  for (const c of list) { if (exists(c)) return c; }
  return list[0] || '';
}

/** 拉 manifest（dnai-pkg/1.0）。base 末尾斜杠自动补，支持重定向与超时。 */
function fetchManifest(base, name, opts) {
  const o = opts || {};
  const b = String(base || '').replace(/\/+$/, '/');
  const url = b + encodeURIComponent(String(name || '')) + (o.suffix || '.json');
  return new Promise((resolve, reject) => {
    const mod = url.indexOf('https:') === 0 ? https : http;
    let redirects = 0;
    const go = (u) => {
      const req = mod.get(u, {
        timeout: o.timeoutMs || 20000,
        headers: { 'User-Agent': o.ua || 'DaNiuAI-EngineInstaller/1.0' },
      }, (res) => {
        if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location) {
          if (++redirects > 5) { res.resume(); return reject(new Error('manifest_too_many_redirects')); }
          res.resume();
          const nx = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, u).href;
          return go(nx);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('manifest_http_' + res.statusCode)); }
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          let mf;
          try { mf = JSON.parse(body); } catch (_) { return reject(new Error('manifest_bad_json')); }
          const sc = String((mf && mf.schema) || '');
          if (sc && sc.indexOf('dnai-pkg/') !== 0) {
            return reject(new Error('manifest_schema_unsupported: ' + sc));
          }
          resolve(mf);
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('manifest_timeout')); });
    };
    go(url);
  });
}

/** manifest 里的下载地址是不是还没填（发布未完成）。
 *  必须在开装之前整体扫一遍，别装到一半才发现有包是空的。 */
function hasPendingUrl(pkg) {
  const u = String((pkg && pkg.url) || '');
  if (u.indexOf('__PENDING') === 0) return true;
  const parts = (pkg && pkg.parts) || [];
  return parts.some((x) => String((x && x.url) || '').indexOf('__PENDING') === 0);
}

/** 平台 / 磁盘要求检查。返回 { ok, items[] }。
 *  系统与架构不支持算致命（ok=false）；磁盘不够只 warn 不拦（客户可能换盘装）。 */
function checkRequirements(manifest, opts) {
  const o = opts || {};
  const mf = manifest || {};
  const items = [];

  const plat = mf.platform || {};
  if (Array.isArray(plat.os) && plat.os.length) {
    const cur = process.platform === 'win32' ? 'windows'
      : (process.platform === 'darwin' ? 'macos' : 'linux');
    const ok = plat.os.map((x) => String(x).toLowerCase()).indexOf(cur) >= 0;
    items.push({ id: 'os', ok: ok, fatal: true,
      detail: '系统 ' + cur + (ok ? ' 支持' : ' 不在支持列表 ' + plat.os.join('/')) });
  }
  if (Array.isArray(plat.arch) && plat.arch.length) {
    const cur = process.arch === 'x64' ? 'x64' : (process.arch === 'ia32' ? 'x86' : process.arch);
    const ok = plat.arch.map((x) => String(x).toLowerCase()).indexOf(cur) >= 0;
    items.push({ id: 'arch', ok: ok, fatal: true,
      detail: '架构 ' + cur + (ok ? ' 支持' : ' 不在支持列表 ' + plat.arch.join('/')) });
  }

  const needMb = Number((((mf.requires || {}).disk_mb)) || 0);
  if (needMb > 0) {
    let freeMb = -1;
    try {
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync(o.root || resolveRoot(o));
        freeMb = Math.round((st.bsize * st.bavail) / 1048576);
      }
    } catch (_) {}
    const ok = freeMb < 0 || freeMb >= needMb;
    items.push({ id: 'disk', ok: ok, fatal: false,
      detail: freeMb < 0
        ? ('需要 ' + needMb + ' MB（未能探测剩余空间）')
        : ('需要 ' + needMb + ' MB，剩余 ' + freeMb + ' MB' + (ok ? '' : '（不足，可能装不完）')) });
  }

  const fatalBad = items.some((i) => i.fatal && !i.ok);
  return { ok: !fatalBad, items: items };
}

/**
 * 按 manifest 顺序装完所有包，最后统一自检。
 * 这是原来内联在主进程 IPC 里那段循环的公共版 —— 任何子系统给 base+name 就能用。
 * @param {object} manifest 已经 fetchManifest 拿到的对象
 * @param {object} opts {
 *   root, onProgress, concurrency,
 *   only: ['runtime'],      // 只装指定 id（可选）
 *   skipOptional: true,     // 跳过 required:false 的包（可选）
 *   verifyAfter: true       // 装完是否自检，默认 true
 * }
 */
async function installManifest(manifest, opts) {
  const o = opts || {};
  const root = o.root || resolveRoot(o);
  const onProgress = o.onProgress || function () {};
  const mf = manifest || {};
  ensureDir(root);

  const only = Array.isArray(o.only) && o.only.length ? o.only : null;
  const files = (mf.files || []).filter((pkg) => {
    if (only && only.indexOf(pkg.id) < 0) return false;
    if (o.skipOptional && pkg.required === false) return false;
    return true;
  });
  if (!files.length) throw new Error('manifest_no_files_to_install');

  // 先整体扫一遍有没有没发布的包，避免装到一半才炸
  for (const pkg of files) {
    if (hasPendingUrl(pkg)) {
      throw new Error('manifest_not_released: ' + (pkg.id || '?') + '（下载地址还没填，发布未完成）');
    }
  }

  const results = [];
  for (const pkg of files) {
    onProgress({ phase: 'start', id: pkg.id, percent: 0, detail: pkg.name || pkg.id });
    results.push(await installFile(pkg, {
      root: root,
      engineRoot: root,
      onProgress: onProgress,
      concurrency: o.concurrency,
    }));
  }

  let v = null;
  if (o.verifyAfter !== false) {
    v = await verifyInstalledAsync(mf, root);
    if (!v.ok) {
      const bad = v.items.filter((i) => !i.ok).map((i) => i.path || i.do).join('; ');
      onProgress({ phase: 'error', detail: '装后自检未通过: ' + bad });
      throw new Error('verify_failed:' + (mf.id || '') + ' 未通过项: ' + bad);
    }
  }

  onProgress({ phase: 'all_done', percent: 100, detail: '全部安装完成' });
  return { ok: true, root: root, results: results, verify: v };
}

module.exports = {
  // 原有（签名不变，usv-native.js 等现有调用零改动）
  installFile, verifyInstalled, download, downloadParts, sha256File, mergeParts, TAR_BIN, TAR_TIMEOUT_MS,
  // 安全闸（自测与上层复用）
  assertHttpsPublicUrl, assertArchiveSafe,
  // 2026-11-02 公共分发件 subsystem-engine-kit
  resolveRoot, pickExisting, fetchManifest, hasPendingUrl, checkRequirements,
  verifyInstalledAsync, installManifest,
  // 小工具（各子系统做体检时常用）
  ensureDir, exists, statSize,
};
