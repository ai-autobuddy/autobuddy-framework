// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
//
// Minimal local-service skeleton for the first open-source batch.
// It only exposes /health and /v1/docs. Business endpoints are NOT part of
// this batch -- see README "Release stage" for the phased roadmap.
'use strict';

const http = require('node:http');

const PORT = Number(process.env.AB_FRAMEWORK_PORT || 5180);
const HOST = process.env.AB_FRAMEWORK_HOST || '127.0.0.1';

const DOCS = {
  name: 'autobuddy-framework',
  // 版本号唯一真源 = package.json，避免升版时这里忘改导致 /health 与包版本不一致
  version: require('../package.json').version,
  status: 'skeleton',
  note: 'This is the first source-only batch. Business endpoints are not shipped yet.',
  available: [
    { method: 'GET', path: '/health', auth: false, desc: 'Liveness probe' },
    { method: 'GET', path: '/v1/docs', auth: false, desc: 'This document' }
  ],
  planned: [
    'POST /v1/chat/completions', 'GET /v1/models', 'GET /v1/tools',
    'POST /v1/tool/call', 'GET /v1/usage', '/v1/keys'
  ],
  spec: 'https://www.daniu-ai.com/autobuddy/whitepaper.html'
};

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  const send = (code, body) => {
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    res.end(JSON.stringify(body, null, 2) + '\n');
  };

  if (path === '/health') {
    return send(200, { ok: true, name: DOCS.name, version: DOCS.version, status: DOCS.status });
  }
  if (path === '/v1/docs') {
    return send(200, DOCS);
  }
  return send(404, { ok: false, error: 'not_found', path, hint: 'Only /health and /v1/docs are available in this batch.' });
});

server.listen(PORT, HOST, () => {
  console.log(`[autobuddy-framework] skeleton listening on http://${HOST}:${PORT}`);
  console.log('[autobuddy-framework] GET /health  ·  GET /v1/docs');
  console.log('[autobuddy-framework] business endpoints are not part of this source-only batch');
});
