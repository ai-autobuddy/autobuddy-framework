// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// AutoBuddy MCP 中枢（· P0-1）
// 职责：把 mcp-protocol 的「真协议连接」接进 BFF 现有工具生命周期的唯一胶水层。
//   ① 读配置 ~/.autobuddy/mcp-servers.json（用户自助添加/停用，无需改代码）
//   ② 并发连接已启用服务端 → initialize → tools/list → 注册进 TOOLS
//   ③ 注册时同步四件事，缺一件都等于「接了但用不上」：
//        ▪ TOOLS.push          模型才有机会看见这个工具
//        ▪ TOOL_KEYWORDS       否则 pickTools() 按关键词挑工具时永远挑不到它
//        ▪ HANDLERS            否则 mcp.call() 走到「未知工具」直接抛错
//        ▪ SENSITIVE/ACTION    高危工具必须进风控，默认权限档命中即弹确认
//   ④ 掉线自愈：一次重连后重试；连不上只降级，绝不阻断 BFF 启动
//   ⑤ 卸载对称：停用/重载时把上面四处一并撤掉，不留幽灵工具

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { McpConnection, toOpenAITool, isRiskyTool, safeToolName, sanitizeServerId } = require('./mcp-protocol');

const MCP_CONFIG_VERSION = 1;
const MCP_MAX_SERVERS = 24;        // 同时启用的服务端上限（防用户堆到爆内存）
const MCP_MAX_TOOLS_TOTAL = 120;   // MCP 工具总量上限（防工具面膨胀把上下文吃光）

// 预置模板：只给「怎么填」的样板，不预置任何需要联网下载的东西
// 两个字段专门给「手机端一键安装」用，桌面端 UI 不用它们：
//   needsInput:true  → 模板里还有 <绝对目录>/<url>/<路径> 之类占位，**只有电脑端知道该填什么**，
//                      手机端只能展示、不能一键装（装了也是错的，等于骗用户）。
//   needsInput:false → 参数完全确定（`npx -y <包名>` 零参数），手机点一下就能在本机装起来。
// ⚠️ 一键装的代价是首次要联网 npx 拉包：拉不到就 status=error **如实显示**，绝不假装装好了。
const MCP_PRESETS = [
  {
    id: 'filesystem',
    name: '本地文件服务',
    desc: '把本机的一个共享目录交给模型读写检索（默认 ~/AutoBuddy-共享，可在电脑端改）。',
    needsInput: false,
    transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '<绝对目录>'] },
  },
  {
    id: 'memory',
    name: '记忆图谱服务',
    desc: '官方 knowledge-graph 记忆服务：把用户偏好/事实存成实体关系，需要时检索（零配置）。',
    needsInput: false,
    transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
  },
  {
    id: 'sequential-thinking',
    name: '分步推理服务',
    desc: '官方 sequential-thinking：把复杂问题拆成可回溯的推理步骤（零配置）。',
    needsInput: false,
    transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'] },
  },
  {
    id: 'everything',
    name: '官方示例合集',
    desc: '官方 everything 演示服务：提示词/资源/工具/采样全能力样例，用来验证链路是否通（零配置）。',
    needsInput: false,
    transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-everything'] },
  },
  {
    id: 'fetch',
    name: '网页抓取服务',
    desc: '让模型抓取并抽取网页正文。**需要换成你自己的 MCP 地址**，只能在电脑端配。',
    needsInput: true,
    transport: { type: 'http', url: 'https://example.com/mcp', headers: {} },
  },
  {
    id: 'custom-stdio',
    name: '自定义本地服务',
    desc: '任意实现 MCP 规范的本地可执行程序（node/python/自编译二进制均可），路径只能在电脑端填。',
    needsInput: true,
    transport: { type: 'stdio', command: 'node', args: ['/绝对路径/your-mcp-server.js'] },
  },
  // ── （P0-A 一期）：补「零下载」的远程端点型 ────────────────────────────
  //   约定：**先只做 HTTP 型与零依赖型，stdio 型一律不新增**
  //   （stdio 依赖 npx 首次拉包＝往用户磁盘装东西，未经用户明确同意不做）。
  //   下面这条不指向任何具体厂商 —— 各厂商的 MCP 端点地址我们没实测过，
  //   宁缺勿编：URL 留占位由用户填自己的，我们只负责把链路接上并如实报连没连上。
  {
    id: 'http-remote',
    name: '远程 MCP 端点（HTTP）',
    desc: '任意实现 MCP 规范的远端服务：你自己的服务器、公司内网的 MCP 网关、或服务商给你的端点地址。'
      + '**零下载**（不下任何 npm 包），但地址必须由你在电脑端填。',
    needsInput: true,
    // 端点 URL 必须 https 或本机 http，避免把明文 http 打到公网（fillHttp 处还会再校验一次）
    transport: { type: 'http', url: 'https://你的域名/mcp', headers: {} },
    inputs: [
      { key: 'url', label: '端点地址', placeholder: 'https://…/mcp', required: true },
      { key: 'token', label: '鉴权令牌（可留空）', placeholder: 'Bearer …', required: false, header: 'Authorization' },
    ],
  },
];

class McpHub {
  constructor(opts) {
    const o = opts || {};
    this.dataDir = o.dataDir || process.cwd();
    this.file = path.join(this.dataDir, 'mcp-servers.json');
    this.log = typeof o.log === 'function' ? o.log : function () {};
    this.conns = new Map();        // serverId -> McpConnection
    this.failures = new Map();     // serverId -> { id, name, status, error, at }
    this.toolIndex = new Map();    // fullToolName -> { serverId, remoteName, risky, transport, title }
    this.deps = null;
    this.auth = null;              // McpAuthManager（授权凭证），由 index.js 注入
    this.state = { booted: false, booting: false, lastBootAt: 0, lastError: '', registeredTools: 0 };
  }

  // （P25 二档）：把授权管理器挂上来。
  //   挂了之后 http 型服务端每次请求都会现取一份有效令牌；没挂则退回「只用配置里写死的 headers」。
  attachAuth(authManager) {
    this.auth = authManager || null;
    return this;
  }

  // ---------- 与 BFF 的依赖注入（不 require index.js，避免循环依赖）----------
  attach(deps) {
    this.deps = deps || {};
    return this;
  }

  _d(key, fallback) {
    const d = this.deps || {};
    const v = d[key];
    return (v === undefined || v === null) ? fallback : v;
  }

  // ---------- 配置读写 ----------
  readConfig() {
    try {
      if (!fs.existsSync(this.file)) return { version: MCP_CONFIG_VERSION, servers: [] };
      const raw = fs.readFileSync(this.file, 'utf8');
      const j = JSON.parse(raw);
      if (!j || typeof j !== 'object') return { version: MCP_CONFIG_VERSION, servers: [] };
      if (!Array.isArray(j.servers)) j.servers = [];
      return j;
    } catch (e) {
      this.log('配置读取失败（按空配置处理）:', e && e.message);
      return { version: MCP_CONFIG_VERSION, servers: [] };
    }
  }

  writeConfig(cfg) {
    const out = {
      version: MCP_CONFIG_VERSION,
      _note: 'AutoBuddy MCP 服务端配置。servers[].transport 支持 {type:"stdio",command,args,cwd,env} 或 {type:"http",url,headers}。enabled=false 即停用。',
      servers: (Array.isArray(cfg && cfg.servers) ? cfg.servers : []).slice(0, MCP_MAX_SERVERS),
    };
    const tmp = this.file + '.tmp-' + process.pid;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
    try { if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600); } catch (_) {}   // 可能含鉴权头，限权
    fs.renameSync(tmp, this.file);
    return out;
  }

  // ---------- 生命周期 ----------
  async boot() {
    if (this.state.booted || this.state.booting) return this.list();
    this.state.booting = true;
    const startedAt = Date.now();
    try {
      const cfg = this.readConfig();
      const list = (cfg.servers || []).filter((s) => s && s.id && s.enabled !== false).slice(0, MCP_MAX_SERVERS);
      if (!list.length) {
        this.state.booted = true;
        this.state.lastBootAt = Date.now();
        this.log('未配置服务端（' + this.file + '），跳过');
        return this.list();
      }
      // 并发连接：任一失败只是它自己没工具，不拖累其它服务端
      await Promise.all(list.map((s) => this.connectOne(s)));
      this.state.booted = true;
      this.state.lastBootAt = Date.now();
      this.log('启动完成 | 服务端 ' + this.conns.size + '/' + list.length + ' 已连 | 注册工具 '
        + this.toolIndex.size + ' 个 | 耗时 ' + (Date.now() - startedAt) + 'ms');
    } catch (e) {
      this.state.lastError = String((e && e.message) || e);
      this.log('启动异常（已降级，不影响主服务）:', this.state.lastError);
    } finally {
      this.state.booting = false;
    }
    return this.list();
  }

  async connectOne(cfg) {
    const sid = sanitizeServerId(cfg.id);
    if (!sid) { this.log('服务端 id 非法，跳过:', cfg && cfg.id); return null; }
    if (this.conns.size >= MCP_MAX_SERVERS) { this.log('服务端已达上限，跳过:', sid); return null; }
    const connCfg = Object.assign({}, cfg, { id: sid });
    // http 型在每次请求时现取令牌（令牌会过期，不能在建连时拷死）
    const kind = String(((cfg.transport && cfg.transport.type) || (cfg.url ? 'http' : (cfg.command ? 'stdio' : '')))).toLowerCase();
    if (this.auth && kind !== 'stdio') {
      const authMgr = this.auth;
      connCfg.getAuthHeaders = () => authMgr.authHeaders(sid);
    }
    const conn = new McpConnection(connCfg, this.log);
    try {
      await conn.connect();
      await conn.listTools();
      this.conns.set(sid, conn);
      this.failures.delete(sid);
      const n = this._register(conn);
      this.log('已连接 ' + sid + '（' + conn.tp.type + '，协议 ' + conn.protocolVersion + '）| 工具 ' + n + ' 个');
      return conn;
    } catch (e) {
      try { await conn.close(); } catch (_) {}
      const needAuth = !!(e && e.code === 'MCP_AUTH_REQUIRED');
      // 需要授权的错误要说人话：用户看到的应该是「点一下授权」，不是一串协议错误
      const msg = needAuth
        ? '这个端点要求先授权（HTTP ' + (e.status || 401) + '）。点「一键授权」用你的账号同意一次即可。'
        : String((e && e.message) || e).slice(0, 300);
      this.failures.set(sid, {
        id: sid,
        name: String(cfg.name || sid),
        status: needAuth ? 'auth_required' : 'error',
        error: msg,
        at: Date.now(),
        authRequired: needAuth,
        authStatus: e && e.status ? e.status : 0,
        wwwAuthenticate: needAuth ? String((e && e.wwwAuthenticate) || '').slice(0, 500) : '',
        serverUrl: needAuth ? String((e && e.serverUrl) || '') : '',
      });
      this.log((needAuth ? '需要授权 ' : '连接失败 ') + sid + '：' + msg);
      return null;
    }
  }

  // ---------- 工具注册 ----------
  _register(conn) {
    const TOOLS = this._d('TOOLS', []);
    const TOOL_ALWAYS = this._d('TOOL_ALWAYS', null);
    const TOOL_KEYWORDS = this._d('TOOL_KEYWORDS', null);
    const HANDLERS = this._d('HANDLERS', null);
    const SENSITIVE_TOOLS = this._d('SENSITIVE_TOOLS', null);
    const ACTION_TOOLS = this._d('ACTION_TOOLS', null);

    const known = new Set(TOOLS.map((t) => t && t.function && t.function.name).filter(Boolean));
    // 关键词池：服务端 id / 名称 / 工具名分词 —— 让 pickTools() 有东西可命中
    const serverWords = [];
    const addWords = (s) => {
      String(s == null ? '' : s).toLowerCase().split(/[\s_\-/.,:;()\[\]{}]+/).forEach((w) => {
        if (w && w.length >= 2 && serverWords.indexOf(w) < 0) serverWords.push(w);
      });
    };
    addWords(conn.id);
    addWords(conn.name);
    (conn.cfg.keywords || []).forEach(addWords);

    let added = 0;
    for (const raw of conn.tools) {
      if (this.toolIndex.size >= MCP_MAX_TOOLS_TOTAL) {
        this.log('MCP 工具总量已达上限 ' + MCP_MAX_TOOLS_TOTAL + '，其余工具不再注册');
        break;
      }
      let full = safeToolName(conn.id, raw.name);
      if (known.has(full)) {
        // 同名（两个服务端撞名 / 重载残留）⇒ 用短哈希后缀避让，绝不覆盖别人的工具
        const h = crypto.createHash('sha1').update(conn.id + '/' + raw.name).digest('hex').slice(0, 4);
        full = (full.slice(0, 55) + '_' + h).slice(0, 64);
        if (known.has(full)) { this.log('工具名冲突已跳过:', full); continue; }
      }
      let schema;
      try { schema = toOpenAITool(conn.id, raw); } catch (e) { continue; }
      schema.function.name = full;
      const risky = isRiskyTool(raw);
      TOOLS.push(schema);
      known.add(full);
      this.toolIndex.set(full, {
        serverId: conn.id,
        remoteName: String(raw.name),
        risky,
        transport: conn.tp ? conn.tp.type : '',
        title: String(raw.title || raw.name || full),
      });
      if (TOOL_KEYWORDS) {
        const kws = serverWords.slice();
        String(raw.name || '').toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/).forEach((w) => {
          if (w && w.length >= 2 && kws.indexOf(w) < 0) kws.push(w);
        });
        TOOL_KEYWORDS[full] = kws.slice(0, 12);
      }
      if (conn.cfg.always === true && TOOL_ALWAYS) TOOL_ALWAYS.add(full);   // 仅显式声明才常驻，防上下文膨胀
      if (risky) {
        if (SENSITIVE_TOOLS) SENSITIVE_TOOLS.add(full);   // 默认权限档即需确认
        if (ACTION_TOOLS) ACTION_TOOLS.add(full);         // 仅询问档逐一确认
      }
      if (HANDLERS) HANDLERS[full] = (args, ctx) => this.call(full, args, ctx);
      added++;
    }
    this.state.registeredTools = this.toolIndex.size;
    return added;
  }

  _unregister(serverId) {
    const TOOLS = this._d('TOOLS', []);
    const TOOL_ALWAYS = this._d('TOOL_ALWAYS', null);
    const TOOL_KEYWORDS = this._d('TOOL_KEYWORDS', null);
    const HANDLERS = this._d('HANDLERS', null);
    const SENSITIVE_TOOLS = this._d('SENSITIVE_TOOLS', null);
    const ACTION_TOOLS = this._d('ACTION_TOOLS', null);
    const drop = [];
    for (const [full, ent] of this.toolIndex) if (ent.serverId === serverId) drop.push(full);
    for (const full of drop) {
      this.toolIndex.delete(full);
      if (TOOL_ALWAYS) TOOL_ALWAYS.delete(full);
      if (TOOL_KEYWORDS) delete TOOL_KEYWORDS[full];
      if (HANDLERS) delete HANDLERS[full];
      if (SENSITIVE_TOOLS) SENSITIVE_TOOLS.delete(full);
      if (ACTION_TOOLS) ACTION_TOOLS.delete(full);
      // TOOLS 是数组（顺序影响上下文稳定），原地 splice 摘掉自己的那一项
      for (let i = TOOLS.length - 1; i >= 0; i--) {
        const n = TOOLS[i] && TOOLS[i].function && TOOLS[i].function.name;
        if (n === full) TOOLS.splice(i, 1);
      }
    }
    this.state.registeredTools = this.toolIndex.size;
    return drop.length;
  }

  // ---------- 调用 ----------
  async call(fullName, args, ctx) {
    const ent = this.toolIndex.get(String(fullName));
    if (!ent) throw new Error('MCP 工具未注册: ' + fullName);
    const conn = this.conns.get(ent.serverId);
    if (!conn) throw new Error('MCP 服务未连接: ' + ent.serverId + '（工具 ' + fullName + '）');
    try {
      return await conn.callTool(ent.remoteName, args);
    } catch (e) {
      // 调用时才发现授权没了（服务商作废了令牌）——
      //   把这条端点标成「要重新同意」，界面才会亮出一键授权，而不是让用户盯着失败发懵。
      if (e && e.code === 'MCP_AUTH_REQUIRED') {
        if (this.auth && typeof this.auth.markReauth === 'function') {
          try { this.auth.markReauth(ent.serverId, '服务端拒绝了当前授权（HTTP ' + (e.status || 401) + '）'); } catch (_) {}
        }
        this.failures.set(ent.serverId, {
          id: ent.serverId,
          name: ent.serverId,
          status: 'auth_required',
          error: '这个端点要求重新授权（HTTP ' + (e.status || 401) + '）。点「一键授权」同意一次即可。',
          at: Date.now(),
          authRequired: true,
          authStatus: e.status || 401,
          wwwAuthenticate: String((e && e.wwwAuthenticate) || '').slice(0, 500),
          serverUrl: String((e && e.serverUrl) || ''),
        });
      }
      const s = String((e && e.message) || '');
      // 只有「连接类」错误才值得重连重试；工具本身报错（isError）不会走到这里，直接原样抛
      const transportBroken = /未连接|已退出|管道已关闭|ECONNREFUSED|ECONNRESET|socket hang up|超时/i.test(s);
      if (!transportBroken) throw e;
      this.log('调用失败，尝试重连一次: ' + ent.serverId + ' | ' + s.slice(0, 120));
      try {
        await conn.close();
        await conn.connect();
        await conn.listTools();
        return await conn.callTool(ent.remoteName, args);
      } catch (e2) {
        throw new Error('MCP 调用失败（重连后仍不可用）: ' + String((e2 && e2.message) || e2).slice(0, 200));
      }
    }
  }

  // 管理端点用的直调：不要求工具已注册（可试连一个刚加的、还没重载的服务端）
  async callDirect(serverId, toolName, args, timeoutMs) {
    const sid = sanitizeServerId(serverId);
    const conn = this.conns.get(sid);
    if (!conn) throw new Error('服务端未连接: ' + sid);
    return await conn.callTool(String(toolName), args, timeoutMs);
  }

  // 某服务端的应用界面清单（只列不取件，便宜，给设置页 / 产物区做列表用）
  async listUiResources(serverId) {
    const sid = sanitizeServerId(serverId);
    const conn = this.conns.get(sid);
    if (!conn) throw new Error('服务端未连接: ' + sid);
    if (!Array.isArray(conn.resources) || !conn.resources.length) {
      try { await conn.listResources(); } catch (e) {
        // 服务端没实现 resources/* ⇒ 视为「没有界面」，不抛（免得整页报错）
        const s = String((e && e.message) || '');
        if (!/-32601|method not found|未实现|not supported/i.test(s)) throw e;
      }
    }
    return conn.uiResources();
  }

  async closeAll() {
    const list = [...this.conns.values()];
    this.conns.clear();
    for (const c of list) { try { await c.close(); } catch (_) {} }
  }

  // ---------- 重载 / 增删 ----------
  // 授权完成后**只重连这一个**，不动其它已连好的服务端
  //   （整表 reload 会把别人的长连接也掐掉再重建，用户正用着的工具会短暂不可用）
  async reconnectOne(serverId) {
    const sid = sanitizeServerId(serverId);
    const old = this.conns.get(sid);
    if (old) {
      this._unregister(sid);
      this.conns.delete(sid);
      try { await old.close(); } catch (_) {}
    }
    this.failures.delete(sid);
    const cfg = this.readConfig();
    const item = (cfg.servers || []).find((s) => sanitizeServerId(s && s.id) === sid);
    if (!item) throw new Error('配置里没有这个服务端：' + sid);
    const conn = await this.connectOne(item);
    if (!conn) {
      const f = this.failures.get(sid);
      throw new Error((f && f.error) || ('重连失败：' + sid));
    }
    return conn;
  }

  async reload() {
    for (const sid of [...this.conns.keys()]) this._unregister(sid);
    this.failures.clear();
    await this.closeAll();
    this.state.booted = false;
    return await this.boot();
  }

  async upsertServer(server) {
    const sid = sanitizeServerId(server && server.id);
    if (!sid) throw new Error('id 非法（只允许字母数字下划线短横，最长 24）');
    const cfg = this.readConfig();
    const idx = cfg.servers.findIndex((s) => sanitizeServerId(s && s.id) === sid);
    const item = Object.assign({}, server, { id: sid, enabled: server.enabled !== false });
    if (!item.transport || typeof item.transport !== 'object') {
      if (item.command) item.transport = { type: 'stdio', command: item.command, args: item.args || [], cwd: item.cwd, env: item.env };
      else if (item.url) item.transport = { type: 'http', url: item.url, headers: item.headers || {} };
    }
    // HTTP 型端点先过一道地址校验 —— 明文 http 打到公网等于把鉴权令牌裸奔送出去。
    //   只放行 https，以及 http 且明确指向本机（127.0.0.1 / localhost）。
    //   占位地址（含「你的域名」或 <…>）一律拒：装上去必然是坏的，不如当场说清楚。
    if (item.transport && String(item.transport.type) === 'http') {
      const u0 = String((item.transport && item.transport.url) || '').trim();
      if (!u0) throw new Error('端点地址不能为空');
      if (/你的域名|<[^>]+>/.test(u0)) throw new Error('端点地址还是占位值，请换成真实地址');
      let pu = null;
      try { pu = new URL(u0); } catch (_) { throw new Error('端点地址不是一个合法 URL：' + u0); }
      const host = String(pu.hostname || '').toLowerCase();
      const isLocal = (host === '127.0.0.1' || host === 'localhost' || host === '::1');
      if (pu.protocol === 'http:' && !isLocal) {
        throw new Error('不能用明文 http 连公网端点（令牌会明文泄露）。请用 https，或指向本机地址。');
      }
      if (pu.protocol !== 'http:' && pu.protocol !== 'https:') {
        throw new Error('端点地址只支持 http/https，当前是：' + pu.protocol);
      }
    }
    if (idx >= 0) cfg.servers[idx] = Object.assign({}, cfg.servers[idx], item);
    else cfg.servers.push(item);
    this.writeConfig(cfg);
    return { id: sid, replaced: idx >= 0 };
  }

  async removeServer(id) {
    const sid = sanitizeServerId(id);
    const cfg = this.readConfig();
    const before = cfg.servers.length;
    cfg.servers = cfg.servers.filter((s) => sanitizeServerId(s && s.id) !== sid);
    this.writeConfig(cfg);
    const conn = this.conns.get(sid);
    if (conn) {
      this._unregister(sid);
      this.conns.delete(sid);
      try { await conn.close(); } catch (_) {}
    }
    this.failures.delete(sid);
    return { removed: before - cfg.servers.length };
  }

  // ---------- 视图 ----------
  list() {
    const cfg = this.readConfig();
    const servers = (cfg.servers || []).map((s) => {
      const sid = sanitizeServerId(s && s.id);
      const conn = this.conns.get(sid);
      const fail = this.failures.get(sid);
      const tc = (s && s.transport) || {};
      const tools = [];
      for (const [full, ent] of this.toolIndex) {
        if (ent.serverId !== sid) continue;
        tools.push({ name: full, remote: ent.remoteName, risky: ent.risky, title: ent.title });
      }
      // 把「有没有应用界面」一并报给界面 —— 设置页能标出「这个工具会出界面」
      const uiResources = conn ? conn.uiResources() : [];
      // 把「是否缺授权」「有没有存过令牌」一并报给界面 ——
      //   否则前端只能看到一句 error，没法判断该显示「重试」还是「一键授权」。
      const hasToken = !!(this.auth && this.auth.store && this.auth.store.get(sid));
      // 把凭证健康度一起带上 —— 界面可以直接显示「还有多久到期 / 要不要重新同意」
      let tk = null;
      if (this.auth && typeof this.auth.tokenInfo === 'function') {
        try { tk = this.auth.tokenInfo(sid); } catch (_) { tk = null; }
      }
      return {
        id: sid,
        name: String((s && s.name) || sid),
        enabled: (s && s.enabled) !== false,
        transport: String(tc.type || (s && s.command ? 'stdio' : (s && s.url ? 'http' : 'unknown'))),
        status: conn ? conn.status : (fail ? (fail.authRequired ? 'auth_required' : 'error') : ((s && s.enabled) === false ? 'disabled' : 'idle')),
        protocolVersion: conn ? conn.protocolVersion : '',
        serverInfo: conn ? conn.serverInfo : null,
        toolCount: tools.length,
        tools,
        error: fail ? fail.error : '',
        authRequired: !!(fail && fail.authRequired),
        authStatus: fail && fail.authStatus ? fail.authStatus : 0,
        hasToken: hasToken,
        // 令牌有效期 / 是否自动续 / 是否要重新同意
        tokenExpiresInSec: tk ? tk.expiresInSec : 0,
        tokenAutoRenew: !!(tk && tk.autoRenew),
        reauthRequired: !!(tk && tk.reauthRequired),
        reauthReason: tk ? (tk.reauthReason || '') : '',
        // 应用界面（ui:// 资源）—— 数量 + 清单，产物区首屏不用再单独问一次
        uiCount: uiResources.length,
        uiResources,
        serverUrl: String(tc.url || (s && s.url) || ''),
        connectedAt: conn ? conn.connectedAt : 0,
      };
    });
    return {
      ok: true,
      configFile: this.file,
      state: Object.assign({}, this.state),
      caps: { maxServers: MCP_MAX_SERVERS, maxTools: MCP_MAX_TOOLS_TOTAL },
      servers,
    };
  }
}

module.exports = { McpHub, MCP_PRESETS, MCP_CONFIG_VERSION, MCP_MAX_SERVERS, MCP_MAX_TOOLS_TOTAL };
