#!/usr/bin/env node
'use strict';

/**
 * Reproducible verification runner for PowerEDA-Skill (v0.7.0).
 *
 * Two clearly separated tiers:
 *   OFFLINE (default) — runs on any machine with Node.js only (no JLCEDA Pro install needed):
 *       1. Unit tests (`node --test test/*.test.js`, includes HV clearance 20.5/22/23mil boundaries)
 *       2. Calc for Cases 1, 2, 3, 5 (4L Buck), 5-Pro (4L dual-rail Buck Pro), 6 (80V/30A Half-Bridge)
 *       3. Flawed-board audit (Case 4) — must catch >= 6 CRITICAL
 *       4. Structural artifact checks on every calc JSON (topology, PCB constraints, HV clearance policy)
 *       5. Offline half-bridge route self-check (no EDA): re-routes the Case 6 real pad list with the
 *          unified HV clearance policy and asserts SW↔Q2.3 (and every HV pair) >= 23mil, 0 acute angles.
 *       6. If `artifacts/verification/*.json` evidence from the live runs is present, validates its schema/fields.
 *
 *   LIVE (`--live`) — additionally drives the real local JLCEDA Pro (`lceda-pro` CLI) end-to-end:
 *       Case 1 Generate -> Route -> Audit -> ECO; Case 2; Case 3; Case 5; Case 6
 *       + `export`-equivalent artifact checks (BOM CSV, PnP, Gerber ZIP, 3D STEP via lib/eda/exporter)
 *       + `--format-validate` official `lceda-pro format validate` gate (ERROR=0, REF_DANGLING=0).
 *
 * Usage:
 *   node scripts/run-all-cases.js             # OFFLINE automated verification (default)
 *   node scripts/run-all-cases.js --live      # + real JLCEDA Pro end-to-end (requires lceda-pro)
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const live = process.argv.includes('--live');
const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 12);

const report = { mode: live ? 'FULL LIVE EDA' : 'OFFLINE', startedAt: new Date().toISOString(), steps: [], checks: [] };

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
  report.steps.push({ title, ms, ok: true, kind: 'command' });
  return { title, ms, ok: true };
}

function check(title, fn) {
  const t0 = Date.now();
  const detail = fn();
  const ms = Date.now() - t0;
  console.log(`[CHECK] ${title}: PASS${detail ? ` — ${detail}` : ''} (${ms} ms)`);
  report.checks.push({ title, ms, ok: true, detail: detail || null });
}

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

// ---------------------------------------------------------------------------------------------
// OFFLINE TIER — always runs (Node.js only, no EDA)
// ---------------------------------------------------------------------------------------------
console.log('PowerEDA-Skill verification runner — tier:', live ? 'OFFLINE + FULL LIVE EDA' : 'OFFLINE ONLY');
console.log('(OFFLINE tier never calls lceda-pro; LIVE tier requires a locally installed JLCEDA Pro)');

const unitTestFiles = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.js')).sort().map((f) => `test/${f}`);
runStep(`Unit Tests (${unitTestFiles.length} files, includes 20.5/22/23mil HV boundaries)`, process.execPath, ['--test', ...unitTestFiles])

// Calc for every shipped example case (Case 1, 2, 3, 5, 5-Pro, 6)
const calcCases = [
  { title: 'Case 1 Calc (Buck 12V->5V/2A)', spec: 'examples/case1-buck-12v-5v-2a/spec.json', out: 'out/verify/case1_calc.json', topology: 'buck' },
  { title: 'Case 2 Calc (Boost 5V->12V/0.5A)', spec: 'examples/case2-boost-5v-12v-0.5a/spec.json', out: 'out/verify/case2_calc.json', topology: 'boost' },
  { title: 'Case 3 Calc (Rectifier AC7.5V->DC5V)', spec: 'examples/case3-rectifier-ac9v-dc5v/spec.json', out: 'out/verify/case3_calc.json', topology: 'rectifier' },
  { title: 'Case 5 Calc (4L Buck 12V->3.3V/2.5A)', spec: 'examples/case5-buck-4layer-12v-3v3-2a5/spec.json', out: 'out/verify/case5_calc.json', topology: 'buck' },
  { title: 'Case 5-Pro Calc (4L Dual-Rail Buck Pro)', spec: 'examples/case5-buck-4layer-pro-dual-rail/spec.json', out: 'out/verify/case5_pro_calc.json', topology: 'buck', pro: true },
  { title: 'Case 6 Calc (80V/30A 4L Half-Bridge REV4)', spec: 'examples/case6-halfbridge-80v-30a-eg2106/spec.json', out: 'out/verify/case6_calc.json', topology: 'halfbridge' },
];
for (const c of calcCases) {
  runStep(c.title, process.execPath, ['bin/powereda.js', 'calc', '--spec', c.spec, '--out', c.out, '--quiet']);
}

runStep('Case 4 Flawed-Board Audit (Catch >= 6 CRITICAL, incl. HV clearance/HB hazards)', process.execPath, ['bin/powereda.js', 'audit', '--fixture', 'examples/case4-flawed-board-audit/flawed_buck.json', '--out', 'out/verify/case4_audit.json', '--quiet'])

// ---- Offline structural artifact checks (calc JSON contract) ----
check('Calc JSON structural contract (all 6 example cases)', () => {
  for (const c of calcCases) {
    const j = readJson(c.out);
    if (j.topology !== c.topology) throw new Error(`${c.out}: expected topology ${c.topology}, got ${j.topology}`);
    // Every topology shares spec/pcbConstraints/protection/warnings; the stage section differs
    // (rectifier: acInput+dcBus+bridge+postRegulator; all others: operatingPoint+thermal stage details).
    const requiredKeys = j.topology === 'rectifier'
      ? ['spec', 'acInput', 'dcBus', 'bridge', 'protection', 'pcbConstraints', 'warnings']
      : ['spec', 'operatingPoint', 'protection', 'pcbConstraints', 'warnings'];
    for (const k of requiredKeys) {
      if (!(k in j)) throw new Error(`${c.out}: missing required key "${k}"`);
    }
    if (!Array.isArray(j.warnings)) throw new Error(`${c.out}: warnings must be array`);
    if (!(j.pcbConstraints.minClearanceMil > 0)) throw new Error(`${c.out}: minClearanceMil missing/invalid`);
    if (!j.pcbConstraints.minTraceWidthMil || Object.keys(j.pcbConstraints.minTraceWidthMil).length === 0) {
      throw new Error(`${c.out}: minTraceWidthMil missing/empty`);
    }
  }
  return `${calcCases.length} calc artifacts validated`;
});

check('Case 4 flawed-board audit catches >= 6 CRITICAL and names the expected rules', () => {
  const c4 = readJson('out/verify/case4_audit.json');
  if (c4.summary.critical < 6) throw new Error(`Expected >= 6 CRITICAL on flawed board, got ${c4.summary.critical}`);
  const ids = new Set((c4.findings || []).map((f) => f.id));
  for (const must of ['BOM-01', 'MAG-01', 'CAP-01', 'OVP-01', 'THM-02', 'PCB-01', 'EMI-02', 'GND-01']) {
    if (!ids.has(must)) throw new Error(`Case 4 audit missing expected rule ${must}`);
  }
  return `${c4.summary.critical} CRITICAL / ${c4.summary.warning} WARNING / ${c4.summary.pass} PASS`;
});

check('HV clearance policy alignment: calc (Case 6) == PCB_Drc rule spec == PCB-02 audit threshold (23mil)', () => {
  const { getClearancePolicy, buildPowerDrcRuleSpec, isHvClearancePair, isLowDeltaBootstrapPair } = require('../lib/pcb/rules');
  const { auditPowerDesign } = require('../lib/audit/auditor');
  const { calculatePowerDesign } = require('../lib/calc');
  const calc = readJson('out/verify/case6_calc.json');
  const policy = getClearancePolicy('halfbridge', calc);
  const spec = buildPowerDrcRuleSpec('halfbridge', calc, ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID', 'BOOT_A', 'VB', 'Q2_G', 'HO_DRV']);
  if (calc.pcbConstraints.minClearanceMil !== 23) throw new Error(`Case 6 calc minClearanceMil=${calc.pcbConstraints.minClearanceMil}, expected 23`);
  if (policy.hvMinClrMil !== 23) throw new Error(`policy.hvMinClrMil=${policy.hvMinClrMil}, expected 23`);
  if (spec.clearancesMil.hvTrackToTrack !== 23) throw new Error(`rules hvTrackToTrack=${spec.clearancesMil.hvTrackToTrack}, expected 23`);
  if (spec.clearancesMil.hvTrackToSmdPad !== 23) throw new Error(`rules hvTrackToSmdPad=${spec.clearancesMil.hvTrackToSmdPad}, expected 23 (was 12 before fix)`);
  if (policy.hvViaToCopper !== 23) throw new Error(`policy.hvViaToCopper=${policy.hvViaToCopper}, expected 23 (was hvMinClrMil-4 = 19 before fix)`);
  if (spec.clearancesMil.hvViaToCopper !== 23) throw new Error(`rules hvViaToCopper=${spec.clearancesMil.hvViaToCopper}, expected 23`);
  if (Math.abs(spec.spacingRules.PowerEDA_Clr_HV.trackToSmdPadMm - 0.5842) > 1e-6) throw new Error('PowerEDA_Clr_HV native trackToSmdPadMm drifted');
  if (Math.abs(spec.spacingRules.PowerEDA_Clr_HV.viaToCopperMm - 0.5842) > 1e-6) throw new Error('PowerEDA_Clr_HV native viaToCopperMm drifted');
  // Shared HV/bootstrap pair classifier (grid-router + epcb-parser must agree on these).
  // isHvClearancePair(netA, netB) === true means the pair IS subject to the 23mil HV threshold.
  if (isHvClearancePair('SW', 'VB') || !isLowDeltaBootstrapPair('SW', 'VB')) throw new Error('SW↔VB must be low-delta bootstrap exempt');
  if (isLowDeltaBootstrapPair('SW', 'Q2_S') || !isHvClearancePair('SW', 'Q2_S')) throw new Error('SW↔Q2_S must NOT be exempt (140Vpk switch node)');
  if (!isHvClearancePair('SW', 'Q2_G')) throw new Error('SW↔Q2_G must NOT be exempt (cross-domain)');
  if (!isHvClearancePair('Q2_S', 'VB')) throw new Error('Q2_S↔VB must NOT be exempt (cross-domain)');
  if (isLowDeltaBootstrapPair('SW', 'BOOT_A') || !isHvClearancePair('SW', 'BOOT_A')) throw new Error('SW↔BOOT_A must NOT be exempt (BOOT_A swings to bus voltage vs SW)');
  if (!spec.netClasses.some((c) => c.name === 'PWR_HV' && c.nets.includes('BOOT_A'))) throw new Error('BOOT_A must be in the PWR_HV net class');
  if (Math.abs(spec.spacingRules.PowerEDA_Clr_HV.smdToSmdMm - 0.5842) > 1e-6) throw new Error('PowerEDA_Clr_HV class-wide SMD↔SMD must be 23mil (no 6mil relaxation)');
  const pcb2At = (pcbMetrics) => auditPowerDesign({
    calc: calculatePowerDesign(readJson('examples/case6-halfbridge-80v-30a-eg2106/spec.json')),
    parts: [], pcbMetrics: { minTrackToTrackClearanceMil: 23, hasSolidBottomGndPour: true, ...pcbMetrics },
  }).findings.find((f) => f.id === 'PCB-02');
  if (pcb2At({ minHvClearanceMil: 20.5 }).severity !== 'WARNING') throw new Error('20.5mil HV clearance must be WARNING');
  if (pcb2At({ minHvClearanceMil: 22 }).severity !== 'WARNING') throw new Error('22mil HV clearance must be WARNING');
  if (pcb2At({ minHvClearanceMil: 23 }).severity !== 'PASS') throw new Error('23mil HV clearance must be PASS');
  if (pcb2At({}).severity !== 'WARNING') throw new Error('missing HV measurement must fail closed (WARNING), not fall back to the LV minimum');
  return 'calc=23 / track=23 / smdPad=23 / smd2smd=23 / via=23 / 20.5=WARN 22=WARN 23=PASS / missingHV=WARN; BOOT_A HV; bootstrap classifier aligned';
});

// ---- Offline half-bridge route self-check (tracked pad fixture, NO EDA, NO out/ dependency) ----
// The Case 6 REV4B pad list is tracked in test/fixtures/halfbridge-rev4b-pads.json (copied verbatim from the
// shipped v0.7.0 pcb report; out/ is gitignored and unavailable in a fresh clone). A missing fixture is a FAIL,
// never a SKIP.
const hbFixtureRel = 'test/fixtures/halfbridge-rev4b-pads.json';
check('Offline half-bridge route self-check (tracked fixture): every HV track/via/pad pair >= 23mil (strict, crossings=0), 0 acute angles', () => {
  const fixturePath = path.join(root, hbFixtureRel);
  if (!fs.existsSync(fixturePath)) throw new Error(`required fixture missing: ${hbFixtureRel}`);
  const { buildPowerPlacementPlan } = require('../lib/pcb/placer');
  const { routePowerBoard } = require('../lib/pcb/grid-router');
  const { buildPowerDrcRuleSpec, isHvClearancePair, isLowDeltaBootstrapPair } = require('../lib/pcb/rules');
  const { findHvRouteViolations } = require('../lib/audit/hv-route-check');
  const clr = require('../lib/audit/clearance');
  const calc = readJson('out/verify/case6_calc.json');
  const plan = buildPowerPlacementPlan('halfbridge', calc);
  const fx = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const pads = fx.pads;
  if (!Array.isArray(pads) || pads.length < 80) throw new Error(`fixture pads invalid: ${pads && pads.length}`);
  const tps = (plan.testPoints || []).filter((t) => t.autoRoute && t.net).map((t) => ({
    ref: t.id, num: '1', net: t.net, x: t.x, y: t.y, compX: t.x, compY: t.y, layer: 1, pad: ['ELLIPSE', t.diaMil || 56, t.diaMil || 56], rot: 0,
  }));
  const presentNets = Array.from(new Set(pads.map((p) => p.net).filter(Boolean)));
  const ruleSpec = buildPowerDrcRuleSpec('halfbridge', calc, presentNets);
  const res = routePowerBoard({
    board: plan.board,
    pads: [...pads, ...tps],
    pcbConstraints: calc.pcbConstraints,
    ruleSpec,
    thermalViaZones: plan.thermalViaZones || [],
    emiKeepouts: [],
    mountingHoles: [...(plan.mountingHoles || []), ...(plan.fiducials || []).map((fm) => ({ id: fm.id, x: fm.x, y: fm.y, keepoutMil: (fm.diaMil || 40) / 2 + 28 }))],
    perimeterViaFence: plan.perimeterViaFence || null,
    planeNets: plan.planeNets || ['GND'],
  });
  if (res.failedConnections.length > 0) throw new Error(`failedConnections=${JSON.stringify(res.failedConnections)}`);
  if (res.metrics.routingQuality.totalAcuteCount > 0) throw new Error(`acute angles=${res.metrics.routingQuality.totalAcuteCount}`);
  if (res.metrics.routingQuality.oddAngleCount > 0) throw new Error(`odd angles=${res.metrics.routingQuality.oddAngleCount}`);

  const THRESH = 23; // strict 23mil — no 23-0.5 slack
  // Symmetric classifier over ALL candidate pairs (NO pre-filter on "HV track only"): a low-voltage
  // VCC_12V track passing 5mil from an SW pad is an HV pair (isHvClearancePair('VCC_12V','SW')=true).
  // Covers track↔track, track↔via, via↔via, track↔pad, via↔pad, pad↔pad via the shared exact geometry
  // (crossing segments = 0mil) and the shared local-escape same-component exemption.
  const allPads = [...pads, ...tps];
  const violations = findHvRouteViolations({
    segments: res.segments,
    vias: res.vias,
    pads: allPads,
    hvNets: calc.pcbConstraints.hvNets || [],
    thresholdMil: THRESH,
  });
  if (violations.length) throw new Error(`${violations.length} HV clearance violation(s) < 23mil: ${violations.slice(0, 6).map((v) => v.text).join('; ')}`);

  // The SW↔Q2.3 pair is the specific regression (was 20.5mil on the shipped board).
  const q23 = pads.find((p) => p.ref === 'Q2' && p.num === '3');
  const q23Pad = { x: q23.x, y: q23.y, w: q23.pad[1], h: q23.pad[2], angle: q23.rot || 0, shape: q23.pad[0] };
  const swQ23 = Math.min(...res.segments.filter((s) => s.net === 'SW').map((s) => clr.distSegToPad(s.x1, s.y1, s.x2, s.y2, s.width, q23Pad)));
  if (swQ23 < THRESH) throw new Error(`SW↔Q2.3 clearance = ${swQ23.toFixed(1)}mil < 23mil`);
  if (isHvClearancePair('SW', 'VB') || !isLowDeltaBootstrapPair('SW', 'VB')) throw new Error('SW↔VB must stay low-delta exempt');
  if (!isHvClearancePair('SW', 'BOOT_A') || isLowDeltaBootstrapPair('SW', 'BOOT_A')) throw new Error('SW↔BOOT_A must NOT be exempt');
  return `SW↔Q2.3=${swQ23.toFixed(1)}mil (was 20.5), 0 HV track/via/pad pair violations < 23mil (strict, crossings=0), 0 acute, ${res.segments.length} segs / ${res.vias.length} vias`;
});

// ---- Optional: validate committed verification evidence (docs/verification/v0.7.0-*.json) ----
const evidenceDir = path.join(root, 'docs/verification');
if (fs.existsSync(evidenceDir)) {
  check('Committed verification evidence schema (docs/verification/*.json)', () => {
    const files = fs.readdirSync(evidenceDir).filter((f) => f.endsWith('.json'));
    if (!files.length) throw new Error('docs/verification has no .json evidence files');
    for (const f of files) {
      const j = JSON.parse(fs.readFileSync(path.join(evidenceDir, f), 'utf8'));
      for (const k of ['schemaVersion', 'version', 'generatedAt', 'mode', 'client', 'commands', 'results']) {
        if (!(k in j)) throw new Error(`${f}: missing field "${k}"`);
      }
      if (j.schemaVersion !== 'powereda-verification/v1') throw new Error(`${f}: unexpected schemaVersion`);
      if (j.version !== '0.7.0') throw new Error(`${f}: unexpected version ${j.version}`);
    }
    return `${files.length} evidence file(s) valid`;
  });
}

// ---------------------------------------------------------------------------------------------
// LIVE TIER — requires a local JLCEDA Pro installation (lceda-pro CLI)
// ---------------------------------------------------------------------------------------------
if (live) {
  runStep('EDA Client Detect (lceda-pro)', process.execPath, ['bin/powereda.js', 'detect']);

  const p1 = `PowerEDA-C1-${stamp}`;
  runStep('Case 1 Generate (Buck 2A)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case1-buck-12v-5v-2a/spec.json', '--name', p1, '--out-dir', 'out/verify/c1', '--headless']);
  runStep('Case 1 Custom PCB Route (NO autoRouting, --format-validate gate)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c1/${p1}_manifest.json`, '--headless', '--format-validate']);
  runStep('Case 1 Audit (2A, --format-validate)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c1/${p1}_manifest.json`, '--out', 'out/verify/c1/audit_2a.json', '--format-validate']);
  runStep('Case 1 Live ECO Revise (2A -> 3A)', process.execPath, ['bin/powereda.js', 'revise', '--manifest', `out/verify/c1/${p1}_manifest.json`, '--new-spec', 'examples/case1-buck-12v-5v-2a/spec_eco_3a.json', '--out-dir', 'out/verify/c1_eco', '--headless']);
  runStep('Case 1 ECO Audit (post-ECO format audit, --format-validate)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c1_eco/${p1}_ECO_manifest.json`, '--out', 'out/verify/c1_eco/audit_eco.json', '--format-validate']);

  const p2 = `PowerEDA-C2-${stamp}`;
  runStep('Case 2 Generate (Boost)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case2-boost-5v-12v-0.5a/spec.json', '--name', p2, '--out-dir', 'out/verify/c2', '--headless']);
  runStep('Case 2 Custom PCB Route (NO autoRouting, --format-validate gate)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c2/${p2}_manifest.json`, '--headless', '--format-validate']);
  runStep('Case 2 Audit (Boost, --format-validate)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c2/${p2}_manifest.json`, '--out', 'out/verify/c2/audit.json', '--format-validate']);

  const p3 = `PowerEDA-C3-${stamp}`;
  runStep('Case 3 Generate (Rectifier+LDO)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case3-rectifier-ac9v-dc5v/spec.json', '--name', p3, '--out-dir', 'out/verify/c3', '--headless']);
  runStep('Case 3 Custom PCB Route (NO autoRouting, --format-validate gate)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c3/${p3}_manifest.json`, '--headless', '--format-validate']);
  runStep('Case 3 Audit (Rectifier+LDO, --format-validate)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c3/${p3}_manifest.json`, '--out', 'out/verify/c3/audit.json', '--format-validate']);

  const p5 = `PowerEDA-C5-${stamp}`;
  runStep('Case 5 Generate (4L Dual-Rail Buck Pro)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case5-buck-4layer-pro-dual-rail/spec.json', '--name', p5, '--out-dir', 'out/verify/c5', '--headless']);
  runStep('Case 5 Custom PCB Route (NO autoRouting, --format-validate gate)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c5/${p5}_manifest.json`, '--headless', '--format-validate']);
  runStep('Case 5 Audit (Buck Pro, --strict --format-validate)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c5/${p5}_manifest.json`, '--out', 'out/verify/c5/audit.json', '--strict', '--format-validate']);
  runStep('Case 5 Export manufacturing (Gerber/BOM/PnP/3D STEP + format gate)', process.execPath, ['bin/powereda.js', 'export', '--manifest', `out/verify/c5/${p5}_manifest.json`, '--formats', 'gerber,bom,pnp,step', '--out-dir', 'out/verify/c5/manufacturing']);

  const p6 = `PowerEDA-C6-${stamp}`;
  runStep('Case 6 Generate (80V/30A 4L Half-Bridge)', process.execPath, ['bin/powereda.js', 'generate', '--spec', 'examples/case6-halfbridge-80v-30a-eg2106/spec.json', '--name', p6, '--out-dir', 'out/verify/c6', '--headless']);
  runStep('Case 6 Custom PCB Route (NO autoRouting, --format-validate gate)', process.execPath, ['bin/powereda.js', 'route', '--manifest', `out/verify/c6/${p6}_manifest.json`, '--headless', '--format-validate']);
  runStep('Case 6 Audit (Half-Bridge, --format-validate)', process.execPath, ['bin/powereda.js', 'audit', '--manifest', `out/verify/c6/${p6}_manifest.json`, '--out', 'out/verify/c6/audit.json', '--format-validate']);
  runStep('Case 6 Export manufacturing (Gerber/BOM/PnP/3D STEP + format gate)', process.execPath, ['bin/powereda.js', 'export', '--manifest', `out/verify/c6/${p6}_manifest.json`, '--formats', 'gerber,bom,pnp,step', '--out-dir', 'out/verify/c6/manufacturing']);

  check('LIVE: Case 6 real board audit (disk .epcb2, 0 DRC/ratlines/acute, PCB-02 PASS, format checked && 0 errors)', () => {
    const { auditPowerDesign } = require('../lib/audit/auditor');
    const { evaluateFormatGate } = require('../lib/audit/auditor');
    const m = readJson(`out/verify/c6/${p6}_manifest.json`);
    const r = readJson(`out/verify/c6/${p6}_pcb_report.json`);
    const ev = r.edaVerification || {};
    if ((ev.ratlinesTotal || 0) > 0) throw new Error(`ratlines=${ev.ratlinesTotal}`);
    if ((ev.drcCount || 0) > 0) throw new Error(`drc=${ev.drcCount}`);
    const rq = (r.routingMetrics && r.routingMetrics.routingQuality) || {};
    if ((rq.totalAcuteCount || 0) > 0) throw new Error(`acute=${rq.totalAcuteCount}`);
    const fv = (r.formatIntegrity && r.formatIntegrity.officialFormatValidation) || null;
    // Fail-closed: the official format validator MUST have run and reported zero errors / zero dangling refs.
    const fg = evaluateFormatGate(fv, { required: true });
    if (!fg.ok) throw new Error(fg.failures.join(', '));
    // Audit the REAL persisted .epcb2 through the manifest (disk geometry is ground truth) — do NOT rely on
    // routingMetrics alone (it has no HV-specific measurement, which would let a low-voltage clearance
    // substitute for the HV check).
    const audit = auditPowerDesign({ calc: m.calc, parts: m.parts, eprj3Path: m.eprj3Path, pcbMetrics: r.routingMetrics, formatValidation: fv });
    const pcb2 = audit.findings.find((f) => f.id === 'PCB-02');
    if (pcb2.severity !== 'PASS') throw new Error(`PCB-02=${pcb2.severity}: ${pcb2.measured}`);
    const f2 = audit.findings.find((f) => f.id === 'FMT-02');
    if (!f2 || f2.severity !== 'PASS') throw new Error(`FMT-02=${f2 && f2.severity}: ${f2 && f2.measured}`);
    return `DRC=0 ratlines=0 acute=0, PCB-02 PASS, FMT-02 PASS (format checked && ERROR=0)`;
  });

}

// ---- Write machine-readable summary ----
const allSteps = [...report.steps, ...report.checks];
report.results = { total: allSteps.length, passed: allSteps.filter((x) => x.ok).length, failed: allSteps.filter((x) => !x.ok).length, commands: report.steps.length, checks: report.checks.length };
report.finishedAt = new Date().toISOString();
fs.mkdirSync(path.join(root, 'out/verify'), { recursive: true });
fs.writeFileSync(path.join(root, 'out/verify/run-all-cases-report.json'), JSON.stringify(report, null, 2), 'utf8');

console.log('\n========================================');
console.log(`ALL ${allSteps.length} VERIFICATION STEPS PASSED (${report.steps.length} commands + ${report.checks.length} checks) (${live ? 'OFFLINE + FULL LIVE EDA' : 'OFFLINE ONLY — no lceda-pro EDA run'})`);
console.log('(see out/verify/run-all-cases-report.json for the machine-readable summary)');
console.log('========================================');
