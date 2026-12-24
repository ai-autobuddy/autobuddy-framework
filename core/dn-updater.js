// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// ============================================================================
// dn-updater.js —— 客户端一键更新（自研，零外部依赖）
// 2026-10-17 · 安装版改造 P3
// ----------------------------------------------------------------------------
// 设计取舍：
//   ▪ 不用 electron-updater：它强绑 electron-builder 的产物结构与 latest.yml，
//     而我们的构建链仍是 electron-packager + build.bat 流水线，换链风险大。
//   ▪ 清单驱动：服务端一个 JSON（版本/直链/体积/md5/说明），客户端自己比对、下载、校验、安装。
//     与 U 系列（u-claw / u-hermes）已在跑的「版本清单 JSON + 直链」模板同源，运维口径统一。
//   ▪ 只认 md5 硬校验：下载完必须 md5 对得上才允许执行，防半包 / 被替换。
//   ▪ 安装交给安装器（/SILENT），本进程退出：安装器负责覆盖文件、保留用户数据、重启客户端。
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');

// 升级清单地址。框架不绑定任何具体发布源：接入方在 createUpdater({ manifestUrl }) 里传入，
//   或用环境变量 AB_MANIFEST_URL 指定。下列仅为格式示例（注释掉，不参与运行）。
//   const mf = 'https://your-domain.example.com/downloads/client-version.json';
const DEFAULT_MANIFEST_URL = process.env.AB_MANIFEST_URL || '';

// ---------- 升级链出行闸 ----------
// 升级包是要被**双击执行**的东西，这条链的地址与摘要必须比普通网络请求更严：
//   ① 只认 https（http 能被中间人替换成任意 exe，摘要也在同一份清单里，一起改就全绕过）
//   ② 清单必须给出 sha256 或 md5，**缺摘要一律拒绝**（原来缺摘要 = 直接放行）
//   ③ 优先 sha256；只有 md5 时按「旧清单」放行但记警告，给服务端留升级窗口
//   ④ 主机不得是本机/内网/云元数据（清单地址可被改配置，别让它变成内网探针）
const PRIVATE_HOST_RE = /^(localhost|127\.|0\.0\.0\.0$|10\.|192\.168\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:|\[?fe[89ab][0-9a-f]:|metadata\.google\.internal$)/i;

function assertUpdatableUrl(raw, what) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (_) { throw new Error((what || '地址') + '非法：' + raw); }
  if (u.protocol !== 'https:') {
    const e = new Error((what || '地址') + '必须是 https（当前 ' + u.protocol + '）。升级包要被直接执行，不允许走明文 http。');
    e.code = 'UPDATE_INSECURE_URL';
    throw e;
  }
  const h = String(u.hostname || '').toLowerCase();
  if (PRIVATE_HOST_RE.test(h) || PRIVATE_HOST_RE.test(h.replace(/^\[|\]$/g, ''))) {
    const e = new Error((what || '地址') + '指向本机或内网（' + h + '），已拒绝。');
    e.code = 'UPDATE_PRIVATE_HOST';
    throw e;
  }
  return u;
}

// 语义化版本比较：a > b 返回 1，相等 0，小于 -1。只比较数字段，忽略预发布标记。
function cmpVersion(a, b) {
  const pa = String(a || '0').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

const UPDATE_MANIFEST_MAX_BYTES = 512 * 1024;
const UPDATE_PACKAGE_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 覆盖常规安装器，同时阻断无界磁盘写入

function createUpdater(ctx) {
  const {
    app, log, ipcMain, BrowserWindow, dialog, shell,
    dataDir, manifestUrl, currentVersion,
  } = ctx;

  const manifest = manifestUrl || DEFAULT_MANIFEST_URL;
  // 没有配置发布源就不检查更新（fail-closed）：宁可不动，也不要拿空地址去发请求。
  //   接入方必须显式传入 manifestUrl 或设置 AB_MANIFEST_URL。
  if (!manifest) {
    if (typeof log === 'function') log('WARN', '[UPD] 未配置升级清单地址（manifestUrl / AB_MANIFEST_URL），更新检查已停用');
  }
  const updateDir = path.join(dataDir, 'updates');
  const skipFile = path.join(dataDir, 'update-skip.json');

  const st = {
    checking: false,
    downloading: false,
    lastCheckAt: 0,
    latest: null,      // 最近一次清单
    hasUpdate: false,
    downloadedFile: '',
    downloadedVersion: '',
    error: '',
  };

  function notify(payload) {
    try {
      BrowserWindow.getAllWindows().forEach((w) => {
        if (!w.isDestroyed()) w.webContents.send('ab:update-event', payload);
      });
    } catch (_) {}
  }

  function readSkip() {
    try { return JSON.parse(fs.readFileSync(skipFile, 'utf8')) || {}; } catch (_) { return {}; }
  }
  function writeSkip(v) {
    try { fs.writeFileSync(skipFile, JSON.stringify({ skippedVersion: String(v || '') }, null, 2)); } catch (_) {}
  }

  // ---- HTTP(S) GET，跟随重定向（直链云盘常 302 到 CDN） ----
  function getJson(url, redirectLeft, cb) {
    const left = redirectLeft === undefined ? 5 : redirectLeft;
    let done = false;
    const finish = (err, data) => { if (done) return; done = true; cb(err, data); };
    let u;
    try { u = assertUpdatableUrl(url, '清单地址'); } catch (e) { return finish(e); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + (u.search || ''),
      // 有些 CDN 会挡默认 UA，这里给一个正常 UA
      headers: { 'User-Agent': 'DaNiuAI-Client-Updater', 'Cache-Control': 'no-cache' },
      timeout: 15000,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && left > 0) {
        res.resume();
        let next;
        // 重定向也必须是 https：常见手法是「https 首跳 → 302 到 http → 明文下发"
        try { next = assertUpdatableUrl(new URL(res.headers.location, url).toString(), '清单重定向地址').toString(); }
        catch (e) { return finish(e); }
        return getJson(next, left - 1, cb);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error('清单请求失败 HTTP ' + res.statusCode));
      }
      const chunks = [];
      let bytes = 0;
      const declared = Number(res.headers['content-length'] || 0);
      if (declared > UPDATE_MANIFEST_MAX_BYTES) {
        res.destroy();
        return finish(new Error('清单声明体积超过 ' + UPDATE_MANIFEST_MAX_BYTES + ' 字节上限'));
      }
      res.on('data', (c) => {
        if (done) return;
        bytes += c.length;
        if (bytes > UPDATE_MANIFEST_MAX_BYTES) { res.destroy(); req.destroy(); finish(new Error('清单实际体积超过上限')); return; }
        chunks.push(c);
      });
      res.on('error', (e) => finish(e));
      res.on('end', () => {
        if (done) return;
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { finish(new Error('清单不是合法 JSON')); }
      });
    });
    req.on('timeout', () => { req.destroy(); finish(new Error('清单请求超时')); });
    req.on('error', (e) => finish(e));
  }

  // ---- 检查更新 ----
  function check(opts) {
    const o = opts || {};
    return new Promise((resolve) => {
      if (!manifest) return resolve({ ok: false, error: 'manifest-not-configured' });
      if (st.checking) return resolve({ ok: false, error: 'busy' });
      st.checking = true;
      st.error = '';
      getJson(manifest, undefined, (err, j) => {
        st.checking = false;
        st.lastCheckAt = Date.now();
        if (err) {
          st.error = err.message;
          log('WARN', '[UPDATE] 检查失败: ' + err.message);
          return resolve({ ok: false, error: err.message });
        }
        const latest = String(j.version || '').trim();
        if (!latest) return resolve({ ok: false, error: '清单缺 version 字段' });
        st.latest = j;
        st.hasUpdate = cmpVersion(latest, currentVersion) > 0;
        const payload = {
          ok: true,
          current: currentVersion,
          latest,
          hasUpdate: st.hasUpdate,
          releaseDate: j.releaseDate || '',
          size: Number(j.size) || 0,
          notes: Array.isArray(j.notes) ? j.notes : [],
          force: !!j.force,
          minVersion: String(j.minVersion || ''),
        };
        log('INFO', '[UPDATE] 检查完成：当前 ' + currentVersion + ' / 最新 ' + latest + ' / ' + (st.hasUpdate ? '有更新' : '已最新'));
        notify(Object.assign({ type: 'checked' }, payload));
        resolve(payload);
      });
    });
  }

  // ---- 下载 ----
  function download() {
    return new Promise((resolve) => {
      if (st.downloading) return resolve({ ok: false, error: 'busy' });
      const j = st.latest;
      if (!j || !j.downloadUrl) return resolve({ ok: false, error: '还没有可用清单，请先检查更新' });
      const url = String(j.downloadUrl);
      const version = String(j.version || '');
      const expectMd5 = String(j.md5 || '').toLowerCase();
      const expectSha256 = String(j.sha256 || '').toLowerCase();
      const expectSize = Number(j.size) || 0;
      if (expectSize < 0 || !Number.isSafeInteger(expectSize) || expectSize > UPDATE_PACKAGE_MAX_BYTES) {
        return resolve({ ok: false, error: '清单安装包大小不合法或超过 ' + UPDATE_PACKAGE_MAX_BYTES + ' 字节硬上限' });
      }

      // 出行前先把地址卡死：https + 非内网
      try { assertUpdatableUrl(url, '安装包地址'); } catch (e) { return resolve({ ok: false, error: e.message }); }
      // 没有摘要就不下载 —— 长度与内容都无法验证的包，双击就是赌博
      if (!expectSha256 && !expectMd5) {
        return resolve({ ok: false, error: '清单里既没有 sha256 也没有 md5，无法校验安装包完整性，已停止下载（请让发布方补上摘要字段）。' });
      }
      if (!expectSha256) {
        log('WARN', '[UPDATE] 清单只有 md5，没有 sha256；本次按兼容口径放行，请尽快在清单里补 sha256');
      }

      try { fs.mkdirSync(updateDir, { recursive: true }); } catch (_) {}
      const fileName = path.basename(new URL(url).pathname) || ('DaNiuAI-Setup-' + version + '.exe');
      const target = path.join(updateDir, fileName);
      const part = target + '.part';

      st.downloading = true;
      st.downloadedFile = '';
      let received = 0;
      let lastEmit = 0;
      let done = false;
      let activeWs = null;
      let finishPending = false;

      const finish = (err) => {
        if (done) return;
        // Windows 不能在文件句柄仍打开时可靠删除 .part；先关流再统一清理。
        if (err && activeWs && !activeWs.closed) {
          if (!finishPending) {
            finishPending = true;
            activeWs.once('close', () => { activeWs = null; finishPending = false; finish(err); });
            try { activeWs.destroy(); } catch (_) {}
          }
          return;
        }
        done = true;
        st.downloading = false;
        if (err) {
          st.error = err.message;
          try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch (_) {}
          log('ERROR', '[UPDATE] 下载失败: ' + err.message);
          notify({ type: 'error', error: err.message });
          return resolve({ ok: false, error: err.message });
        }
        resolve({ ok: true, file: target, version });
      };

      const start = (u, left) => {
        let parsed;
        try { parsed = assertUpdatableUrl(u, '下载地址'); } catch (e) { return finish(e); }
        const mod = parsed.protocol === 'http:' ? http : https;
        const req = mod.get({
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
          path: parsed.pathname + (parsed.search || ''),
          headers: { 'User-Agent': 'DaNiuAI-Client-Updater' },
          timeout: 30000,
        }, (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && left > 0) {
            res.resume();
            let nx;
            try { nx = assertUpdatableUrl(new URL(res.headers.location, u).toString(), '下载重定向地址').toString(); }
            catch (e) { return finish(e); }
            return start(nx, left - 1);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return finish(new Error('下载失败 HTTP ' + res.statusCode));
          }
          const declared = Number(res.headers['content-length'] || 0);
          const total = declared || expectSize || 0;
          const limit = expectSize || UPDATE_PACKAGE_MAX_BYTES;
          if ((declared && declared > limit) || total > UPDATE_PACKAGE_MAX_BYTES) {
            res.destroy();
            return finish(new Error('安装包声明大小超过下载额度 ' + limit + ' 字节，已中止'));
          }
          // 边下边算摘要，禁止为校验把数 GB 安装包一次性读进内存。
          const md5Hash = crypto.createHash('md5');
          const sha256Hash = crypto.createHash('sha256');
          const ws = fs.createWriteStream(part, { flags: 'w' });
          activeWs = ws;
          let writing = true;
          const abortWrite = (err) => {
            if (done) return;
            writing = false;
            try { res.destroy(); } catch (_) {}
            finish(err);
          };
          res.on('data', (chunk) => {
            if (done || !writing) return;
            received += chunk.length;
            if (received > limit) return abortWrite(new Error('安装包实际大小超过下载额度 ' + limit + ' 字节，已中止'));
            md5Hash.update(chunk);
            sha256Hash.update(chunk);
            const now = Date.now();
            if (now - lastEmit > 300) {
              lastEmit = now;
              const pct = total ? Math.min(99, Math.round((received / total) * 100)) : 0;
              try { if (ctx.setProgress) ctx.setProgress(total ? received / total : -1); } catch (_) {}
              notify({ type: 'progress', received, total, percent: pct, version });
            }
          });
          ws.on('error', (e) => abortWrite(new Error('写盘失败: ' + e.message)));
          res.pipe(ws);
          ws.on('finish', () => {
            if (done || !writing) return;
            writing = false;
              activeWs = null;
              const md5 = md5Hash.digest('hex');
              const sha256 = sha256Hash.digest('hex');
              if (expectSha256 && sha256 !== expectSha256) {
                return finish(new Error('安装包校验不通过（sha256 ' + sha256.slice(0, 16) + '… ≠ 清单 ' + expectSha256.slice(0, 16) + '…），已丢弃'));
              }
              if (!expectSha256 && expectMd5 && md5 !== expectMd5) {
                return finish(new Error('安装包校验不通过（md5 ' + md5 + ' ≠ 清单 ' + expectMd5 + '），已丢弃'));
              }
              if (expectSize && received !== expectSize) {
                return finish(new Error('安装包大小不符（收到 ' + received + ' B，清单 ' + expectSize + ' B），已丢弃'));
              }
              try {
                if (fs.existsSync(target)) fs.unlinkSync(target);
                fs.renameSync(part, target);
              } catch (e) { return finish(new Error('落盘失败: ' + e.message)); }
              st.downloadedFile = target;
              st.downloadedVersion = version;
              try { if (ctx.setProgress) ctx.setProgress(-1); } catch (_) {}
              log('INFO', '[UPDATE] 下载完成并通过校验: ' + target + ' (' + received + ' B, ' + (expectSha256 ? 'sha256 ' + sha256.slice(0, 16) + '…' : 'md5 ' + md5) + ')');
              notify({ type: 'downloaded', file: target, version, size: received, md5, sha256 });
              finish(null);
          });
          res.on('error', (e) => abortWrite(e));
          res.on('aborted', () => abortWrite(new Error('下载连接中断')));
        });
        req.on('timeout', () => { req.destroy(); finish(new Error('下载超时')); });
        req.on('error', (e) => finish(e));
      };

      log('INFO', '[UPDATE] 开始下载 v' + version + ' ← ' + url);
      notify({ type: 'start', version, url });
      start(url, 5);
    });
  }

  // ---- 安装：把控制权交给安装器，本进程退出 ----
  function install() {
    return new Promise((resolve) => {
      const f = st.downloadedFile;
      if (!f || !fs.existsSync(f)) return resolve({ ok: false, error: '没有已下载的安装包' });
      // 🔴 执行前最后一道闸：只执行「本次下载目录里的文件」。
      //   这条链一路把外部清单里的字符串变成要 double 执行的路径，必须在执行点再确认一次
      //   —— 万一 st.downloadedFile 被别的路径写脏（或清单里的 fileName 带 ..），
      //   也不能变成「任意路径执行」。规范化后必须仍在 updateDir 之下。
      try {
        const realFile = path.resolve(f);
        const realDir = path.resolve(updateDir);
        if (realFile !== realDir && realFile.indexOf(realDir + path.sep) !== 0) {
          return resolve({ ok: false, error: '安装包路径越界（不在更新目录内），已拒绝执行：' + realFile });
        }
        if (!/\.(exe|msi)$/i.test(realFile)) {
          return resolve({ ok: false, error: '安装包不是 .exe/.msi，已拒绝执行：' + path.basename(realFile) });
        }
      } catch (e) {
        return resolve({ ok: false, error: '安装包路径校验失败：' + e.message });
      }
      try {
        log('INFO', '[UPDATE] 启动安装器（静默）: ' + f);
        notify({ type: 'installing', file: f });
        // 🔴 静默意图用环境变量传，不能用命令行参数：7z SFX 会把参数当成自己的 7z 命令解析
        //    （实测 "ERROR: Unknown command: /SILENT" 并弹错）。环境变量能被 SFX → cmd → PS 一路继承。
        const env = Object.assign({}, process.env, {
          DN_SETUP_MODE: 'silent',
          DN_SETUP_NOLAUNCH: '1',
        });
        const child = spawn(f, [], { detached: true, stdio: 'ignore', windowsHide: false, env });
        child.unref();
        // 给安装器 1.2 秒接管（它需要先结束本进程才能覆盖文件）
        setTimeout(() => { try { app.quit(); } catch (_) {} }, 1200);
        resolve({ ok: true, file: f });
      } catch (e) {
        log('ERROR', '[UPDATE] 启动安装器失败: ' + e.message);
        resolve({ ok: false, error: e.message });
      }
    });
  }

  function status() {
    return {
      current: currentVersion,
      latest: st.latest ? String(st.latest.version || '') : '',
      hasUpdate: st.hasUpdate,
      checking: st.checking,
      downloading: st.downloading,
      downloadedFile: st.downloadedFile,
      downloadedVersion: st.downloadedVersion,
      lastCheckAt: st.lastCheckAt,
      error: st.error,
      notes: st.latest && Array.isArray(st.latest.notes) ? st.latest.notes : [],
      size: st.latest ? Number(st.latest.size) || 0 : 0,
      releaseDate: st.latest ? String(st.latest.releaseDate || '') : '',
      manifestUrl: manifest,
    };
  }

  // ---- 交互式检查（有界面：给用户看） ----
  async function checkInteractive() {
    const r = await check({});
    if (!r.ok) {
      try {
        await dialog.showMessageBox({
          type: 'warning',
          title: '检查更新失败',
          message: '暂时无法连接更新服务',
          detail: String(r.error || '') + '\n\n请检查网络后重试，或到官网下载最新版本。',
          buttons: ['知道了'],
          noLink: true,
        });
      } catch (_) {}
      return r;
    }
    if (!r.hasUpdate) {
      try {
        await dialog.showMessageBox({
          type: 'info',
          title: '检查更新',
          message: '当前已是最新版本',
          detail: '当前版本：v' + r.current + '\n最新版本：v' + r.latest,
          buttons: ['好'],
          noLink: true,
        });
      } catch (_) {}
      return r;
    }

    // 有更新：说明变更 + 询问
    const notes = (r.notes || []).slice(0, 8).map((x) => '· ' + x).join('\n');
    const sizeTxt = r.size ? (r.size / 1048576).toFixed(1) + ' MB' : '未知大小';
    let pick = 1;
    try {
      const res = await dialog.showMessageBox({
        type: 'info',
        title: '发现新版本',
        message: '发现新版本 v' + r.latest + '（当前 v' + r.current + '）',
        detail: (r.releaseDate ? '发布时间：' + r.releaseDate + '\n' : '') +
          '安装包大小：' + sizeTxt + '\n' +
          (notes ? '\n更新内容：\n' + notes : ''),
        buttons: ['立即下载并安装', '稍后提醒', '跳过这个版本'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      pick = res.response;
    } catch (_) { return r; }

    if (pick === 2) { writeSkip(r.latest); return r; }
    if (pick !== 0) return r;

    // 下载（任务栏进度 + 结束弹窗）
    const d = await download();
    if (!d.ok) {
      try {
        await dialog.showMessageBox({
          type: 'error', title: '下载失败', message: '安装包下载失败',
          detail: String(d.error || '') + '\n\n可稍后重试，或到官网手动下载。',
          buttons: ['知道了'], noLink: true,
        });
      } catch (_) {}
      return r;
    }
    let go = 0;
    try {
      const res2 = await dialog.showMessageBox({
        type: 'info',
        title: '下载完成',
        message: '新版本已下载并校验通过',
        detail: '点击「立即安装」后客户端会自动关闭，安装完成后自动重新打开。\n您的登录状态、授权和本地数据不会被清除。',
        buttons: ['立即安装', '我稍后自己点'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      go = res2.response;
    } catch (_) {}
    if (go === 0) await install();
    return r;
  }

  // ---- 启动后台静默检查（发现新版本才弹，且遵守「跳过这个版本」） ----
  function autoCheck() {
    const skip = readSkip();
    check({}).then((r) => {
      if (!r || !r.ok || !r.hasUpdate) return;
      if (skip.skippedVersion && cmpVersion(skip.skippedVersion, r.latest) >= 0) {
        log('INFO', '[UPDATE] 有新版本 v' + r.latest + '，但用户已选择跳过');
        return;
      }
      setTimeout(() => { checkInteractive(); }, 400);
    }).catch(() => {});
  }

  function register() {
    ipcMain.handle('ab:update-status', () => status());
    ipcMain.handle('ab:update-check', (e, opts) => (opts && opts.silent ? check(opts) : checkInteractive()));
    ipcMain.handle('ab:update-download', () => download());
    ipcMain.handle('ab:update-install', () => install());
    ipcMain.handle('ab:app-version', () => ({ version: currentVersion }));
    log('INFO', '[UPDATE] 更新器就绪：当前 v' + currentVersion + '，清单 ' + manifest);
  }

  return { register, status, check, checkInteractive, download, install, autoCheck, cmpVersion };
}

module.exports = { createUpdater, cmpVersion, DEFAULT_MANIFEST_URL };
