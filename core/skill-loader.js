// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/*
 * skill-loader.js —— 技能加载器（／ ／ 第 ③ 闸「技能闸」的数据面）
 * =====================================================================================
 * 定位（一句话）：
 *   它负责「把技能目录读成一张表」，回答一个问题 —— **技能 X 允许用哪些工具**。
 *   判定本身在 tool-policy.decide() 的第 ③ 闸里做，本模块**只出数据、不做裁决**。
 *
 * 为什么必须拆成两个模块（和的划界逻辑一致）：
 *   tool-policy.js 头部第 19 行明写「第 ③ 闸（技能闸，allowed-tools 前缀收窄）属，
 *   本模块预留 hook 但暂不实现」——本文件就是补那个 hook 的数据来源。
 *   分开的好处：① 解析 frontmatter 要读磁盘，扔进策略层会让「判一次调用」变成 IO 操作，
 *   策略层就不再是可纯函数单测的东西了；② 技能格式将来会变（Claude Code / 各家 SKILL.md
 *   方言不一），改格式不该动裁决逻辑。
 *
 * 数据来源：
 *   技能 = 一个目录，里面一份 SKILL.md，开头是 YAML frontmatter：
 *     ---
 *     name: libai-skill
 *     allowed-tools: [Read, Grep, Glob, Shell, Edit, Write]
 *     ---
 *   真实样本见 vendor/autobuddy/bff/skills/libai/SKILL.md。
 *
 * 🔴 三条语义底线（写错任何一条，不是漏放就是误杀）
 *   ① **没写 allowed-tools ⇒ 不收窄**。deep-skill-finder / web-tools-guide 都没写，
 *      若把「没写」当成「什么都不许」，这两个技能一装上就全废。
 *   ② **写了空数组 `[]` ⇒ 一个工具都不许**。这是显式声明，必须严格执行，
 *      不能和「没写」混为一谈（两者语义相反）。
 *   ③ **技能找不到 ⇒ 视为没激活技能（不收窄）**，不是全拒。技能闸的前提是
 *      「正在用技能 X」，X 都读不到就不是在用它；硬拒会误伤外部刚装、目录未刷新的场景，
 *      而且真正的兜底在 ⓪ 未登记工具一律拒绝那一层，挡得住。
 *
 * 零依赖：不引 js-yaml 之类（壳轻量化铁律 —— 能不加依赖就不加）。
 *   只解析我们真的用得上的 YAML 子集：`k: v` / `k: [a, b]` / `k:` + `- a` 块数组。
 *   不是通用 YAML 解析器，刻意不做嵌套对象 / 多文档 / 锚点。
 */

const fs = require('fs');
const path = require('path');

const SKILL_LOADER_VERSION = '1.0.0';

/** 技能文件默认名 */
const SKILL_FILE = 'SKILL.md';

/** frontmatter 里声明「允许哪些工具」的字段名 —— 各家方言不同，全部认 */
const ALLOWED_KEYS = ['allowed-tools', 'allowed_tools', 'allowedTools', 'allowed-commands'];

/**
 * 技能侧工具名 → 策略侧工具名（tool-policy.TOOL_VERB 的 key）。
 * 为什么需要这张表：技能作者写的是 Claude Code 那套通用名（Read / Grep / Bash），
 * 而策略层的工具名是我们自己的（fs.read / fs.search / proc.exec）。两边对不上，
 * 技能闸就没法判 —— 不映射就只能全放（等于没做）或全拒（等于废掉技能）。
 * 映射依据是**动作语义**，不是字面相似：Grep 是「在文件里搜内容」⇒ fs.search，
 * Glob 是「按名字找文件/列目录」⇒ fs.list，两者在 Claude Code 里就分得很清楚。
 */
const SKILL_TOOL_MAP = {
  // ---- 读 ----
  'read': 'fs.read', 'read_file': 'fs.read', 'readfile': 'fs.read', 'readfiles': 'fs.read',
  'cat': 'fs.read', 'view': 'fs.read', 'open': 'fs.read', 'notebookread': 'fs.read',
  // ---- 搜内容 ----
  'grep': 'fs.search', 'search': 'fs.search', 'search_files': 'fs.search',
  'searchfiles': 'fs.search', 'find_in_files': 'fs.search', 'rg': 'fs.search',
  // ---- 列目录 / 按名找 ----
  'glob': 'fs.list', 'ls': 'fs.list', 'list': 'fs.list', 'list_files': 'fs.list',
  'listfiles': 'fs.list', 'listdir': 'fs.list', 'dir': 'fs.list', 'tree': 'fs.list',
  // ---- 新建 / 整份写 ----
  'write': 'fs.write', 'write_file': 'fs.write', 'writefile': 'fs.write',
  'create': 'fs.write', 'create_file': 'fs.write', 'touch': 'fs.write', 'save': 'fs.write',
  // ---- 改几行 ----
  'edit': 'fs.edit', 'multiedit': 'fs.edit', 'multi_edit': 'fs.edit',
  'str_replace': 'fs.edit', 'strreplace': 'fs.edit', 'replace': 'fs.edit',
  'patch': 'fs.edit', 'apply_patch': 'fs.edit',
  // ---- 删 ----
  'delete': 'fs.delete', 'delete_file': 'fs.delete', 'deletefile': 'fs.delete',
  'rm': 'fs.delete', 'remove': 'fs.delete', 'unlink': 'fs.delete',
  // ---- 移动 / 改名 ----
  'move': 'fs.move', 'mv': 'fs.move', 'move_file': 'fs.move',
  'movefile': 'fs.move', 'rename': 'fs.move', 'relocate': 'fs.move',
  // ---- 执行命令 ----
  'bash': 'proc.exec', 'shell': 'proc.exec', 'sh': 'proc.exec', 'zsh': 'proc.exec',
  'powershell': 'proc.exec', 'pwsh': 'proc.exec', 'cmd': 'proc.exec',
  'terminal': 'proc.exec', 'exec': 'proc.exec', 'execute': 'proc.exec',
  'run': 'proc.exec', 'command': 'proc.exec', 'shellcommand': 'proc.exec',
  // ---- 起子进程 / 子代理 ----
  'task': 'proc.spawn', 'spawn': 'proc.spawn', 'subagent': 'proc.spawn',
  'background': 'proc.spawn', 'proc.spawn': 'proc.spawn',
};

/** 「全放」声明：写了这些等于不收窄 */
const WILDCARDS = ['*', '**', 'all', 'any', 'everything'];

/** ------------------------------------------------------------------ frontmatter 解析 */

/**
 * 解析 SKILL.md 的 frontmatter。
 * 返回 { data, body, has, error }
 *   has=false 表示没有 frontmatter（老式技能文件），data 为空对象 —— 调用方按「不收窄」处理。
 * 只解析我们用的子集：标量、行内数组、块数组。解析失败不抛异常（技能文件坏掉不该让整台机器不能用）。
 */
function parseFrontmatter(text) {
  const src = String(text === undefined || text === null ? '' : text);
  const out = { data: {}, body: src, has: false, error: null };

  // 必须以 --- 开头（允许前面有 BOM 或空行）
  const m = src.match(/^\uFEFF?\s*---[ \t]*\r?\n/);
  if (!m) return out;

  const start = m[0].length;
  const rest = src.slice(start);
  // 结束行：单独一行的 ---
  const endRe = /^---[ \t]*$/m;
  const em = endRe.exec(rest);
  if (!em) {
    out.error = 'frontmatter 未闭合（找不到结束的 ---）';
    return out;
  }

  const fmText = rest.slice(0, em.index);
  out.body = rest.slice(em.index + em[0].length).replace(/^\r?\n/, '');
  out.has = true;

  let curKey = null;      // 正在收块数组的 key
  let foldKey = null;     // 正在吞多行折叠标量（| / >）的 key
  const lines = fmText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t) continue;

    // 折叠标量内部：缩进行一律算内容，顶格行才算折叠结束。
    // 为什么必须显式吞：description 常用 `|` 写多行，正文里一旦出现
    // 形如 `xxx: yyy` 的行，不吞就会被下面的 key:value 正则误当成新字段（真 bug 级）。
    if (foldKey) {
      if (/^[ \t]/.test(line)) {
        out.data[foldKey] = out.data[foldKey] ? (out.data[foldKey] + ' ' + t) : t;
        continue;
      }
      foldKey = null;
    }

    if (t.charAt(0) === '#') continue;   // 注释

    // 块数组条目：- foo  /  - foo: bar（后者只取冒号前的名字，够用）
    if (t.charAt(0) === '-' && curKey) {
      const item = t.slice(1).trim().replace(/^["']|["']$/g, '');
      if (item) {
        if (!Array.isArray(out.data[curKey])) out.data[curKey] = [];
        out.data[curKey].push(item);
      }
      continue;
    }

    // key: value
    const kv = /^([A-Za-z0-9_.\-]+)\s*:\s*(.*)$/.exec(t);
    if (!kv) { curKey = null; continue; }
    const key = kv[1];
    let val = kv[2];

    if (val === '') {
      // 可能接块数组
      curKey = key;
      out.data[key] = [];
      continue;
    }
    curKey = null;

    // 行内数组 [a, b, c]
    if (val.charAt(0) === '[') {
      const close = val.lastIndexOf(']');
      const inner = close > 0 ? val.slice(1, close) : val.slice(1);
      out.data[key] = splitList(inner).map((s) => s.replace(/^["']|["']$/g, ''));
      continue;
    }
    // 多行折叠标量（| 或 >）—— 技能 description 常这么写。我们只用 name/description 的摘要，
    // 正文不解析，但必须整段吞掉（见循环开头的 foldKey 处理）。
    if (val === '|' || val === '>' || val === '|-' || val === '>-' || val === '|+' || val === '>+') {
      out.data[key] = '';
      foldKey = key;
      continue;
    }

    out.data[key] = val.replace(/^["']|["']$/g, '');
  }

  return out;
}

/** 逗号/分号/空白混合分隔 → 数组（保留 Tool(spec) 里的括号内容不被切开） */
function splitList(s) {
  const out = [];
  let buf = '';
  let depth = 0;
  const src = String(s === undefined || s === null ? '' : s);
  for (let i = 0; i < src.length; i++) {
    const c = src.charAt(i);
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    if (depth === 0 && (c === ',' || c === ';' || c === '\n')) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += c;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/** ------------------------------------------------------------------ 白名单规范化 */

/**
 * 把 allowed-tools 的原始值（数组或字符串）规范化成条目数组。
 * 每条目形如 { raw, name, spec, policy }：
 *   raw    原始写法，如 'Bash(git:*)'
 *   name   小写工具名，如 'bash'
 *   spec   括号里的限定，如 'git:*'（无则空串）
 *   policy 映射到的策略工具名，如 'proc.exec'（映射不到则空串）
 */
function normAllowed(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    raw.forEach((x) => { splitList(x).forEach((y) => list.push(y)); });
  } else if (raw !== undefined && raw !== null && raw !== '') {
    list = splitList(raw);
  }
  return list.map((s) => {
    // 去引号 + 去块数组前导的「- 」（技能作者可能把块数组写成一整个字符串传进来）
    const item = String(s || '').trim()
      .replace(/^-\s+/, '')
      .replace(/^["']|["']$/g, '');
    const pm = /^([^()]+?)\s*\((.*)\)$/.exec(item);
    const name = (pm ? pm[1] : item).trim().toLowerCase();
    const spec = pm ? String(pm[2] || '').trim() : '';
    return { raw: item, name: name, spec: spec, policy: SKILL_TOOL_MAP[name] || '' };
  }).filter((x) => !!x.name);
}

/**
 * 从配置对象里取 allowed-tools 的原始值。
 * @returns {{found:boolean, value:*, key:string}}
 *   found=false ⇒ 技能没声明限制（语义：不收窄）
 */
function pickAllowed(data) {
  const d = data || {};
  for (let i = 0; i < ALLOWED_KEYS.length; i++) {
    const k = ALLOWED_KEYS[i];
    if (Object.prototype.hasOwnProperty.call(d, k)) {
      return { found: true, value: d[k], key: k };
    }
  }
  return { found: false, value: undefined, key: '' };
}

/**
 * 策略层已登记的工具名（从映射表右值反推 + 直写形态），用于前缀通配展开。
 * 刻意与 tool-policy.TOOL_VERB 保持同一份清单（那边是唯一真源，这里有单测守着不漂移）。
 */
const TOOL_NAMES = (function () {
  const m = {
    'fs.read': 1, 'fs.list': 1, 'fs.search': 1, 'fs.write': 1,
    'fs.edit': 1, 'fs.delete': 1, 'fs.move': 1, 'proc.exec': 1,
    'proc.session': 1, 'proc.spawn': 1, 'proc.output': 1, 'proc.kill': 1,
    'proc.tasks': 1,
  };
  Object.keys(SKILL_TOOL_MAP).forEach((k) => { m[SKILL_TOOL_MAP[k]] = 1; });
  return m;
})();

/**
 * 把一条技能的 allowed-tools 编译成「作用域」。
 * @returns {{scoped:boolean, wildcard:boolean, tools:string[], entries:object[], unknown:string[], reason:string}}
 *   scoped=false ⇒ 不收窄（没写 / 写了通配 / 解析不出东西）
 *   tools  —— 策略侧工具名集合（scoped=true 时才有意义）
 *   unknown —— 技能声明了、但我们映射不到策略工具的名字（仅供告警，不产生 deny）
 */
function compileScope(data) {
  const pr = pickAllowed(data);
  const base = { scoped: false, wildcard: false, tools: [], entries: [], unknown: [], reason: '' };

  if (!pr.found) {
    base.reason = '技能未声明 allowed-tools（不收窄）';
    return base;
  }

  const entries = normAllowed(pr.value);
  base.entries = entries;

  // 写了空数组 ⇒ 显式「一个都不许」
  if (entries.length === 0) {
    base.scoped = true;
    base.reason = '技能显式声明 allowed-tools: [] （一个工具都不许）';
    return base;
  }

  const hasWild = entries.some((e) => WILDCARDS.indexOf(e.name) >= 0 || WILDCARDS.indexOf(e.raw.toLowerCase()) >= 0);
  if (hasWild) {
    base.wildcard = true;
    base.reason = '技能声明了通配（' + entries.map((e) => e.raw).join(', ') + '）（不收窄）';
    return base;
  }

  const tools = [];
  const unknown = [];
  entries.forEach((e) => {
    if (e.policy) {
      if (tools.indexOf(e.policy) < 0) tools.push(e.policy);
      return;
    }
    // 前缀通配（fs.* / proc.*）：不是「认不出」，是「一类全要」，交给下面展开
    if (/\*$/.test(e.name)) return;
    // 认不出来 ⇒ 记进 unknown。若整条白名单全是认不出的，说明这技能用的是别家工具集，
    // 对它收窄只会把我们的工具全拒掉（等于废掉），故按「不收窄 + 告警」处理。
    if (unknown.indexOf(e.raw) < 0) unknown.push(e.raw);
  });
  base.unknown = unknown;

  // 前缀通配展开：把 fs.* / proc.* 变成该前缀下所有已登记工具。
  // 为什么要支持：技能作者写 `fs.*` 表达「文件系统那一类我都要」，
  // 若当成认不出的名字丢掉，白名单就只剩部分工具，技能会莫名其妙缺能力。
  entries.forEach((e) => {
    if (!/\*$/.test(e.name)) return;
    const pfx = e.name.replace(/\*+$/, '');
    if (!pfx) return;
    Object.keys(TOOL_NAMES).forEach((t) => {
      if (t.indexOf(pfx) === 0 && tools.indexOf(t) < 0) tools.push(t);
    });
  });

  if (tools.length === 0) {
    base.reason = '技能声明的工具全部未映射到策略层（' + (unknown.join(', ') || '无可展开项') + '）（不收窄，仅告警）';
    return base;
  }

  base.scoped = true;
  base.tools = tools;
  base.reason = '技能收窄到 ' + tools.length + ' 个工具：' + tools.join(', ');
  return base;
}

/** ------------------------------------------------------------------ 目录扫描 */

/**
 * 读一个技能目录，产出技能条目。
 * @returns {{ok:boolean, skill?:object, error?:string}}
 */
function loadSkillDir(dir) {
  const base = String(dir || '');
  if (!base) return { ok: false, error: 'bad_dir' };
  const file = path.join(base, SKILL_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, error: 'read_fail: ' + (e && e.message) };
  }
  const fm = parseFrontmatter(text);
  const data = fm.data || {};
  const dirName = path.basename(base);
  const name = String(data.name || dirName || '').trim();
  const scope = compileScope(data);

  return {
    ok: true,
    skill: {
      name: name,
      dirName: dirName,
      dir: base,
      file: file,
      description: String(data.description || '').replace(/\s+/g, ' ').slice(0, 300),
      version: String(data.version || (data.metadata && data.metadata.version) || ''),
      hasFrontmatter: !!fm.has,
      frontmatterError: fm.error || null,
      allowedRaw: pickAllowed(data).value,
      allowedKey: pickAllowed(data).key,
      scope: scope,
    },
  };
}

/**
 * 扫一批目录，每个子目录当一个技能（只认含 SKILL.md 的）。
 * @returns {{skills:object[], errors:object[]}}
 */
function scanDirs(dirs) {
  const skills = [];
  const errors = [];
  const list = Array.isArray(dirs) ? dirs : (dirs ? [dirs] : []);
  list.forEach((d) => {
    const root = String(d || '');
    if (!root) return;
    let names;
    try {
      names = fs.readdirSync(root);
    } catch (e) {
      errors.push({ dir: root, error: 'readdir_fail: ' + (e && e.message) });
      return;
    }
    names.forEach((n) => {
      const sub = path.join(root, n);
      let st;
      try { st = fs.statSync(sub); } catch (e) { return; }
      if (!st.isDirectory()) return;
      const r = loadSkillDir(sub);
      if (r.ok) skills.push(r.skill);
      else if (String(r.error || '').indexOf('read_fail') < 0) errors.push({ dir: sub, error: r.error });
      // read_fail（目录里没有 SKILL.md）是正常情况，不当错误
    });
  });
  return { skills: skills, errors: errors };
}

/** ------------------------------------------------------------------ Loader */

/**
 * 技能加载器：扫目录 + 缓存 + 查白名单。
 * 缓存目的是避免「判一次工具调用就扫一遍磁盘」。
 * 缓存键含 SKILL.md 的 mtimeMs + size ⇒ 技能被装了/改了会自动失效，不用重启壳。
 */
class SkillLoader {
  constructor(opts) {
    const o = opts || {};
    this.dirs = (Array.isArray(o.dirs) ? o.dirs : []).map(String).filter(Boolean);
    this.ttlMs = Number(o.ttlMs) > 0 ? Number(o.ttlMs) : 5000;   // 无 mtime 变化时的最久复用
    this._map = new Map();      // name -> skill
    this._sig = '';             // 目录签名（各 SKILL.md 的 mtime+size 拼串）
    this._at = 0;               // 上次扫描时间
    this._errors = [];
    this._scans = 0;
    this._misses = [];
  }

  /** 目录签名：任意 SKILL.md 变了签名就变 ⇒ 触发重扫 */
  _signature() {
    const parts = [];
    this.dirs.forEach((root) => {
      let names;
      try { names = fs.readdirSync(root); } catch (e) { parts.push(root + '!'); return; }
      names.sort().forEach((n) => {
        const f = path.join(root, n, SKILL_FILE);
        try {
          const st = fs.statSync(f);
          parts.push(n + ':' + st.mtimeMs + ':' + st.size);
        } catch (e) { /* 没有 SKILL.md 的子目录不参与签名 */ }
      });
    });
    return parts.join('|');
  }

  /** 需要时重扫。返回是否真的扫了 */
  refresh(force) {
    const now = Date.now();
    if (!force && this._at && (now - this._at) < this.ttlMs) {
      const sig = this._signature();
      if (sig === this._sig) return false;
    }
    const sig = this._signature();
    if (!force && sig === this._sig && this._at) return false;

    const r = scanDirs(this.dirs);
    this._map = new Map();
    r.skills.forEach((s) => {
      // 同名技能：先到的赢（目录顺序即优先级），后续记为告警
      if (this._map.has(s.name)) {
        this._errors.push({ dir: s.dir, error: 'duplicate_skill_name: ' + s.name });
        return;
      }
      this._map.set(s.name, s);
    });
    this._errors = this._errors.concat(r.errors);
    this._sig = sig;
    this._at = now;
    this._scans++;
    return true;
  }

  list() {
    this.refresh(false);
    const out = [];
    this._map.forEach((s) => out.push(s));
    return out;
  }

  get(name) {
    this.refresh(false);
    const nm = String(name || '');
    if (!nm) return null;
    const hit = this._map.get(nm);
    if (hit) return hit;
    // 目录名（slug）别名兜底 —— 技能文件里写的 name 与目录名常常不同。
    //   真实样本：vendor/autobuddy/bff/skills/libai/SKILL.md 的 frontmatter 是 `name: libai-skill`，
    //   而会话侧/前端侧一直按目录名 `libai` 叫它。只认 name 的话，调用方传 slug 进来
    //   会被 isAllowed() 判成「技能未找到 ⇒ 视为未激活、不收窄」—— 那是最坏的失效方式：
    //   闸看着是 on，实际一次都不生效，还没人报警。
    //   故补一层「目录名 → 技能」，匹配优先级：name 精确命中 > 目录名命中 > 找不到。
    let byDir = null;
    this._map.forEach((s) => {
      if (!byDir && String(s.dirName || '') === nm) byDir = s;
    });
    return byDir;
  }

  has(name) {
    return !!this.get(name);
  }

  /**
   * 技能 X 允许用策略工具 t 吗？
   * @returns {{allow:boolean|null, scoped:boolean, reason:string}}
   *   allow=null ⇒ 本次不受技能闸约束（没激活技能 / 技能不存在 / 技能没声明限制）
   *   allow=true/false ⇒ 明确结论
   */
  isAllowed(skillName, policyTool) {
    const nm = String(skillName || '').trim();
    const tool = String(policyTool || '').trim();
    if (!nm) return { allow: null, scoped: false, reason: '未激活技能（不启用技能闸）' };
    if (!tool) return { allow: null, scoped: false, reason: '空工具名（交由上层判定）' };

    const s = this.get(nm);
    if (!s) {
      if (this._misses.length > 200) this._misses.shift();
      this._misses.push({ at: Date.now(), skill: nm });
      return { allow: null, scoped: false, reason: '技能未找到：' + nm + '（视为未激活，不收窄）' };
    }
    const sc = s.scope || { scoped: false, tools: [] };
    if (!sc.scoped) return { allow: null, scoped: false, reason: sc.reason || '技能未声明限制' };

    const hit = sc.tools.indexOf(tool) >= 0;
    return {
      allow: hit,
      scoped: true,
      reason: hit
        ? ('技能 ' + s.name + ' 允许该工具（' + tool + '）')
        : ('技能 ' + s.name + ' 的 allowed-tools 不含该工具（' + tool + '）；允许：' + sc.tools.join(', ')),
    };
  }

  /** 兼容形态：直接传工具名，按「该技能白名单」判 */
  stats() {
    this.refresh(false);
    const rows = [];
    this._map.forEach((s) => {
      rows.push({
        name: s.name,
        version: s.version,
        dir: s.dir,
        scoped: !!(s.scope && s.scope.scoped),
        tools: (s.scope && s.scope.tools) || [],
        wildcard: !!(s.scope && s.scope.wildcard),
        unknown: (s.scope && s.scope.unknown) || [],
        reason: (s.scope && s.scope.reason) || '',
      });
    });
    return {
      version: SKILL_LOADER_VERSION,
      dirs: this.dirs.slice(),
      count: rows.length,
      scopedCount: rows.filter((r) => r.scoped).length,
      skills: rows,
      errors: this._errors.slice(-20),
      scans: this._scans,
      cacheSig: this._sig ? this._sig.length + ' bytes' : '',
    };
  }

  clear() {
    this._map = new Map();
    this._sig = '';
    this._at = 0;
    this._errors = [];
  }
}

/** 便捷构造 */
function createLoader(opts) {
  return new SkillLoader(opts);
}

/**
 * 无状态便捷判定：给一条技能的 SKILL.md 原文，问某个策略工具能不能用。
 * 用于「不想建 Loader、只想快速确认」的场景（单测与调试）。
 */
function isAllowedByText(mdText, policyTool) {
  const fm = parseFrontmatter(mdText);
  const sc = compileScope(fm.data);
  if (!sc.scoped) return { allow: null, scoped: false, reason: sc.reason };
  const tool = String(policyTool || '');
  return { allow: sc.tools.indexOf(tool) >= 0, scoped: true, reason: sc.reason };
}

module.exports = {
  VERSION: SKILL_LOADER_VERSION,
  SKILL_FILE, ALLOWED_KEYS, SKILL_TOOL_MAP, WILDCARDS, TOOL_NAMES,
  parseFrontmatter, splitList, normAllowed, pickAllowed, compileScope,
  loadSkillDir, scanDirs,
  SkillLoader, createLoader, isAllowedByText,
};
