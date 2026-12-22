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
});
