// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P4-④ 统一任务调度器（2026-09-20）
// 职责：给「编排计划」装上触发器——到点跑 / 隔多久跑一次 / 事件触发，对标 WorkBuddy 定时任务+自动化。
//   例：每天早上 9 点跑「达人拓客找线索→AI客服写话术→汇总通知」这条编排流水线。
// 设计：
//   - 触发器三种：once(一次性到点) / interval(每 N 毫秒) / event(总线某主题出现时)
//   - 触发后把计划的 step.run 字符串反序列化，投给 orchestrator 跑 DAG
//   - 全程发 sched.* 事件上总线（trigger/done/fail），通知中心按 orch.* 路由气泡/桌面提醒
//   - 轻量 cron：支持 "HH:MM" 每日定点（分钟级 tick 判定），不引第三方库
// 非破坏：只做触发与转发，不接管编排执行细节；任务不持久化（重启清空，后续按需加落盘）。
'use strict';

let _eb = null; try { _eb = require('./event-bus'); } catch (_) { _eb = null; }
const _pub = (topic, payload) => { try { if (_eb) _eb.publish(topic, payload, 'scheduler'); } catch (_) {} };

const fs = require('fs');
const path = require('path');

let _orch = null;
let _log = () => {};
let _seq = 0;
const _jobs = new Map();   // jobId -> { id, name, plan, trigger, enabled, timer, lastRunAt, lastStatus, runs }
const TICK_MS = 30 * 1000; // 30s 一次 tick，判定每日定点任务
let _ticker = null;
let _storePath = null;     // 任务落盘路径（P4-⑤ 持久化）

// ---------- P4-⑤ 落盘持久化 ----------
// 只持久化「可重启恢复」的字段；timer/subscribed 等运行期句柄不落盘。
// once 任务跑完（enabled=false）不再恢复；interval/daily/event 重启后按触发器重新武装。
function _persistJobs() {
  if (!_storePath) return;
  try {
    const arr = [];
    for (const j of _jobs.values()) {
      // once 且已跑完（enabled=false）→ 不持久化（下次启动不再出现）
      if (j.trigger.type === 'once' && !j.enabled) continue;
      arr.push({
        id: j.id, name: j.name, plan: _serializePlan(j.plan), trigger: j.trigger,
        enabled: j.enabled, lastRunAt: j.lastRunAt, lastStatus: j.lastStatus, runs: j.runs,
        assistId: j.assistId || null, source: j.source || null,
        dept: j.dept || null, model: j.model || null, skill: j.skill || null,
        notify: j.notify || null, review: j.review === true,
        validFrom: j.validFrom || null, validUntil: j.validUntil || null,
      });
    }
    const tmp = _storePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ seq: _seq, jobs: arr }, null, 2), 'utf8');
    fs.renameSync(tmp, _storePath); // 原子替换，避免写一半断电损坏
  } catch (e) { _log('WARN', `[SCHED] 任务落盘失败: ${e.message}`); }
}
// 计划序列化：把 step.run 函数转回字符串（注册时本就是字符串，保留原样）
function _serializePlan(plan) {
  const p = plan || {};
  return {
    name: p.name, onStepFail: p.onStepFail,
    steps: (p.steps || []).map((s) => ({
      id: s.id, sub: s.sub, pool: s.pool, name: s.name, needs: s.needs || [],
      run: (typeof s.run === 'string') ? s.run : (s.runSrc || ''),
    })),
  };
}
function _loadJobs() {
  if (!_storePath || !fs.existsSync(_storePath)) return;
  let data;
  try { data = JSON.parse(fs.readFileSync(_storePath, 'utf8')); } catch (e) { _log('WARN', `[SCHED] 任务文件损坏，忽略: ${e.message}`); return; }
  _seq = Number(data.seq) || 0;
  const arr = Array.isArray(data.jobs) ? data.jobs : [];
  let restored = 0;
  for (const rec of arr) {
    // 跳过 once 且时间已过的任务
    if (rec.trigger && rec.trigger.type === 'once' && Number(rec.trigger.at || 0) < Date.now()) continue;
    const r = _registerInternal(rec, rec.id);
    if (r && r.ok) restored++;
  }
  if (restored) _log('INFO', `[SCHED] 重启恢复 ${restored} 个持久化任务`);
}

function initScheduler(opts = {}) {
  if (opts.orchestrator) _orch = opts.orchestrator;
  if (opts.log) _log = opts.log;
  // 落盘路径：优先用注入的 storePath，否则用 Electron userData
  if (opts.storePath) _storePath = opts.storePath;
  else {
    try { const { app } = require('electron'); _storePath = path.join(app.getPath('userData'), 'sched-jobs.json'); } catch (_) { _storePath = null; }
  }
  _loadJobs();
  if (!_ticker) _ticker = setInterval(_tick, TICK_MS);
}

// 反序列化计划的 step.run（字符串 -> async 函数），与 main.js orch:run 同一套规则
// 同时把字符串原文存进 runSrc，供落盘时还原（P4-⑤）
function _hydrate(plan) {
  const steps = (plan.steps || []).map((s) => {
    const runStr = (typeof s.run === 'string') ? s.run : (s.runSrc || '');
    const fn = (typeof s.run === 'function') ? s.run : new Function('ctx', `return (async () => { ${runStr} })()`);
    return {
      id: String(s.id), sub: String(s.sub || 'scheduler'), pool: s.pool === 'cpu' ? 'cpu' : 'io',
      name: String(s.name || s.id), needs: Array.isArray(s.needs) ? s.needs.map(String) : [],
      run: fn, runSrc: runStr,
    };
  });
  return { name: plan.name, steps, onStepFail: plan.onStepFail === 'continue' ? 'continue' : 'abort' };
}

/**
 * 注册一个调度任务
 * @param {Object} cfg { name, plan, trigger }
 *   trigger = { type:'once', at: epochMs }
 *           | { type:'interval', everyMs: n }
 *           | { type:'daily', time: 'HH:MM' }
 *           | { type:'monthly', days: [1,15,28], time: 'HH:MM' }   // 每月多日期
 *           | { type:'event', topic: 'yk.login' }
 * @returns {{ok, jobId}}
 */
function register(cfg = {}) {
  const r = _registerInternal(cfg, null);
  if (r && r.ok) _persistJobs();
  return r;
}

// 内部注册：forceId 用于重启恢复时保留原 jobId（持久化/面板 id 稳定）
function _registerInternal(cfg = {}, forceId = null) {
  if (!_orch) return { ok: false, msg: 'scheduler 未初始化 orchestrator' };
  const t = cfg.trigger || {};
  if (!t.type) return { ok: false, msg: '缺少 trigger.type' };
  const jobId = forceId || ('J' + (++_seq));
  if (forceId) { const n = parseInt(String(forceId).replace(/^J/, ''), 10); if (!isNaN(n) && n > _seq) _seq = n; }
  // 规范化计划：step.run 统一存字符串（runSrc），保证落盘可还原
  const normPlan = _normalizePlan(cfg.plan || {});
  const job = {
    id: jobId, name: String(cfg.name || jobId), plan: normPlan, trigger: t,
    enabled: cfg.enabled !== false, timer: null, lastRunAt: cfg.lastRunAt || null,
    lastStatus: cfg.lastStatus || '', runs: Number(cfg.runs) || 0, subscribed: false,
    // 自定义元数据（助理归属 / 来源标记 / 部门 / 模型 / 技能 / 通知 / 确认），透传不校验
    assistId: cfg.assistId || null, source: cfg.source || null,
    dept: cfg.dept || null, model: cfg.model || null, skill: cfg.skill || null,
    notify: cfg.notify || null, review: cfg.review === true,
    // v346-④：有效期（透传落盘；到期自动停用待引擎升级，当前前端展示+提示）
    validFrom: cfg.validFrom || null, validUntil: cfg.validUntil || null,
  };
  _jobs.set(jobId, job);

  if (t.type === 'once') {
    const delay = Math.max(0, Number(t.at || 0) - Date.now());
    job.timer = setTimeout(() => _fire(jobId, 'once'), delay);
  } else if (t.type === 'interval') {
    const every = Math.max(5000, Number(t.everyMs || 60000));
    job.timer = setInterval(() => _fire(jobId, 'interval'), every);
  } else if (t.type === 'daily') {
    // 由 _tick 每 30s 判定是否到点（HH:MM），到点且本分钟内未跑过则触发
    job._lastFiredMinute = '';
  } else if (t.type === 'monthly') {
    // 每月多日期：由 _tick 每 30s 判定「今天是选中日期 且 到点」
    if (!Array.isArray(t.days) || !t.days.length) {
      _jobs.delete(jobId);
      return { ok: false, msg: 'monthly 触发需要 days（1-31 的日期数组）' };
    }
    job._lastFiredMinute = '';
  } else if (t.type === 'event') {
    if (_eb && t.topic) {
      _eb.subscribe(String(t.topic), (evt) => { if (job.enabled) _fire(jobId, 'event', evt); });
      job.subscribed = true;
    } else {
      _jobs.delete(jobId);
      return { ok: false, msg: 'event 触发需要 event-bus 且指定 topic' };
    }
  } else {
    _jobs.delete(jobId);
    return { ok: false, msg: '未知 trigger.type: ' + t.type };
  }
  _log('INFO', `[SCHED] 注册任务 ${jobId}「${job.name}」触发=${t.type}${t.time ? ' ' + t.time : ''}${t.everyMs ? ' ' + t.everyMs + 'ms' : ''}${t.topic ? ' ' + t.topic : ''}${Array.isArray(t.days) ? ' 每月' + t.days.join('、') + '日' : ''}`);
  return { ok: true, jobId };
}

// 计划规范化：把每个 step 的 run 统一成字符串（run 与 runSrc 同值），供落盘与 _hydrate 还原
function _normalizePlan(plan) {
  const p = plan || {};
  return {
    name: p.name, onStepFail: p.onStepFail,
    steps: (p.steps || []).map((s) => {
      const runStr = (typeof s.run === 'string') ? s.run : (s.runSrc || '');
      return {
        id: String(s.id), sub: String(s.sub || 'scheduler'), pool: s.pool === 'cpu' ? 'cpu' : 'io',
        name: String(s.name || s.id), needs: Array.isArray(s.needs) ? s.needs.map(String) : [],
        run: runStr, runSrc: runStr,
      };
    }),
  };
}

async function _fire(jobId, why, evt) {
  const job = _jobs.get(jobId);
  if (!job || !job.enabled) return;
  job.runs++; job.lastRunAt = Date.now();
  _pub('sched.trigger', { jobId, name: job.name, why, runs: job.runs });
  _log('INFO', `[SCHED] 触发 ${jobId}「${job.name}」(${why}) 第${job.runs}次`);
  try {
    const r = await _orch.run(_hydrate(job.plan));
    job.lastStatus = r.ok ? 'done' : 'failed';
    _pub('sched.done', { jobId, name: job.name, ok: !!r.ok, runId: r.runId, why });
  } catch (e) {
    job.lastStatus = 'failed';
    _pub('sched.fail', { jobId, name: job.name, msg: e.message, why });
  }
  // once 任务跑完即停用（并落盘，重启不再恢复）
  if (job.trigger.type === 'once') { job.enabled = false; _persistJobs(); }
}

// 每日/每月定点 tick 判定
function _tick() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const curMinute = hh + ':' + mm;
  const dom = now.getDate();
  for (const job of _jobs.values()) {
    const tt = job.trigger.type;
    if ((tt !== 'daily' && tt !== 'monthly') || !job.enabled) continue;
    if (job.trigger.time !== curMinute) continue;
    if (tt === 'monthly' && (!Array.isArray(job.trigger.days) || job.trigger.days.indexOf(dom) < 0)) continue;
    if (job._lastFiredMinute === curMinute) continue; // 本分钟已触发
    job._lastFiredMinute = curMinute;
    _fire(job.id, tt);
  }
}

function pause(jobId) { const j = _jobs.get(jobId); if (!j) return { ok: false, msg: '无此任务' }; j.enabled = false; _persistJobs(); return { ok: true }; }
function resume(jobId) { const j = _jobs.get(jobId); if (!j) return { ok: false, msg: '无此任务' }; j.enabled = true; _persistJobs(); return { ok: true }; }
function remove(jobId) {
  const j = _jobs.get(jobId); if (!j) return { ok: false, msg: '无此任务' };
  if (j.timer) { clearTimeout(j.timer); clearInterval(j.timer); }
  _jobs.delete(jobId); _persistJobs(); return { ok: true };
}
function runNow(jobId) { const j = _jobs.get(jobId); if (!j) return { ok: false, msg: '无此任务' }; _fire(jobId, 'manual'); return { ok: true }; }
function list() {
  const out = [];
  for (const j of _jobs.values()) out.push({
    id: j.id, jobId: j.id, name: j.name, trigger: j.trigger, enabled: j.enabled, running: j.enabled,
    lastRunAt: j.lastRunAt, lastStatus: j.lastStatus, runs: j.runs,
    assistId: j.assistId || null, source: j.source || null,
    dept: j.dept || null, model: j.model || null, skill: j.skill || null,
    notify: j.notify || null, review: j.review === true,
    validFrom: j.validFrom || null, validUntil: j.validUntil || null,
  });
  return out;
}
function snapshot() { return { count: _jobs.size, jobs: list() }; }

module.exports = { initScheduler, register, pause, resume, remove, runNow, list, snapshot };
