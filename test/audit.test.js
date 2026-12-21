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
      bottomNonGndSegments: 1,
      thermalViasPlaced: 10,
      gndStitchVias: 8,
      minSwToFbMil: 83.1,
      hotLoopDistanceMil: 145.3,
      powerTrunkWidthByNet: { VIN: 24, SW: 34, VOUT: 34 },
    },
    edaVerification: { ratlinesTotal: 0, drcCount: 0 },
  });
  assert.equal(report.summary.critical, 0, JSON.stringify(report.findings.filter((f) => f.severity === 'CRITICAL')));
});
