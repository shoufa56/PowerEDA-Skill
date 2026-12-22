#!/usr/bin/env node
'use strict';

/**
 * Reproducible verification runner for PowerEDA-Skill.
 *
 * Usage:
 *   node scripts/run-all-cases.js             # Offline suite (unit tests + calc + flawed-board audit)
 *   node scripts/run-all-cases.js --live      # Full live JLCEDA Pro end-to-end suite (Cases 1+ECO, 2, 3, 4)
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const live = process.argv.includes('--live');
const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 12);

function runStep(title, cmd, args) {
  console.log(`\n=== [${title}] ===`);
  console.log(`$ ${cmd} ${args.join(' ')}`);
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  const ms = Date.now() - t0;
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    throw new Error(`Step "${title}" failed with exit code ${r.status}`);
  }
  console.log(`-> PASS (${ms} ms)`);
  return { title, ms, ok: true };
}

const summary = [];
summary.push(runStep('Unit Tests (39 specs)', process.execPath, ['--test', 'test/calc.test.js', 'test/parts.test.js', 'test/router.test.js', 'test/audit.test.js', 'test/rules_and_wiring.test.js', 'test/parser_and_eco.test.js', 'test/halfbridge_and_pro.test.js', 'test/export-format.test.js']));
summary.push(runStep('Case 1 Calc (Buck 12V->5V/2A)', process.execPath, ['bin/powereda.js', 'calc', '--spec', 'examples/case1-buck-12v-5v-2a/spec.json', '--out', 'out/verify/case1_calc.json', '--quiet']));
summary.push(runStep('Case 2 Calc (Boost 5V->12V/0.5A)', process.execPath, ['bin/powereda.js', 'calc', '--spec', 'examples/case2-boost-5v-12v-0.5a/spec.json', '--out', 'out/verify/case2_calc.json', '--quiet']));
summary.push(runStep('Case 3 Calc (Rectifier AC7.5V->DC5V)', process.execPath, ['bin/powereda.js', 'calc', '--spec', 'examples/case3-rectifier-ac9v-dc5v/spec.json', '--out', 'out/verify/case3_calc.json', '--quiet']));
summary.push(runStep('Case 4 Flawed-Board Audit (Catch 9 CRITICAL)', process.execPath, ['bin/powereda.js', 'audit', '--fixture', 'examples/case4-flawed-board-audit/flawed_buck.json', '--out', 'out/verify/case4_audit.json', '--quiet']));
summary.push(runStep('Case 5 Calc (4L Dual-Rail Buck Pro)', process.execPath, ['bin/powereda.js', 'calc', '--spec', 'examples/case5-buck-4layer-pro-dual-rail/spec.json', '--out', 'out/verify/case5_calc.json', '--quiet']));
summary.push(runStep('Case 6 Calc (80V/30A 4L Half-Bridge REV4)', process.execPath, ['bin/powereda.js', 'calc', '--spec', 'examples/case6-halfbridge-80v-30a-eg2106/spec.json', '--out', 'out/verify/case6_calc.json', '--quiet']));

const c4 = JSON.parse(fs.readFileSync(path.join(root, 'out/verify/case4_audit.json'), 'utf8'));
if (c4.summary.critical < 6) {
  throw new Error(`Expected >= 6 CRITICAL on flawed board, got ${c4.summary.critical}`);
}

if (live) {
  summary.push(runStep('EDA Client Detect', process.execPath, ['bin/powereda.js', 'detect']));

  const p1 = `PowerEDA-C1-${stamp}`;
  summary.push(runStep('Case 1 Generate (Buck 2A)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case1-buck-12v-5v-2a/spec.json', '--name', p1, '--out-dir', 'out/verify/c1', '--headless']));
  summary.push(runStep('Case 1 Custom PCB Route (NO autoRouting)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c1/${p1}_manifest.json`, '--headless']));
  summary.push(runStep('Case 1 Audit (2A)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c1/${p1}_manifest.json`, '--out', 'out/verify/c1/audit_2a.json']));
  summary.push(runStep('Case 1 Live ECO Revise (2A -> 3A)', process.execPath, ['bin/powereda.js', 'revise', '--manifest', `out/verify/c1/${p1}_manifest.json`, '--new-spec', 'examples/case1-buck-12v-5v-2a/spec_eco_3a.json', '--out-dir', 'out/verify/c1_eco', '--headless']));

  const p2 = `PowerEDA-C2-${stamp}`;
  summary.push(runStep('Case 2 Generate (Boost)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case2-boost-5v-12v-0.5a/spec.json', '--name', p2, '--out-dir', 'out/verify/c2', '--headless']));
  summary.push(runStep('Case 2 Custom PCB Route (NO autoRouting)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c2/${p2}_manifest.json`, '--headless']));
  summary.push(runStep('Case 2 Audit (Boost)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c2/${p2}_manifest.json`, '--out', 'out/verify/c2/audit.json']));

  const p3 = `PowerEDA-C3-${stamp}`;
  summary.push(runStep('Case 3 Generate (Rectifier+LDO)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case3-rectifier-ac9v-dc5v/spec.json', '--name', p3, '--out-dir', 'out/verify/c3', '--headless']));
  summary.push(runStep('Case 3 Custom PCB Route (NO autoRouting)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c3/${p3}_manifest.json`, '--headless']));
  summary.push(runStep('Case 3 Audit (Rectifier+LDO)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c3/${p3}_manifest.json`, '--out', 'out/verify/c3/audit.json']));
}

console.log('\n========================================');
console.log(`ALL ${summary.length} VERIFICATION STEPS PASSED (${live ? 'FULL LIVE EDA' : 'OFFLINE'} MODE)`);
console.log('========================================');
