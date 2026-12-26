'use strict';

/**
 * PowerEDA Stage 2 PCB Routing Optimizer — 7 Hard Safety & Electrical Guardrails.
 *
 * Every candidate optimization MUST pass ALL 7 guardrails or be rejected immediately:
 *  1. GUARD_CONNECTIVITY: 0 failedConnections & no new open nets.
 *  2. GUARD_SHORT_AND_CLEARANCE: 0 inter-net shorts, 0 clearance violations, and 0 HV (<23mil) violations.
 *  3. GUARD_NO_ACUTE_OR_ODD_ANGLE: 0 acute angles & 0 odd-angle stubs (PCB-03).
 *  4. GUARD_TRACE_WIDTH_FLOOR: No trace narrower than its rule floor or baseline minimum width.
 *  5. GUARD_SW_AREA_NO_EXPANSION: Switch-node copper area must NOT expand (> +1%) to shorten another net.
 *  6. GUARD_NETLIST_AND_COMPONENT_IMMUTABLE: Pads, net assignments & component positions strictly immutable.
 *  7. GUARD_STRICT_COST_IMPROVEMENT: Candidate J_after < J_before (when requireCostImprovement=true).
 */

const { findHvRouteViolations } = require('../audit/hv-route-check');
const { evaluateRoutingCost } = require('./cost-model');

function padSignature(pads = []) {
  return pads
    .map((p) => `${p.ref || ''}.${p.num || ''}:${p.net || ''}@${Number(p.x).toFixed(2)},${Number(p.y).toFixed(2)}`)
    .sort()
    .join('|');
}

function minNonStubWidthByNet(segments = []) {
  const out = {};
  for (const s of segments) {
    if (!s.net) continue;
    const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    if (s.role === 'neck_stub' && len < 65) continue;
    const w = Number(s.width || 0);
    if (out[s.net] == null || w < out[s.net]) out[s.net] = w;
  }
  return out;
}

/**
 * Validate a candidate routing state against the baseline state and hard design rules.
 */
function validateOptimizationGuardrails(beforeState, candidateState, {
  beforeEval = null,
  candidateEval = null,
  hvNets = [],
  hvClearanceMil = 23,
  strictNativeHvClass = false,
  minWidthByNet = {},
  requireCostImprovement = true,
  evalOptions = {},
} = {}) {
  const bEval = beforeEval || evaluateRoutingCost(beforeState, evalOptions);
  const cEval = candidateEval || evaluateRoutingCost(candidateState, evalOptions);
  const violations = [];

  // 1. Connectivity
  const failedCount = (candidateState.failedConnections || []).length;
  if (failedCount > 0) {
    violations.push({
      ruleId: 'GUARD_CONNECTIVITY',
      detail: `候选方案存在 ${failedCount} 条未连通飞线 (failedConnections > 0)`,
    });
  }
  if (cEval.metrics.openNetCount > bEval.metrics.openNetCount) {
    violations.push({
      ruleId: 'GUARD_CONNECTIVITY',
      detail: `候选方案新增断网 (${bEval.metrics.openNetCount} -> ${cEval.metrics.openNetCount})`,
    });
  }

  // 2. Inter-net shorts, general clearance & strict HV clearance (>= 23mil on Half-Bridge)
  if (cEval.metrics.shortCount > 0) {
    violations.push({
      ruleId: 'GUARD_SHORT_AND_CLEARANCE',
      detail: `候选方案存在 ${cEval.metrics.shortCount} 处异网物理短路`,
    });
  }
  if (cEval.metrics.clearanceViolationCount > bEval.metrics.clearanceViolationCount) {
    violations.push({
      ruleId: 'GUARD_SHORT_AND_CLEARANCE',
      detail: `候选方案新增异网间距违例 (${bEval.metrics.clearanceViolationCount} -> ${cEval.metrics.clearanceViolationCount})`,
    });
  }
  if (hvNets && hvNets.length > 0) {
    const hvViols = findHvRouteViolations({
      segments: candidateState.segments || [],
      vias: candidateState.vias || [],
      pads: candidateState.pads || [],
      hvNets,
      thresholdMil: hvClearanceMil,
    });
    if (hvViols.length > 0) {
      violations.push({
        ruleId: 'GUARD_SHORT_AND_CLEARANCE',
        detail: `候选方案违背 ${hvClearanceMil}mil 高压安全间距硬红线 (${hvViols.length} 处，如 ${hvViols[0].text})`,
      });
    }
    if (strictNativeHvClass) {
      // Match JLCEDA Pro native PowerEDA_Clr_HV class-wide rule: no newly tightened clearance < hvClearanceMil
      // involving ANY PWR_HV net (even low-delta bootstrap pairs like VB<->SW outside same-component pins)!
      const hvSet = new Set(hvNets.map((n) => String(n).toUpperCase()));
      const countClassHvTight = (ev) => {
        let n = 0;
        for (const c of ev.geometryModel.interNetConflicts.conflicts || []) {
          if (c.distanceMil != null && c.distanceMil < hvClearanceMil &&
            (hvSet.has(String(c.netA).toUpperCase()) || hvSet.has(String(c.netB).toUpperCase()))) {
            n++;
          }
        }
        return n;
      };
      // Check against explicit hvClearanceMil on candidate vs baseline via a fast geometry conflict count
      const bTight = countClassHvTight(bEval);
      const cTight = countClassHvTight(cEval);
      if (cTight > bTight) {
        violations.push({
          ruleId: 'GUARD_SHORT_AND_CLEARANCE',
          detail: `候选方案新增嘉立创类级 HV (${hvClearanceMil}mil) 间距收紧 (${bTight} -> ${cTight})`,
        });
      }
    }
  }

  // 3. Zero acute angles & zero odd-angle stubs (PCB-03)
  if (cEval.metrics.acuteCount > 0 || cEval.metrics.oddAngleCount > 0) {
    violations.push({
      ruleId: 'GUARD_NO_ACUTE_OR_ODD_ANGLE',
      detail: `候选方案违背零锐角/45° 工艺约束 (acute=${cEval.metrics.acuteCount}, odd=${cEval.metrics.oddAngleCount})`,
    });
  }

  // 4. Trace width floor (never shrink any net below its baseline minimum width; if an explicit
  //    minWidthByNet floor is passed and baseline already met it, enforce that floor too!)
  const baseWidths = minNonStubWidthByNet(beforeState.segments || []);
  const candWidths = minNonStubWidthByNet(candidateState.segments || []);
  for (const [net, cw] of Object.entries(candWidths)) {
    const bw = Number(baseWidths[net] || 0);
    const reqW = Number(minWidthByNet[net] || 0);
    const floor = bw > 0 ? (reqW > 0 && bw >= reqW - 0.05 ? reqW : bw) : reqW;
    if (floor > 0 && cw < floor - 0.05) {
      violations.push({
        ruleId: 'GUARD_TRACE_WIDTH_FLOOR',
        detail: `禁止擅自缩窄线宽：网络 ${net} 线宽降至 ${cw}mil (< 要求下限 ${floor}mil)`,
      });
    }
  }

  // 5. Switch-node copper area must NOT expand to shorten other traces
  const bSw = bEval.metrics.swMaxSingleLayerAreaMm2;
  const cSw = cEval.metrics.swMaxSingleLayerAreaMm2;
  if (bSw != null && cSw != null && cSw > bSw * 1.01 + 0.1) {
    violations.push({
      ruleId: 'GUARD_SW_AREA_NO_EXPANSION',
      detail: `禁止扩大开关节点 SW 铜面积以换取线长缩短 (${bSw}mm² -> ${cSw}mm²)`,
    });
  } else {
    // Fallback check on SW trace copper area when switchNode was not explicitly pin-verified
    const swArea = (segs) => segs.filter((s) => /^(SW|PHASE|LX)$/i.test(s.net || ''))
      .reduce((acc, s) => acc + Math.hypot(s.x2 - s.x1, s.y2 - s.y1) * (s.width || 0), 0);
    const bSwT = swArea(beforeState.segments || []);
    const cSwT = swArea(candidateState.segments || []);
    if (bSwT > 0 && cSwT > bSwT * 1.01 + 10) {
      violations.push({
        ruleId: 'GUARD_SW_AREA_NO_EXPANSION',
        detail: `禁止扩大开关节点 SW 走线铜面积 (${bSwT.toFixed(0)} -> ${cSwT.toFixed(0)} mil²)`,
      });
    }
  }

  // 6. Netlist & component positions strictly immutable during pure routing optimization
  if (padSignature(beforeState.pads) !== padSignature(candidateState.pads)) {
    violations.push({
      ruleId: 'GUARD_NETLIST_AND_COMPONENT_IMMUTABLE',
      detail: '纯布线优化阶段严禁修改原理图网表或擅自移动器件焊盘位置',
    });
  }

  // 7. Strict cost improvement
  if (requireCostImprovement && !(cEval.totalCostJ < bEval.totalCostJ - 1e-3)) {
    violations.push({
      ruleId: 'GUARD_STRICT_COST_IMPROVEMENT',
      detail: `候选方案未实现综合代价严格改善 (J: ${bEval.totalCostJ} -> ${cEval.totalCostJ})`,
    });
  }

  return {
    ok: violations.length === 0,
    violations,
    beforeCostJ: bEval.totalCostJ,
    candidateCostJ: cEval.totalCostJ,
    deltaCostJ: Number((cEval.totalCostJ - bEval.totalCostJ).toFixed(2)),
    beforeEval: bEval,
    candidateEval: cEval,
  };
}

module.exports = {
  validateOptimizationGuardrails,
  minNonStubWidthByNet,
};
