// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
//
// Minimal example: the 6-field SUB_META record an integrator must supply to
// register a subsystem with the framework (whitepaper V5.0, appendix B.3.7).
// This is a data-contract demo. It does not start a subsystem or a server.
'use strict';

const SUB_META_FIELDS = ['ico', 'name', 'desc', 'cmd', 'url', 'live'];

const sample = {
  ico: 'tool',
  name: 'Sample Tool Advisor',
  desc: 'Recommends a suitable tool for a stated business task.',
  cmd: 'Recommend a tool for the following task',
  url: 'https://example.invalid/subsystems/sample-tool-advisor',
  live: false
};

function validate(meta) {
  const missing = SUB_META_FIELDS.filter((k) => !(k in meta));
  const extra = Object.keys(meta).filter((k) => !SUB_META_FIELDS.includes(k));
  return { ok: missing.length === 0 && extra.length === 0, missing, extra };
}

const result = validate(sample);
console.log('SUB_META (6 fields)');
console.log(JSON.stringify(sample, null, 2));
console.log(`\nvalidation: ${result.ok ? 'OK' : 'FAILED'}`);
if (!result.ok) {
  console.log({ missing: result.missing, extra: result.extra });
  process.exitCode = 1;
}
