'use strict';

/**
 * Shared HV route self-check (single source with the parser/auditor geometry).
 *
 * Checks EVERY route-output copper pair — track↔track, track↔via, via↔via, track↔pad, via↔pad,
 * pad↔pad — through the symmetric `isHvClearancePair()` classifier (so a low-voltage net near an HV
 * pad is still caught when the pair involves HV). Distances come from lib/audit/clearance.js, where a
 * crossing reports 0 (never an endpoint-only 90mil "clearance").
 *
 * Same-component pin pitch is exempt ONLY inside the local escape zone (≤ ESCAPE_ZONE_MIL from the
 * same-net pad body) of the pads the track actually escapes from — identical to epcb-parser.js.
 */

const clr = require('./clearance');
const { isHvClearancePair } = require('../pcb/rules');

function normalizePad(p) {
  if (!p) return null;
  const padArr = Array.isArray(p.pad) ? p.pad : null;
  return {
    net: String(p.net || ''),
    layer: Number(p.layer ?? 12),
    x: Number(p.x ?? 0),
    y: Number(p.y ?? 0),
    w: Number(p.w ?? (padArr ? padArr[1] : 0)),
    h: Number(p.h ?? (padArr ? padArr[2] : 0)),
    angle: Number(p.angle ?? p.rot ?? 0),
    shape: String(p.shape || (padArr ? padArr[0] : 'RECT')).toUpperCase(),
    ref: p.ref != null ? String(p.ref) : (p.compId != null ? String(p.compId) : ''),
  };
}

function findHvRouteViolations({ segments = [], vias = [], pads = [], hvNets, thresholdMil = 23 }) {
  const violations = [];
  const R = clr.ESCAPE_ZONE_MIL;
  const P = (pads || []).map(normalizePad).filter((p) => p && p.net);
  const tracks = (segments || []).filter((s) => s && s.net).map((s) => ({
    net: String(s.net),
    layer: Number(s.layer),
    x1: Number(s.x1), y1: Number(s.y1), x2: Number(s.x2), y2: Number(s.y2),
    width: Number(s.width || 0),
  }));
  const V = (vias || []).filter((v) => v && v.net).map((v) => ({
    net: String(v.net), x: Number(v.x), y: Number(v.y), dia: Number(v.dia || 0),
  }));
  const isHvPair = (a, b) => isHvClearancePair(a.net, b.net, hvNets || undefined);
  const layerOverlap = (a, b) => a === 12 || b === 12 || a === b;
  const push = (detail, d) => violations.push({ detail, distanceMil: Number(d.toFixed(2)), text: `${detail} ${d.toFixed(2)}mil` });

  // ---- track ↔ track (same copper layer) ----
  for (let i = 0; i < tracks.length; i++) {
    const a = tracks[i];
    for (let j = i + 1; j < tracks.length; j++) {
      const b = tracks[j];
      if (a.net === b.net || a.layer !== b.layer || !isHvPair(a, b)) continue;
      const d = clr.pairDistance(
        { kind: 'track', layer: a.layer, x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, width: a.width },
        { kind: 'track', layer: b.layer, x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2, width: b.width },
      );
      if (d != null && d < thresholdMil) push(`${a.net}↔${b.net}(L${a.layer})`, d);
    }
  }

  // ---- track ↔ via ----
  for (const a of tracks) {
    for (const v of V) {
      if (a.net === v.net || !isHvPair(a, v)) continue;
      const d = clr.pairDistance(
        { kind: 'track', layer: a.layer, x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, width: a.width },
        { kind: 'via', x: v.x, y: v.y, dia: v.dia },
      );
      if (d != null && d < thresholdMil) push(`走线 ${a.net}(L${a.layer})↔过孔 ${v.net}`, d);
    }
  }

  // ---- via ↔ via ----
  for (let i = 0; i < V.length; i++) {
    for (let j = i + 1; j < V.length; j++) {
      const a = V[i], b = V[j];
      if (a.net === b.net || !isHvPair(a, b)) continue;
      const d = clr.pairDistance({ kind: 'via', x: a.x, y: a.y, dia: a.dia }, { kind: 'via', x: b.x, y: b.y, dia: b.dia });
      if (d != null && d < thresholdMil) push(`过孔 ${a.net}↔过孔 ${b.net}`, d);
    }
  }

  // ---- track ↔ pad (all copper layers; TH pad layer 12 touches every layer) ----
  for (const t of tracks) {
    for (const p of P) {
      if (p.net === t.net || !layerOverlap(t.layer, p.layer) || !isHvPair(t, p)) continue;
      // Same-component exemption ONLY inside the local escape zone of same-net pads the track escapes from.
      const escapePads = P.filter((q) => q.net === t.net && q.ref === p.ref && layerOverlap(q.layer, t.layer)
        && (clr.distPointToPad(t.x1, t.y1, 0, q) <= R || clr.distPointToPad(t.x2, t.y2, 0, q) <= R));
      let d;
      if (escapePads.length) {
        d = clr.clearanceOutsideEscape(t, p, escapePads);
        if (d == null) continue; // whole stub sits inside the local pin escape zone
      } else {
        d = clr.distSegToPad(t.x1, t.y1, t.x2, t.y2, t.width, p);
      }
      if (d < thresholdMil) push(`走线 ${t.net}(L${t.layer})↔焊盘 ${p.ref}(${p.net})`, d);
    }
  }

  // ---- via ↔ pad (via is through-hole → touches every pad layer) ----
  for (const v of V) {
    for (const p of P) {
      if (v.net === p.net || !isHvPair(v, p)) continue;
      const d = clr.pairDistance(
        { kind: 'via', x: v.x, y: v.y, dia: v.dia },
        { kind: 'pad', layer: p.layer, x: p.x, y: p.y, w: p.w, h: p.h, angle: p.angle, shape: p.shape },
      );
      if (d != null && d < thresholdMil) push(`过孔 ${v.net}↔焊盘 ${p.ref}(${p.net})`, d);
    }
  }

  // ---- pad ↔ pad (cross-component; different nets; shared copper layer) ----
  for (let i = 0; i < P.length; i++) {
    const a = P[i];
    for (let j = i + 1; j < P.length; j++) {
      const b = P[j];
      if (a.net === b.net || (a.ref && b.ref && a.ref === b.ref) || !layerOverlap(a.layer, b.layer) || !isHvPair(a, b)) continue;
      const d = clr.pairDistance(
        { kind: 'pad', layer: a.layer, x: a.x, y: a.y, w: a.w, h: a.h, angle: a.angle, shape: a.shape },
        { kind: 'pad', layer: b.layer, x: b.x, y: b.y, w: b.w, h: b.h, angle: b.angle, shape: b.shape },
      );
      if (d != null && d < thresholdMil) push(`焊盘 ${a.ref}(${a.net})↔焊盘 ${b.ref}(${b.net})`, d);
    }
  }

  return violations;
}

module.exports = { findHvRouteViolations, normalizePad };
