'use strict';

/**
 * Operator 2: Local Rip-Up & 45° Detour Shortening Operator (`RT-DET-01` / `RT-GATE-01`).
 *
 * Targets high-detour non-ground nets (prioritizing gate_drive, high_current_power,
 * current_sense, and sensitive_analog) without ever touching SW expansion or component positions:
 *  - Detects degree-2 intermediate bends on same-layer, same-width chains (no pad/via/T-junction)
 *    and attempts clean 45° / straight / chamfered shortcuts (`P0 -> P2` or `P0 -> P3`).
 *  - Strictly validated by `validateOptimizationGuardrails` (0 shorts, 0 HV < 23mil, 0 acute/odd,
 *    strict ΔJ < 0).
 */

const { isCleanAngle } = require('../../pcb/grid-router');
const { validateOptimizationGuardrails } = require('../guardrails');
const { buildCleanSameLayerCandidates } = require('./via-eliminator');

const GROUND_NETS = new Set(['GND', 'PGND', 'AGND', 'DGND', 'SGND']);
const SWITCH_NET_RE = /^(SW|PHASE|LX)$/i;

function ptKey(x, y) {
  return `${Math.round(x * 2)},${Math.round(y * 2)}`;
}

function isPinnedPoint(x, y, net, layer, pads, vias, eps = 3.0) {
  for (const p of pads) {
    if (p.net !== net) continue;
    if (p.layer !== 12 && p.layer !== layer) continue;
    if (Math.hypot(p.x - x, p.y - y) <= eps) return true;
  }
  for (const v of vias) {
    if (v.net !== net) continue;
    if (Math.hypot(v.x - x, v.y - y) <= eps) return true;
  }
  return false;
}

/**
 * Extract maximal simple same-layer, same-width, degree-2 chains for a given net.
 */
function extractSimpleChains(segments, net, layer, pads, vias) {
  const idxs = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (s.net === net && s.layer === layer) idxs.push(i);
  }
  if (idxs.length < 2) return [];

  const adj = new Map();
  const ptCoord = new Map();
  for (const i of idxs) {
    const s = segments[i];
    const k1 = ptKey(s.x1, s.y1);
    const k2 = ptKey(s.x2, s.y2);
    if (k1 === k2) continue;
    ptCoord.set(k1, [s.x1, s.y1]);
    ptCoord.set(k2, [s.x2, s.y2]);
    if (!adj.has(k1)) adj.set(k1, []);
    if (!adj.has(k2)) adj.set(k2, []);
    adj.get(k1).push({ idx: i, to: k2, width: s.width, role: s.role });
    adj.get(k2).push({ idx: i, to: k1, width: s.width, role: s.role });
  }

  const isJunctionOrPin = (k) => {
    const edges = adj.get(k) || [];
    if (edges.length !== 2) return true;
    if (Math.abs(edges[0].width - edges[1].width) > 0.5) return true;
    const [x, y] = ptCoord.get(k);
    return isPinnedPoint(x, y, net, layer, pads, vias);
  };

  const visitedSeg = new Set();
  const chains = [];

  for (const [startK, edges] of adj.entries()) {
    if (!isJunctionOrPin(startK)) continue;
    for (const e of edges) {
      if (visitedSeg.has(e.idx)) continue;
      const segIndices = [e.idx];
      const pts = [ptCoord.get(startK), ptCoord.get(e.to)];
      visitedSeg.add(e.idx);
      let curK = e.to;
      let curW = e.width;

      while (!isJunctionOrPin(curK)) {
        const nextEdge = (adj.get(curK) || []).find((ne) => !visitedSeg.has(ne.idx));
        if (!nextEdge || Math.abs(nextEdge.width - curW) > 0.5) break;
        visitedSeg.add(nextEdge.idx);
        segIndices.push(nextEdge.idx);
        curK = nextEdge.to;
        pts.push(ptCoord.get(curK));
      }

      if (segIndices.length >= 2) {
        const origLen = segIndices.reduce((acc, idx) => {
          const s = segments[idx];
          return acc + Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
        }, 0);
        const startPt = pts[0], endPt = pts[pts.length - 1];
        const directLen = Math.hypot(endPt[0] - startPt[0], endPt[1] - startPt[1]);
        if (origLen > directLen + 8.0) {
          chains.push({
            net,
            layer,
            width: curW,
            role: segments[segIndices[0]].role || 'opt_reroute',
            segIndices,
            pts,
            origLen,
            directLen,
            potentialSavingMil: origLen - directLen,
          });
        }
      }
    }
  }

  return chains.sort((a, b) => b.potentialSavingMil - a.potentialSavingMil);
}

function runRipupReroute(state, currentEval, guardrailCtx = {}, { maxMovesPerPass = 8 } = {}) {
  let curState = state;
  let curEval = currentEval;
  const moves = [];

  // Prioritize high-weight & high-detour nets (skip ground planes & avoid expanding SW)
  const netMetrics = [...(curEval.routingQuality?.perNetMetrics || [])]
    .filter((nm) => nm.net && !GROUND_NETS.has(nm.net.toUpperCase()) && !SWITCH_NET_RE.test(nm.net))
    .sort((a, b) => ((b.detourRatio || 1) * b.weight) - ((a.detourRatio || 1) * a.weight));

  let acceptedCount = 0;

  for (const nm of netMetrics) {
    if (acceptedCount >= maxMovesPerPass) break;
    const layers = [...new Set(curState.segments.filter((s) => s.net === nm.net).map((s) => s.layer))];
    for (const layer of layers) {
      if (acceptedCount >= maxMovesPerPass) break;
      const chains = extractSimpleChains(curState.segments, nm.net, layer, curState.pads, curState.vias);
      for (const ch of chains.slice(0, 3)) {
        if (acceptedCount >= maxMovesPerPass) break;
        const startPt = ch.pts[0];
        const endPt = ch.pts[ch.pts.length - 1];
        // Build clean 45°/straight/chamfered shortcuts strictly shorter than origLen
        const rawCands = buildCleanSameLayerCandidates(startPt[0], startPt[1], endPt[0], endPt[1]);
        const shortCands = rawCands.filter((pts) => {
          let len = 0;
          for (let i = 0; i < pts.length - 1; i++) {
            const d = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
            if (d > 0.5 && !isCleanAngle(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], 0.5)) return false;
            len += d;
          }
          return len < ch.origLen - 5.0;
        });
        if (!shortCands.length) continue;

        const rmSet = new Set(ch.segIndices);
        const keptSegs = curState.segments.filter((_, idx) => !rmSet.has(idx));
        let bestMove = null;
        let lastReject = null;

        for (const pts of shortCands.slice(0, 6)) {
          const newSegs = [];
          for (let i = 0; i < pts.length - 1; i++) {
            const d = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
            if (d < 0.5) continue;
            newSegs.push({
              net: ch.net,
              layer: ch.layer,
              x1: Number(pts[i][0].toFixed(2)),
              y1: Number(pts[i][1].toFixed(2)),
              x2: Number(pts[i + 1][0].toFixed(2)),
              y2: Number(pts[i + 1][1].toFixed(2)),
              width: ch.width,
              role: ch.role,
            });
          }
          if (!newSegs.length) continue;
          const candState = { ...curState, segments: [...keptSegs, ...newSegs] };
          const check = validateOptimizationGuardrails(curState, candState, {
            ...guardrailCtx,
            beforeEval: curEval,
            requireCostImprovement: true,
          });
          if (check.ok) {
            if (!bestMove || check.candidateCostJ < bestMove.check.candidateCostJ) {
              const newLen = newSegs.reduce((s, e) => s + Math.hypot(e.x2 - e.x1, e.y2 - e.y1), 0);
              bestMove = { candState, check, newLen };
            }
          } else {
            lastReject = check.violations.map((v) => `${v.ruleId}: ${v.detail}`).join('；');
          }
        }

        if (bestMove) {
          moves.push({
            operator: 'ripup-reroute',
            target: `${ch.net}@L${ch.layer}`,
            accepted: true,
            deltaCostJ: bestMove.check.deltaCostJ,
            detail: `局部拉直压缩绕行：${ch.origLen.toFixed(1)}mil → ${bestMove.newLen.toFixed(1)}mil（缩短 ${(ch.origLen - bestMove.newLen).toFixed(1)}mil）`,
          });
          curState = bestMove.candState;
          curEval = bestMove.check.candidateEval;
          acceptedCount++;
          break; // Re-extract chains cleanly on next pass after modifying segment indices
        } else if (lastReject) {
          moves.push({
            operator: 'ripup-reroute',
            target: `${ch.net}@L${ch.layer}`,
            accepted: false,
            reason: lastReject,
          });
        }
      }
    }
  }

  return { state: curState, eval: curEval, moves };
}

module.exports = { runRipupReroute, extractSimpleChains };
