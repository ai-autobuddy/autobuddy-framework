// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// AutoBuddy MCP 授权（· P25 二档 · 2026-11-02）
// ─────────────────────────────────────────────────────────────────────────────
// 要解决的问题：
//   客户填了一个真 MCP 端点后，端点回 401 —— 旧代码直接把「MCP HTTP 401」当普通错误吐给客户，
//   客户唯一能做的事是去服务商后台手工找令牌、再来粘贴。这不是「接入」，是让人自己想办法。
//
// 本模块要做的事（就是客户说的「手动同意授权才是交互式的最好方式」）：
//   客户点「一键授权」→ 弹出**服务商自己的**同意页 → 客户手动点同意 → 凭证自动回到本机 →
//   加密落盘 → 自动重连成功。
//
// 铁律一：**不预置任何供应商端点。**
//   一切地址都是「端点自己告诉我们的」：401 响应头里的 resource_metadata、标准 well-known 路径。
//   我们不认识任何厂商，也不写任何厂商域名。客户填谁，就连谁。
//
// 铁律二：**不猜、不伪造成**。
//   发现不到元数据、注册被拒、客户没同意、回调超时 —— 一律如实报原因，绝不假装授权成功。
//
// 铁律三：**零第三方依赖**，只用 Node 内置（fetch / http / crypto）。
//
// 依据的公开规范（都是标准，不是某家的私有协议）：
//   ▪ RFC 9728  OAuth 2.0 Protected Resource Metadata（受保护资源怎么告诉我们授权服务器是谁）
//   ▪ RFC 8414  OAuth 2.0 Authorization Server Metadata
//   ▪ RFC 7591  OAuth 2.0 Dynamic Client Registration（客户机上没有预注册的 client_id，现注册）
//   ▪ RFC 7636  PKCE（public client 必须用，防授权码被截）
//   ▪ RFC 8252  OAuth 2.0 for Native Apps（回环重定向 127.0.0.1:<任意端口>）
//   ▪ RFC 8707  Resource Indicators（audience 绑定到具体 MCP 端点，防令牌被挪用到别处）
// ─────────────────────────────────────────────────────────────────────────────

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

const AUTH_TIMEOUT_MS = 5 * 60 * 1000;     // 等客户点「同意」的上限：5 分钟
const HTTP_TIMEOUT_MS = 15000;             // 元数据/注册/换票这类请求的超时
const STATE_TTL_MS = 6 * 60 * 1000;        // 授权态在内存里留 6 分钟（含 5 分钟等待 + 1 分钟收尾）
const CLIENT_NAME = 'AutoBuddy';

// （P25 二期）：本机回环端口固定在这一段里挑。
//   为什么必须固定：注册时登记的 redirect_uri 是逐字比对的，端口一变就得重新注册。
//   为什么是这一段：17321 起，避开了常用端口，也不在系统临时端口段里（不跟别的程序抢）。
const LOOPBACK_PORT_BASE = 17321;
const LOOPBACK_PORT_COUNT = 30;

// ---------- 小工具 ----------
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomToken(bytes) {
  return b64url(crypto.randomBytes(bytes || 32));
}

// 只允许 http/https，且拒绝内网明文之外的奇怪协议；这里是「发现」阶段的输入校验
function ensureHttpUrl(u, what) {
  let pu = null;
  try { pu = new URL(String(u || '').trim()); } catch (_) { throw new Error(what + ' 不是合法 URL：' + u); }
  if (pu.protocol !== 'http:' && pu.protocol !== 'https:') throw new Error(what + ' 只支持 http/https，当前 ' + pu.protocol);
  return pu;
}

// ---------- 出站地址闸（SSRF） ----------
// 为什么要有：这一路的 URL 有三个来自**外部响应**，不是客户填的 ——
//   ① 401 的 WWW-Authenticate 里的 resource_metadata（RFC 9728）
//   ② 元数据里的 authorization_servers
//   ③ 元数据里的 token_endpoint / registration_endpoint
// 外部响应可被任意第三方伪造，任其取什么地址就去 fetch，等于把本机变成内网探针：
//   http://127.0.0.1:6379 / http://169.254.169.254/latest/meta-data / http://192.168.x.x …
// 口径：**只拦「本机 + 私网 + 链路本地 + 云元数据」，公网照常**。
//   刻意不拦 localhost 的全部用法——客户自建的 MCP 服务就在本机，那是正当用途；
//   但「外部响应把本机地址塞进来」这种才拦，所以拦点放在「外部来源的 URL」上（见 ensureExternalUrl）。
function isPrivateHost(hostRaw) {
  const h = String(hostRaw || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h === 'localhost.localdomain') return true;
  // IPv4
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = Number(m[1]); const b = Number(m[2]);
    if (a === 0 || a === 10 || a === 127) return true;                  // 本网络 / 环回
    if (a === 169 && b === 254) return true;                            // 链路本地（含 169.254.169.254 云元数据）
    if (a === 172 && b >= 16 && b <= 31) return true;                   // 私网 B
    if (a === 192 && b === 168) return true;                            // 私网 C
    if (a === 100 && b >= 64 && b <= 127) return true;                  // CGNAT
    if (a >= 224) return true;                                          // 组播 / 保留
    return false;
  }
  // IPv6
  if (h === '::' || h === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;                        // ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;                        // 链路本地 fe80::/10
  // IPv4 映射地址 ::ffff:127.0.0.1 —— WHATWG URL 会把它规范化成 ::
  //   ⇒ 可能见到两种写法：::ffff:7f00:1（十六进制）与 ::ffff:127.0.0.1（点分）。都要还原再判。
  if (h.startsWith('::ffff:')) {
    const rest = h.slice(7);
    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(rest)) return isPrivateHost(rest);
    const hm = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hm) {
      const hi = parseInt(hm[1], 16);
      const lo = parseInt(hm[2], 16);
      const v4 = [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.');
      return isPrivateHost(v4);
    }
    return true;   // 认不出的映射形式，按危险处理
  }
  // 云元数据常用别名
  if (h === 'metadata.google.internal' || h === 'metadata') return true;
  return false;
}

/**
 * 外部来源的 URL 闸：http/https ＋ 主机不得落在私网。
 * @param {string} u
 * @param {string} what 报错时的中文名（「元数据地址」「授权服务器地址」…）
 */
function ensureExternalUrl(u, what) {
  const pu = ensureHttpUrl(u, what);
  if (isPrivateHost(pu.hostname)) {
    const e = new Error(what + '指向本机或内网地址（' + pu.hostname + '），已拒绝访问。'
      + '这个地址通常来自外部响应，自动跟随会把本机变成内网探针；如确需连接本机服务，请直接填端点地址。');
    e.code = 'EXTERNAL_URL_PRIVATE';
    throw e;
  }
  return pu;
}

/** fetchJson 的出站前置：所有走这一层的请求都过一遍地址闸（只拦私网，不区分来源） */
function assertFetchable(url) {
  const pu = ensureHttpUrl(url, '请求地址');
  if (isPrivateHost(pu.hostname)) {
    const e = new Error('拒绝访问本机 / 内网地址：' + pu.hostname);
    e.code = 'EXTERNAL_URL_PRIVATE';
    throw e;
  }
  return pu;
}

async function fetchJson(url, opts) {
  const o = opts || {};
  // 出站地址闸：本机 / 私网 / 链路本地 / 云元数据一律不碰（SSRF）
  if (o.allowPrivate !== true) assertFetchable(url);
  const ac = (typeof AbortController === 'function') ? new AbortController() : null;
  const timer = setTimeout(() => { try { if (ac) ac.abort(); } catch (_) {} }, o.timeoutMs || HTTP_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: o.method || 'GET',
      headers: o.headers || { 'Accept': 'application/json' },
      body: o.body,
      signal: ac ? ac.signal : undefined,
      redirect: 'follow',
    });
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) {}
    return { status: r.status, ok: r.ok, headers: r.headers, text: text, json: json };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- WWW-Authenticate 解析 ----------
// 形如：Bearer realm="mcp", resource_metadata="https://host/.well-known/oauth-protected-resource", scope="read write"
function parseWwwAuthenticate(headerValue) {
  const out = { scheme: '', params: {}, raw: String(headerValue || '') };
  const s = String(headerValue || '').trim();
  if (!s) return out;
  const sp = s.indexOf(' ');
  out.scheme = (sp > 0 ? s.slice(0, sp) : s).toLowerCase();
  if (sp < 0) return out;
  const rest = s.slice(sp + 1);
  // key=value 或 key="value"；值里允许逗号（用引号包住）
  const re = /([A-Za-z0-9_.-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
  let m;
  while ((m = re.exec(rest))) {
    const k = m[1].toLowerCase();
    const v = (m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3]);
    out.params[k] = v;
  }
  return out;
}

// ---------- 授权凭证加密存储（AES-256-GCM）----------
class TokenStore {
  constructor(dataDir, log) {
    this.dir = dataDir || process.cwd();
    this.file = path.join(this.dir, 'mcp-oauth-tokens.json');
    this.keyFile = path.join(this.dir, '.mcp-oauth.key');
    this.log = log || function () {};
    this._key = null;
  }

  // 密钥只在本机生成一次；权限 0600（非 Windows）
  _getKey() {
    if (this._key) return this._key;
    try {
      if (fs.existsSync(this.keyFile)) {
        const b = fs.readFileSync(this.keyFile);
        if (b.length === 32) { this._key = b; return b; }
      }
    } catch (_) {}
    const k = crypto.randomBytes(32);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.keyFile, k);
      try { if (process.platform !== 'win32') fs.chmodSync(this.keyFile, 0o600); } catch (_) {}
    } catch (e) {
      this.log('授权密钥落盘失败（凭证将仅存内存）:', e && e.message);
    }
    this._key = k;
    return k;
  }

  _encrypt(obj) {
    const key = this._getKey();
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]);
    return 'v1:' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + data.toString('base64');
  }

  _decrypt(blob) {
    const s = String(blob || '');
    if (!s.startsWith('v1:')) return null;
    const p = s.split(':');
    if (p.length !== 4) return null;
    const key = this._getKey();
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(p[1], 'base64'));
    d.setAuthTag(Buffer.from(p[2], 'base64'));
    const out = Buffer.concat([d.update(Buffer.from(p[3], 'base64')), d.final()]);
    return JSON.parse(out.toString('utf8'));
  }

  readAll() {
    try {
      if (!fs.existsSync(this.file)) return { version: 1, servers: {}, clients: {} };
      const raw = fs.readFileSync(this.file, 'utf8');
      const j = JSON.parse(raw);
      const blob = j && j.blob;
      const plain = blob ? this._decrypt(blob) : null;
      if (!plain || typeof plain !== 'object') return { version: 1, servers: {}, clients: {} };
      if (!plain.servers || typeof plain.servers !== 'object') plain.servers = {};
      // clients 区存「已经跟某家授权服务器注册过的身份」。
      //   为什么值得单独存：RFC 7591 注册出来的 client_id 是永久的，但登记的 redirect_uri
      //   是逐字比对的 —— 只要回调端口不变，这一个身份就能一直用，客户不会再被拉去同意页。
      if (!plain.clients || typeof plain.clients !== 'object') plain.clients = {};
      return plain;
    } catch (e) {
      this.log('授权凭证读取失败（按未授权处理）:', e && e.message);
      return { version: 1, servers: {}, clients: {} };
    }
  }

  writeAll(plain) {
    const out = {
      version: 1,
      _note: 'AutoBuddy MCP 授权凭证（AES-256-GCM 密文，密钥与本文件同目录的 .mcp-oauth.key）。'
        + '删掉本文件即等于全部撤销授权；重装客户端会生成新密钥，旧密文自然失效。',
      blob: this._encrypt(Object.assign({ version: 1, servers: {}, clients: {} }, plain || {})),
    };
    const tmp = this.file + '.tmp-' + process.pid;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
    try { if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600); } catch (_) {}
    fs.renameSync(tmp, this.file);
    return true;
  }

  get(serverId) { return this.readAll().servers[String(serverId)] || null; }
  set(serverId, entry) {
    const all = this.readAll();
    all.servers[String(serverId)] = entry;
    this.writeAll(all);
    return entry;
  }
  del(serverId) {
    const all = this.readAll();
    const had = !!all.servers[String(serverId)];
    delete all.servers[String(serverId)];
    this.writeAll(all);
    return had;
  }
  list() {
    const all = this.readAll();
    const now = Date.now();
    return Object.keys(all.servers).map((k) => {
      const e = all.servers[k] || {};
      const exp = Number(e.expiresAt) || 0;
      // 把「还有多久过期」「是不是要重新同意」直接报给界面 ——
      //   客户不该因为令牌悄悄过期而只看到一句「连接失败」。
      const leftMs = exp ? (exp - now) : 0;
      return {
        serverId: k,
        serverUrl: e.serverUrl || '',
        scope: e.scope || '',
        expiresAt: exp,
        expiresInSec: exp ? Math.round(leftMs / 1000) : 0,   // 负数＝已过期
        expired: !!(exp && leftMs <= 0),
        hasRefresh: !!e.refreshToken,
        autoRenew: !!(e.refreshToken && e.tokenEndpoint && e.clientId),
        reauthRequired: !!e.reauthRequired,
        reauthReason: e.reauthReason || '',
        sharedFrom: e.sharedFrom || '',      // 批量搭车来的：令牌原本是给谁签的
        savedAt: e.savedAt || 0,
      };
    });
  }

  // ---------- 已注册的客户端身份（按授权服务器地址索引）----------
  // 一个授权服务器只注册一次；之后所有端点共用这个身份，客户不再被反复拉去同意页。
  getClient(asUrl) {
    const k = String(asUrl || '').trim();
    if (!k) return null;
    return this.readAll().clients[k] || null;
  }
  setClient(asUrl, rec) {
    const k = String(asUrl || '').trim();
    if (!k) return null;
    const all = this.readAll();
    all.clients[k] = Object.assign({ savedAt: Date.now() }, rec || {});
    this.writeAll(all);
    return all.clients[k];
  }
  delClient(asUrl) {
    const k = String(asUrl || '').trim();
    if (!k) return false;
    const all = this.readAll();
    const had = !!all.clients[k];
    delete all.clients[k];
    this.writeAll(all);
    return had;
  }
  listClients() {
    const all = this.readAll();
    return Object.keys(all.clients).map((k) => {
      const c = all.clients[k] || {};
      return {
        authorizationServer: k,
        clientId: String(c.clientId || ''),
        redirectUri: String(c.redirectUri || ''),
        registeredAt: c.registeredAt || 0,
      };
    });
  }
}

// ---------- 回调端口挑选 ----------
// 为什么要费这个劲而不是每次让系统随便给一个端口：
//   授权服务商登记的 redirect_uri 是**逐字比对**的（含端口）。端口一变，上一次注册的身份
//   立刻作废，只能重新注册 —— 客户就会被重新拉去同意页，而且服务商那边堆一地垃圾客户端。
//   把端口尽量固定在同一个，注册身份就能一直用下去。
function portOfRedirect(redirectUri) {
  const m = /^(?:http|https):\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\//i.exec(String(redirectUri || ''));
  const p = m ? Number(m[1]) : 0;
  return (p > 0 && p < 65536) ? p : 0;
}

// 探一个端口在不在：能 listen 上就是空的（立刻关掉，只探不占）
function isPortFree(port) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    let done = false;
    const s = net.createServer();
    const finish = (v) => { if (done) return; done = true; try { s.close(); } catch (_) {} resolve(v); };
    s.once('error', () => finish(false));
    s.once('listening', () => finish(true));
    try { s.listen(port, '127.0.0.1'); } catch (_) { finish(false); }
    setTimeout(() => finish(false), 400);
  });
}

// 优先用上次那个端口（能复用注册）；占用了就往后找第一个空的；全被占就交回 0（系统分配）
async function pickLoopbackPort(preferPort) {
  if (preferPort && await isPortFree(preferPort)) return { port: preferPort, preferred: true };
  for (let i = 0; i < LOOPBACK_PORT_COUNT; i++) {
    const p = LOOPBACK_PORT_BASE + i;
    if (await isPortFree(p)) return { port: p, preferred: false };
  }
  return { port: 0, preferred: false };
}

// ---------- 本机回环回调服务器（RFC 8252 §7.3）----------
// 只监听 127.0.0.1、端口由系统分配（0），路径固定 /callback。
// 收到 code 立刻回一个「可以关掉这个页面了」的自包含 HTML，不依赖任何外部资源。
function startLoopback(opts) {
  const o = opts || {};
  const expectedState = String(o.state || '');
  return new Promise((resolve, reject) => {
    let settled = false;
    let onCode = null;
    // （P25 二期）：允许指定端口。指定端口是「复用上次注册」的前提 ——
    //   RFC 7591 注册时登记的 redirect_uri 是逐字比对的，端口一变就必须重新注册，
    //   反复注册会在服务商那边堆出一堆垃圾客户端，有的服务商还会限流。
    const wantedPort = Number(o.port) || 0;
    let fellBack = false;

    // 修的真实缺陷：server.close() 只停止「接受新连接」，已经建立的 keep-alive
    //   连接还会留着。由于我们把回调端口固定了下来，下一次授权复用同一端口时，
    //   客户端很可能把请求塞进那条仍属「上一次」的连接 ⇒ 被上一轮的 state 校验挡住。
    //   表现就是「第一次授权好好的，第二次一直等你同意」。必须连连接一起断。
    const shutdown = () => {
      try { server.close(); } catch (_) {}
      try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) {}
      try { if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections(); } catch (_) {}
    };

    const page = (title, body) => '<!doctype html><meta charset="utf-8"><title>' + title + '</title>'
      + '<style>body{font:15px/1.7 -apple-system,"Segoe UI",system-ui,sans-serif;max-width:520px;margin:14vh auto;padding:0 24px;color:#1f2430}'
      + 'h1{font-size:19px;margin:0 0 10px}b{color:#0f766e}code{background:#f3f4f6;padding:1px 5px;border-radius:4px;font-size:13px}'
      + '.m{color:#6b7280;font-size:13.5px;margin-top:18px}</style>'
      + '<h1>' + title + '</h1>' + body;

    const server = http.createServer((req, res) => {
      let pu = null;
      try { pu = new URL(req.url, 'http://127.0.0.1'); } catch (_) { pu = null; }
      if (!pu || pu.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'close' });
        return res.end('not found');
      }
      const q = pu.searchParams;
      const err = q.get('error');
      const state = q.get('state') || '';
      // state 必须完全一致：不一致说明这个回调不是本次发起的（或被人塞了别人的码）
      if (expectedState && state !== expectedState) {
        if (typeof o.log === 'function') {
          o.log('回调 state 不匹配（期望 ' + expectedState.slice(0, 8) + '… 实际 ' + String(state || '(空)').slice(0, 8)
            + '…，端口 ' + (server.address() && server.address().port) + '）');
        }
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        return res.end(page('授权未完成', '<p>回调里的 <code>state</code> 与本次授权不一致，已拒绝。</p>'
          + '<p class="m">这是安全校验：防止有人把别人的授权码塞进来。请回到 AutoBuddy 重新点一次「一键授权」。</p>'));
      }
      if (err) {
        const desc = q.get('error_description') || '';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        res.end(page('授权未完成', '<p>服务商返回：<b>' + escapeHtml(err) + '</b>'
          + (desc ? '（' + escapeHtml(desc) + '）' : '') + '</p>'
          + '<p class="m">这个页面可以关掉了，回到 AutoBuddy 看具体原因。</p>'));
        finish(new Error('授权被拒绝或失败：' + err + (desc ? ' — ' + desc : '')));
        return;
      }
      const code = q.get('code') || '';
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
        res.end(page('授权未完成', '<p>回调里没有授权码。</p>'));
        finish(new Error('回调缺少 code'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Connection': 'close' });
      res.end(page('授权已完成 ✅', '<p>已经拿到授权，正在回到 AutoBuddy 自动连接…</p>'
        + '<p class="m">这个页面可以关掉了。若 AutoBuddy 里仍显示失败，请看它给出的原因。</p>'));
      finish(null, code);
    });

    function finish(err, code) {
      if (settled) return;
      settled = true;
      const p = { err: err || null, code: code || '' };
      if (onCode) onCode(p);
      else pendingResult = p;
    }
    let pendingResult = null;

    server.on('error', (e) => {
      if (settled) return;
      // 指定端口起不来（多半被别的程序占了）⇒ 立刻退回系统随机端口。
      //   端口被占是客户机器上的家务事，不该让他卡在这里 —— 回退后只是这次要重新注册。
      if (wantedPort && !fellBack) {
        fellBack = true;
        try { server.listen(0, '127.0.0.1', onListening); return; } catch (_) {}
      }
      settled = true;
      setTimeout(shutdown, 30);
      reject(new Error('本机回调端口启动失败：' + (e && e.message)));
    });

    const onListening = () => {
      const addr = server.address();
      const port = (addr && addr.port) || 0;
      resolve({
        port: port,
        redirectUri: 'http://127.0.0.1:' + port + '/callback',
        // 等回调：超时就把服务器关掉，绝不留一个端口挂在那里
        waitForCode: (timeoutMs) => new Promise((res2, rej2) => {
          const tmo = Math.max(1000, Number(timeoutMs) || AUTH_TIMEOUT_MS);
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            setTimeout(shutdown, 30);
            rej2(new Error('等待授权超时（' + Math.round(tmo / 1000) + ' 秒内没有完成同意）。可以再点一次「一键授权」。'));
          }, tmo);
          const done = (p) => {
            clearTimeout(timer);
            setTimeout(shutdown, 30);
            if (p.err) rej2(p.err); else res2(p.code);
          };
          if (pendingResult) return done(pendingResult);
          onCode = done;
        }),
        close: () => { setTimeout(shutdown, 30); },
      });
    };

    server.listen(wantedPort, '127.0.0.1', onListening);
  });
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------- 元数据发现 ----------
// 顺序：① 401 头里明确给的 resource_metadata 优先（最准）
//      ② 否则按 RFC 9728 试标准路径（先按端点全路径、再按源站根）
async function discoverProtectedResource(serverUrl, wwwAuthHeader, log) {
  const L = log || function () {};
  const wa = parseWwwAuthenticate(wwwAuthHeader);
  const given = wa.params.resource_metadata || wa.params.resource_metadata_uri || '';
  const pu = ensureHttpUrl(serverUrl, 'MCP 端点地址');
  const cands = [];
  // ① 来自 WWW-Authenticate 头 —— **外部来源**，必须过私网闸；不合格就跳过（不能让它把整轮发现带崩）
  if (given) {
    try { cands.push(ensureExternalUrl(String(given), '元数据地址（来自 401 响应）').href); }
    catch (e) { L('401 头里的 resource_metadata 被拒：' + (e && e.message)); }
  }
  // ② RFC 9728 标准路径 —— 由**客户填的端点**推导，来源可信，放行（含本机自建服务）
  const origin = pu.origin;
  const pathPart = pu.pathname.replace(/\/+$/, '');
  // RFC 9728 §3：well-known 插在路径**前面**（/.well-known/oauth-protected-resource/<path>）
  if (pathPart) cands.push(origin + '/.well-known/oauth-protected-resource' + pathPart);
  cands.push(origin + '/.well-known/oauth-protected-resource');
  if (pathPart) cands.push(origin + pathPart + '/.well-known/oauth-protected-resource');

  const seen = new Set();
  for (const c of cands) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    try {
      // 外部来源（元数据 body）推出来的地址 → 过私网闸
      const r = await fetchJson(ensureExternalUrl(c, '受保护资源元数据地址').href);
      if (r.ok && r.json && typeof r.json === 'object') {
        const as = r.json.authorization_servers || r.json.authorization_server;
        const list = Array.isArray(as) ? as.filter((x) => typeof x === 'string' && x) : (as ? [String(as)] : []);
        if (list.length) {
          // authorization_servers 也是外部给的 ⇒ 逐个过闸，只留公网地址
          const safeList = [];
          for (const item of list) {
            try { safeList.push(ensureExternalUrl(item, '授权服务器地址').href); }
            catch (e) { L('元数据里给的授权服务器地址被拒：' + (e && e.message)); }
          }
          if (!safeList.length) continue;   // 全是私网 ⇒ 这批作废，继续看下一个候选
          return {
            source: c,
            authorizationServers: safeList,
            scopesSupported: Array.isArray(r.json.scopes_supported) ? r.json.scopes_supported : [],
            resource: String(r.json.resource || serverUrl),
            raw: r.json,
          };
        }
      }
    } catch (e) { L('受保护资源元数据探测失败 ' + c + '：' + (e && e.message)); }
  }
  // 全失败：不做「猜一个授权服务器」这种事 —— 猜错就是把客户送去错误的站
  throw new Error('这个端点没有公布授权服务器信息（标准路径 /.well-known/oauth-protected-resource 返回不到有效内容）。'
    + '可能它不支持自动授权，需要去服务商后台拿令牌后粘贴。');
}

async function discoverAuthServer(asUrl, log) {
  const L = log || function () {};
  // 上游已过私网闸；这里再兜一次（本函数也可能被别的路径直接调用）
  const pu = ensureExternalUrl(asUrl, '授权服务器地址');
  const base = pu.origin;
  const root = pu.pathname.replace(/\/+$/, '');
  const cands = [
    base + '/.well-known/oauth-authorization-server' + (root || ''),
    base + (root || '') + '/.well-known/oauth-authorization-server',
    base + (root || '') + '/.well-known/openid-configuration',
    base + '/.well-known/openid-configuration',
  ];
  const seen = new Set();
  for (const c of cands) {
    if (seen.has(c)) continue;
    seen.add(c);
    try {
      // 候选地址拼自 origin（可信），但为稳妥仍过公网闸
      const r = await fetchJson(ensureExternalUrl(c, '授权服务器元数据地址').href);
      if (r.ok && r.json && r.json.authorization_endpoint && r.json.token_endpoint) {
        // 端点地址同样来自外部响应 ⇒ 过闸；有任何一个落到私网就整份作废
        try {
          ensureExternalUrl(r.json.authorization_endpoint, '授权端点');
          ensureExternalUrl(r.json.token_endpoint, '令牌端点');
          if (r.json.registration_endpoint) ensureExternalUrl(r.json.registration_endpoint, '注册端点');
        } catch (e) {
          L('授权服务器元数据里的端点被拒（' + c + '）：' + (e && e.message));
          continue;
        }
        return Object.assign({ _source: c }, r.json);
      }
    } catch (e) { L('授权服务器元数据探测失败 ' + c + '：' + (e && e.message)); }
  }
  throw new Error('授权服务器的元数据取不到（缺少 authorization_endpoint / token_endpoint）。');
}

// ---------- 动态客户端注册（RFC 7591）----------
async function registerClient(meta, redirectUri, log) {
  const L = log || function () {};
  const ep = meta.registration_endpoint;
  if (!ep) {
    // 没有注册端点：规范上允许用固定的公共 client_id，但客户机上没有 ⇒ 只能如实说
    throw new Error('该授权服务器不支持自动注册客户端（没有 registration_endpoint），'
      + '需要在服务商后台登记 client_id 后手工填。');
  }
  const body = {
    client_name: CLIENT_NAME,
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',        // public client（客户机不放 secret）
    application_type: 'native',
  };
  const r = await fetchJson(ep, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok || !r.json || !r.json.client_id) {
    const msg = (r.json && (r.json.error_description || r.json.error)) || (r.text || '').slice(0, 200);
    throw new Error('自动注册客户端失败（HTTP ' + r.status + '）：' + msg);
  }
  L('动态注册成功 client_id=' + String(r.json.client_id).slice(0, 12) + '…');
  return r.json;
}

function makePkce() {
  const verifier = randomToken(48);    // 64 字符，落在 43~128 规范区间
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier: verifier, challenge: challenge, method: 'S256' };
}

// ---------- 授权管理器 ----------
class McpAuthManager {
  constructor(opts) {
    const o = opts || {};
    this.dataDir = o.dataDir || process.cwd();
    this.log = typeof o.log === 'function' ? o.log : function () {};
    this.store = new TokenStore(this.dataDir, this.log);
    this.flows = new Map();     // state -> flow 记录
    this._sweepTimer = setInterval(() => this._sweep(), 60 * 1000);
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  _sweep() {
    const now = Date.now();
    for (const [k, f] of this.flows) {
      if (now - (f.createdAt || 0) > STATE_TTL_MS) {
        try { if (f.loop && f.status === 'pending') f.loop.close(); } catch (_) {}
        this.flows.delete(k);
      }
    }
  }

  // 启动一次授权：返回给前端的只有 authorizeUrl（前端负责用系统浏览器打开）
  async start(input) {
    const o = input || {};
    const serverUrl = String(o.serverUrl || '').trim();
    if (!serverUrl) throw new Error('缺少端点地址');
    ensureHttpUrl(serverUrl, 'MCP 端点地址');
    const serverId = String(o.serverId || '').trim() || 'srv';
    const scope = String(o.scope || '').trim();

    // ① 先探一次端点，拿到 401 头（有的端点只在真的请求时才回 resource_metadata）
    let wwwAuth = String(o.wwwAuthenticate || '');
    let status = 0;
    if (!wwwAuth) {
      try {
        const probe = await fetchJson(serverUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: CLIENT_NAME, version: '1' } } }),
        });
        status = probe.status;
        wwwAuth = (probe.headers && probe.headers.get && probe.headers.get('www-authenticate')) || '';
      } catch (e) {
        this.log('端点探测失败（继续按标准路径发现）:', e && e.message);
      }
    }

    // ② 发现受保护资源元数据 → 授权服务器
    const prm = await discoverProtectedResource(serverUrl, wwwAuth, this.log);
    const asUrl = prm.authorizationServers[0];
    const asMeta = await discoverAuthServer(asUrl, this.log);

    // ③ 起本机回调 —— 端口尽量沿用上次那个，这样能复用已注册的身份
    //   （顺序不能反：redirect_uri 要逐字一致，所以必须先定端口，再决定用旧身份还是新注册）
    const state = randomToken(24);
    const pkce = makePkce();
    const knownClient = this.store.getClient(asUrl);
    const preferPort = knownClient ? portOfRedirect(knownClient.redirectUri) : 0;
    const picked = await pickLoopbackPort(preferPort);
    const loop = await startLoopback({ state: state, port: picked.port, log: this.log });

    // ④ 客户端身份：能复用就复用，实在对不上才重新注册
    //   复用的条件只有一个 —— 登记的 redirect_uri 与这次实际用的一模一样（规范要求逐字一致）。
    let client = null;
    let clientReused = false;
    if (knownClient && knownClient.clientId && String(knownClient.redirectUri) === loop.redirectUri) {
      client = { client_id: knownClient.clientId, client_secret: knownClient.clientSecret || undefined };
      clientReused = true;
      this.log('复用已注册的客户端身份（' + asUrl + '，免去再同意一次）');
    } else {
      try {
        client = await registerClient(asMeta, loop.redirectUri, this.log);
      } catch (e) {
        try { loop.close(); } catch (_) {}
        throw e;
      }
      // 注册失败不写盘；成功才记，下次直接复用
      this.store.setClient(asUrl, {
        clientId: String(client.client_id),
        clientSecret: client.client_secret ? String(client.client_secret) : '',
        redirectUri: loop.redirectUri,
        registeredAt: Date.now(),
      });
    }

    // ⑤ 拼授权地址
    // 同一家授权服务器下的多个端点，可以在一次授权里一并申请（RFC 8707 允许多个 resource）。
    //   这样客户点一次同意，几个工具一起就绪，不用一个个点。
    //   安全兜底：万一服务商只认第一个 resource，其余那几条在真用的时候会 401 ——
    //   那时会被标成「需要授权」，界面上照样给一键授权按钮，不会闷声出错。
    const alsoUrls = [];
    if (Array.isArray(o.alsoUrls)) {
      for (const raw of o.alsoUrls.slice(0, 8)) {
        const u = String(raw || '').trim();
        if (!u || u === serverUrl) continue;
        try { ensureHttpUrl(u, '额外端点地址'); } catch (_) { continue; }
        if (alsoUrls.indexOf(u) < 0) alsoUrls.push(u);
      }
    }

    const scopes = scope || (Array.isArray(asMeta.scopes_supported) && asMeta.scopes_supported.length
      ? asMeta.scopes_supported.join(' ') : (prm.scopesSupported || []).join(' '));
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: String(client.client_id),
      redirect_uri: loop.redirectUri,
      state: state,
      code_challenge: pkce.challenge,
      code_challenge_method: pkce.method,
    });
    if (scopes) q.set('scope', scopes);
    // RFC 8707：把令牌绑到这个具体端点，防止别处拿来用
    q.set('resource', serverUrl);
    for (const u of alsoUrls) q.append('resource', u);
    const authorizeUrl = String(asMeta.authorization_endpoint)
      + (String(asMeta.authorization_endpoint).indexOf('?') >= 0 ? '&' : '?') + q.toString();

    const flow = {
      state: state,
      serverId: serverId,
      serverUrl: serverUrl,
      alsoUrls: alsoUrls,
      status: 'pending',
      createdAt: Date.now(),
      authorizeUrl: authorizeUrl,
      redirectUri: loop.redirectUri,
      error: '',
      loop: loop,
      pkce: pkce,
      client: client,
      clientReused: clientReused,
      asMeta: asMeta,
      asUrl: asUrl,
      scope: scopes,
      prmSource: prm.source,
    };
    this.flows.set(state, flow);

    // 后台等回调 → 换票 → 落盘；失败只记状态，不抛出（前端靠 status 轮询看结果）
    loop.waitForCode(AUTH_TIMEOUT_MS).then(async (code) => {
      try {
        const token = await this._exchange({
          tokenEndpoint: asMeta.token_endpoint,
          code: code,
          redirectUri: loop.redirectUri,
          clientId: String(client.client_id),
          clientSecret: client.client_secret ? String(client.client_secret) : '',
          verifier: pkce.verifier,
          resource: serverUrl,
        });
        const base = {
          tokenEndpoint: asMeta.token_endpoint,
          clientId: String(client.client_id),
          clientSecret: client.client_secret ? String(client.client_secret) : '',
          accessToken: token.access_token,
          refreshToken: token.refresh_token || '',
          tokenType: token.token_type || 'Bearer',
          scope: token.scope || scopes,
          expiresAt: token.expires_in ? (Date.now() + (Number(token.expires_in) * 1000)) : 0,
          savedAt: Date.now(),
          asUrl: asUrl,
          reauthRequired: false,
          reauthReason: '',
        };
        this.store.set(serverId, Object.assign({}, base, { serverUrl: serverUrl }));
        // 一次同意、多个端点一并就绪（主端点之外的那些记上「搭车来的」，出问题好定位）
        for (const u of alsoUrls) {
          const aliasId = String(o.aliasIds && o.aliasIds[u] ? o.aliasIds[u] : u).trim();
          if (!aliasId || aliasId === serverId) continue;
          this.store.set(aliasId, Object.assign({}, base, { serverUrl: u, sharedFrom: serverUrl }));
        }
        flow.status = 'done';
        flow.error = '';
        this.log('授权成功 ' + serverId + '（scope=' + (flow.scope || 'default') + '）'
          + (alsoUrls.length ? '，并一并接上 ' + alsoUrls.length + ' 个同源端点' : ''));
      } catch (e) {
        flow.status = 'error';
        flow.error = String((e && e.message) || e).slice(0, 300);
        this.log('换票失败 ' + serverId + '：' + flow.error);
      }
    }).catch((e) => {
      flow.status = 'error';
      flow.error = String((e && e.message) || e).slice(0, 300);
      this.log('授权未完成 ' + serverId + '：' + flow.error);
    });

    return {
      ok: true,
      state: state,
      serverId: serverId,
      authorizeUrl: authorizeUrl,
      redirectUri: loop.redirectUri,
      expiresInSec: Math.round(AUTH_TIMEOUT_MS / 1000),
      // 把「这次是不是复用老身份」如实报出来 ——
      //   复用了说明客户不用再点同意；没复用说明是第一次（或端口变了）。
      auth: {
        clientReused: clientReused,
        callbackPort: picked.port,
        portPreferred: picked.preferred,
        alsoUrls: alsoUrls,
      },
      discovered: {
        resourceMetadata: prm.source,
        authorizationServer: asUrl,
        authorizationEndpoint: String(asMeta.authorization_endpoint),
        tokenEndpoint: String(asMeta.token_endpoint),
        registrationEndpoint: String(asMeta.registration_endpoint || ''),
        scope: scopes,
        probeStatus: status,
      },
    };
  }

  async _exchange(p) {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: p.code,
      redirect_uri: p.redirectUri,
      client_id: p.clientId,
      code_verifier: p.verifier,
    });
    if (p.clientSecret) body.set('client_secret', p.clientSecret);
    if (p.resource) body.set('resource', p.resource);
    const r = await fetchJson(p.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
      body: body.toString(),
    });
    if (!r.ok || !r.json || !r.json.access_token) {
      const msg = (r.json && (r.json.error_description || r.json.error)) || (r.text || '').slice(0, 200);
      throw new Error('换取令牌失败（HTTP ' + r.status + '）：' + msg);
    }
    return r.json;
  }

  status(state) {
    const f = this.flows.get(String(state || ''));
    if (!f) return { ok: false, error: 'unknown_state', message: '这次授权已过期或不存在，请重新点「一键授权」。' };
    return {
      ok: true,
      state: f.state,
      serverId: f.serverId,
      serverUrl: f.serverUrl,
      alsoUrls: f.alsoUrls || [],
      clientReused: !!f.clientReused,
      status: f.status,          // pending / done / error
      error: f.error || '',
      authorizeUrl: f.authorizeUrl,
      redirectUri: f.redirectUri,
    };
  }

  cancel(state) {
    const f = this.flows.get(String(state || ''));
    if (!f) return { ok: false, error: 'unknown_state' };
    try { if (f.loop) f.loop.close(); } catch (_) {}
    f.status = 'error';
    f.error = '已取消';
    return { ok: true };
  }

  // hub 重连前调用：有凭证就给出可直接用的请求头（快过期则先刷新）
  async authHeaders(serverId) {
    const ent = this.store.get(serverId);
    if (!ent || !ent.accessToken) return null;
    // 已经判定「必须重新同意」的，就别再揣着死令牌去撞墙了 ——
    //   直接不给头，让上层按 401 走「需要授权」那条路，界面上会出现一键授权按钮。
    if (ent.reauthRequired) return null;
    let token = ent.accessToken;
    // 过期前 60 秒就提前刷：等到真过期再刷，客户正好撞上一次失败
    if (ent.expiresAt && Date.now() > (ent.expiresAt - 60000)) {
      if (ent.refreshToken && ent.tokenEndpoint && ent.clientId) {
        try {
          const body = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: ent.refreshToken,
            client_id: ent.clientId,
          });
          if (ent.clientSecret) body.set('client_secret', ent.clientSecret);
          if (ent.serverUrl) body.set('resource', ent.serverUrl);
          const r = await fetchJson(ent.tokenEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
            body: body.toString(),
          });
          if (r.ok && r.json && r.json.access_token) {
            token = r.json.access_token;
            this.store.set(serverId, Object.assign({}, ent, {
              accessToken: token,
              refreshToken: r.json.refresh_token || ent.refreshToken,
              expiresAt: r.json.expires_in ? (Date.now() + Number(r.json.expires_in) * 1000) : ent.expiresAt,
              savedAt: Date.now(),
              reauthRequired: false,
              reauthReason: '',
            }));
            this.log('授权令牌已刷新 ' + serverId);
          } else {
            // 分清两种失败 ——
            //   ▪ 服务商明确说这枚 refresh token 不能用了（invalid_grant 等）⇒ 真死了，要重新同意
            //   ▪ 其余（网络抖、5xx、限流）⇒ 只是这次没刷上，沿用旧令牌再试一次，别吓客户
            const code = String((r.json && r.json.error) || '').toLowerCase();
            const terminal = r.status === 400 || r.status === 401
              || code === 'invalid_grant' || code === 'invalid_client' || code === 'unauthorized_client';
            if (terminal) {
              this.store.set(serverId, Object.assign({}, ent, {
                reauthRequired: true,
                reauthReason: '服务商已作废这张授权（' + (code || ('HTTP ' + r.status)) + '）',
              }));
              this.log('授权已失效，需要客户重新同意 ' + serverId + '（' + (code || ('HTTP ' + r.status)) + '）');
              return null;
            }
            this.log('令牌刷新失败（沿用旧令牌试一次）' + serverId);
          }
        } catch (e) {
          this.log('令牌刷新异常（沿用旧令牌试一次）' + serverId + '：' + (e && e.message));
        }
      }
    }
    return { Authorization: (ent.tokenType || 'Bearer') + ' ' + token };
  }

  // 把某个端点标成「需要重新同意」。hub 在实际请求吃到 401 时调用，
  //   这样界面能明确显示「授权过期了，点一下」，而不是一句含糊的连接失败。
  markReauth(serverId, reason) {
    const sid = String(serverId || '').trim();
    if (!sid) return { ok: false };
    const ent = this.store.get(sid);
    if (!ent) return { ok: false, reason: 'no_entry' };
    if (ent.reauthRequired && ent.reauthReason === String(reason || '')) return { ok: true, already: true };
    this.store.set(sid, Object.assign({}, ent, {
      reauthRequired: true,
      reauthReason: String(reason || '服务端拒绝了当前授权').slice(0, 200),
    }));
    return { ok: true };
  }

  // 装端点之前先问一句「这个端要不要授权」。
  //   只探不发：一个 initialize 请求，401 就说明要授权，并且能顺手把 WWW-Authenticate 拿回来。
  async preflight(serverUrl) {
    const u = String(serverUrl || '').trim();
    if (!u) throw new Error('缺少端点地址');
    ensureHttpUrl(u, 'MCP 端点地址');
    let status = 0, www = '';
    try {
      const probe = await fetchJson(u, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: CLIENT_NAME, version: '1' } } }),
      });
      status = probe.status;
      www = (probe.headers && probe.headers.get && probe.headers.get('www-authenticate')) || '';
    } catch (e) {
      // 探不通不代表不要授权（有的端点只认正式协议会话），如实说探不到即可
      return { ok: true, reachable: false, authRequired: false, status: 0, message: String((e && e.message) || e).slice(0, 200) };
    }
    const authRequired = (status === 401) || (status === 403 && !!www);
    return {
      ok: true,
      reachable: true,
      authRequired: authRequired,
      status: status,
      wwwAuthenticate: www,
      scope: parseWwwAuthenticate(www).params.scope || '',
    };
  }

  revoke(serverId) {
    const had = this.store.del(serverId);
    return { ok: true, revoked: had };
  }

  list() { return this.store.list(); }

  // 把「已注册的身份」也报给界面 —— 客户换机器/清缓存时能看懂为什么又要同意一次
  listClients() { return this.store.listClients(); }

  // 单个端点的授权健康度（前端卡片角标用）
  tokenInfo(serverId) {
    const sid = String(serverId || '').trim();
    const ent = sid ? this.store.get(sid) : null;
    if (!ent) {
      return {
        ok: true, hasToken: false, expiresAt: 0, expiresInSec: 0,
        expired: false, autoRenew: false, reauthRequired: false, reauthReason: '',
      };
    }
    const exp = Number(ent.expiresAt) || 0;
    return {
      ok: true,
      hasToken: !!ent.accessToken,
      expiresAt: exp,
      expiresInSec: exp ? Math.round((exp - Date.now()) / 1000) : 0,
      expired: !!(exp && exp <= Date.now()),
      autoRenew: !!(ent.refreshToken && ent.tokenEndpoint && ent.clientId),
      reauthRequired: !!ent.reauthRequired,
      reauthReason: ent.reauthReason || '',
    };
  }
}

module.exports = {
  McpAuthManager,
  TokenStore,
  parseWwwAuthenticate,
  discoverProtectedResource,
  discoverAuthServer,
  startLoopback,
  pickLoopbackPort,
  portOfRedirect,
  isPortFree,
  makePkce,
  AUTH_TIMEOUT_MS,
  LOOPBACK_PORT_BASE,
  LOOPBACK_PORT_COUNT,
};
