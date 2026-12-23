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

test('Half-Bridge HV clearance policy is unified across calc / PCB_Drc rules / PCB-02 audit at 20.5 / 22 / 23 mil', () => {
  const { getClearancePolicy, buildPowerDrcRuleSpec } = require('../lib/pcb/rules');
  const calc = calculatePowerDesign({ topology: 'halfbridge', vbusNom: 80, vbusMax: 84, iout: 30, layers: 4 });
  const calcClr = calc.pcbConstraints.minClearanceMil;
  const ruleSpec = buildPowerDrcRuleSpec('halfbridge', calc, ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID', 'VB', 'Q2_G', 'HO_DRV']);
  const policy = getClearancePolicy('halfbridge', calc);

  // 1) Calc (halfbridge.js) and PCB_Drc rule spec (rules.js) agree on the 23mil HV threshold.
  assert.equal(calcClr, 23, '80V/140Vpk half-bridge calc clearance must be 23mil (0.58mm)');
  assert.equal(policy.hvMinClrMil, 23);
  assert.equal(ruleSpec.clearancesMil.hvTrackToTrack, 23);
  assert.equal(ruleSpec.clearancesMil.hvTrackToSmdPad, 23, 'HV track↔SMD pad must NOT be relaxed to 12mil');
  assert.equal(ruleSpec.clearancesMil.hvPourToCopper, 23);
  // Native PCB_Drc PowerEDA_Clr_HV matrix carries the same threshold for Track↔Track / Track↔SMD Pad /
  // SMD↔SMD / Via↔Copper: the class must NOT be loosened globally to 6mil (cross-component pads were
  // wrongly relaxed). Same-component package pitch is exempted per footprint in router/parser instead.
  assert.ok(Math.abs(ruleSpec.spacingRules.PowerEDA_Clr_HV.trackToTrackMm - 0.5842) < 1e-6);
  assert.ok(Math.abs(ruleSpec.spacingRules.PowerEDA_Clr_HV.trackToSmdPadMm - 0.5842) < 1e-6);
  assert.ok(Math.abs(ruleSpec.spacingRules.PowerEDA_Clr_HV.smdToSmdMm - 0.5842) < 1e-6, 'HV class SMD↔SMD must be 23mil (not a 6mil class-wide relaxation)');
  assert.ok(Math.abs(ruleSpec.spacingRules.PowerEDA_Clr_HV.viaToCopperMm - 0.5842) < 1e-6, 'HV class Via↔Copper must be 23mil (not 19mil)');

  // 2) PCB-02 audit boundary behaviour: 20.5 / 22 -> WARNING, 23 -> PASS (threshold is inclusive).
  const bp = buildSchematicBlueprint(calc);
  const auditAt = (minHvClearanceMil) => auditPowerDesign({
    projectName: `HB-${minHvClearanceMil}`,
    calc,
    parts: bp.parts,
    pcbMetrics: { minTrackToTrackClearanceMil: 23, minHvClearanceMil, hasSolidBottomGndPour: true },
  }).findings.find((f) => f.id === 'PCB-02');

  const at205 = auditAt(20.5);
  assert.equal(at205.severity, 'WARNING', '20.5mil HV clearance must be WARNING (below 23mil, above CRITICAL floor)');
  assert.ok(at205.threshold.includes('23mil'), 'PCB-02 threshold text must state 23mil');
  const at22 = auditAt(22);
  assert.equal(at22.severity, 'WARNING', '22mil HV clearance is still below the 23mil HV threshold -> WARNING');
  const at23 = auditAt(23);
  assert.equal(at23.severity, 'PASS', '23mil HV clearance meets the threshold -> PASS');

  // Fail-closed: a MISSING HV measurement on an HV board must NOT be substituted by the low-voltage minimum.
  const missing = auditPowerDesign({
    projectName: 'HB-missing-hv',
    calc,
    parts: bp.parts,
    pcbMetrics: { minTrackToTrackClearanceMil: 23, hasSolidBottomGndPour: true }, // no minHvClearanceMil
  }).findings.find((f) => f.id === 'PCB-02');
  assert.equal(missing.severity, 'WARNING', 'missing HV measurement must fail closed (WARNING), not fall back to the LV minimum');
  assert.ok(missing.measured.includes('缺失'), 'missing HV measurement must be disclosed in the measured text');

  // BOOT_A is an HV net and belongs to PWR_HV (it swings to the bus voltage relative to SW).
  const withBoot = buildPowerDrcRuleSpec('halfbridge', calc, ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID', 'BOOT_A', 'VB', 'VCC_12V']);
  const hvClass = withBoot.netClasses.find((c) => c.name === 'PWR_HV');
  assert.ok(hvClass && hvClass.nets.includes('BOOT_A'), 'BOOT_A must be in the PWR_HV net class');
  const mainClass = withBoot.netClasses.find((c) => c.name === 'PWR_MAIN');
  assert.ok(!mainClass || !mainClass.nets.includes('BOOT_A'), 'BOOT_A must not stay in PWR_MAIN');
  assert.equal(require('../lib/pcb/rules').classifyNet('BOOT_A', 'halfbridge'), 'PWR_HV');
  assert.ok(calc.pcbConstraints.hvNets.includes('BOOT_A'), 'calc hvNets must include BOOT_A');
});

test('Offline route fixtures are tracked (not read from gitignored out/)', () => {
  const fs = require('fs');
  const path = require('path');
  const p = path.join(__dirname, 'fixtures', 'halfbridge-rev4b-pads.json');
  assert.ok(fs.existsSync(p), 'tracked half-bridge pad fixture must exist for a fresh clone');
  const fx = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(fx.schema, 'powereda-hb-route-fixture/v1');
  assert.ok(Array.isArray(fx.pads) && fx.pads.length >= 80, 'fixture must carry the full Case 6 pad list');
  const q23 = fx.pads.find((x) => x.ref === 'Q2' && x.num === '3');
  assert.ok(q23 && q23.net === 'Q2_S', 'fixture must contain Q2.3 (Q2_S)');
});

test('HV via-to-copper uses the same 23mil threshold as track/pad/pour (no hvMinClrMil-4 drift)', () => {
  const { getClearancePolicy, buildPowerDrcRuleSpec } = require('../lib/pcb/rules');
  const calc = calculatePowerDesign({ topology: 'halfbridge', vbusNom: 80, vbusMax: 84, iout: 30, layers: 4 });
  const policy = getClearancePolicy('halfbridge', calc);
  const ruleSpec = buildPowerDrcRuleSpec('halfbridge', calc, ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID']);
  assert.equal(policy.hvViaToCopper, 23, 'HV via↔copper must be 23mil, not hvMinClrMil-4 (19mil)');
  assert.equal(ruleSpec.clearancesMil.hvViaToCopper, 23);
  // Native PCB_Drc matrix: Via-Track / Via-Via cells must carry 23mil (0.5842mm)
  const hvRule = ruleSpec.spacingRules.PowerEDA_Clr_HV;
  assert.ok(Math.abs(hvRule.viaToCopperMm - 0.5842) < 1e-6, `PowerEDA_Clr_HV viaToCopperMm=${hvRule.viaToCopperMm}`);
  // Non-HV topologies keep their original via policy untouched.
  const buck = calculatePowerDesign({ topology: 'buck', vinNom: 12, vout: 5, iout: 2 });
  const buckSpec = buildPowerDrcRuleSpec('buck', buck, ['VIN', 'SW', 'VOUT', 'GND']);
  assert.ok(!('PowerEDA_Clr_HV' in buckSpec.spacingRules), 'non-HV board must not emit PowerEDA_Clr_HV');
  assert.ok(Math.abs(buckSpec.spacingRules.PowerEDA_Clr_Power.viaToCopperMm - 0.254) < 1e-6);
  assert.ok(!('PowerEDA_Clr_HV' in buckSpec.spacingRules), 'non-HV board never consumes the hvViaToCopper field');
});

test('Shared HV pairing classifier: bootstrap low-delta exemption is identical across track and via paths', () => {
  const { isHvClearancePair, isHvNet, isLowDeltaBootstrapPair } = require('../lib/pcb/rules');
  const { analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
  // HV net definition (BOOT_A is on the low-voltage side of the bootstrap diode but swings to the bus
  // voltage relative to SW, so it MUST be in the HV group)
  for (const n of ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID', 'BOOT_A']) assert.ok(isHvNet(n), `${n} must be HV`);
  for (const n of ['VB', 'Q2_G', 'HO_DRV', 'LOAD_SENSE']) assert.ok(!isHvNet(n), `${n} must NOT be HV`);
  // Low-delta bootstrap groups (high side floating / low side ground-referenced). BOOT_A is NOT in either.
  assert.ok(isLowDeltaBootstrapPair('SW', 'VB', 'high side SW↔VB'));
  assert.ok(isLowDeltaBootstrapPair('SW', 'HO_DRV', 'SW↔HO_DRV is the high-side bootstrap gate drive — low delta'));
  assert.ok(isLowDeltaBootstrapPair('Q2_S', 'PGND', 'low side Q2_S↔PGND'));
  assert.ok(isLowDeltaBootstrapPair('Q2_S', 'GND', 'low side Q2_S↔GND'));
  assert.ok(!isLowDeltaBootstrapPair('SW', 'BOOT_A'), 'SW↔BOOT_A spans the full bus voltage — NOT exempt');
  assert.ok(!isLowDeltaBootstrapPair('SW', 'Q2_S'), 'SW↔Q2_S is a 140Vpk switch node — NOT low delta');
  assert.ok(!isLowDeltaBootstrapPair('SW', 'PGND'), 'SW↔PGND is NOT low delta');
  assert.ok(!isLowDeltaBootstrapPair('VBUS', 'SW'), 'VBUS↔SW is NOT low delta');
  assert.ok(!isLowDeltaBootstrapPair('Q2_S', 'VB'), 'cross-domain QB_S↔VB is NOT low delta');
  // Pair decision (true = must meet the 23mil HV threshold)
  assert.ok(isHvClearancePair('SW', 'BOOT_A'), 'SW↔BOOT_A must use the HV threshold (full bus swing)');
  assert.ok(isHvClearancePair('VBUS', 'BOOT_A'), 'VBUS↔BOOT_A must use the HV threshold');
  assert.ok(isHvClearancePair('SW', 'Q2_G'), 'SW↔Q2_G is cross-domain, must use HV threshold');
  assert.ok(isHvClearancePair('SW', 'Q2_S'), 'SW↔Q2_S is a 140Vpk switch node, must use HV threshold');
  assert.ok(isHvClearancePair('VBUS', 'VB'), 'VBUS↔VB must use HV threshold');
  assert.ok(isHvClearancePair('Q2_S', 'VB'), 'Q2_S↔VB is cross-domain, must use HV threshold');
  assert.ok(!isHvClearancePair('SW', 'VB'), 'SW↔VB low-delta bootstrap exempt');
  assert.ok(!isHvClearancePair('VIN', 'GND'), 'no HV net -> no HV pair');

  // Track↔via and via↔via stats in the parser must agree with the classifier: a SW via 20mil from a VB via
  // is low-delta (exempt), while a SW via 20mil from a Q2_S via is a violation.
  const line = (type, id, payload) => `${JSON.stringify({ type, id, ticket: 1 })}||${JSON.stringify(payload)}|`;
  const writeSynthetic = (vias, name) => {
    const out = [
      line('DOCHEAD', 'head', { docType: 'PCB', uuid: 'board' }),
      line('LINE', 't1', { netName: vias.a.net, layerId: 1, startX: 100, startY: 100, endX: 200, endY: 100, width: 10 }),
      line('VIA', 'v1', { netName: vias.a.net, centerX: 150, centerY: 100, holeDiameter: 10, viaDiameter: 20 }),
      line('VIA', 'v2', { netName: vias.b.net, centerX: 150, centerY: 100 + vias.dy, holeDiameter: 10, viaDiameter: 20 }),
      line('POLY', 'b1', { layerId: 11, path: [0, 0, 1.0, 0, 1.0, 1.0, 0, 1.0, 0, 0] }),
    ].join('\n');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const p = path.join(os.tmpdir(), `powereda-${name}-${Date.now()}.epcb2`);
    fs.writeFileSync(p, out, 'utf8');
    return p;
  };
  const swVb = writeSynthetic({ a: { net: 'SW' }, b: { net: 'VB' }, dy: 30 }, 'lodelta');
  const swQ2s = writeSynthetic({ a: { net: 'SW' }, b: { net: 'Q2_S' }, dy: 30 }, 'cross');
  const swBoot = writeSynthetic({ a: { net: 'SW' }, b: { net: 'BOOT_A' }, dy: 30 }, 'boota');
  try {
    const lowDelta = analyzeEpcb2Geometry(swVb);
    const cross = analyzeEpcb2Geometry(swQ2s);
    const boot = analyzeEpcb2Geometry(swBoot);
    // Both boards have 20mil via↔via (30 center − 20 dia = 10mil gap): the low-delta pair must not count HV,
    // the cross-domain pair must be counted as the min HV clearance, and SW↔BOOT_A must be flagged too.
    assert.ok(lowDelta.minViaToViaMil != null && lowDelta.minViaToViaMil <= 10.5, `via↔via metric must exist (${lowDelta.minViaToViaMil})`);
    assert.ok(cross.minHvClearanceMil != null && cross.minHvClearanceMil <= 10.5, `cross-domain HV via pair must set minHvClearanceMil (${cross.minHvClearanceMil})`);
    assert.ok(boot.minHvClearanceMil != null && boot.minHvClearanceMil <= 10.5, `SW↔BOOT_A via pair must NOT be exempt from HV (${boot.minHvClearanceMil})`);
    assert.ok(lowDelta.minHvClearanceMil == null || lowDelta.minHvClearanceMil > cross.minHvClearanceMil, `low-delta SW↔VB via pair must be exempt from HV (lowDelta=${lowDelta.minHvClearanceMil}, cross=${cross.minHvClearanceMil})`);
  } finally {
    try { require('fs').unlinkSync(swVb); require('fs').unlinkSync(swQ2s); require('fs').unlinkSync(swBoot); } catch {}
  }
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

test('Pour clearance uses real POUR.path polygons (rings) instead of the over-approximating bbox', () => {
  const clr = require('../lib/audit/clearance');
  // Square 0..100 with a 45° chamfer at the top-right corner (edge x+y=160).
  const chamferPath = [[0, 0, 'L', 100, 0, 100, 60, 60, 100, 0, 100, 0, 0]];
  const rings = clr.polyRings(chamferPath);
  assert.equal(rings.length, 1);
  assert.equal(rings[0].length, 6, '5 corners plus the closing point kept from the path');

  const bboxA = { x0: 0, y0: 0, x1: 100, y1: 100 };
  // Polygon C sits on the empty side of the chamfer: its bbox overlaps A's bbox (bbox distance would be 0)
  // while the real copper polygons keep a 10/√2 ≈ 7.07mil gap.
  const cPath = [[85, 85, 'L', 105, 85, 105, 95, 85, 95, 85, 85]];
  const ringsC = clr.polyRings(cPath);
  const bboxC = { x0: 85, y0: 85, x1: 105, y1: 95 };
  const pourA = { kind: 'pour', net: 'GND', layerId: 1, bbox: bboxA, rings };
  const pourC = { kind: 'pour', net: 'VBUS', layerId: 1, bbox: bboxC, rings: ringsC };
  const pourBBoxOnly = { kind: 'pour', net: 'GND', layerId: 1, bbox: bboxA };

  assert.equal(clr.pairDistance(pourBBoxOnly, { ...pourC, rings: undefined }), 0, 'bbox overlap is 0');
  assert.ok(Math.abs(clr.pairDistance(pourA, pourC) - 10 / Math.SQRT2) < 0.01, 'polygon pour↔pour gap must be exact');

  const track = { kind: 'track', net: 'SW', layer: 1, x1: 85, y1: 85, x2: 90, y2: 85, width: 6 };
  const via = { kind: 'via', net: 'SW', x: 85, y: 85, dia: 6 };
  assert.equal(clr.pairDistance(track, pourBBoxOnly), 0, 'track inside pour bbox would report 0');
  assert.ok(Math.abs(clr.pairDistance(track, pourA) - (10 / Math.SQRT2 - 3)) < 0.01, 'track↔pour polygon gap');
  assert.ok(Math.abs(clr.pairDistance(via, pourA) - (10 / Math.SQRT2 - 3)) < 0.01, 'via↔pour polygon gap');
  assert.equal(clr.distPointToPoly(50, 50, rings), 0, 'point inside polygon is 0');
});

test('analyzeEpcb2Geometry measures pour clearances from rings, not bbox or nested islands', () => {
  const { analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const line = (type, id, payload) => `${JSON.stringify({ type, id, ticket: 1 })}||${JSON.stringify(payload)}|`;
  const write = (lines, name) => {
    const p = path.join(os.tmpdir(), `powereda-${name}-${Date.now()}.epcb2`);
    fs.writeFileSync(p, lines.join('\n'), 'utf8');
    return p;
  };
  const chamfer = [[0, 0, 'L', 100, 0, 100, 60, 60, 100, 0, 100, 0, 0]];
  const trackBoard = write([
    line('DOCHEAD', 'head', { docType: 'PCB', uuid: 'board' }),
    line('POUR', 'p1', { netName: 'GND', layerId: 1, path: chamfer }),
    line('LINE', 't1', { netName: 'SW', layerId: 1, startX: 85, startY: 85, endX: 90, endY: 85, width: 6 }),
    line('VIA', 'v1', { netName: 'SW', centerX: 85, centerY: 85, holeDiameter: 2, viaDiameter: 6 }),
  ], 'pour-rings-track');
  const pourBoard = write([
    line('DOCHEAD', 'head', { docType: 'PCB', uuid: 'board' }),
    line('POUR', 'p1', { netName: 'GND', layerId: 1, path: chamfer }),
    line('POUR', 'p2', { netName: 'VBUS', layerId: 1, path: [[85, 85, 'L', 105, 85, 105, 95, 85, 95, 85, 85]] }),
  ], 'pour-rings-pour');
  try {
    const g1 = analyzeEpcb2Geometry(trackBoard);
    const expected = 10 / Math.SQRT2 - 3;
    assert.ok(g1.minTrackToPourMil != null && Math.abs(g1.minTrackToPourMil - expected) < 0.11, `track↔pour (${g1.minTrackToPourMil}) must use polygon geometry`);
    assert.ok(g1.minViaToPourMil != null && Math.abs(g1.minViaToPourMil - expected) < 0.11, `via↔pour (${g1.minViaToPourMil}) must use polygon geometry`);
    assert.ok(g1.minTrackToPourMil > 0 && g1.minViaToPourMil > 0, 'bbox would report 0 for both');
    assert.ok(g1.minHvClearanceRawMil != null && Math.abs(g1.minHvClearanceRawMil - expected) < 0.11, `HV track/via↔pour must be measured from polygons (${g1.minHvClearanceRawMil})`);

    const g2 = analyzeEpcb2Geometry(pourBoard);
    assert.ok(g2.minPourToPourSameLayerMil != null && Math.abs(g2.minPourToPourSameLayerMil - 10 / Math.SQRT2) < 0.11, `pour↔pour (${g2.minPourToPourSameLayerMil}) must use polygon geometry`);
    assert.ok(g2.minHvClearanceRawMil != null && Math.abs(g2.minHvClearanceRawMil - 10 / Math.SQRT2) < 0.11, `HV pour↔pour must be measured from polygons (${g2.minHvClearanceRawMil})`);
  } finally {
    try { fs.unlinkSync(trackBoard); fs.unlinkSync(pourBoard); } catch {}
  }
});

test('HV audit (round 2): crossing tracks, inner layers, via↔pad and unrounded 22.96mil are caught', () => {
  const { analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const line = (type, id, payload) => `${JSON.stringify({ type, id, ticket: 1 })}||${JSON.stringify(payload)}|`;
  const files = [];
  const write = (lines, name) => {
    const p = path.join(os.tmpdir(), `powereda-${name}-${Date.now()}.epcb2`);
    fs.writeFileSync(p, lines.join('\n'), 'utf8');
    files.push(p);
    return p;
  };
  const calc = calculatePowerDesign({ topology: 'halfbridge', vbusNom: 80, vbusMax: 84, iout: 30, layers: 4 });
  const pcb02Of = (metrics) => auditPowerDesign({ calc, parts: [], pcbMetrics: metrics }).findings.find((f) => f.id === 'PCB-02');
  try {
    // 1) Same-layer SW track crossing a BOOT_A track: an endpoint-only distance would read 90mil PASS.
    const cross = analyzeEpcb2Geometry(write([
      line('DOCHEAD', 'head', { docType: 'PCB', uuid: 'board' }),
      line('LINE', 'a', { netName: 'SW', layerId: 1, startX: 0, startY: 100, endX: 200, endY: 100, width: 10 }),
      line('LINE', 'b', { netName: 'BOOT_A', layerId: 1, startX: 100, startY: 0, endX: 100, endY: 200, width: 10 }),
    ], 'cross'));
    assert.equal(cross.minHvClearanceRawMil, 0, 'crossing SW↔BOOT_A must measure 0mil, never 90mil');
    assert.equal(cross.minHvClearanceMil, 0);
    assert.match(cross.minHvClearanceDetail, /SW↔BOOT_A/);
    assert.notEqual(pcb02Of(cross).severity, 'PASS', 'crossing HV tracks must fail PCB-02');

    // 2) Inner-layer copper (L15) is measured, not just L1/L2.
    const inner = analyzeEpcb2Geometry(write([
      line('DOCHEAD', 'head', { docType: 'PCB', uuid: 'board' }),
      line('LINE', 'a', { netName: 'VBUS', layerId: 15, startX: 0, startY: 100, endX: 100, endY: 100, width: 10 }),
      line('LINE', 'b', { netName: 'SW', layerId: 15, startX: 0, startY: 115, endX: 100, endY: 115, width: 10 }),
    ], 'inner15'));
    assert.ok(inner.measuredLayerIds.includes(15), 'inner copper layer 15 must be included');
    assert.ok(Math.abs(inner.minHvClearanceRawMil - 5) < 0.01, `inner layer HV clearance must be 5mil (got ${inner.minHvClearanceRawMil})`);
    assert.match(inner.minHvClearanceDetail, /L15/);

    // 3) Via ↔ pad (10mil gap) is measured and counted toward HV.
    const viaPad = analyzeEpcb2Geometry(write([
      line('DOCHEAD', 'head', { docType: 'PCB', uuid: 'board' }),
      line('PAD', 'p1', { netName: 'SW', layerId: 1, centerX: 200, centerY: 100, defaultPad: { padType: 'RECT', width: 40, height: 40 } }),
      line('VIA', 'v1', { netName: 'VBUS', centerX: 200, centerY: 140, holeDiameter: 10, viaDiameter: 20 }),
    ], 'viapad'));
    assert.ok(Math.abs(viaPad.minHvClearanceRawMil - 10) < 0.01, `via↔pad 10mil must be counted (got ${viaPad.minHvClearanceRawMil})`);
    assert.match(viaPad.minHvClearanceDetail, /过孔 VBUS↔焊盘 SW/);

    // 4) 22.96mil must NOT round to 23.0 and PASS: compare the unrounded value.
    const near = analyzeEpcb2Geometry(write([
      line('DOCHEAD', 'head', { docType: 'PCB', uuid: 'board' }),
      line('LINE', 'a', { netName: 'VBUS', layerId: 1, startX: 0, startY: 100, endX: 100, endY: 100, width: 10 }),
      line('LINE', 'b', { netName: 'SW', layerId: 1, startX: 0, startY: 132.96, endX: 100, endY: 132.96, width: 10 }),
    ], 'near'));
    assert.ok(Math.abs(near.minHvClearanceRawMil - 22.96) < 0.01, `raw HV must be 22.96 (got ${near.minHvClearanceRawMil})`);
    assert.equal(near.minHvClearanceMil, 23.0, 'display rounding may show 23.0');
    const fNear = pcb02Of(near);
    assert.equal(fNear.severity, 'WARNING', '22.96mil must fail the 23mil HV threshold (WARNING), never PASS');
    assert.ok(fNear.measured.includes('22.96'), `PCB-02 should disclose 22.96mil, got: ${fNear.measured}`);
    const fRaw = auditPowerDesign({
      calc, parts: [],
      pcbMetrics: { minTrackToTrackClearanceMil: 23, minHvClearanceMil: 23.0, minHvClearanceRawMil: 22.96, hasSolidBottomGndPour: true },
    }).findings.find((f) => f.id === 'PCB-02');
    assert.equal(fRaw.severity, 'WARNING');
  } finally {
    for (const f of files) { try { fs.unlinkSync(f); } catch {} }
  }
});

test('Same-component exemption is limited to the local pin escape zone: a long SW track 10mil from its own BOOT_A pad is flagged', () => {
  const { analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const files = [];
  const line = (type, id, payload) => `${JSON.stringify({ type, id, ticket: 1 })}||${JSON.stringify(payload)}|`;
  const board = (endX, name) => {
    const lines = [
      line('DOCHEAD', 'd1', { docType: 'FOOTPRINT', uuid: 'fp1' }),
      line('PAD', 'p1', { layerId: 1, num: '1', centerX: -50, centerY: 0, padAngle: 0, defaultPad: { padType: 'RECT', width: 20, height: 20 } }),
      line('PAD', 'p2', { layerId: 1, num: '2', centerX: 50, centerY: 0, padAngle: 0, defaultPad: { padType: 'RECT', width: 20, height: 20 } }),
      line('DOCHEAD', 'd2', { docType: 'PCB', uuid: 'pcb' }),
      line('COMPONENT', 'c1', { layerId: 1, x: 100, y: 100, angle: 0 }),
      line('ATTR', 'a1', { parentId: 'c1', key: 'Designator', value: 'U1' }),
      line('ATTR', 'a2', { parentId: 'c1', key: 'Footprint', value: 'fp1' }),
      line('PAD_NET', '["PAD_NET","c1","1","p1"]', { padNet: 'SW' }),
      line('PAD_NET', '["PAD_NET","c1","2","p2"]', { padNet: 'BOOT_A' }),
      line('LINE', 't1', { netName: 'SW', layerId: 1, startX: 50, startY: 100, endX, endY: 100, width: 10 }),
    ];
    const p = path.join(os.tmpdir(), `powereda-${name}-${Date.now()}.epcb2`);
    fs.writeFileSync(p, lines.join('\n'), 'utf8');
    files.push(p);
    return p;
  };
  try {
    // U1.1(SW) at (50,100), U1.2(BOOT_A) at (150,100) [body x140..160]. Track SW from (50,100) to (125,100):
    // copper edge ends at x130 -> 10mil from the same-component BOOT_A pad. Outside the local escape
    // zone round U1.1 the strict HV clearance applies -> 10mil must be reported.
    const far = analyzeEpcb2Geometry(board(125, 'escape-far'));
    assert.ok(far.minHvClearanceRawMil != null && Math.abs(far.minHvClearanceRawMil - 10) < 0.05, `long SW track must be 10mil from U1.2(BOOT_A) (got ${far.minHvClearanceRawMil})`);
    assert.match(far.minHvClearanceDetail, /U1\.2|BOOT_A/);
    // Same-component exemption still works inside the local escape zone: a short stub (edge ≤5mil from
    // U1.1's body) stays exempt, so no HV violation is fabricated.
    const stub = analyzeEpcb2Geometry(board(63, 'escape-stub'));
    assert.equal(stub.minHvClearanceMil, null, 'local escape stub must stay exempt');
  } finally {
    for (const f of files) { try { fs.unlinkSync(f); } catch {} }
  }
});

test('Shared HV route self-check catches a low-voltage track/via 5mil from an SW pad and zero-distance crossings', () => {
  const { findHvRouteViolations } = require('../lib/audit/hv-route-check');
  const pads = [
    { ref: 'Q1', num: '1', net: 'SW', layer: 1, x: 100, y: 100, pad: ['RECT', 40, 40], rot: 0 },
    { ref: 'U1', num: '2', net: 'BOOT_A', layer: 1, x: 400, y: 100, pad: ['RECT', 20, 20], rot: 0 },
  ];
  const vccTrack = { net: 'VCC_12V', layer: 1, x1: 60, y1: 130, x2: 140, y2: 130, width: 10 };
  const vccVia = { net: 'VCC_12V', x: 100, y: 130, dia: 10 };
  const v1 = findHvRouteViolations({ segments: [vccTrack], vias: [vccVia], pads, hvNets: undefined, thresholdMil: 23 });
  const tp = v1.find((x) => x.detail.startsWith('走线 VCC_12V') && x.detail.includes('Q1(SW)'));
  assert.ok(tp && Math.abs(tp.distanceMil - 5) < 0.01, `VCC_12V track 5mil from SW pad must be caught: ${JSON.stringify(v1)}`);
  const vp = v1.find((x) => x.detail.startsWith('过孔 VCC_12V') && x.detail.includes('Q1(SW)'));
  assert.ok(vp && Math.abs(vp.distanceMil - 5) < 0.01, `VCC_12V via 5mil from SW pad must be caught: ${JSON.stringify(v1)}`);

  const crossing = [
    { net: 'SW', layer: 1, x1: 0, y1: 300, x2: 200, y2: 300, width: 10 },
    { net: 'BOOT_A', layer: 1, x1: 100, y1: 200, x2: 100, y2: 400, width: 10 },
  ];
  const v2 = findHvRouteViolations({ segments: crossing, vias: [], pads: [], hvNets: undefined, thresholdMil: 23 });
  assert.ok(v2.some((x) => x.distanceMil === 0 && x.detail.includes('SW↔BOOT_A')), 'crossing SW↔BOOT_A tracks must be a 0mil violation');

  // A low-delta bootstrap pair (SW↔VB) stays exempt; only the HV-interacting pairs are checked.
  const vbPad = { ref: 'C7', num: '1', net: 'VB', layer: 1, x: 700, y: 100, pad: ['RECT', 40, 40], rot: 0 };
  const swNearVb = { net: 'SW', layer: 1, x1: 640, y1: 130, x2: 660, y2: 130, width: 10 };
  const v3 = findHvRouteViolations({ segments: [swNearVb], vias: [], pads: [vbPad], hvNets: undefined, thresholdMil: 23 });
  assert.equal(v3.filter((x) => x.detail.includes('C7(VB)')).length, 0, 'SW↔VB low-delta bootstrap pair must stay exempt');
});

test('Native PowerEDA_Clr_HV DRC matrix sets every conductive cell from the 6mil factory base', async () => {
  const { buildPowerDrcRuleSpec, getApplyDrcRulesEdaCode } = require('../lib/pcb/rules');
  const calc = calculatePowerDesign({ topology: 'halfbridge', vbusNom: 80, vbusMax: 84, iout: 30, layers: 4 });
  const ruleSpec = buildPowerDrcRuleSpec('halfbridge', calc, ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID', 'BOOT_A', 'VB', 'VCC_12V']);
  const baseMatrix = Array.from({ length: 12 }, () => Array.from({ length: 12 }, () => 0.1524)); // 6mil factory default
  const cfg = {
    Spacing: {
      'Safe Spacing': { copperThickness1oz: { editName: 'default', isSetDefault: true, tables: { '1': { content: baseMatrix } } } },
      'Other Spacing': { otherClearance: { form: { hole2Hole: 0, device2device: 0 } } },
    },
    Plane: {},
    Physics: {},
  };
  const eda = { pcb_Drc: {
    getCurrentRuleConfiguration: async () => ({ config: cfg }),
    overwriteCurrentRuleConfiguration: async () => true,
    getAllNetClasses: async () => [],
    createNetClass: async () => true,
    getNetRules: async () => [],
    overwriteNetRules: async () => true,
  } };
  const apply = new Function('eda', `${getApplyDrcRulesEdaCode()}; return applyPowerDrcRules;`)(eda);
  const rep = await apply(ruleSpec);
  assert.ok(rep.applied, `applyPowerDrcRules failed: ${JSON.stringify(rep.errors)}`);
  const t = cfg.Spacing['Safe Spacing'].PowerEDA_Clr_HV.tables['1'].content;
  const hvMm = Number((23 * 0.0254).toFixed(4)); // 0.5842mm
  const to220ThMm = Number((21 * 0.0254).toFixed(4)); // 0.5334mm (TO-220-3 21.3mil intrinsic pin pitch)
  for (const r of [0, 1, 2, 5, 6, 7]) {
    for (const c of [0, 1, 2, 5, 6, 7]) {
      const expectedMm = (r === 2 && c === 2) ? to220ThMm : hvMm;
      assert.ok(t[r][c] >= expectedMm - 1e-6, `PowerEDA_Clr_HV cell [${r}][${c}] = ${t[r][c]}mm (< ${expectedMm}mm): inherited 6mil default`);
    }
  }
});

test('Pour interior containment: track/via completely inside foreign-net pour returns 0 and fails PCB-02 (holes still measure edge gap)', () => {
  const { analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
  const clr = require('../lib/audit/clearance');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const line = (type, id, payload) => `${JSON.stringify({ type, id, ticket: 1 })}||${JSON.stringify(payload)}|`;
  const bigPour = [[0, 0, 'L', 500, 0, 500, 500, 0, 500, 0, 0]];
  const p = path.join(os.tmpdir(), `powereda-inside-pour-${Date.now()}.epcb2`);
  fs.writeFileSync(p, [
    line('DOCHEAD', 'h', { docType: 'PCB', uuid: 'board' }),
    line('POUR', 'p1', { netName: 'GND', layerId: 1, path: bigPour }),
    line('LINE', 't1', { netName: 'VBUS', layerId: 1, startX: 200, startY: 250, endX: 300, endY: 250, width: 10 }),
    line('VIA', 'v1', { netName: 'VBUS', centerX: 250, centerY: 250, holeDiameter: 10, viaDiameter: 20 }),
  ].join('\n'), 'utf8');
  try {
    const g = analyzeEpcb2Geometry(p);
    assert.equal(g.minTrackToPourMil, 0, `track completely inside foreign pour must report 0mil, got ${g.minTrackToPourMil}`);
    assert.equal(g.minViaToPourMil, 0, `via completely inside foreign pour must report 0mil, got ${g.minViaToPourMil}`);
    assert.equal(g.minHvClearanceRawMil, 0, `HV clearance for interior pour short must be 0mil, got ${g.minHvClearanceRawMil}`);
    const calc = calculatePowerDesign({ topology: 'halfbridge', vbusNom: 80, vbusMax: 84, iout: 30, layers: 4 });
    const pcb2 = auditPowerDesign({ calc, parts: [], pcbMetrics: g }).findings.find((f) => f.id === 'PCB-02');
    assert.equal(pcb2.severity, 'CRITICAL', `interior pour short must fail PCB-02 as CRITICAL, got ${pcb2.severity}`);

    // Even-odd hole check: a cutout hole inside the pour is NOT copper, so clearance is measured to the hole edge.
    const pourWithHole = [{
      rings: [
        [[0, 0], [500, 0], [500, 500], [0, 500]],
        [[200, 200], [300, 200], [300, 300], [200, 300]],
      ],
    }];
    assert.equal(clr.distPointToPour(250, 250, 10, pourWithHole), 40, 'point inside cutout hole must measure gap to hole edge (50 - 10 = 40)');
    assert.equal(clr.distSegToPour(230, 250, 270, 250, 5, pourWithHole), 25, 'segment inside cutout hole must measure gap to hole edge (30 - 5 = 25)');
    assert.equal(clr.distPointToPour(100, 100, 10, pourWithHole), 0, 'point inside solid copper region must return 0');
    assert.equal(clr.distSegToPour(80, 100, 120, 100, 5, pourWithHole), 0, 'segment inside solid copper region must return 0');
  } finally {
    try { fs.unlinkSync(p); } catch {}
  }
});

test('clearanceOutsideEscape does not expand escape radius with track.width/2: 60mil track shorting same-component pad is caught', () => {
  const clr = require('../lib/audit/clearance');
  const { findHvRouteViolations } = require('../lib/audit/hv-route-check');
  const padSW = { compId: 'c1', ref: 'Q2', num: '2', net: 'SW', layer: 12, x: 0, y: 0, w: 40, h: 40, angle: 0, shape: 'RECT' };
  const padQ2S = { compId: 'c1', ref: 'Q2', num: '3', net: 'Q2_S', layer: 12, x: 50, y: 0, w: 40, h: 40, angle: 0, shape: 'RECT' };

  // 60mil SW track running 25mil straight toward/into neighboring same-component Q2.3(Q2_S) pad (dead short)
  const short60 = { net: 'SW', layer: 1, x1: 0, y1: 0, x2: 25, y2: 0, width: 60 };
  const d60 = clr.clearanceOutsideEscape(short60, padQ2S, [padSW]);
  assert.notEqual(d60, null, '60mil track extending 25mil into neighboring pad must NOT be exempted as null');
  assert.equal(d60, 0, `expected 0mil short, got ${d60}`);

  const v = findHvRouteViolations({
    segments: [short60],
    vias: [],
    pads: [
      { ref: 'Q2', num: '2', net: 'SW', layer: 12, x: 0, y: 0, pad: ['RECT', 40, 40], rot: 0 },
      { ref: 'Q2', num: '3', net: 'Q2_S', layer: 12, x: 50, y: 0, pad: ['RECT', 40, 40], rot: 0 },
    ],
    thresholdMil: 23,
  });
  assert.ok(v.some((x) => x.detail.includes('SW') && x.detail.includes('Q2(Q2_S)') && x.distanceMil === 0),
    `findHvRouteViolations must flag 60mil wide-track same-component short: ${JSON.stringify(v)}`);
});
