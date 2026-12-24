// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// B1 (C.799): scheduler structured validation regression tests.
// No network, no third-party packages. Only malformed input is rejected;
// valid jobs keep identical behavior (registered, persisted, executed).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// Each test gets a fresh scheduler module instance (module holds global state).
function freshScheduler(t, opts = {}) {
  const mod = path.join(ROOT, 'core', 'scheduler.js');
  delete require.cache[require.resolve(mod)];
  const sched = require(mod);
  const runs = [];
  const storePath = opts.storePath || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sched-store-')), 'sched-jobs.json');
  sched.initScheduler({
    orchestrator: opts.orchestrator || { run: async (plan) => { runs.push(plan); return { ok: true, runId: 'R' + runs.length }; } },
    storePath,
    log: opts.log || (() => {}),
  });
  t.after(() => {
    sched.dispose();
    delete require.cache[require.resolve(mod)];
  });
  return { sched, runs, storePath };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-sched-b1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return dir;
}

function validCfg(over = {}) {
  return {
    name: 'demo',
    plan: { name: 'p', steps: [{ id: 's1', sub: 'demo', name: 'step', run: 'return 1;', needs: [] }] },
    trigger: { type: 'interval', everyMs: 60000 },
    ...over,
  };
}

test('B1: valid interval job registers normally (no behavior change)', (t) => {
  const { sched } = freshScheduler(t);
  const r = sched.register(validCfg());
  assert.equal(r.ok, true);
  assert.equal(sched.list().length, 1);
  assert.equal(sched.list()[0].name, 'demo');
});

test('B1: valid daily/monthly/event/once triggers still accepted', (t) => {
  const { sched } = freshScheduler(t);
  const daily = sched.register(validCfg({ trigger: { type: 'daily', time: '09:30' } }));
  assert.equal(daily.ok, true);
  const monthly = sched.register(validCfg({ trigger: { type: 'monthly', days: [1, 15, 28], time: '08:00' } }));
  assert.equal(monthly.ok, true);
  const once = sched.register(validCfg({ trigger: { type: 'once', at: Date.now() + 3600e3 } }));
  assert.equal(once.ok, true);
  // event-bus may be absent in bare Node; register should fail gracefully, not crash
  const ev = sched.register(validCfg({ trigger: { type: 'event', topic: 'yk.login' } }));
  assert.equal(typeof ev.ok, 'boolean');
});

test('B1: invalid trigger.type rejected', (t) => {
  const { sched } = freshScheduler(t);
  const r = sched.register(validCfg({ trigger: { type: 'cron', expr: '* * * * *' } }));
  assert.equal(r.ok, false);
  assert.match(r.msg, /trigger.type/);
  assert.equal(sched.list().length, 0);
});

test('B1: non-finite once.at rejected', (t) => {
  const { sched } = freshScheduler(t);
  for (const at of [0, -5, 'abc', NaN, Infinity]) {
    const r = sched.register(validCfg({ trigger: { type: 'once', at } }));
    assert.equal(r.ok, false, `at=${at} must be rejected`);
  }
});

test('B1: interval below floor or absurdly large rejected', (t) => {
  const { sched } = freshScheduler(t);
  assert.equal(sched.register(validCfg({ trigger: { type: 'interval', everyMs: 100 } })).ok, false);
  assert.equal(sched.register(validCfg({ trigger: { type: 'interval', everyMs: 5000 } })).ok, true);
  assert.equal(sched.register(validCfg({ trigger: { type: 'interval', everyMs: 400 * 864e5 } })).ok, false);
});

test('B1: malformed HH:MM rejected', (t) => {
  const { sched } = freshScheduler(t);
  for (const time of ['24:00', '12:60', '9:30', '0930', '', 'ab:cd']) {
    assert.equal(sched.register(validCfg({ trigger: { type: 'daily', time } })).ok, false, `time=${time}`);
  }
});

test('B1: monthly days out of range or wrong type rejected', (t) => {
  const { sched } = freshScheduler(t);
  assert.equal(sched.register(validCfg({ trigger: { type: 'monthly', days: [0, 32], time: '08:00' } })).ok, false);
  assert.equal(sched.register(validCfg({ trigger: { type: 'monthly', days: [1.5], time: '08:00' } })).ok, false);
  assert.equal(sched.register(validCfg({ trigger: { type: 'monthly', days: ['1'], time: '08:00' } })).ok, false);
  assert.equal(sched.register(validCfg({ trigger: { type: 'monthly', days: [], time: '08:00' } })).ok, false);
});

test('B1: event topic oversized or empty rejected', (t) => {
  const { sched } = freshScheduler(t);
  assert.equal(sched.register(validCfg({ trigger: { type: 'event', topic: '' } })).ok, false);
  assert.equal(sched.register(validCfg({ trigger: { type: 'event', topic: 'x'.repeat(300) } })).ok, false);
});

test('B1: empty or oversized steps rejected', (t) => {
  const { sched } = freshScheduler(t);
  assert.equal(sched.register(validCfg({ plan: { steps: [] } })).ok, false);
  const many = Array.from({ length: 300 }, (_, i) => ({ id: 's' + i, sub: 'demo', run: 'return 1;' }));
  assert.equal(sched.register(validCfg({ plan: { steps: many } })).ok, false);
});

test('B1: run source over 64 KiB rejected', (t) => {
  const { sched } = freshScheduler(t);
  const big = 'return "' + 'a'.repeat(70 * 1024) + '";';
  const r = sched.register(validCfg({ plan: { steps: [{ id: 's1', sub: 'demo', run: big }] } }));
  assert.equal(r.ok, false);
  assert.match(r.msg, /64|上限|超过/);
});

test('B1: empty run string rejected', (t) => {
  const { sched } = freshScheduler(t);
  assert.equal(sched.register(validCfg({ plan: { steps: [{ id: 's1', sub: 'demo', run: '   ' }] } })).ok, false);
});

test('B1: duplicate step ids rejected', (t) => {
  const { sched } = freshScheduler(t);
  const r = sched.register(validCfg({ plan: { steps: [
    { id: 'dup', sub: 'demo', run: 'return 1;' },
    { id: 'dup', sub: 'demo', run: 'return 2;' },
  ] } }));
  assert.equal(r.ok, false);
  assert.match(r.msg, /重复/);
});

test('B1: invalid sub charset rejected, valid sub accepted', (t) => {
  const { sched } = freshScheduler(t);
  assert.equal(sched.register(validCfg({ plan: { steps: [{ id: 's1', sub: 'Bad Sub!', run: 'return 1;' }] } })).ok, false);
  assert.equal(sched.register(validCfg({ plan: { steps: [{ id: 's1', sub: 'ok_sub-2', run: 'return 1;' }] } })).ok, true);
  // missing sub falls back to 'scheduler' (valid)
  assert.equal(sched.register(validCfg({ plan: { steps: [{ id: 's1', run: 'return 1;' }] } })).ok, true);
});

test('B1: persisted jobs survive reload; tampered records are skipped', (t) => {
  const dir = tempDir(t);
  const storePath = path.join(dir, 'sched-jobs.json');
  {
    const { sched } = freshScheduler(t, { storePath });
    assert.equal(sched.register(validCfg()).ok, true);
    assert.equal(sched.register(validCfg({ name: 'second', trigger: { type: 'daily', time: '07:00' } })).ok, true);
    const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    assert.equal(data.jobs.length, 2);
    // tamper: empty run + bad trigger type on the two records
    data.jobs[0].plan.steps[0].run = '';
    data.jobs[1].trigger = { type: 'cron' };
    // inject one additional fully valid record that must still be restored
    data.jobs.push({
      id: 'J99', name: 'good', plan: { steps: [{ id: 's1', sub: 'demo', run: 'return 42;' }] },
      trigger: { type: 'daily', time: '06:00' }, enabled: true,
    });
    fs.writeFileSync(storePath, JSON.stringify(data));
  }
  {
    const { sched } = freshScheduler(t, { storePath });
    const names = sched.list().map((j) => j.name);
    assert.deepEqual(names, ['good']);
  }
});

test('B1: runNow executes registered plan end to end', async (t) => {
  const { sched, runs } = freshScheduler(t);
  const r = sched.register(validCfg());
  assert.equal(r.ok, true);
  assert.equal(sched.runNow(r.jobId).ok, true);
  // _fire is async internally; wait for orchestrator to have been called
  for (let i = 0; i < 50 && runs.length === 0; i++) await new Promise((res) => setTimeout(res, 20));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].steps[0].id, 's1');
  assert.equal(runs[0].steps[0].runSrc, 'return 1;');
});
