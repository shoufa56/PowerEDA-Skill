'use strict';

/**
 * Operator 1: Bounce-Back Via Eliminator (`RT-VIA-02`).
 *
 * Targets `potentially_unnecessary_via_transition` pairs `(viaA, viaB)` on non-ground nets
 * (short L1 -> L2 -> L1 jumps). Attempts to replace the bottom-layer jump + both vias with
 * a clean 45° / orthogonal same-layer L1 path.
 *
 * Strictly guarded: ONLY accepts when `validateOptimizationGuardrails` confirms 0 shorts,
 * 0 HV (<23mil) violations, 0 acute/odd angles, 0 open nets, and strict ΔJ < 0!
 */

const { isCleanAngle } = require('../../pcb/grid-router');
const { validateOptimizationGuardrails } = require('../guardrails');

function ptEq(ax, ay, bx, by, eps = 1.5) {
  return Math.hypot(ax - bx, ay - by) <= eps;
}

/**
 * Generate clean 45° / orthogonal L1 replacement polylines between (x1, y1) and (x2, y2).
 */
function buildCleanSameLayerCandidates(x1, y1, x2, y2) {
  const cands = [];
  const dx = x2 - x1;
  const dy = y2 - y1;
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);

  // 1. Direct straight or 45° line
  if (isCleanAngle(x1, y1, x2, y2, 0.5)) {
    cands.push([[x1, y1], [x2, y2]]);
  }
  // 2. 45° chamfered H-45 / V-45 doglegs
  if (adx > 2 && ady > 2) {
    const diag = Math.min(adx, ady);
    const sx = Math.sign(dx), sy = Math.sign(dy);
    cands.push([[x1, y1], [x1 + sx * diag, y1 + sy * diag], [x2, y2]]);
    cands.push([[x1, y1], [x2 - sx * diag, y2 - sy * diag], [x2, y2]]);
    // 3. Clean 90° L-bends (if needed)
    cands.push([[x1, y1], [x2, y1], [x2, y2]]);
    cands.push([[x1, y1], [x1, y2], [x2, y2]]);
  }
  // 4. Parallel detour bypasses (+/- 30, 55, 80 mil perpendicular to chord) for obstacle avoidance
  if (adx >= ady) {
    for (const off of [30, -30, 55, -55, 80, -80]) {
      const m = Math.abs(off);
      if (adx >= 2 * m + 4) {
        const sx = Math.sign(dx) || 1;
        cands.push([[x1, y1], [x1 + sx * m, y1 + off], [x2 - sx * m, y1 + off], [x2, y2]]);
      } else {
        cands.push([[x1, y1], [x1, y1 + off], [x2, y1 + off], [x2, y2]]);
      }
    }
  } else {
    for (const off of [30, -30, 55, -55, 80, -80]) {
      const m = Math.abs(off);
      if (ady >= 2 * m + 4) {
        const sy = Math.sign(dy) || 1;
        cands.push([[x1, y1], [x1 + off, y1 + sy * m], [x1 + off, y2 - sy * m], [x2, y2]]);
      } else {
        cands.push([[x1, y1], [x1 + off, y1], [x1 + off, y2], [x2, y2]]);
      }
    }
  }
  return cands;
}

function polylineToSegments(pts, net, layer, width, role = 'opt_via_elim') {
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
    if (Math.hypot(x2 - x1, y2 - y1) < 0.5) continue;
    segs.push({ net, layer, x1: Number(x1.toFixed(2)), y1: Number(y1.toFixed(2)), x2: Number(x2.toFixed(2)), y2: Number(y2.toFixed(2)), width, role });
  }
  return segs;
}

/**
 * Find the contiguous chain of `jumpLayer` segments connecting viaA to viaB on `net`.
 */
function findJumpChainIndices(segments, net, jumpLayer, viaA, viaB) {
  const layerSegs = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (s.net === net && s.layer === jumpLayer) layerSegs.push({ idx: i, s });
  }
  if (!layerSegs.length) return null;

  // BFS from viaA to viaB along jumpLayer segments
  const visited = new Set();
  const queue = [];
  for (const item of layerSegs) {
    if (ptEq(item.s.x1, item.s.y1, viaA.x, viaA.y)) {
      queue.push({ curX: item.s.x2, curY: item.s.y2, idxs: [item.idx] });
      visited.add(item.idx);
    } else if (ptEq(item.s.x2, item.s.y2, viaA.x, viaA.y)) {
      queue.push({ curX: item.s.x1, curY: item.s.y1, idxs: [item.idx] });
      visited.add(item.idx);
    }
  }

  while (queue.length) {
    const cur = queue.shift();
    if (ptEq(cur.curX, cur.curY, viaB.x, viaB.y)) return cur.idxs;
    for (const item of layerSegs) {
      if (visited.has(item.idx)) continue;
      if (ptEq(item.s.x1, item.s.y1, cur.curX, cur.curY)) {
        visited.add(item.idx);
        queue.push({ curX: item.s.x2, curY: item.s.y2, idxs: [...cur.idxs, item.idx] });
      } else if (ptEq(item.s.x2, item.s.y2, cur.curX, cur.curY)) {
        visited.add(item.idx);
        queue.push({ curX: item.s.x1, curY: item.s.y1, idxs: [...cur.idxs, item.idx] });
      }
    }
  }
  return null;
}

function runViaEliminator(state, currentEval, guardrailCtx = {}) {
  const transitions = currentEval.routingQuality?.viaSummary?.potentiallyUnnecessaryTransitions || [];
  let curState = state;
  let curEval = currentEval;
  const moves = [];

  for (const tr of transitions) {
    const viaA = (curState.vias || []).find((v) => (v.id || '') === tr.viaA) ||
      curEval.geometryModel.vias.find((v) => v.id === tr.viaA);
    const viaB = (curState.vias || []).find((v) => (v.id || '') === tr.viaB) ||
      curEval.geometryModel.vias.find((v) => v.id === tr.viaB);
    if (!viaA || !viaB) continue;

    // Identify target main layer (prefer Layer 1) and jump layer (Layer 2)
    const targetLayer = tr.layers.includes(1) ? 1 : tr.layers[0];
    const jumpLayer = tr.layers.find((l) => l !== targetLayer);
    if (jumpLayer == null) continue;

    const jumpIdxs = findJumpChainIndices(curState.segments, tr.net, jumpLayer, viaA, viaB);
    if (!jumpIdxs || !jumpIdxs.length) {
      moves.push({
        operator: 'via-eliminator',
        target: `${tr.net}(${tr.viaA}/${tr.viaB})`,
        accepted: false,
        reason: '未找到独立 L2 往返桥接段（可能存在分支连接，保守跳过）',
      });
      continue;
    }

    const jumpSet = new Set(jumpIdxs);
    const width = Math.max(...jumpIdxs.map((idx) => curState.segments[idx].width || 10));
    const baseSegs = curState.segments.filter((_, idx) => !jumpSet.has(idx));
    const baseVias = curState.vias.filter((v) => !ptEq(v.x, v.y, viaA.x, viaA.y, 1.0) && !ptEq(v.x, v.y, viaB.x, viaB.y, 1.0));

    const cands = buildCleanSameLayerCandidates(viaA.x, viaA.y, viaB.x, viaB.y);
    let acceptedCand = null;
    let lastRejectReason = '无满足全部安全护栏的同层替代路径';

    for (const pts of cands) {
      const replSegs = polylineToSegments(pts, tr.net, targetLayer, width);
      if (!replSegs.length) continue;
      const candState = {
        ...curState,
        segments: [...baseSegs, ...replSegs],
        vias: baseVias,
      };
      const check = validateOptimizationGuardrails(curState, candState, {
        ...guardrailCtx,
        beforeEval: curEval,
        requireCostImprovement: true,
      });
      if (check.ok) {
        if (!acceptedCand || check.candidateCostJ < acceptedCand.check.candidateCostJ) {
          acceptedCand = { candState, check, replSegs };
        }
      } else {
        lastRejectReason = check.violations.map((v) => `${v.ruleId}: ${v.detail}`).join('；');
      }
    }

    if (acceptedCand) {
      moves.push({
        operator: 'via-eliminator',
        target: `${tr.net}(${tr.viaA}/${tr.viaB})`,
        accepted: true,
        deltaCostJ: acceptedCand.check.deltaCostJ,
        detail: `消除 L${targetLayer}→L${jumpLayer}→L${targetLayer} 往返换层（减少 2 颗过孔，替换为 L${targetLayer} 同层 ${acceptedCand.replSegs.length} 段干净 45°/正交走线）`,
      });
      curState = acceptedCand.candState;
      curEval = acceptedCand.check.candidateEval;
    } else {
      moves.push({
        operator: 'via-eliminator',
        target: `${tr.net}(${tr.viaA}/${tr.viaB})`,
        accepted: false,
        reason: lastRejectReason,
      });
    }
  }

  return { state: curState, eval: curEval, moves };
}

module.exports = { runViaEliminator, buildCleanSameLayerCandidates };
