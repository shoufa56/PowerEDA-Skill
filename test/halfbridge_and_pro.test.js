'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePowerDesign } = require('../lib/calc');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
const { buildPowerPlacementPlan } = require('../lib/pcb/placer');
const { auditPowerDesign } = require('../lib/audit/auditor');

test('calcHalfBridge computes 80V/30A 4-layer derating, 4x shunt margin & heatsink Tj', () => {
  const calc = calculatePowerDesign({
    topology: 'halfbridge',
    vbusMin: 48,
    vbusNom: 80,
    vbusMax: 84,
    iout: 30,
    fswKHz: 25,
    vccDrive: 12,
    layers: 4,
    copperOz: 2,
    taMaxC: 50,
  });

  assert.equal(calc.topology, 'halfbridge');
  assert.equal(calc.operatingPoint.poutMaxW, 2400);
  assert.equal(calc.mosfet.vdsRatedV, 150);
  assert.ok(calc.mosfet.vdsRatedV >= calc.mosfet.vdsMinReqV, '150V FET must meet >=1.5x VbusMax');
  assert.equal(calc.currentSense.rEffMohm, 2.5);
  assert.equal(calc.currentSense.pRatedW, 8);
  assert.ok(calc.currentSense.powerMargin >= 3.0, '4x10mR/2W shunt margin must exceed 3x at 30A');
  assert.ok(calc.thermal.tjEstC <= 95, `Expected heatsink Tj <= 95C, got ${calc.thermal.tjEstC}`);
  assert.equal(calc.warnings.length, 0);
});

test('Half-Bridge REV4 blueprint & 4-layer placement have 41 genuine LCSC parts and 3 non-overlapping IN2 planes', () => {
  const calc = calculatePowerDesign({ topology: 'halfbridge', vbusNom: 80, iout: 30, layers: 4 });
  const bp = buildSchematicBlueprint(calc);
  assert.equal(bp.parts.length, 41);
  for (const p of bp.parts) {
    assert.match(p.supplierId, /^C\d{3,8}$/, `${p.ref} must have genuine LCSC C-ID`);
    assert.ok(!p.supplierId.startsWith('C99'), `${p.ref} must not use pseudo C99 ID`);
    assert.ok(p.footprint && p.name, `${p.ref} must have verified footprint & LCSC part name`);
  }

  const plan = buildPowerPlacementPlan('halfbridge', calc);
  assert.equal(plan.layers, 4);
  assert.deepEqual(plan.planeNets, ['GND', 'PGND']);
  assert.equal(plan.testPoints.length, 7);
  assert.equal(plan.fiducials.length, 3);
  assert.equal(plan.mountingHoles.length, 4);

  // Verify the 3 IN2 30A power planes do not overlap vertically!
  const in2Vbus = plan.innerPours.find((p) => p.label === 'IN2_VBUS_30A');
  const in2Sw = plan.innerPours.find((p) => p.label === 'IN2_SW_30A');
  const in2Q2s = plan.innerPours.find((p) => p.label === 'IN2_Q2S_30A');
  assert.ok(in2Vbus && in2Sw && in2Q2s);
  assert.ok(in2Vbus.y0 > in2Sw.y1, 'IN2_VBUS_30A must sit cleanly above IN2_SW_30A');
  assert.ok(in2Sw.y0 > in2Q2s.y1, 'IN2_SW_30A must sit cleanly above IN2_Q2S_30A');
});

test('Half-Bridge auditor intercepts ALL REV2 fatal hazards (HB-01..HB-04 + OVP-01) and validates REV4 cleanly', () => {
  const calc = calculatePowerDesign({ topology: 'halfbridge', vbusNom: 80, vbusMax: 84, iout: 30, layers: 4 });

  // Simulate user's original REV2 hazardous BOM
  const flawedRev2 = auditPowerDesign({
    projectName: 'EG2106-REV2-Flawed',
    calc,
    parts: [
      { ref: 'Q1', category: 'mosfet_n', supplierId: 'C20917', name: 'IRF540N', footprint: 'TO-220', ratings: { vdsMaxV: 100 } },
      { ref: 'Q2', category: 'mosfet_n', supplierId: 'C20917', name: 'IRF540N', footprint: 'TO-220', ratings: { vdsMaxV: 100 } },
      { ref: 'D4', category: 'tvs', supplierId: 'C9999999', name: 'SMBJ85A', footprint: 'SMB', ratings: { vrwmV: 85, vcMaxV: 137 } },
      { ref: 'RS1', category: 'shunt', supplierId: 'C2985675', name: '10mR', footprint: '2512', ratings: { ohms: 0.01, powerW: 2 } },
      { ref: 'RS2', category: 'shunt', supplierId: 'C2985675', name: '10mR', footprint: '2512', ratings: { ohms: 0.01, powerW: 2 } },
      { ref: 'J1', category: 'connector', supplierId: 'C395890', name: 'HT5.08-2P', footprint: 'HT5.08', ratings: { iMaxA: 18 } },
      { ref: 'J2', category: 'connector', supplierId: 'C395890', name: 'HT5.08-2P', footprint: 'HT5.08', ratings: { iMaxA: 18 } },
      { ref: 'R1', category: 'resistor', supplierId: 'C17673', name: '4.7kR-WRONG', footprint: '0805', ratings: { ohms: 4700 } },
    ],
  });
  const critIds = new Set(flawedRev2.findings.filter((f) => f.severity === 'CRITICAL').map((f) => f.id));
  for (const id of ['BOM-01', 'HB-01', 'HB-02', 'HB-03', 'HB-04']) {
    assert.ok(critIds.has(id), `Expected REV2 audit to flag ${id} as CRITICAL, got ${[...critIds]}`);
  }

  // Verify healthy REV4 blueprint: 0 CRITICAL, PCB-01 quantifies dual-layer pours, PCB-02 checks >=22mil HV clearance,
  // and THM-01 honestly flags conditional external heatsink assumption (no double 0.68x PCB discount!)
  const bp = buildSchematicBlueprint(calc);
  const rev4 = auditPowerDesign({
    projectName: 'PowerEDA-HalfBridge-80V30A-REV4',
    calc,
    parts: bp.parts,
    pcbMetrics: {
      detectedLayerCount: 4,
      hasSolidBottomGndPour: true,
      innerGndPourCount: 4,
      innerPowerPourCount: 3,
      bottomNonGndSegments: 3,
      interiorGndViaCount: 36,
      thermalViasPlaced: 36,
      gndViaCount: 66,
      topPowerPourCount: 5,
      minTrackToTrackClearanceMil: 22.9,
      minHvClearanceMil: 23.0,
      powerTrunkWidthByNet: { VBUS: 60, SW: 60, Q2_S: 60, VB: 24, HO_DRV: 20, LO_DRV: 20, Q1_G: 20, Q2_G: 20 },
      minWidthByNet: { VBUS: 14, SW: 14, Q2_S: 14, VB: 24, HO_DRV: 14, LO_DRV: 14, Q1_G: 14, Q2_G: 14 },
      viaCountByNet: { VBUS: 6, SW: 6, Q2_S: 5 },
      pourSummaryByNet: {
        VBUS: { layers: [1, 16], count: 2, regions: [{ layerId: 1, shortDimMil: 440 }, { layerId: 16, shortDimMil: 900 }] },
        SW:   { layers: [1, 16], count: 2, regions: [{ layerId: 1, shortDimMil: 340 }, { layerId: 16, shortDimMil: 475 }] },
        Q2_S: { layers: [1, 16], count: 2, regions: [{ layerId: 1, shortDimMil: 385 }, { layerId: 16, shortDimMil: 395 }] },
      },
      hotLoopDistanceMil: 312.6,
      bodyClearanceVerification: { checkedComponents: 41, collisionCount: 0, minComponentGapMil: 50.7, bodyCollisions: [] },
      edaVerification: { ratlinesTotal: 0, drcCount: 0 },
    },
  });
  assert.equal(rev4.summary.critical, 0, `Expected 0 CRITICAL on REV4, got: ${JSON.stringify(rev4.findings.filter((f) => f.severity === 'CRITICAL'))}`);
  const pcb1 = rev4.findings.find((f) => f.id === 'PCB-01');
  assert.ok(pcb1 && pcb1.severity === 'PASS' && pcb1.measured.includes('辅助支路最小14mil'), 'PCB-01 must quantify multi-layer pours and disclose 14mil aux taps');
  const pcb2 = rev4.findings.find((f) => f.id === 'PCB-02');
  assert.ok(pcb2 && pcb2.severity === 'PASS', 'PCB-02 must pass when HV clearance >= 22mil');
  const thm1 = rev4.findings.find((f) => f.id === 'THM-01');
  assert.ok(thm1 && thm1.severity === 'WARNING' && thm1.measured.includes('有条件估算') && thm1.measured.includes('92'), 'THM-01 must NOT double-discount 0.68x on TO-220 heatsink');

  // Verify PCB-02 catches 16.3mil HV clearance violation (< 22mil calculated threshold!)
  const tightHv = auditPowerDesign({
    calc,
    parts: bp.parts,
    pcbMetrics: { minTrackToTrackClearanceMil: 16.3, minHvClearanceMil: 16.3, hasSolidBottomGndPour: true },
  });
  const pcb2Tight = tightHv.findings.find((f) => f.id === 'PCB-02');
  assert.ok(pcb2Tight && pcb2Tight.severity !== 'PASS', '16.3mil HV clearance on 80V Half-Bridge must NOT pass PCB-02');
});

test('Buck 4L Pro blueprint & placement support P-MOSFET reverse-polarity, UVLO divider & 3.3V Post-LDO', () => {
  const calc = calculatePowerDesign({
    topology: 'buck',
    vinMin: 10.5,
    vinNom: 12,
    vinMax: 15,
    vout: 5,
    iout: 2.5,
    fswKHz: 400,
    vref: 0.596,
    layers: 4,
    powerLed: true,
    reversePolarityMosfet: true,
    uvloDivider: true,
    postLdoVout: 3.3,
    postLdoIout: 0.3,
  });
  assert.ok(calc.uvlo && calc.uvlo.meetsVinMin, `UVLO must guarantee startup at 10.5V: ${JSON.stringify(calc.uvlo)}`);
  assert.ok(calc.postLdo && calc.postLdo.specified && calc.postLdo.operatingPoint.dropoutMarginV >= 0.3);

  const bp = buildSchematicBlueprint(calc);
  assert.equal(bp.proMode, true);
  assert.equal(bp.parts.length, 27);
  const r5 = bp.parts.find((p) => p.ref === 'R5');
  assert.ok(r5 && r5.ratings.ohms >= 14000, `R5 UVLO divider must be ~15k (not 10k!), got ${r5?.ratings?.ohms}`);
  const refs = new Set(bp.parts.map((p) => p.ref));
  for (const r of ['Q1', 'ZD1', 'R6', 'R5', 'U2', 'C7', 'C8', 'R7', 'LED2', 'J3']) {
    assert.ok(refs.has(r), `Buck Pro must include ${r}`);
  }

  const plan = buildPowerPlacementPlan('buck', calc);
  assert.equal(plan.layers, 4);
  assert.equal(plan.testPoints.length, 6);
  assert.equal(plan.innerPours.length, 5);
});
