// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// udl-engine-guide.js —— 超级直播系统「本地引擎安装向导」（C.279 / 2026-11-03）
//
// 为什么单独一个模块
//   main.js 已经 446 KB。再往里堆窗口创建 + 磁盘/显卡探测 + 一组 IPC，以后谁都不敢动。
//   这里把「读分发清单 / 探测本地引擎 / 开向导窗 / 响应页面动作」整块独立出来，
//   main.js 只加一次 register()，装配关系一眼看得见。
//
// 老板口径（硬约束）
//   · 面板只给真数据：装机状态、磁盘余量、显卡、五个分卷全部实时实测，不写死、不做演示态；
//   · 每个按钮都有真动作，不允许空壳按钮；
//   · 引擎版本目录必须带 v 前缀（v1.0.0）—— udl-bridge 的版本扫描是 /^v[\d.]+$/i，
//     清单若写成 1.0.0，会出现「装完了壳还认不出来」这种最坏情况；
//   · 分发清单跟发行包走：assets/engine-manifests/udl-engine.json，不从线上拉。
//     例外（C.303，老板 2026-11-04 授权）：清单里的 update.manifest_url 指向云盘上的
//     同名清单，只用来「比对构建号 / 拿包直链」；装机判断与自检仍然只认本地那份，不走网络。
//
// 本模块只做三件事：读、探、开窗。不下载、不解压、不删除 —— 谁都不许在这里动客户的盘。
//   例外（C.303 检查更新）：下载与解压全部委托给公共分发件 engine-installer.js，
//   本模块自己不写一行下载/解压代码；写盘只有一处 —— 装成功之后写 .dnai-build 构建号。
//   唯一例外是「半自动收尾」：合并、校验、解压、就位这套动作全部关在 udl-engine-installer.js 里，
//   那边逐条写了「绝不删客户分卷 / 失败不留半包 / 目标非空绝不覆盖」，改它之前先读那段注释。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { BrowserWindow, ipcMain, shell, clipboard, dialog } = require('electron');
const installer = require('./udl-engine-installer');
// C.303：检查更新复用公共分发件（下载/逐卷校验/合并/解压/自检全现成），不另写第二套下载器。
//   为什么不复用 udl-engine-installer：那个是「客户已经把分卷下好放在本机某目录」的半自动收尾，
//   它没有网络能力；拉远端这件事只能走 engine-installer。
const kit = require('./engine-installer');

let _win = null;
let _autoShown = false;
// 「稍后再装」之后不能在本次会话里变成死路。
//   原实现 _autoShown 一旦置 true 永不复位 ⇒ 客户关掉向导后再点开直播系统，
//   同进程内再也不会弹，只能重启客户端才能找回入口。现在改成：关窗即复位，
//   但 90 秒内不重复打扰（客户刚点完「稍后再装」，立刻又弹属于骚扰）。
let _dismissedAt = 0;
let _openedAt = 0;
const AUTO_REASK_MS = 90000;
let _log = () => {};

// ---------------------------------------------------------------- 基础工具

function exists(p) {
  try { return fs.existsSync(p); } catch (_) { return false; }
}

/** 往上找到第一个真实存在的目录（用于算磁盘余量：目标目录可能还没建） */
function nearestExisting(p) {
  let cur = p;
  for (let i = 0; i < 12; i++) {
    if (exists(cur)) return cur;
    const up = path.dirname(cur);
    if (!up || up === cur) break;
    cur = up;
  }
  return null;
}

function fmtBytes(n) {
  if (!n && n !== 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n), i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + u[i];
}

// ---------------------------------------------------------------- 分发清单

/** 清单跟发行包走：<app根>/assets/engine-manifests/udl-engine.json */
function manifestPath() {
  return path.join(__dirname, 'assets', 'engine-manifests', 'udl-engine.json');
}

function readManifest() {
  const p = manifestPath();
  if (!exists(p)) return { ok: false, reason: 'manifest_missing', path: p };
  let mf;
  try { mf = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { return { ok: false, reason: 'manifest_bad_json', path: p, err: String(e && e.message || e) }; }
  const sc = String(mf.schema || '');
  if (sc.indexOf('dnai-pkg/') !== 0) return { ok: false, reason: 'manifest_schema_unsupported', schema: sc, path: p };
  return { ok: true, manifest: mf, path: p };
}

// ---------------------------------------------------------------- 引擎位置

/** 引擎根基座：{LOCALAPPDATA}\DaNiuAI\engine\udl —— 与 udl-bridge 同一规范 */
function resolveEngineBase() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'DaNiuAI', 'engine', 'udl');
}

/** 版本目录：只认 v 开头的（与 udl-bridge 的 /^v[\d.]+$/i 严格一致） */
function listVersionDirs(base) {
  const out = [];
  try {
    for (const d of fs.readdirSync(base, { withFileTypes: true })) {
      if (!/^v[\d.]+$/i.test(d.name)) continue;
      const full = path.join(base, d.name);
      let isDir = d.isDirectory();
      if (!isDir) { try { isDir = fs.statSync(full).isDirectory(); } catch (_) {} }   // junction 容错
      if (isDir) out.push(d.name);
    }
  } catch (_) {}
  return out.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

/** 选版本目录。
 *  · 指定了版本：只认那一个，不存在就返回「应该装到哪」（exists=false）——
 *    绝不回落到别的版本，否则会拿旧版本目录冒充新版本，装完了还不知情。
 *  · 没指定版本：取现有最高的一个。 */
function resolveEngineRoot(base, wantVersion) {
  const dirs = listVersionDirs(base);
  if (wantVersion) {
    const want = 'v' + String(wantVersion).replace(/^v/i, '');
    const hit = dirs.find(d => d.toLowerCase() === want.toLowerCase());
    return { root: path.join(base, hit || want), versionDir: hit || want, exists: !!hit, all: dirs };
  }
  if (dirs.length) return { root: path.join(base, dirs[0]), versionDir: dirs[0], exists: true, all: dirs };
  return { root: base, versionDir: '', exists: false, all: dirs };
}

/** 解释器：50 系优先 env_50，否则 env（与 udl-bridge 同一逻辑） */
function pickPython(root) {
  for (const d of ['env_50', 'env']) {
    const p = path.join(root, d, 'python.exe');
    if (exists(p)) return p;
  }
  return '';
}

// ---------------------------------------------------------------- 逐项自检

/** 按清单 verify 段实检。只支持公共件已有的 do 类型，遇到不认识的一律如实报 unknown。
 *  @param {string} installBase 安装基座（= %LOCALAPPDATA%\DaNiuAI\engine），清单里 {root} 就是它。
 *    ⚠️ 千万别传「引擎子目录」：{root}/udl/v1.0.0 会被拼成 ...\udl\v2.1.0.9/udl/v1.0.0 这种鬼路径。
 */
function checkOne(v, installBase) {
  const sub = (s) => String(s || '').replace(/\{root\}/g, installBase).replace(/\//g, path.sep);
  const doIt = String(v.do || '');
  if (doIt === 'exists') {
    const p = sub(v.path);
    const ok = exists(p);
    return { do: doIt, path: p, ok, note: ok ? '在' : '缺' };
  }
  if (doIt === 'size') {
    const p = sub(v.path);
    let sz = -1;
    try { sz = fs.statSync(p).size; } catch (_) {}
    const ok = sz >= 0 && sz >= Number(v.min || 0);
    return {
      do: doIt, path: p, ok,
      actual: sz >= 0 ? sz : null,          // null 表示根本没有这个文件，别显示成 -1 B
      min: Number(v.min || 0),
      note: sz < 0 ? '缺' : fmtBytes(sz),
    };
  }
  if (doIt === 'anyOf') {
    const list = (v.paths || []).map(sub);
    const hit = list.find(p => exists(p)) || '';
    return { do: doIt, paths: list, ok: !!hit, hit, note: hit ? '在' : '缺' };
  }
  return { do: doIt, ok: false, unknown: true, note: '不认识的检查项' };
}

// 清单里同一个文件常常有两条：一条查「在不在」、一条查「够不够大」。
// 直接铺到界面上就是同一个路径连着出现两行，客户会当成重复行（"缺 6 项" 也虚高）。
// 这里按文件归并成一行：任一条不通过即整行不通过，门槛记在 min / hasSize 上。
function groupChecks(list) {
  const out = [];
  const idx = new Map();
  for (const c of list) {
    const key = c.unknown ? ('u|' + Math.random())
      : (c.do === 'anyOf' ? ('a|' + (c.paths || []).join('|')) : ('p|' + (c.path || '')));
    const hit = idx.get(key);
    if (hit) {
      if (!c.ok) hit.ok = false;
      if (c.do === 'size') {
        hit.hasSize = true;
        hit.min = Math.max(Number(hit.min || 0), Number(c.min || 0));
      }
      if (hit.actual == null && c.actual != null) hit.actual = c.actual;
      if (!hit.ok) hit.note = '缺';
      continue;
    }
    const copy = Object.assign({}, c, { hasSize: c.do === 'size' });
    idx.set(key, copy);
    out.push(copy);
  }
  return out;
}

// ---------------------------------------------------------------- 磁盘 / 显卡

/** 磁盘余量：目标目录不一定存在，往上找最近的存在路径再 statfs */
function diskInfo(target) {
  const base = nearestExisting(target) || nearestExisting(resolveEngineBase()) || os.homedir();
  // 空间不够时页面要能直接落到「该清哪儿」—— 把系统临时目录一并带过去，
  //   那是绝大多数客户机上最容易腾出来的地方，比让他们自己在资源管理器里找强。
  const tmp = process.env.TEMP || process.env.TMP || os.tmpdir() || '';
  try {
    const st = fs.statfsSync(base);
    const free = Number(st.bavail) * Number(st.bsize);
    const total = Number(st.blocks) * Number(st.bsize);
    return { ok: true, at: base, freeBytes: free, totalBytes: total, tmp };
  } catch (e) {
    return { ok: false, at: base, err: String(e && e.message || e), tmp };
  }
}

/** 显卡：真查 nvidia-smi，不猜。查不到就是查不到，不编显存。 */
function probeGpu(timeoutMs) {
  return new Promise((resolve) => {
    const cands = [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe'),
      'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
    ];
    const bin = cands.find(exists);
    if (!bin) return resolve({ found: false, reason: 'no_nvidia_smi' });
    execFile(bin,
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: timeoutMs || 4000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve({ found: false, reason: 'smi_failed', err: String(err.message || err) });
        const line = String(stdout || '').trim().split(/\r?\n/)[0] || '';
        const m = line.match(/^(.*?),\s*(\d+)\s*$/);
        if (!m) return resolve({ found: false, reason: 'smi_unparsed', raw: line });
        resolve({ found: true, name: m[1].trim(), vramGb: Math.round(Number(m[2]) / 1024) });
      });
  });
}

// ---------------------------------------------------------------- 综合探测

/**
 * 全量探测。返回给页面的一切数字都来自本次实测。
 * @returns {Promise<Object>}
 */
async function probe() {
  const mk = readManifest();
  if (!mk.ok) {
    return { ok: false, reason: mk.reason, detail: mk, engineBase: resolveEngineBase() };
  }
  const mf = mk.manifest;
  const f0 = (mf.files || [])[0] || {};
  const needVersion = String(mf.version || '');

  // 清单里的 {root} ＝ 安装基座 %LOCALAPPDATA%\DaNiuAI\engine —— 与 engine-installer.js 的
  //   resolveRoot() 严格一致。绝不能拿「引擎子目录(...\engine\udl\vX)」去替换，
  //   否则 {root}/udl/v1.0.0 会被拼成 ...\udl\v2.1.0.9/udl/v1.0.0 这种鬼路径（本轮踩过）。
  const envBase = resolveEngineBase();            // ...\DaNiuAI\engine\udl
  const installBase = path.dirname(envBase);      // ...\DaNiuAI\engine          ← {root}
  const targetRoot = String(f0.to || '')
    .replace(/\{root\}/g, installBase)
    .replace(/\//g, path.sep);                    // ...\DaNiuAI\engine\udl\v1.0.0  ← 应该装到哪
  const targetExists = exists(targetRoot);

  // 自检一律查「清单要求的那一个目录」，不回落。装了别的版本不算数 ——
  //   否则会出现「本机有一个旧版目录，于是永远显示已装」的假通过。
  const allVersions = listVersionDirs(envBase);
  const checks = groupChecks((mf.verify || []).map(v => checkOne(v, installBase)));
  const bad = checks.filter(c => !c.ok);

  const py = targetExists ? pickPython(targetRoot) : '';
  const installed = bad.length === 0 && !!py;

  const totalNeed = Number(f0.size || 0);
  const dk = diskInfo(targetRoot);

  // 显卡只影响语音任务，不拦进入，所以单独拎出来
  const gpu = await probeGpu();
  const gpuReq = (mf.requires && mf.requires.gpu) || {};
  const minVram = Number(gpuReq.min_vram_gb || 0);
  const gpuOk = !!(gpu.found && gpu.vramGb >= minVram);

  // 磁盘判据：清单要求的是峰值（解压后 + 合并中间件），不是长期占用
  const diskNeedBytes = Number((mf.requires && mf.requires.disk_mb) || 0) * 1024 * 1024;
  // ⚠️ ok 只能表示「读没读到」，够不够另用 enough。早期版本把 ok 覆盖成「够不够」，
  //   结果空间不足被页面当成「读取失败」（本轮踩过）。
  const diskEnough = dk.ok ? dk.freeBytes >= diskNeedBytes : null;

  return {
    ok: true,
    manifest: {
      id: mf.id, name: mf.name, version: needVersion, release: mf.release,
      schema: mf.schema, sourceNote: mf.source_note || '',
      path: mk.path,
    },
    engine: {
      base: envBase,                    // 引擎根（...\engine\udl）
      installBase,                      // 清单 {root}
      root: targetRoot,                 // 清单要求安装到的目录
      exists: targetExists,
      versionDir: path.basename(targetRoot),
      otherVersions: allVersions.filter(d => path.join(envBase, d).toLowerCase() !== targetRoot.toLowerCase()),
      installed, python: py,
    },
    files: (f0.parts && f0.parts.length)
      ? {
        kind: 'parts', file: f0.file, size: totalNeed, sha256: f0.sha256, to: f0.to,
        partsOrder: f0.parts_order || '',
        parts: f0.parts.map(p => ({ name: p.name, url: p.url, size: p.size, sha256: p.sha256 })),
      }
      : { kind: 'single', file: f0.file, size: totalNeed, sha256: f0.sha256, to: f0.to, url: f0.url || '' },
    checks, missing: bad.map(c => c.note === '缺' ? (c.path || (c.paths || []).join(' / ')) : (c.path || c.do)),
    disk: { ...dk, needBytes: diskNeedBytes, enough: diskEnough },
    gpu: { ...gpu, minVramGb: minVram, ok: gpuOk, requiredFor: gpuReq.required_for || [], note: gpuReq.note || '' },
    ts: Date.now(),
  };
}

// ---------------------------------------------------------------- 打开向导窗

/**
 * 打开安装向导。
 * @param {boolean} auto 是否自动弹出（同一个进程生命周期只自动弹一次）
 * @param {Object} opts { parent, onEnter }
 */
function openGuide(auto, opts) {
  const o = opts || {};
  try {
    if (_win && !_win.isDestroyed()) {
      if (!auto) { try { _win.show(); _win.focus(); } catch (_) {} }
      return { ok: true, reused: true };
    }
    if (auto) {
      if (_autoShown) return { ok: true, skipped: 'already_shown' };
      if (_dismissedAt && Date.now() - _dismissedAt < AUTO_REASK_MS) {
        return { ok: true, skipped: 'recently_dismissed' };
      }
      _autoShown = true;
    }
    const f = path.join(__dirname, 'dist', '__udl-engine-guide.html');
    if (!exists(f)) {
      _log('ERROR', '[udl-guide] 页面缺失: ' + f);
      return { ok: false, reason: 'page_missing' };
    }
    const t0 = Date.now();
    _win = new BrowserWindow({
      width: 960, height: 1000, minWidth: 760, minHeight: 600,
      title: '超级直播系统 · 本地引擎安装',
      backgroundColor: '#f6f8f9',
      autoHideMenuBar: true, show: false,
      webPreferences: {
        preload: path.join(__dirname, 'udl-engine-guide-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
      },
    });
    try { _win.setMenuBarVisibility(false); } catch (_) {}
    _win.once('ready-to-show', () => { try { _win.show(); } catch (_) {} });
    _win.webContents.once('did-fail-load', (_e, code, desc) => {
      _log('ERROR', '[udl-guide] 加载失败 code=' + code + ' ' + desc);
    });
    _win.webContents.once('did-finish-load', () => {
      _log('INFO', '[udl-guide] 向导已就绪 auto=' + !!auto + ' 耗时=' + (Date.now() - t0) + 'ms');
    });
    // 关窗统一复位：无论是叉掉、ESC、页面点「稍后再装」还是「进入直播系统」，
    //   下次再点开直播系统都能重新唤起向导（见文件头 AUTO_REASK_MS 说明）。
    _win.on('closed', () => {
      _win = null;
      // 只把「真的打开给人看过」的算作一次打扰；加载失败秒关的不计入，否则会来回弹
      if (_openedAt && Date.now() - _openedAt > 1500) _dismissedAt = Date.now();
      _autoShown = false;
    });

    // 「进入直播系统」：清掉本次自动弹标记，避免用户进去以后又被弹一次
    _enterCb = typeof o.onEnter === 'function' ? o.onEnter : null;

    _win.loadFile(f);
    _openedAt = Date.now();
    _autoShown = true;

    // 验收：DN_UDL_GUIDE_SHOT=<png路径> 时把向导截一张（沙箱里没有外部抓屏工具）
    if (process.env.DN_UDL_GUIDE_SHOT) {
      _win.webContents.once('did-finish-load', () => {
        setTimeout(async () => {
          try {
            const img = await _win.webContents.capturePage();
            fs.writeFileSync(process.env.DN_UDL_GUIDE_SHOT, img.toPNG());
            _log('INFO', '[udl-guide] 截图已保存 ' + process.env.DN_UDL_GUIDE_SHOT);
            if (process.env.DN_UDL_GUIDE_SHOT_EXIT === '1') { setTimeout(() => { try { require('electron').app.quit(); } catch (_) {} }, 600); }
          } catch (e) { _log('WARN', '[udl-guide] 截图失败 ' + String(e && e.message || e)); }
        }, 2200);
      });
    }
    _log('INFO', '[udl-guide] 打开安装向导 auto=' + !!auto);
    return { ok: true };
  } catch (e) {
    _log('ERROR', '[udl-guide] 打开失败: ' + String(e && e.message || e));
    return { ok: false, reason: String(e && e.message || e) };
  }
}

let _enterCb = null;

function closeGuide() {
  try { if (_win && !_win.isDestroyed()) _win.close(); } catch (_) {}
  _win = null;
}

function isOpen() { return !!(_win && !_win.isDestroyed()); }

// ================================================================ 检查更新（C.303）
//
// 老板口径（2026-11-04 03:14）：「客户端加『检查更新』自己拉」。授权见台账 G-20261104-031450 起四条。
//
// 三条从真机实测换来的硬约束（实测过程记在 .workbuddy/memory/2026-11-04.md）：
//   ① 解到已存在目录＝覆盖，旧目录里多出来的文件原样保留 ⇒ 热更包只带改动文件就够，不必先删目录；
//   ② 引擎在跑时 main.pyd / env 下的 dll 被系统映射锁死，tar 必报 Permission denied；
//   ③ tar 失败**不回滚** —— 已经把排在前面、没被锁的文件改成新版了，退出码才是 1。
// 所以顺序一步都不能挪：
//   先探引擎在不在跑 → 锁着就拦住 → 解包 → 退出码 0 且自检全过 → 才写构建号。
// 绝不「先写构建号再解包」：那样半吊子状态下页面会显示「已是最新」，客户永远修不回来。

const BUILD_MARK = '.dnai-build';

let _upd = {
  running: false, phase: 'idle', percent: 0, detail: '',
  error: '', errorKind: '', kind: '', fromBuild: '', toBuild: '',
  startedAt: 0, finishedAt: 0, ok: null,
};

/** 清单里 {root} 是安装基座；换算成「这次该装到哪个目录」 */
function targetDirOf(mf, installBase) {
  const f0 = ((mf && mf.files) || [])[0] || {};
  return String(f0.to || '')
    .replace(/\{root\}/g, installBase)
    .replace(/\//g, path.sep);
}

/** 构建号比较：取数字段按位比。空串表示「不知道」，一律算作最旧。
 *  归一化一处：首段若是 8 位日期（20261104），拆成 [2026,11,4]。
 *  为什么必须做——同一个构建号可能被写成 20261104.1 / 2026.11.4.1 两种样子，
 *  不归一化的话 [20261104,1] 跟 [2026,11,4,1] 会判成不同版本，
 *  结果就是「永远提示有新版本、装完还提示」，客户会以为更新坏了。 */
function buildParts(s) {
  const seg = String(s == null ? '' : s).split(/[^0-9]+/).filter((x) => x !== '');
  const out = [];
  for (let i = 0; i < seg.length; i++) {
    const v = Number(seg[i]);
    // 只拆首段的 8 位日期，别把后面真正的序号拆了
    if (i === 0 && seg[i].length === 8 && v >= 19000101 && v <= 29991231) {
      out.push(Math.floor(v / 10000), Math.floor(v / 100) % 100, v % 100);
    } else {
      out.push(v);
    }
  }
  return out;
}

function cmpBuild(a, b) {
  const A = buildParts(a), B = buildParts(b);
  if (!A.length) return B.length ? -1 : 0;
  if (!B.length) return 1;
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i] || 0, y = B[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 本机当前构建号。
 *  优先读引擎目录里的 .dnai-build（上次更新成功后写的）；
 *  没有就回落到「随壳携带的清单里的 build」——客户装的通常就是这个版本；
 *  两者都没有返回空串，表示「不知道」，一律按「比远端旧」处理。
 *  宁可多装一次（覆盖是幂等的、热更包才 480 KB），也不要在客户机上猜一个假的「已是最新」。 */
function readLocalBuild(targetDir, localManifest) {
  const p = path.join(targetDir || '', BUILD_MARK);
  try {
    if (exists(p)) {
      const s = String(fs.readFileSync(p, 'utf8') || '').trim();
      if (s) return s;
    }
  } catch (_) {}
  return String((localManifest && localManifest.build) || '').trim();
}

/** 装完才写构建号。解包失败时绝不能调到这里 —— 见本节开头第 ③ 条。 */
function writeBuildMark(targetDir, build) {
  const p = path.join(targetDir, BUILD_MARK);
  fs.writeFileSync(p, String(build || '') + '\n', 'utf8');
  return p;
}

/** 拉一个绝对 URL 的 JSON。
 *  不复用 engine-installer.fetchManifest：那个是按 (base, name) 拼 URL 的，
 *  森络盘直链带路径编码、可能带 query，拼一次就把签名/路径搞坏了。这里直接用绝对地址。 */
function fetchJsonAbs(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = /^https:/i.test(url) ? require('https') : require('http');
    let redirects = 0;
    const go = (u) => {
      let req;
      try {
        req = mod.get(u, {
          timeout: timeoutMs || 20000,
          headers: { 'User-Agent': 'DaNiuAI-UdlGuide/1.0' },
        }, (res) => {
          const sc = res.statusCode;
          if ([301, 302, 303, 307, 308].indexOf(sc) >= 0 && res.headers.location) {
            if (++redirects > 5) { res.resume(); return reject(new Error('too_many_redirects')); }
            res.resume();
            const nx = res.headers.location.startsWith('http')
              ? res.headers.location
              : new URL(res.headers.location, u).href;
            return go(nx);
          }
          if (sc !== 200) { res.resume(); return reject(new Error('http_' + sc)); }
          let body = '';
          res.on('data', (d) => {
            body += d;
            if (body.length > (4 << 20)) { try { res.destroy(); } catch (_) {} reject(new Error('too_large')); }
          });
          res.on('end', () => {
            let mf;
            try { mf = JSON.parse(body); } catch (_) { return reject(new Error('bad_json')); }
            const s = String((mf && mf.schema) || '');
            if (s && s.indexOf('dnai-pkg/') !== 0) return reject(new Error('schema_unsupported:' + s));
            resolve(mf);
          });
        });
      } catch (e) { return reject(e); }
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    };
    go(url);
  });
}

/** 更新源地址写在随壳携带的清单里（update.manifest_url）。
 *  为什么放数据不放代码：换云盘 / 换域名只改清单，不用重编壳。 */
function updateSource() {
  const mk = readManifest();
  if (!mk.ok) return { ok: false, reason: mk.reason };
  const upd = (mk.manifest && mk.manifest.update) || {};
  const url = String(upd.manifest_url || '').trim();
  if (!url) return { ok: false, reason: 'no_update_source', manifest: mk.manifest };
  if (!/^https:\/\//i.test(url)) return { ok: false, reason: 'bad_update_source', url, manifest: mk.manifest };
  return { ok: true, url, manifest: mk.manifest };
}

/** 真测「文件是不是被占用」。
 *  为什么不能只看 udl-bridge.status().alive：那只认得「壳自己起的那个进程」，
 *  客户用别的方式起的引擎它一无所知，于是闸门形同虚设。
 *  这里直接对已知会被映射的文件开一次写句柄 —— 被映射的文件开写必失败（EBUSY/EPERM），
 *  这是唯一不依赖「谁起的进程」的判据。 */
function probeLock(targetDir) {
  const rels = ['main.cp310-win_amd64.pyd', path.join('env', 'python.exe')];
  const locked = [];
  for (const rel of rels) {
    const p = path.join(targetDir || '', rel);
    if (!exists(p)) continue;
    let fd = -1;
    try { fd = fs.openSync(p, 'r+'); }
    catch (e) {
      const code = String((e && e.code) || '');
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') locked.push(rel);
    } finally {
      if (fd >= 0) { try { fs.closeSync(fd); } catch (_) {} }
    }
  }
  return locked;
}

function bridgeAlive() {
  try {
    const b = require('./udl-bridge');
    const st = typeof b.status === 'function' ? b.status() : null;
    return !!(st && st.alive);
  } catch (_) { return false; }
}

/** 挑这次该装哪个包。
 *  · 没装过 → 只能整包（热更包是「在已有引擎上覆盖」，没有底座时它装不出一个引擎）；
 *  · 装过且远端给了带直链的热更包 → 热更（480 KB，秒级）；
 *  · 远端标了 update_mode:'full' → 强制整包（换了运行时 / 换了模型才这么标）。 */
function pickPackage(remote, targetInstalled) {
  const files = (remote && remote.files) || [];
  const hot = files.find((f) => f && f.id === 'hotfix') || null;
  const eng = files.find((f) => f && f.id === 'engine') || null;
  const mode = String((remote && remote.update_mode) || 'hotfix').toLowerCase();

  const hotUsable = !!(hot && String(hot.url || '').trim() && !kit.hasPendingUrl(hot)
    && Number(hot.size || 0) > 0);
  const engUsable = !!(eng && (String(eng.url || '').trim() || (eng.parts || []).length)
    && !kit.hasPendingUrl(eng));

  if (!targetInstalled) {
    if (!engUsable) return { ok: false, reason: 'no_full_package' };
    return { ok: true, kind: 'full', pkg: eng, reason: 'not_installed' };
  }
  if (mode === 'full') {
    if (!engUsable) return { ok: false, reason: 'no_full_package' };
    return { ok: true, kind: 'full', pkg: eng, reason: 'forced_full' };
  }
  if (hotUsable) return { ok: true, kind: 'hotfix', pkg: hot, reason: 'hotfix_preferred' };
  if (engUsable) return { ok: true, kind: 'full', pkg: eng, reason: 'no_hotfix' };
  return { ok: false, reason: 'no_package' };
}

/** 查有没有新版本。只读远端清单，不下载任何包。 */
async function checkUpdate() {
  const envBase = resolveEngineBase();
  const installBase = path.dirname(envBase);
  const mk = readManifest();
  const localMf = mk.ok ? mk.manifest : null;
  const targetDir = targetDirOf(localMf, installBase);
  const targetInstalled = !!targetDir && exists(targetDir);
  const localBuild = readLocalBuild(targetDir, localMf);

  const src = updateSource();
  if (!src.ok) {
    return {
      ok: false, reason: src.reason, url: src.url || '',
      localBuild, targetDir, installed: targetInstalled,
    };
  }

  let remote;
  try { remote = await fetchJsonAbs(src.url); }
  catch (e) {
    return {
      ok: false, reason: 'fetch_failed', err: String((e && e.message) || e),
      url: src.url, localBuild, targetDir, installed: targetInstalled,
    };
  }

  const remoteBuild = String(remote.build || '').trim();
  const cmp = cmpBuild(remoteBuild, localBuild);
  const pick = pickPackage(remote, targetInstalled);
  const locked = targetInstalled ? probeLock(targetDir) : [];

  return {
    ok: true,
    url: src.url,
    localBuild, remoteBuild,
    hasUpdate: cmp > 0,
    // 客户端版本本身就比远端新（灰度回退/本地调试），如实报 out_of_order，不当成「已是最新」
    outOfOrder: cmp < 0,
    release: String(remote.release || ''),
    targetDir, installed: targetInstalled,
    canApply: !!pick.ok && cmp > 0 && !locked.length,
    kind: pick.ok ? pick.kind : '',
    pickReason: pick.reason || '',
    locked,
    engineRunning: bridgeAlive(),
    packages: {
      hotfix: (() => {
        const h = ((remote.files || []).find((f) => f && f.id === 'hotfix')) || null;
        return h ? { file: h.file, size: Number(h.size || 0), hasUrl: !!String(h.url || '').trim() } : null;
      })(),
      engine: (() => {
        const g = ((remote.files || []).find((f) => f && f.id === 'engine')) || null;
        return g ? { file: g.file, size: Number(g.size || 0), parts: (g.parts || []).length } : null;
      })(),
    },
    ts: Date.now(),
  };
}

function updateStatus() {
  return Object.assign({}, _upd);
}

/** 把 kit 的英文阶段名翻成给客户看的话，别让页面上出现 'extracting' 这种词 */
function phaseCn(ph) {
  const m = {
    start: '准备', downloading: '下载中', verifying: '校验中',
    merging: '合并分卷', extracting: '解压中', done: '解压完成', all_done: '完成',
  };
  return m[String(ph || '')] || String(ph || '');
}

/** 把底层异常翻成客户能照做的提示。
 *  tar 在文件被占用时只会给一句 'Permission denied' —— 直接铺到界面上等于没说。 */
function explainError(e) {
  const msg = String((e && e.message) || e || '');
  // 这几种是我们自己抛的原因码，不能原样铺给客户看（内部代号不进客户界面）
  if (/no_update_source|bad_update_source/.test(msg)) {
    return { kind: 'no_source', text: '这个版本还没配置在线更新源，暂时查不到新版本。先用完整包安装，不影响使用。' };
  }
  if (/no_full_package|no_package|manifest_no_files_to_install|manifest_not_released/.test(msg)) {
    return { kind: 'no_package', text: '远端清单里没有可用的安装包（直链还没配好）。这是发布侧的问题，请联系我们。' };
  }
  if (/manifest_missing|manifest_bad_json|manifest_schema_unsupported/.test(msg)) {
    return { kind: 'bad_manifest', text: '本机这份引擎清单读不出来或格式不对，客户端安装包可能不完整，建议重新安装客户端。' };
  }
  if (/Permission denied|EBUSY|EPERM|unlink already-existing/i.test(msg)) {
    return { kind: 'engine_locked', text: '引擎正在运行，文件被占用，装不进去。请先完全退出直播系统（含后台进程），再点一次「检查更新」。' };
  }
  if (/ENOSPC|no space/i.test(msg)) {
    return { kind: 'no_space', text: '磁盘空间不够了。引擎解压后约 27 GB，请至少空出 30 GB 再试。' };
  }
  if (/sha256_mismatch|merged_sha256_mismatch|size_mismatch|merged_size_mismatch/i.test(msg)) {
    return { kind: 'bad_package', text: '下载到的包校验不通过（可能被网络截断）。已自动删掉坏包，再点一次会重新下载。' };
  }
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|timeout|http_|too_many_redirects|fetch_failed/i.test(msg)) {
    return { kind: 'network', text: '连不上更新服务器。检查网络后重试；装引擎不受影响。' };
  }
  if (/verify_failed/i.test(msg)) {
    return { kind: 'verify_failed', text: '装完自检没通过，引擎可能处于新旧文件混装状态。请重新安装完整包，不要反复点更新。' };
  }
  return { kind: 'other', text: '更新没成功。可以重试一次；反复失败请重新安装完整包。' };
}

/** 真干活的那一段。applyUpdate 起它之后立刻返回，页面靠 update-status 轮询。 */
async function runApply() {
  const envBase = resolveEngineBase();
  const installBase = path.dirname(envBase);

  try {
    _upd.phase = 'checking'; _upd.percent = 0; _upd.detail = '正在读取远端版本信息';
    const src = updateSource();
    if (!src.ok) throw new Error(src.reason);

    const mk = readManifest();
    const localMf = mk.ok ? mk.manifest : null;
    const targetDir = targetDirOf(localMf, installBase);
    const localBuild = readLocalBuild(targetDir, localMf);
    _upd.fromBuild = localBuild;

    const remote = await fetchJsonAbs(src.url);
    const remoteBuild = String(remote.build || '').trim();
    _upd.toBuild = remoteBuild;

    if (cmpBuild(remoteBuild, localBuild) <= 0) {
      _upd.phase = 'idle'; _upd.ok = false;
      _upd.errorKind = 'up_to_date';
      _upd.error = '远端已经是 ' + (remoteBuild || '同版本') + '，不比本机新，没有可装的东西。';
      return;
    }

    // ---- 闸门一：引擎在跑就拦住 ----
    //   udl-bridge 只认得壳自己起的进程，所以两条判据都要过：
    //   进程活着 / 或者关键文件开不了写句柄（客户用别的方式起的引擎也能被抓到）
    const locked = probeLock(targetDir);
    if (locked.length) {
      _upd.phase = 'idle'; _upd.ok = false; _upd.errorKind = 'engine_locked';
      _upd.error = '引擎正在运行（' + locked.join('、') + ' 被占用），先完全退出直播系统再更新。';
      return;
    }
    if (bridgeAlive()) {
      try { require('./udl-bridge').stop(); } catch (_) {}
      // 进程刚收掉时句柄可能还没释放完，给它一点时间；再探一次才算数
      for (let i = 0; i < 10; i++) {
        if (!probeLock(targetDir).length) break;
        await new Promise((r) => setTimeout(r, 400));
      }
      if (probeLock(targetDir).length) {
        _upd.phase = 'idle'; _upd.ok = false; _upd.errorKind = 'engine_locked';
        _upd.error = '引擎没停下来，文件仍被占用。请手动退出直播系统后重试。';
        return;
      }
    }

    const pick = pickPackage(remote, exists(targetDir));
    if (!pick.ok) throw new Error(pick.reason || 'no_package');
    _upd.kind = pick.kind;
    _upd.phase = pick.kind === 'hotfix' ? 'downloading' : 'start';
    _upd.detail = pick.kind === 'hotfix' ? '开始下载热更包' : '开始下载完整包（约 ' + fmtBytes(Number(pick.pkg.size || 0)) + '）';

    // ---- 真装：下载 → 逐卷校验 → 合并 → 解压，公共件里都是现成的 ----
    await kit.installFile(pick.pkg, {
      engineRoot: installBase,                 // 清单里的 {root}
      concurrency: 4,
      onProgress: (ev) => {
        _upd.phase = String(ev.phase || _upd.phase);
        _upd.percent = Number(ev.percent || 0);
        _upd.detail = phaseCn(ev.phase) + (ev.detail ? '｜' + ev.detail : '');
      },
    });

    // ---- 自检：清单里那 6 条真查一遍 ----
    _upd.phase = 'verifying'; _upd.percent = 99.7; _upd.detail = '装完自检';
    const v = await kit.verifyInstalledAsync(remote, installBase);
    if (!v.ok) {
      const bad = (v.items || []).filter((i) => !i.ok).map((i) => i.path || i.do).join('；');
      const err = new Error('verify_failed: ' + bad);
      err.verifyItems = v.items;
      throw err;
    }

    // ---- 只有走到这里才算成功，构建号最后写 ----
    writeBuildMark(targetDir, remoteBuild);
    _upd.phase = 'done'; _upd.percent = 100; _upd.ok = true;
    _upd.detail = '已更新到 ' + remoteBuild + '，重启直播系统后生效';
    _log('INFO', '[udl-guide] 更新完成 ' + localBuild + ' → ' + remoteBuild + ' kind=' + pick.kind);
  } catch (e) {
    const ex = explainError(e);
    _upd.phase = 'error'; _upd.ok = false;
    _upd.errorKind = ex.kind; _upd.error = ex.text;
    if (e && e.verifyItems) _upd.verifyItems = e.verifyItems;
    _log('ERROR', '[udl-guide] 更新失败 [' + ex.kind + '] ' + String((e && e.message) || e));
  } finally {
    _upd.running = false;
    _upd.finishedAt = Date.now();
  }
}

/** 开始更新。立刻返回，绝不 await —— 18 GB 下载会把 IPC 通道挂住、页面转圈到超时。 */
function applyUpdate() {
  if (_upd.running) return { ok: false, reason: 'busy', status: updateStatus() };
  _upd = {
    running: true, phase: 'checking', percent: 0, detail: '准备中',
    error: '', errorKind: '', kind: '', fromBuild: '', toBuild: '',
    startedAt: Date.now(), finishedAt: 0, ok: null,
  };
  runApply().catch((e) => {
    _upd.running = false; _upd.phase = 'error'; _upd.ok = false;
    _upd.errorKind = 'other'; _upd.error = String((e && e.message) || e);
  });

  // ⚠️ async 函数在**首个 await 之前**抛错时，finally 是同步跑完的。
  //   「没配更新源」正好命中这条路：此刻任务早已收尾，running 已归位。
  //   如果这里还硬回「已启动」，页面会白等一轮轮询、还得再解释一次，不如当场把真相交回去。
  const st = updateStatus();
  if (!st.running) return { ok: false, settled: true, reason: st.errorKind || 'failed', status: st };
  return { ok: true, started: true, status: st };
}

// ---------------------------------------------------------------- IPC 注册

/**
 * 注册 IPC。main.js 只调一次。
 * @param {Object} ipc ipcMain
 * @param {Function} log 日志函数
 * @param {Object} deps { openGuide, onEnter }
 */
function register(ipc, log, deps) {
  const d = deps || {};
  _log = typeof log === 'function' ? log : () => {};

  ipc.handle('udl-engine:probe', async () => {
    try { return await probe(); }
    catch (e) { return { ok: false, reason: 'probe_failed', err: String(e && e.message || e) }; }
  });

  // 打开引擎目录（不存在就打开最近的存在层，绝不替客户创建）
  ipc.handle('udl-engine:reveal', async (_e, which) => {
    const p = typeof which === 'string' && which ? which : resolveEngineBase();
    const target = nearestExisting(p);
    if (!target) return { ok: false, reason: 'not_found' };
    const err = await shell.openPath(target);
    return { ok: !err, path: target, err: err || '' };
  });

  // 选下载文件夹：把安装命令里那个占位路径换成客户真选的目录。
  //   为什么必须放主进程：页面（contextIsolation + 无 node）拿不到真实路径，
  //   而且这里只需要「读一个目录名」，不需要任何写权限 —— 选完只填命令文本，不落盘。
  ipc.handle('udl-engine:pick-dir', async () => {
    try {
      const r = await dialog.showOpenDialog(_win || undefined, {
        title: '选择放这 5 个分卷的文件夹',
        buttonLabel: '就放这里',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (!r || r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
      return { ok: true, path: r.filePaths[0] };
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e) };
    }
  });

  // 用系统默认浏览器打开某条直链（只在用户点按钮时调，不自动跳）
  ipc.handle('udl-engine:open-url', async (_e, url) => {
    const u = String(url || '');
    if (!/^https:\/\//i.test(u)) return { ok: false, reason: 'bad_url' };
    try { await shell.openExternal(u); return { ok: true }; }
    catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
  });

  // 「我已装好，重新检查」—— 就是再探一次，页面自己刷新
  ipc.handle('udl-engine:recheck', async () => {
    try { return await probe(); }
    catch (e) { return { ok: false, reason: 'probe_failed', err: String(e && e.message || e) }; }
  });

  // 「进入直播系统」—— 关窗并交给 main.js 打开子系统（可能仍未装好，客户就想先看看）
  ipc.handle('udl-engine:enter', async () => {
    const cb = _enterCb;
    closeGuide();
    if (cb) { try { const r = await cb(); return { ok: true, enter: r || null }; } catch (e) { return { ok: false, reason: String(e && e.message || e) }; } }
    return { ok: true, enter: null };
  });

  ipc.handle('udl-engine:close', async () => { closeGuide(); return { ok: true }; });

  // 写系统剪贴板。
  //   ⚠️ 为什么不让页面自己 navigator.clipboard.writeText：窗口一旦没有焦点，
  //      Chromium 直接抛 NotAllowedError（实测 "Document is not focused"）；
  //      而 document.execCommand('copy') 这条降级路径失败时又不抛错 ——
  //      结果就是「提示已复制、其实没复制」的假成功。主进程 clipboard 没有焦点限制。
  ipc.handle('udl-engine:copy', async (_e, text) => {
    const t = String(text == null ? '' : text);
    if (!t) return { ok: false, reason: 'empty' };
    try {
      clipboard.writeText(t);
      const back = clipboard.readText();
      // 写回再读出来比对，确认真的落到系统剪贴板（不是「调了就算成功」）
      return { ok: back === t, verified: back === t, len: t.length };
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e) };
    }
  });

  // ---------- 半自动收尾：合并 → 校验 → 解压 → 就位 ----------
  //   三条通道：开工、查进度、取消。进度走轮询而不是事件通道 —— 向导 preload 的安全边界
  //   就是「只有 invoke、没有事件订阅」，为一条进度条破掉它不值当。
  ipc.handle('udl-engine:install-start', async (_e, dir) => {
    const mk = readManifest();
    if (!mk.ok) return { ok: false, reason: mk.reason, msg: '读不到分发清单，没法自动安装。' };
    const envBase = resolveEngineBase();
    const installBase = path.dirname(envBase);           // 清单里的 {root} 就是这一层
    const f0 = (mk.manifest.files || [])[0] || {};
    const targetDir = String(f0.to || '')
      .replace(/\{root\}/g, installBase)
      .replace(/\//g, path.sep);
    if (!targetDir) return { ok: false, reason: 'no_target', msg: '清单里没写装到哪。' };
    try {
      const r = await installer.start({
        dir: String(dir || ''),
        manifest: mk.manifest,
        engineBase: envBase,
        targetDir,
      });
      if (r.ok) _log('INFO', '[udl-guide] 半自动安装开始 dir=' + dir + ' → ' + targetDir);
      else _log('WARN', '[udl-guide] 半自动安装未开始 ' + r.reason + ' ' + (r.msg || ''));
      return r;
    } catch (e) {
      return { ok: false, reason: 'start_failed', msg: String(e && e.message || e) };
    }
  });

  ipc.handle('udl-engine:install-status', async () => {
    try { return installer.status(); }
    catch (e) { return { running: false, phase: 'error', error: String(e && e.message || e) }; }
  });

  ipc.handle('udl-engine:install-cancel', async () => {
    try { return installer.cancel(); }
    catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
  });

  // ---------- 检查更新（C.303）----------
  //   三条通道：查（只读远端清单，不下包）、装（起后台任务立刻返回）、查进度（页面轮询）。
  //   为什么进度还是轮询而不是事件通道：与 install-* 那三条保持一致，
  //   向导 preload 的安全边界就是「只有 invoke、没有事件订阅」，不为一条进度条破掉它。
  ipc.handle('udl-engine:check-update', async () => {
    try { return await checkUpdate(); }
    catch (e) { return { ok: false, reason: 'check_failed', err: String(e && e.message || e) }; }
  });

  ipc.handle('udl-engine:apply-update', async () => {
    try { return applyUpdate(); }
    catch (e) { return { ok: false, reason: 'apply_failed', err: String(e && e.message || e) }; }
  });

  ipc.handle('udl-engine:update-status', async () => {
    try { return updateStatus(); }
    catch (e) { return { running: false, phase: 'error', error: String(e && e.message || e) }; }
  });

  _log('INFO', '[udl-guide] IPC 已注册（probe/reveal/pick-dir/open-url/recheck/enter/close/copy/install-start/install-status/install-cancel/check-update/apply-update/update-status）');
  return { ok: true };
}

module.exports = {
  register,
  probe,
  openGuide,
  closeGuide,
  isOpen,
  readManifest,
  resolveEngineBase,
  resolveEngineRoot,
  listVersionDirs,
  pickPython,
  manifestPath,
  // C.303 检查更新（导出是为了能在无头环境里直接跑，不必真开窗）
  checkUpdate,
  applyUpdate,
  updateStatus,
  probeLock,
  cmpBuild,
};
