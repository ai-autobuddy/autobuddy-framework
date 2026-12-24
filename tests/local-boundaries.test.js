// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// Local filesystem boundary regression tests. No network or third-party packages.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
process.env.AB_LOCAL_TOOLS = '1';
const LOCAL = require(path.join(ROOT, 'server', 'local-tools.js'));
const local = LOCAL.makeLocalHandlers();
const installer = require(path.join(ROOT, 'core', 'engine-installer.js'));
const artifactsFactory = require(path.join(ROOT, 'core', 'dn-artifacts-main.js')).createArtifacts;

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-boundary-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return dir;
}

function link(t, target, alias, directory) {
  try {
    fs.symlinkSync(target, alias, directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
    t.after(() => { try { fs.unlinkSync(alias); } catch (_) {} });
    return true;
  } catch (e) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(e.code)) {
      t.skip('Current user cannot create links; link rejection was not claimed as tested: ' + e.code);
      return false;
    }
    throw e;
  }
}

function mockBlockedProgramFiles(t, blocked) {
  const old = process.env.ProgramFiles;
  const old64 = process.env.ProgramW6432;
  process.env.ProgramFiles = blocked;
  process.env.ProgramW6432 = blocked;
  t.after(() => {
    if (old === undefined) delete process.env.ProgramFiles; else process.env.ProgramFiles = old;
    if (old64 === undefined) delete process.env.ProgramW6432; else process.env.ProgramW6432 = old64;
  });
}

function digest(p) {
  return require('node:crypto').createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

test('local tools: credential search is skipped while ordinary files still match', async (t) => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'credentials.json'), '{"token":"needle-secret"}');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ordinary needle-secret');
  await assert.rejects(local.fs_read({ path: path.join(dir, 'credentials.json') }), /凭据/);
  const out = await local.fs_search({ path: dir, pattern: 'needle-secret', mode: 'content' });
  assert.equal(out.raw.hits, 1);
  assert.match(out.content, /notes\.txt/);
  assert.doesNotMatch(out.content, /credentials\.json/);
});

test('local tools: normal read, write, edit, append and batch write still work', async (t) => {
  const dir = temp(t);
  const p = path.join(dir, 'normal.txt');
  await local.fs_write({ path: p, content: 'one\ntwo\n' });
  await local.fs_edit({ path: p, old_text: 'two', new_text: '2' });
  await local.fs_write({ path: p, content: 'three\n', append: true });
  await local.fs_write({ files: [{ path: path.join(dir, 'batch.txt'), content: 'batch\n' }] });
  assert.equal(fs.readFileSync(p, 'utf8'), 'one\n2\nthree\n');
  assert.match((await local.fs_read({ path: p })).content, /three/);
  assert.equal(fs.readFileSync(path.join(dir, 'batch.txt'), 'utf8'), 'batch\n');
});

test('local tools: credential file symlink cannot be read', async (t) => {
  const dir = temp(t);
  const secretDir = path.join(dir, 'secret');
  const alias = path.join(dir, 'alias.txt');
  fs.mkdirSync(secretDir);
  const real = path.join(secretDir, 'credentials.json');
  fs.writeFileSync(real, 'must-not-be-read');
  if (!link(t, real, alias, false)) return;
  await assert.rejects(local.fs_read({ path: alias }), /凭据/);
});

test('local tools: directory junction cannot escape a write-blocked parent', async (t) => {
  const dir = temp(t);
  const blockedParent = path.join(dir, 'Program Files');
  const alias = path.join(dir, 'allowed');
  fs.mkdirSync(blockedParent);
  mockBlockedProgramFiles(t, blockedParent);
  if (!link(t, blockedParent, alias, true)) return;
  const outside = path.join(blockedParent, 'escape.txt');
  const aliasPath = path.join(alias, 'escape.txt');
  const guard = await LOCAL.__test.realPathGuard(aliasPath, 'write');
  assert.equal(guard.ok, false, JSON.stringify({ guard, blockedParent, realParent: fs.realpathSync(alias), blockDirs: LOCAL.__test.blockDirs() }));
  await assert.rejects(local.fs_write({ path: aliasPath, content: 'blocked' }), /真实目标/);
  assert.equal(fs.existsSync(outside), false);
});

test('local tools: file symlink cannot bypass a write-blocked parent', async (t) => {
  const dir = temp(t);
  const blocked = path.join(dir, 'Program Files');
  fs.mkdirSync(blocked);
  mockBlockedProgramFiles(t, blocked);
  const real = path.join(blocked, 'real.txt');
  const alias = path.join(dir, 'alias.txt');
  fs.writeFileSync(real, 'original');
  if (!link(t, real, alias, false)) return;
  const before = digest(real);
  await assert.rejects(local.fs_write({ path: alias, content: 'append', append: true }), /真实目标/);
  await assert.rejects(local.fs_write({ path: alias, content: 'overwrite' }), /真实目标/);
  assert.equal(digest(real), before);
  assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
});

test('engine installer: manifest file names and extraction target cannot escape', async (t) => {
  const dir = temp(t);
  const root = path.join(dir, 'engine');
  fs.mkdirSync(root);
  const zeros = '0'.repeat(64);
  const base = { id: 'demo', url: 'https://example.invalid/a.zip', sha256: zeros, file: '../escape.zip', to: '{root}/ok' };
  await assert.rejects(installer.installFile(base, { engineRoot: root }), (e) => e.code === 'INSTALL_BAD_FILENAME');
  assert.equal(fs.existsSync(path.join(dir, 'escape.zip')), false);
  await assert.rejects(installer.installFile(Object.assign({}, base, { file: 'safe.zip', to: '{root}/../outside' }), { engineRoot: root }), (e) => e.code === 'INSTALL_PATH_TRAVERSAL');
  assert.equal(fs.existsSync(path.join(dir, 'outside')), false);
});

test('engine installer: linked extraction target is rejected before writing', async (t) => {
  const dir = temp(t);
  const root = path.join(dir, 'engine');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const alias = path.join(root, 'linked');
  if (!link(t, outside, alias, true)) return;
  await assert.rejects(installer.installFile({ id: 'demo', url: 'https://example.invalid/a.zip', sha256: '0'.repeat(64), file: 'safe.zip', to: '{root}/linked/sub' }, { engineRoot: root }), (e) => e.code === 'INSTALL_PATH_TRAVERSAL');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('engine installer: valid local archive installs inside the engine root', async (t) => {
  const dir = temp(t);
  const root = path.join(dir, 'engine');
  const archive = path.join(dir, 'engine.zip');
  const payload = path.join(dir, 'payload.txt');
  fs.writeFileSync(payload, 'valid-engine');
  const made = spawnSync(installer.TAR_BIN, ['-a', '-cf', archive, '-C', dir, 'payload.txt'], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const sha = require('node:crypto').createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const https = require('node:https');
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  const originalGet = https.get;
  // In-memory HTTPS response: no socket, DNS lookup or downloaded test fixture.
  https.get = (url, opts, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    const bytes = fs.readFileSync(archive);
    const res = Readable.from([bytes]);
    res.statusCode = 200;
    res.headers = { 'content-length': String(bytes.length) };
    process.nextTick(() => cb(res));
    return req;
  };
  t.after(() => { https.get = originalGet; });
  const result = await installer.installFile({ id: 'demo', file: 'engine.zip', url: 'https://example.invalid/engine.zip', sha256: sha, to: '{root}/demo' }, { engineRoot: root });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'demo', 'payload.txt'), 'utf8'), 'valid-engine');
});

test('shell browser: screenshot rejects traversal and writes a real PNG', (t) => {
  const dir = temp(t);
  const shots = path.join(dir, 'shots');
  const script = `
    process.env.AB_SHELL_BROWSE_SHOTS=${JSON.stringify(shots)};
    process.env.AB_SHELL_BROWSE_CRED=${JSON.stringify(path.join(dir, 'browse-test.json'))};
    const m=require(${JSON.stringify(path.join(ROOT, 'core', 'ai-browse.js'))});
    const host={ensureView:()=>null,list:()=>[{id:'page',visible:true,url:'https://example.com'}],getView:(id)=>({webContents:{id:1,isDestroyed:()=>false,capturePage:async()=>({isEmpty:()=>false,toPNG:()=>Buffer.from([137,80,78,71,13,10,26,10]),getSize:()=>({width:1,height:1}),toBitmap:()=>Buffer.alloc(4)}),executeJavaScript:async()=>null,getURL:()=> 'https://example.com'}})};
    (async()=>{
      m.install(host);
      const bad=await m._actions.shot({target:'current',path:'../outside.png'});
      if(bad.ok||require('fs').existsSync(${JSON.stringify(path.join(dir, 'outside.png'))}))throw new Error('traversal was accepted');
      const good=await m._actions.shot({target:'current',path:'normal.png'});
      if(!good.ok)throw new Error(good.msg);
      console.log(JSON.stringify(good.data));
    })().catch(e=>{console.error(e);process.exitCode=1;});`;
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.bytes, 8);
  assert.deepEqual(fs.readFileSync(path.join(shots, 'normal.png')), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
});

test('CDP browser: screenshot rejects absolute/traversal path and normal file works', async (t) => {
  const dir = temp(t);
  const previous = process.env.AB_BROWSER_SHOTS;
  process.env.AB_BROWSER_SHOTS = path.join(dir, 'shots');
  t.after(() => { if (previous === undefined) delete process.env.AB_BROWSER_SHOTS; else process.env.AB_BROWSER_SHOTS = previous; });
  const driver = require(path.join(ROOT, 'server', 'browser-driver.js'));
  const session = driver.getSession('security-test');
  session.send = async () => ({ data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64') });
  t.after(() => driver.closeSession('security-test'));
  await assert.rejects(session.shot('../outside.png'), /截图路径/);
  await assert.rejects(session.shot(path.join(dir, 'absolute.png')), /截图路径/);
  assert.equal(fs.existsSync(path.join(dir, 'outside.png')), false);
  assert.equal(fs.existsSync(path.join(dir, 'absolute.png')), false);
  const good = await session.shot('normal.png');
  assert.equal(good.bytes, 8);
  assert.equal(fs.existsSync(path.join(dir, 'shots', 'normal.png')), true);
});

test('artifacts: arbitrary and credential srcPath are rejected without creating output', (t) => {
  const dir = temp(t);
  const a = artifactsFactory({ getUserData: () => path.join(dir, 'user') });
  const outside = path.join(dir, 'ordinary.txt');
  fs.writeFileSync(outside, 'not-an-authorized-artifact');
  const bad = a.put({ subsys: 'test', srcPath: outside, name: 'stolen.txt' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不在已授权/);
  const credential = path.join(dir, 'credentials.json');
  fs.writeFileSync(credential, '{}');
  assert.match(a.put({ subsys: 'test', srcPath: credential }).error, /凭据/);
  assert.equal(fs.existsSync(path.join(a.getRoot(), 'stolen.txt')), false);
  assert.equal(fs.existsSync(path.join(a.getRoot(), 'credentials.json')), false);
});

test('artifacts: linked output directory and duplicate destination cannot overwrite outside', (t) => {
  const dir = temp(t);
  const user = path.join(dir, 'user');
  const root = path.join(user, 'DaNiuAI', 'artifacts');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside);
  if (!link(t, outside, path.join(root, 'test'), true)) return;
  const a = artifactsFactory({ getUserData: () => user });
  const bad = a.put({ subsys: 'test', text: 'blocked', name: 'escape.txt', date: '2026-12-25' });
  assert.equal(bad.ok, false);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('artifacts: authorized real file import and ordinary text import both work', (t) => {
  const dir = temp(t);
  const incoming = path.join(dir, 'incoming');
  fs.mkdirSync(incoming);
  fs.writeFileSync(path.join(incoming, 'input.txt'), 'authorized-content');
  const a = artifactsFactory({ getUserData: () => path.join(dir, 'user'), importRoots: [incoming] });
  const imported = a.put({ subsys: 'test', srcPath: path.join(incoming, 'input.txt'), name: 'imported.txt', date: '2026-12-25' });
  assert.equal(imported.ok, true, imported.error);
  assert.equal(a.read({ subsys: 'test', date: '2026-12-25', name: 'imported.txt' }).ok, true);
  const text = a.put({ subsys: 'test', text: 'ordinary', name: 'text.txt' });
  assert.equal(text.ok, true, text.error);
});
