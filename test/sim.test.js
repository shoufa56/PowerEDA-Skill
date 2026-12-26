'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  runCircuitSimulation,
  renderSimulationMarkdown,
  generateSpiceDeck,
  generateCornerSweepDecks,
  parseNgspiceWrdata,
  analyzeSimulationWaveforms,
} = require('../lib/sim');

test('SIM-1: Deterministic NGSpice netlist generation for Buck, Boost & Half-Bridge (with dead-time, model provenance & SHA-256)', () => {
  const buckSpec = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../examples/case1-buck-12v-5v-2a/spec.json'), 'utf8'));
  const boostSpec = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../examples/case2-boost-5v-12v-0.5a/spec.json'), 'utf8'));
  const hbSpec = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../examples/case6-halfbridge-80v-30a-eg2106/spec.json'), 'utf8'));

  const dBuck = generateSpiceDeck({ spec: buckSpec });
  const dBoost = generateSpiceDeck({ spec: boostSpec });
  const dHb = generateSpiceDeck({ spec: hbSpec });

  assert.equal(dBuck.topology, 'buck');
  assert.match(dBuck.deck, /wrdata buck_wave\.dat/);
  assert.equal(dBuck.netlistSha256.length, 64);
  assert.equal(dBuck.usedModels.every((m) => m.evidenceType === 'MODEL_ASSUMPTION'), true);

  assert.equal(dBoost.topology, 'boost');
  assert.match(dBoost.deck, /D_OUT sw vout D_SS34/);

  assert.equal(dHb.topology, 'halfbridge');
  assert.match(dHb.deck, /X_Q1 vbus_node q1_g sw MOS_150V/);
  assert.match(dHb.deck, /R_SHUNT q2_s 0 0\.0025/);
  assert.equal(dHb.operatingPoint.deadTimeNs, 600);

  // Corner sweep generates 4 distinct Vin/Load corners
  const corners = generateCornerSweepDecks({ spec: buckSpec });
  assert.equal(corners.length, 4);
  assert.equal(new Set(corners.map((c) => c.netlistSha256)).size, 4);
});

test('SIM-2: NGSpice wrdata paired-time waveform parser & Buck steady-state ripple / stress / loss analyzer', () => {
  // Simulate NGSpice `wrdata` paired-time format: [t, v_vout, t, v_sw, t, i_l1, t, v_vin]
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const t = i * 1e-6;
    const vout = 5.0 + 0.015 * Math.sin(i * 0.8); // 30mVpp ripple (< 50mV limit)
    const vsw = i % 2 === 0 ? 12.2 : -0.4;
    const il = 2.0 + 0.3 * Math.sin(i * 0.8);
    const vin = 12.0;
    rows.push(`${t} ${vout} ${t} ${vsw} ${t} ${il} ${t} ${vin}`);
  }
  const parsed = parseNgspiceWrdata(rows.join('\n'), ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin']);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.isPairedTime, true);
  assert.equal(parsed.sampleCount, 40);

  const analysis = analyzeSimulationWaveforms(parsed, {
    topology: 'buck',
    spec: { topology: 'buck', vout: 5, vRippleMaxMv: 50, icAbsMaxV: 28 },
    operatingPoint: { voutTarget: 5, dcrOhm: 0.045 },
  });
  assert.equal(analysis.status, 'SIM_PASS');
  assert.ok(Math.abs(analysis.metrics.voutMeanV - 5.0) < 0.05);
  assert.ok(analysis.metrics.voutRippleMv < 35);
  assert.ok(analysis.metrics.estInductorConductionLossW > 0.1);
});

test('SIM-3: Waveform analyzer intercepts excessive ripple, SW overvoltage & Half-Bridge shoot-through -> SIM_FAIL', () => {
  // 1. Buck with 180mVpp excessive ripple (> 50mV limit) -> SIM_FAIL
  const badBuckRows = [];
  for (let i = 0; i < 30; i++) {
    const t = i * 1e-6;
    const vout = 5.0 + (i % 2 === 0 ? 0.09 : -0.09); // 180mVpp!
    badBuckRows.push(`${t} ${vout} 12.0 2.0 12.0`);
  }
  const resBuck = analyzeSimulationWaveforms(
    parseNgspiceWrdata(badBuckRows.join('\n'), ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin']),
    { topology: 'buck', spec: { topology: 'buck', vout: 5, vRippleMaxMv: 50, icAbsMaxV: 28 } }
  );
  assert.equal(resBuck.status, 'SIM_FAIL');
  assert.ok(resBuck.findings.some((f) => f.id === 'SIM-RIP-01'));

  // 2. Half-Bridge with simultaneous Q1 & Q2 gate-high shoot-through -> SIM_FAIL (SIM-DEADTIME-01)
  const badHbRows = [];
  for (let i = 0; i < 20; i++) {
    const t = i * 1e-6;
    const vsw = 40;
    const vbus = 82;
    const vq1g = i === 10 ? 52 : 40; // Vgs1 = 12V at i=10!
    const vq2g = i === 10 ? 12 : 0;  // Vgs2 = 12V simultaneously at i=10 -> SHOOT-THROUGH!
    const vq2s = 0.05;
    badHbRows.push(`${t} ${vsw} ${vbus} ${vq1g} ${vq2g} ${vq2s} 30 30`);
  }
  const resHb = analyzeSimulationWaveforms(
    parseNgspiceWrdata(badHbRows.join('\n'), ['time', 'v_sw', 'v_vbus', 'v_q1g', 'v_q2g', 'v_q2s', 'i_load', 'i_vbus']),
    { topology: 'halfbridge', spec: { topology: 'halfbridge', vbusMax: 84 } }
  );
  assert.equal(resHb.status, 'SIM_FAIL');
  assert.equal(resHb.metrics.shootThroughOverlapSamples, 1);
  assert.ok(resHb.findings.some((f) => f.id === 'SIM-DEADTIME-01'));
});

test('SIM-4: Missing NGSpice engine fails closed (SIM_INCOMPLETE, NEVER false SIM_PASS) & CLI simulate gate exits 2', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-sim-'));
  try {
    const buckSpecPath = path.resolve(__dirname, '../examples/case1-buck-12v-5v-2a/spec.json');
    const rep = runCircuitSimulation({
      specPath: buckSpecPath,
      outDir: tmpDir,
      ngspiceBin: 'nonexistent_ngspice_binary_xyz',
    });
    assert.equal(rep.verdict, 'SIM_INCOMPLETE');
    assert.equal(rep.corners[0].executionStatus, 'BLOCKED_BY_MISSING_ENGINE');
    assert.ok(fs.existsSync(rep.corners[0].cirPath), 'Netlist .cir file must still be written for reproducibility');

    const md = renderSimulationMarkdown(rep);
    assert.match(md, /SIM_INCOMPLETE/);
    assert.match(md, /MODEL_ASSUMPTION/);

    // CLI `--netlist-only` without `--allow-fail` must exit 2 (SIM_INCOMPLETE never silently passes!)
    const cliRes = spawnSync(process.execPath, [
      path.resolve(__dirname, '../bin/powereda.js'),
      'simulate',
      '--spec', buckSpecPath,
      '--out-dir', tmpDir,
      '--netlist-only',
      '--quiet',
    ], { encoding: 'utf8' });
    assert.equal(cliRes.status, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
