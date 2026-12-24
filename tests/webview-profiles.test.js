// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// B3（C.801）—— WebView/WebContentsView 权限档位表：缺省最严、过渡档显式、
// will-attach-webview 按分区归属套档、非过渡档剥离 preload 旁路。纯 Node，无 Electron 运行时。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const wp = require(path.join(ROOT, 'core', 'webview-profiles.js'));

function apply(prefs, profId, preload) {
  // 复制一份避免污染
  const p = Object.assign({}, prefs);
  const changed = wp.applyProfile(p, wp.webviewProfile(profId), preload || null);
  return { p, changed };
}

test('B3: default profile is strict (sandbox on, no preload, no node)', (t) => {
  const prof = wp.webviewProfile('any-random-id');
  assert.equal(prof.sandbox, true);
  assert.equal(prof.preload, false);
  assert.equal(prof.nodeIntegration, false);
  // 未登记 id 一律最严档
  const r = apply({ sandbox: false, nodeIntegration: true, preload: '/evil.js' }, 'unlisted');
  assert.equal(r.p.sandbox, true, '未登记 id 必须把 sandbox 拉回 true');
  assert.equal(r.p.nodeIntegration, false);
  assert.equal(r.p.preload, undefined, '未登记 id 必须剥离 preload');
  assert.ok(r.changed.includes('preload-stripped'));
});

test('B3: contextIsolation is forced on regardless', (t) => {
  const r = apply({ contextIsolation: false }, 'unlisted');
  assert.equal(r.p.contextIsolation, true);
});

test('B3: unknown partition id (webview without sub- partition) gets strictest', (t) => {
  // will-attach 里匹配不到 persist:sub-<id> 时 id 传 ''，应落最严档
  const r = apply({ sandbox: false, preload: '/x.js' }, '');
  assert.equal(r.p.sandbox, true);
  assert.equal(r.p.preload, undefined);
});

test('B3: registered transitional profile restores sandbox off + preload', (t) => {
  // 临时登记一个过渡档验证档位表确实生效（测后还原）
  wp.WEBVIEW_PROFILES['transit-x'] = { sandbox: false, preload: true, nodeIntegration: false };
  t.after(() => { delete wp.WEBVIEW_PROFILES['transit-x']; });
  const r = apply({ sandbox: true }, 'transit-x', '/preload.js');
  assert.equal(r.p.sandbox, false, '过渡档关沙箱应生效');
  assert.equal(r.p.preload, '/preload.js', '过渡档注入 preload');
});

test('B3: transitional profile with nodeIntegration still isolated by default', (t) => {
  wp.WEBVIEW_PROFILES['ni-x'] = { sandbox: false, preload: false, nodeIntegration: true };
  t.after(() => { delete wp.WEBVIEW_PROFILES['ni-x']; });
  const r = apply({}, 'ni-x');
  assert.equal(r.p.nodeIntegration, true, '仅显式登记的过渡档才放行 Node');
  const r2 = apply({ nodeIntegration: true }, 'not-registered');
  assert.equal(r2.p.nodeIntegration, false, '未登记一律关 Node');
});

test('B3: applyProfile never enables sandbox when not registered', (t) => {
  // 覆盖各种输入下缺省都保持沙箱开（只有登记过渡档才关）
  for (const base of [{}, { sandbox: true }, { sandbox: false }, { sandbox: undefined }]) {
    const r = apply(base, 'unlisted-id');
    assert.equal(r.p.sandbox, true);
  }
});
