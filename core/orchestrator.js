// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P4-② 跨子系统任务编排器（2026-09-20）
// 职责：DAG 任务编排——「A 子系统产出 → 喂给 B 子系统 → 汇总通知」。
//   例：达人拓客找线索 → AI客服发触达话术 → 超级短视频生成内容 → 定时发布
// 设计（对标 WorkBuddy「自主规划执行 + 多步骤复杂任务 + 多 Agent 并行」）：
//   - 步骤(step)有 id / 依赖(needs) / 执行体(run) / 所属子系统(sub) / 并发池(pool)
//   - 复用 task-bus 做并发控制（CPU/IO 池 + 单子系统配额），复用 event-bus 发编排事件
//   - 上一步产物经 ctx 传给下一步（step.run(ctx) 返回产物，needs 步骤从 ctx.steps[depId] 取）
//   - 拓扑序执行；无依赖的步骤并行（受 task-bus 池限制）
// 非破坏：编排器只做调度，不接管子系统内部逻辑；单步失败按策略 abort 或 continue。
'use strict';

let _eb = null; try { _eb = require('./event-bus'); } catch (_) { _eb = null; }
const _pub = (topic, payload) => { try { if (_eb) _eb.publish(topic, payload, 'orchestrator'); } catch (_) {} };

let _taskBus = null;
let _log = () => {};
let _seq = 0;
const _runs = new Map(); // runId -> { id, name, status, steps: Map, startedAt, finishedAt, error }

function initOrchestrator(opts = {}) {
  if (opts.taskBus) _taskBus = opts.taskBus;
  if (opts.log) _log = opts.log;
}

// 拓扑分层：把 steps 按依赖分成若干层，同层可并行
function _topoLayers(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  // 校验依赖存在
  for (const s of steps) for (const d of (s.needs || [])) if (!byId.has(d)) throw new Error(`步骤 ${s.id} 依赖不存在的步骤 ${d}`);
  const done = new Set();
  const layers = [];
  let guard = 0;
  while (done.size < steps.length) {
    if (++guard > steps.length + 5) throw new Error('依赖存在环，无法拓扑排序');
    const layer = steps.filter((s) => !done.has(s.id) && (s.needs || []).every((d) => done.has(d)));
    if (!layer.length) throw new Error('依赖存在环，无法拓扑排序');
    layer.forEach((s) => done.add(s.id));
    layers.push(layer);
  }
  return layers;
}

/**
 * 运行一个编排任务
 * @param {Object} plan { name, steps:[{ id, sub, pool, name, needs, run(ctx)=>any }], onStepFail:'abort'|'continue' }
 * @returns {Promise<{ok, runId, results, error?}>}
 */
async function run(plan) {
  if (!_taskBus) return { ok: false, msg: 'orchestrator 未初始化 taskBus' };
  const runId = 'R' + (++_seq);
  const steps = plan.steps || [];
  if (!steps.length) return { ok: false, msg: '空计划' };
  const onStepFail = plan.onStepFail || 'abort';
  const rec = { id: runId, name: plan.name || runId, status: 'running', startedAt: Date.now(), finishedAt: null, error: null, stepStatus: {} };
  _runs.set(runId, rec);
  _pub('orch.start', { runId, name: rec.name, stepCount: steps.length });

  const ctx = { runId, steps: {}, log: (...a) => _log('INFO', `[orch:${runId}] ${a.join(' ')}`) };
  let failed = null;

  try {
    const layers = _topoLayers(steps);
    for (let li = 0; li < layers.length; li++) {
      const layer = layers[li];
      _pub('orch.layer', { runId, layer: li, steps: layer.map((s) => s.id) });
      // 同层并行（各步骤经 task-bus 池调度）
      const results = await Promise.all(layer.map((s) => _runStep(rec, ctx, s, onStepFail)));
      // 检查本层失败
      for (let i = 0; i < layer.length; i++) {
        const r = results[i];
        if (!r.ok) {
          failed = { stepId: layer[i].id, msg: r.msg };
          if (onStepFail === 'abort') {
            rec.status = 'failed'; rec.error = failed; rec.finishedAt = Date.now();
            _pub('orch.fail', { runId, stepId: failed.stepId, msg: failed.msg });
            return { ok: false, runId, results: ctx.steps, error: failed };
          }
        }
      }
    }
    rec.status = failed ? 'partial' : 'done';
    rec.finishedAt = Date.now();
    _pub('orch.done', { runId, status: rec.status, ms: rec.finishedAt - rec.startedAt });
    return { ok: !failed || onStepFail === 'continue', runId, results: ctx.steps, error: failed || undefined };
  } catch (e) {
    rec.status = 'failed'; rec.error = { msg: e.message }; rec.finishedAt = Date.now();
    _pub('orch.fail', { runId, msg: e.message });
    return { ok: false, runId, results: ctx.steps, error: { msg: e.message } };
  }
}

function _runStep(rec, ctx, step, onStepFail) {
  const sub = step.sub || 'orchestrator';
  const pool = step.pool || 'io';
  _pub('orch.step.start', { runId: rec.id, stepId: step.id, sub, name: step.name || step.id });
  rec.stepStatus[step.id] = 'running';
  return _taskBus.submit(sub, pool, async () => {
    try {
      const out = await step.run(ctx);
      ctx.steps[step.id] = { ok: true, output: out };
      rec.stepStatus[step.id] = 'done';
      _pub('orch.step.done', { runId: rec.id, stepId: step.id, ok: true });
      return { ok: true, output: out };
    } catch (e) {
      ctx.steps[step.id] = { ok: false, msg: e.message };
      rec.stepStatus[step.id] = 'failed';
      _pub('orch.step.done', { runId: rec.id, stepId: step.id, ok: false, msg: e.message });
      return { ok: false, msg: e.message };
    }
  }, step.name || step.id).then((r) => (r && r.ok ? { ok: true, output: r.result && r.result.output } : { ok: false, msg: (r && r.msg) || 'step failed' }));
}

function status(runId) {
  const rec = _runs.get(runId);
  return rec ? { ok: true, ...rec } : { ok: false, msg: 'no run ' + runId };
}
function list() {
  return [..._runs.values()].map((r) => ({ id: r.id, name: r.name, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, error: r.error }));
}
function snapshot() { return { count: _runs.size, runs: list() }; }

module.exports = { initOrchestrator, run, status, list, snapshot };
