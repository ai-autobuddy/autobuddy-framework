// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
//
// 可运行的最小宿主示例：只用框架的「任务总线」把并发调度跑起来。
//
// 这个示例刻意不含 Electron、不含网络、不含任何第三方依赖 —— 只演示一件事：
// 把任务丢进总线，它按 CPU / IO 两池分开限流、按子系统配额串行、超时必定归还池位。
//
// 跑法：
//   node examples/sample-minimal-host/index.js
//
// 期望输出：能看到 CPU 池同时只跑 2 个、IO 池最多 8 个，且超时任务会被标记并从池位里放掉。
'use strict';

const path = require('path');

// 直接引用框架的 core 目录（真实接入时按你自己的目录结构调整）
const CORE = path.resolve(__dirname, '../../core');
const { TaskBus } = require(path.join(CORE, 'task-bus.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // taskTimeoutMs 默认 180s。示例调小到 300ms，好让超时路径在几秒内演示完。
  const bus = new TaskBus({
    cpuLimit: 2,        // CPU 密集池并发
    ioLimit: 8,         // IO 池并发
    taskTimeoutMs: 300, // 本例：超过 300ms 未返回即判超时（生产用默认 180s）
  });

  console.log('任务总线已就绪');
  console.log(`  CPU 池并发 ${bus.cpuLimit} ・ 单子系统配额 ${bus.cpuPerSub}`);
  console.log(`  IO  池并发 ${bus.ioLimit} ・ 单子系统配额 ${bus.ioPerSub}`);
  console.log(`  任务超时 ${bus.taskTimeoutMs}ms（超时也会归还池位）\n`);

  // ---------- 1. CPU 池：投 6 个任务，观察只有 2 个同时在跑 ----------
  console.log('[1] CPU 池 —— 投 6 个任务，并发上限 2');
  const cpuJobs = [];
  for (let i = 1; i <= 6; i++) {
    cpuJobs.push(bus.submit('demo-sub', 'cpu', async () => {
      console.log(`    CPU#${i} 开始`);
      await sleep(120);           // 模拟 120ms 的计算
      console.log(`    CPU#${i} 结束`);
      return `cpu-${i}`;
    }, `demo-cpu-${i}`));
  }
  const cpuResults = await Promise.all(cpuJobs);
  console.log(`  → 全部完成：${cpuResults.filter((r) => r.ok).length}/6\n`);

  // ---------- 2. IO 池：同一子系统配额 3，投 7 个任务 ----------
  console.log('[2] IO 池 —— 同一子系统投 7 个任务，单子系统配额 3');
  const ioJobs = [];
  for (let i = 1; i <= 7; i++) {
    ioJobs.push(bus.submit('demo-sub', 'io', async () => {
      console.log(`    IO#${i} 开始`);
      await sleep(100);
      console.log(`    IO#${i} 结束`);
      return `io-${i}`;
    }, `demo-io-${i}`));
  }
  await Promise.all(ioJobs);
  console.log('  → 全部完成（单子系统同时最多 3 个）\n');

  // ---------- 3. 超时：投一个永不返回的任务，验证池位归还 ----------
  // 超时句柄内部做了 unref（不阻塞进程退出），纯 Node 脚本里若无其它活计时，事件循环会提前
  // 收工、超时回调不再触发。这里挂一个「保活定时器」把事件循环撑到演示结束，
  // 等价于真实宿主里常驻的 Electron 事件循环。
  const _keepAlive = setInterval(() => {}, 200);

  console.log('[3] 超时路径 —— 投一个永不返回的任务');
  const stuck = await bus.submit('bad-sub', 'io', () => new Promise(() => { /* 永不 settle */ }), 'never-returns');
  console.log(`  返回值：ok=${stuck.ok} code=${stuck.code} timeout=${stuck.timeout === true}`);
  console.log(`  提示：${stuck.msg}`);

  // 关键断言：超时之后池位必须已归还，否则后续任务会被永久堵住
  const after = bus.stats();
  console.log(`  池位状态：IO 运行中 ${after.io.running} ・ 队列 ${after.io.queued}`);
  if (after.io.running !== 0) {
    console.error('  ✗ 池位没有归还 —— 这正是该机制要防的故障');
    process.exitCode = 1;
  } else {
    console.log('  ✓ 池位已归还，后续任务不会被堵\n');
  }

  // ---------- 4. 池位归还后再投一个，确认能正常跑 ----------
  console.log('[4] 归还后的可用性 —— 再投一个 IO 任务');
  const after2 = await bus.submit('demo-sub', 'io', async () => {
    await sleep(50);
    return 'still-works';
  }, 'after-timeout');
  console.log(`  → ok=${after2.ok} result=${after2.result}`);
  if (!after2.ok) {
    console.error('  ✗ 超时之后池位仍不可用');
    process.exitCode = 1;
  } else {
    console.log('  ✓ 超时不影响后续任务\n');
  }

  clearInterval(_keepAlive);
  console.log('全部演示完成。');
}

main().catch((e) => {
  console.error('示例运行失败：', e && e.message ? e.message : e);
  process.exitCode = 1;
});
