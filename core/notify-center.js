// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P4-③ 统一通知中心（2026-09-20）
// 职责：把 event-bus 上的关键事件（任务完成/崩溃熔断/编排结果/云朵引擎事件）收口，
//   按优先级路由到三个出口：桌面系统通知 / AutoBuddy 气泡 / relay→小程序。
// 对标 WorkBuddy「完成后直接呈现可验收成果 + 远程推送」。
// 设计（延续 P3/P4 非破坏）：
//   - 只订阅 event-bus，不改任何事件源；事件源零感知
//   - 优先级路由表可配：high → 桌面通知+气泡+小程序；normal → 气泡；low → 仅记录
//   - 通知去抖：同 topic+同 key 在 N 秒内只发一次（防崩溃风暴刷通知）
//   - 出口都是「尽力而为」：桌面通知失败降级气泡、relay 不在线只记录，绝不因通知失败影响业务
'use strict';

let _eb = null;
let _log = () => {};
let _notify = null;      // (title, body) => void  桌面系统通知
let _bubble = null;      // (msg) => void          AutoBuddy 气泡（广播到渲染进程）
let _relay = null;       // (payload) => void      relay→小程序推送
let _seq = 0;
const _sent = new Map(); // 去抖：dedupeKey -> ts
const DEDUPE_MS = 30000; // 同 key 30s 内只发一次

// 优先级路由表：topic 前缀 → { level, title, bodyFn }
// level: high=桌面+气泡+小程序 / normal=气泡 / low=仅记录
const ROUTES = [
  { match: /^orch\.done$/, level: 'high', title: (e) => `编排任务完成：${e.payload.name || e.payload.runId}`, body: (e) => `状态 ${e.payload.status}，耗时 ${e.payload.ms}ms` },
  { match: /^orch\.fail$/, level: 'high', title: () => '编排任务失败', body: (e) => `${e.payload.stepId || ''} ${e.payload.msg || ''}` },
  { match: /^task\.done$/, level: 'low', title: (e) => `任务完成：${e.payload.name || e.payload.id}`, body: (e) => `${e.payload.sub} ${e.payload.ok ? '成功' : '失败'}` },
  { match: /^host\.crash$/, level: 'high', title: () => '子系统崩溃告警', body: (e) => `${e.payload.id} 崩溃（10min第${e.payload.crashes}次${e.payload.fused ? '，已熔断' : ''}）`, dedupe: (e) => 'crash:' + e.payload.id },
  { match: /^yk\.sessionExpired$/, level: 'high', title: () => '店铺登录已过期', body: (e) => '请重新登录店铺后台', dedupe: (e) => 'yk:expired' },
  { match: /^yk\.login$/, level: 'normal', title: () => '店铺已登录', body: () => '' },
  { match: /^yk\.logout$/, level: 'normal', title: () => '店铺已登出', body: () => '' },
  // P4-④ 调度器事件：定时/事件触发的编排结果
  { match: /^sched\.done$/, level: 'high', title: (e) => `定时任务完成：${e.payload.name || e.payload.jobId}`, body: (e) => `触发方式 ${e.payload.why}，编排 ${e.payload.runId} ${e.payload.ok ? '成功' : '失败'}` },
  { match: /^sched\.fail$/, level: 'high', title: () => '定时任务失败', body: (e) => `${e.payload.name || e.payload.jobId} ${e.payload.msg || ''}` },
  // MON-001 延伸（C.238）：底部监控面板发现「本地服务掉线/恢复」时上报的事件。
  //   刻意用 normal（AutoBuddy 气泡）而不是 high（桌面通知 + 小程序推送）：
  //   服务掉线往往只是客户没装/没启动某个子系统，弹系统通知太吵；气泡够醒目又不打扰。
  //   这是渲染层发的（source=monitor-panel），topic 前缀 panel. 不在系统级前缀黑名单里，能过守卫。
  { match: /^panel\.service-down$/, level: 'normal',
    title: (e) => `本地服务掉线：${(e.payload && e.payload.name) || (e.payload && e.payload.id) || '未知'}`,
    body: (e) => `${(e.payload && e.payload.port) ? ('端口 ' + e.payload.port + ' 不再监听') : '端口未知'}；要用它请到监控面板看明细`,
    dedupe: (e) => 'svc:' + ((e.payload && e.payload.id) || '') },
  { match: /^panel\.service-up$/, level: 'low',
    title: (e) => `本地服务恢复：${(e.payload && e.payload.name) || ''}`,
    body: (e) => `${(e.payload && e.payload.port) ? ('127.0.0.1:' + e.payload.port) : ''}` },
];

function _route(topic) { return ROUTES.find((r) => r.match.test(topic)) || null; }

function _shouldSend(dedupeKey) {
  if (!dedupeKey) return true;
  const now = Date.now();
  const last = _sent.get(dedupeKey);
  if (last && now - last < DEDUPE_MS) return false;
  _sent.set(dedupeKey, now);
  return true;
}

function _dispatch(level, title, body, payload) {
  const msg = { seq: ++_seq, level, title, body, ts: Date.now() };
  try { if (level === 'high' && _notify) _notify(title, body); } catch (e) { _log('WARN', `[notify] 桌面通知失败: ${e.message}`); }
  try { if ((level === 'high' || level === 'normal') && _bubble) _bubble(msg); } catch (_) {}
  try { if (level === 'high' && _relay) _relay({ type: 'notify', title, body, payload }); } catch (_) {}
  _log('INFO', `[notify] ${level} ${title} ${body || ''}`);
  return msg;
}

function initNotifyCenter(opts = {}) {
  if (opts.eventBus) _eb = opts.eventBus;
  if (opts.log) _log = opts.log;
  if (opts.notify) _notify = opts.notify;
  if (opts.bubble) _bubble = opts.bubble;
  if (opts.relay) _relay = opts.relay;
  if (!_eb) { _log('WARN', '[notify] 无 eventBus，通知中心未启动'); return; }
  // 订阅全部事件，按路由表分发
  _eb.subscribe('*', (evt) => {
    try {
      const r = _route(evt.topic);
      if (!r) return;
      const dedupeKey = r.dedupe ? r.dedupe(evt) : null;
      if (dedupeKey && !_shouldSend(dedupeKey)) return;
      _dispatch(r.level, typeof r.title === 'function' ? r.title(evt) : r.title, typeof r.body === 'function' ? r.body(evt) : r.body, evt.payload);
    } catch (e) { _log('WARN', `[notify] 分发异常 topic=${evt.topic}: ${e.message}`); }
  });
  _log('INFO', `[notify] 通知中心已启动，路由规则 ${ROUTES.length} 条`);
}

// 主动发一条通知（供 IPC / 编排器直接调用）
function send(level, title, body, payload) { return _dispatch(level, title, body, payload); }
function routes() { return ROUTES.map((r) => ({ level: r.level, match: String(r.match) })); }
function snapshot() { return { seq: _seq, dedupeSize: _sent.size, routes: routes() }; }

module.exports = { initNotifyCenter, send, routes, snapshot };
