'use strict';

/**
 * PowerEDA Stage 2 PCB Routing Optimizer — Dynamic Topology-Aware Multi-Objective Cost Model.
 *
 * Evaluates a routing state `{ board, pads, segments, vias, pours, ... }` using the exact
 * Stage 1/2 `lib/pcb-routing-review/` static geometry & topology analyzer:
 *
 *   J = w1 * L_weighted + w2 * N_via_weighted + w3 * A_loop + w4 * C_congestion + w5 * R_return
 *
 * Strictly enforces:
 *  - Dynamic weights per net category (power / switch / gate / sense / analog / diff / signal).
 *  - NEVER penalizes Ground Stitching Vias or Thermal Vias.
 *  - NEVER fabricates loop area for unidirectional (`isClosedLoop === false`) paths.
 */

const { buildPcbGeometryModel } = require('../pcb-routing-review/geometry-model');
const { analyzeRoutingQuality, DEFAULT_NET_CATEGORY_WEIGHTS } = require('../pcb-routing-review/routing-quality');
const { analyzeGroundAndReturnPaths } = require('../pcb-routing-review/ground-return-audit');
const { analyzePowerLoopsAndGateDrive } = require('../pcb-routing-review/power-loop-audit');
const { analyzeSwitchNode } = require('../pcb-routing-review/switch-node-audit');
const { analyzeRoutingAngles } = require('../pcb/grid-router');

const DEFAULT_COST_WEIGHTS = Object.freeze({
  w1_length: 1.0,
  w1_detourPenalty: 350.0,
  w2_signalVia: 45.0,
  w2_bounceBackVia: 220.0,
  w3_loopAreaMm2: 4.0,
  w3_loopLengthMil: 0.25,
  w4_occHotspot: 180.0,
  w4_pressureHotspot: 120.0,
  w5_missingReturnVia: 90.0,
  w5_swCouplingRisk: 200.0,
});

const GROUND_NETS = new Set(['GND', 'PGND', 'AGND', 'DGND', 'SGND']);

/**
 * Normalize a `grid-router.js` pad entry into `buildPcbGeometryModel` pad schema.
 */
function normalizeRouterPad(p, idx) {
  if (p.w != null && p.h != null && p.id != null) return p;
  let w = 40, h = 40, shape = 'RECT';
  if (Array.isArray(p.pad) && p.pad.length >= 3) {
    shape = String(p.pad[0] || 'RECT').toUpperCase();
    w = Number(p.pad[1]) || 40;
    h = Number(p.pad[2]) || 40;
  }
  return {
    id: p.id || `${p.ref || 'P'}.${p.num || idx}`,
    compId: p.compId || p.ref || null,
    ref: String(p.ref || ''),
    num: String(p.num || '1'),
    net: String(p.net || '').trim(),
    layer: Number(p.layer ?? 1),
    x: Number(p.x),
    y: Number(p.y),
    w,
    h,
    angle: Number(p.rot ?? p.angle ?? 0),
    shape,
    holeType: p.holeType || (Number(p.layer) === 12 ? 'PTH' : null),
    plated: p.plated !== undefined ? p.plated : (Number(p.layer) === 12 ? true : undefined),
  };
}

/**
 * Convert an in-memory routing state `{ board, pads, segments, vias, pours, ... }` into a full
 * `buildPcbGeometryModel` instance for exact static evaluation.
 */
function buildGeometryModelFromRouteState(state, options = {}) {
  const board = state.board || {};
  const boardBounds = board.x0 != null
    ? { x0: board.x0, y0: board.y0, x1: board.x1, y1: board.y1 }
    : (board.w && board.h ? { x0: 0, y0: 0, x1: board.w, y1: board.h } : null);

  const pads = (state.pads || []).map(normalizeRouterPad);
  const lines = (state.segments || []).map((s, idx) => ({
    id: s.id || `seg_${idx}`,
    net: String(s.net || '').trim(),
    layer: Number(s.layer ?? 1),
    x1: Number(s.x1),
    y1: Number(s.y1),
    x2: Number(s.x2),
    y2: Number(s.y2),
    width: Number(s.width ?? 10),
  }));
  const vias = (state.vias || []).map((v, idx) => ({
    id: v.id || `via_${idx}`,
    net: String(v.net || '').trim(),
    x: Number(v.x),
    y: Number(v.y),
    dia: Number(v.dia ?? v.outerMil ?? 24),
    drill: Number(v.drill ?? v.drillMil ?? 12),
    viaType: v.viaType || 'NORMAL',
    startLayerId: v.startLayerId ?? null,
    endLayerId: v.endLayerId ?? null,
    plated: v.plated !== undefined ? v.plated : true,
  }));

  const layerPhys = state.layerPhys || (
    (state.copperLayers || 2) >= 4
      ? [
          { layerId: 1, zIndex: 0, thickness: (state.copperOz || 2) * 1.378 },
          { layerId: 15, zIndex: 1, thickness: 1.378 },
          { layerId: 16, zIndex: 2, thickness: 1.378 },
          { layerId: 2, zIndex: 3, thickness: (state.copperOz || 2) * 1.378 },
        ]
      : [
          { layerId: 1, zIndex: 0, thickness: (state.copperOz || 1) * 1.378 },
          { layerId: 2, zIndex: 1, thickness: (state.copperOz || 1) * 1.378 },
        ]
  );

  // If no explicit pours are provided in offline route state, synthesize the declared reference ground planes
  // so ground return-via & plane presence checks accurately reflect the real board stackup!
  let pours = state.pours || [];
  if (!pours.length && boardBounds) {
    const planeNets = state.planeNets || ['GND'];
    const gndLayer = (state.copperLayers || 2) >= 4 ? 15 : 2;
    const splitX = state.perimeterViaFence?.splitNetAtX ?? null;
    if (planeNets.length >= 2 && splitX != null) {
      pours = [
        {
          id: 'synth_plane_left',
          net: planeNets[0],
          layer: gndLayer,
          hasRealPouredFill: true,
          fills: [{ rings: [[[boardBounds.x0, boardBounds.y0], [splitX - 20, boardBounds.y0], [splitX - 20, boardBounds.y1], [boardBounds.x0, boardBounds.y1]]] }],
          bbox: { x0: boardBounds.x0, y0: boardBounds.y0, x1: splitX - 20, y1: boardBounds.y1 },
        },
        {
          id: 'synth_plane_right',
          net: planeNets[1],
          layer: gndLayer,
          hasRealPouredFill: true,
          fills: [{ rings: [[[splitX + 20, boardBounds.y0], [boardBounds.x1, boardBounds.y0], [boardBounds.x1, boardBounds.y1], [splitX + 20, boardBounds.y1]]] }],
          bbox: { x0: splitX + 20, y0: boardBounds.y0, x1: boardBounds.x1, y1: boardBounds.y1 },
        },
      ];
    } else {
      pours = [{
        id: 'synth_plane_gnd',
        net: planeNets[0] || 'GND',
        layer: gndLayer,
        hasRealPouredFill: true,
        fills: [{ rings: [[[boardBounds.x0, boardBounds.y0], [boardBounds.x1, boardBounds.y0], [boardBounds.x1, boardBounds.y1], [boardBounds.x0, boardBounds.y1]]] }],
        bbox: { ...boardBounds },
      }];
    }
  }

  return buildPcbGeometryModel({
    boardBounds,
    layerPhys,
    pads,
    lines,
    arcs: state.arcs || [],
    vias,
    pours,
    padNetRecordCount: pads.filter((p) => p.net).length,
  }, {
    designRules: options.designRules || { minClearanceMil: 6 },
    skipPoursInInterCheck: true, // Offline route state uses synthetic plane outlines; exact inter-net checks run on tracks/vias/pads
  });
}

/**
 * Evaluate the full Multi-Objective Cost J and detailed metrics for a routing state.
 */
function evaluateRoutingCost(state, options = {}) {
  const weights = { ...DEFAULT_COST_WEIGHTS, ...(options.weights || {}) };
  const netWeights = { ...DEFAULT_NET_CATEGORY_WEIGHTS, ...(options.netWeights || {}) };
  const designRules = options.designRules || { minClearanceMil: 6 };
  const skipCongestion = Boolean(options.skipCongestion);

  const geometryModel = options.geometryModel || buildGeometryModelFromRouteState(state, { designRules });
  const rq = analyzeRoutingQuality(geometryModel, {
    spec: options.spec || null,
    designRules,
    minClearanceMil: designRules.minClearanceMil ?? 6,
    congestionConfig: skipCongestion ? { cellSizeMil: 2000 } : (options.congestionConfig || {}),
  });
  const groundAudit = analyzeGroundAndReturnPaths(geometryModel, options.groundConfig || {});
  const angleQuality = analyzeRoutingAngles(state.segments || []);

  let powerLoops = null;
  let switchNode = null;
  if (options.pinDefinitions || (options.esch2Paths && options.esch2Paths.length)) {
    powerLoops = analyzePowerLoopsAndGateDrive(geometryModel, {
      topology: options.topology || options.spec?.topology || null,
      esch2Paths: options.esch2Paths || [],
      pinDefinitions: options.pinDefinitions || null,
    });
    switchNode = analyzeSwitchNode(geometryModel, {
      verifiedSwitchNet: powerLoops.verifiedSwitchNet || null,
    });
  }

  // 1. Weighted trace length + detour excess penalty (w1 * L_n)
  let lengthTerm = 0;
  let maxDetourRatio = 1.0;
  const perNetLength = {};
  for (const nm of rq.perNetMetrics) {
    perNetLength[nm.net] = nm.lengthMil;
    if (GROUND_NETS.has(nm.net.toUpperCase())) continue;
    const alpha = netWeights[nm.category] ?? 1.0;
    lengthTerm += weights.w1_length * alpha * nm.lengthMil;
    if (nm.detourRatio != null) {
      if (nm.detourRatio > maxDetourRatio) maxDetourRatio = nm.detourRatio;
      const thresh = ['high_current_power', 'switch_node', 'gate_drive', 'current_sense'].includes(nm.category) ? 1.35 : 1.50;
      if (nm.detourRatio > thresh) {
        lengthTerm += alpha * weights.w1_detourPenalty * (nm.detourRatio - thresh);
      }
    }
  }

  // 2. Non-ground/non-thermal vias + bounce-back transition penalty (w2 * N_v)
  const vc = rq.viaSummary.countsByClass;
  const penalizedViaCount = (vc['Signal Via'] || 0) + (vc['Power Via'] || 0) + (vc['Unclassified Via'] || 0);
  const bounceBackCount = rq.viaSummary.potentiallyUnnecessaryTransitions.length;
  const viaTerm = weights.w2_signalVia * penalizedViaCount + weights.w2_bounceBackVia * bounceBackCount;

  // 3. Closed power loop area & length (w3 * A_loop — strictly ONLY verified closed loops!)
  let loopTerm = 0;
  let closedLoopLengthSumMil = 0;
  let closedLoopAreaSumMm2 = 0;
  if (powerLoops?.loops?.length) {
    for (const l of powerLoops.loops) {
      if (!l.isClosedLoop) continue;
      closedLoopLengthSumMil += l.pcbCopperLengthMil || 0;
      if (l.pathDerivedApproxLoopAreaMm2 != null) {
        closedLoopAreaSumMm2 += l.pathDerivedApproxLoopAreaMm2;
        loopTerm += weights.w3_loopAreaMm2 * l.pathDerivedApproxLoopAreaMm2;
      }
      loopTerm += weights.w3_loopLengthMil * (l.pcbCopperLengthMil || 0);
    }
  }

  // 4. Congestion term (w4 * C_cong)
  const occHotspots = rq.congestion?.occupancy?.hotspots?.length || 0;
  const prsHotspots = rq.congestion?.routingPressure?.hotspots?.length || 0;
  const congestionTerm = weights.w4_occHotspot * occHotspots + weights.w4_pressureHotspot * prsHotspots;

  // 5. Return path & sensitive SW coupling term (w5 * R_return)
  const missingReturnViaCount = groundAudit.returnViaCheck.missingReturnViaCount || 0;
  const swCouplingRiskCount = switchNode?.couplingRisks?.length || 0;
  const returnTerm = weights.w5_missingReturnVia * missingReturnViaCount + weights.w5_swCouplingRisk * swCouplingRiskCount;

  const totalCostJ = Number((lengthTerm + viaTerm + loopTerm + congestionTerm + returnTerm).toFixed(2));

  return {
    totalCostJ,
    weightsUsed: weights,
    breakdown: {
      lengthTerm: Number(lengthTerm.toFixed(2)),
      viaTerm: Number(viaTerm.toFixed(2)),
      loopTerm: Number(loopTerm.toFixed(2)),
      congestionTerm: Number(congestionTerm.toFixed(2)),
      returnTerm: Number(returnTerm.toFixed(2)),
    },
    metrics: {
      totalTrackLengthMil: rq.totalTrackLengthMil,
      maxDetourRatio: Number(maxDetourRatio.toFixed(3)),
      totalVias: rq.viaSummary.totalVias,
      penalizedViaCount,
      groundStitchViaCount: vc['Ground Stitching Via'] || 0,
      thermalViaCount: vc['Thermal Via'] || 0,
      bounceBackCount,
      missingReturnViaCount,
      occHotspots,
      prsHotspots,
      closedLoopLengthSumMil: Number(closedLoopLengthSumMil.toFixed(2)),
      closedLoopAreaSumMm2: Number(closedLoopAreaSumMm2.toFixed(2)),
      swMaxSingleLayerAreaMm2: switchNode?.maxSingleLayerAreaMm2 ?? null,
      swCouplingRiskCount,
      openNetCount: geometryModel.sameNetConnectivity.brokenNets.length,
      shortCount: geometryModel.interNetConflicts.shortCount,
      clearanceViolationCount: geometryModel.interNetConflicts.clearanceViolationCount,
      acuteCount: angleQuality.totalAcuteCount,
      oddAngleCount: angleQuality.oddAngleCount,
      perNetLength,
    },
    geometryModel,
    routingQuality: rq,
    groundAudit,
    powerLoops,
    switchNode,
  };
}

module.exports = {
  DEFAULT_COST_WEIGHTS,
  normalizeRouterPad,
  buildGeometryModelFromRouteState,
  evaluateRoutingCost,
};
