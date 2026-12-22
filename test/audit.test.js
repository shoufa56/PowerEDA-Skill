'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { auditPowerDesign, renderAuditMarkdown } = require('../lib/audit/auditor');

test('PowerEDA Auditor catches all 6 planted power traps on the Flawed Buck Board', () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../examples/case4-flawed-board-audit/flawed_buck.json'), 'utf8')
  );
  const report = auditPowerDesign(fixture);
  assert.equal(report.summary.verdict, 'FAIL');

  const critIds = new Set(report.findings.filter((f) => f.severity === 'CRITICAL').map((f) => f.id));
  // 1. C99 / missing footprint
  assert.ok(critIds.has('BOM-01'), 'Should catch C99 pseudo-ID / missing footprint');
  // 2. Undersized inductor saturation current
  assert.ok(critIds.has('MAG-01'), 'Should catch inductor Isat saturation risk');
  // 3. Capacitor voltage derating violation
  assert.ok(critIds.has('CAP-01'), 'Should catch capacitor voltage derating violation');
  // 4. Missing input TVS overvoltage protection
  assert.ok(critIds.has('OVP-01'), 'Should catch missing TVS overvoltage protection');
  // 5. Undersized power trunk trace width
  assert.ok(critIds.has('PCB-01'), 'Should catch narrow power traces (< IPC-2152)');
  // 6. SW-to-FB EMI spacing & missing bottom GND plane & hot loop
  assert.ok(critIds.has('EMI-01'), 'Should catch SW-to-FB EMI clearance violation');
  assert.ok(critIds.has('EMI-02'), 'Should catch excessive hot loop distance');
  assert.ok(critIds.has('GND-01'), 'Should catch missing solid bottom GND plane');
  assert.ok(critIds.has('THM-02'), 'Should catch missing thermal vias');

  const md = renderAuditMarkdown(report);
  assert.ok(md.includes('🔴 CRITICAL'));
});

test('PowerEDA Auditor passes a properly engineered Buck design', () => {
  const report = auditPowerDesign({
    spec: { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 },
    parts: [
      { ref: 'U1', role: '主控', supplierId: 'C311983', name: 'TPS54302DDCR', footprint: 'SOT-23-6' },
      { ref: 'F1', role: '保险丝', category: 'fuse', supplierId: 'C49196649', name: '1812L200/36GR', footprint: 'F1812' },
      { ref: 'D1', role: 'TVS', category: 'tvs', supplierId: 'C357961', name: 'SMBJ15A', footprint: 'SMB', ratings: { vrwmV: 15, vcMaxV: 24.4 } },
      { ref: 'L1', role: '电感', category: 'inductor', supplierId: 'C16853', name: 'SWPA8040S150MT', footprint: 'IND-8040', ratings: { inductanceUH: 15, iSatA: 3.4, iRmsA: 2.6 } },
      { ref: 'C1', role: '输入电容', category: 'capacitor', supplierId: 'C13585', name: 'CL31A106KBHNNNE', footprint: 'C1206', ratings: { capUF: 10, voltageV: 50, dielectric: 'X5R', pkg: '1206', type: 'MLCC' } },
      { ref: 'C4', role: '输出电容', category: 'capacitor', supplierId: 'C45783', name: 'CL21A226MAQNNNE', footprint: 'C0805', ratings: { capUF: 22, voltageV: 25, dielectric: 'X5R', pkg: '0805', type: 'MLCC' } },
    ],
    pcbMetrics: {
      hasSolidBottomGndPour: true,
      bottomNonGndSegments: 0,
      thermalViasPlaced: 14,
      gndStitchVias: 8,
      minSwToFbMil: 84.8,
      hotLoopDistanceMil: 165.6,
      powerTrunkWidthByNet: { VIN: 30, SW: 40, VOUT: 40 },
      bodyClearanceVerification: {
        checkedComponents: 15,
        collisionCount: 0,
        minComponentGapMil: 49.5,
        bodyCollisions: [],
        tightBodyPairs: [],
      },
    },
    edaVerification: { ratlinesTotal: 0, drcCount: 0 },
  });
  assert.equal(report.summary.critical, 0, JSON.stringify(report.findings.filter((f) => f.severity === 'CRITICAL')));
  const dfm = report.findings.find((f) => f.id === 'DFM-01');
  assert.ok(dfm && dfm.severity === 'PASS', 'Spacious non-overlapping PCB should pass DFM-01');
});

test('PowerEDA Auditor DFM-01 flags real component body overlaps as CRITICAL and tight gaps as WARNING', () => {
  const base = {
    spec: { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 },
    parts: [
      { ref: 'U1', role: '主控', supplierId: 'C311983', name: 'TPS54302DDCR', footprint: 'SOT-23-6' },
      { ref: 'F1', role: '保险丝', category: 'fuse', supplierId: 'C49196649', name: '1812L200/36GR', footprint: 'F1812' },
      { ref: 'D1', role: 'TVS', category: 'tvs', supplierId: 'C357961', name: 'SMBJ15A', footprint: 'SMB', ratings: { vrwmV: 15, vcMaxV: 24.4 } },
      { ref: 'L1', role: '电感', category: 'inductor', supplierId: 'C16853', name: 'SWPA8040S150MT', footprint: 'IND-8040', ratings: { inductanceUH: 15, iSatA: 3.4, iRmsA: 2.6 } },
    ],
    edaVerification: { ratlinesTotal: 0, drcCount: 0 },
  };

  const collided = auditPowerDesign({
    ...base,
    pcbMetrics: {
      bodyClearanceVerification: {
        checkedComponents: 15,
        collisionCount: 2,
        minComponentGapMil: -65.9,
        bodyCollisions: [
          { a: 'C6', b: 'J2', overlapMil: 65.9 },
          { a: 'F1', b: 'J1', overlapMil: 35.5 },
        ],
        tightBodyPairs: [],
      },
    },
  });
  const dfmCrit = collided.findings.find((f) => f.id === 'DFM-01');
  assert.ok(dfmCrit && dfmCrit.severity === 'CRITICAL', 'Component body overlap must raise CRITICAL DFM-01');
  assert.ok(dfmCrit.measured.includes('C6↔J2'), 'DFM-01 measured detail should list colliding pair');

  const tight = auditPowerDesign({
    ...base,
    pcbMetrics: {
      bodyClearanceVerification: {
        checkedComponents: 15,
        collisionCount: 0,
        minComponentGapMil: 18.2,
        bodyCollisions: [],
        tightBodyPairs: [{ a: 'C4', b: 'C5', gapMil: 18.2 }],
      },
    },
  });
  const dfmWarn = tight.findings.find((f) => f.id === 'DFM-01');
  assert.ok(dfmWarn && dfmWarn.severity === 'WARNING', 'Tight (<35mil) component spacing must raise WARNING DFM-01');
});

test('PowerEDA Auditor generates topology-specific Pre-Fab Human Sign-Off Checklist in JSON and Markdown', () => {
  const buckPro = auditPowerDesign({
    spec: {
      topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2.5,
      fswKHz: 400, vref: 0.596, layers: 4, reversePolarityMosfet: true, postLdoVout: 3.3, postLdoIout: 0.5,
    },
    parts: [
      { ref: 'U1', role: '主控', supplierId: 'C311983', name: 'TPS54302DDCR', footprint: 'SOT-23-6' },
      { ref: 'Q1', role: '防反接', supplierId: 'C471929', name: 'AOD4185', footprint: 'TO-252' },
      { ref: 'U2', role: 'LDO', supplierId: 'C6186', name: 'AMS1117-3.3', footprint: 'SOT-223' },
    ],
  });
  assert.ok(Array.isArray(buckPro.preFabChecklist) && buckPro.preFabChecklist.length >= 6);
  const buckMd = renderAuditMarkdown(buckPro);
  assert.ok(buckMd.includes('发板前人工必核重点清单'), 'Markdown must include Pre-Fab checklist heading');
  assert.ok(buckMd.includes('P-MOS') && buckMd.includes('3.3V'), 'Buck Pro checklist should highlight P-MOS and 3.3V post-LDO');

  const hb = auditPowerDesign({
    spec: { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 30, fswKHz: 25, vccDrive: 12, layers: 4, copperOz: 2 },
    parts: [
      { ref: 'U1', role: '驱动', supplierId: 'C184122', name: 'EG2106', footprint: 'SOIC-8' },
      { ref: 'Q1', role: '高边MOS', supplierId: 'C2858881', name: 'HYG065N15NS1P', footprint: 'TO-220' },
    ],
  });
  assert.ok(hb.preFabChecklist.length >= 6);
  const hbMd = renderAuditMarkdown(hb);
  assert.ok(hbMd.includes('死区') && hbMd.includes('PGND'), 'Half-Bridge checklist should highlight dead-time and PGND/GND star isolation');
  assert.ok(hbMd.includes('数据来源'), 'Markdown audit table must explicitly include data source provenance column');
});

test('PowerEDA Auditor fails closed (NEVER PASS or Infinity) when component electrical ratings are missing', () => {
  const hbMissing = auditPowerDesign({
    spec: { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 30, fswKHz: 25, layers: 4, copperOz: 2 },
    parts: [
      { ref: 'Q1', category: 'mosfet_n', supplierId: 'C7568999', name: 'UNKNOWN_FET', footprint: 'TO-220', ratings: {} },
      { ref: 'Q2', category: 'mosfet_n', supplierId: 'C7568999', name: 'UNKNOWN_FET', footprint: 'TO-220', ratings: {} },
      { ref: 'D4', category: 'tvs', supplierId: 'C2985029', name: 'SMCJ85A', footprint: 'SMC', ratings: {} },
      { ref: 'RS1', category: 'shunt', supplierId: 'C2985675', name: 'SHUNT', footprint: '2512', ratings: {} },
      { ref: 'J1', category: 'connector', supplierId: 'C98732', name: 'XT60', footprint: 'XT60', ratings: {} },
      { ref: 'J2', category: 'connector', supplierId: 'C98732', name: 'XT60', footprint: 'XT60', ratings: {} },
      { ref: 'R1', category: 'resistor', supplierId: 'C17675', name: 'R_BOOT', footprint: '0805', ratings: {} },
      { ref: 'C1', category: 'capacitor', supplierId: 'C359209', name: 'BULK_CAP', footprint: 'TH', ratings: {} },
    ],
  });
  for (const id of ['OVP-01', 'HB-01', 'HB-02', 'HB-03', 'HB-04', 'CAP-01']) {
    const f = hbMissing.findings.find((x) => x.id === id);
    assert.ok(f, `Expected ${id} finding`);
    assert.notEqual(f.severity, 'PASS', `${id} MUST NOT pass when ratings are missing`);
    assert.ok(!String(f.measured).includes('Infinity'), `${id} must never emit Infinity: ${f.measured}`);
  }
  assert.notEqual(hbMissing.summary.verdict, 'PASS');

  // Missing Buck inductor Isat must also fail closed!
  const buckMissingL = auditPowerDesign({
    spec: { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 },
    parts: [
      { ref: 'U1', category: 'ic_buck', supplierId: 'C311983', name: 'TPS54302DDCR', footprint: 'SOT-23-6' },
      { ref: 'L1', category: 'inductor', supplierId: 'C16853', name: 'UNKNOWN_L', footprint: '8040', ratings: {} },
    ],
  });
  const mag = buckMissingL.findings.find((x) => x.id === 'MAG-01');
  assert.ok(mag && mag.severity === 'WARNING', 'Missing inductor Isat must raise WARNING instead of skipping');
});

test('Buck Pro UVLO-01 catches 100k/10k startup failure at 10.5V, passes 100k/15k, and LDO-01 flags undefined postLdoIout', () => {
  const badUvlo = auditPowerDesign({
    spec: {
      topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2.5,
      uvloDivider: true, postLdoVout: 3.3, // intentionally missing postLdoIout!
    },
    parts: [
      { ref: 'U1', category: 'ic_buck', supplierId: 'C311983', name: 'TPS54302DDCR', footprint: 'SOT-23-6' },
      { ref: 'R1', category: 'resistor', supplierId: 'C25803', name: '100k', footprint: 'R0603', ratings: { ohms: 100000 } },
      { ref: 'R5', category: 'resistor', supplierId: 'C25804', name: '10k', footprint: 'R0603', ratings: { ohms: 10000 } },
      { ref: 'U2', category: 'ic_ldo', supplierId: 'C6186', name: 'AMS1117-3.3', footprint: 'SOT-223' },
    ],
  });
  const uvloBad = badUvlo.findings.find((x) => x.id === 'UVLO-01');
  assert.ok(uvloBad && uvloBad.severity === 'CRITICAL', `100k/10k at 10.5V must be CRITICAL, got ${uvloBad?.severity}`);
  const ldoMissing = badUvlo.findings.find((x) => x.id === 'LDO-01');
  assert.ok(ldoMissing && ldoMissing.severity === 'WARNING', 'Missing postLdoIout must emit WARNING on LDO-01');

  const goodUvlo = auditPowerDesign({
    spec: {
      topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2.5,
      uvloDivider: true, postLdoVout: 3.3, postLdoIout: 0.3, layers: 4,
    },
    parts: [
      { ref: 'U1', category: 'ic_buck', supplierId: 'C311983', name: 'TPS54302DDCR', footprint: 'SOT-23-6' },
      { ref: 'R1', category: 'resistor', supplierId: 'C25803', name: '100k', footprint: 'R0603', ratings: { ohms: 100000 } },
      { ref: 'R5', category: 'resistor', supplierId: 'C22809', name: '15k', footprint: 'R0603', ratings: { ohms: 15000 } },
      { ref: 'U2', category: 'ic_ldo', supplierId: 'C6186', name: 'AMS1117-3.3', footprint: 'SOT-223' },
    ],
  });
  const uvloOk = goodUvlo.findings.find((x) => x.id === 'UVLO-01');
  assert.ok(uvloOk && uvloOk.severity === 'PASS', `100k/15k at 10.5V should pass UVLO-01, got ${JSON.stringify(uvloOk)}`);
  const ldoOk = goodUvlo.findings.find((x) => x.id === 'LDO-01');
  assert.ok(ldoOk && ldoOk.severity === 'PASS', `3.3V@0.3A LDO should pass LDO-01, got ${JSON.stringify(ldoOk)}`);
});

test('Dangling POURED records trigger FMT-01 WARNING and pruneDanglingPouredRecords removes them cleanly', () => {
  const os = require('os');
  const { pruneDanglingPouredRecords } = require('../lib/pcb/pipeline');
  const { analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-pour-'));
  const pcbDir = path.join(tmpDir, 'pcb');
  fs.mkdirSync(pcbDir, { recursive: true });
  const epcb = path.join(pcbDir, 'PCB1.epcb2');
  const sample = [
    '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","uuid":"testpcb"}|',
    '{"type":"POUR","ticket":2,"id":"old_pour"}||{"netName":"GND","layerId":2,"path":[[0,0,"L",100,0,100,100,0,100,0,0]]}|',
    '{"type":"POURED","ticket":3,"id":"[\\"POURED\\",\\"old_pour\\"]"}||{"pourFill":[]}|',
    '{"type":"POUR","ticket":4,"id":"old_pour"}|||',
    '{"type":"POUR","ticket":5,"id":"new_pour"}||{"netName":"GND","layerId":2,"path":[[0,0,"L",100,0,100,100,0,100,0,0]]}|',
    '{"type":"POURED","ticket":6,"id":"[\\"POURED\\",\\"new_pour\\"]"}||{"pourFill":[]}|',
  ].join('\n') + '\n';
  fs.writeFileSync(epcb, sample, 'utf8');

  const before = analyzeEpcb2Geometry(epcb);
  assert.equal(before.danglingPouredCount, 1);
  const repBefore = auditPowerDesign({
    spec: { topology: 'ldo', vinMin: 4.5, vinNom: 5, vinMax: 5.5, vout: 3.3, iout: 0.2 },
    eprj3Path: tmpDir,
  });
  const fmtBefore = repBefore.findings.find((f) => f.id === 'FMT-01');
  assert.ok(fmtBefore && fmtBefore.severity === 'WARNING', 'Dangling POURED must trigger FMT-01 WARNING');

  const res = pruneDanglingPouredRecords(epcb);
  assert.equal(res.prunedCount, 1);
  const after = analyzeEpcb2Geometry(epcb);
  assert.equal(after.danglingPouredCount, 0);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Shared validatePowerSpec rejects physically inconsistent power specs', () => {
  const { validatePowerSpec } = require('../lib/calc');
  assert.throws(() => validatePowerSpec({ topology: 'buck', vinMin: 4, vinNom: 12, vinMax: 15, vout: 5, iout: 2 }), /vinMin/);
  assert.throws(() => validatePowerSpec({ topology: 'buck', vinMin: 16, vinNom: 12, vinMax: 15, vout: 5, iout: 2 }), /输入电压范围/);
  assert.throws(() => validatePowerSpec({ topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, layers: 3 }), /layers/);
  assert.throws(() => validatePowerSpec({ topology: 'halfbridge', vbusMin: 90, vbusNom: 80, vbusMax: 84, iout: 30 }), /母线电压范围/);
});
