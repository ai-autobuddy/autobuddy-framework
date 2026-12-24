// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// dn-artifacts-main.js — · DA-产物落盘标准件（主进程核心）
// 规范：《DA-产物落盘标准件规范 v0.1》
//
// 落盘结构（用户本机 · 用户自有 ⇒ 合规；服务器只持脱敏索引）：
//   <root>/<subsysId>/<YYYY-MM-DD>/
//       产物.ext
//       产物.ext.meta.json      ← provenance（保「可复现」）
//       _manifest.json          ← 当日清单（L6 schema 雏形）
//   <root>/_index/index.json    ← 顶层索引（供 AutoBuddy 大总管检索）
//
// 依赖：仅 Node 内置 fs / path / crypto（无第三方依赖）。
// 行尾：LF。原子写：先写 tmp 再 rename，避免半写。
'use strict';

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var SCHEMA_VERSION = '1.0';

function _p2(n) { return (n < 10 ? '0' : '') + n; }

function _today() {
  var d = new Date();
  return d.getFullYear() + '-' + _p2(d.getMonth() + 1) + '-' + _p2(d.getDate());
}

function _hhmmss() {
  var d = new Date();
  return _p2(d.getHours()) + _p2(d.getMinutes()) + _p2(d.getSeconds());
}

// 目录/文件名净化：只留 [A-Za-z0-9._-]，其余转下划线（避路径穿越与编码坑）
//   再折叠连续点（消灭 .. 段）并去前导点/下划线/连字符 ⇒ 绝不会产生含 .. 的路径段
function _safeId(s) {
  var v = String(s == null ? '' : s).replace(/[^A-Za-z0-9._-]/g, '_');
  v = v.replace(/\.{2,}/g, '_');
  v = v.replace(/^[._-]+/, '');
  return v || '_';
}

// 产物文件名净化：禁路径分隔符与连续点（防目录穿越）
function _safeName(n) {
  var v = String(n == null ? '' : n).replace(/[\/\\]/g, '_');
  v = v.replace(/\.{2,}/g, '_');
  return v || '_';
}

function _md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function _readJson(p, dflt) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return dflt; }
}

// 原子写 JSON：tmp → rename（防半写）
function _writeJsonAtomic(p, obj) {
  var tmp = p + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function _ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true }); } catch (e) { /* 已存在忽略 */ }
}

function _inside(root, target) {
  var rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && rel.indexOf('..' + path.sep) !== 0 && !path.isAbsolute(rel));
}

function _samePath(a, b) {
  return process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}

function _artifactDir(root, dir) {
  var realRoot = fs.realpathSync(root);
  var parent = path.dirname(dir);
  var tail = [path.basename(dir)];
  while (!fs.existsSync(parent)) {
    var up = path.dirname(parent);
    if (_samePath(up, parent)) throw new Error('产物目录没有可核验的父目录');
    tail.unshift(path.basename(parent));
    parent = up;
  }
  var realParent = fs.realpathSync(parent);
  if (!_inside(realRoot, realParent)) throw new Error('产物真实父目录越出产物根目录，已拒绝');
  var candidate = path.join(realParent, tail.join(path.sep));
  if (!_inside(realRoot, candidate)) throw new Error('产物目标目录越出产物根目录，已拒绝');
  _ensureDir(candidate);
  var realDir = fs.realpathSync(candidate);
  if (!_inside(realRoot, realDir) || _samePath(realRoot, realDir)) throw new Error('产物真实目录越出产物根目录，已拒绝');
  return realDir;
}

// srcPath 是本地读取原语，不是任意文件导出接口。默认只许导入当前产物目录
// 内的文件；宿主需用 importRoots 明确授权其他目录。真实目标和链接都要检查。
function _readImport(src, roots) {
  var requested = String(src == null ? '' : src).trim();
  if (!requested || !path.isAbsolute(requested)) throw new Error('srcPath 必须是已授权目录内的绝对文件路径');
  var real = fs.realpathSync(requested);
  if (!fs.statSync(real).isFile()) throw new Error('srcPath 不是普通文件');
  if (/^(?:\.env(?:\.[\w-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|secrets?\.json|service[-_]account\.json|\.netrc|_netrc|\.pgpass|\.my\.cnf|shadow|\.htpasswd)$/i.test(path.basename(real))
    || /\.(?:pem|key|p12|pfx|jks|keystore|ppk|asc|gpg)$/i.test(path.basename(real))) {
    throw new Error('凭据或密钥类文件不允许导入为产物');
  }
  var allowed = false;
  for (var i = 0; i < roots.length; i++) {
    if (!_inside(roots[i], real)) continue;
    var rel = path.relative(roots[i], real);
    if (!rel || rel === '_index' || rel.indexOf('_index' + path.sep) === 0) continue;
    allowed = true;
    break;
  }
  if (!allowed) throw new Error('srcPath 不在已授权的产物导入目录内，已拒绝');
  var fd = fs.openSync(real, 'r');
  try {
    var reopened = fs.realpathSync(requested);
    if (reopened !== real) throw new Error('导入文件在读取前发生变化，请重试');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function _escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 同日内产物序号：<tool>_<HHMMSS>_<seq>.<ext> 的 seq 取当前最大值 + 1
function _nextSeq(dir, tool) {
  var max = 0;
  try {
    var re = new RegExp('^' + _escapeRe(tool) + '_\\d{6}_(\\d+)\\.');
    fs.readdirSync(dir).forEach(function (f) {
      var m = f.match(re);
      if (m) { var n = parseInt(m[1], 10); if (n > max) max = n; }
    });
  } catch (e) { /* 目录不可读忽略 */ }
  return _p2(max + 1);
}

function createArtifacts(opts) {
  opts = opts || {};
  var log = typeof opts.log === 'function' ? opts.log : function () {};
  var getUserData = typeof opts.getUserData === 'function'
    ? opts.getUserData
    : function () { return process.cwd(); };
  var cfgName = opts.cfgName || 'dn-artifacts.json';
  var rootCache = null;

  function cfgFile() { return path.join(getUserData(), cfgName); }

  function getRoot() {
    if (rootCache) return rootCache;
    var cfg = _readJson(cfgFile(), null);
    if (cfg && typeof cfg.root === 'string' && cfg.root) {
      rootCache = cfg.root;
      return rootCache;
    }
    rootCache = path.join(getUserData(), 'DaNiuAI', 'artifacts');
    return rootCache;
  }

  function setRoot(p) {
    var v = String(p == null ? '' : p).trim();
    if (!v) return { ok: false, error: 'empty' };
    try {
      _ensureDir(v);
      _writeJsonAtomic(cfgFile(), { root: v });
      rootCache = v;
      log('INFO', '[dn-artifacts] root 已改为 ' + v);
      return { ok: true, root: v };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function subsysDir(subsys) { return path.join(getRoot(), _safeId(subsys)); }
  function dateDir(subsys, date) { return path.join(subsysDir(subsys), _safeId(date)); }

  // ---- 落盘一个产物（核心） ----
  function put(payload) {
    payload = payload || {};
    var subsys = _safeId(payload.subsys || 'common');
    var tool = _safeId(payload.tool || 'tool');
    var ext = String(payload.ext == null ? 'bin' : payload.ext).replace(/^\./, '').toLowerCase() || 'bin';
    var date = _safeId(payload.date || _today());
    var dir = dateDir(subsys, date);

    var buf;
    try {
      if (payload.dataB64 != null) buf = Buffer.from(String(payload.dataB64), 'base64');
      else if (payload.text != null) buf = Buffer.from(String(payload.text), 'utf8');
      else if (payload.srcPath) {
        var roots = Array.isArray(opts.importRoots) ? opts.importRoots.slice() : [];
        _ensureDir(getRoot());
        roots.push(getRoot());
        roots = roots.map(function (p) { return fs.realpathSync(path.resolve(String(p))); });
        buf = _readImport(payload.srcPath, roots);
      }
      else return { ok: false, error: 'no-data' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }

    var dir;
    try {
      _ensureDir(getRoot());
      dir = _artifactDir(getRoot(), dateDir(subsys, date));
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }

    var name = payload.name
      ? _safeName(payload.name)
      : (tool + '_' + _hhmmss() + '_' + _nextSeq(dir, tool) + '.' + ext);
    var abs = path.join(dir, name);

    // 原子写产物：不静默覆盖同名文件或链接，也不写到产物根目录之外。
    var tmp = path.join(dir, '.' + process.pid + '-' + Date.now() + '.tmp');
    try {
      if (fs.existsSync(abs)) throw new Error('同名产物已存在，拒绝覆盖：' + name);
      if (!_samePath(fs.realpathSync(dir), dir)) throw new Error('产物目录在落盘前发生变化，已拒绝');
      var fd = fs.openSync(tmp, 'wx');
      try { fs.writeFileSync(fd, buf); } finally { fs.closeSync(fd); }
      fs.linkSync(tmp, abs);
      fs.unlinkSync(tmp);
      if (!_inside(fs.realpathSync(getRoot()), fs.realpathSync(abs))) throw new Error('产物真实目标越界，已拒绝');
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      return { ok: false, error: String((e && e.message) || e) };
    }

    var md5 = _md5(buf);
    var createdAt = new Date().toISOString();

    // sidecar（provenance）
    var metaName = name + '.meta.json';
    _writeJsonAtomic(path.join(dir, metaName), {
      tool: tool,
      toolVersion: String(payload.toolVersion || ''),
      subsys: subsys,
      inputDigest: String(payload.inputDigest || ''),
      params: payload.params && typeof payload.params === 'object' ? payload.params : {},
      modelPool: String(payload.modelPool || ''),
      cacheToken: String(payload.cacheToken || ''),
      reproducible: !!payload.reproducible
    });

    // 当日清单 _manifest.json（原子更新）
    var man = _readJson(path.join(dir, '_manifest.json'), null);
    if (!man || typeof man !== 'object' || !Array.isArray(man.artifacts)) {
      man = {
        schemaVersion: SCHEMA_VERSION, subsys: subsys, date: date,
        generatedAt: createdAt, shellBuild: String(payload.shellBuild || ''),
        count: 0, artifacts: []
      };
    }
    man.generatedAt = createdAt;
    if (payload.shellBuild) man.shellBuild = String(payload.shellBuild);
    // 同名覆盖：先移除旧条目再追加（保证唯一）
    man.artifacts = man.artifacts.filter(function (a) { return a && a.name !== name; });
    man.artifacts.push({
      name: name, ext: ext, size: buf.length, md5: md5, tool: tool,
      createdAt: createdAt, source: String(payload.source || 'client'), meta: metaName
    });
    man.count = man.artifacts.length;
    _writeJsonAtomic(path.join(dir, '_manifest.json'), man);

    rebuildIndex();

    log('INFO', '[dn-artifacts] put ' + subsys + '/' + date + '/' + name + ' (' + buf.length + 'B)');
    return {
      ok: true, subsys: subsys, date: date, name: name, ext: ext,
      size: buf.length, md5: md5, abs: abs, meta: path.join(dir, metaName)
    };
  }

  // ---- 重建顶层索引 _index/index.json ----
  function rebuildIndex() {
    var root = getRoot();
    _ensureDir(root);
    var subs = [];
    try {
      fs.readdirSync(root, { withFileTypes: true }).forEach(function (d) {
        if (!d.isDirectory() || d.name === '_index') return;
        var sd = path.join(root, d.name);
        var dates = [];
        var cnt = 0;
        try {
          fs.readdirSync(sd, { withFileTypes: true }).forEach(function (dd) {
            if (!dd.isDirectory()) return;
            var man = _readJson(path.join(sd, dd.name, '_manifest.json'), null);
            var c = man && Array.isArray(man.artifacts) ? man.artifacts.length : 0;
            cnt += c;
            dates.push({ date: dd.name, count: c, manifest: d.name + '/' + dd.name + '/_manifest.json' });
          });
        } catch (e) { /* 忽略 */ }
        dates.sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
        subs.push({ id: d.name, dates: dates, artifactCount: cnt });
      });
    } catch (e) { /* 忽略 */ }
    subs.sort(function (a, b) { return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0); });
    var idx = {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      root: root,
      subsystems: subs,
      totals: {
        subsystems: subs.length,
        artifacts: subs.reduce(function (s, x) { return s + x.artifactCount; }, 0)
      }
    };
    _ensureDir(path.join(root, '_index'));
    _writeJsonAtomic(path.join(root, '_index', 'index.json'), idx);
    return { ok: true, index: idx };
  }

  // ---- 查询 ----
  function list(q) {
    q = q || {};
    if (!q.subsys) return rebuildIndex();
    var date = _safeId(q.date || _today());
    var man = _readJson(path.join(dateDir(q.subsys, date), '_manifest.json'), null);
    return { ok: true, subsys: _safeId(q.subsys), date: date, manifest: man };
  }

  function index() {
    var p = path.join(getRoot(), '_index', 'index.json');
    var idx = _readJson(p, null);
    if (!idx) return rebuildIndex();
    return { ok: true, index: idx };
  }

  // ---- 读出产物内容（base64）----
  function read(q) {
    q = q || {};
    var abs = path.join(dateDir(q.subsys, _safeId(q.date)), _safeName(q.name));
    try {
      abs = fs.realpathSync(abs);
      if (!_inside(fs.realpathSync(getRoot()), abs) || path.basename(abs) === '_manifest.json'
        || abs.slice(-10) === '.meta.json' || path.basename(abs).indexOf('.tmp-') >= 0) {
        throw new Error('该路径不是可读取的已登记产物');
      }
      var man = _readJson(path.join(path.dirname(abs), '_manifest.json'), null);
      var registered = !!(man && Array.isArray(man.artifacts) && man.artifacts.some(function (a) { return a && a.name === path.basename(abs); }));
      if (!registered) throw new Error('该文件未登记为产物，拒绝读取');
      var buf = fs.readFileSync(abs);
      return { ok: true, abs: abs, name: _safeName(q.name), size: buf.length, md5: _md5(buf), dataB64: buf.toString('base64') };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  // ---- 解析产物绝对路径（供主进程 shell.showItemInFolder）----
  function resolvePath(q) {
    q = q || {};
    return path.join(dateDir(q.subsys, _safeId(q.date)), _safeName(q.name));
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    getRoot: getRoot,
    setRoot: setRoot,
    rootInfo: function () { return { ok: true, root: getRoot() }; },
    put: put,
    list: list,
    index: index,
    read: read,
    resolvePath: resolvePath,
    rebuildIndex: rebuildIndex
  };
}

module.exports = { createArtifacts: createArtifacts, SCHEMA_VERSION: SCHEMA_VERSION };
