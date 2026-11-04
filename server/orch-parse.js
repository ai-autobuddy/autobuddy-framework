// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
/* ============================================================================
 * C.207 · 声明式编排四原语 → DAG 展开器
 * ----------------------------------------------------------------------------
 * 背景：执行引擎早就齐了（本目录 index.js 的 runWorkflow v2：
 *       同层并行 / 失败策略 / 共享状态 / 回放 / config.join='all' 汇聚 / 条件白名单求值），
 *       画布手工编排也齐了（前端 wfEditor + addWfNode + saveWfFromEditor）。
 *       唯一缺的是「对话里说一段多阶段任务 → 自动生成这张图」——本文件补的就是这一层。
 *
 * 本文件只做一件事：把「四原语声明」校验并展开成 runWorkflow 能直接吃的
 *   { name, desc, nodes, edges } —— 与 POST /api/workflows 的载荷同形。
 * 不碰执行器、不碰画布、不改任何既有语义。
 *
 * 四原语（老板口径：阶段 / 智能体 / 并行 / 流水线）：
 *   ① 阶段 stage    —— stages 数组，天然顺序推进
 *   ② 智能体 agent  —— 一个 llm 节点（可选 tool 节点）
 *   ③ 并行 parallel —— 同一 stage 里多个 agent 同时跑，下游用 join:'all' 汇聚
 *   ④ 流水线 pipeline —— 同一 stage 里串行链，前一个的输出喂后一个
 *
 * 与执行器的契约（本文件不得偏离，偏离就是跑不对）：
 *   节点  { id, type, name, config, x, y }
 *        type ∈ start | llm | tool | condition | end
 *        llm.config  { prompt, model, systemPrompt, temperature, retry?, timeoutMs? }
 *        tool.config { toolName, toolArgs: { query } }
 *        start.config{ defaultInput }
 *        汇聚        config.join = 'all'   ← 等所有上游 done/skipped 才跑
 *   边    { from, to }（runWorkflow 同时兼容 source/target）
 *   变量  ${input} / ${last} / ${节点id.output} / ${节点id.json.x} / ${run.x}
 * ==========================================================================*/
'use strict';

/* ---------- 硬上限：全部来自执行器真实约束，不是拍脑袋 ---------- */
const LIMITS = {
  stages: 12,        // 再多画布没法看，且线性串起来必然超时
  parallel: 3,       // = WF_PARALLEL_MAX 默认值（环境变量可到 8，这里按默认守住）
  pipeline: 8,       // 一条流水线最多 8 环
  nameLen: 80,
  promptLen: 8000,
  totalNodes: 40,
};

/* 允许出现的 agent 字段（严格模式：拼错的字段名必须报错，不能静默忽略） */
const AGENT_KEYS = new Set(['name', 'prompt', 'systemPrompt', 'model', 'temperature', 'tool', 'toolArgs', 'retry', 'timeoutMs']);
const STAGE_KEYS = new Set(['title', 'agent', 'parallel', 'pipeline', 'model', 'systemPrompt']);
const TOP_KEYS = new Set(['name', 'desc', 'stages']);

class OrchError extends Error {
  constructor(code, msg, at) {
    super(msg);
    this.code = code;
    this.at = at || '';
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/* ---------- 校验：一次性把所有问题都报出来（不要一次只报一个，模型会来回试） ---------- */
function validate(spec) {
  const errs = [];
  const push = (code, msg, at) => errs.push({ code, msg, at });

  if (!isObj(spec)) { push('E_TYPE', '顶层必须是对象'); return errs; }
  Object.keys(spec).forEach((k) => {
    if (!TOP_KEYS.has(k)) push('E_UNKNOWN_KEY', '顶层不认识的字段「' + k + '」，只允许 name/desc/stages', 'top.' + k);
  });

  const name = String(spec.name == null ? '' : spec.name).trim();
  if (!name) push('E_NO_NAME', '缺少 name（工作流名称）', 'name');
  else if (name.length > LIMITS.nameLen) push('E_NAME_LONG', 'name 超过 ' + LIMITS.nameLen + ' 字', 'name');

  if (!Array.isArray(spec.stages) || !spec.stages.length) {
    push('E_NO_STAGES', 'stages 必须是非空数组（至少一个阶段）', 'stages');
    return errs;
  }
  if (spec.stages.length > LIMITS.stages) {
    push('E_STAGE_MANY', '阶段数 ' + spec.stages.length + ' 超过上限 ' + LIMITS.stages, 'stages');
  }

  let total = 0;
  spec.stages.forEach((st, i) => {
    const at = 'stages[' + i + ']';
    if (!isObj(st)) { push('E_TYPE', '阶段必须是对象', at); return; }
    Object.keys(st).forEach((k) => {
      if (!STAGE_KEYS.has(k)) push('E_UNKNOWN_KEY', '阶段里不认识的字段「' + k + '」，只允许 title/agent/parallel/pipeline', at + '.' + k);
    });
    const kinds = ['agent', 'parallel', 'pipeline'].filter((k) => st[k] != null);
    if (kinds.length !== 1) {
      push('E_STAGE_KIND', '一个阶段必须且只能有一种形态（agent 单个 / parallel 并行 / pipeline 流水线），当前有 ' + (kinds.length || 0) + ' 种', at);
      return;
    }
    const kind = kinds[0];
    if (kind === 'agent') { total += 1; checkAgent(st.agent, at + '.agent', errs, push); }
    if (kind === 'parallel') {
      const arr = st.parallel;
      if (!Array.isArray(arr) || !arr.length) { push('E_PARALLEL_EMPTY', 'parallel 必须是非空数组', at + '.parallel'); return; }
      if (arr.length > LIMITS.parallel) push('E_PARALLEL_MANY', '并行数 ' + arr.length + ' 超过上限 ' + LIMITS.parallel + '（执行器同层并行默认 3 路）', at + '.parallel');
      if (arr.length === 1) push('E_PARALLEL_ONE', 'parallel 只有 1 个，直接用 agent 就行（省一个汇聚）', at + '.parallel');
      total += arr.length;
      arr.forEach((a, j) => checkAgent(a, at + '.parallel[' + j + ']', errs, push));
    }
    if (kind === 'pipeline') {
      const arr = st.pipeline;
      if (!Array.isArray(arr) || !arr.length) { push('E_PIPELINE_EMPTY', 'pipeline 必须是非空数组', at + '.pipeline'); return; }
      if (arr.length > LIMITS.pipeline) push('E_PIPELINE_MANY', '流水线 ' + arr.length + ' 环超过上限 ' + LIMITS.pipeline, at + '.pipeline');
      total += arr.length;
      arr.forEach((a, j) => checkAgent(a, at + '.pipeline[' + j + ']', errs, push));
    }
  });

  if (total > LIMITS.totalNodes) push('E_NODE_MANY', '总智能体数 ' + total + ' 超过上限 ' + LIMITS.totalNodes, 'stages');
  return errs;
}

function checkAgent(a, at, errs, push) {
  if (!isObj(a)) { push('E_TYPE', '智能体必须是对象', at); return; }
  Object.keys(a).forEach((k) => {
    if (!AGENT_KEYS.has(k)) push('E_UNKNOWN_KEY', '智能体里不认识的字段「' + k + '」，只允许 name/prompt/systemPrompt/model/temperature/tool/toolArgs/retry/timeoutMs', at + '.' + k);
  });
  const nm = String(a.name == null ? '' : a.name).trim();
  if (!nm) push('E_AGENT_NO_NAME', '智能体缺少 name（画布上要显示名字）', at + '.name');
  const pr = String(a.prompt == null ? '' : a.prompt);
  if (!pr.trim()) push('E_AGENT_NO_PROMPT', '智能体「' + (nm || '?') + '」缺少 prompt', at + '.prompt');
  else if (pr.length > LIMITS.promptLen) push('E_PROMPT_LONG', 'prompt 超过 ' + LIMITS.promptLen + ' 字', at + '.prompt');
  if (a.tool != null && typeof a.tool !== 'string') push('E_TOOL_TYPE', 'tool 必须是工具名字符串', at + '.tool');
  if (a.temperature != null) {
    const t = Number(a.temperature);
    if (!isFinite(t) || t < 0 || t > 2) push('E_TEMP', 'temperature 必须在 0~2 之间', at + '.temperature');
  }
  if (a.retry != null) {
    const r = Number(a.retry);
    if (!isFinite(r) || r < 0 || r > 5) push('E_RETRY', 'retry 必须在 0~5 之间（执行器上限 5）', at + '.retry');
  }
}

/* ---------- 展开：四原语 → nodes/edges ---------- */
function expand(spec, opt) {
  const o = opt || {};
  const useJoin = o.useJoin !== false;      // 默认用 join:'all' 汇聚

  const errs = validate(spec);
  if (errs.length) {
    const e = new OrchError('E_VALIDATE', '声明校验未通过（' + errs.length + ' 处）', 'spec');
    e.details = errs;
    throw e;
  }

  const nodes = [];
  const edges = [];
  let seq = 0;
  const nid = () => 'n' + (++seq);
  const XGAP = 260, YGAP = 150, X0 = 80, Y0 = 120;

  const start = { id: nid(), type: 'start', name: '开始', config: { defaultInput: '' }, x: X0, y: Y0 };
  nodes.push(start);

  // prev：上一阶段的出口节点 id 列表；joinNeeded 表示本阶段入口是否需要等全部上游
  let prev = [start.id];
  let joinNeeded = false;
  let col = 0;

  const mkLlm = (agent, stageSt, colIdx, rowIdx, upIds) => {
    const prompt = substPrev(String(agent.prompt || ''), upIds);
    const cfg = {
      prompt,
      model: String(agent.model || stageSt.model || ''),
      systemPrompt: String(agent.systemPrompt || stageSt.systemPrompt || ''),
      temperature: agent.temperature == null ? 0.7 : Number(agent.temperature),
    };
    if (agent.retry != null) cfg.retry = Number(agent.retry);
    if (agent.timeoutMs != null) cfg.timeoutMs = Number(agent.timeoutMs);
    const n = {
      id: nid(), type: 'llm', name: String(agent.name).trim(), config: cfg,
      x: X0 + (colIdx + 1) * XGAP, y: Y0 + rowIdx * YGAP,
    };
    if (joinNeeded && useJoin) n.config.join = 'all';
    return n;
  };

  spec.stages.forEach((st, si) => {
    const kind = st.agent != null ? 'agent' : (st.parallel != null ? 'parallel' : 'pipeline');

    if (kind === 'agent') {
      const n = mkLlm(st.agent, st, col, 0, prev);
      nodes.push(n);
      prev.forEach((p) => edges.push({ from: p, to: n.id }));
      prev = [n.id];
      joinNeeded = false;
      col += 1;
      return;
    }

    if (kind === 'pipeline') {
      let up = prev;
      let needJoin = joinNeeded;
      st.pipeline.forEach((agent, ai) => {
        const n = mkLlm(agent, st, col + ai, 0, up);
        if (needJoin && useJoin) n.config.join = 'all';
        else if (n.config.join) delete n.config.join;
        nodes.push(n);
        up.forEach((p) => edges.push({ from: p, to: n.id }));
        up = [n.id];
        needJoin = false;
      });
      prev = up;
      joinNeeded = false;
      col += st.pipeline.length;
      return;
    }

    // parallel：多个 agent 同层；出口必须汇聚，交给下一阶段的第一个节点 join:'all'
    const arr = st.parallel;
    const outs = [];
    arr.forEach((agent, ai) => {
      const n = mkLlm(agent, st, col, ai, prev);
      if (joinNeeded && useJoin) n.config.join = 'all';
      else if (n.config.join) delete n.config.join;
      nodes.push(n);
      prev.forEach((p) => edges.push({ from: p, to: n.id }));
      outs.push(n.id);
    });
    prev = outs;
    joinNeeded = arr.length > 1;    // 下一阶段入口要等这些全部完成
    col += 1;
  });

  const end = {
    id: nid(), type: 'end', name: '结束', config: {},
    x: X0 + (col + 1) * XGAP, y: Y0,
  };
  if (joinNeeded && useJoin) end.config.join = 'all';
  nodes.push(end);
  prev.forEach((p) => edges.push({ from: p, to: end.id }));

  // 每个节点都要有 name（画布靠它显示）；缺的补默认
  nodes.forEach((n) => { if (!String(n.name || '').trim()) n.name = n.type; });

  const wf = {
    name: String(spec.name).trim(),
    desc: String(spec.desc || '').slice(0, 200),
    nodes,
    edges,
  };
  assertAcyclic(wf, nodes, edges);
  return wf;
}

/* ---------- ${prev} → ${节点id.output} ----------
 * 执行器的 ${last} 在并行场景下语义不确定（谁最后完成谁是 last），
 * 所以阶段内引用上游一律落成显式节点引用，避免"看起来跑通、结果串了"。 */
function substPrev(prompt, upIds) {
  if (!upIds || !upIds.length) return prompt;
  const ref = upIds.length === 1
    ? '${' + upIds[0] + '.output}'
    : upIds.map((id) => '${' + id + '.output}').join('\n\n---\n\n');
  return prompt.replace(/\$\{prev\}/g, ref);
}

/* ---------- 环检测：展开器本身不该产环，但这是最后一道闸 ---------- */
function assertAcyclic(wf, nodes, edges) {
  const adj = {};
  edges.forEach((e) => { (adj[e.from] = adj[e.from] || []).push(e.to); });
  const color = {};
  const dfs = (u) => {
    color[u] = 1;
    for (const v of (adj[u] || [])) {
      if (color[v] === 1) throw new OrchError('E_CYCLE', '展开结果里有环：' + u + ' → ' + v, 'edges');
      if (!color[v]) dfs(v);
    }
    color[u] = 2;
  };
  nodes.forEach((n) => { if (!color[n.id]) dfs(n.id); });
  // 孤立节点（没有任何入边且不是 start）＝图断了
  const hasIn = new Set(edges.map((e) => e.to));
  nodes.forEach((n) => {
    if (n.type !== 'start' && !hasIn.has(n.id)) {
      throw new OrchError('E_ORPHAN', '节点「' + n.name + '」没有任何入边，图是断的', 'edges');
    }
  });
}

/* ---------- 人话预览：给客户看的「这图怎么跑」，顺带自查 ---------- */
function preview(wf) {
  const byId = {};
  (wf.nodes || []).forEach((n) => { byId[n.id] = n; });
  const lines = [];
  lines.push('工作流：' + wf.name + (wf.desc ? '　—　' + wf.desc : ''));
  lines.push('节点 ' + (wf.nodes || []).length + ' 个，连线 ' + (wf.edges || []).length + ' 条');
  lines.push('');
  (wf.nodes || []).forEach((n, i) => {
    const tag = n.type === 'llm' ? '智能体' : (n.type === 'start' ? '起点' : (n.type === 'end' ? '终点' : n.type));
    const jn = (n.config && n.config.join === 'all') ? '　[等全部上游]' : '';
    lines.push((i + 1) + '. [' + tag + '] ' + n.name + jn);
    if (n.type === 'llm') {
      const ins = (wf.edges || []).filter((e) => e.to === n.id).map((e) => (byId[e.from] || {}).name || e.from);
      if (ins.length > 1) lines.push('     汇聚自：' + ins.join(' + '));
      else if (ins.length === 1) lines.push('     承接：' + ins[0]);
      const p = String((n.config && n.config.prompt) || '').replace(/\s+/g, ' ').trim();
      if (p) lines.push('     指令：' + (p.length > 70 ? p.slice(0, 70) + '…' : p));
    }
  });
  return lines.join('\n');
}

/* ---------- 给模型看的 schema 说明（进工具 description，别让模型猜字段名） ---------- */
const SPEC_SCHEMA_TEXT = [
  '声明式编排 spec（严格 JSON，不许加额外字段）：',
  '{ "name": "工作流名", "desc": "一句话说明", "stages": [ 阶段... ] }',
  '每个 stage 必须且只能有一个形态键：',
  '  "agent":    {智能体}                    —— 单个智能体',
  '  "parallel": [{智能体}, {智能体}]         —— 并行（最多 3 个）',
  '  "pipeline": [{智能体}, {智能体}]         —— 流水线（前一环输出喂后一环，最多 8 环）',
  '智能体字段：name(必填) prompt(必填) systemPrompt model temperature tool toolArgs retry timeoutMs',
  'prompt 里可用 ${input} 用户原始需求、${prev} 上一阶段输出。不要自己写 ${节点id.output}，会由系统自动填。',
  '阶段顺序即执行顺序；parallel 的下游会自动汇聚（等全部完成）。',
].join('\n');

module.exports = { validate, expand, preview, OrchError, LIMITS, SPEC_SCHEMA_TEXT, substPrev };
