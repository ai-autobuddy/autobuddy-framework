// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
//
// Front-end projection build hook. Until web/src/ is opened in a later batch,
// this script reports the real state instead of pretending to build something.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SRC = path.resolve(__dirname, '..', 'web', 'src');

if (!fs.existsSync(SRC)) {
  console.log('[build:web] web/src/ does not exist yet — nothing to build (expected in this batch).');
  process.exit(0);
}

const files = fs.readdirSync(SRC).filter((n) => !n.startsWith('.'));
if (files.length === 0) {
  console.log('[build:web] web/src/ is still a placeholder — nothing to build (expected in this batch).');
  process.exit(0);
}

console.log(`[build:web] found ${files.length} front-end file(s): ${files.slice(0, 10).join(', ')}`);
console.log('[build:web] source files are projected read-only; no bundling step is configured in this batch.');
