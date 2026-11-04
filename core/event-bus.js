// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P4-① 子系统间消息总线（2026-09-20）
// 职责：子系统 / 宿主 / AutoBuddy 之间的「事件管道」，把现有四块地基（task-bus 并发 /
//   subsystem-host 宿主 / hermes cron 定时 / relay 推送）连成一张网，供编排(P4-②)与通知(P4-③)消费。
// 设计原则（延续 P3）：非破坏、可观测优先。
//   - 各事件源只是「多发一条事件到总线」，原有逻辑零改动
//   - 环形缓冲保留最近 N 条，供真机体检/监控面板回放
//   - 主进程订阅 + 可选广播到渲染进程（监控面板实时看事件流）
'use strict';
const { EventEmitter } = require('events');

const RING_MAX = 500; // 环形缓冲容量
const EB_GUARD_TIMEOUT_MS = 2000; // 单个前置守卫最长等待，超时按放行处理

class EventBus {
  constructor() {
    this._ee = new EventEmitter();
    this._ee.setMaxListeners(100); // 多子系统订阅，放宽默认 10 上限
    this._ring = [];               // 最近事件环形缓冲
    this._seq = 0;
    this._stats = new Map();       // topic -> 发布次数
    this._log = () => {};
    this._broadcast = null;        // 可选：广播到渲染进程 (channel) => void
    this._guards = new Map();      // C.151：topic -> 前置守卫数组（动作发射前征询）
  }

  init(opts = {}) {
    if (opts.log) this._log = opts.log;
    if (opts.broadcast) this._broadcast = opts.broadcast;
  }

  // 发布事件：topic 形如 'task.done' / 'host.crash' / 'cron.fired' / 'yk.event'
  publish(topic, payload = {}, source = 'unknown') {
    const evt = { seq: ++this._seq, topic, payload, source, ts: Date.now() };
    this._ring.push(evt);
    if (this._ring.length > RING_MAX) this._ring.shift();
    this._stats.set(topic, (this._stats.get(topic) || 0) + 1);
    try { this._ee.emit(topic, evt); } catch (e) { this._log('WARN', `[EB] 订阅者异常 topic=${topic}: ${e.message}`); }
    try { this._ee.emit('*', evt); } catch (_) {} // 通配订阅（监控面板用）
    if (this._broadcast) { try { this._broadcast('eb:event', evt); } catch (_) {} }
    return evt.seq;
  }

  // ===== C.151（P1-②）：前置守卫 —— 给「动作发射前」装否决权 =====
  // 原来只有 publish（事后播报），订阅方只能"知道"，拦不住。这里补上"发射前先问一声"。
  // 语义：guard(topic, fn) 注册；publishGuarded 先跑完守卫链，全过才真正 publish。
  //   任一守卫明确拒绝（返回 false 或 {allow:false}）⇒ 原动作不执行，改发 eb.blocked 留痕。
  // 容错：守卫抛异常 / 超时 一律按【放行】处理并记 WARN。
  //   守卫是外挂代码，不能因为它的 bug 把整个产品锁死（可用性优先）；只有明确拒绝才算拒绝。
  guard(topic, handler, opts = {}) {
    const t = String(topic || '*');
    if (typeof handler !== 'function') return () => {};
    if (!this._guards.has(t)) this._guards.set(t, []);
    const rec = {
      handler,
      label: String((opts && opts.label) || ''),
      timeoutMs: Math.max(100, Number(opts && opts.timeoutMs) || EB_GUARD_TIMEOUT_MS),
    };
    this._guards.get(t).push(rec);
    return () => {
      try {
        const arr = this._guards.get(t);
        if (!arr) return;
        const i = arr.indexOf(rec);
        if (i >= 0) arr.splice(i, 1);
        if (!arr.length) this._guards.delete(t);
      } catch (_) {}
    };
  }

  // 逐个问守卫：先问本 topic 的，再问通配 '*' 的。返回 { allow, by, reason }
  async checkGuards(topic, payload = {}, source = 'unknown') {
    const chain = [];
    const own = this._guards.get(topic);
    if (own) chain.push(...own);
    const all = this._guards.get('*');
    if (all) chain.push(...all);
    if (!chain.length) return { allow: true, checked: 0 };

    for (const rec of chain) {
      const ctx = { topic, payload, source };
      let r = undefined;
      let timer = null;
      try {
        r = await Promise.race([
          Promise.resolve().then(() => rec.handler(ctx)),
          new Promise((res) => { timer = setTimeout(() => res('__EB_TIMEOUT__'), rec.timeoutMs); }),
        ]);
      } catch (e) {
        this._log('WARN', '[EB] 守卫异常（按放行处理）topic=' + topic + ' label=' + (rec.label || '-') + ': ' + (e && e.message));
        continue;
      } finally {
        if (timer) { try { clearTimeout(timer); } catch (_) {} }
      }
      if (r === '__EB_TIMEOUT__') {
        this._log('WARN', '[EB] 守卫超时（按放行处理）topic=' + topic + ' label=' + (rec.label || '-') + ' ' + rec.timeoutMs + 'ms');
        continue;
      }
      if (r === false) return { allow: false, by: rec.label || 'guard', reason: 'blocked' };
      if (r && typeof r === 'object' && r.allow === false) {
        return { allow: false, by: String(r.by || rec.label || 'guard'), reason: String(r.reason || 'blocked') };
      }
    }
    return { allow: true, checked: chain.length };
  }

  // 带守卫的发布：先问后发。被拒时不执行原动作，改发 eb.blocked 留痕（谁拦的、为什么）。
  async publishGuarded(topic, payload = {}, source = 'unknown') {
    let v;
    try { v = await this.checkGuards(topic, payload, source); }
    catch (e) { v = { allow: true, checked: 0, error: e && e.message }; }
    if (!v.allow) {
      try {
        this.publish('eb.blocked', { topic, source, by: v.by, reason: v.reason, payload: this._brief(payload) }, 'event-bus');
      } catch (_) {}
      this._log('WARN', '[EB] 动作已被前置守卫拦下 topic=' + topic + ' by=' + v.by + ' reason=' + v.reason);
      return { ok: false, blocked: true, topic, by: v.by, reason: v.reason };
    }
    return { ok: true, seq: this.publish(topic, payload, source) };
  }

  // 被拦记录里的 payload 只留摘要，别把整个大对象塞进环形缓冲
  _brief(p) {
    try {
      if (!p || typeof p !== 'object') return p;
      const o = {};
      let n = 0;
      for (const k of Object.keys(p)) {
        if (n++ >= 12) break;
        const v = p[k];
        o[k] = (v && typeof v === 'object') ? '[' + (Array.isArray(v) ? 'array' : 'object') + ']' : v;
      }
      return o;
    } catch (_) { return '[unserializable]'; }
  }

  // 守卫清单：供真机体检 / 监控面板看"谁在把门"
  guards() {
    const out = [];
    for (const [t, arr] of this._guards.entries()) {
      for (const r of arr) out.push({ topic: t, label: r.label || '', timeoutMs: r.timeoutMs });
    }
    return out;
  }

  // 订阅：返回取消函数
  subscribe(topic, handler) {
    this._ee.on(topic, handler);
    return () => { try { this._ee.off(topic, handler); } catch (_) {} };
  }

  // 回放最近事件（可按 topic 过滤）
  recent(limit = 100, topicFilter = null) {
    let arr = this._ring;
    if (topicFilter) arr = arr.filter((e) => e.topic === topicFilter || e.topic.startsWith(topicFilter + '.'));
    return arr.slice(-Math.max(1, limit));
  }

  // 快照：供真机体检 / 监控面板
  snapshot() {
    return {
      ringSize: this._ring.length,
      seq: this._seq,
      topics: [...this._stats.entries()].map(([topic, count]) => ({ topic, count })),
      listenerCount: this._ee.eventNames().reduce((n, name) => n + this._ee.listenerCount(name), 0),
      guardCount: this.guards().length, // C.151：当前生效的前置守卫数
    };
  }
}

// 单例
const bus = new EventBus();
module.exports = bus;
