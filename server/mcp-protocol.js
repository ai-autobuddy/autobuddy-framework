// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// AutoBuddy 真 MCP 协议层（· P0-1）
// 职责：按 Model Context Protocol 规范做「真协议」客户端 —— 不是内部工具换皮。
// ① JSON-RPC 2.0 编解码（request / response / notification / error）
// ② initialize 握手（协议版本三档自动降级 + notifications/initialized 收尾）
// ③ tools/list 分页发现（cursor 翻页，硬上限防爆）
// ④ tools/call 调用 + 结果归一（text / image / resource / resource_link / structuredContent）
// ⑤ 双传输：stdio（本地子进程，换行分隔 JSON）｜http（POST，兼容 SSE data: 帧与 session 头）
// ⑥ resources/list + resources/read —— MCP 应用界面（ui:// 资源）的取件通道
//    · 规范里「应用界面」就是一段 ui:// 的 text/html 资源，靠 resources/read 取回正文；
//    · 工具结果里 _meta.ui.resourceUri 指向它 —— 只认这个字段，不猜、不做名称启发。
//
// 设计铁律：
// ▪ 协议层不做业务判断，不认识 AutoBuddy 的工具表；只负责「连上、握手、列工具、调工具」。
// ▪ 任何异常都必须能表达成 Error 抛给上层，绝不让子进程/网络挂死拖住 BFF 主线程。
// ▪ 不依赖任何第三方包，只用 Node 内置能力（子进程 + 内置 fetch）。

'use strict';

const { spawn } = require('node:child_process');

const MCP_PROTOCOL_VERSION = '2025-06-18';
// 握手降级顺序：新版服务端认新版，旧版服务端按老版本回；按序尝试直到握手成功
const MCP_PROTOCOL_FALLBACKS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_CLIENT_INFO = { name: 'AutoBuddy', version: '635' };
const MCP_DEFAULT_TIMEOUT = 60000;
const MCP_MAX_TIMEOUT = 600000;
const MCP_MAX_LIST_PAGES = 5;      // tools/list 最多翻 5 页
const MCP_MAX_TOOLS_PER_SERVER = 80;
const MCP_MAX_RESOURCES_PER_SERVER = 60;   // resources/list 上限，与应用界面数量上限同量级
const MCP_MAX_UI_BYTES = 2 * 1024 * 1024;   // 单个应用界面正文上限 2MB（超了就 fail-closed 看源码）
const MCP_MAX_LINE_BYTES = 8 * 1024 * 1024;   // 单行超 8MB 视为脏数据，丢弃防内存涨爆
const MCP_MAX_HTTP_BYTES = 8 * 1024 * 1024;   // 单次 JSON/SSE HTTP 响应传输上限（含 JSON 包装）

function tooManyBytes(what, limit) {
  const e = new Error(what + '超过 ' + limit + ' 字节上限，已拒绝并终止读取');
  e.code = 'MCP_RESPONSE_TOO_LARGE';
  return e;
}

function assertUiBytes(n) {
  if (n > MCP_MAX_UI_BYTES) throw tooManyBytes('MCP 应用界面资源', MCP_MAX_UI_BYTES);
}

// fetch 的 text()/arrayBuffer() 会先把整个响应读入内存。流式读取在越限的那个分片
// 立即取消 body reader，并继续取消原始流，确保背压解除、连接不会悬挂。
async function readResponseText(res, limit, signal) {
  if (!res || !res.body || typeof res.body.getReader !== 'function') {
    throw new Error('当前 MCP HTTP 响应不支持流式读取，已拒绝无上限缓冲');
  }
  const declared = Number(res.headers && res.headers.get && res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try { await res.body.cancel(); } catch (_) {}
    throw tooManyBytes('MCP HTTP 响应', limit);
  }
  const reader = res.body.getReader();
  let onAbort = null;
  const cancel = async () => {
    try { await reader.cancel(); } catch (_) {}
    try { await res.body.cancel(); } catch (_) {}
  };
  try {
    if (signal) {
      onAbort = () => { cancel(); };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const chunks = [];
    let total = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = part.value || new Uint8Array();
      total += chunk.byteLength;
      if (total > limit) {
        await cancel();
        throw tooManyBytes('MCP HTTP 响应', limit);
      }
      chunks.push(chunk);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8').decode(out);
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch (_) {}
  }
}

class McpRpcError extends Error {
  constructor(message, code, data) {
    super(message || 'MCP RPC 错误');
    this.name = 'McpRpcError';
    this.code = code;
    this.data = data;
  }
}

// （P25 二档）：端点要求授权时专用的错误。
// 为什么不能只抛「MCP HTTP 401」：上层分不清「坏了」和「还没授权」——
// 前者该报错，后者该请用户点一下「同意」。分开表达，界面才能给出正确的那一个动作。
class McpAuthRequiredError extends Error {
  constructor(msg, info) {
    super(msg || '该端点需要先授权');
    this.name = 'McpAuthRequiredError';
    this.code = 'MCP_AUTH_REQUIRED';
    const o = info || {};
    this.status = o.status || 401;
    this.wwwAuthenticate = o.wwwAuthenticate || '';   // 原始头，里面可能有 resource_metadata
    this.serverUrl = o.serverUrl || '';
    this.body = o.body || '';
  }
}

let _rpcIdSeq = 0;
function nextRpcId() { return ++_rpcIdSeq; }

function clampTimeout(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return MCP_DEFAULT_TIMEOUT;
  return Math.min(Math.max(n, 1000), MCP_MAX_TIMEOUT);
}

// 服务端 id：只留小写字母数字与下划线/短横，避免工具名里出现怪字符
function sanitizeServerId(x) {
  return String(x == null ? '' : x).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
}

// 远端工具名 → 本系统工具名：mcp__<serverId>__<tool>，全小写，总长 ≤ 64（function calling 硬约束）
function safeToolName(serverId, toolName) {
  const sid = sanitizeServerId(serverId) || 'srv';
  const raw = String(toolName == null ? '' : toolName).toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  const head = 'mcp__' + sid + '__';
  const room = Math.max(1, 64 - head.length);
  return (head + (raw || 'tool').slice(0, room)).slice(0, 64);
}

// ---------- 传输层一：stdio（本地子进程，换行分隔 JSON）----------
class StdioTransport {
  constructor(cfg, log) {
    this.cfg = cfg || {};
    this.log = log || function () {};
    this.child = null;
    this.buf = '';
    this.stderrTail = '';
    this.pending = new Map();   // id -> { resolve, reject, timer, method }
    this.closed = false;
    this.exitInfo = null;
  }

  get type() { return 'stdio'; }

  async start() {
    if (this.child) return;
    const cmd = String(this.cfg.command || '').trim();
    if (!cmd) throw new Error('stdio 传输缺少 command（例：node /abs/path/server.js）');
    const args = Array.isArray(this.cfg.args) ? this.cfg.args.map(String) : [];
    const env = Object.assign({}, process.env, (this.cfg.env && typeof this.cfg.env === 'object') ? this.cfg.env : {});
    // 铁律：桌面壳宿主环境会注入这两个变量 —— 前者让 Electron 把自己当 Node 跑（秒退无日志），
    // 后者会把宿主预置的 --require 脚本塞进子进程。传给第三方 MCP 服务端会引发莫名称失败，一律剔除。
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;

    const opts = {
      cwd: this.cfg.cwd ? String(this.cfg.cwd) : process.cwd(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: this.cfg.shell === true,
    };

    try {
      this.child = spawn(cmd, args, opts);
    } catch (e) {
      // Windows 下 npx/npm 这类是 .cmd 包装器，直接 spawn 会 ENOENT —— 补一次 .cmd 重试
      if (process.platform === 'win32' && !this.cfg.shell && !/\.(exe|cmd|bat)$/i.test(cmd)) {
        this.child = spawn(cmd + '.cmd', args, opts);
      } else {
        throw new Error('stdio 子进程启动失败: ' + (e && e.message));
      }
    }

    this.child.on('error', (e) => {
      this.exitInfo = 'spawn error: ' + (e && e.message);
      this._failAll(new Error('MCP 子进程启动失败: ' + (e && e.message)));
    });
    this.child.stdout.on('data', (chunk) => this._onData(chunk));
    this.child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + s).slice(-4000);   // 只留尾部，诊断够用
    });
    this.child.on('exit', (code, sig) => {
      this.closed = true;
      this.exitInfo = 'exit code=' + code + (sig ? ' sig=' + sig : '');
      this._failAll(new Error('MCP 子进程已退出（' + this.exitInfo + '）' + (this.stderrTail ? ' | ' + this.stderrTail.slice(-300) : '')));
    });

    // 极短等待，让 spawn 的 ENOENT 有机会冒出来（否则要等第一次请求才发现）
    await new Promise((r) => setTimeout(r, 30));
    if (this.exitInfo && !this.child.pid) throw new Error('MCP 子进程未能启动: ' + this.exitInfo);
  }

  _onData(chunk) {
    this.buf += chunk.toString('utf8');
    if (this.buf.length > MCP_MAX_LINE_BYTES) { this.buf = ''; return; }
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch (_) {
        // 规范只允许协议消息走 stdout；实际有服务端往 stdout 打日志，这里降级成调试日志不报错
        this.log('stdio 非协议输出:', line.slice(0, 200));
        continue;
      }
      this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    // 服务端发来的 request（反向调用，如 roots/list、sampling/createMessage）暂不支持，按规范回错误
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      try {
        this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: '方法未实现: ' + msg.method } });
      } catch (_) {}
      return;
    }
    if (msg.id === undefined || msg.id === null) return;   // 服务端 notification，忽略
    const it = this.pending.get(msg.id);
    if (!it) return;
    this.pending.delete(msg.id);
    clearTimeout(it.timer);
    it.resolve(msg);
  }

  _write(msg) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) throw new Error('stdio 管道已关闭');
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this._write(msg);
    return Promise.resolve(null);
  }

  request(msg, timeoutMs) {
    if (this.closed || !this.child) return Promise.reject(new Error('stdio 传输未连接'));
    const tmo = clampTimeout(timeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(msg.id);
        reject(new Error('MCP 请求超时（' + tmo + 'ms）: ' + msg.method));
      }, tmo);
      this.pending.set(msg.id, { resolve, reject, timer, method: msg.method });
      try { this._write(msg); } catch (e) {
        clearTimeout(timer);
        this.pending.delete(msg.id);
        reject(e);
      }
    });
  }

  _failAll(err) {
    for (const [, it] of this.pending) {
      clearTimeout(it.timer);
      try { it.reject(err); } catch (_) {}
    }
    this.pending.clear();
  }

  async close() {
    this.closed = true;
    this._failAll(new Error('MCP 连接已关闭'));
    const c = this.child;
    this.child = null;
    if (!c) return;
    try { c.stdin.end(); } catch (_) {}
    try { c.kill(); } catch (_) {}
    // 再兜一层：2 秒后仍在则强杀，避免僵尸进程
    setTimeout(() => { try { if (c && !c.killed) c.kill('SIGKILL'); } catch (_) {} }, 2000).unref();
  }
}

// ---------- 传输层二：HTTP（POST JSON，兼容 SSE 帧 + session 头）----------
class HttpTransport {
  constructor(cfg, log) {
    this.cfg = cfg || {};
    this.log = log || function () {};
    this.url = String(this.cfg.url || '').trim();
    this.headers = Object.assign({}, (this.cfg.headers && typeof this.cfg.headers === 'object') ? this.cfg.headers : {});
    this.sessionId = '';
    this.closed = false;
  }

  get type() { return 'http'; }

  async start() {
    if (!/^https?:\/\//i.test(this.url)) throw new Error('http 传输缺少合法 url');
    if (typeof fetch !== 'function') throw new Error('当前运行环境不支持 fetch，无法使用 http 传输');
  }

  async notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    try { await this._post(msg, MCP_DEFAULT_TIMEOUT, true); } catch (_) {}
    return null;
  }

  async request(msg, timeoutMs) {
    return await this._post(msg, timeoutMs, false);
  }

  async _post(msg, timeoutMs, isNotification) {
    const tmo = clampTimeout(timeoutMs);
    const ac = (typeof AbortController === 'function') ? new AbortController() : null;
    const timer = setTimeout(() => { try { if (ac) ac.abort(); } catch (_) {} }, tmo);
    const headers = Object.assign({
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    }, this.headers);
    // 授权令牌是会过期的活凭证 —— 每次请求都向 BFF 现要一份最新的，
    // 而不是建连时把 Bearer 拷死进 headers（那样令牌一过期，整条连接只能推倒重连）。
    if (typeof this.cfg.getAuthHeaders === 'function') {
      try {
        const dyn = await this.cfg.getAuthHeaders();
        if (dyn && typeof dyn === 'object') Object.assign(headers, dyn);
      } catch (_) {}
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    try {
      const r = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(msg),
        signal: ac ? ac.signal : undefined,
      });
      const sid = r.headers && typeof r.headers.get === 'function' ? r.headers.get('mcp-session-id') : '';
      if (sid) this.sessionId = sid;
      if (isNotification) {
        // 通知没有需要解析的正文，但仍须取消流，不能留下持续推送的 SSE 连接。
        try { if (r.body && typeof r.body.cancel === 'function') await r.body.cancel(); } catch (_) {}
        return null;
      }
      // 鉴权错误只保留诊断片段，不读取任意大小的错误页。
      if (!r.ok) {
        const text = await readResponseText(r, 64 * 1024, ac ? ac.signal : undefined);
        const www = (r.headers && typeof r.headers.get === 'function' && r.headers.get('www-authenticate')) || '';
        // 401 一律视为「需要授权」；403 只有在服务端明确给了 WWW-Authenticate 时才算
        // （否则可能只是权限不足，不该把用户一遍遍引去授权）
        if (r.status === 401 || (r.status === 403 && www)) {
          throw new McpAuthRequiredError('该端点需要授权后才能使用（HTTP ' + r.status + '）', {
            status: r.status,
            wwwAuthenticate: www,
            serverUrl: this.url,
            body: (text || '').slice(0, 300),
          });
        }
        throw new Error('MCP HTTP ' + r.status + (text ? ': ' + text.slice(0, 300) : ''));
      }
      const text = await readResponseText(r, MCP_MAX_HTTP_BYTES, ac ? ac.signal : undefined);
      if (!text || !text.trim()) return null;   // 202/204 无体：通知类或无返回
      const ct = (r.headers && r.headers.get('content-type')) || '';
      // SSE：取与本次 id 匹配的那一帧；无匹配则取最后一帧协议消息
      if (/text\/event-stream/i.test(ct) || /^\s*(event|data):/m.test(text)) {
        let matched = null, last = null;
        for (const blk of text.split(/\r?\n/)) {
          const line = blk.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let obj = null;
          try { obj = JSON.parse(payload); } catch (_) { continue; }
          last = obj;
          if (obj && obj.id === msg.id) { matched = obj; break; }
        }
        if (matched) return matched;
        if (last) return last;
        throw new Error('MCP SSE 响应里没有可解析的 JSON-RPC 帧');
      }
      return JSON.parse(text);
    } catch (e) {
      if (e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')))) {
        throw new Error('MCP HTTP 请求超时（' + tmo + 'ms）: ' + msg.method);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async close() {
    this.closed = true;
    // HTTP 无长连接需拆；若服务端支持 DELETE /mcp 会话结算，顺手通知一声（失败不影响）
    if (this.sessionId) {
      try {
        await fetch(this.url, {
          method: 'DELETE',
          headers: Object.assign({ 'Mcp-Session-Id': this.sessionId }, this.headers),
        });
      } catch (_) {}
    }
  }
}

// ---------- 工具 schema → OpenAI function calling ----------
function toOpenAITool(serverId, tool) {
  const name = safeToolName(serverId, tool && tool.name);
  const desc = String((tool && tool.description) || '').trim();
  // 规范字段是 inputSchema；生态里也有写 input_schema 的（Anthropic 风格），一并兼容
  const rawIn = (tool && (tool.inputSchema || tool.input_schema)) || {};
  const src = (rawIn && typeof rawIn === 'object') ? rawIn : {};
  const props = (src.properties && typeof src.properties === 'object') ? src.properties : {};
  const params = { type: 'object', properties: props };
  if (Array.isArray(src.required) && src.required.length) {
    params.required = src.required.filter((x) => typeof x === 'string');
  }
  if (src.additionalProperties === false) params.additionalProperties = false;
  const label = '[' + serverId + ']';
  return {
    type: 'function',
    function: {
      name,
      description: (label + ' ' + (desc || (String((tool && tool.title) || '') || name))).slice(0, 900),
      parameters: params,
    },
  };
}

// 高危判定：先信服务端注解（规范 annotations），注解缺失才退到名称启发
// 只读类注解 readOnlyHint=true → 安全；destructiveHint=true 或 readOnlyHint=false → 高危
const MCP_RISKY_NAME_RE = /(write|create|update|delete|remove|drop|destroy|truncate|reset|format|exec|execute|run|shell|cmd|command|kill|terminate|move|rename|chmod|chown|install|uninstall|deploy|push|upload|send|post|put|patch|edit|insert|append|commit|merge|approve|pay|transfer|withdraw)/i;
function isRiskyTool(tool) {
  const ann = (tool && tool.annotations) || null;
  if (ann && typeof ann === 'object') {
    if (ann.readOnlyHint === true) return false;
    if (ann.destructiveHint === true) return true;
    if (ann.readOnlyHint === false) return true;
  }
  const n = String((tool && tool.name) || '');
  const d = String((tool && tool.description) || '');
  if (MCP_RISKY_NAME_RE.test(n)) return true;
  // 名称无动名词但描述明说是「删除/写入/执行」的，也算高危（宁可多弹一次确认）
  if (/(删除|移除|覆盖|写入|执行命令|清空|格式化)/.test(d)) return true;
  return false;
}

// ===== MCP 应用界面（ui:// 资源）识别 ==============================
// 规范里「应用界面」的判定只有一条可靠依据：**工具结果或工具定义里的 `_meta.ui.resourceUri`**，
// 形如 `ui://server-id/widget-name`。除此之外还有两个官方字段要一并认：
// ▪ `_meta.ui.visibility` —— ['model'|'app']，'app' 表示这块界面只给人看、不给模型读
// ▪ `_meta['ui/resourceUri']` —— 部分早期服务端把斜杠写成斜杠式键名（两种都见过，一并兼容）
// 铁律：**只认字段，不按名字猜**。工具名叫 render_widget 但没给 resourceUri 的，一律当普通工具，
// 否则会把一堆纯文本工具误判成「有界面」，用户点了发现是空白页 —— 比不显示更糟。
function pickUiMeta(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const m = obj._meta;
  if (!m || typeof m !== 'object') return null;
  const ui = (m.ui && typeof m.ui === 'object') ? m.ui : null;
  const uri = String(
    (ui && ui.resourceUri) || m['ui/resourceUri'] || m.resourceUri || ''
  ).trim();
  if (!/^ui:\/\//i.test(uri)) return null;
  const vis = Array.isArray(ui && ui.visibility) ? ui.visibility.map(String) : null;
  return {
    resourceUri: uri,
    // 没写 visibility ⇒ 按规范默认 ['model','app']（既给模型看也给界面看）
    visibility: vis && vis.length ? vis : ['model', 'app'],
    // 'app' only ⇒ 这块界面不给模型读正文，模型只该拿到一句「界面已展示」的占位
    appOnly: !!(vis && vis.length && vis.indexOf('model') < 0),
  };
}

// 从工具定义里取应用界面信息（tools/list 时就要知道，界面才能提前标出「这个工具有界面」）
function toolUiMeta(tool) {
  const a = pickUiMeta(tool);
  if (a) return a;
  // 也兼容挂在 outputSchema 上的写法（少数服务端这么放）
  return pickUiMeta(tool && tool.outputSchema) || null;
}

// 调用结果归一成本系统统一的 { summary, content, raw }
// 变化：当结果里带 ui:// 应用界面时，额外吐一个 raw.ui = { resourceUri, visibility, html? }
// · 不给模型塞 HTML 正文（那是几万字符的界面代码，塞进去白烧上下文且模型也读不懂）
// · content 里只留一行可读占位，模型知道「有个界面给用户看了」即可
function normalizeCallResult(res) {
  const isError = !!(res && res.isError);
  const parts = Array.isArray(res && res.content) ? res.content : [];
  const texts = [];
  let images = 0;
  let ui = null;
  // 工具结果顶层的 _meta 就是应用界面的声明位置（规范原文：CallToolResult._meta.ui）
  const topUi = pickUiMeta(res);
  if (topUi) ui = { resourceUri: topUi.resourceUri, visibility: topUi.visibility, appOnly: topUi.appOnly, html: null, inline: false };
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text') {
      texts.push(String(p.text == null ? '' : p.text));
    } else if (p.type === 'image') {
      images++;
      texts.push('[图片输出 ' + (p.mimeType || 'image') + '，本通道不内联二进制]');
    } else if (p.type === 'audio') {
      texts.push('[音频输出 ' + (p.mimeType || 'audio') + ']');
    } else if (p.type === 'resource') {
      const rr = p.resource || {};
      // 内联回来的 ui:// 资源（部分服务端把界面正文直接塞在结果里，省一次 resources/read）
      if (/^ui:\/\//i.test(String(rr.uri || '')) && rr.text) {
        if (!ui) ui = { resourceUri: String(rr.uri), visibility: ['model', 'app'], appOnly: false, html: null, inline: false };
        else if (!ui.resourceUri) ui.resourceUri = String(rr.uri);
        ui.html = String(rr.text);
        assertUiBytes(Buffer.byteLength(ui.html, 'utf8'));
        ui.inline = true;
        ui.mimeType = String(rr.mimeType || 'text/html');
        texts.push('[应用界面 ' + rr.uri + ']（已在右侧产物面板渲染，正文不重复贴出）');
        continue;
      }
      texts.push('[资源 ' + (rr.uri || '') + ']' + (rr.text ? '\n' + String(rr.text) : ''));
    } else if (p.type === 'resource_link') {
      if (/^ui:\/\//i.test(String(p.uri || ''))) {
        if (!ui) ui = { resourceUri: String(p.uri), visibility: ['model', 'app'], appOnly: false, html: null, inline: false };
        texts.push('[应用界面 ' + p.uri + ']' + (p.name ? ' ' + p.name : ''));
        continue;
      }
      texts.push('[资源链接 ' + (p.uri || '') + ']' + (p.name ? ' ' + p.name : ''));
    } else {
      texts.push(JSON.stringify(p).slice(0, 2000));
    }
  }
  // app-only 界面：正文不进模型上下文（规范意图），只留一句占位
  if (ui && ui.appOnly && ui.html) {
    ui.htmlForModel = '';   // 明确不留，防上层误用
  }
  let content = texts.join('\n').trim();
  if (!content) {
    if (res && res.structuredContent) content = JSON.stringify(res.structuredContent, null, 2).slice(0, 8000);
    else content = res == null ? '（工具无返回内容）' : String(JSON.stringify(res)).slice(0, 4000);
  }
  if (ui && !content) content = '[应用界面 ' + ui.resourceUri + ']';
  const summary = (isError ? 'MCP 工具返回错误：' : '') + content.replace(/\s+/g, ' ').slice(0, 90);
  return {
    summary,
    content,
    raw: {
      mcp: true,
      isError,
      images,
      structured: (res && res.structuredContent) || null,
      ui: ui || null,
    },
  };
}

// ---------- 单条连接 ----------
class McpConnection {
  constructor(cfg, log) {
    this.cfg = cfg || {};
    this.log = log || function () {};
    this.id = sanitizeServerId(this.cfg.id) || 'srv';
    this.name = String(this.cfg.name || this.id);
    this.timeout = clampTimeout(this.cfg.timeout);
    this.tp = null;
    this.tools = [];
    this.resources = [];       // resources/list 结果（其中 ui:// 的即应用界面）
    this.serverInfo = null;
    this.protocolVersion = '';
    this.status = 'idle';
    this.lastError = '';
    this.connectedAt = 0;
  }

  _transportCfg() {
    const t = (this.cfg.transport && typeof this.cfg.transport === 'object') ? this.cfg.transport : null;
    let out;
    if (t) out = Object.assign({}, t);
    // 简化写法：顶层直接写 command/args 或 url
    else if (this.cfg.command) out = { type: 'stdio', command: this.cfg.command, args: this.cfg.args, cwd: this.cfg.cwd, env: this.cfg.env, shell: this.cfg.shell };
    else if (this.cfg.url) out = { type: 'http', url: this.cfg.url, headers: this.cfg.headers };
    else out = {};
    // 把「每次现取授权头」的能力带进传输层（stdio 用不上）
    if (typeof this.cfg.getAuthHeaders === 'function' && out.type !== 'stdio') out.getAuthHeaders = this.cfg.getAuthHeaders;
    return out;
  }

  async _rpc(method, params, timeoutMs) {
    const msg = { jsonrpc: '2.0', id: nextRpcId(), method };
    if (params !== undefined) msg.params = params;
    const res = await this.tp.request(msg, timeoutMs);
    if (res && res.error) throw new McpRpcError(res.error.message || 'RPC 错误', res.error.code, res.error.data);
    return res ? res.result : null;
  }

  async connect() {
    this.status = 'connecting';
    this.lastError = '';
    const tc = this._transportCfg();
    const kind = String(tc.type || (tc.command ? 'stdio' : (tc.url ? 'http' : ''))).toLowerCase();
    if (kind !== 'stdio' && kind !== 'http') throw new Error('未识别的传输类型（需 stdio 或 http）');
    this.tp = kind === 'stdio' ? new StdioTransport(tc, this.log) : new HttpTransport(tc, this.log);
    await this.tp.start();

    let lastErr = null;
    for (const ver of MCP_PROTOCOL_FALLBACKS) {
      try {
        const r = await this._rpc('initialize', {
          protocolVersion: ver,
          capabilities: { roots: { listChanged: false } },
          clientInfo: MCP_CLIENT_INFO,
        }, this.timeout);
        this.serverInfo = (r && r.serverInfo) || null;
        this.protocolVersion = String((r && r.protocolVersion) || ver);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        // 只有「版本不认」才值得换版本重试；其它错误（连不上/超时/鉴权）换版本也没意义
        const s = String((e && e.message) || '') + ' ' + JSON.stringify((e && e.data) || '');
        if (!/protocol|version|-32602/i.test(s)) throw e;
      }
    }
    if (lastErr) throw lastErr;

    try { await this.tp.notify('notifications/initialized', {}); } catch (_) {}
    this.status = 'ready';
    this.connectedAt = Date.now();
    return this;
  }

  async listTools() {
    const out = [];
    let cursor = null;
    for (let page = 0; page < MCP_MAX_LIST_PAGES; page++) {
      const params = cursor ? { cursor } : {};
      const r = await this._rpc('tools/list', params, this.timeout);
      const arr = Array.isArray(r && r.tools) ? r.tools : [];
      for (const t of arr) {
        if (!t || typeof t !== 'object' || !t.name) continue;
        out.push(t);
        if (out.length >= MCP_MAX_TOOLS_PER_SERVER) break;
      }
      if (out.length >= MCP_MAX_TOOLS_PER_SERVER) break;
      cursor = (r && r.nextCursor) ? String(r.nextCursor) : null;
      if (!cursor) break;
    }
    this.tools = out;
    return out;
  }

  async callTool(name, args, timeoutMs) {
    const tmo = clampTimeout(timeoutMs || this.timeout);
    const r = await this._rpc('tools/call', {
      name: String(name),
      arguments: (args && typeof args === 'object') ? args : {},
    }, tmo);
    return normalizeCallResult(r);
  }

  // ===== 应用界面取件 =============================================
  // resources/list：摸清这个服务端提供哪些资源（界面 = 其中 uri 以 ui:// 开头那一批）
  // 规范允许服务端不实现（回 -32601 方法未实现）⇒ 那就当「没有资源」，不报错、不影响主流程。
  async listResources() {
    const out = [];
    let cursor = null;
    for (let page = 0; page < MCP_MAX_LIST_PAGES; page++) {
      const params = cursor ? { cursor } : {};
      let r = null;
      try {
        r = await this._rpc('resources/list', params, this.timeout);
      } catch (e) {
        const s = String((e && e.message) || '') + ' ' + JSON.stringify((e && e.data) || '');
        // -32601 / 方法未实现：该服务端就是没有资源能力，安静收场
        if (/-32601|method not found|未实现|not supported/i.test(s) || (e && e.code === -32601)) break;
        throw e;
      }
      const arr = Array.isArray(r && r.resources) ? r.resources : [];
      for (const it of arr) {
        if (!it || typeof it !== 'object' || !it.uri) continue;
        out.push(it);
        if (out.length >= MCP_MAX_RESOURCES_PER_SERVER) break;
      }
      if (out.length >= MCP_MAX_RESOURCES_PER_SERVER) break;
      cursor = (r && r.nextCursor) ? String(r.nextCursor) : null;
      if (!cursor) break;
    }
    this.resources = out;
    return out;
  }

  // 已探测到的应用界面清单（只挑 ui:// 的，并带上 MIME 与标题供界面列表展示）
  uiResources() {
    return (this.resources || [])
      .filter((r) => /^ui:\/\//i.test(String(r.uri || '')))
      .map((r) => ({
        uri: String(r.uri),
        name: String(r.name || r.title || r.uri),
        title: String(r.title || r.name || r.uri),
        mimeType: String(r.mimeType || 'text/html'),
        description: String(r.description || ''),
        size: Number(r.size) || 0,
      }));
  }

  // resources/read：取一块资源的正文。返回 { uri, mimeType, text, html, bytes, blobs }
  // 规范返回 contents 数组，元素可能是 { text } 或 { blob }（base64）。
  // **只做取件，不做消毒**：HTML 的隔离渲染由前端沙箱负责（data: 载体 + opaque origin）。
  async readResource(uri, timeoutMs) {
    const u = String(uri || '').trim();
    if (!u) throw new Error('resources/read 缺少 uri');
    const tmo = clampTimeout(timeoutMs || this.timeout);
    const r = await this._rpc('resources/read', { uri: u }, tmo);
    const arr = Array.isArray(r && r.contents) ? r.contents : [];
    let text = '';
    let mimeType = '';
    let blobs = 0;
    let bytes = 0;
    for (const c of arr) {
      if (!c || typeof c !== 'object') continue;
      if (!mimeType && c.mimeType) mimeType = String(c.mimeType);
      if (typeof c.text === 'string') {
        bytes += Buffer.byteLength(c.text, 'utf8');
        assertUiBytes(bytes);
        text += c.text;
      } else if (typeof c.blob === 'string') {
        // 界面资源理论上只该是 text/html；真收到二进制也不内联，只计数 + 如实报告。
        // Base64 长度 3/4 是解码后长度的上界，越限直接拒绝，避免解码分配大 Buffer。
        const encoded = c.blob.length;
        const padding = c.blob.endsWith('==') ? 2 : (c.blob.endsWith('=') ? 1 : 0);
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(c.blob) || encoded % 4) {
          throw new Error('MCP 资源包含非法 base64 二进制内容');
        }
        bytes += Math.floor(encoded * 3 / 4) - padding;
        assertUiBytes(bytes);
        blobs++;
      }
    }
    assertUiBytes(bytes);
    const isHtml = /html/i.test(mimeType) || /^\s*<(!doctype|html)/i.test(text);
    return {
      uri: u,
      mimeType: mimeType || (isHtml ? 'text/html' : 'text/plain'),
      text,
      html: isHtml ? text : '',
      bytes,
      blobs,
    };
  }

  async close() {
    const tp = this.tp;
    this.tp = null;
    this.status = 'closed';
    if (tp) { try { await tp.close(); } catch (_) {} }
  }
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_FALLBACKS,
  MCP_CLIENT_INFO,
  McpRpcError,
  McpAuthRequiredError,
  McpConnection,
  StdioTransport,
  HttpTransport,
  toOpenAITool,
  isRiskyTool,
  normalizeCallResult,
  pickUiMeta,
  toolUiMeta,
  MCP_MAX_UI_BYTES,
  sanitizeServerId,
  safeToolName,
  clampTimeout,
};
