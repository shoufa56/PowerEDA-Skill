'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  optimizePcbRouting,
  evaluateRoutingCost,
  validateOptimizationGuardrails,
} = require('../lib/pcb-optimizer');
const { calculatePowerDesign } = require('../lib/calc');
const { buildPowerPlacementPlan } = require('../lib/pcb/placer');
const { routePowerBoard } = require('../lib/pcb/grid-router');
const { buildPowerDrcRuleSpec } = require('../lib/pcb/rules');
const { findHvRouteViolations } = require('../lib/audit/hv-route-check');

function makeMiniBoard({ segments, vias = [], pads = null, copperLayers = 2 } = {}) {
  const defaultPads = pads || [
    { id: 'U1.1', ref: 'U1', num: '1', net: 'HO_DRV', layer: 1, x: 100, y: 200, w: 20, h: 20 },
    { id: 'R2.1', ref: 'R2', num: '1', net: 'HO_DRV', layer: 1, x: 300, y: 200, w: 20, h: 20 },
    { id: 'Q1.3', ref: 'Q1', num: '3', net: 'SW',     layer: 1, x: 100, y: 340, w: 24, h: 24 },
    { id: 'L1.1', ref: 'L1', num: '1', net: 'SW',     layer: 1, x: 300, y: 340, w: 24, h: 24 },
  ];
  return {
    board: { x0: 0, y0: 0, x1: 600, y1: 500 },
    pads: defaultPads,
    segments: segments || [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 40 },
    ],
    vias,
    failedConnections: [],
    copperLayers,
    copperOz: 1,
    planeNets: ['GND'],
  };
}

test('O-T1: Multi-objective cost J decreases on shorter traces & added return vias, and NEVER penalizes Ground Stitching Vias', () => {
  const detourBoard = makeMiniBoard({
    segments: [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 100, y2: 120, width: 14 },
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 120, x2: 300, y2: 120, width: 14 },
      { net: 'HO_DRV', layer: 1, x1: 300, y1: 120, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 40 },
    ],
  });
  const straightBoard = makeMiniBoard();
  const withGndVias = makeMiniBoard({
    vias: [
      { id: 'vg1', net: 'GND', x: 150, y: 100, dia: 24, drill: 12 },
      { id: 'vg2', net: 'GND', x: 250, y: 100, dia: 24, drill: 12 },
      { id: 'vg3', net: 'GND', x: 350, y: 100, dia: 24, drill: 12 },
    ],
  });

  const eDetour = evaluateRoutingCost(detourBoard);
  const eStraight = evaluateRoutingCost(straightBoard);
  const eGnd = evaluateRoutingCost(withGndVias);

  assert.ok(eStraight.totalCostJ < eDetour.totalCostJ, `Straight J (${eStraight.totalCostJ}) must be < detour J (${eDetour.totalCostJ})`);
  assert.equal(eGnd.breakdown.viaTerm, eStraight.breakdown.viaTerm, 'Ground Stitching Vias MUST NOT increase viaTerm');
  assert.equal(eGnd.metrics.groundStitchViaCount, 3);
});

test('O-T2: All 7 Hard Guardrails strictly REJECT unsafe or illegal optimization candidates', () => {
  const base = makeMiniBoard();
  const baseEval = evaluateRoutingCost(base);

  // 1. Open net / failedConnection -> GUARD_CONNECTIVITY
  const cOpen = { ...base, failedConnections: [{ net: 'HO_DRV' }] };
  const g1 = validateOptimizationGuardrails(base, cOpen, { beforeEval: baseEval, requireCostImprovement: false });
  assert.equal(g1.ok, false);
  assert.ok(g1.violations.some((v) => v.ruleId === 'GUARD_CONNECTIVITY'));

  // 2. HV clearance violation (HO_DRV routed 12mil from VBUS < 23mil!) -> GUARD_SHORT_AND_CLEARANCE
  const hvBase = makeMiniBoard({
    pads: [
      ...base.pads,
      { id: 'C1.1', ref: 'C1', num: '1', net: 'VBUS', layer: 1, x: 100, y: 80, w: 24, h: 24 },
      { id: 'Q1.2', ref: 'Q1', num: '2', net: 'VBUS', layer: 1, x: 300, y: 80, w: 24, h: 24 },
    ],
    segments: [
      ...base.segments,
      { net: 'VBUS', layer: 1, x1: 100, y1: 80, x2: 300, y2: 80, width: 40 },
    ],
  });
  const hvViolCand = {
    ...hvBase,
    segments: [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 100, y2: 118, width: 14 },
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 118, x2: 300, y2: 118, width: 14 }, // center dist to VBUS(y=80) = 38; edge gap = 38-20-7 = 11mil < 23mil!
      { net: 'HO_DRV', layer: 1, x1: 300, y1: 118, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 40 },
      { net: 'VBUS',   layer: 1, x1: 100, y1: 80,  x2: 300, y2: 80,  width: 40 },
    ],
  };
  const g2 = validateOptimizationGuardrails(hvBase, hvViolCand, { hvNets: ['VBUS', 'SW'], hvClearanceMil: 23, requireCostImprovement: false });
  assert.equal(g2.ok, false);
  assert.ok(g2.violations.some((v) => v.ruleId === 'GUARD_SHORT_AND_CLEARANCE'));

  // 3. Acute angle (<90°) -> GUARD_NO_ACUTE_OR_ODD_ANGLE
  const cAcute = {
    ...base,
    segments: [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 250, y2: 200, width: 14 },
      { net: 'HO_DRV', layer: 1, x1: 250, y1: 200, x2: 200, y2: 150, width: 14 }, // 45° acute hairpin!
      { net: 'HO_DRV', layer: 1, x1: 200, y1: 150, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 40 },
    ],
  };
  const g3 = validateOptimizationGuardrails(base, cAcute, { beforeEval: baseEval, requireCostImprovement: false });
  assert.equal(g3.ok, false);
  assert.ok(g3.violations.some((v) => v.ruleId === 'GUARD_NO_ACUTE_OR_ODD_ANGLE'));

  // 4. Shrinking trace width (SW 40mil -> 12mil) -> GUARD_TRACE_WIDTH_FLOOR
  const cThin = {
    ...base,
    segments: [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 12 },
    ],
  };
  const g4 = validateOptimizationGuardrails(base, cThin, { beforeEval: baseEval, requireCostImprovement: false });
  assert.equal(g4.ok, false);
  assert.ok(g4.violations.some((v) => v.ruleId === 'GUARD_TRACE_WIDTH_FLOOR'));

  // 5. Expanding SW copper area -> GUARD_SW_AREA_NO_EXPANSION
  const cBigSw = {
    ...base,
    segments: [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 80 },
    ],
  };
  const g5 = validateOptimizationGuardrails(base, cBigSw, { beforeEval: baseEval, requireCostImprovement: false });
  assert.equal(g5.ok, false);
  assert.ok(g5.violations.some((v) => v.ruleId === 'GUARD_SW_AREA_NO_EXPANSION'));

  // 6. Moving a component pad -> GUARD_NETLIST_AND_COMPONENT_IMMUTABLE
  const cMoved = { ...base, pads: base.pads.map((p, i) => (i === 0 ? { ...p, x: p.x + 20 } : p)) };
  const g6 = validateOptimizationGuardrails(base, cMoved, { beforeEval: baseEval, requireCostImprovement: false });
  assert.equal(g6.ok, false);
  assert.ok(g6.violations.some((v) => v.ruleId === 'GUARD_NETLIST_AND_COMPONENT_IMMUTABLE'));

  // 7. No cost improvement -> GUARD_STRICT_COST_IMPROVEMENT
  const g7 = validateOptimizationGuardrails(base, base, { beforeEval: baseEval, requireCostImprovement: true });
  assert.equal(g7.ok, false);
  assert.ok(g7.violations.some((v) => v.ruleId === 'GUARD_STRICT_COST_IMPROVEMENT'));
});

test('O-T3: via-eliminator removes provably redundant L1->L2->L1 bounce-back, and REFUSES when blocked by crossing L1 trace', () => {
  // 1. Unobstructed L1->L2->L1 bounce-back on HO_DRV (80mil jump) -> MUST be eliminated!
  const clearBounce = makeMiniBoard({
    segments: [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 160, y2: 200, width: 14 },
      { net: 'HO_DRV', layer: 2, x1: 160, y1: 200, x2: 240, y2: 200, width: 14 }, // redundant L2 jump!
      { net: 'HO_DRV', layer: 1, x1: 240, y1: 200, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 40 },
    ],
    vias: [
      { id: 'vA', net: 'HO_DRV', x: 160, y: 200, dia: 24, drill: 12 },
      { id: 'vB', net: 'HO_DRV', x: 240, y: 200, dia: 24, drill: 12 },
    ],
  });
  const optClear = optimizePcbRouting(clearBounce, { enableRipupReroute: false, enableReturnViaStitcher: false });
  assert.equal(optClear.ok, true);
  assert.equal(optClear.beforeEval.metrics.bounceBackCount, 1);
  assert.equal(optClear.afterEval.metrics.bounceBackCount, 0, 'Redundant L2 jump must be eliminated');
  assert.equal(optClear.optimizedState.vias.length, 0);
  assert.ok(optClear.comparison.costJ.delta < 0);

  // 2. Blocked by a crossing alien trace on L1 spanning y=50..300 at x=200 -> MUST NOT create a short!
  const blockedBounce = makeMiniBoard({
    pads: [
      ...makeMiniBoard().pads,
      { id: 'P1.1', ref: 'P1', num: '1', net: 'EN', layer: 1, x: 200, y: 50,  w: 16, h: 16 },
      { id: 'P2.1', ref: 'P2', num: '1', net: 'EN', layer: 1, x: 200, y: 300, w: 16, h: 16 },
    ],
    segments: [
      ...clearBounce.segments,
      { net: 'EN', layer: 1, x1: 200, y1: 50, x2: 200, y2: 300, width: 12 }, // blocks L1 straight across!
    ],
    vias: clearBounce.vias,
  });
  const optBlocked = optimizePcbRouting(blockedBounce, { enableRipupReroute: false, enableReturnViaStitcher: false });
  assert.equal(optBlocked.ok, true);
  assert.equal(optBlocked.afterEval.metrics.shortCount, 0, 'Blocked jump must NEVER introduce a short');
  assert.equal(optBlocked.afterEval.metrics.bounceBackCount, 1, 'Necessary crossing via jump must be preserved');
});

test('O-T4 & O-T5: ripup-reroute shortens U-detour cleanly & return-via-stitcher eliminates missingReturnVias', () => {
  // U-detour on HO_DRV + an isolated transition via on EN with no nearby GND via
  const board = makeMiniBoard({
    pads: [
      ...makeMiniBoard().pads,
      { id: 'E1.1', ref: 'E1', num: '1', net: 'EN', layer: 1, x: 420, y: 120, w: 16, h: 16 },
      { id: 'E2.1', ref: 'E2', num: '1', net: 'EN', layer: 2, x: 480, y: 120, w: 16, h: 16 },
    ],
    segments: [
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 200, x2: 100, y2: 100, width: 14 },
      { net: 'HO_DRV', layer: 1, x1: 100, y1: 100, x2: 300, y2: 100, width: 14 },
      { net: 'HO_DRV', layer: 1, x1: 300, y1: 100, x2: 300, y2: 200, width: 14 },
      { net: 'SW',     layer: 1, x1: 100, y1: 340, x2: 300, y2: 340, width: 40 },
      { net: 'EN',     layer: 1, x1: 420, y1: 120, x2: 450, y2: 120, width: 10 },
      { net: 'EN',     layer: 2, x1: 450, y1: 120, x2: 480, y2: 120, width: 10 },
    ],
    vias: [{ id: 'v_en', net: 'EN', x: 450, y: 120, dia: 24, drill: 12 }],
  });

  const opt = optimizePcbRouting(board, { hvNets: ['SW'], hvClearanceMil: 23 });
  assert.equal(opt.ok, true);
  assert.ok(opt.afterEval.metrics.perNetLength.HO_DRV < 250, `Expected HO_DRV shortened from 400 to ~200mil, got ${opt.afterEval.metrics.perNetLength.HO_DRV}`);
  assert.equal(opt.beforeEval.metrics.missingReturnViaCount, 1);
  assert.equal(opt.afterEval.metrics.missingReturnViaCount, 0, 'Return-via stitcher must eliminate missing return via');
  assert.equal(opt.afterEval.metrics.groundStitchViaCount, 1);
  assert.equal(opt.afterEval.metrics.acuteCount, 0);
  assert.equal(opt.afterEval.metrics.shortCount, 0);
});

test('O-T6: Real 80V/30A Half-Bridge REV4B fixture optimization reduces J, shortens critical nets, clears all 23 missing return vias, and keeps 0 HV (<23mil) violations', () => {
  const spec = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../examples/case6-halfbridge-80v-30a-eg2106/spec.json'), 'utf8'));
  const calc = calculatePowerDesign(spec);
  const plan = buildPowerPlacementPlan('halfbridge', calc);
  const fx = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/halfbridge-rev4b-pads.json'), 'utf8'));
  const tps = (plan.testPoints || []).filter((t) => t.autoRoute && t.net).map((t) => ({
    ref: t.id, num: '1', net: t.net, x: t.x, y: t.y, compX: t.x, compY: t.y, layer: 1, pad: ['ELLIPSE', t.diaMil || 56, t.diaMil || 56], rot: 0,
  }));
  const allPads = [...fx.pads, ...tps];
  const presentNets = [...new Set(fx.pads.map((p) => p.net).filter(Boolean))];
  const ruleSpec = buildPowerDrcRuleSpec('halfbridge', calc, presentNets);
  const mountingHoles = [...(plan.mountingHoles || []), ...(plan.fiducials || []).map((fm) => ({ id: fm.id, x: fm.x, y: fm.y, keepoutMil: (fm.diaMil || 40) / 2 + 28 }))];

  const routed = routePowerBoard({
    board: plan.board,
    pads: allPads,
    pcbConstraints: calc.pcbConstraints,
    ruleSpec,
    thermalViaZones: plan.thermalViaZones || [],
    emiKeepouts: [],
    mountingHoles,
    perimeterViaFence: plan.perimeterViaFence || null,
    planeNets: plan.planeNets || ['GND'],
  });

  const opt = optimizePcbRouting({
    board: plan.board,
    pads: allPads,
    segments: routed.segments,
    vias: routed.vias,
    failedConnections: routed.failedConnections,
    copperLayers: 4,
    copperOz: 2,
    planeNets: plan.planeNets,
    perimeterViaFence: plan.perimeterViaFence,
    mountingHoles,
  }, {
    spec,
    topology: 'halfbridge',
    hvNets: calc.pcbConstraints.hvNets || [],
    hvClearanceMil: 23,
    minWidthByNet: routed.metrics.standardizedWidthsMil || {},
    designRules: { minClearanceMil: 6 },
  });

  assert.equal(opt.ok, true);
  assert.equal(opt.rolledBack, false);
  assert.ok(opt.comparison.costJ.delta < -1000, `Expected significant J reduction, got ΔJ=${opt.comparison.costJ.delta}`);
  assert.ok(opt.comparison.metrics.totalTrackLengthMil.delta < -100, 'Total track length must strictly decrease');
  assert.equal(opt.afterEval.metrics.missingReturnViaCount, 0, 'All missing return vias must be covered');
  assert.equal(opt.afterEval.metrics.shortCount, 0);
  assert.equal(opt.afterEval.metrics.acuteCount, 0);
  assert.equal(opt.afterEval.metrics.oddAngleCount, 0);

  // Independent strict 23mil HV verification on optimized segments & vias!
  const hvViols = findHvRouteViolations({
    segments: opt.optimizedState.segments,
    vias: opt.optimizedState.vias,
    pads: allPads,
    hvNets: calc.pcbConstraints.hvNets || [],
    thresholdMil: 23,
  });
  assert.equal(hvViols.length, 0, `Optimized half-bridge must have 0 HV violations < 23mil: ${hvViols.map((v) => v.text).join('; ')}`);
});
