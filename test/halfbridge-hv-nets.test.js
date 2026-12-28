'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { calculatePowerDesign } = require('../lib/calc');
const { auditPowerDesign } = require('../lib/audit/auditor');
const { runSafetyReview } = require('../lib/safety');
const { DEFAULT_HV_NETS } = require('../lib/pcb/rules');
const halfbridge = require('../examples/case6-halfbridge-80v-30a-eg2106/spec.json');
const buck = require('../examples/case1-buck-12v-5v-2a/spec.json');

function legacyCalc(specOnly = false) {
  const calc = calculatePowerDesign(halfbridge);
  calc.pcbConstraints.hvNets = ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID'];
  if (specOnly) {
    calc.spec.topology = 'halfbridge';
    delete calc.topology;
  }
  return calc;
}

function buckCalc(hvNets) {
  const calc = calculatePowerDesign(buck);
  calc.pcbConstraints.hvNets = hvNets;
  return calc;
}

function makeProject(t, gap = 12.7) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-hv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const eprj3Path = path.join(dir, 'test.eprj3');
  fs.writeFileSync(eprj3Path, '{}');
  fs.mkdirSync(path.join(dir, 'pcb'));
  const record = (type, id, data) => `${JSON.stringify({ type, id, ticket: 1 })}||${JSON.stringify(data)}|`;
  const track = (netName, y) => record('LINE', netName, {
    netName, layerId: 1, startX: 0, startY: y, endX: 100, endY: y, width: 10,
  });
  fs.writeFileSync(path.join(dir, 'pcb', 'PCB1.epcb2'), [
    record('DOCHEAD', 'fp', { docType: 'FOOTPRINT', uuid: 'diode' }),
    record('PAD', 'p2', { layerId: 1, num: '2', defaultPad: { padType: 'RECT', width: 20, height: 20 } }),
    record('DOCHEAD', 'board', { docType: 'PCB', uuid: 'board' }),
    record('COMPONENT', 'D1', { layerId: 1, x: 50, y: 15 + gap, footprintId: 'diode' }),
    record('PAD_NET', '["PAD_NET","D1","2","p2"]', { padNet: 'BOOT_A' }),
    track('HO_DRV', 0),
    track('SW', 100), track('Q2_S', 130.5), // 20.5 mil without BOOT_A
    track('CTRL', 200), track('AUX', 221), // 11 mil, ordinary unless explicitly selected
    track('SENSE', 300), track('REF', 326), // 16 mil
  ].join('\n'));
  return eprj3Path;
}

function checkCopperGap(input, expectedMm) {
  // Synthetic profile exposes the 2D gap without supplying a 3D air measurement.
  const safetyProfile = {
    insulationGrade: 'basic', overvoltageCategory: 'II', pollutionDegree: 2,
    materialGroup: 'II', altitudeM: 2000, impulseVoltageV: 1500,
    isolated: true, has3dOverhang: true,
  };
  const report = runSafetyReview({ ...input, safetyProfile });
  const safe = report.findings.find((f) => f.id === 'SAFE-01');
  assert.equal(safe.status, 'UNKNOWN');
  assert.equal(safe.measured, `2D铜距=${expectedMm}mm，measuredAirClearanceMm=未提供`);
}

for (const [name, getCalc] of [
  ['legacy manifest', legacyCalc],
  ['legacy manifest with topology only in calc.spec', () => legacyCalc(true)],
  ['standalone eprj3 + spec', () => undefined],
]) {
  test(`PCB-02: ${name} catches HO_DRV to D1.2(BOOT_A) as CRITICAL`, (t) => {
    const calc = getCalc();
    const input = { eprj3Path: makeProject(t), spec: calc?.spec || halfbridge, calc };
    const audit = auditPowerDesign(input);
    const pcb = audit.findings.find((f) => f.id === 'PCB-02');
    assert.equal(pcb.severity, 'CRITICAL');
    assert.match(pcb.threshold, /23mil/);
    assert.match(pcb.measured, /高压区最小间距=12\.7mil.*HO_DRV↔器件焊盘 D1\.2\(BOOT_A\)/);
    assert.equal(audit.pcbSnapshot.minTrackToTrackClearanceMil, 11);
  });

  test(`SAFE-01: ${name} uses raw mil before rounding to mm`, (t) => {
    const calc = getCalc();
    const input = { spec: calc?.spec || halfbridge, calc };
    checkCopperGap({ ...input, eprj3Path: makeProject(t, 12.7) }, 0.323);
    checkCopperGap({ ...input, eprj3Path: makeProject(t, 12.693) }, 0.322);
  });
}

test('Half-bridge keeps custom HV nets and always checks mandatory nets', (t) => {
  const eprj3Path = makeProject(t);
  for (const [hvNets, mil, mm] of [[['AUX'], 11, 0.279], [['SENSE'], 12.7, 0.323], [[], 12.7, 0.323]]) {
    const calc = legacyCalc();
    calc.pcbConstraints.hvNets = hvNets;
    const input = { calc, eprj3Path };
    assert.equal(auditPowerDesign(input).pcbSnapshot.minHvClearanceMil, mil);
    checkCopperGap(input, mm);
  }
});

for (const topology of ['buck', 'future', undefined]) {
  test(`Topology ${topology}: preserve parser default, explicit empty list and custom HV nets`, (t) => {
    const eprj3Path = makeProject(t);
    for (const [hvNets, mil, mm] of [[undefined, 12.7, 0.323], [[], null, 0.279], [['SENSE'], 16, 0.406]]) {
      const calc = buckCalc(hvNets);
      calc.topology = topology;
      const audit = auditPowerDesign({ calc, eprj3Path });
      assert.equal(audit.pcbSnapshot.minHvClearanceMil, mil);
      assert.equal(audit.findings.find((f) => f.id === 'PCB-02').severity, 'PASS');
      checkCopperGap({ calc, eprj3Path }, mm);
    }
  });
}

test('Offline pipeline passes effective HV nets to the optimizer without changing the manifest', async (t) => {
  // Install stubs before pipeline captures the exports. Stop before the commit or save stage.
  const stop = new Error('optimizer reached');
  const router = t.mock.method(require('../lib/pcb/grid-router'), 'routePowerBoard', () => ({}));
  const optimizer = t.mock.method(require('../lib/pcb-optimizer'), 'optimizePcbRouting', () => { throw stop; });
  const { routePowerPcb } = require('../lib/pcb/pipeline');
  const edaClient = {
    withSession: (run) => run('offline'),
    waitProjectLoaded: () => ({ pcb: { uuid: 'offline' } }),
    invoke: () => ({ pads: [], compPos: {} }),
  };
  const custom = legacyCalc(true);
  custom.pcbConstraints.hvNets = ['AUX'];
  for (const [calc, expected] of [
    [legacyCalc(), DEFAULT_HV_NETS],
    [custom, [...DEFAULT_HV_NETS, 'AUX']],
    [buckCalc(), undefined],
    [buckCalc([]), []],
    [buckCalc(['SENSE']), ['SENSE']],
  ]) {
    const before = structuredClone(calc);
    await assert.rejects(routePowerPcb({ manifest: { calc }, edaClient, optimize: true }), (err) => err === stop);
    const [, options] = optimizer.mock.calls.at(-1).arguments;
    assert.deepEqual(options.hvNets, expected || []);
    const [route] = router.mock.calls.at(-1).arguments;
    assert.deepEqual(route.pcbConstraints.hvNets, expected);
    assert.deepEqual(calc, before);
  }
});
