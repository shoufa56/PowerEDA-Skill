'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { calculatePowerDesign } = require('../lib/calc');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
const { generateSpiceDeck, runCircuitSimulation, selectEngine, parseNgspiceWrdata } = require('../lib/sim');
const { statsOf, analyzeSimulationWaveforms } = require('../lib/sim/waveform-analyzer');
const { compareWaveformCsv } = require('../lib/sim/lceda-waveform');
const buck = require('../examples/case1-buck-12v-5v-2a/spec.json');
const eco = require('../examples/case1-buck-12v-5v-2a/spec_eco_3a.json');
const boost = require('../examples/case2-boost-5v-12v-0.5a/spec.json');
const bridge = require('../examples/case6-halfbridge-80v-30a-eg2106/spec.json');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda 仿真-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function board(spec) {
  const calc = calculatePowerDesign(spec);
  return { calc, parts: buildSchematicBlueprint(calc).parts };
}

test('Spec estimates use calculator values for L, effective C, ESR and DCR', () => {
  for (const [spec, l, cout] of [[buck, 15, 41.492], [eco, 10, 42.24], [boost, 4.7, 16.28]]) {
    const calc = calculatePowerDesign(spec);
    const { operatingPoint: p, lcedaDeck } = generateSpiceDeck({ spec });
    assert.equal(p.parameterSource, 'CALC');
    assert.equal(p.lUh, l);
    assert.equal(p.cOutUf, cout);
    assert.equal(p.cInUf, calc.inputCapacitor.effectiveBulkUF);
    assert.equal(p.dcrOhm, calc.inductor.estDcrOhm);
    assert.equal(p.esrOhm, calc.outputCapacitor.estEsrOhm);
    assert.ok(lcedaDeck.includes(` l_mid ${l}u IC=`));
    assert.ok(lcedaDeck.includes(`C_OUT vout c_esr ${cout}u IC=`));
  }
});

test('Buck C4/C5 match the calculator and both SPICE inputs before and after ECO', () => {
  for (const spec of [buck, eco]) {
    const m = board(spec);
    const bank = m.calc.outputCapacitor;
    const caps = m.parts.filter(p => ['C4', 'C5'].includes(p.ref));
    assert.equal(bank.minimumCount, 1);
    assert.equal(bank.count, 2);
    assert.equal(caps.length, bank.count);
    assert.equal(bank.totalNominalUF, 44);
    for (const { ratings } of caps) {
      assert.equal(ratings.capUF, bank.unitNominalUF);
      assert.equal(ratings.voltageV, bank.ratedVoltageV);
      assert.equal(ratings.pkg, bank.package);
    }
    const specParams = generateSpiceDeck({ spec }).operatingPoint;
    const boardParams = generateSpiceDeck(m).operatingPoint;
    for (const key of ['cOutUf', 'cOutNominalUf', 'esrOhm']) assert.equal(specParams[key], boardParams[key]);
    assert.equal(boardParams.esrOhm, 0.004);
  }
});

test('Buck refuses a two-position template if the required capacitance exceeds it', () => {
  const calc = calculatePowerDesign({ ...buck, vRippleMaxMv: 1 });
  assert.ok(calc.outputCapacitor.count > 2);
  assert.throws(() => buildSchematicBlueprint(calc), /C4\/C5/);
});

test('Manifest mode applies the populated parts and rejects invalid ratings or ambiguous references', () => {
  const m = board(boost);
  const p = generateSpiceDeck(m).operatingPoint;
  assert.deepEqual(p.outputCapRefs, ['C3', 'C4']);
  assert.equal(p.cOutNominalUf, 20);
  assert.equal(p.cOutUf, 16.28);
  assert.equal(p.esrOhm, 0.005);
  assert.equal(m.calc.outputCapacitor.count, 2);
  assert.equal(p.calculated.cOutUf, p.cOutUf);
  assert.equal(p.calculated.cOutNominalUf, p.cOutNominalUf);
  assert.equal(p.calculated.esrOhm, p.esrOhm);
  assert.throws(() => board({ ...boost, vRippleMaxMv: 1 }), /C3\/C4/);
  assert.throws(() => generateSpiceDeck({ ...m, parts: [...m.parts, m.parts.find(p => p.ref === 'C3')] }), /one C3/);
  const bad = structuredClone(m);
  delete bad.parts.find(p => p.ref === 'L1').ratings.inductanceUH;
  assert.throws(() => generateSpiceDeck(bad), /L1.inductanceUH/);
  assert.throws(() => generateSpiceDeck({ spec: buck, loadFrac: 0 }), /loadFrac/);
  assert.throws(() => runCircuitSimulation({ spec: boost, manifest: m }), /without a separate spec/);
});

test('Legacy manifest preserves the original calculation and uses the selected IC frequency', t => {
  const manifest = board({ ...buck, fswKHz: 500, rippleRatio: 0.15 });
  const { inductor, outputCapacitor } = manifest.calc;
  delete inductor.estDcrOhm;
  delete outputCapacitor.estEsrOhm;
  const result = runCircuitSimulation({ manifest, outDir: workspace(t) });
  const c = result.corners[0], p = c.operatingPoint;
  assert.equal(c.executionStatus, 'EXECUTED', c.error);
  assert.notEqual(inductor.lStdUH, calculatePowerDesign({ ...manifest.calc.spec, topology: 'buck' }).inductor.lStdUH);
  assert.equal(p.calculated.lUh, inductor.lStdUH);
  assert.equal(p.calculated.fswHz, 500000);
  assert.equal(p.fswHz, 400000);
  assert.equal(p.esrOhm, 0.004);
  assert.ok(c.analysis.findings.some(f => f.id === 'SIM-FREQ-01'));
});

test('Half-bridge deck uses shunt topology, gate resistance, dead time and transistor parameters', () => {
  const spec = { ...bridge, rgOnOhm: 8, deadTimeMinNs: 700, shuntCount: 2, mosfetRdsOnOhm: 0.008 };
  const d = generateSpiceDeck({ spec });
  assert.match(d.deck, /R_SHUNT q2_s 0 0\.005\n/);
  assert.match(d.deck, /R_G1 ho_drv q1_g 8\n/);
  assert.match(d.deck, /Ron=0\.008 /);
  assert.match(d.deck, /30n 30n 19\.270u 40\.000u/);
  const m = structuredClone(board(bridge));
  m.parts.find(p => p.ref === 'R7').ratings.ohms = 12;
  m.parts.find(p => p.ref === 'C8').ratings.capUF = 0.0022;
  m.parts.find(p => p.ref === 'Q2').ratings.vdsMaxV = 120;
  const picked = generateSpiceDeck(m);
  assert.match(picked.deck, /R_SNUB sw snub_mid 12\nC_SNUB snub_mid 0 2\.2n/);
  assert.equal(picked.operatingPoint.vdsRatedV, 120);
  assert.throws(() => generateSpiceDeck({ spec: { ...bridge, deadTimeMinNs: 20000 } }), /dead time/);
});

test('Default CLI runs offline with Unicode paths, exports the exact solver input and follows a 2A to 3A ECO', t => {
  const root = workspace(t);
  const peaks = [];
  for (const [spec, l, dcr, c] of [[buck, 15, 0.047, 41.492], [eco, 10, 0.036, 42.24]]) {
    const input = path.join(root, '清单.json');
    fs.writeFileSync(input, JSON.stringify(board(spec)));
    const dir = path.join(root, `${spec.iout} A`);
    const mdPath = path.join(root, 'check.md');
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/powereda.js'), 'simulate',
      '--manifest', input, '--out-dir', dir, '--md', mdPath, '--quiet'], {
      encoding: 'utf8', env: { ...process.env, NGSPICE_BIN: 'absent-native-binary' }, windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'simulation.json'), 'utf8'));
    const corner = report.corners[0], p = corner.operatingPoint;
    assert.equal(report.engine.kind, 'wasm');
    assert.equal(corner.executionStatus, 'EXECUTED', corner.error);
    assert.equal(p.parameterSource, 'MANIFEST');
    assert.deepEqual([p.lUh, p.dcrOhm, p.cOutNominalUf, p.cOutUf], [l, dcr, 44, c]);
    const deck = fs.readFileSync(corner.cirPath, 'utf8');
    assert.equal(corner.cirPath, corner.lcedaCirPath);
    assert.equal(corner.netlistSha256, crypto.createHash('sha256').update(deck).digest('hex'));
    assert.doesNotMatch(deck, /\.control|wrdata/i);
    assert.match(deck, /\.tran .+ uic\n\.end\n$/);
    assert.ok(deck.includes(`L1 sw l_mid ${l}u`) && deck.includes(`R_DCR l_mid vout ${dcr}`));
    assert.match(fs.readFileSync(corner.batchPath, 'utf8'), /wrdata buck_wave.dat/);
    assert.match(fs.readFileSync(mdPath, 'utf8'), /%20A\/buck_nominal\.html/);
    const page = fs.readFileSync(corner.htmlPath, 'utf8');
    assert.ok(page.includes('v(vout)') && !page.includes('__POWEREDA_DATA__'));
    assert.ok(corner.analysis.metrics.sampleCount > 1000);
    assert.ok(corner.analysis.metrics.voutMeanV > 4);
    peaks.push(corner.analysis.metrics.iInductorPeakA);
  }
  assert.ok(peaks[1] > peaks[0] + 0.5);
});

test('Real WASM sweep isolates the four half-bridge corners and records all requested signals', t => {
  const rep = runCircuitSimulation({ manifest: board(bridge), sweep: true, outDir: workspace(t) });
  assert.deepEqual(rep.corners.map(c => c.operatingPoint.vbus), [80, 48, 84, 80]);
  assert.equal(rep.corners.at(-1).operatingPoint.ioutNom, 15);
  assert.equal(new Set(rep.corners.map(c => c.wavePath)).size, 4);
  for (const c of rep.corners) {
    assert.equal(c.executionStatus, 'EXECUTED', c.error);
    assert.equal(c.signals.length, 7);
    assert.equal(c.operatingPoint.rShuntOhm, 0.0025);
    assert.ok(c.analysis.metrics.iLoadRmsA > 10);
    assert.ok(c.analysis.metrics.vdsHighPeakV > 40);
  }
});

test('Calibrated Boost Schottky/switch model matches analytical ripple while true ripple violations still fail SIM-RIP-01', t => {
  // 1. Calibrated nominal Boost (2x10uF / 5mOhm ESR, target <= 120mVpp) matches ~23-25mVpp analytical ripple (no 448mVpp TT=15n artifact)
  const repPass = runCircuitSimulation({ manifest: board(boost), outDir: workspace(t) });
  const cPass = repPass.corners[0];
  assert.equal(cPass.executionStatus, 'EXECUTED', cPass.error);
  assert.equal(repPass.verdict, 'SIM_PASS');
  assert.ok(cPass.analysis.metrics.voutRippleMv > 15 && cPass.analysis.metrics.voutRippleMv < 60,
    `Expected realistic ~25mVpp Boost ripple, got ${cPass.analysis.metrics.voutRippleMv}mVpp`);
  assert.ok(cPass.analysis.metrics.voutRippleMv < boost.vRippleMaxMv);

  // 2. Keeping strict 120mVpp gate: a genuinely degraded Boost (high-ESR output cap = 100mOhm) MUST still fail SIM-RIP-01!
  const degraded = structuredClone(board(boost));
  degraded.calc.outputCapacitor.estEsrOhm = 0.10;
  const repFail = runCircuitSimulation({ manifest: degraded, outDir: workspace(t) });
  const cFail = repFail.corners[0];
  assert.equal(cFail.executionStatus, 'EXECUTED', cFail.error);
  assert.equal(repFail.verdict, 'SIM_FAIL');
  assert.ok(cFail.analysis.metrics.voutRippleMv > boost.vRippleMaxMv);
  assert.ok(cFail.analysis.findings.some(f => f.id === 'SIM-RIP-01'));
});

test('CSV comparison supports branch names and detects a missing channel or incomplete time window', t => {
  const root = workspace(t);
  const c = runCircuitSimulation({ spec: buck, outDir: root }).corners[0];
  const original = fs.readFileSync(c.csvPath, 'utf8');
  const csv = original.replace('i(L1) (A)', '"l1#branch (A)"').replace(/^(.+)$/gm, '$1,0');
  const imported = path.join(root, 'external.csv');
  fs.writeFileSync(imported, csv);
  const rep = runCircuitSimulation({ spec: buck, compareCsv: imported, outDir: path.join(root, 'compare') });
  const comparison = rep.corners[0].comparison;
  assert.equal(comparison.delta.voutMeanV, 0);
  assert.equal(comparison.delta.iInductorPeakA, 0);
  assert.equal(comparison.imported.status, c.analysis.status);
  const deck = generateSpiceDeck({ spec: buck });
  for (const bad of [original.replace('i(L1)', 'i(L2)'), original.split('\n').slice(0, 90).join('\n')]) {
    assert.equal(compareWaveformCsv(bad, deck, buck, c.analysis).imported.status, 'UNKNOWN');
  }
  assert.throws(() => runCircuitSimulation({ spec: buck, compareCsv: c.csvPath, outDir: root }), /different output/);
  assert.throws(() => runCircuitSimulation({ spec: buck, compareCsv: imported, sweep: true }), /single nominal/);
});

test('Nonuniform samples use time weighting, corrupt rows and gaps cannot pass', () => {
  const linear = statsOf([0, 1, 10], [0, 1, 10]);
  assert.equal(linear.mean, 5);
  assert.ok(Math.abs(linear.rms - Math.sqrt(100 / 3)) < 1e-5);
  for (const bad of ['NaN 1', '1 Infinity', '1 1 1', '0 1']) {
    const rows = ['0 1', bad, '2 2', '3 3', '4 4'].join('\n');
    assert.equal(parseNgspiceWrdata(rows, ['time', 'v']).ok, false);
  }
  const text = [0, 1, 3, 4, 5].map(t => t + ' 5 12 2 12').join('\n');
  const data = parseNgspiceWrdata(text, ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin']);
  assert.equal(analyzeSimulationWaveforms(data, { topology: 'buck', spec: buck,
    simWindow: { tStartSaveS: 0, tStopS: 5, tStepS: 1 } }).status, 'UNKNOWN');
});

test('Corrupt vendored engine is rejected before loading and never falls back to a native program', t => {
  const root = workspace(t);
  const vendor = path.join(root, 'vendor/ngspice');
  const worker = path.join(root, 'lib/sim/wasm-worker.js');
  fs.mkdirSync(vendor, { recursive: true });
  fs.mkdirSync(path.dirname(worker), { recursive: true });
  fs.copyFileSync(require.resolve('../lib/sim/wasm-worker'), worker);
  fs.copyFileSync(require.resolve('../vendor/ngspice/manifest.json'), path.join(vendor, 'manifest.json'));
  fs.writeFileSync(path.join(vendor, 'ngspice.js'), 'throw new Error("executed corrupt copy")');
  const r = spawnSync(process.execPath, [worker], { input: '{}', encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ngspice\.js SHA-256 mismatch/);
  assert.equal(r.stdout, '');
  assert.throws(() => selectEngine('wasm', 'ngspice'), /--engine/);
  assert.throws(() => selectEngine('unknown'), /--engine/);
});
