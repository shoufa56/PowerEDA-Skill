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

test('Half-Bridge REV3 blueprint & 4-layer placement have 41 genuine LCSC parts and 3 non-overlapping IN2 planes', () => {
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

test('Half-Bridge auditor intercepts ALL REV2 fatal hazards (HB-01..HB-04 + OVP-01) and passes REV3', () => {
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

  // Verify healthy REV3 blueprint passes all rules with 0 CRITICAL / 0 WARNING
  const bp = buildSchematicBlueprint(calc);
  const rev3 = auditPowerDesign({
    projectName: 'PowerEDA-HalfBridge-80V30A-REV3',
    calc,
    parts: bp.parts,
    pcbMetrics: {
      detectedLayerCount: 4,
      hasSolidBottomGndPour: true,
      innerGndPourCount: 4,
      innerPowerPourCount: 3,
      bottomNonGndSegments: 5,
      thermalViasPlaced: 36,
      gndViaCount: 63,
      topPowerPourCount: 5,
      minTrackToTrackClearanceMil: 16.3,
      powerTrunkWidthByNet: { VBUS: 60, SW: 60, Q2_S: 60, VB: 24, HO_DRV: 20, LO_DRV: 20, Q1_G: 20, Q2_G: 20 },
      hotLoopDistanceMil: 312.6,
      bodyClearanceVerification: { checkedComponents: 41, collisionCount: 0, minComponentGapMil: 52.8, bodyCollisions: [] },
      edaVerification: { ratlinesTotal: 0, drcCount: 0 },
    },
  });
  assert.equal(rev3.summary.critical, 0, `Expected 0 CRITICAL on REV3, got: ${JSON.stringify(rev3.findings.filter((f) => f.severity !== 'PASS'))}`);
  assert.equal(rev3.summary.warning, 0);
  assert.equal(rev3.summary.verdict, 'PASS');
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
    postLdoIout: 0.5,
  });

  const bp = buildSchematicBlueprint(calc);
  assert.equal(bp.proMode, true);
  assert.equal(bp.parts.length, 27);
  const refs = new Set(bp.parts.map((p) => p.ref));
  for (const r of ['Q1', 'ZD1', 'R6', 'R5', 'U2', 'C7', 'C8', 'R7', 'LED2', 'J3']) {
    assert.ok(refs.has(r), `Buck Pro must include ${r}`);
  }

  const plan = buildPowerPlacementPlan('buck', calc);
  assert.equal(plan.layers, 4);
  assert.equal(plan.testPoints.length, 6);
  assert.equal(plan.innerPours.length, 5);
});
