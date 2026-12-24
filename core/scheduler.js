// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P4-④ 统一任务调度器（2026-09-20）
// 职责：给「编排计划」装上触发器——到点跑 / 隔多久跑一次 / 事件触发，覆盖定时任务与自动化场景。
//   例：每天早上 9 点跑「模块 A 找线索 → 模块 B 写话术 → 汇总通知」这条编排流水线。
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

// ---------- B2 动作白名单（C.800）----------
// allowedActions：宿主注入的「可调用动作」注册表 { 名称: (ctx, args) => any }。
//   结构化 step 用 run = { call, args } 触发，不再编译任意 JS。
// allowRawJs：兼容开关。默认 true —— 保持既有「自由 JS 任务」行为，不打断已接入宿主；
//   宿主迁移到动作白名单后显式设 false，则任意 JS 一律拒绝（注册期即拒，落盘回灌同样拒），
//   从此 sched-jobs.json 被篡改也无法在主进程执行任意代码，只能命中已登记动作。
let _allowedActions = null;
let _allowRawJs = true;
let _rawJsWarned = false;

// run 为「结构化动作」判据：可 JSON.parse 成含字符串 call 的普通对象。
function _parseAction(runStr) {
  if (typeof runStr !== 'string') return null;
  const s = runStr.trim();
  if (!s || s[0] !== '{') return null;
  let obj; try { obj = JSON.parse(s); } catch (_) { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.call !== 'string' || !obj.call) return null;
  return { call: obj.call, args: obj.args };
}

// 该 runStr 是否被当前安全档允许执行。返回 '' 通过，否则拒绝原因。
function _compileStepGuard(runStr) {
  const act = _parseAction(runStr);
  if (act) {
    if (!_allowedActions || typeof _allowedActions[act.call] !== 'function') {
      return `动作未注册: ${act.call}`;
    }
    return '';
  }
  // 非结构化动作 ⇒ 视为自由 JS
  if (!_allowRawJs) return 'allowRawJs=false，仅允许已注册的结构化动作';
  return '';
}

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
    else _log('WARN', `[SCHED] 持久化任务 ${rec.id || '?'} 校验不通过，跳过：${r && r.msg ? r.msg : '未知原因'}`);
  }
  if (restored) _log('INFO', `[SCHED] 重启恢复 ${restored} 个持久化任务`);
}

function initScheduler(opts = {}) {
  if (opts.orchestrator) _orch = opts.orchestrator;
  if (opts.log) _log = opts.log;
  // B2：宿主可注入动作白名单与兼容开关（必须在 _loadJobs 回灌前设好，否则落盘校验用旧档）。
  if (opts.allowedActions) _allowedActions = opts.allowedActions;
  if (typeof opts.allowRawJs === 'boolean') _allowRawJs = opts.allowRawJs;
  // 落盘路径：优先用注入的 storePath，否则用 Electron userData
  if (opts.storePath) _storePath = opts.storePath;
  else {
    try { const { app } = require('electron'); _storePath = path.join(app.getPath('userData'), 'sched-jobs.json'); } catch (_) { _storePath = null; }
  }
  _loadJobs();
  if (!_ticker) _ticker = setInterval(_tick, TICK_MS);
}

// 反序列化计划的 step.run（字符串 -> async 函数），与 main.js orch:run 同一套规则
// B2：结构化动作走注册表调用，不再 new Function；自由 JS 仅在 allowRawJs=true 时编译。
// 编译期 fail-closed：守卫不过直接抛错，_fire 会捕获并记 sched.fail，绝不执行。
function _hydrate(plan) {
  const steps = (plan.steps || []).map((s) => {
    const runStr = (typeof s.run === 'string') ? s.run : (s.runSrc || '');
    let fn;
    if (typeof s.run === 'function') {
      fn = s.run;
    } else {
      const gErr = _compileStepGuard(runStr);
      if (gErr) throw new Error(`step ${s.id} 编译拒绝: ${gErr}`);
      const act = _parseAction(runStr);
      if (act) {
        const target = _allowedActions[act.call];
        fn = (ctx) => target(ctx, act.args);
      } else {
        // 自由 JS 兼容路径（allowRawJs=true）。首次走这条路时提示迁移到动作白名单。
        if (!_rawJsWarned) { _rawJsWarned = true; _log('WARN', '[SCHED] 任务使用自由 JS（allowRawJs=true）。建议迁移到 allowedActions 动作白名单并关闭 allowRawJs。'); }
        fn = new Function('ctx', `return (async () => { ${runStr} })()`);
      }
    }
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

// ---------- B1 结构化校验（C.799 · 零行为变化）----------
// 只拒「本来就不合法」的输入（类型错/格式错/超上限），合法任务一律照常通过。
// 本层只拦坏数据，run 仍可为任意 JS 字符串——白名单化见 B2，此处不夹带执行模型变更。
const RUN_MAX_BYTES = 64 * 1024;
const NAME_MAX_BYTES = 1024;
const TOPIC_MAX_BYTES = 256;
const ID_MAX_BYTES = 128;
const STEPS_MAX = 256;
const NEEDS_MAX = 64;
const SUB_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const TRIGGER_TYPES = ['once', 'interval', 'daily', 'monthly', 'event'];

function _utf8Bytes(s) { return Buffer.byteLength(String(s), 'utf8'); }

// 返回 '' 表示通过；否则返回拒绝原因。供注册入口与持久化回灌共用。
function _validateTrigger(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return 'trigger 必须是对象';
  if (TRIGGER_TYPES.indexOf(t.type) < 0) return '未知 trigger.type: ' + t.type;
  switch (t.type) {
    case 'once': {
      const at = Number(t.at);
      if (!isFinite(at) || at <= 0) return 'once 触发需要正数 epochMs 的 at';
      break;
    }
    case 'interval': {
      const every = Number(t.everyMs);
      if (!isFinite(every) || every < 5000 || every > 365 * 864e5) return 'interval everyMs 须在 5000ms~365 天之间';
      break;
    }
    case 'daily':
      if (!TIME_RE.test(String(t.time || ''))) return 'daily time 须为 HH:MM（24 小时制）';
      break;
    case 'monthly': {
      if (!Array.isArray(t.days) || !t.days.length || t.days.length > 31) return 'monthly days 须为 1~31 个日期的数组';
      for (const d of t.days) {
        if (!Number.isInteger(d) || d < 1 || d > 31) return 'monthly days 每项须为 1-31 整数';
      }
      if (!TIME_RE.test(String(t.time || ''))) return 'monthly time 须为 HH:MM（24 小时制）';
      break;
    }
    case 'event':
      if (typeof t.topic !== 'string' || !t.topic || _utf8Bytes(t.topic) > TOPIC_MAX_BYTES) return `event topic 须为非空字符串且 ≤${TOPIC_MAX_BYTES}B`;
      break;
  }
  return '';
}

function _validatePlan(plan) {
  const p = plan || {};
  const steps = p.steps;
  if (!Array.isArray(steps) || !steps.length) return 'plan.steps 须为非空数组';
  if (steps.length > STEPS_MAX) return `steps 数量超过上限 ${STEPS_MAX}`;
  const ids = new Set();
  for (const s of steps) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return '每个 step 必须是对象';
    const runStr = (typeof s.run === 'string') ? s.run : (typeof s.run === 'function') ? null : (s.runSrc || '');
    if (runStr === null) continue; // 宿主直接传函数（不持久化），历史用法保留
    if (typeof runStr !== 'string' || !runStr.trim()) return `step ${s.id} 的 run 须为非空字符串`;
    if (_utf8Bytes(runStr) > RUN_MAX_BYTES) return `step ${s.id} 的 run 超过 ${RUN_MAX_BYTES}B 上限`;
    // B2 安全档：结构化动作须已注册；自由 JS 仅当 allowRawJs=true
    const gErr = _compileStepGuard(runStr);
    if (gErr) return `step ${s.id}: ${gErr}`;
    const id = String(s.id == null ? '' : s.id);
    if (!id || _utf8Bytes(id) > ID_MAX_BYTES) return `step id 须为非空字符串且 ≤${ID_MAX_BYTES}B`;
    if (ids.has(id)) return `step id 重复: ${id}`;
    ids.add(id);
    const sub = String(s.sub || 'scheduler');
    if (!SUB_RE.test(sub)) return `step ${id} 的 sub 非法（仅小写字母/数字/下划线/短横，≤64 字符）`;
    if (s.name != null && _utf8Bytes(s.name) > NAME_MAX_BYTES) return `step ${id} 的 name 超过 ${NAME_MAX_BYTES}B`;
    if (s.needs != null) {
      if (!Array.isArray(s.needs) || s.needs.length > NEEDS_MAX) return `step ${id} 的 needs 须为数组且 ≤${NEEDS_MAX} 项`;
      for (const n of s.needs) if (typeof n !== 'string' && typeof n !== 'number') return `step ${id} 的 needs 项须为字符串`;
    }
  }
  if (p.name != null && _utf8Bytes(p.name) > NAME_MAX_BYTES) return `plan.name 超过 ${NAME_MAX_BYTES}B`;
  return '';
}

// 内部注册：forceId 用于重启恢复时保留原 jobId（持久化/面板 id 稳定）
function _registerInternal(cfg = {}, forceId = null) {
  if (!_orch) return { ok: false, msg: 'scheduler 未初始化 orchestrator' };
  const t = cfg.trigger || {};
  if (!t.type) return { ok: false, msg: '缺少 trigger.type' };
  const tErr = _validateTrigger(t);
  if (tErr) { _log('WARN', `[SCHED] 拒绝注册任务「${cfg.name || ''}」：${tErr}`); return { ok: false, msg: tErr }; }
  const pErr = _validatePlan(cfg.plan || {});
  if (pErr) { _log('WARN', `[SCHED] 拒绝注册任务「${cfg.name || ''}」：${pErr}`); return { ok: false, msg: pErr }; }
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
    // 每月多日期：由 _tick 每 30s 判定「今天是选中日期且到点」
    if (!Array.isArray(t.days) || !t.days.length) {
      _jobs.delete(jobId);
      return { ok: false, msg: 'monthly 触发需要 days（1-31 的日期数组）' };
    }
    job._lastFiredMinute = '';
  } else if (t.type === 'event') {
    if (_eb && t.topic) {
      job.unsub = _eb.subscribe(String(t.topic), (evt) => { if (job.enabled) _fire(jobId, 'event', evt); });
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
  if (j.unsub) { try { j.unsub(); } catch (_) {} }
  _jobs.delete(jobId); _persistJobs(); return { ok: true };
}

// 宿主关停/测试清理：停 ticker、清全部计时器与事件订阅，并停止自动落盘。
// 纯新增导出，不改变既有调用方行为（宿主未调用时一切照旧）。
function dispose() {
  if (_ticker) { clearInterval(_ticker); _ticker = null; }
  for (const j of _jobs.values()) {
    if (j.timer) { clearTimeout(j.timer); clearInterval(j.timer); j.timer = null; }
    if (j.unsub) { try { j.unsub(); } catch (_) {} j.unsub = null; }
  }
  _jobs.clear();
  _storePath = null;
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

module.exports = { initScheduler, register, pause, resume, remove, runNow, list, snapshot, dispose };
