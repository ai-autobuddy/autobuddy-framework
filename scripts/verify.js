// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
//
// Read-only self-check: verifies that every projected framework module is
// present, non-empty and carries the SPDX header required by Apache-2.0.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['core', 'server'];
const SPDX = '// SPDX-License-Identifier: Apache-2.0';

let total = 0;
let bytes = 0;
const problems = [];

for (const dir of DIRS) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) {
    problems.push(`missing directory: ${dir}/`);
    continue;
  }
  const files = fs.readdirSync(full).filter((n) => n.endsWith('.js')).sort();
  for (const name of files) {
    const p = path.join(full, name);
    const body = fs.readFileSync(p);
    total += 1;
    bytes += body.length;
    if (body.length === 0) problems.push(`empty file: ${dir}/${name}`);
    if (!body.toString('utf8', 0, Math.min(120, body.length)).includes(SPDX)) {
      problems.push(`missing SPDX header: ${dir}/${name}`);
    }
  }
  console.log(`  ${dir}/  ${String(files.length).padStart(2)} modules`);
}

const has = (rel) => fs.existsSync(path.join(ROOT, rel));
for (const rel of ['LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md', 'README.md', '.gitattributes']) {
  if (!has(rel)) problems.push(`missing root file: ${rel}`);
}

console.log(`  total ${total} modules / ${(bytes / 1024).toFixed(0)} KB`);
if (problems.length) {
  console.error(`\n  ${problems.length} problem(s):`);
  for (const p of problems) console.error(`   - ${p}`);
  process.exitCode = 1;
} else {
  console.log('  OK: modules, SPDX headers and compliance files all present');
}
