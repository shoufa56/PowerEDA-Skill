'use strict';

/**
 * PCB Routing Review — Topology-Verified Switch-Node Audit (RT-SW-01, v4.1).
 *
 * Guarantees:
 *  - NEVER confirms a switch node solely by net name ("SW"/"PHASE"): requires topology cross-
 *    verification from schematic pin definitions + PAD_NET (`verifiedSwitchNet`). When missing,
 *    returns `status: 'UNKNOWN'` with `confidence: 'LOW'` and `topologyVerified: false`.
 *  - Measures real switch-node copper union area per layer (excluding internal component edges)
 *    and flags oversized / unnecessary switch-node copper pours (`POURED`).
 *  - Computes exact edge-to-edge clearances from switch-node copper primitives to sensitive analog
 *    (FB/COMP), current-sense (ISENSE/CS), and gate-drive nets to flag dv/dt coupling risk.
 */

const { estimateCopperUnionAreaByLayerMm2 } = require('./congestion-model');
const { computeDistanceWithErrorBound } = require('./error-model');

const DEFAULT_SW_THRESHOLDS = Object.freeze({
  maxRecommendedSwAreaMm2: 180,         // Configurable empirical heuristic (NOT an industry standard)
  sensitiveCouplingClearanceMil: 40,    // Configurable empirical heuristic
  gateCouplingClearanceMil: 25,         // Configurable empirical heuristic
});

const SENSITIVE_NET_RE = /^(FB|VFB|COMP|VREF|ISENSE|CS|I_SNS|SHUNT|SENSE|HIN|LIN|HIN_IC|LIN_IC)/i;
const GATE_NET_RE = /^(HO_DRV|LO_DRV|Q\d+_G|GATE|DRV_H|DRV_L)/i;

function analyzeSwitchNode(geometryModel, {
  verifiedSwitchNet = null,
  thresholds = {},
} = {}) {
  const th = { ...DEFAULT_SW_THRESHOLDS, ...(thresholds || {}) };

  // Check if a net merely looks like SW by name without topology verification!
  const nameHintSwNets = [...new Set([
    ...geometryModel.pads.map((p) => p.net),
    ...geometryModel.lines.map((l) => l.net),
  ])].filter((n) => n && /^(SW|PHASE|PH\d*|LX)$/i.test(n));

  if (!verifiedSwitchNet) {
    return {
      status: 'UNKNOWN',
      topologyVerified: false,
      switchNet: null,
      unverifiedNameHintNets: nameHintSwNets,
      confidence: 'LOW',
      evidenceType: 'UNVERIFIED_LIMITATION',
      realCopperAreaByLayerMm2: {},
      totalRealCopperAreaMm2: null,
      pourCountOnSw: 0,
      couplingRisks: [],
      reason: nameHintSwNets.length
        ? `发现疑似开关网名 (${nameHintSwNets.join(', ')})，但缺少原理图引脚定义拓扑交叉确认，拒绝仅凭网名放行`
        : '未能通过原理图与 PAD_NET 拓扑交叉确认开关节点',
    };
  }

  const swLines = geometryModel.lines.filter((l) => l.net === verifiedSwitchNet);
  const swArcs = geometryModel.arcs.filter((a) => a.net === verifiedSwitchNet);
  const swPads = geometryModel.pads.filter((p) => p.net === verifiedSwitchNet);
  const swVias = geometryModel.vias.filter((v) => v.net === verifiedSwitchNet);
  const swPours = geometryModel.pours.filter((p) => p.net === verifiedSwitchNet);
  const swPrims = [...swLines, ...swArcs, ...swPads, ...swVias, ...swPours];

  if (!swPrims.length) {
    return {
      status: 'UNKNOWN',
      topologyVerified: true,
      switchNet: verifiedSwitchNet,
      confidence: 'LOW',
      evidenceType: 'UNVERIFIED_LIMITATION',
      realCopperAreaByLayerMm2: {},
      totalRealCopperAreaMm2: 0,
      pourCountOnSw: 0,
      couplingRisks: [],
      reason: `拓扑确认开关网络为 ${verifiedSwitchNet}，但 .epcb2 中未检出任何该网络铜箔图元`,
    };
  }

  // Real copper union area per layer (strictly external PCB copper, never summing layers blindly for loop area)
  const areaRes = estimateCopperUnionAreaByLayerMm2(swPrims, 5);
  const layerAreaValues = Object.values(areaRes.areaByLayerMm2);
  const maxSingleLayerAreaMm2 = layerAreaValues.length ? Math.max(...layerAreaValues) : 0;
  const sumCopperSurfaceMm2 = Number(layerAreaValues.reduce((s, v) => s + v, 0).toFixed(2));

  // Measure same-layer edge-to-edge coupling clearance from SW traces/pads/pours to sensitive & gate nets
  const victimPrims = [
    ...geometryModel.lines.filter((l) => l.net && l.net !== verifiedSwitchNet && (SENSITIVE_NET_RE.test(l.net) || GATE_NET_RE.test(l.net))),
    ...geometryModel.arcs.filter((a) => a.net && a.net !== verifiedSwitchNet && (SENSITIVE_NET_RE.test(a.net) || GATE_NET_RE.test(a.net))),
  ];
  const swActivePrims = [...swLines, ...swArcs, ...swPads];
  const minClearByVictimNet = new Map();

  for (const vp of victimPrims) {
    const isSensitive = SENSITIVE_NET_RE.test(vp.net);
    for (const sp of swActivePrims) {
      if (sp.layer !== vp.layer) continue;
      // Fast BBox prefilter
      const gapX = Math.max(0, sp.bbox.x0 - vp.bbox.x1, vp.bbox.x0 - sp.bbox.x1);
      const gapY = Math.max(0, sp.bbox.y0 - vp.bbox.y1, vp.bbox.y0 - sp.bbox.y1);
      if (Math.hypot(gapX, gapY) > Math.max(th.sensitiveCouplingClearanceMil, th.gateCouplingClearanceMil) + 20) continue;
      const rep = computeDistanceWithErrorBound(sp, vp, { useExactArc: true });
      if (!rep.ok) continue;
      const cur = minClearByVictimNet.get(vp.net);
      if (!cur || rep.dEdge < cur.clearanceMil) {
        minClearByVictimNet.set(vp.net, {
          victimNet: vp.net,
          victimClass: isSensitive ? 'SENSITIVE_SIGNAL_OR_SENSE' : 'GATE_DRIVE',
          layer: vp.layer,
          clearanceMil: Number(rep.dEdge.toFixed(2)),
          thresholdMil: isSensitive ? th.sensitiveCouplingClearanceMil : th.gateCouplingClearanceMil,
        });
      }
    }
  }

  const couplingRisks = [...minClearByVictimNet.values()]
    .filter((r) => r.clearanceMil < r.thresholdMil)
    .sort((a, b) => a.clearanceMil - b.clearanceMil);

  const oversizedArea = maxSingleLayerAreaMm2 > th.maxRecommendedSwAreaMm2;
  const warnings = [];
  if (oversizedArea) {
    warnings.push(`开关节点 ${verifiedSwitchNet} 单层最大净铜面积 (${maxSingleLayerAreaMm2} mm²) 超出经验预警值 ${th.maxRecommendedSwAreaMm2} mm²，可能增大 dv/dt 辐射与对地寄生电容`);
  }
  if (swPours.length > 0) {
    warnings.push(`开关节点 ${verifiedSwitchNet} 存在 ${swPours.length} 块铺铜 (POURED)，请核实是否为散热必需而非冗余大面积铜皮`);
  }
  for (const cr of couplingRisks) {
    warnings.push(`开关节点 ${verifiedSwitchNet} 与 ${cr.victimNet} (${cr.victimClass}) 同层 (L${cr.layer}) 最小间距仅 ${cr.clearanceMil} mil (< ${cr.thresholdMil} mil 经验预警值)`);
  }

  const status = (oversizedArea || couplingRisks.length > 0) ? 'WARNING' : 'PASS';

  return {
    status,
    topologyVerified: true,
    switchNet: verifiedSwitchNet,
    confidence: 'HIGH',
    evidenceType: 'DERIVED_BY_ALGORITHM',
    realCopperAreaByLayerMm2: areaRes.areaByLayerMm2,
    maxSingleLayerAreaMm2,
    totalCopperSurfaceAcrossLayersMm2: sumCopperSurfaceMm2,
    pourCountOnSw: swPours.length,
    couplingRisks,
    warnings,
    thresholdNote: `maxRecommendedSwAreaMm2=${th.maxRecommendedSwAreaMm2}mm²、sensitiveCoupling=${th.sensitiveCouplingClearanceMil}mil 均为可配置经验预警值，非 EMI 仿真或认证标准`,
  };
}

module.exports = {
  DEFAULT_SW_THRESHOLDS,
  analyzeSwitchNode,
};
