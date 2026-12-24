// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// B2 (C.800): scheduler action whitelist + allowRawJs migration switch.
// No network, no third-party packages. Default档 keeps existing behavior;
// tightened档 rejects arbitrary JS at registration and at persisted reload.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function freshScheduler(t, opts = {}) {
  const mod = path.join(ROOT, 'core', 'scheduler.js');
  delete require.cache[require.resolve(mod)];
  const sched = require(mod);
  const storePath = opts.storePath || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sched-b2-')), 'sched-jobs.json');
  const runs = [];
  const logs = [];
  sched.initScheduler({
    orchestrator: opts.orchestrator || { run: async (plan) => { runs.push(plan); return { ok: true, runId: 'R' + runs.length }; } },
    storePath,
    log: (lvl, msg) => logs.push(lvl + ' ' + msg),
    ...opts.init,
  });
  t.after(() => { sched.dispose(); delete require.cache[require.resolve(mod)]; });
  return { sched, runs, logs };
}

function cfg(over = {}) {
  return {
    name: 'demo',
    plan: { name: 'p', steps: [{ id: 's1', sub: 'demo', name: 'step', run: 'return 1;', needs: [] }] },
    trigger: { type: 'interval', everyMs: 60000 },
    ...over,
  };
}

test('B2: default档 (allowRawJs=true) still accepts raw JS — backward compatible', (t) => {
  const { sched } = freshScheduler(t);
  const r = sched.register(cfg());
  assert.equal(r.ok, true, 'default档必须保持现有行为');
});

test('B2: tightened档 rejects raw JS at registration', (t) => {
  const { sched } = freshScheduler(t, { init: { allowRawJs: false } });
  const r = sched.register(cfg());
  assert.equal(r.ok, false);
  assert.match(r.msg, /allowRawJs=false/);
  assert.equal(sched.list().length, 0);
});

test('B2: structured action runs via allowedActions whitelist', async (t) => {
  let seenArgs = null;
  // 本用例的 orchestrator 必须真正执行 step.run(ctx)，才能验证动作被白名单路由到处理器
  const { sched } = freshScheduler(t, {
    orchestrator: { run: async (plan) => { for (const st of plan.steps) await st.run({}); return { ok: true, runId: 'R1' }; } },
    init: {
      allowedActions: {
        'demo.hello': (ctx, args) => { seenArgs = args; return 'world'; },
      },
      allowRawJs: false,
    },
  });
  const r = sched.register(cfg({
    plan: { steps: [{ id: 's1', sub: 'demo', run: JSON.stringify({ call: 'demo.hello', args: { x: 7 } }) }] },
  }));
  assert.equal(r.ok, true);
  assert.equal(sched.runNow(r.jobId).ok, true);
  for (let i = 0; i < 50 && seenArgs === null; i++) await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(seenArgs, { x: 7 });
});

test('B2: structured action with unregistered name rejected at registration', (t) => {
  const { sched } = freshScheduler(t, {
    init: { allowedActions: { 'known.act': () => 'x' }, allowRawJs: false },
  });
  const r = sched.register(cfg({
    plan: { steps: [{ id: 's1', sub: 'demo', run: JSON.stringify({ call: 'unknown.act' }) }] },
  }));
  assert.equal(r.ok, false);
  assert.match(r.msg, /动作未注册/);
});

test('B2: tightened档 persists then reload skips raw-JS and bad actions, keeps valid', (t) => {
  const storePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sched-b2-store-')), 'sched-jobs.json');
  {
    const { sched } = freshScheduler(t, {
      storePath,
      init: { allowedActions: { 'ok.act': () => 'ok' }, allowRawJs: false },
    });
    assert.equal(sched.register(cfg({
      plan: { steps: [{ id: 's1', sub: 'demo', run: JSON.stringify({ call: 'ok.act' }) }] },
    })).ok, true);
    // 篡改：注入一条自由 JS + 一条未注册动作
    const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    data.jobs.push({ id: 'J90', name: 'raw', plan: { steps: [{ id: 's1', sub: 'demo', run: 'require("fs")' }] }, trigger: { type: 'daily', time: '06:00' }, enabled: true });
    data.jobs.push({ id: 'J91', name: 'ghost', plan: { steps: [{ id: 's1', sub: 'demo', run: JSON.stringify({ call: 'ghost.act' }) }] }, trigger: { type: 'daily', time: '07:00' }, enabled: true });
    fs.writeFileSync(storePath, JSON.stringify(data));
  }
  {
    const { sched, logs } = freshScheduler(t, {
      storePath,
      init: { allowedActions: { 'ok.act': () => 'ok' }, allowRawJs: false },
    });
    const names = sched.list().map((j) => j.name).sort();
    assert.deepEqual(names, ['demo']);
    assert.ok(logs.some((l) => l.includes('校验不通过')), '被拒绝的持久化任务必须留痕');
  }
});

test('B2: hydrate is fail-closed — tampered raw JS never executes even if registered under old档', (t) => {
  const storePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sched-b2-hyd-')), 'sched-jobs.json');
  // 先在默认档（allowRawJs=true）注册自由 JS 并落盘，再以收紧档重启：
  // 回灌校验必须拦住它，即使文件里已存在。
  {
    const { sched } = freshScheduler(t, { storePath });
    assert.equal(sched.register(cfg()).ok, true);
  }
  {
    const { sched, logs } = freshScheduler(t, {
      storePath,
      init: { allowRawJs: false },
    });
    assert.equal(sched.list().length, 0, '收紧档重启后自由 JS 任务不得恢复');
    assert.ok(logs.some((l) => l.includes('allowRawJs=false')));
  }
});

test('B2: default档 raw-JS path emits migration WARN once after a run', async (t) => {
  const { sched, logs } = freshScheduler(t);
  const r = sched.register(cfg());
  assert.equal(r.ok, true);
  assert.equal(sched.runNow(r.jobId).ok, true);
  // _fire 是异步的，等它跑到 _hydrate（首次走自由 JS 时发迁移 WARN）
  for (let i = 0; i < 50 && !logs.some((l) => l.includes('自由 JS')); i++) {
    await new Promise((res) => setTimeout(res, 20));
  }
  assert.ok(logs.some((l) => l.includes('自由 JS') && l.includes('WARN')), '自由 JS 路径必须提示迁移');
});

