// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// DaNiu-AI 壳 —— P3 任务总线（2026-08-31）
// P4-①：接入消息总线 event-bus（任务入队/完成发事件，供编排/通知消费）。
// 非破坏：只在关键节点多发一条事件，调度逻辑零改动。
let _eb = null; try { _eb = require('./event-bus'); } catch (_) { _eb = null; }
const _pub = (topic, payload) => { try { if (_eb) _eb.publish(topic, payload, 'task-bus'); } catch (_) {} };
// 统一并发调度：
//   - CPU 密集池：并发 2，单子系统配额 1（同子系统任务串行 FIFO）
//   - IO 池：并发 8，单子系统配额 3
//   - 引擎心跳不进总线（yk 1s tick 独立）
//   - start 单飞：dsh/claw/hermes 并发 start 共享同一个 promise，杜绝双实例抢端口
class TaskBus {
  constructor(opts = {}) {
    this.cpuLimit = opts.cpuLimit || 2;
    this.ioLimit = opts.ioLimit || 8;
    this.cpuPerSub = 1;   // 单子系统 CPU 池配额
    this.ioPerSub = 3;    // 单子系统 IO 池配额
    this.cpuRunning = 0;  this.cpuQueue = [];
    this.ioRunning = 0;   this.ioQueue = [];
    this.subCpuCount = new Map(); // subId -> 运行中数量
    this.subIoCount = new Map();
    this.tasks = new Map();       // taskId -> { status, startedAt, sub, pool }
    this._seq = 0;
  }

  _tryDrain() {
    // CPU 池
    while (this.cpuRunning < this.cpuLimit && this.cpuQueue.length) {
      // 找队列里第一个「子系统配额未满」的任务（跳过被配额卡住的，防队头阻塞）
      const idx = this.cpuQueue.findIndex((t) => (this.subCpuCount.get(t.sub) || 0) < this.cpuPerSub);
      if (idx < 0) break;
      const t = this.cpuQueue.splice(idx, 1)[0];
      this.cpuRunning++;
      this.subCpuCount.set(t.sub, (this.subCpuCount.get(t.sub) || 0) + 1);
      t.status = 'running'; t.startedAt = Date.now();
      _pub('task.start', { id: t.id, sub: t.sub, pool: 'cpu', name: t.name });
      Promise.resolve()
        .then(t.fn)
        .then((r) => { _pub('task.done', { id: t.id, sub: t.sub, pool: 'cpu', name: t.name, ok: true, ms: Date.now() - t.startedAt }); t.resolve({ ok: true, result: r }); })
        .catch((e) => { _pub('task.done', { id: t.id, sub: t.sub, pool: 'cpu', name: t.name, ok: false, msg: e.message }); t.resolve({ ok: false, msg: e.message }); })
        .finally(() => {
          this.cpuRunning--;
          this.subCpuCount.set(t.sub, Math.max(0, (this.subCpuCount.get(t.sub) || 1) - 1));
          t.status = 'done';
          this._tryDrain();
        });
    }
    // IO 池（同构）
    while (this.ioRunning < this.ioLimit && this.ioQueue.length) {
      const idx = this.ioQueue.findIndex((t) => (this.subIoCount.get(t.sub) || 0) < this.ioPerSub);
      if (idx < 0) break;
      const t = this.ioQueue.splice(idx, 1)[0];
      this.ioRunning++;
      this.subIoCount.set(t.sub, (this.subIoCount.get(t.sub) || 0) + 1);
      t.status = 'running'; t.startedAt = Date.now();
      _pub('task.start', { id: t.id, sub: t.sub, pool: 'io', name: t.name });
      Promise.resolve()
        .then(t.fn)
        .then((r) => { _pub('task.done', { id: t.id, sub: t.sub, pool: 'io', name: t.name, ok: true, ms: Date.now() - t.startedAt }); t.resolve({ ok: true, result: r }); })
        .catch((e) => { _pub('task.done', { id: t.id, sub: t.sub, pool: 'io', name: t.name, ok: false, msg: e.message }); t.resolve({ ok: false, msg: e.message }); })
        .finally(() => {
          this.ioRunning--;
          this.subIoCount.set(t.sub, Math.max(0, (this.subIoCount.get(t.sub) || 1) - 1));
          t.status = 'done';
          this._tryDrain();
        });
    }
  }

  /**
   * 提交任务
   * @param {string} subId 子系统 id
   * @param {'cpu'|'io'} pool 池类型
   * @param {Function} fn async 任务体
   * @param {string} name 任务名（日志用）
   * @returns {Promise<{ok:boolean, result?:any, msg?:string}>}
   */
  submit(subId, pool, fn, name = '') {
    const t = {
      id: `T${++this._seq}`, sub: subId, pool, fn, name,
      status: 'queued', enqueuedAt: Date.now(),
      resolve: null,
    };
    const p = new Promise((res) => { t.resolve = res; });
    (pool === 'io' ? this.ioQueue : this.cpuQueue).push(t);
    this.tasks.set(t.id, t);
    this._tryDrain();
    return p;
  }

  stats() {
    return {
      cpu: { running: this.cpuRunning, queued: this.cpuQueue.length, limit: this.cpuLimit },
      io: { running: this.ioRunning, queued: this.ioQueue.length, limit: this.ioLimit },
      active: [...this.tasks.values()].filter((t) => t.status !== 'done').map((t) => ({ id: t.id, sub: t.sub, pool: t.pool, status: t.status, name: t.name })),
    };
  }
}

// start 单飞包装器：并发调用共享同一个 promise
function singleFlight(fnHolder, key, startFn) {
  if (fnHolder._inflight && fnHolder._inflight[key]) return fnHolder._inflight[key];
  const p = Promise.resolve().then(startFn).finally(() => {
    if (fnHolder._inflight) delete fnHolder._inflight[key];
  });
  fnHolder._inflight = fnHolder._inflight || {};
  fnHolder._inflight[key] = p;
  return p;
}

module.exports = { TaskBus, singleFlight };
