'use strict';

/**
 * Operator 3: Companion Return-Path Ground Via Stitcher (`RT-GND-03`).
 *
 * For non-ground layer-transition vias flagged in `groundAudit.returnViaCheck.missingReturnVias`,
 * searches concentric obstacle-free candidate locations within `<= 120 mil` (respecting dual-domain
 * `GND` | `PGND` split boundaries, board edge margins, mounting-hole keepouts, and strict 23 mil HV
 * clearances!) and places companion Ground Stitching Vias ONLY when `validateOptimizationGuardrails`
 * confirms 0 violations and strict ΔJ < 0!
 */

const clr = require('../../audit/clearance');
const { isHvClearancePair } = require('../../pcb/rules');
const { validateOptimizationGuardrails } = require('../guardrails');
const { normalizeRouterPad } = require('../cost-model');

function distPointToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function isCandidateViaClear(x, y, gndNet, diaMil, state, { hvNets = [], hvClearanceMil = 23, lvClearanceMil = 16 } = {}) {
  const hvSet = new Set((hvNets || []).map((n) => String(n).toUpperCase()));
  const needsHv = (netA, netB) => hvSet.has(String(netA || '').toUpperCase()) || hvSet.has(String(netB || '').toUpperCase()) || isHvClearancePair(netA, netB, hvNets);
  const r = diaMil / 2;
  const bb = state.board || {};
  const x0 = bb.x0 ?? 0, y0 = bb.y0 ?? 0;
  const x1 = bb.x1 ?? bb.w ?? 4000, y1 = bb.y1 ?? bb.h ?? 3000;
  const margin = 45;
  if (x - r < x0 + margin || x + r > x1 - margin || y - r < y0 + margin || y + r > y1 - margin) return false;

  // Respect dual ground-plane split zone (never drop a via inside the GND|PGND isolation gap!)
  const splitX = state.perimeterViaFence?.splitNetAtX ?? null;
  if (splitX != null && Math.abs(x - splitX) < 35) return false;

  // Check mounting hole keepouts
  for (const mh of state.mountingHoles || []) {
    const keepR = (mh.keepoutMil || 85) + r;
    if (Math.hypot(x - mh.x, y - mh.y) < keepR) return false;
  }

  // Check all pads (strictly respect native JLCEDA class-wide HV clearance for ALL PWR_HV nets!)
  for (const rawP of state.pads || []) {
    const p = normalizeRouterPad(rawP, 0);
    const req = p.net === gndNet
      ? 14
      : (hvSet.size && needsHv(gndNet, p.net) ? hvClearanceMil + 4 : lvClearanceMil);
    const d = clr.distPointToPad(x, y, r, { x: p.x, y: p.y, w: p.w, h: p.h, angle: p.angle || 0, shape: p.shape || 'RECT' });
    if (d < req) return false;
  }

  // Check all existing vias
  for (const v of state.vias || []) {
    const vr = (v.dia ?? v.outerMil ?? 24) / 2;
    const req = v.net === gndNet
      ? 18
      : (hvSet.size && needsHv(gndNet, v.net) ? hvClearanceMil + 4 : lvClearanceMil);
    if (Math.hypot(x - v.x, y - v.y) - r - vr < req) return false;
  }

  // Check all track segments across all layers
  for (const s of state.segments || []) {
    const req = s.net === gndNet
      ? 10
      : (hvSet.size && needsHv(gndNet, s.net) ? hvClearanceMil + 4 : lvClearanceMil);
    const d = distPointToSeg(x, y, s.x1, s.y1, s.x2, s.y2) - r - (s.width || 10) / 2;
    if (d < req) return false;
  }

  return true;
}

function chooseGroundNetForPoint(x, state) {
  const planeNets = state.planeNets || ['GND'];
  const splitX = state.perimeterViaFence?.splitNetAtX ?? null;
  if (planeNets.length >= 2 && splitX != null) {
    return x < splitX ? planeNets[0] : planeNets[1];
  }
  return planeNets[0] || 'GND';
}

function runReturnViaStitcher(state, currentEval, guardrailCtx = {}, { maxAddedVias = 16 } = {}) {
  const missing = currentEval.groundAudit?.returnViaCheck?.missingReturnVias || [];
  if (!missing.length) return { state, eval: currentEval, moves: [] };

  let curState = state;
  let curEval = currentEval;
  const moves = [];
  const addedVias = [];
  const diaMil = 24;
  const drillMil = 12;
  const radii = [50, 70, 90, 110, 125];
  const angles = [0, 45, 90, 135, 180, 225, 270, 315].map((d) => (d * Math.PI) / 180);

  // Deduplicate closely clustered missing return vias (one well-placed stitching via can serve a cluster!)
  const covered = new Set();

  for (const mv of missing) {
    if (addedVias.length >= maxAddedVias) break;
    // Skip if an already-added stitching via is within 130 mil of this transition via!
    if (addedVias.some((av) => Math.hypot(av.x - mv.x, av.y - mv.y) <= 130)) {
      covered.add(mv.viaId);
      continue;
    }

    let placed = null;
    for (const rad of radii) {
      for (const ang of angles) {
        const cx = Number((mv.x + rad * Math.cos(ang)).toFixed(1));
        const cy = Number((mv.y + rad * Math.sin(ang)).toFixed(1));
        const gndNet = chooseGroundNetForPoint(cx, curState);
        if (!isCandidateViaClear(cx, cy, gndNet, diaMil, curState, {
          hvNets: guardrailCtx.hvNets || [],
          hvClearanceMil: guardrailCtx.hvClearanceMil ?? 23,
        })) continue;

        const newVia = {
          id: `opt_ret_via_${addedVias.length + 1}`,
          net: gndNet,
          x: cx,
          y: cy,
          dia: diaMil,
          drill: drillMil,
          outerMil: diaMil,
          drillMil,
          viaType: 'NORMAL',
          plated: true,
          role: 'gnd_stitch',
        };
        const candState = {
          ...curState,
          vias: [...curState.vias, newVia],
        };
        const check = validateOptimizationGuardrails(curState, candState, {
          ...guardrailCtx,
          beforeEval: curEval,
          requireCostImprovement: true,
        });
        if (check.ok) {
          placed = { newVia, candState, check, dist: rad };
          break;
        }
      }
      if (placed) break;
    }

    if (placed) {
      addedVias.push(placed.newVia);
      moves.push({
        operator: 'return-via-stitcher',
        target: `${mv.net}(${mv.viaId})`,
        accepted: true,
        deltaCostJ: placed.check.deltaCostJ,
        detail: `距换层过孔 ${placed.dist}mil 处补放伴随回流地过孔 ${placed.newVia.net}@(${placed.newVia.x},${placed.newVia.y})（满足全部安全间距）`,
      });
      curState = placed.candState;
      curEval = placed.check.candidateEval;
    } else {
      moves.push({
        operator: 'return-via-stitcher',
        target: `${mv.net}(${mv.viaId})`,
        accepted: false,
        reason: '125mil 邻域内无满足全部 HV/障碍间距约束的安全补孔位置',
      });
    }
  }

  return { state: curState, eval: curEval, moves };
}

module.exports = { runReturnViaStitcher, isCandidateViaClear };
