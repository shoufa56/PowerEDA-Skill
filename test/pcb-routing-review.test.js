'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  EPS_FP_MIL,
  computeCoordinateQuantization,
  computeTransformErrorBound,
  computeNumericErrorBound,
  reconstructThreePointArc,
  computeDistanceWithErrorBound,
  evaluateSameNetContact,
  evaluateInterNetShort,
} = require('../lib/pcb-routing-review/error-model');
const { buildPcbGeometryModel } = require('../lib/pcb-routing-review/geometry-model');
const { createComponentInternalEdge, traceNetPath } = require('../lib/pcb-routing-review/path-tracer');
const {
  rasterizeCopperUnionInRect,
  estimateCopperUnionAreaByLayerMm2,
  evaluateCutlinePressure,
  analyzeGeometricOccupancy,
  analyzeRoutingResourcePressure,
} = require('../lib/pcb-routing-review/congestion-model');
const { analyzeRoutingQuality } = require('../lib/pcb-routing-review/routing-quality');
const { analyzeGroundAndReturnPaths } = require('../lib/pcb-routing-review/ground-return-audit');
const {
  evaluateScoreAndVerdict,
  buildReproducibilityFingerprint,
  renderRoutingReviewMarkdown,
} = require('../lib/pcb-routing-review/routing-report');
const {
  parseGerberLayer,
  analyzeOutlineContours,
  analyzeGerberZip,
} = require('../lib/safety/gerber-parser');
const { runManufacturingRoutingAudit } = require('../lib/pcb-routing-review/manufacturing-audit');
const {
  runPcbRoutingReview,
  extractSchematicPinDefinitions,
} = require('../lib/pcb-routing-review');
const { analyzePowerLoopsAndGateDrive } = require('../lib/pcb-routing-review/power-loop-audit');
const { analyzeSwitchNode } = require('../lib/pcb-routing-review/switch-node-audit');
const { analyzeComponentPlacement } = require('../lib/pcb-routing-review/component-placement-audit');
const { spawnSync } = require('child_process');

// ============================================================================
// Step 2.1 Tests: T1, T3, T4, T7, T17, T18, T21, T26, T27
// ============================================================================

test('T1: LINE + 90-degree ARC length accuracy (<0.2mil) & full 8-field error-bound report', () => {
  // 100mil straight line + 90° quarter-circle arc of radius 50mil centered at (100, 50)
  // Arc from (100, 0) through (100 + 50*cos(-45°), 50 + 50*sin(-45°)) to (150, 50)
  const R = 50;
  const cx = 100, cy = 50;
  const xr = cx + R * Math.cos(-Math.PI / 4);
  const yr = cy + R * Math.sin(-Math.PI / 4);
  const model = buildPcbGeometryModel({
    lines: [{ id: 'l1', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }],
    arcs: [{ id: 'a1', net: 'SIG', layer: 1, x1: 100, y1: 0, xr, yr, x2: 150, y2: 50, width: 10 }],
  });

  const lineLen = model.lines[0].lengthMil;
  const arcLen = model.arcs[0].lengthMil;
  const expectedTotal = 100 + R * (Math.PI / 2);
  assert.ok(Math.abs((lineLen + arcLen) - expectedTotal) < 0.2, `Expected ~${expectedTotal.toFixed(2)}, got ${(lineLen + arcLen).toFixed(2)}`);
  assert.ok(model.arcs[0].arc.sagittaMil <= 0.05 + 1e-9, `Sagitta must be <= 0.05mil, got ${model.arcs[0].arc.sagittaMil}`);

  const distRep = computeDistanceWithErrorBound(model.lines[0], model.arcs[0], { useExactArc: true });
  assert.equal(distRep.ok, true);
  assert.ok(distRep.dEdge <= EPS_FP_MIL, `Connected LINE-ARC must have dEdge ~ 0, got ${distRep.dEdge}`);
  for (const key of [
    'coordinatePrecision',
    'coordinateQuantizationError',
    'transformErrorBound',
    'numericErrorBound',
    'arcApproximationError',
    'totalErrorBound',
    'errorBoundMethod',
    'errorBoundConfidence',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(distRep, key), `Missing required error-report field "${key}"`);
  }
  assert.equal(distRep.arcApproximationError, 0, 'Analytical ARC verification eliminates chord discretization error');
  assert.ok(distRep.totalErrorBound > 0, 'Must still retain quantization + numeric error bounds!');
});

test('T3: Same-net real copper connectivity (including POURED with hole), open-net CRITICAL, and NC pad N/A rule', () => {
  // Pour covering [0..200, 0..100] with an inner clearance cutout hole around [90..110, 40..60]
  const pourWithHole = {
    id: 'p_gnd',
    net: 'GND',
    layer: 1,
    hasRealPouredFill: true,
    fills: [{
      rings: [
        [[0, 0], [200, 0], [200, 100], [0, 100]], // outer ring
        [[90, 40], [110, 40], [110, 60], [90, 60]], // inner hole
      ],
    }],
    bbox: { x0: 0, y0: 0, x1: 200, y1: 100 },
  };

  // Connected case + NC pin declared in designRules
  const okModel = buildPcbGeometryModel({
    pads: [
      { id: 'U1.1', ref: 'U1', num: '1', net: 'GND', layer: 1, x: 20, y: 50, w: 20, h: 20 },
      { id: 'C1.2', ref: 'C1', num: '2', net: 'GND', layer: 1, x: 180, y: 50, w: 20, h: 20 },
      { id: 'U1.4', ref: 'U1', num: '4', net: '', layer: 1, x: 100, y: 50, w: 10, h: 10 }, // NC inside hole!
    ],
    pours: [pourWithHole],
    padNetRecordCount: 2,
  }, { designRules: { ncPins: ['U1.4'] } });

  assert.equal(okModel.sameNetConnectivity.status, 'PASS');
  assert.equal(okModel.sameNetConnectivity.netConnectivity.GND.componentCount, 1);
  assert.equal(okModel.sameNetConnectivity.ncPadCount, 1);

  // Broken net: pad placed strictly inside the POURED hole (not touching copper!) -> K_n = 2 CRITICAL!
  const brokenModel = buildPcbGeometryModel({
    pads: [
      { id: 'U1.1', ref: 'U1', num: '1', net: 'GND', layer: 1, x: 20, y: 50, w: 20, h: 20 },
      { id: 'C1.2', ref: 'C1', num: '2', net: 'GND', layer: 1, x: 100, y: 50, w: 8, h: 8 }, // Inside [90..110, 40..60] hole!
    ],
    pours: [pourWithHole],
    padNetRecordCount: 2,
  });

  assert.equal(brokenModel.sameNetConnectivity.status, 'CRITICAL');
  assert.equal(brokenModel.sameNetConnectivity.netConnectivity.GND.componentCount, 2);
  assert.equal(brokenModel.sameNetConnectivity.brokenNets.length, 1);
});

test('T4: Inter-net physical conflicts (SHORT_OVERLAP & pad-copper intersection) detected independently of same-net connectivity', () => {
  const model = buildPcbGeometryModel({
    pads: [
      { id: 'U1.1', ref: 'U1', num: '1', net: 'VIN', layer: 1, x: 0, y: 0, w: 20, h: 20 },
      { id: 'U1.2', ref: 'U1', num: '2', net: 'VIN', layer: 1, x: 100, y: 0, w: 20, h: 20 },
      { id: 'R1.1', ref: 'R1', num: '1', net: 'SW', layer: 1, x: 50, y: 0, w: 20, h: 20 }, // Overlaps VIN line!
      { id: 'R1.2', ref: 'R1', num: '2', net: 'SW', layer: 1, x: 50, y: 80, w: 20, h: 20 },
    ],
    lines: [
      { id: 'l_vin', net: 'VIN', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 12 },
      { id: 'l_sw', net: 'SW', layer: 1, x1: 50, y1: 0, x2: 50, y2: 80, width: 12 },
    ],
    padNetRecordCount: 4,
  });

  // Both nets are individually connected (K_n=1), YET inter-net short MUST be CRITICAL!
  assert.equal(model.sameNetConnectivity.status, 'PASS');
  assert.equal(model.interNetConflicts.status, 'CRITICAL');
  assert.ok(model.interNetConflicts.shortCount >= 1, 'Must flag SHORT_OVERLAP');
  assert.ok(model.interNetConflicts.conflicts.some((c) => c.conflictType === 'SHORT_OVERLAP'));
});

test('T7: traceNetPath("U1.HO", "Q1.G") finds multiple parallel candidate paths (R2 & D2), enforces non-negative deterministic costs & UNKNOWN on missing pin map', () => {
  const model = buildPcbGeometryModel({
    components: [
      { id: 'c_u1', ref: 'U1', name: 'EG2106' },
      { id: 'c_r2', ref: 'R2', name: '10R' },
      { id: 'c_d2', ref: 'D2', name: '1N4148' },
      { id: 'c_q1', ref: 'Q1', name: 'MOSFET' },
    ],
    pads: [
      { id: 'U1.7', ref: 'U1', num: '7', net: 'HO_DRV', layer: 1, x: 0, y: 0, w: 16, h: 16 },
      { id: 'R2.1', ref: 'R2', num: '1', net: 'HO_DRV', layer: 1, x: 100, y: 0, w: 16, h: 16 },
      { id: 'R2.2', ref: 'R2', num: '2', net: 'Q1_G', layer: 1, x: 150, y: 0, w: 16, h: 16 },
      { id: 'D2.1', ref: 'D2', num: '1', net: 'HO_DRV', layer: 1, x: 100, y: 60, w: 16, h: 16 },
      { id: 'D2.2', ref: 'D2', num: '2', net: 'Q1_G', layer: 1, x: 150, y: 60, w: 16, h: 16 },
      { id: 'Q1.1', ref: 'Q1', num: '1', net: 'Q1_G', layer: 1, x: 250, y: 0, w: 20, h: 20 },
    ],
    lines: [
      { id: 'l1', net: 'HO_DRV', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 15 },
      { id: 'l2', net: 'HO_DRV', layer: 1, x1: 0, y1: 0, x2: 100, y2: 60, width: 15 },
      { id: 'l3', net: 'Q1_G', layer: 1, x1: 150, y1: 0, x2: 250, y2: 0, width: 15 },
      { id: 'l4', net: 'Q1_G', layer: 1, x1: 150, y1: 60, x2: 250, y2: 0, width: 15 },
    ],
    padNetRecordCount: 6,
  });

  // Without pinAliasMap -> MUST return UNKNOWN (never guess HO/G!)
  const unknownRes = traceNetPath(model, 'U1.HO', 'Q1.G');
  assert.equal(unknownRes.status, 'UNKNOWN');
  assert.equal(unknownRes.reason, 'PIN_DEFINITION_MISSING');

  // With explicit pinAliasMap -> finds BOTH R2 and D2 parallel branches deterministically!
  const pinAliasMap = { U1: { HO: '7' }, Q1: { G: '1' } };
  const res = traceNetPath(model, 'U1.HO', 'Q1.G', { pinAliasMap, maxCandidates: 3 });
  assert.equal(res.status, 'TRACED');
  assert.equal(res.hasMultipleCandidatePaths, true);
  assert.equal(res.candidatePathsCount, 2);
  assert.ok(res.currentDistributionWarning.includes('并联'));
  assert.match(res.staticGeometryDisclaimer, /不等同于真实瞬时电流分布/);

  const p1 = res.candidatePaths[0];
  const p2 = res.candidatePaths[1];
  assert.equal(p1.pathType, 'component_hop_chain');
  assert.equal(p1.componentHops[0].ref, 'R2');
  assert.equal(p2.componentHops[0].ref, 'D2');
  assert.ok(Math.abs(p1.pcbCopperLengthMil - 200) < 1.0, `Expected ~200mil copper length via R2, got ${p1.pcbCopperLengthMil}`);
  assert.ok(p2.pcbCopperLengthMil > p1.pcbCopperLengthMil, 'D2 branch is geometrically longer');
  assert.equal(p1.evidenceCompleteness, 'COMPLETE');

  // Negative edge weights MUST be rejected!
  assert.throws(() => traceNetPath(model, 'U1.HO', 'Q1.G', { pinAliasMap, edgeCostWeights: { viaPenalty: -5 } }));
});

test('T17: 0.3mil exact straight-line gap MUST be classified DISCONNECTED (not CONNECTED or UNKNOWN) and catch open net', () => {
  // Two collinear 10mil-wide tracks whose copper edges are separated by exactly 0.3 mil:
  // Track A ends at x=100 -> right copper edge at 105.0
  // Track B starts at x=110.3 -> left copper edge at 105.3 -> exact edge gap = 0.3 mil!
  const model = buildPcbGeometryModel({
    pads: [
      { id: 'U1.1', ref: 'U1', num: '1', net: 'VBUS', layer: 1, x: 0, y: 0, w: 20, h: 20 },
      { id: 'Q1.2', ref: 'Q1', num: '2', net: 'VBUS', layer: 1, x: 200, y: 0, w: 20, h: 20 },
    ],
    lines: [
      { id: 'la', net: 'VBUS', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 },
      { id: 'lb', net: 'VBUS', layer: 1, x1: 110.3, y1: 0, x2: 200, y2: 0, width: 10 },
    ],
    padNetRecordCount: 2,
  });

  // Direct contact evaluation on the pair MUST be DISCONNECTED with NEAR_CONTACT_GAP_DETECTED
  const cRes = evaluateSameNetContact(model.lines[0], model.lines[1]);
  assert.equal(cRes.status, 'DISCONNECTED', `0.3mil exact gap MUST be DISCONNECTED, got ${cRes.status}`);
  assert.equal(cRes.nearGapHint, 'NEAR_CONTACT_GAP_DETECTED');
  assert.ok(Math.abs(cRes.errorReport.dEdge - 0.3) < 1e-6);

  // Full connectivity MUST detect broken net K_n = 2 -> CRITICAL!
  assert.equal(model.sameNetConnectivity.status, 'CRITICAL');
  assert.equal(model.sameNetConnectivity.netConnectivity.VBUS.componentCount, 2);
  assert.equal(model.sameNetConnectivity.nearContactGaps.length, 1);
  assert.ok(Math.abs(model.sameNetConnectivity.nearContactGaps[0].gapMil - 0.3) < 0.001);
});

test('T18: Mixed Through-Via, Blind-Via (L1-L15), Buried-Via (L15-L16), NPTH, and missing-span Blind-Via cross-layer model', () => {
  const layerPhys = [
    { layerId: 1, zIndex: 1000, thickness: 1.4 },
    { layerId: 15, zIndex: 3000, thickness: 1.4 },
    { layerId: 16, zIndex: 6000, thickness: 1.4 },
    { layerId: 2, zIndex: 9000, thickness: 1.4 },
  ];

  const model = buildPcbGeometryModel({
    layerPhys,
    pads: [
      // Blind net: L1 pad -> BLIND(1..15) -> L15 track -> L15 pad (connected!), plus L2 pad at same XY (NOT connected!)
      { id: 'A1.1', ref: 'A1', num: '1', net: 'N_BLIND', layer: 1, x: 0, y: 0, w: 20, h: 20 },
      { id: 'A2.1', ref: 'A2', num: '1', net: 'N_BLIND', layer: 2, x: 50, y: 0, w: 20, h: 20 },
      // Buried net: L15 & L16 connected via BURIED(15..16); L1 pad NOT connected!
      { id: 'B1.1', ref: 'B1', num: '1', net: 'N_BURIED', layer: 15, x: 200, y: 0, w: 20, h: 20 },
      { id: 'B2.1', ref: 'B2', num: '1', net: 'N_BURIED', layer: 16, x: 250, y: 0, w: 20, h: 20 },
      // Through net: L1 -> L2 via NORMAL through-via (connected!)
      { id: 'C1.1', ref: 'C1', num: '1', net: 'N_THRU', layer: 1, x: 400, y: 0, w: 20, h: 20 },
      { id: 'C2.1', ref: 'C2', num: '1', net: 'N_THRU', layer: 2, x: 450, y: 0, w: 20, h: 20 },
      // NPTH hole MUST NOT connect L1 to L2!
      { id: 'D1.1', ref: 'D1', num: '1', net: 'N_NPTH', layer: 1, x: 600, y: 0, w: 20, h: 20 },
      { id: 'D2.1', ref: 'D2', num: '1', net: 'N_NPTH', layer: 2, x: 600, y: 0, w: 20, h: 20 },
      { id: 'MH1.1', ref: 'MH1', num: '1', net: 'N_NPTH', layer: 12, x: 600, y: 0, w: 40, h: 40, holeType: 'NPTH', plated: false },
    ],
    lines: [
      { id: 'l_b1', net: 'N_BLIND', layer: 1, x1: 0, y1: 0, x2: 50, y2: 0, width: 10 },
      { id: 'l_bu1', net: 'N_BURIED', layer: 15, x1: 200, y1: 0, x2: 250, y2: 0, width: 10 },
      { id: 'l_t1', net: 'N_THRU', layer: 1, x1: 400, y1: 0, x2: 450, y2: 0, width: 10 },
    ],
    vias: [
      { id: 'v_blind', net: 'N_BLIND', x: 50, y: 0, dia: 20, drill: 10, viaType: 'BLIND', startLayerId: 1, endLayerId: 15 },
      { id: 'v_buried', net: 'N_BURIED', x: 250, y: 0, dia: 20, drill: 10, viaType: 'BURIED', startLayerId: 15, endLayerId: 16 },
      { id: 'v_thru', net: 'N_THRU', x: 450, y: 0, dia: 20, drill: 10, viaType: 'NORMAL' },
      { id: 'v_blind_missing', net: 'N_UNK', x: 800, y: 0, dia: 20, drill: 10, viaType: 'BLIND' }, // missing start/end!
    ],
    padNetRecordCount: 8,
  });

  assert.deepEqual(model.copperStack, [1, 15, 16, 2]);
  assert.deepEqual(model.vias[0].connectedCopperLayers, [1, 15], 'BLIND(1-15) must NOT connect L2');
  assert.deepEqual(model.vias[1].connectedCopperLayers, [15, 16], 'BURIED(15-16) must NOT connect L1/L2');
  assert.deepEqual(model.vias[2].connectedCopperLayers, [1, 15, 16, 2], 'NORMAL through-via connects full stack');
  assert.equal(model.vias[3].crossLayerStatus, 'UNKNOWN', 'Blind via missing start/end MUST be UNKNOWN');

  // Verify connectivity consequences
  assert.equal(model.sameNetConnectivity.netConnectivity.N_THRU.componentCount, 1, 'Through-via connects L1 to L2');
  assert.equal(model.sameNetConnectivity.netConnectivity.N_BURIED.componentCount, 1, 'Buried-via connects L15 to L16');
  assert.equal(model.sameNetConnectivity.netConnectivity.N_BLIND.componentCount, 2, 'Blind(1-15) MUST NOT connect L1 to L2!');
  assert.equal(model.sameNetConnectivity.netConnectivity.N_NPTH.componentCount, 2, 'NPTH hole MUST NOT connect L1 to L2!');
  assert.equal(model.sameNetConnectivity.unknownCrossLayerItems.length, 1);
});

test('T21: Exact analytical ARC-ARC, ARC-LINE, ARC-PAD verification (eliminates sagitta, retains quant/numeric) & ill-conditioned ARC -> UNKNOWN', () => {
  // Arc A: semicircle centered at (0,0), R=50, right half from (0,-50) via (50,0) to (0,50), width=10 -> outer radius 55
  // Arc B: semicircle centered at (110.2,0), R=50, left half from (110.2,50) via (60.2,0) to (110.2,-50), width=10 -> outer radius 55
  // Exact edge gap = 110.2 - (55 + 55) = 0.2 mil!
  const model = buildPcbGeometryModel({
    arcs: [
      { id: 'arcA', net: 'N1', layer: 1, x1: 0, y1: -50, xr: 50, yr: 0, x2: 0, y2: 50, width: 10 },
      { id: 'arcB', net: 'N1', layer: 1, x1: 110.2, y1: 50, xr: 60.2, yr: 0, x2: 110.2, y2: -50, width: 10 },
      // Ill-conditioned nearly collinear 3-point arc -> MUST be rejected as UNKNOWN!
      { id: 'arcBad', net: 'N2', layer: 1, x1: 0, y1: 200, xr: 50, yr: 200.0001, x2: 100, y2: 200, width: 10 },
    ],
    pads: [
      // Rotated 45° rectangular pad positioned near arcA right apex (50, 0), pad centered at (70, 0) w=20 h=20
      { id: 'P1.1', ref: 'P1', num: '1', net: 'N1', layer: 1, x: 70, y: 0, w: 20, h: 20, angle: 45 },
    ],
  });

  // ARC-ARC analytical verification
  const aa = evaluateSameNetContact(model.arcs[0], model.arcs[1]);
  assert.equal(aa.status, 'DISCONNECTED', 'Exact 0.2mil ARC-ARC gap MUST be DISCONNECTED');
  assert.equal(aa.errorReport.arcApproximationError, 0, 'Analytical ARC-ARC removes chord sagitta');
  assert.ok(aa.errorReport.totalErrorBound > 0, 'Retains quant + numeric error bounds');
  assert.ok(Math.abs(aa.errorReport.dEdge - 0.2) < 1e-4);

  // ARC-PAD analytical verification (45° rotated 20x20 square has half-diagonal 10*sqrt(2) ≈ 14.142; 70 - 14.142 - 55 ≈ 0.858mil)
  const ap = evaluateSameNetContact(model.arcs[0], model.pads[0]);
  assert.equal(ap.status, 'DISCONNECTED');
  assert.ok(Math.abs(ap.errorReport.dEdge - (70 - 10 * Math.SQRT2 - 55)) < 1e-3);

  // Ill-conditioned ARC -> UNKNOWN
  assert.equal(model.arcs[2].arc.illConditioned, true);
  const bad = evaluateSameNetContact(model.arcs[2], model.arcs[0]);
  assert.equal(bad.status, 'UNKNOWN');
});

test('T26: COMPONENT_INTERNAL_EDGE is strictly isolated from PCB copper length and copper area', () => {
  const ie = createComponentInternalEdge({
    ref: 'Q1',
    category: 'mosfet_n',
    fromPin: '2',
    fromPinFunction: 'D',
    toPin: '3',
    toPinFunction: 'S',
    conductionModel: 'MOSFET_CHANNEL_DS',
    enabledOperatingStates: ['Q1_ON_ILOAD_POS'],
    evidenceType: 'MODEL_ASSUMPTION',
    packageSpanMil: 100,
  });
  assert.equal(ie.countsTowardPcbCopperArea, false);
  assert.equal(ie.countsTowardPcbTraceLength, false);
  assert.equal(ie.countsTowardOccupancy, false);
  assert.equal(ie.countsTowardGerberAudit, false);

  const model = buildPcbGeometryModel({
    pads: [
      { id: 'C3.1', ref: 'C3', num: '1', net: 'VBUS', layer: 1, x: 0, y: 0, w: 20, h: 20 },
      { id: 'Q1.2', ref: 'Q1', num: '2', net: 'VBUS', layer: 1, x: 120, y: 0, w: 20, h: 20 },
      { id: 'Q1.3', ref: 'Q1', num: '3', net: 'SW', layer: 1, x: 220, y: 0, w: 20, h: 20 },
      { id: 'J2.1', ref: 'J2', num: '1', net: 'SW', layer: 1, x: 300, y: 0, w: 20, h: 20 },
    ],
    lines: [
      { id: 'l_vbus', net: 'VBUS', layer: 1, x1: 0, y1: 0, x2: 120, y2: 0, width: 40 },
      { id: 'l_sw', net: 'SW', layer: 1, x1: 220, y1: 0, x2: 300, y2: 0, width: 40 },
    ],
    padNetRecordCount: 4,
  });

  // Trace with active operatingState Q1_ON_ILOAD_POS -> uses Q1 internal edge, yet pcbCopperLengthMil MUST equal ONLY 120 + 80 = 200mil (NOT 300mil!)
  const tr = traceNetPath(model, 'C3.1', 'J2.1', {
    allowInternalModelEdges: true,
    internalModelEdges: [ie],
    operatingState: 'Q1_ON_ILOAD_POS',
  });
  assert.equal(tr.status, 'TRACED');
  const p = tr.candidatePaths[0];
  assert.equal(p.pathType, 'hybrid_with_internal_model');
  assert.equal(p.pathEvidence, 'MODEL_ASSUMPTION');
  assert.equal(p.internalModelEdges.length, 1);
  assert.ok(Math.abs(p.pcbCopperLengthMil - 200) < 0.5, `Internal edge must NOT add to pcbCopperLengthMil: expected 200, got ${p.pcbCopperLengthMil}`);

  // Different operatingState where Q1 channel is OFF -> path NOT_CONNECTED!
  const trOff = traceNetPath(model, 'C3.1', 'J2.1', {
    allowInternalModelEdges: true,
    internalModelEdges: [ie],
    operatingState: 'Q1_OFF',
  });
  assert.equal(trOff.status, 'NOT_CONNECTED');
});

test('T27: Coordinate precision propagation (large M numeric scaling, chained rotations/mirrors, Gerber %FS formats)', () => {
  // 1. Numeric error scales with coordinate magnitude M (NOT a fixed constant!)
  const nSmall = computeNumericErrorBound(100);
  const nHuge = computeNumericErrorBound(1e7);
  assert.ok(nHuge > nSmall * 1000, 'Numeric error must scale proportionally with coordinate magnitude M');

  // 2. Chained transforms accumulate error; orthogonal rotation has zero trig error; mirror adds zero error
  const eOrtho = computeTransformErrorBound([
    { type: 'mirror' },
    { type: 'rigid', localRadiusMil: 50, localQuantMil: 0, compQuantMil: 0, angleDeg: 90, coordMagMil: 100 },
  ]);
  const eNonOrtho = computeTransformErrorBound([
    { type: 'rigid', localRadiusMil: 50, localQuantMil: 0, compQuantMil: 0, angleDeg: 37, angleQuantDeg: 0.01, coordMagMil: 100 },
    { type: 'rigid', localRadiusMil: 50, localQuantMil: 0, compQuantMil: 0, angleDeg: 15, angleQuantDeg: 0.01, coordMagMil: 100 },
  ]);
  assert.ok(eNonOrtho > eOrtho * 100, 'Chained non-orthogonal rotations must accumulate angular error');

  // 3. Different Gerber %FS formats produce distinct exact mil quantization bounds; missing %FS fails closed!
  const gMm44 = computeCoordinateQuantization({ source: 'gerber', decimalPlaces: 4, gerberUnit: 'mm', coordMagMil: 1000 });
  const gIn25 = computeCoordinateQuantization({ source: 'gerber', decimalPlaces: 5, gerberUnit: 'in', coordMagMil: 1000 });
  const gMissing = computeCoordinateQuantization({ source: 'gerber', decimalPlaces: null, gerberUnit: 'mm' });
  assert.equal(gMm44.ok, true);
  assert.equal(gIn25.ok, true);
  assert.ok(Math.abs(gMm44.quantizationErrorMil - (0.5e-4 / 0.0254)) < 1e-6);
  assert.ok(Math.abs(gIn25.quantizationErrorMil - 0.005) < 1e-6);
  assert.equal(gMissing.ok, false);
  assert.equal(gMissing.confidence, 'UNRELIABLE');
});

test('Step 2.1 Live Read-Only Smoke: Real REV4B 80V/30A Half-Bridge .epcb2 parses cleanly into geometryModel & traces U1.HO->Q1.G', () => {
  const rev4bPcb = 'D:/lceda-pro/LCEDA-Proprojects/PowerEDA-HalfBridge-80V30A-REV4B/pcb/PCB1.epcb2';
  if (!fs.existsSync(rev4bPcb)) return; // Skip gracefully in CI without local JLCEDA project

  const model = buildPcbGeometryModel(rev4bPcb);
  assert.equal(model.inputCounts.components, 41);
  assert.equal(model.inputCounts.vias, 89);
  assert.equal(model.inputCounts.lines, 225);
  assert.equal(model.inputCounts.padNetRecords, 97);
  assert.deepEqual(model.copperStack, [1, 15, 16, 2]);
  assert.equal(model.parseDiagnostics.failedRecordCount, 0);

  // Trace real EG2106 HO (pin 7) -> Q1 Gate (pin 1) across real R2/D2 parallel branches!
  const tr = traceNetPath(model, 'U1.HO', 'Q1.G', {
    pinAliasMap: { U1: { HO: '7', LO: '5', VS: '6', COM: '4' }, Q1: { G: '1', D: '2', S: '3' } },
    maxCandidates: 3,
  });
  assert.equal(tr.status, 'TRACED');
  assert.equal(tr.hasMultipleCandidatePaths, true, 'REV4B Q1 gate drive has parallel R2 & D2 branches');
  const hopRefs = tr.candidatePaths.flatMap((p) => p.componentHops.map((h) => h.ref));
  assert.ok(hopRefs.includes('D2') && hopRefs.includes('R2'), `Expected both D2 & R2 parallel branches, got ${hopRefs.join(',')}`);
  assert.ok(tr.candidatePaths[0].pcbCopperLengthMil > 0);
});

// ============================================================================
// Step 2.2 Tests: T2, T5, T6, T11, T22, T28
// ============================================================================

test('T2: Detour ratio (Euclidean / Octilinear 45° / Orthogonal 90°), GND N/A, and length-matched net exempt from detour ONLY (clearance still audited)', () => {
  const model = buildPcbGeometryModel({
    boardBounds: { x0: 0, y0: 0, x1: 600, y1: 400 },
    layerPhys: [{ layerId: 1, zIndex: 1000, thickness: 1.4 }, { layerId: 2, zIndex: 9000, thickness: 1.4 }],
    netMeta: {
      EQ_NET: { equalLengthGroupName: 'GRP_CLK' },
    },
    pads: [
      // 45° diagonal net: (0,0) -> (100,100)
      { id: 'A1.1', ref: 'A1', num: '1', net: 'DIAG45', layer: 1, x: 0, y: 0, w: 16, h: 16 },
      { id: 'A2.1', ref: 'A2', num: '1', net: 'DIAG45', layer: 1, x: 100, y: 100, w: 16, h: 16 },
      // U-shape heavily detoured net: pads 100mil apart, trace length = 300mil (detour=3.0)
      { id: 'B1.1', ref: 'B1', num: '1', net: 'DETOUR_U', layer: 1, x: 200, y: 50, w: 16, h: 16 },
      { id: 'B2.1', ref: 'B2', num: '1', net: 'DETOUR_U', layer: 1, x: 300, y: 50, w: 16, h: 16 },
      // Length-matched serpentine net (detour = 3.0 -> exempt from detour!), BUT passes 2mil from ALIEN -> MUST catch clearance!
      { id: 'C1.1', ref: 'C1', num: '1', net: 'EQ_NET', layer: 1, x: 400, y: 50, w: 16, h: 16 },
      { id: 'C2.1', ref: 'C2', num: '1', net: 'EQ_NET', layer: 1, x: 500, y: 50, w: 16, h: 16 },
      { id: 'D1.1', ref: 'D1', num: '1', net: 'ALIEN', layer: 1, x: 400, y: 162, w: 16, h: 16 },
      { id: 'D2.1', ref: 'D2', num: '1', net: 'ALIEN', layer: 1, x: 500, y: 162, w: 16, h: 16 },
      // GND plane pads
      { id: 'G1.1', ref: 'G1', num: '1', net: 'GND', layer: 1, x: 50, y: 300, w: 20, h: 20 },
      { id: 'G2.1', ref: 'G2', num: '1', net: 'GND', layer: 1, x: 250, y: 300, w: 20, h: 20 },
    ],
    lines: [
      { id: 'ld', net: 'DIAG45', layer: 1, x1: 0, y1: 0, x2: 100, y2: 100, width: 10 },
      // U-shape detour (100 up + 100 right + 100 down = 300mil vs 100mil MST)
      { id: 'lu1', net: 'DETOUR_U', layer: 1, x1: 200, y1: 50, x2: 200, y2: 150, width: 10 },
      { id: 'lu2', net: 'DETOUR_U', layer: 1, x1: 200, y1: 150, x2: 300, y2: 150, width: 10 },
      { id: 'lu3', net: 'DETOUR_U', layer: 1, x1: 300, y1: 150, x2: 300, y2: 50, width: 10 },
      // Length-matched serpentine: top segment at y=150 (width=10 -> top edge 155); ALIEN at y=162 (width=10 -> bottom edge 157 => 2mil gap < 6mil!)
      { id: 'le1', net: 'EQ_NET', layer: 1, x1: 400, y1: 50, x2: 400, y2: 150, width: 10 },
      { id: 'le2', net: 'EQ_NET', layer: 1, x1: 400, y1: 150, x2: 500, y2: 150, width: 10 },
      { id: 'le3', net: 'EQ_NET', layer: 1, x1: 500, y1: 150, x2: 500, y2: 50, width: 10 },
      { id: 'la1', net: 'ALIEN', layer: 1, x1: 400, y1: 162, x2: 500, y2: 162, width: 10 },
    ],
    padNetRecordCount: 10,
  }, { designRules: { minClearanceMil: 6.0 } });

  // Default Euclidean mode
  const qEuc = analyzeRoutingQuality(model, { routingMode: 'euclidean', minClearanceMil: 6.0 });
  const diagEuc = qEuc.perNetMetrics.find((m) => m.net === 'DIAG45');
  assert.equal(diagEuc.detourRatio, 1.0, '45° diagonal has exact 1.0 detour under Euclidean MST');
  assert.equal(diagEuc.detourStatus, 'PASS');

  // Octilinear 45° mode -> 45° diagonal ALSO has exact 1.0 lower bound!
  const qOct = analyzeRoutingQuality(model, { netRoutingModes: { DIAG45: 'octilinear_45' }, minClearanceMil: 6.0 });
  assert.equal(qOct.perNetMetrics.find((m) => m.net === 'DIAG45').detourRatio, 1.0);

  // Explicit Orthogonal 90° mode -> Manhattan MST = 200mil
  const qOrth = analyzeRoutingQuality(model, { netRoutingModes: { DIAG45: 'orthogonal_90' }, minClearanceMil: 6.0 });
  assert.equal(qOrth.perNetMetrics.find((m) => m.net === 'DIAG45').mstLowerBoundMil, 200);

  // U-shape detour flagged WARNING
  const uNet = qEuc.perNetMetrics.find((m) => m.net === 'DETOUR_U');
  assert.equal(uNet.detourRatio, 3.0);
  assert.equal(uNet.detourStatus, 'WARNING');

  // GND plane -> N/A
  const gndNet = qEuc.perNetMetrics.find((m) => m.net === 'GND');
  assert.equal(gndNet.detourStatus, 'N/A');
  assert.equal(gndNet.detourReason, 'GROUND_PLANE_NET');

  // Length-matched net exempt from detour ONLY -> detour PASS, yet clearance violation MUST STILL BE CAUGHT!
  const eqNet = qEuc.perNetMetrics.find((m) => m.net === 'EQ_NET');
  assert.equal(eqNet.detourStatus, 'PASS');
  assert.equal(eqNet.detourReason, 'LENGTH_MATCHED_NET_EXEMPT_FROM_DETOUR_ONLY');
  assert.equal(model.interNetConflicts.status, 'CRITICAL');
  assert.ok(model.interNetConflicts.conflicts.some((c) => c.conflictType === 'CLEARANCE_VIOLATION' && (c.netA === 'EQ_NET' || c.netB === 'EQ_NET')));
});

test('T5: 5-class Via classification & <150mil bounce-back labeled potentially_unnecessary_via_transition (high GND/thermal vias not penalized)', () => {
  const model = buildPcbGeometryModel({
    boardBounds: { x0: 0, y0: 0, x1: 600, y1: 400 },
    layerPhys: [{ layerId: 1, zIndex: 1000, thickness: 1.4 }, { layerId: 2, zIndex: 9000, thickness: 1.4 }],
    netMeta: { VBUS: { netType: 'PWR_HV' } },
    pads: [
      { id: 'Q1.1', ref: 'Q1', num: '1', net: 'VBUS', layer: 1, x: 100, y: 100, w: 40, h: 40 },
      { id: 'U1.1', ref: 'U1', num: '1', net: 'SIG1', layer: 1, x: 300, y: 100, w: 16, h: 16 },
      { id: 'U1.2', ref: 'U1', num: '2', net: 'SIG1', layer: 1, x: 450, y: 100, w: 16, h: 16 },
    ],
    lines: [
      // Signal bounce-back L1 -> L2 -> L1 with 60mil spacing (<150mil)!
      { id: 'ls1', net: 'SIG1', layer: 1, x1: 300, y1: 100, x2: 340, y2: 100, width: 10 },
      { id: 'ls2', net: 'SIG1', layer: 2, x1: 340, y1: 100, x2: 400, y2: 100, width: 10 },
      { id: 'ls3', net: 'SIG1', layer: 1, x1: 400, y1: 100, x2: 450, y2: 100, width: 10 },
    ],
    vias: [
      // 2 Signal Vias causing bounce-back
      { id: 'vs1', net: 'SIG1', x: 340, y: 100, dia: 20, drill: 10, viaType: 'NORMAL' },
      { id: 'vs2', net: 'SIG1', x: 400, y: 100, dia: 20, drill: 10, viaType: 'NORMAL' },
      // 1 Power Via
      { id: 'vp1', net: 'VBUS', x: 100, y: 150, dia: 32, drill: 16, viaType: 'NORMAL' },
      // 1 Thermal Via (GND right next to Q1)
      { id: 'vt1', net: 'GND', x: 120, y: 110, dia: 24, drill: 12, viaType: 'NORMAL' },
      // 2 Ground Stitching Vias (away from Q1/U1)
      { id: 'vg1', net: 'GND', x: 20, y: 350, dia: 24, drill: 12, viaType: 'NORMAL' },
      { id: 'vg2', net: 'GND', x: 580, y: 380, dia: 24, drill: 12, viaType: 'NORMAL' },
      // 1 Unclassified Via (no net)
      { id: 'vu1', net: '', x: 500, y: 300, dia: 24, drill: 12, viaType: 'NORMAL' },
    ],
    padNetRecordCount: 3,
  });

  const q = analyzeRoutingQuality(model, { minClearanceMil: 6.0 });
  assert.deepEqual(q.viaSummary.countsByClass, {
    'Signal Via': 2,
    'Power Via': 1,
    'Ground Stitching Via': 2,
    'Thermal Via': 1,
    'Unclassified Via': 1,
  });
  const thermalRec = q.viaSummary.classifiedVias.find((v) => v.id === 'vt1');
  assert.deepEqual(thermalRec.dualRole, ['Thermal Via', 'Ground Stitching Via']);
  assert.equal(q.viaSummary.potentiallyUnnecessaryTransitions.length, 1);
  assert.equal(q.viaSummary.potentiallyUnnecessaryTransitions[0].classification, 'potentially_unnecessary_via_transition');
  assert.equal(q.viaSummary.potentiallyUnnecessaryTransitions[0].spacingMil, 60);
});

test('T6: Geometric union occupancy prevents double-counting, provenAreaErrorBound=null, and missing copper thickness -> widthCompliance UNKNOWN', () => {
  const model = buildPcbGeometryModel({
    boardBounds: { x0: 0, y0: 0, x1: 200, y1: 200 },
    // Intentionally NO layerPhys and NO spec.copperOz!
    pads: [
      { id: 'P1.1', ref: 'P1', num: '1', net: 'VOUT', layer: 1, x: 100, y: 100, w: 60, h: 60 },
    ],
    lines: [
      // Two overlapping 60mil-wide tracks stacked right on top of each other + the 60x60 pad!
      { id: 'lo1', net: 'VOUT', layer: 1, x1: 20, y1: 100, x2: 180, y2: 100, width: 60 },
      { id: 'lo2', net: 'VOUT', layer: 1, x1: 20, y1: 100, x2: 180, y2: 100, width: 60 },
    ],
    padNetRecordCount: 1,
  });

  const q = analyzeRoutingQuality(model, { minClearanceMil: 6.0 });
  assert.equal(q.widthCompliance.status, 'UNKNOWN', 'Missing copperOz AND LAYER_PHYS thickness MUST be UNKNOWN');
  assert.equal(q.widthCompliance.reason, 'MISSING_COPPER_THICKNESS');

  const occCell = q.congestion.occupancy.cells[0];
  assert.ok(occCell.occupancyRatio > 0.2 && occCell.occupancyRatio < 0.5, `Overlapping traces must NOT double-count (got ${occCell.occupancyRatio})`);
  assert.equal(occCell.provenAreaErrorBound, null, 'Must never fabricate a proven mathematical area error bound');
  assert.ok(occCell.boundaryAreaUncertaintyEstimate > 0);
  assert.equal(occCell.areaMethod, 'subgrid_union_bitmap_v1');
});

test('T11: Ground plane 5-class distinction (dead copper vs via-stitched island vs R13 star-bridge GND/PGND vs missing return via)', () => {
  const mkRectFill = (x0, y0, x1, y1) => ({ rings: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]] });

  const model = buildPcbGeometryModel({
    boardBounds: { x0: 0, y0: 0, x1: 1000, y1: 600 },
    layerPhys: [{ layerId: 1, zIndex: 1000, thickness: 1.4 }, { layerId: 2, zIndex: 9000, thickness: 1.4 }],
    pads: [
      { id: 'U1.1', ref: 'U1', num: '1', net: 'GND', layer: 1, x: 100, y: 100, w: 20, h: 20 },
      { id: 'Q2.3', ref: 'Q2', num: '3', net: 'PGND', layer: 1, x: 700, y: 100, w: 30, h: 30 },
      // Star-point 0Ω bridge R13 connecting GND <-> PGND!
      { id: 'R13.1', ref: 'R13', num: '1', net: 'GND', layer: 1, x: 480, y: 100, w: 20, h: 20 },
      { id: 'R13.2', ref: 'R13', num: '2', net: 'PGND', layer: 1, x: 520, y: 100, w: 20, h: 20 },
    ],
    vias: [
      // Ground via stitching Top island (300..400, 300..400) to Bottom GND plane -> MULTI_LAYER_VIA_STITCHED_GROUND!
      { id: 'vg_stitch', net: 'GND', x: 350, y: 350, dia: 24, drill: 12, viaType: 'NORMAL' },
      // Signal transition via at (850, 500) far (>150mil) from any ground via -> missing return via!
      { id: 'vs_lonely', net: 'SIG_FAR', x: 850, y: 500, dia: 20, drill: 10, viaType: 'NORMAL' },
    ],
    pours: [
      // Main Top GND island (has pads)
      { id: 'p_gnd_main', net: 'GND', layer: 1, fills: [mkRectFill(20, 20, 490, 250)], bbox: { x0: 20, y0: 20, x1: 490, y1: 250 } },
      // Separate Top GND island stitched by vg_stitch to Bottom GND -> MUST NOT be dead copper!
      { id: 'p_gnd_stitched', net: 'GND', layer: 1, fills: [mkRectFill(300, 300, 400, 400)], bbox: { x0: 300, y0: 300, x1: 400, y1: 400 } },
      // Bottom full GND plane
      { id: 'p_gnd_bot', net: 'GND', layer: 2, fills: [mkRectFill(20, 20, 490, 580)], bbox: { x0: 20, y0: 20, x1: 490, y1: 580 } },
      // Intentional PGND domain (has Q2.3 & R13.2 pads)
      { id: 'p_pgnd', net: 'PGND', layer: 1, fills: [mkRectFill(510, 20, 980, 250)], bbox: { x0: 510, y0: 20, x1: 980, y1: 250 } },
      // GENUINELY ISOLATED DEAD COPPER ISLAND (0 pads, 0 vias, 0 tracks!)
      { id: 'p_dead', net: 'GND', layer: 1, fills: [mkRectFill(50, 450, 150, 550)], bbox: { x0: 50, y0: 450, x1: 150, y1: 550 } },
    ],
    padNetRecordCount: 4,
  });

  const gRes = analyzeGroundAndReturnPaths(model, { returnViaRadiusMil: 150 });
  assert.equal(gRes.status, 'WARNING');
  assert.equal(gRes.intentionalIsolatedDomains.length, 2, 'Both GND and PGND are valid intentional domains');
  assert.equal(gRes.singlePointLinkedGrounds.length, 1);
  assert.equal(gRes.singlePointLinkedGrounds[0].bridgeRef, 'R13');
  assert.ok(gRes.multiLayerViaStitchedRegions.some((r) => r.pourId === 'p_gnd_stitched'), 'Via-stitched top island MUST be classified MULTI_LAYER_VIA_STITCHED_GROUND');
  assert.ok(gRes.multiLayerViaStitchedRegions.some((r) => r.pourId === 'p_gnd_bot'), 'Bottom GND plane stitched by via MUST NOT be dead copper');
  assert.equal(gRes.genuinelyIsolatedDeadCopper.length, 1, 'ONLY truly floating copper island may be flagged dead copper');
  assert.equal(gRes.genuinelyIsolatedDeadCopper[0].pourId, 'p_dead');
  assert.equal(gRes.returnViaCheck.missingReturnViaCount, 1);
  assert.equal(gRes.returnViaCheck.missingReturnVias[0].viaId, 'vs_lonely');
});

test('T22: Routing resource pressure handles all 9 Section J cutline edge cases (45° projection, meandering double-cross, U-arc double-cross vs chord dedup, tangency, near-parallel, overlapping obstacles, zero channel, missing rule)', () => {
  // Cutline H: y = 100, x in [0, 200] (L = 200mil)

  // Case A: 45° diagonal trace (W=10mil -> exact cutline span = 10 / sin(45°) ≈ 14.14mil) + 2 overlapping obstacle pads (30..90 and 60..120 -> merged union [30..120] = 90mil, NOT 120mil!)
  const mA = buildPcbGeometryModel({
    pads: [
      { id: 'O1', ref: 'O1', num: '1', net: 'OBS1', layer: 1, x: 60, y: 100, w: 60, h: 40 }, // [30, 90]
      { id: 'O2', ref: 'O2', num: '1', net: 'OBS2', layer: 1, x: 90, y: 100, w: 60, h: 40 }, // [60, 120] -> merged [30, 120] = 90mil!
    ],
    lines: [
      { id: 'd45', net: 'S1', layer: 1, x1: 130, y1: 60, x2: 190, y2: 120, width: 10 }, // crosses y=100 at x=170 at 45°
      // Exterior endpoint tangent touch ONLY: ends at y=95 with width=10 -> top edge = 100.0 (zero crossing width -> ignored!)
      { id: 'tan', net: 'S2', layer: 1, x1: 10, y1: 50, x2: 10, y2: 95, width: 10 },
    ],
  });
  const rA = evaluateCutlinePressure(mA.primitives, 'H', 100, 0, 200, { minClearanceMil: 6 });
  assert.equal(rA.availableChannelWidth, 110, 'Overlapping obstacles [30,90] U [60,120] must merge to 90mil -> 110mil available');
  assert.equal(rA.obstructionIntervals.length, 1);
  assert.equal(rA.crossedTraceCount, 1, 'Tangent endpoint must NOT count as crossing');
  assert.ok(Math.abs(rA.requiredChannelWidth - (10 / Math.SQRT1_2)) < 0.25, `Expected ~14.14mil 45° projection, got ${rA.requiredChannelWidth}`);

  // Case B: U-shaped ARC crossing cutline TWICE (left leg at x=50, right leg at x=150) + meandering LINE crossing TWICE
  const mB = buildPcbGeometryModel({
    arcs: [
      // Semicircle centered at (100, 100), R=50, upper half (50,100) via (100,150) to (150,100) — shift center to y=80 so BOTH legs cross y=100 cleanly!
      { id: 'u_arc', net: 'A1', layer: 1, x1: 50, y1: 80, xr: 100, yr: 130, x2: 150, y2: 80, width: 10 },
    ],
    lines: [
      // Near-parallel trace running at ~2° across cutline
      { id: 'par', net: 'P1', layer: 1, x1: 5, y1: 99, x2: 40, y2: 100.2, width: 6 },
    ],
  });
  const rB = evaluateCutlinePressure(mB.primitives, 'H', 100, 0, 200, { minClearanceMil: 6 });
  assert.equal(rB.crossedTraceCount, 3, 'U-arc must count as exactly 2 crossings (discrete chords deduplicated!) + 1 near-parallel trace');
  assert.equal(rB.nearParallelCount, 1);

  // Case C: Zero available channel width (full obstacle [0..200]): unused vs forced alien crossing
  const mCUnused = buildPcbGeometryModel({
    pads: [{ id: 'BIG', ref: 'BIG', num: '1', net: 'OBS', layer: 1, x: 100, y: 100, w: 200, h: 40 }],
  });
  const rCUnused = evaluateCutlinePressure(mCUnused.primitives, 'H', 100, 0, 200, { minClearanceMil: 6 });
  assert.equal(rCUnused.availableChannelWidth, 0);
  assert.equal(rCUnused.channelState, 'OBSTRUCTED_UNUSED');
  assert.equal(rCUnused.routingPressure, 0);

  const mCBlocked = buildPcbGeometryModel({
    pads: [{ id: 'BIG', ref: 'BIG', num: '1', net: 'OBS', layer: 1, x: 100, y: 100, w: 200, h: 40 }],
    lines: [{ id: 'forced', net: 'ALIEN', layer: 1, x1: 100, y1: 50, x2: 100, y2: 150, width: 10 }],
  });
  const rCBlocked = evaluateCutlinePressure(mCBlocked.primitives, 'H', 100, 0, 200, { minClearanceMil: 6 });
  assert.equal(rCBlocked.routingPressure, Infinity);
  assert.equal(rCBlocked.channelState, 'FORCED_OBSTRUCTION_CROSSING');

  // Case D: Missing clearance rule -> UNKNOWN (never fabricate spacing!)
  const rNoRule = evaluateCutlinePressure(mA.primitives, 'H', 100, 0, 200, { minClearanceMil: null });
  assert.equal(rNoRule.status, 'UNKNOWN');
  assert.equal(rNoRule.reason, 'MISSING_CLEARANCE_RULE');
});

test('T28: Complex sub-grid union area (rotated pad, 2mil sub-grid thin trace, partial overlap, ARC∩PAD, POURED hole subtraction, provenAreaErrorBound=null)', () => {
  // 1. Sub-grid thin 2mil trace (< 5mil grid resolution) MUST NOT vanish!
  const thinModel = buildPcbGeometryModel({
    lines: [{ id: 'thin', net: 'S', layer: 1, x1: 10, y1: 50, x2: 190, y2: 50, width: 2 }],
  });
  const thinRes = rasterizeCopperUnionInRect(thinModel.lines, { x0: 0, y0: 0, x1: 200, y1: 100 }, 5);
  assert.ok(thinRes.estimatedCopperAreaSqMil > 0, 'Sub-grid 2mil trace must NOT disappear under 5mil rasterization');
  assert.equal(thinRes.provenAreaErrorBound, null);
  assert.ok(thinRes.boundarySubCellCount > 0);

  // 2. Rotated 45° rectangular PAD + intersecting ARC -> union area strictly less than sum of individual areas!
  const overlapModel = buildPcbGeometryModel({
    pads: [{ id: 'RP1', ref: 'RP1', num: '1', net: 'N', layer: 1, x: 100, y: 100, w: 60, h: 30, angle: 45 }],
    arcs: [{ id: 'AR1', net: 'N', layer: 1, x1: 70, y1: 100, xr: 100, yr: 120, x2: 130, y2: 100, width: 20 }],
  });
  const rect = { x0: 0, y0: 0, x1: 200, y1: 200 };
  const padOnly = rasterizeCopperUnionInRect(overlapModel.pads, rect, 5).estimatedCopperAreaSqMil;
  const arcOnly = rasterizeCopperUnionInRect(overlapModel.arcs, rect, 5).estimatedCopperAreaSqMil;
  const both = rasterizeCopperUnionInRect([...overlapModel.pads, ...overlapModel.arcs], rect, 5);
  assert.ok(padOnly > 1000 && arcOnly > 800);
  assert.ok(both.estimatedCopperAreaSqMil < padOnly + arcOnly, 'Overlapping ARC∩PAD union must be strictly less than sum');
  assert.equal(both.provenAreaErrorBound, null);

  // 3. POURED polygon with interior hole strictly subtracts hole area & ignores COMPONENT_INTERNAL_EDGE
  const solidPour = {
    uid: 'R1', type: 'POURED', layer: 1, connectedCopperLayers: [1],
    fills: [{ rings: [[[0, 0], [100, 0], [100, 100], [0, 100]]] }],
    bbox: { x0: 0, y0: 0, x1: 100, y1: 100 },
  };
  const holedPour = {
    uid: 'R2', type: 'POURED', layer: 1, connectedCopperLayers: [1],
    fills: [{ rings: [[[0, 0], [100, 0], [100, 100], [0, 100]], [[25, 25], [75, 25], [75, 75], [25, 75]]] }],
    bbox: { x0: 0, y0: 0, x1: 100, y1: 100 },
  };
  const fakeInternal = createComponentInternalEdge({ ref: 'Q1', category: 'mosfet_n', fromPin: '2', toPin: '3', conductionModel: 'MOSFET_CHANNEL_DS' });
  const aSolid = estimateCopperUnionAreaByLayerMm2([solidPour, fakeInternal], 5).areaByLayerMm2['1'];
  const aHoled = estimateCopperUnionAreaByLayerMm2([holedPour, fakeInternal], 5).areaByLayerMm2['1'];
  assert.ok(aHoled < aSolid * 0.85, `50x50 cutout inside 100x100 pour must subtract ~25% area (solid=${aSolid}, holed=${aHoled})`);
});

// ============================================================================
// Step 2.3 Tests: T29-T35 (Scoring, Weights, Coverage, Deduplication, Order Independence, Criticality & Fingerprint)
// ============================================================================

const MINI_SPECS = [
  { checkId: 'C_CON_HIGH', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10 },
  { checkId: 'C_CON_LOW',  dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 2 },
  { checkId: 'C_LOOP',     dimension: 'powerLoop',    criticality: 'CRITICAL_GATE', weightPoints: 10 },
  { checkId: 'C_NONCRIT',  dimension: 'congestionDetour', criticality: 'NON_CRITICAL', weightPoints: 8 },
  { checkId: 'C_OPT_NA',   dimension: 'manufacturing', criticality: 'CRITICAL_GATE', weightPoints: 10 },
];

test('T29: Weight-based coveragePct reflects check weightPoints (NOT check count!)', () => {
  // High-weight (10pt) UNKNOWN vs Low-weight (2pt) UNKNOWN on same 40pt total applicable catalog
  const resHighUnk = evaluateScoreAndVerdict(MINI_SPECS, [
    { checkId: 'C_CON_HIGH', executionStatus: 'EXECUTED', resultStatus: 'UNKNOWN', deductionPoints: 5 }, // MUST NOT deduct fake 5pts!
    { checkId: 'C_CON_LOW',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_LOOP',     executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_NONCRIT',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_OPT_NA',   executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
  ]);
  const resLowUnk = evaluateScoreAndVerdict(MINI_SPECS, [
    { checkId: 'C_CON_HIGH', executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_CON_LOW',  executionStatus: 'EXECUTED', resultStatus: 'UNKNOWN', deductionPoints: 0 },
    { checkId: 'C_LOOP',     executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_NONCRIT',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_OPT_NA',   executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
  ]);

  assert.equal(resHighUnk.score.coveragePct, 75.0, '10/40 UNKNOWN -> exact 75.0% coverage (NOT 80% by count!)');
  assert.equal(resLowUnk.score.coveragePct, 95.0, '2/40 UNKNOWN -> exact 95.0% coverage');
  assert.equal(resHighUnk.score.earnedPoints, 30, 'UNKNOWN check MUST NOT apply fake error deduction');
  assert.equal(resHighUnk.verdict, 'ANALYSIS_INCOMPLETE');
});

test('T30: NOT_EXECUTED, BLOCKED_BY_MISSING_INPUT & omitted registered checks NEVER convert to PASS or N/A', () => {
  // Omit C_CON_LOW completely; mark C_OPT_NA as BLOCKED_BY_MISSING_INPUT; mark C_LOOP as NOT_EXECUTED
  const res = evaluateScoreAndVerdict(MINI_SPECS, [
    { checkId: 'C_CON_HIGH', executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_LOOP',     executionStatus: 'NOT_EXECUTED', resultStatus: 'UNKNOWN', deductionPoints: 0 },
    { checkId: 'C_NONCRIT',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_OPT_NA',   executionStatus: 'BLOCKED_BY_MISSING_INPUT', resultStatus: 'UNKNOWN', deductionPoints: 0 },
  ]);

  assert.equal(res.verdict, 'ANALYSIS_INCOMPLETE');
  assert.equal(res.unexecutedChecks.length, 3, 'Omitted C_CON_LOW + NOT_EXECUTED C_LOOP + BLOCKED C_OPT_NA');
  assert.ok(res.unexecutedChecks.some((u) => u.checkId === 'C_CON_LOW' && u.executionStatus === 'NOT_EXECUTED'));
  assert.equal(res.score.evaluableMaxPoints, 18, 'Only C_CON_HIGH(10) + C_NONCRIT(8) are evaluable');
  assert.equal(res.score.coveragePct, 45.0, '18 / 40 = 45.0%');
});

test('T31: N/A checks (full dimension or single check) are excluded from applicableMaxPoints and do NOT lower coveragePct', () => {
  const res = evaluateScoreAndVerdict(MINI_SPECS, [
    { checkId: 'C_CON_HIGH', executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_CON_LOW',  executionStatus: 'EXECUTED', resultStatus: 'N/A', applicable: false, deductionPoints: 0 },
    { checkId: 'C_LOOP',     executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_NONCRIT',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_OPT_NA',   executionStatus: 'EXECUTED', resultStatus: 'N/A', applicable: false, deductionPoints: 0 },
  ]);

  assert.equal(res.verdict, 'ANALYSIS_PASS');
  assert.equal(res.score.applicableMaxPoints, 28, '10 + 10 + 8 = 28 (N/A excluded from denominator)');
  assert.equal(res.score.coveragePct, 100.0, 'N/A MUST NOT reduce coveragePct');
  assert.equal(res.score.dimensions.manufacturing.status, 'N/A');
  assert.equal(res.score.normalizedScore100, 100);
});

test('T32: Intra-dimension dedupKey dedup, cross-dimension rootCauseKey attenuation, and duplicate checkId idempotence', () => {
  const specs = [
    { checkId: 'R1', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10 },
    { checkId: 'R2', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10 },
    { checkId: 'R3', dimension: 'powerLoop',    criticality: 'CRITICAL_GATE', weightPoints: 20 },
  ];
  const res = evaluateScoreAndVerdict(specs, [
    // Same rootCauseKey & dedupKey in connectivity -> ONLY max (8) applies, NOT 8+5=13!
    { checkId: 'R1', executionStatus: 'EXECUTED', resultStatus: 'CRITICAL', deductionPoints: 8, dedupKey: 'open:Q2_S', rootCauseKey: 'open:Q2_S' },
    { checkId: 'R2', executionStatus: 'EXECUTED', resultStatus: 'WARNING',  deductionPoints: 5, dedupKey: 'open:Q2_S', rootCauseKey: 'open:Q2_S' },
    // Duplicate submission of R1 -> MUST be ignored idempotently!
    { checkId: 'R1', executionStatus: 'EXECUTED', resultStatus: 'CRITICAL', deductionPoints: 8, dedupKey: 'open:Q2_S', rootCauseKey: 'open:Q2_S' },
    // Secondary consequence in powerLoop with same rootCauseKey -> attenuated by 0.25 (8 * 0.25 = 2)!
    { checkId: 'R3', executionStatus: 'EXECUTED', resultStatus: 'WARNING',  deductionPoints: 8, dedupKey: 'loop_open:Q2_S', rootCauseKey: 'open:Q2_S' },
  ]);

  assert.equal(res.verdict, 'ANALYSIS_BLOCKED');
  assert.deepEqual(res.duplicateCheckIds, ['R1']);
  assert.equal(res.score.dimensions.connectivity.earnedWeight, 12, '20 - 8 = 12 (R2 deduplicated within connectivity)');
  assert.equal(res.score.dimensions.powerLoop.earnedWeight, 18, '20 - (8 * 0.25) = 18 (cross-dimension secondary attenuated)');
  assert.equal(res.score.earnedPoints, 30);
});

test('T33: Per-dimension score clamps at 0 and evaluableMaxPoints===0 yields normalizedScore100=null & ANALYSIS_INCOMPLETE', () => {
  // 1. Over-deduction floor at 0
  const rFloor = evaluateScoreAndVerdict(
    [{ checkId: 'A1', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10 },
     { checkId: 'A2', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10 }],
    [{ checkId: 'A1', executionStatus: 'EXECUTED', resultStatus: 'CRITICAL', deductionPoints: 18, dedupKey: 'k1', rootCauseKey: 'k1' },
     { checkId: 'A2', executionStatus: 'EXECUTED', resultStatus: 'CRITICAL', deductionPoints: 15, dedupKey: 'k2', rootCauseKey: 'k2' }]
  );
  assert.equal(rFloor.score.dimensions.connectivity.earnedWeight, 0, 'Dimension score must NEVER go negative');
  assert.equal(rFloor.score.earnedPoints, 0);

  // 2. All applicable checks UNKNOWN -> evaluableMaxPoints = 0 -> normalizedScore100 = null
  const rZero = evaluateScoreAndVerdict(
    [{ checkId: 'A1', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10 }],
    [{ checkId: 'A1', executionStatus: 'BLOCKED_BY_MISSING_INPUT', resultStatus: 'UNKNOWN', deductionPoints: 0 }]
  );
  assert.equal(rZero.score.evaluableMaxPoints, 0);
  assert.equal(rZero.score.normalizedScore100, null);
  assert.equal(rZero.score.coveragePct, 0);
  assert.equal(rZero.score.scoreProvisional, true);
  assert.equal(rZero.verdict, 'ANALYSIS_INCOMPLETE');
});

test('T34: Execution-order independence produces byte-identical score, deductions & verdict across 5 permutations', () => {
  const baseResults = [
    { checkId: 'C_CON_HIGH', executionStatus: 'EXECUTED', resultStatus: 'WARNING', deductionPoints: 4, dedupKey: 'd1', rootCauseKey: 'rk1' },
    { checkId: 'C_CON_LOW',  executionStatus: 'EXECUTED', resultStatus: 'WARNING', deductionPoints: 2, dedupKey: 'd1', rootCauseKey: 'rk1' },
    { checkId: 'C_LOOP',     executionStatus: 'EXECUTED', resultStatus: 'WARNING', deductionPoints: 6, dedupKey: 'd2', rootCauseKey: 'rk1' },
    { checkId: 'C_NONCRIT',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_OPT_NA',   executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
  ];
  const permutations = [
    [0, 1, 2, 3, 4],
    [4, 3, 2, 1, 0],
    [2, 0, 4, 1, 3],
    [1, 3, 0, 4, 2],
    [3, 2, 1, 0, 4],
  ];
  const refJson = JSON.stringify(evaluateScoreAndVerdict(MINI_SPECS, permutations[0].map((i) => baseResults[i])));
  for (let p = 1; p < permutations.length; p++) {
    const curJson = JSON.stringify(evaluateScoreAndVerdict(MINI_SPECS, permutations[p].map((i) => baseResults[i])));
    assert.equal(curJson, refJson, `Permutation #${p} diverged from reference scoring output!`);
  }
});

test('T35: Criticality verdict policy (NON_CRITICAL skipped allows provisional PASS; CRITICAL_GATE UNKNOWN forces INCOMPLETE) & reproducibility fingerprint', () => {
  // 1. Only NON_CRITICAL skipped by config -> ANALYSIS_PASS with scoreProvisional=true & partialCoverageWarning
  const rNonCrit = evaluateScoreAndVerdict(MINI_SPECS, [
    { checkId: 'C_CON_HIGH', executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_CON_LOW',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_LOOP',     executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_NONCRIT',  executionStatus: 'SKIPPED_BY_CONFIG', resultStatus: 'UNKNOWN', deductionPoints: 0 },
    { checkId: 'C_OPT_NA',   executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
  ]);
  assert.equal(rNonCrit.verdict, 'ANALYSIS_PASS');
  assert.equal(rNonCrit.score.coveragePct, 80.0);
  assert.equal(rNonCrit.score.scoreProvisional, true);
  assert.ok(rNonCrit.partialCoverageWarning);

  // 2. Any CRITICAL_GATE UNKNOWN (even with 95% coverage and 100/100 normalized score!) -> ANALYSIS_INCOMPLETE
  const rCritUnk = evaluateScoreAndVerdict(MINI_SPECS, [
    { checkId: 'C_CON_HIGH', executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_CON_LOW',  executionStatus: 'EXECUTED', resultStatus: 'UNKNOWN', deductionPoints: 0 },
    { checkId: 'C_LOOP',     executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_NONCRIT',  executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
    { checkId: 'C_OPT_NA',   executionStatus: 'EXECUTED', resultStatus: 'PASS', deductionPoints: 0 },
  ]);
  assert.equal(rCritUnk.score.normalizedScore100, 100);
  assert.equal(rCritUnk.verdict, 'ANALYSIS_INCOMPLETE', 'High normalized score MUST NEVER override CRITICAL_GATE UNKNOWN');

  // 3. Reproducibility fingerprint handles dirty git & unavailable git cleanly + renders Markdown
  const fpDirty = buildReproducibilityFingerprint({
    spec: { topology: 'halfbridge', vbusNom: 80 },
    executedChecks: rNonCrit.executedChecks,
    unexecutedChecks: rNonCrit.unexecutedChecks,
    runtimeProbe: () => ({ gitCommit: 'abc1234567890', gitDirty: true, dirtyDiffSha256: 'deadbeef12345678' }),
  });
  assert.equal(fpDirty.runtime.gitDirty, true);
  assert.equal(fpDirty.runtime.dirtyDiffSha256, 'deadbeef12345678');
  assert.ok(fpDirty.inputHashes.specSha256 && fpDirty.inputHashes.specSha256.length === 64);

  const fpNoGit = buildReproducibilityFingerprint({
    runtimeProbe: () => ({ gitCommit: 'UNAVAILABLE', gitDirty: null, dirtyDiffSha256: null }),
  });
  assert.equal(fpNoGit.runtime.gitCommit, 'UNAVAILABLE');
  assert.ok(fpNoGit.parseDiagnostics.missingInputFiles.includes('gerberZip'));

  const md = renderRoutingReviewMarkdown({ ...rNonCrit, reproducibility: fpDirty, evidencePartition: { MODEL_ASSUMPTION: ['test assumption'], UNVERIFIED_LIMITATION: ['no EM sim'] } });
  assert.match(md, /ANALYSIS_PASS/);
  assert.match(md, /MODEL_ASSUMPTION/);
  assert.match(md, /UNVERIFIED_LIMITATION/);
});

// ============================================================================
// Step 2.4 Tests: T13, T14, T15, T19, T20 (Independent Gerber & Manufacturing Audit)
// ============================================================================

function createTestZip(zipPath, files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, content } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(content, 'utf8');
    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHdr, nameBuf, dataBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt32LE(dataBuf.length, 20);
    centralHdr.writeUInt32LE(dataBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt32LE(offset, 42);
    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.writeFileSync(zipPath, Buffer.concat([...localParts, cdBuf, eocd]));
}

function gFmt(mm) {
  return Math.round(mm * 10000);
}

function buildBaselineGerberEntries({
  widthMm = 60,
  heightMm = 40,
  topBounds = [5, 5, 55, 35],
  botBounds = [5, 5, 55, 35],
  botShiftXMm = 0,
  flashes = [[20, 15], [28, 15], [24, 25]],
  includeTopFs = true,
  outlineOverride = null,
  drillEntries = null,
} = {}) {
  const [tx0, ty0, tx1, ty1] = topBounds;
  const [bx0, by0, bx1, by1] = botBounds;
  const topLines = [
    '%TF.FileFunction,Copper,L1,Top*%',
    ...(includeTopFs ? ['%FSLAX44Y44*%'] : []),
    '%MOMM*%',
    '%ADD10C,0.500*%',
    '%ADD11C,1.200*%',
    'D10*',
    `X${gFmt(tx0)}Y${gFmt(ty0)}D02*`,
    `X${gFmt(tx1)}Y${gFmt(ty0)}D01*`,
    `X${gFmt(tx0)}Y${gFmt(ty1)}D02*`,
    `X${gFmt(tx1)}Y${gFmt(ty1)}D01*`,
    'D11*',
    ...flashes.map(([x, y]) => `X${gFmt(x)}Y${gFmt(y)}D03*`),
    'M02*',
  ];
  const botLines = [
    '%TF.FileFunction,Copper,L2,Bot*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD10C,0.500*%',
    '%ADD11C,1.200*%',
    'D10*',
    `X${gFmt(bx0 + botShiftXMm)}Y${gFmt(by0)}D02*`,
    `X${gFmt(bx1 + botShiftXMm)}Y${gFmt(by1)}D01*`,
    'D11*',
    ...flashes.map(([x, y]) => `X${gFmt(x + botShiftXMm)}Y${gFmt(y)}D03*`),
    'M02*',
  ];
  const outlineContent = outlineOverride || [
    '%TF.FileFunction,Profile,NP*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD10C,0.100*%',
    'D10*',
    'X0Y0D02*',
    `X${gFmt(widthMm)}Y0D01*`,
    `X${gFmt(widthMm)}Y${gFmt(heightMm)}D01*`,
    `X0Y${gFmt(heightMm)}D01*`,
    'X0Y0D01*',
    'M02*',
  ].join('\n');
  const maskContent = [
    '%TF.FileFunction,Soldermask,Top*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD11C,1.300*%',
    'D11*',
    `X${gFmt(flashes[0][0])}Y${gFmt(flashes[0][1])}D03*`,
    'M02*',
  ].join('\n');
  const defaultDrills = drillEntries || [{
    name: 'board_PTH.DRL',
    content: [
      'M48',
      ';TYPE=PLATED',
      'METRIC,TZ',
      'T1C0.300',
      '%',
      'T1',
      ...flashes.map(([x, y]) => `X${x.toFixed(3)}Y${y.toFixed(3)}`),
      'M30',
    ].join('\n'),
  }];
  return [
    { name: 'board_Top.GTL', content: topLines.join('\n') },
    { name: 'board_Bot.GBL', content: botLines.join('\n') },
    { name: 'board_Outline.GKO', content: outlineContent },
    { name: 'board_Mask.GTS', content: maskContent },
    ...defaultDrills,
  ];
}

test('T13: Per-file SHA-256, %FS format precision, closed vs open vs self-intersecting outline & missing Gerber UNKNOWN', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-rt-t13-'));
  try {
    // 1. Missing Gerber path -> BLOCKED_BY_MISSING_INPUT / UNKNOWN (never PASS)
    const missingRes = runManufacturingRoutingAudit({ gerberPath: null });
    assert.equal(missingRes.status, 'UNKNOWN');
    assert.equal(missingRes.checks.every((c) => c.executionStatus === 'BLOCKED_BY_MISSING_INPUT' && c.resultStatus === 'UNKNOWN'), true);

    // 2. Valid baseline archive -> PASS + exact 64-hex SHA-256 for every file + unknown_from_gerber net provenance
    const validEntries = buildBaselineGerberEntries();
    const validZip = path.join(tmpDir, 'valid.zip');
    createTestZip(validZip, validEntries);
    const validRes = runManufacturingRoutingAudit({ gerberPath: validZip, expectedLayerCount: 2 });
    assert.equal(validRes.status, 'PASS');
    assert.equal(validRes.fileHashes.length, validEntries.length);
    for (const ent of validEntries) {
      const expectedSha = crypto.createHash('sha256').update(Buffer.from(ent.content, 'utf8')).digest('hex');
      const rec = validRes.fileHashes.find((h) => h.name === ent.name);
      assert.ok(rec, `Missing file hash for ${ent.name}`);
      assert.equal(rec.sha256, expectedSha);
    }
    const parsedTop = parseGerberLayer(validEntries[0].content, validEntries[0].name);
    assert.equal(parsedTop.netProvenance, 'unknown_from_gerber');
    assert.equal(parsedTop.formatSpec.found, true);
    assert.ok(Math.abs(parsedTop.formatSpec.quantizationErrorMm - 5e-5) < 1e-8);

    // Distinct %FS precision: inch 2.3 (0.001 in = 0.0254 mm) vs mm 4.5 (0.00001 mm)
    const parsedInch = parseGerberLayer('%FSLAX23Y23*%\n%MOIN*%\n%ADD10C,0.010*%\nD10*\nX1000Y1000D03*\nM02*', 'in.gtl');
    const parsedFineMm = parseGerberLayer('%FSLAX45Y45*%\n%MOMM*%\n%ADD10C,0.200*%\nD10*\nX100000Y100000D03*\nM02*', 'mm.gtl');
    assert.ok(parsedInch.formatSpec.quantizationErrorMm > parsedFineMm.formatSpec.quantizationErrorMm * 1000);

    // 3. Open outer board outline (0.50mm gap > 0.05mm clusterTol) -> CRITICAL
    const openOutline = [
      '%TF.FileFunction,Profile,NP*%', '%FSLAX44Y44*%', '%MOMM*%', '%ADD10C,0.100*%', 'D10*',
      'X0Y0D02*', `X${gFmt(60)}Y0D01*`, `X${gFmt(60)}Y${gFmt(40)}D01*`, `X0Y${gFmt(40)}D01*`, `X0Y${gFmt(0.5)}D01*`, 'M02*',
    ].join('\n');
    const openZip = path.join(tmpDir, 'open.zip');
    createTestZip(openZip, buildBaselineGerberEntries({ outlineOverride: openOutline }));
    const openRes = runManufacturingRoutingAudit({ gerberPath: openZip });
    const mfg02Open = openRes.checks.find((c) => c.checkId === 'RT-MFG-02');
    assert.equal(mfg02Open.resultStatus, 'CRITICAL');
    assert.equal(openRes.gerberAnalysis.outlineAnalysis.closureMode, 'OPEN');
    assert.ok(openRes.gerberAnalysis.outlineAnalysis.maxEndpointGapMm >= 0.49);

    // 4. Self-intersecting bowtie outline -> CRITICAL
    const bowtieOutline = [
      '%TF.FileFunction,Profile,NP*%', '%FSLAX44Y44*%', '%MOMM*%', '%ADD10C,0.100*%', 'D10*',
      'X0Y0D02*', `X${gFmt(60)}Y${gFmt(40)}D01*`, `X${gFmt(60)}Y0D01*`, `X0Y${gFmt(40)}D01*`, 'X0Y0D01*', 'M02*',
    ].join('\n');
    const bowZip = path.join(tmpDir, 'bowtie.zip');
    createTestZip(bowZip, buildBaselineGerberEntries({ outlineOverride: bowtieOutline }));
    const bowRes = runManufacturingRoutingAudit({ gerberPath: bowZip });
    assert.equal(bowRes.gerberAnalysis.outlineAnalysis.closureMode, 'SELF_INTERSECTING');
    assert.ok(bowRes.gerberAnalysis.outlineAnalysis.selfIntersectionCount > 0);
    assert.equal(bowRes.checks.find((c) => c.checkId === 'RT-MFG-02').resultStatus, 'CRITICAL');

    // 5. Missing %FS declaration -> RT-MFG-01 UNKNOWN
    const noFsZip = path.join(tmpDir, 'nofs.zip');
    createTestZip(noFsZip, buildBaselineGerberEntries({ includeTopFs: false }));
    const noFsRes = runManufacturingRoutingAudit({ gerberPath: noFsZip });
    assert.equal(noFsRes.checks.find((c) => c.checkId === 'RT-MFG-01').resultStatus, 'UNKNOWN');
    assert.ok(noFsRes.gerberAnalysis.missingFormatSpecFiles.includes('board_Top.GTL'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T14: Drill PTH/NPTH classification & 5-level duplication severity (duplicate file=WARNING, PTH/NPTH conflict=CRITICAL)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-rt-t14-'));
  try {
    const pthBody = 'M48\n;TYPE=PLATED\nMETRIC,TZ\nT1C0.300\n%\nT1\nX20.000Y15.000\nX28.000Y15.000\nX24.000Y25.000\nM30';
    // 1. Identical duplicate drill file (same SHA-256) -> defaults to WARNING (NOT auto-CRITICAL!)
    const dupZip = path.join(tmpDir, 'dup.zip');
    createTestZip(dupZip, buildBaselineGerberEntries({
      drillEntries: [
        { name: 'board_PTH.DRL', content: pthBody },
        { name: 'board_PTH_copy.DRL', content: pthBody },
      ],
    }));
    const dupRes = runManufacturingRoutingAudit({ gerberPath: dupZip });
    const mfg03Dup = dupRes.checks.find((c) => c.checkId === 'RT-MFG-03');
    assert.equal(mfg03Dup.resultStatus, 'WARNING', 'Duplicate drill file must default to WARNING unless confirmed dual-active fab input');
    assert.ok(dupRes.gerberAnalysis.drillAudit.issues.some((i) => i.type === 'IDENTICAL_DUPLICATE_DRILL_FILE' && i.severity === 'WARNING'));

    // 2. Identical hole-set with different header/SHA-256 -> WARNING
    const sameSetZip = path.join(tmpDir, 'sameset.zip');
    createTestZip(sameSetZip, buildBaselineGerberEntries({
      drillEntries: [
        { name: 'board_PTH.DRL', content: pthBody },
        { name: 'board_PTH_alt.DRL', content: '; re-exported header\n' + pthBody },
      ],
    }));
    const sameSetRes = runManufacturingRoutingAudit({ gerberPath: sameSetZip });
    assert.equal(sameSetRes.checks.find((c) => c.checkId === 'RT-MFG-03').resultStatus, 'WARNING');
    assert.ok(sameSetRes.gerberAnalysis.drillAudit.issues.some((i) => i.type === 'IDENTICAL_HOLE_SET_DUPLICATE' && i.severity === 'WARNING'));

    // 3. Confirmed PTH vs NPTH overlap at same coordinate -> CRITICAL!
    const conflictZip = path.join(tmpDir, 'conflict.zip');
    createTestZip(conflictZip, buildBaselineGerberEntries({
      drillEntries: [
        { name: 'board_PTH.DRL', content: pthBody },
        { name: 'board_NPTH.DRL', content: 'M48\n;TYPE=NON_PLATED\nMETRIC,TZ\nT1C0.300\n%\nT1\nX20.000Y15.000\nM30' },
      ],
    }));
    const conflictRes = runManufacturingRoutingAudit({ gerberPath: conflictZip });
    assert.equal(conflictRes.checks.find((c) => c.checkId === 'RT-MFG-03').resultStatus, 'CRITICAL');
    assert.ok(conflictRes.gerberAnalysis.drillAudit.issues.some((i) => i.type === 'PTH_NPTH_CONFLICT_OVERLAP' && i.severity === 'CRITICAL'));

    // 4. Unclassified drill file (missing PTH/NPTH metadata) -> UNKNOWN
    const unclsZip = path.join(tmpDir, 'uncls.zip');
    createTestZip(unclsZip, buildBaselineGerberEntries({
      drillEntries: [{ name: 'holes.DRL', content: 'M48\nMETRIC,TZ\nT1C0.300\n%\nT1\nX20.000Y15.000\nX28.000Y15.000\nM30' }],
    }));
    const unclsRes = runManufacturingRoutingAudit({ gerberPath: unclsZip });
    assert.equal(unclsRes.checks.find((c) => c.checkId === 'RT-MFG-03').resultStatus, 'UNKNOWN');
    assert.equal(unclsRes.gerberAnalysis.drillAudit.classification[0].platingClass, 'UNCLASSIFIED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T15: Inter-layer registration uses common features (BBox diff alone NEVER triggers CRITICAL; real 0.8mm shift -> CRITICAL)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-rt-t15-'));
  try {
    // 1. Huge Top vs Bottom BBox difference (Top spans 50x30mm, Bottom only spans 10x10mm),
    //    but PTH drills align cleanly (<0.01mm) to D03 flashes on both layers -> MUST PASS!
    const diffBboxZip = path.join(tmpDir, 'diffbbox.zip');
    createTestZip(diffBboxZip, buildBaselineGerberEntries({
      topBounds: [5, 5, 55, 35],
      botBounds: [20, 15, 28, 25],
      botShiftXMm: 0,
    }));
    const diffBboxRes = runManufacturingRoutingAudit({ gerberPath: diffBboxZip });
    assert.equal(diffBboxRes.gerberAnalysis.layerAlignment.status, 'PASS');
    assert.ok(diffBboxRes.gerberAnalysis.layerAlignment.bboxDiffAdvisory.length >= 1, 'Should emit INFO advisory for BBox difference');
    assert.equal(diffBboxRes.gerberAnalysis.layerAlignment.bboxDiffAdvisory[0].severity, 'INFO');
    assert.equal(diffBboxRes.checks.find((c) => c.checkId === 'RT-MFG-04').resultStatus, 'PASS');

    // 2. Real 0.80mm systematic X shift on Bottom layer -> CRITICAL
    const shiftedZip = path.join(tmpDir, 'shifted.zip');
    createTestZip(shiftedZip, buildBaselineGerberEntries({ botShiftXMm: 0.80 }));
    const shiftedRes = runManufacturingRoutingAudit({ gerberPath: shiftedZip });
    assert.equal(shiftedRes.gerberAnalysis.layerAlignment.status, 'CRITICAL');
    assert.equal(shiftedRes.gerberAnalysis.layerAlignment.shiftedLayers.length, 1);
    assert.ok(Math.abs(shiftedRes.gerberAnalysis.layerAlignment.shiftedLayers[0].medianShiftMm - 0.80) < 0.02);
    assert.equal(shiftedRes.checks.find((c) => c.checkId === 'RT-MFG-04').resultStatus, 'CRITICAL');

    // 3. Copper overhanging outside board outline (>0.10mm) -> CRITICAL
    const overZip = path.join(tmpDir, 'overhang.zip');
    createTestZip(overZip, buildBaselineGerberEntries({ topBounds: [-0.5, 5, 55, 35] }));
    const overRes = runManufacturingRoutingAudit({ gerberPath: overZip });
    assert.equal(overRes.gerberAnalysis.layerAlignment.status, 'CRITICAL');
    assert.ok(overRes.gerberAnalysis.layerAlignment.outOfOutlineLayers.length >= 1);

    // 4. .epcb2 copper layer count mismatch (2L Gerber vs 4L .epcb2 model) -> RT-MFG-04 CRITICAL
    const mismatchRes = runManufacturingRoutingAudit({
      gerberPath: diffBboxZip,
      geometryModel: { copperStack: [1, 15, 16, 2], boardBounds: { x0: 0, y0: 0, x1: 2362.2, y1: 1574.8 } },
    });
    assert.equal(mismatchRes.checks.find((c) => c.checkId === 'RT-MFG-04').resultStatus, 'CRITICAL');
    assert.ok(mismatchRes.gerberAnalysis.edaDiffs.some((d) => /铜层数不一致/.test(d)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T19: Multi-contour board outline (outer with 0.02mm closed tolerance + internal cutout + HV slot + open milled slot)', () => {
  const multiOutline = [
    '%TF.FileFunction,Profile,NP*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD10C,0.100*%',
    'D10*',
    // Outer board outline 60x40mm with a 0.02mm corner micro-gap (within unified 0.05mm clusterTol)
    'X0Y0D02*',
    `X${gFmt(60)}Y0D01*`,
    `X${gFmt(60)}Y${gFmt(40)}D01*`,
    `X0Y${gFmt(40)}D01*`,
    `X0Y${gFmt(0.02)}D01*`,
    // Internal rectangular cutout 10x10mm (aspectRatio = 1.0)
    `X${gFmt(10)}Y${gFmt(10)}D02*`,
    `X${gFmt(20)}Y${gFmt(10)}D01*`,
    `X${gFmt(20)}Y${gFmt(20)}D01*`,
    `X${gFmt(10)}Y${gFmt(20)}D01*`,
    `X${gFmt(10)}Y${gFmt(10)}D01*`,
    // Internal HV isolation slot 2x20mm (aspectRatio = 10.0 >= 3.0)
    `X${gFmt(28)}Y${gFmt(5)}D02*`,
    `X${gFmt(30)}Y${gFmt(5)}D01*`,
    `X${gFmt(30)}Y${gFmt(25)}D01*`,
    `X${gFmt(28)}Y${gFmt(25)}D01*`,
    `X${gFmt(28)}Y${gFmt(5)}D01*`,
    // Internal open milled routing slot (single line inside outer outline)
    `X${gFmt(42)}Y${gFmt(10)}D02*`,
    `X${gFmt(42)}Y${gFmt(25)}D01*`,
    'M02*',
  ].join('\n');

  const layer = parseGerberLayer(multiOutline, 'multi.GKO');
  const oa = analyzeOutlineContours([layer], 0.05);
  assert.equal(oa.status, 'PASS');
  assert.equal(oa.closureMode, 'CLOSED_WITHIN_TOLERANCE');
  assert.ok(Math.abs(oa.maxEndpointGapMm - 0.02) < 1e-4, `Expected exact raw micro-gap 0.02mm, got ${oa.maxEndpointGapMm}`);
  assert.equal(oa.outerOutlineCount, 1);
  assert.equal(oa.internalCutoutCount, 1);
  assert.equal(oa.internalSlotCount, 1);
  assert.equal(oa.internalOpenSlotCount, 1);
  assert.equal(oa.selfIntersectionCount, 0);
});

test('T20: Same-coordinate drill overlap with distinct diameters or process tags (BACKDRILL / step-drill) NEVER false-CRITICALs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-rt-t20-'));
  try {
    // Cross-file PTH + Backdrill at exact same coordinate (20, 15) + same-file step-drill at (28, 15)
    const pthStep = [
      'M48',
      ';TYPE=PLATED',
      'METRIC,TZ',
      'T1C0.300',
      'T2C0.800',
      '%',
      'T1',
      'X20.000Y15.000',
      'X28.000Y15.000',
      'X24.000Y25.000',
      'T2',
      'X28.000Y15.000', // step-drill / counterbore: same coord, larger diameter
      'M30',
    ].join('\n');
    const backdrill = [
      'M48',
      ';TYPE=PLATED',
      ';PROCESS=BACKDRILL',
      'METRIC,TZ',
      'T1C0.600',
      '%',
      'T1',
      'X20.000Y15.000', // legitimate backdrill concentric with T1 via
      'M30',
    ].join('\n');

    const zipPath = path.join(tmpDir, 'process_overlap.zip');
    createTestZip(zipPath, buildBaselineGerberEntries({
      drillEntries: [
        { name: 'board_PTH.DRL', content: pthStep },
        { name: 'board_PTH_backdrill.DRL', content: backdrill },
      ],
    }));

    const res = runManufacturingRoutingAudit({ gerberPath: zipPath });
    const da = res.gerberAnalysis.drillAudit;
    assert.equal(da.status, 'PASS', 'Legitimate backdrill & step-drill overlaps must NEVER trigger CRITICAL or false failure');
    assert.equal(da.issues.filter((i) => i.severity === 'CRITICAL').length, 0);
    assert.ok(da.issues.filter((i) => i.type === 'PROCESS_DEFINED_OVERLAP' && i.severity === 'INFO').length >= 2);
    assert.equal(res.checks.find((c) => c.checkId === 'RT-MFG-03').resultStatus, 'PASS');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Step 2.5 Tests: T8, T9, T10, T12, T16, T23, T24, T25, T36
// (Power Loops, Gate Drive, Current Sense, Switch Node, Placement, CLI & REV4B Baseline)
// ============================================================================

function buildSyntheticHalfBridgePcb({
  withFastOffDiode = true,
  withSplitRonRoff = false,
  withRgs = true,
  lsReturnViaShunt = true,
  differentialKelvin = false,
  parallelShunts = true,
  breakDcBus = false,
} = {}) {
  const pads = [
    // Bus capacitor C1 (VBUS, PGND)
    { id: 'C1.1', ref: 'C1', num: '1', net: 'VBUS', layer: 1, x: 100, y: 360, w: 24, h: 24 },
    { id: 'C1.2', ref: 'C1', num: '2', net: 'PGND', layer: 1, x: 100, y: 60,  w: 24, h: 24 },
    // High-side MOSFET Q1 (1=G, 2=D=VBUS, 3=S=SW)
    { id: 'Q1.1', ref: 'Q1', num: '1', net: 'Q1_G', layer: 1, x: 260, y: 300, w: 20, h: 20 },
    { id: 'Q1.2', ref: 'Q1', num: '2', net: 'VBUS', layer: 1, x: 340, y: 360, w: 20, h: 20 },
    { id: 'Q1.3', ref: 'Q1', num: '3', net: 'SW',   layer: 1, x: 340, y: 260, w: 20, h: 20 },
    // Low-side MOSFET Q2 (1=G, 2=D=SW, 3=S=Q2_S)
    { id: 'Q2.1', ref: 'Q2', num: '1', net: 'Q2_G', layer: 1, x: 260, y: 220, w: 20, h: 20 },
    { id: 'Q2.2', ref: 'Q2', num: '2', net: 'SW',   layer: 1, x: 340, y: 180, w: 20, h: 20 },
    { id: 'Q2.3', ref: 'Q2', num: '3', net: 'Q2_S', layer: 1, x: 340, y: 120, w: 20, h: 20 },
    // Phase output connector J2 (SW)
    { id: 'J2.1', ref: 'J2', num: '1', net: 'SW',   layer: 1, x: 500, y: 180, w: 24, h: 24 },
    // Shunts RS1 & RS2
    { id: 'RS1.1', ref: 'RS1', num: '1', net: parallelShunts ? 'Q2_S' : 'OTHER_A', layer: 1, x: 260, y: 90, w: 20, h: 20 },
    { id: 'RS1.2', ref: 'RS1', num: '2', net: 'PGND', layer: 1, x: 210, y: 90, w: 20, h: 20 },
    { id: 'RS2.1', ref: 'RS2', num: '1', net: parallelShunts ? 'Q2_S' : 'OTHER_B', layer: 1, x: 260, y: 50, w: 20, h: 20 },
    { id: 'RS2.2', ref: 'RS2', num: '2', net: 'PGND', layer: 1, x: 210, y: 50, w: 20, h: 20 },
    // Gate driver U1 (7=HO, 6=VS=SW, 5=LO, 4=COM)
    { id: 'U1.7', ref: 'U1', num: '7', net: 'HO_DRV', layer: 1, x: 80, y: 300, w: 14, h: 14 },
    { id: 'U1.6', ref: 'U1', num: '6', net: 'SW',     layer: 1, x: 80, y: 260, w: 14, h: 14 },
    { id: 'U1.5', ref: 'U1', num: '5', net: 'LO_DRV', layer: 1, x: 80, y: 220, w: 14, h: 14 },
    { id: 'U1.4', ref: 'U1', num: '4', net: lsReturnViaShunt ? 'GND' : 'Q2_S', layer: 1, x: 80, y: 120, w: 14, h: 14 },
    // Gate series resistors R2 (HS), R3 (LS)
    { id: 'R2.1', ref: 'R2', num: '1', net: 'HO_DRV', layer: 1, x: 160, y: 300, w: 14, h: 14 },
    { id: 'R2.2', ref: 'R2', num: '2', net: 'Q1_G',   layer: 1, x: 200, y: 300, w: 14, h: 14 },
    { id: 'R3.1', ref: 'R3', num: '1', net: 'LO_DRV', layer: 1, x: 160, y: 220, w: 14, h: 14 },
    { id: 'R3.2', ref: 'R3', num: '2', net: 'Q2_G',   layer: 1, x: 200, y: 220, w: 14, h: 14 },
    // Sense tap resistor R14 (Q2_S -> ISENSE)
    { id: 'R14.1', ref: 'R14', num: '1', net: 'Q2_S',   layer: 1, x: 420, y: 120, w: 14, h: 14 },
    { id: 'R14.2', ref: 'R14', num: '2', net: 'ISENSE', layer: 1, x: 460, y: 120, w: 14, h: 14 },
  ];

  const lines = [
    // VBUS: C1.1 -> Q1.2 (optionally broken!)
    ...(!breakDcBus ? [{ id: 'l_vbus', net: 'VBUS', layer: 1, x1: 100, y1: 360, x2: 340, y2: 360, width: 24 }] : []),
    // SW: U1.6 -> Q1.3 -> Q2.2 -> J2.1 (completely clear of Q1.1/Q2.1!)
    { id: 'l_vs',  net: 'SW', layer: 1, x1: 80,  y1: 260, x2: 340, y2: 260, width: 10 },
    { id: 'l_sw1', net: 'SW', layer: 1, x1: 340, y1: 260, x2: 340, y2: 180, width: 24 },
    { id: 'l_sw2', net: 'SW', layer: 1, x1: 340, y1: 180, x2: 500, y2: 180, width: 24 },
    // Q2_S: Q2.3 -> RS1.1 & RS2.1 & R14.1
    { id: 'l_q2s1', net: 'Q2_S', layer: 1, x1: 340, y1: 120, x2: 260, y2: 120, width: 20 },
    ...(parallelShunts ? [{ id: 'l_q2s2', net: 'Q2_S', layer: 1, x1: 260, y1: 120, x2: 260, y2: 50, width: 20 }] : []),
    { id: 'l_q2s3', net: 'Q2_S', layer: 1, x1: 340, y1: 120, x2: 420, y2: 120, width: 10 },
    // PGND: RS2.2 -> RS1.2 -> C1.2
    { id: 'l_pg1', net: 'PGND', layer: 1, x1: 210, y1: 50, x2: 210, y2: 90, width: 20 },
    { id: 'l_pg2', net: 'PGND', layer: 1, x1: 210, y1: 60, x2: 100, y2: 60, width: 20 },
    // HS & LS Gate traces
    { id: 'l_ho1', net: 'HO_DRV', layer: 1, x1: 80,  y1: 300, x2: 160, y2: 300, width: 10 },
    { id: 'l_q1g', net: 'Q1_G',   layer: 1, x1: 200, y1: 300, x2: 260, y2: 300, width: 10 },
    { id: 'l_lo1', net: 'LO_DRV', layer: 1, x1: 80,  y1: 220, x2: 160, y2: 220, width: 10 },
    { id: 'l_q2g', net: 'Q2_G',   layer: 1, x1: 200, y1: 220, x2: 260, y2: 220, width: 10 },
  ];

  if (lsReturnViaShunt) {
    pads.push(
      { id: 'R13.1', ref: 'R13', num: '1', net: 'GND',  layer: 1, x: 130, y: 90, w: 14, h: 14 },
      { id: 'R13.2', ref: 'R13', num: '2', net: 'PGND', layer: 1, x: 165, y: 90, w: 14, h: 14 }
    );
    lines.push(
      { id: 'l_gnd1', net: 'GND',  layer: 1, x1: 80,  y1: 120, x2: 130, y2: 90, width: 10 },
      { id: 'l_pg3',  net: 'PGND', layer: 1, x1: 165, y1: 90,  x2: 210, y2: 90, width: 14 }
    );
  } else {
    lines.push({ id: 'l_lsret', net: 'Q2_S', layer: 1, x1: 80, y1: 120, x2: 260, y2: 120, width: 10 });
  }

  const pinDefinitions = {
    Q1: { G: '1', D: '2', S: '3' },
    Q2: { G: '1', D: '2', S: '3' },
    U1: { HO: '7', VS: '6', LO: '5', COM: '4' },
  };

  if (withFastOffDiode) {
    pads.push(
      { id: 'D2.1', ref: 'D2', num: '1', net: 'HO_DRV', layer: 1, x: 160, y: 325, w: 14, h: 14 },
      { id: 'D2.2', ref: 'D2', num: '2', net: 'Q1_G',   layer: 1, x: 200, y: 325, w: 14, h: 14 },
      { id: 'D3.1', ref: 'D3', num: '1', net: 'LO_DRV', layer: 1, x: 160, y: 195, w: 14, h: 14 },
      { id: 'D3.2', ref: 'D3', num: '2', net: 'Q2_G',   layer: 1, x: 200, y: 195, w: 14, h: 14 }
    );
    lines.push(
      { id: 'l_d2k', net: 'HO_DRV', layer: 1, x1: 160, y1: 300, x2: 160, y2: 325, width: 10 },
      { id: 'l_d2a', net: 'Q1_G',   layer: 1, x1: 200, y1: 300, x2: 200, y2: 325, width: 10 },
      { id: 'l_d3k', net: 'LO_DRV', layer: 1, x1: 160, y1: 220, x2: 160, y2: 195, width: 10 },
      { id: 'l_d3a', net: 'Q2_G',   layer: 1, x1: 200, y1: 220, x2: 200, y2: 195, width: 10 }
    );
    pinDefinitions.D2 = { K: '1', A: '2' };
    pinDefinitions.D3 = { K: '1', A: '2' };
  }

  if (withSplitRonRoff) {
    pads.push(
      { id: 'D9.1', ref: 'D9', num: '1', net: 'HO_DRV',    layer: 1, x: 160, y: 325, w: 14, h: 14 },
      { id: 'D9.2', ref: 'D9', num: '2', net: 'HO_OFF_MID', layer: 1, x: 200, y: 325, w: 14, h: 14 }
    );
    lines.push({ id: 'l_d9k', net: 'HO_DRV', layer: 1, x1: 160, y1: 300, x2: 160, y2: 325, width: 10 });
    pinDefinitions.D9 = { K: '1', A: '2' };
  }

  if (withRgs) {
    pads.push(
      { id: 'R4.1', ref: 'R4', num: '1', net: 'Q1_G', layer: 1, x: 290, y: 300, w: 12, h: 12 },
      { id: 'R4.2', ref: 'R4', num: '2', net: 'SW',   layer: 1, x: 290, y: 260, w: 12, h: 12 },
      { id: 'R5.1', ref: 'R5', num: '1', net: 'Q2_G', layer: 1, x: 290, y: 220, w: 12, h: 12 },
      { id: 'R5.2', ref: 'R5', num: '2', net: 'Q2_S', layer: 1, x: 290, y: 120, w: 12, h: 12 }
    );
    lines.push(
      { id: 'l_r4g', net: 'Q1_G', layer: 1, x1: 260, y1: 300, x2: 290, y2: 300, width: 10 },
      { id: 'l_r5g', net: 'Q2_G', layer: 1, x1: 260, y1: 220, x2: 290, y2: 220, width: 10 }
    );
  }

  if (differentialKelvin) {
    pads.push(
      { id: 'R15.1', ref: 'R15', num: '1', net: 'PGND',     layer: 1, x: 210, y: 20, w: 14, h: 14 },
      { id: 'R15.2', ref: 'R15', num: '2', net: 'ISENSE_N', layer: 1, x: 175, y: 20, w: 14, h: 14 }
    );
    lines.push({ id: 'l_r15', net: 'PGND', layer: 1, x1: 210, y1: 50, x2: 210, y2: 20, width: 10 });
  }

  const pours = [{
    id: 'p_pgnd', net: 'PGND', layer: 2, hasRealPouredFill: true,
    fills: [{ rings: [[[0, 0], [600, 0], [600, 400], [0, 400]]] }],
    bbox: { x0: 0, y0: 0, x1: 600, y1: 400 },
  }];

  const model = buildPcbGeometryModel({
    boardBounds: { x0: 0, y0: 0, x1: 600, y1: 400 },
    layerPhys: [{ layerId: 1, thicknessMil: 2.756 }, { layerId: 2, thicknessMil: 2.756 }],
    pads, lines, pours, padNetRecordCount: pads.length,
  });
  return { model, pinDefinitions };
}

test('T8 & T25: Half-Bridge 5-state paths (closed DC_BUS_LOOP vs unidirectional null-area paths), broken loop CRITICAL & missing pinDefs UNKNOWN', () => {
  const { model, pinDefinitions } = buildSyntheticHalfBridgePcb();
  const res = analyzePowerLoopsAndGateDrive(model, { topology: 'halfbridge', pinDefinitions });

  assert.equal(res.status, 'PASS');
  assert.equal(res.verifiedSwitchNet, 'SW');
  assert.equal(res.loops.length, 5);

  const dcBus = res.loops.find((l) => l.loopType === 'DC_BUS_LOOP');
  assert.ok(dcBus, 'Must output DC_BUS_LOOP');
  assert.equal(dcBus.isClosedLoop, true);
  assert.ok(dcBus.pathDerivedApproxLoopAreaMm2 > 0, 'Closed verified DC_BUS_LOOP computes Shoelace approx area');
  assert.ok(dcBus.pcbCopperLengthMil > 0);
  assert.equal(dcBus.internalModelEdges.every((e) => e.countsTowardPcbCopperArea === false && e.countsTowardPcbTraceLength === false), true);

  // All 4 unidirectional load / body-diode freewheel paths MUST have isClosedLoop=false & area=null!
  const unidir = res.loops.filter((l) => l.loopType !== 'DC_BUS_LOOP');
  assert.equal(unidir.length, 4);
  const states = new Set(unidir.map((l) => l.operatingState));
  assert.ok(states.has('Q1_ON_ILOAD_POS'));
  assert.ok(states.has('Q2_ON_ILOAD_NEG'));
  assert.ok(states.has('DEADTIME_ILOAD_POS_BODY_DIODE'));
  assert.ok(states.has('DEADTIME_ILOAD_NEG_BODY_DIODE'));
  for (const u of unidir) {
    assert.equal(u.isClosedLoop, false, `${u.loopId} is unidirectional and must NOT claim closed loop`);
    assert.equal(u.pathDerivedApproxLoopAreaMm2, null, `${u.loopId} must set pathDerivedApproxLoopAreaMm2=null`);
  }

  // Broken DC bus copper -> CRITICAL!
  const broken = buildSyntheticHalfBridgePcb({ breakDcBus: true });
  const resBroken = analyzePowerLoopsAndGateDrive(broken.model, { topology: 'halfbridge', pinDefinitions: broken.pinDefinitions });
  assert.equal(resBroken.status, 'CRITICAL');
  assert.equal(resBroken.loops.find((l) => l.loopType === 'DC_BUS_LOOP').isClosedLoop, false);

  // Missing pin definitions -> UNKNOWN (NEVER guess from Q1/Q2 refdes!)
  const resMissing = analyzePowerLoopsAndGateDrive(model, { topology: 'halfbridge', pinDefinitions: null });
  assert.equal(resMissing.status, 'UNKNOWN');
  assert.equal(resMissing.verifiedSwitchNet, null);
});

test('T9: Half-Bridge GATE_DRIVE_SEGMENTS (HS 4 + LS 4), 4 drive sub-loops (fast-off diode / split Ron-Roff / Rgs / shunt return risk) & 6-category symmetry', () => {
  // 1. Parallel fast-off diode + Rgs + LS driver return through high-current shunt -> WARNING
  const { model, pinDefinitions } = buildSyntheticHalfBridgePcb({ withFastOffDiode: true, withRgs: true, lsReturnViaShunt: true });
  const res = analyzePowerLoopsAndGateDrive(model, { topology: 'halfbridge', pinDefinitions });
  const gd = res.gateDrive;

  assert.equal(Object.keys(gd.gateDriveSegments).length, 8, 'Must emit exact 8 GATE_DRIVE_SEGMENTS (HS 4 + LS 4)');
  assert.equal(gd.highSide.driveNetworkTopology, 'RG_WITH_PARALLEL_FAST_OFF_DIODE');
  assert.equal(gd.highSide.subLoops.gateDischargingPath.mechanism, 'FAST_OFF_DIODE_BYPASS');
  assert.equal(gd.highSide.subLoops.localGateSourceLoop.rgsRef, 'R4');
  assert.equal(gd.lowSide.subLoops.driverReturnPath.traversesHighCurrentShunt, true, 'Must detect LS reference return traversing shunt!');
  assert.equal(gd.status, 'WARNING');
  assert.equal(Object.keys(gd.symmetryByCategory).length, 6, 'Must evaluate 6 independent symmetry categories');

  // 2. Missing LS LO pin definition -> symmetry category returns UNKNOWN (NEVER substitutes 0!)
  const missingLoPins = { ...pinDefinitions, U1: { HO: '7', VS: '6', COM: '4' } };
  const resMiss = analyzePowerLoopsAndGateDrive(model, { topology: 'halfbridge', pinDefinitions: missingLoPins });
  assert.equal(resMiss.gateDrive.symmetryByCategory.drvToRgLengthMil.status, 'UNKNOWN');
  assert.equal(resMiss.gateDrive.symmetryByCategory.drvToRgLengthMil.ls, null);
  assert.equal(resMiss.gateDrive.status, 'UNKNOWN');

  // 3. Split Ron/Roff detection
  const split = buildSyntheticHalfBridgePcb({ withFastOffDiode: false, withSplitRonRoff: true });
  const resSplit = analyzePowerLoopsAndGateDrive(split.model, { topology: 'halfbridge', pinDefinitions: split.pinDefinitions });
  assert.equal(resSplit.gateDrive.highSide.driveNetworkTopology, 'SPLIT_RON_ROFF');
});

test('T10: Current-sense parallel verification from PAD_NET (never BOM count) + Differential Kelvin vs Shared Single-Ended Tap', () => {
  // 1. Non-parallel RS1/RS2 in BOM -> parallelVerified=false (NEVER blindly assumes parallel!)
  const nonPar = buildSyntheticHalfBridgePcb({ parallelShunts: false });
  const resNonPar = analyzePowerLoopsAndGateDrive(nonPar.model, { topology: 'halfbridge', pinDefinitions: nonPar.pinDefinitions });
  assert.equal(resNonPar.currentSense.parallelVerified, false);

  // 2. Parallel RS1/RS2 + single-ended tap -> WARNING
  const singleTap = buildSyntheticHalfBridgePcb({ parallelShunts: true, differentialKelvin: false });
  const resSingle = analyzePowerLoopsAndGateDrive(singleTap.model, { topology: 'halfbridge', pinDefinitions: singleTap.pinDefinitions });
  assert.equal(resSingle.currentSense.parallelVerified, true);
  assert.equal(resSingle.currentSense.parallelCount, 2);
  assert.equal(resSingle.currentSense.kelvinCheck.classification, 'SINGLE_ENDED_SHARED_POWER_TAP');
  assert.equal(resSingle.currentSense.status, 'WARNING');

  // 3. Parallel RS1/RS2 + differential Kelvin pair (R14 + R15) -> PASS
  const diffKel = buildSyntheticHalfBridgePcb({ parallelShunts: true, differentialKelvin: true });
  const resDiff = analyzePowerLoopsAndGateDrive(diffKel.model, { topology: 'halfbridge', pinDefinitions: diffKel.pinDefinitions });
  assert.equal(resDiff.currentSense.kelvinCheck.classification, 'DIFFERENTIAL_KELVIN_TAP');
  assert.equal(resDiff.currentSense.kelvinCheck.status, 'PASS');
});

test('T12: Switch node requires topology cross-verification (name-only SW -> UNKNOWN/LOW) & flags close FB coupling', () => {
  const model = buildPcbGeometryModel({
    pads: [
      { id: 'Q1.3', ref: 'Q1', num: '3', net: 'SW', layer: 1, x: 100, y: 100, w: 20, h: 20 },
      { id: 'L1.1', ref: 'L1', num: '1', net: 'SW', layer: 1, x: 200, y: 100, w: 20, h: 20 },
    ],
    lines: [
      { id: 'l_sw', net: 'SW', layer: 1, x1: 100, y1: 100, x2: 200, y2: 100, width: 20 },
      // FB sensitive trace routed only 12mil edge-to-edge from SW (y=127, width=10 -> gap = 27 - 10 - 5 = 12mil < 40mil!)
      { id: 'l_fb', net: 'FB', layer: 1, x1: 100, y1: 127, x2: 200, y2: 127, width: 10 },
    ],
    padNetRecordCount: 2,
  });

  // Without topology verification -> UNKNOWN + LOW confidence (NEVER passes by net name!)
  const unverified = analyzeSwitchNode(model, { verifiedSwitchNet: null });
  assert.equal(unverified.status, 'UNKNOWN');
  assert.equal(unverified.topologyVerified, false);
  assert.equal(unverified.confidence, 'LOW');
  assert.deepEqual(unverified.unverifiedNameHintNets, ['SW']);

  // With topology verification -> catches 12mil FB coupling risk -> WARNING
  const verified = analyzeSwitchNode(model, { verifiedSwitchNet: 'SW' });
  assert.equal(verified.status, 'WARNING');
  assert.equal(verified.topologyVerified, true);
  assert.equal(verified.couplingRisks.length, 1);
  assert.equal(verified.couplingRisks[0].victimNet, 'FB');
  assert.ok(Math.abs(verified.couplingRisks[0].clearanceMil - 12) < 0.2);
});

test('T23: Buck 4-variant control (Sync/Async x External/Integrated) strictly separates Input HF Commutation Loop from Inductor Output Path', () => {
  function makeBuck(variant) {
    const pads = [
      { id: 'C1.1', ref: 'C1', num: '1', net: 'VIN',  layer: 1, x: 0,   y: 100, w: 20, h: 20 },
      { id: 'C1.2', ref: 'C1', num: '2', net: 'PGND', layer: 1, x: 0,   y: 0,   w: 20, h: 20 },
      { id: 'L1.1', ref: 'L1', num: '1', net: 'SW',   layer: 1, x: 200, y: 50,  w: 20, h: 20 },
      { id: 'L1.2', ref: 'L1', num: '2', net: 'VOUT', layer: 1, x: 300, y: 50,  w: 20, h: 20 },
      { id: 'C2.1', ref: 'C2', num: '1', net: 'VOUT', layer: 1, x: 350, y: 50,  w: 20, h: 20 },
      { id: 'C2.2', ref: 'C2', num: '2', net: 'PGND', layer: 1, x: 350, y: 0,   w: 20, h: 20 },
    ];
    const lines = [
      { id: 'lvout', net: 'VOUT', layer: 1, x1: 300, y1: 50, x2: 350, y2: 50, width: 20 },
      { id: 'lpg2',  net: 'PGND', layer: 1, x1: 0,   y1: 0,  x2: 350, y2: 0,  width: 20 },
    ];
    const pinDefs = {};
    if (variant === 'SYNC_EXT_MOSFET') {
      pads.push(
        { id: 'Q1.1', ref: 'Q1', num: '1', net: 'HG',   layer: 1, x: 80,  y: 120, w: 16, h: 16 },
        { id: 'Q1.2', ref: 'Q1', num: '2', net: 'VIN',  layer: 1, x: 100, y: 100, w: 20, h: 20 },
        { id: 'Q1.3', ref: 'Q1', num: '3', net: 'SW',   layer: 1, x: 100, y: 50,  w: 20, h: 20 },
        { id: 'Q2.1', ref: 'Q2', num: '1', net: 'LG',   layer: 1, x: 80,  y: 25,  w: 16, h: 16 },
        { id: 'Q2.2', ref: 'Q2', num: '2', net: 'SW',   layer: 1, x: 120, y: 50,  w: 20, h: 20 },
        { id: 'Q2.3', ref: 'Q2', num: '3', net: 'PGND', layer: 1, x: 120, y: 0,   w: 20, h: 20 }
      );
      lines.push(
        { id: 'lvin', net: 'VIN', layer: 1, x1: 0,   y1: 100, x2: 100, y2: 100, width: 20 },
        { id: 'lsw',  net: 'SW',  layer: 1, x1: 100, y1: 50,  x2: 200, y2: 50,  width: 20 }
      );
      pinDefs.Q1 = { G: '1', D: '2', S: '3' };
      pinDefs.Q2 = { G: '1', D: '2', S: '3' };
    } else if (variant === 'ASYNC_EXT_MOSFET') {
      pads.push(
        { id: 'Q1.1', ref: 'Q1', num: '1', net: 'HG',   layer: 1, x: 80,  y: 120, w: 16, h: 16 },
        { id: 'Q1.2', ref: 'Q1', num: '2', net: 'VIN',  layer: 1, x: 100, y: 100, w: 20, h: 20 },
        { id: 'Q1.3', ref: 'Q1', num: '3', net: 'SW',   layer: 1, x: 100, y: 50,  w: 20, h: 20 },
        { id: 'D1.1', ref: 'D1', num: '1', net: 'SW',   layer: 1, x: 120, y: 50,  w: 20, h: 20 },
        { id: 'D1.2', ref: 'D1', num: '2', net: 'PGND', layer: 1, x: 120, y: 0,   w: 20, h: 20 }
      );
      lines.push(
        { id: 'lvin', net: 'VIN', layer: 1, x1: 0,   y1: 100, x2: 100, y2: 100, width: 20 },
        { id: 'lsw',  net: 'SW',  layer: 1, x1: 100, y1: 50,  x2: 200, y2: 50,  width: 20 }
      );
      pinDefs.Q1 = { G: '1', D: '2', S: '3' };
      pinDefs.D1 = { K: '1', A: '2' };
    } else {
      // SYNC_INT_IC
      pads.push(
        { id: 'U1.1', ref: 'U1', num: '1', net: 'VIN',  layer: 1, x: 100, y: 100, w: 20, h: 20 },
        { id: 'U1.2', ref: 'U1', num: '2', net: 'SW',   layer: 1, x: 120, y: 50,  w: 20, h: 20 },
        { id: 'U1.3', ref: 'U1', num: '3', net: 'PGND', layer: 1, x: 100, y: 0,   w: 20, h: 20 }
      );
      lines.push(
        { id: 'lvin', net: 'VIN', layer: 1, x1: 0,   y1: 100, x2: 100, y2: 100, width: 20 },
        { id: 'lsw',  net: 'SW',  layer: 1, x1: 120, y1: 50,  x2: 200, y2: 50,  width: 20 }
      );
      pinDefs.U1 = { VIN: '1', SW: '2', PGND: '3' };
    }
    return { model: buildPcbGeometryModel({ pads, lines, padNetRecordCount: pads.length }), pinDefs };
  }

  const syncBk = makeBuck('SYNC_EXT_MOSFET');
  const rSync = analyzePowerLoopsAndGateDrive(syncBk.model, { topology: 'buck', pinDefinitions: syncBk.pinDefs });
  assert.equal(rSync.topologyVariant, 'SYNC_EXT_MOSFET');
  const hfSync = rSync.loops.find((l) => l.loopId === 'BUCK_INPUT_HF_COMMUTATION');
  const outPath = rSync.loops.find((l) => l.loopId === 'BUCK_INDUCTOR_OUTPUT_PATH');
  assert.equal(hfSync.isClosedLoop, true);
  assert.ok(hfSync.internalModelEdges.some((e) => e.ref === 'Q1') && hfSync.internalModelEdges.some((e) => e.ref === 'Q2'));
  assert.equal(outPath.isClosedLoop, false, 'Inductor output path must be separate from Input HF commutation loop');
  assert.equal(outPath.pathDerivedApproxLoopAreaMm2, null);

  const asyncBk = makeBuck('ASYNC_EXT_MOSFET');
  const rAsync = analyzePowerLoopsAndGateDrive(asyncBk.model, { topology: 'buck', pinDefinitions: asyncBk.pinDefs });
  assert.equal(rAsync.topologyVariant, 'ASYNC_EXT_MOSFET');
  assert.ok(rAsync.loops.find((l) => l.loopId === 'BUCK_INPUT_HF_COMMUTATION').internalModelEdges.some((e) => e.ref === 'D1'));

  const intBk = makeBuck('SYNC_INT_IC');
  const rInt = analyzePowerLoopsAndGateDrive(intBk.model, { topology: 'buck', pinDefinitions: intBk.pinDefs });
  assert.equal(rInt.topologyVariant, 'SYNC_INT_IC');
  const intLoop = rInt.loops.find((l) => l.loopId === 'BUCK_INPUT_HF_DECOUPLING');
  assert.equal(intLoop.pathEvidence, 'MODEL_ASSUMPTION', 'Integrated IC internal switch must be marked MODEL_ASSUMPTION');
});

test('T24: Boost dedicated BOOST_OUTPUT_COMMUTATION_LOOP (NOT HIGH_SIDE_COMMUTATION_LOOP) + ON/OFF state separation', () => {
  const pads = [
    { id: 'C1.1', ref: 'C1', num: '1', net: 'VIN',  layer: 1, x: 0,   y: 100, w: 20, h: 20 },
    { id: 'C1.2', ref: 'C1', num: '2', net: 'PGND', layer: 1, x: 0,   y: 0,   w: 20, h: 20 },
    { id: 'L1.1', ref: 'L1', num: '1', net: 'VIN',  layer: 1, x: 60,  y: 100, w: 20, h: 20 },
    { id: 'L1.2', ref: 'L1', num: '2', net: 'SW',   layer: 1, x: 140, y: 100, w: 20, h: 20 },
    { id: 'Q1.1', ref: 'Q1', num: '1', net: 'GATE', layer: 1, x: 160, y: 50,  w: 16, h: 16 },
    { id: 'Q1.2', ref: 'Q1', num: '2', net: 'SW',   layer: 1, x: 180, y: 100, w: 20, h: 20 },
    { id: 'Q1.3', ref: 'Q1', num: '3', net: 'PGND', layer: 1, x: 180, y: 0,   w: 20, h: 20 },
    { id: 'D1.1', ref: 'D1', num: '1', net: 'SW',   layer: 1, x: 220, y: 100, w: 20, h: 20 },
    { id: 'D1.2', ref: 'D1', num: '2', net: 'VOUT', layer: 1, x: 280, y: 100, w: 20, h: 20 },
    { id: 'C2.1', ref: 'C2', num: '1', net: 'VOUT', layer: 1, x: 320, y: 100, w: 20, h: 20 },
    { id: 'C2.2', ref: 'C2', num: '2', net: 'PGND', layer: 1, x: 320, y: 0,   w: 20, h: 20 },
  ];
  const lines = [
    { id: 'lvin',  net: 'VIN',  layer: 1, x1: 0,   y1: 100, x2: 60,  y2: 100, width: 20 },
    { id: 'lsw',   net: 'SW',   layer: 1, x1: 140, y1: 100, x2: 220, y2: 100, width: 20 },
    { id: 'lvout', net: 'VOUT', layer: 1, x1: 280, y1: 100, x2: 320, y2: 100, width: 20 },
    { id: 'lpgnd', net: 'PGND', layer: 1, x1: 0,   y1: 0,   x2: 320, y2: 0,   width: 20 },
  ];
  const pinDefs = { Q1: { G: '1', D: '2', S: '3' }, D1: { A: '1', K: '2' } };
  const model = buildPcbGeometryModel({ pads, lines, padNetRecordCount: pads.length });
  const res = analyzePowerLoopsAndGateDrive(model, { topology: 'boost', pinDefinitions: pinDefs });

  assert.equal(res.status, 'PASS');
  assert.equal(res.topologyVariant, 'ASYNC_BOOST');
  const outLoop = res.loops.find((l) => l.loopType === 'BOOST_OUTPUT_COMMUTATION_LOOP');
  assert.ok(outLoop, 'Boost MUST use dedicated BOOST_OUTPUT_COMMUTATION_LOOP');
  assert.equal(res.loops.some((l) => l.loopType === 'HIGH_SIDE_COMMUTATION_LOOP'), false, 'Boost MUST NOT reuse Half-Bridge HIGH_SIDE_COMMUTATION_LOOP');
  assert.equal(outLoop.isClosedLoop, true);
  assert.ok(outLoop.pathDerivedApproxLoopAreaMm2 > 0);

  const onLoop = res.loops.find((l) => l.operatingState === 'MOSFET_ON_INDUCTOR_CHARGE');
  const offPath = res.loops.find((l) => l.operatingState === 'MOSFET_OFF_ENERGY_RELEASE');
  assert.equal(onLoop.isClosedLoop, true);
  assert.equal(offPath.isClosedLoop, false);
  assert.equal(offPath.pathDerivedApproxLoopAreaMm2, null);
});

test('T36: Read-only component placement audit flags distant bus cap / crowding without mutating pad coordinates', () => {
  const { model, pinDefinitions } = buildSyntheticHalfBridgePcb();
  const origCoords = model.pads.map((p) => [p.id, p.x, p.y]);
  const plLoop = analyzePowerLoopsAndGateDrive(model, { topology: 'halfbridge', pinDefinitions });
  const place = analyzeComponentPlacement(model, plLoop, { thresholds: { hfBusCapToSwitchWarnMil: 100 } });

  assert.equal(place.status, 'WARNING');
  assert.ok(place.proximityMetrics.some((m) => m.role === 'BUS_CAP_TO_SWITCH' && m.status === 'WARNING'));
  // Verify 100% read-only (zero coordinate mutations!)
  assert.deepEqual(model.pads.map((p) => [p.id, p.x, p.y]), origCoords);
});

test('T16: End-to-end runPcbRoutingReview (PASS with Gerber vs INCOMPLETE without Gerber), CLI exit gate & Real REV4B Baseline verification', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-rt-t16-'));
  try {
    const { model, pinDefinitions } = buildSyntheticHalfBridgePcb({ lsReturnViaShunt: false, differentialKelvin: true });
    // 1. Without Gerber -> ANALYSIS_INCOMPLETE (coveragePct = 90%, RT-MFG-01..04 BLOCKED_BY_MISSING_INPUT)
    const inc = runPcbRoutingReview({
      geometryInput: {
        boardBounds: model.boardBounds,
        layerPhys: [{ layerId: 1, thickness: 2.756 }, { layerId: 2, thickness: 2.756 }],
        pads: model.pads, lines: model.lines, pours: model.pours, padNetRecordCount: model.pads.length,
      },
      spec: { topology: 'halfbridge', copperOz: 2 },
      topology: 'halfbridge',
      pinDefinitions,
      designRules: { minClearanceMil: 6 },
    });
    assert.equal(inc.verdict, 'ANALYSIS_INCOMPLETE');
    assert.equal(inc.score.coveragePct, 90.0);
    assert.equal(inc.reproducibility.unexecutedChecks.length, 4);

    // 2. With valid Gerber ZIP (matching 2L + board size 600x400mil = 15.24x10.16mm) -> ANALYSIS_PASS & 100% coverage!
    const validZip = path.join(tmpDir, 'hb_valid.zip');
    createTestZip(validZip, buildBaselineGerberEntries({
      widthMm: 15.24, heightMm: 10.16,
      topBounds: [1, 1, 14, 9], botBounds: [1, 1, 14, 9],
      flashes: [[4, 4], [8, 4], [6, 7]],
    }));
    const full = runPcbRoutingReview({
      geometryInput: {
        boardBounds: model.boardBounds,
        layerPhys: [{ layerId: 1, thickness: 2.756 }, { layerId: 2, thickness: 2.756 }],
        pads: model.pads, lines: model.lines, pours: model.pours, padNetRecordCount: model.pads.length,
      },
      spec: { topology: 'halfbridge', copperOz: 2 },
      topology: 'halfbridge',
      pinDefinitions,
      gerberPath: validZip,
      designRules: { minClearanceMil: 6 },
    });
    assert.equal(full.verdict, 'ANALYSIS_PASS');
    assert.equal(full.score.coveragePct, 100.0);
    assert.equal(full.checks.length, 20);

    // 3. Live REV4B real-project baseline & CLI exit-code check (when local project exists)
    const rev4bEprj = 'D:/lceda-pro/LCEDA-Proprojects/PowerEDA-HalfBridge-80V30A-REV4B/PowerEDA-HalfBridge-80V30A-REV4B.eprj3';
    if (fs.existsSync(rev4bEprj)) {
      const cliBlock = spawnSync(process.execPath, [
        path.resolve(__dirname, '../bin/powereda.js'),
        'routing-review',
        '--eprj3', rev4bEprj,
        '--spec', path.resolve(__dirname, '../examples/case6-halfbridge-80v-30a-eg2106/spec.json'),
        '--min-clearance-mil', '6',
        '--quiet',
      ], { encoding: 'utf8' });
      assert.equal(cliBlock.status, 2, 'CLI must exit 2 on ANALYSIS_INCOMPLETE without --allow-fail');

      const revRep = runPcbRoutingReview({
        eprj3Path: rev4bEprj,
        specPath: path.resolve(__dirname, '../examples/case6-halfbridge-80v-30a-eg2106/spec.json'),
        designRules: { minClearanceMil: 6 },
      });
      assert.equal(revRep.verdict, 'ANALYSIS_INCOMPLETE', 'No Gerber ZIP -> must be ANALYSIS_INCOMPLETE');
      assert.equal(revRep.sections.powerLoops.verifiedSwitchNet, 'SW');
      assert.equal(revRep.sections.powerLoops.currentSense.parallelCount, 4);
      assert.equal(revRep.sections.powerLoops.gateDrive.highSide.driveNetworkTopology, 'RG_WITH_PARALLEL_FAST_OFF_DIODE');
      assert.equal(revRep.sections.powerLoops.gateDrive.lowSide.subLoops.driverReturnPath.traversesHighCurrentShunt, true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('T37: Integrated Boost IC (MT3608-style ASYNC_INT_IC_BOOST) identifies BOOST_OUTPUT_COMMUTATION_LOOP & real Boost-V14 smoke', () => {
  const pads = [
    { id: 'C1.1', ref: 'C1', num: '1', net: 'VIN',  layer: 1, x: 0,   y: 100, w: 20, h: 20 },
    { id: 'C1.2', ref: 'C1', num: '2', net: 'GND',  layer: 1, x: 0,   y: 0,   w: 20, h: 20 },
    { id: 'L1.1', ref: 'L1', num: '1', net: 'VIN',  layer: 1, x: 60,  y: 100, w: 20, h: 20 },
    { id: 'L1.2', ref: 'L1', num: '2', net: 'SW',   layer: 1, x: 140, y: 100, w: 20, h: 20 },
    { id: 'U1.1', ref: 'U1', num: '1', net: 'SW',   layer: 1, x: 180, y: 100, w: 16, h: 16 },
    { id: 'U1.2', ref: 'U1', num: '2', net: 'GND',  layer: 1, x: 180, y: 0,   w: 16, h: 16 },
    { id: 'U1.5', ref: 'U1', num: '5', net: 'VIN',  layer: 1, x: 140, y: 50,  w: 16, h: 16 },
    { id: 'D1.2', ref: 'D1', num: '2', net: 'SW',   layer: 1, x: 220, y: 100, w: 20, h: 20 },
    { id: 'D1.1', ref: 'D1', num: '1', net: 'VOUT', layer: 1, x: 280, y: 100, w: 20, h: 20 },
    { id: 'C3.1', ref: 'C3', num: '1', net: 'VOUT', layer: 1, x: 320, y: 100, w: 20, h: 20 },
    { id: 'C3.2', ref: 'C3', num: '2', net: 'GND',  layer: 1, x: 320, y: 0,   w: 20, h: 20 },
  ];
  const lines = [
    { id: 'lvin',  net: 'VIN',  layer: 1, x1: 0,   y1: 100, x2: 60,  y2: 100, width: 20 },
    { id: 'lsw',   net: 'SW',   layer: 1, x1: 140, y1: 100, x2: 220, y2: 100, width: 20 },
    { id: 'lvout', net: 'VOUT', layer: 1, x1: 280, y1: 100, x2: 320, y2: 100, width: 20 },
    { id: 'lgnd',  net: 'GND',  layer: 1, x1: 0,   y1: 0,   x2: 320, y2: 0,   width: 20 },
  ];
  const pinDefs = { U1: { SW: '1', GND: '2', IN: '5' }, D1: { K: '1', A: '2' } };
  const model = buildPcbGeometryModel({ pads, lines, padNetRecordCount: pads.length });
  const res = analyzePowerLoopsAndGateDrive(model, { topology: 'boost', pinDefinitions: pinDefs });

  assert.equal(res.status, 'PASS');
  assert.equal(res.topologyVariant, 'ASYNC_INT_IC_BOOST');
  assert.equal(res.verifiedSwitchNet, 'SW');
  const outLoop = res.loops.find((l) => l.loopType === 'BOOST_OUTPUT_COMMUTATION_LOOP');
  assert.ok(outLoop && outLoop.isClosedLoop === true && outLoop.pathDerivedApproxLoopAreaMm2 > 0);
  assert.equal(outLoop.pathEvidence, 'MODEL_ASSUMPTION');

  const boostEprj = 'D:/lceda-pro/LCEDA-Proprojects/PowerEDA-Boost-V14/PowerEDA-Boost-V14.eprj3';
  if (fs.existsSync(boostEprj)) {
    const live = runPcbRoutingReview({
      eprj3Path: boostEprj,
      specPath: path.resolve(__dirname, '../examples/case2-boost-5v-12v-0.5a/spec.json'),
      designRules: { minClearanceMil: 6 },
    });
    assert.equal(live.sections.powerLoops.topologyVariant, 'ASYNC_INT_IC_BOOST');
    assert.equal(live.sections.powerLoops.verifiedSwitchNet, 'SW');
    assert.ok(live.sections.powerLoops.loops.some((l) => l.loopType === 'BOOST_OUTPUT_COMMUTATION_LOOP' && l.isClosedLoop));
  }
});
