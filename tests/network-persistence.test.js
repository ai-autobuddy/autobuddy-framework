// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// Network quota and session persistence regression tests. No real network access.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const mcp = require(path.join(ROOT, 'server', 'mcp-protocol.js'));
const installer = require(path.join(ROOT, 'core', 'engine-installer.js'));
const { createUpdater } = require(path.join(ROOT, 'core', 'dn-updater.js'));
const { SessionStore } = require(path.join(ROOT, 'server', 'session-store.js'));

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-network-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return dir;
}

function response(chunks, statusCode, headers) {
  const res = Readable.from(chunks);
  res.statusCode = statusCode || 200;
  res.headers = headers || {};
  return res;
}

function mockHttps(t, handler) {
  const original = https.get;
  https.get = (url, options, callback) => {
    const opts = typeof options === 'function' ? {} : options;
    const cb = typeof options === 'function' ? options : callback;
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; return req; };
    const href = typeof url === 'string' || url instanceof URL
      ? String(url)
      : 'https://' + url.hostname + (url.port ? ':' + url.port : '') + url.path;
    queueMicrotask(() => handler(href, opts || {}, cb, req));
    return req;
  };
  t.after(() => { https.get = original; });
}

function updaterAt(dir) {
  return createUpdater({
    dataDir: dir,
    manifestUrl: 'https://updates.example.test/version.json',
    currentVersion: '1.0.0',
    log() {},
    BrowserWindow: { getAllWindows: () => [] },
  });
}

test('MCP UI: exact text limit passes, Unicode and binary overflow fail closed', async (t) => {
  const c = new mcp.McpConnection({ id: 'test' });
  c.tp = { async request() { return { result: c.fixture }; } };
  const exact = '<html>' + 'x'.repeat(mcp.MCP_MAX_UI_BYTES - 13) + '</html>';
  c.fixture = { contents: [{ uri: 'ui://test/exact', mimeType: 'text/html', text: exact }] };
  assert.equal((await c.readResource('ui://test/exact')).bytes, mcp.MCP_MAX_UI_BYTES);
  c.fixture = { contents: [
    { text: '汉'.repeat(mcp.MCP_MAX_UI_BYTES - 2) },
    { text: '汉' },
  ] };
  await assert.rejects(c.readResource('ui://test/unicode'), (e) => e.code === 'MCP_RESPONSE_TOO_LARGE');
  c.fixture = { contents: [{ blob: Buffer.alloc(mcp.MCP_MAX_UI_BYTES + 1).toString('base64') }] };
  await assert.rejects(c.readResource('ui://test/blob'), (e) => e.code === 'MCP_RESPONSE_TOO_LARGE');
  assert.throws(() => mcp.normalizeCallResult({ content: [{ type: 'resource', resource: { uri: 'ui://test/inline', text: 'x'.repeat(mcp.MCP_MAX_UI_BYTES + 1) } }] }), (e) => e.code === 'MCP_RESPONSE_TOO_LARGE');
});

test('MCP HTTP: streaming JSON and SSE work without using response.text()', async (t) => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  let usedText = false;
  global.fetch = async (url, init) => {
    const msg = JSON.parse(init.body);
    const payload = msg.method === 'sse'
      ? 'data: {"jsonrpc":"2.0","id":' + msg.id + ',"result":{"ok":true}}\n\n'
      : JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return new Response(payload, {
      status: 200,
      headers: { 'content-type': msg.method === 'sse' ? 'text/event-stream' : 'application/json' },
    });
  };
  // Guard the old primitive explicitly: a regression to r.text() fails this test.
  const originalText = global.Response.prototype.text;
  global.Response.prototype.text = async function () { usedText = true; return originalText.call(this); };
  t.after(() => { global.Response.prototype.text = originalText; });
  const tp = new mcp.HttpTransport({ url: 'https://mcp.example.test/rpc' });
  assert.deepEqual((await tp.request({ jsonrpc: '2.0', id: 1, method: 'json' }, 5000)).result, { ok: true });
  assert.deepEqual((await tp.request({ jsonrpc: '2.0', id: 2, method: 'sse' }, 5000)).result, { ok: true });
  assert.equal(usedText, false);
});

test('MCP HTTP: declared and chunked oversized bodies are rejected and cancelled', async (t) => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  let cancelled = 0;
  global.fetch = async () => {
    let pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls++;
        if (pulls > 8) return;
        controller.enqueue(new Uint8Array(2 * 1024 * 1024));
      },
      cancel() { cancelled++; },
    });
    return new Response(stream, { status: 200 });
  };
  const tp = new mcp.HttpTransport({ url: 'https://mcp.example.test/rpc' });
  await assert.rejects(tp.request({ jsonrpc: '2.0', id: 7, method: 'large' }, 5000), (e) => e.code === 'MCP_RESPONSE_TOO_LARGE');
  assert.ok(cancelled > 0, 'oversized response body must be cancelled');

  global.fetch = async () => new Response('{}', { status: 200, headers: { 'content-length': String(9 * 1024 * 1024) } });
  await assert.rejects(tp.request({ jsonrpc: '2.0', id: 8, method: 'declared' }, 5000), (e) => e.code === 'MCP_RESPONSE_TOO_LARGE');
});

test('engine download: streamed overflow destroys connection and removes partial file', async (t) => {
  const dir = temp(t);
  const dest = path.join(dir, 'engine.zip');
  let seenResponse;
  mockHttps(t, (url, opts, cb) => {
    seenResponse = response([Buffer.alloc(5), Buffer.alloc(5)]);
    cb(seenResponse);
  });
  await assert.rejects(installer.download('https://cdn.example.test/engine.zip', dest, { maxBytes: 8 }), (e) => e.code === 'DOWNLOAD_LIMIT_EXCEEDED');
  assert.equal(seenResponse.destroyed, true);
  assert.equal(fs.existsSync(dest), false);
});

test('engine download: normal exact-size transfer and streamed hash still work', async (t) => {
  const dir = temp(t);
  const dest = path.join(dir, 'engine.zip');
  const bytes = Buffer.from('ordinary-engine-data');
  const hash = crypto.createHash('sha256');
  mockHttps(t, (url, opts, cb) => cb(response([bytes], 200, { 'content-length': String(bytes.length) })));
  const out = await installer.download('https://cdn.example.test/engine.zip', dest, { maxBytes: bytes.length, hash });
  assert.equal(out.bytes, bytes.length);
  assert.equal(out.hashed, true);
  assert.equal(fs.readFileSync(dest).toString(), bytes.toString());
  assert.equal(hash.digest('hex'), crypto.createHash('sha256').update(bytes).digest('hex'));
});

test('engine download: Range ignored with HTTP 200 truncates old prefix and final hash verifies', async (t) => {
  const dir = temp(t);
  const dest = path.join(dir, 'part.zip');
  const body = Buffer.from('complete-fresh-package');
  fs.writeFileSync(dest, Buffer.from('obsolete-prefix'));
  let range = '';
  mockHttps(t, (url, opts, cb) => {
    range = opts.headers.Range;
    cb(response([body], 200, { 'content-length': String(body.length) }));
  });
  const out = await installer.downloadParts([{ name: 'part.zip', url: 'https://cdn.example.test/part.zip', path: dest, size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') }], { concurrency: 1 });
  assert.equal(out, body.length);
  assert.match(range, /^bytes=/);
  assert.equal(fs.readFileSync(dest).toString(), body.toString());
});

test('engine manifest: HTTPS is mandatory, oversized body stops before JSON parsing', async (t) => {
  await assert.rejects(installer.fetchManifest('http://cdn.example.test/', 'demo'), (e) => e.code === 'INSTALL_INSECURE_URL');
  let seenResponse;
  mockHttps(t, (url, opts, cb) => {
    seenResponse = response([Buffer.alloc(2049)]);
    cb(seenResponse);
  });
  await assert.rejects(installer.fetchManifest('https://cdn.example.test/', 'demo', { maxBytes: 2048 }), /额度/);
  assert.equal(seenResponse.destroyed, true);
});

test('engine manifest: normal JSON and HTTPS redirect remain supported', async (t) => {
  const visited = [];
  mockHttps(t, (url, opts, cb) => {
    visited.push(url);
    if (visited.length === 1) return cb(response([], 302, { location: '/final.json' }));
    cb(response([Buffer.from(JSON.stringify({ schema: 'dnai-pkg/1.0', id: 'demo' }))]));
  });
  const mf = await installer.fetchManifest('https://cdn.example.test/', 'demo');
  assert.equal(mf.id, 'demo');
  assert.equal(visited.length, 2);
});

async function updaterWithManifest(t, dir, manifest, packageChunks) {
  const updater = updaterAt(dir);
  let seenResponse;
  mockHttps(t, (url, opts, cb) => {
    if (url.endsWith('/version.json')) return cb(response([Buffer.from(JSON.stringify(manifest))]));
    seenResponse = response(packageChunks);
    cb(seenResponse);
  });
  const checked = await updater.check();
  assert.equal(checked.ok, true, checked.error);
  return { updater, getResponse: () => seenResponse };
}

test('updater: oversized package is stopped and .part is removed', async (t) => {
  const dir = temp(t);
  const { updater, getResponse } = await updaterWithManifest(t, dir, {
    version: '2.0.0', downloadUrl: 'https://cdn.example.test/setup.exe', sha256: '0'.repeat(64), size: 8,
  }, [Buffer.alloc(5), Buffer.alloc(5)]);
  const out = await updater.download();
  assert.equal(out.ok, false);
  assert.match(out.error, /额度/);
  assert.equal(getResponse().destroyed, true);
  assert.equal(fs.existsSync(path.join(dir, 'updates', 'setup.exe.part')), false);
  assert.equal(fs.existsSync(path.join(dir, 'updates', 'setup.exe')), false);
});

test('updater: valid package uses streamed SHA-256 and survives without whole-file read', async (t) => {
  const dir = temp(t);
  const body = Buffer.from('valid-installer-fixture');
  const { updater } = await updaterWithManifest(t, dir, {
    version: '2.0.0', downloadUrl: 'https://cdn.example.test/setup.exe',
    sha256: crypto.createHash('sha256').update(body).digest('hex'), size: body.length,
  }, [body.subarray(0, 5), body.subarray(5)]);
  const originalRead = fs.readFileSync;
  fs.readFileSync = function (file) {
    if (String(file).endsWith('.part')) throw new Error('whole package read is forbidden');
    return originalRead.apply(fs, arguments);
  };
  t.after(() => { fs.readFileSync = originalRead; });
  const out = await updater.download();
  assert.equal(out.ok, true, out.error);
  assert.equal(fs.readFileSync(out.file).toString(), body.toString());
  assert.equal(fs.existsSync(out.file + '.part'), false);
});

test('session JSON: normal CRUD and metadata persist across instances', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'sessions.json');
  const store = new SessionStore(file);
  assert.equal(store.useSqlite, false);
  assert.equal(store.save('one', [{ role: 'user', content: 'hello' }]), true);
  assert.equal(store.rename('one', 'renamed'), true);
  assert.equal(store.pin('one', true), true);
  assert.equal(store.star('one', true), true);
  assert.equal(store.setTags('one', ['work']), true);
  const reopened = new SessionStore(file);
  assert.equal(reopened.load('one')[0].content, 'hello');
  assert.equal(reopened.list()[0].title, 'renamed');
  assert.equal(reopened.list()[0].pinned, true);
  assert.equal(reopened.list()[0].starred, true);
  assert.deepEqual(reopened.list()[0].tags, ['work']);
  assert.equal(reopened.delete('one'), true);
  assert.equal(new SessionStore(file).load('one').length, 0);
  assert.equal(fs.readdirSync(dir).some((x) => x.includes('.tmp-')), false);
});

test('session JSON: write failure throws, rolls back memory and preserves old disk data', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'sessions.json');
  const store = new SessionStore(file);
  store.save('one', [{ role: 'user', content: 'old' }]);
  const before = fs.readFileSync(file, 'utf8');
  const original = fs.renameSync;
  fs.renameSync = function (from) {
    if (String(from).includes('.tmp-')) { const e = new Error('injected disk failure'); e.code = 'ENOSPC'; throw e; }
    return original.apply(fs, arguments);
  };
  t.after(() => { fs.renameSync = original; });
  assert.throws(() => store.save('one', [{ role: 'user', content: 'new' }]), (e) => e.code === 'SESSION_SAVE_FAILED');
  assert.equal(store.load('one')[0].content, 'old');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readdirSync(dir).some((x) => x.includes('.tmp-')), false);
});

test('session JSON: corrupt file is quarantined and restored only from valid backup', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'sessions.json');
  const store = new SessionStore(file);
  store.save('one', [{ role: 'user', content: 'first' }]);
  store.save('one', [{ role: 'user', content: 'second' }]);
  fs.writeFileSync(file, '{broken-json');
  const recovered = new SessionStore(file);
  assert.equal(recovered.load('one')[0].content, 'first');
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken-json');
  assert.equal(fs.readdirSync(dir).filter((x) => x.includes('.corrupt-')).length, 1);

  fs.rmSync(file + '.bak');
  fs.writeFileSync(file, '{still-broken');
  assert.throws(() => new SessionStore(file), (e) => e.code === 'SESSION_JSON_CORRUPT');
  assert.equal(fs.readFileSync(file, 'utf8'), '{still-broken');
});

test('session SQLite: operational save failure is surfaced, not silently claimed as JSON success', (t) => {
  const dir = temp(t);
  const store = new SessionStore(path.join(dir, 'sessions.json'));
  store.useSqlite = true;
  store.db = { prepare() { throw new Error('injected sqlite failure'); } };
  assert.throws(() => store.save('one', []), (e) => e.code === 'SESSION_SAVE_FAILED');
  assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false);
});

test('updater: manifest and write failures are visible and leave no valid download state', async (t) => {
  const dir = temp(t);
  const updater = updaterAt(dir);
  mockHttps(t, (url, opts, cb) => cb(response([Buffer.alloc(600 * 1024)])));
  const huge = await updater.check();
  assert.equal(huge.ok, false);
  assert.match(huge.error, /清单实际体积超过上限/);

  const secondDir = temp(t);
  const body = Buffer.from('write-failure-fixture');
  const { updater: second } = await updaterWithManifest(t, secondDir, {
    version: '2.0.0', downloadUrl: 'https://cdn.example.test/setup.exe',
    sha256: crypto.createHash('sha256').update(body).digest('hex'), size: body.length,
  }, [body]);
  const original = fs.createWriteStream;
  fs.createWriteStream = function (file) {
    const stream = original.apply(fs, arguments);
    if (String(file).endsWith('.part')) queueMicrotask(() => stream.destroy(new Error('injected write failure')));
    return stream;
  };
  t.after(() => { fs.createWriteStream = original; });
  const out = await second.download();
  assert.equal(out.ok, false);
  assert.match(out.error, /写盘失败/);
  assert.equal(fs.existsSync(path.join(secondDir, 'updates', 'setup.exe')), false);
  assert.equal(second.status().downloadedFile, '');
});
