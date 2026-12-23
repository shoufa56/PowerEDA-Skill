'use strict';

/**
 * PowerEDA clearance geometry — single source for inter-object copper distances (mil).
 *
 * All distances are returned as UNROUNDED numbers so the audit can compare against the exact threshold
 * (e.g. 22.96mil must NOT become 23.0mil and PASS). Only presentation code rounds.
 *
 * Object shapes (all in mil):
 *   track: { net, layer, x1, y1, x2, y2, width }
 *   via:   { net, x, y, dia }                       (through-hole: touches every copper layer)
 *   pad:   { net, layer (1|2|12 through-hole), x, y, w, h, angle, shape, compId, ref, num }
 *   pour:  { net, layerId, bbox: {x0,y0,x1,y1}, rings? }  (real copper polygon when rings exist, bbox fallback)
 *
 * Layer model: 12 = through-hole (all copper layers); otherwise the object is on its own layer.
 */

const { distSegToSeg } = require('../pcb/grid-router');

const EPS = 1e-9;
const ESCAPE_ZONE_MIL = 3.0; // local pin-escape band around a same-net pad

function pointToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function rotateIntoPad(px, py, pad) {
  const dx = px - pad.x;
  const dy = py - pad.y;
  const rad = -((Number(pad.angle) || 0) * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [dx * c - dy * s, dx * s + dy * c];
}

function padCorners(pad) {
  const hw = pad.w / 2;
  const hh = pad.h / 2;
  const rad = ((Number(pad.angle) || 0) * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const local = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]];
  return local.map(([lx, ly]) => [pad.x + lx * c - ly * s, pad.y + lx * s + ly * c]);
}

/** Exact distance from a segment (with its half-width) to a pad body edge (never negative). */
function distSegToPad(x1, y1, x2, y2, segWidth, pad) {
  const hw = pad.w / 2;
  const hh = pad.h / 2;
  if (pad.shape === 'ELLIPSE' && Math.abs(pad.w - pad.h) < 1.0) {
    return Math.max(0, pointToSeg(pad.x, pad.y, x1, y1, x2, y2) - hw - segWidth / 2);
  }
  const [ax1, ay1] = rotateIntoPad(x1, y1, pad);
  const [ax2, ay2] = rotateIntoPad(x2, y2, pad);
  // segment inside the box?
  const inside = (px, py) => Math.abs(px) <= hw + EPS && Math.abs(py) <= hh + EPS;
  let best;
  if (inside(ax1, ay1) || inside(ax2, ay2)) {
    best = 0;
  } else {
    const C = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]];
    best = Math.min(
      Math.hypot(Math.max(0, Math.abs(ax1) - hw), Math.max(0, Math.abs(ay1) - hh)),
      Math.hypot(Math.max(0, Math.abs(ax2) - hw), Math.max(0, Math.abs(ay2) - hh)),
    );
    for (let i = 0; i < 4; i++) {
      const [cx1, cy1] = C[i];
      const [cx2, cy2] = C[(i + 1) % 4];
      const d = distSegToSeg(ax1, ay1, ax2, ay2, cx1, cy1, cx2, cy2);
      if (d < best) best = d;
      if (best === 0) break;
    }
  }
  return Math.max(0, best - segWidth / 2);
}

/** Exact distance from a point (with radius) to a pad body edge. */
function distPointToPad(px, py, r, pad) {
  const hw = pad.w / 2;
  const hh = pad.h / 2;
  if (pad.shape === 'ELLIPSE' && Math.abs(pad.w - pad.h) < 1.0) {
    return Math.max(0, Math.hypot(px - pad.x, py - pad.y) - hw - r);
  }
  const [lx, ly] = rotateIntoPad(px, py, pad);
  const dx = Math.max(0, Math.abs(lx) - hw);
  const dy = Math.max(0, Math.abs(ly) - hh);
  return Math.max(0, Math.hypot(dx, dy) - r);
}

/** Exact distance between two pad bodies. */
function distPadToPad(a, b) {
  const cA = padCorners(a);
  const cB = padCorners(b);
  // quick AABB rejection
  const bb = (c) => ({
    x0: Math.min(...c.map((p) => p[0])), x1: Math.max(...c.map((p) => p[0])),
    y0: Math.min(...c.map((p) => p[1])), y1: Math.max(...c.map((p) => p[1])),
  });
  const A = bb(cA), B = bb(cB);
  if (A.x1 < B.x0 || B.x1 < A.x0 || A.y1 < B.y0 || B.y1 < A.y0) {
    // disjoint AABBs: minimum over corner/edge pairs is still exact for convex polygons
  }
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const [ax1, ay1] = cA[i];
    const [ax2, ay2] = cA[(i + 1) % 4];
    for (let j = 0; j < 4; j++) {
      const [bx1, by1] = cB[j];
      const [bx2, by2] = cB[(j + 1) % 4];
      const d = distSegToSeg(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2);
      if (d < best) best = d;
      if (best === 0) return 0;
    }
  }
  // overlapping interiors: any edge of A inside B means 0
  if (best > 0 && (pointInPad(cA[0][0], cA[0][1], b) || pointInPad(cB[0][0], cB[0][1], a))) return 0;
  return best;
}

function pointInPad(px, py, pad) {
  const hw = pad.w / 2 + EPS;
  const hh = pad.h / 2 + EPS;
  if (pad.shape === 'ELLIPSE' && Math.abs(pad.w - pad.h) < 1.0) {
    return Math.hypot(px - pad.x, py - pad.y) <= hw;
  }
  const [lx, ly] = rotateIntoPad(px, py, pad);
  return Math.abs(lx) <= hw && Math.abs(ly) <= hh;
}

/** Distance between a segment (with half-width) and a rectangle bbox; 0 if they overlap. */
function distSegToBBox(x1, y1, x2, y2, halfWidth, bbox) {
  const inside = (x, y) => x >= bbox.x0 - EPS && x <= bbox.x1 + EPS && y >= bbox.y0 - EPS && y <= bbox.y1 + EPS;
  if (inside(x1, y1) || inside(x2, y2)) return 0;
  const C = [[bbox.x0, bbox.y0], [bbox.x1, bbox.y0], [bbox.x1, bbox.y1], [bbox.x0, bbox.y1]];
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const [cx1, cy1] = C[i];
    const [cx2, cy2] = C[(i + 1) % 4];
    const d = distSegToSeg(x1, y1, x2, y2, cx1, cy1, cx2, cy2);
    if (d < best) best = d;
    if (best === 0) break;
  }
  return Math.max(0, best - halfWidth);
}

/** Distance between a point (with radius) and a rectangle bbox; 0 if inside. */
function distPointToBBox(px, py, r, bbox) {
  const dx = Math.max(0, Math.max(bbox.x0 - px, px - bbox.x1));
  const dy = Math.max(0, Math.max(bbox.y0 - py, py - bbox.y1));
  return Math.max(0, Math.hypot(dx, dy) - r);
}

/** Do two objects share a copper layer? layer 12 = through-hole (any layer). */
function layersOverlap(aLayer, bLayer) {
  if (aLayer === 12 || bLayer === 12) return true;
  return aLayer === bLayer;
}

/**
 * Compute the minimum clearance (exact, unrounded) for a pair of copper objects, or null when the pair is
 * unsupported or does not share a layer. typeOf(obj) -> 'track' | 'via' | 'pad' | 'pour'.
 */
function pairDistance(a, b) {
  const kindOf = (o) => (o.width != null && o.x1 != null ? 'track' : (o.dia != null && o.x1 == null ? 'via' : (o.w != null ? 'pad' : (o.bbox ? 'pour' : null))));
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (!ka || !kb) return null;
  const la = ka === 'pour' ? a.layerId : ka === 'via' ? 12 : ka === 'pad' ? a.layer : a.layer;
  const lb = kb === 'pour' ? b.layerId : kb === 'via' ? 12 : kb === 'pad' ? b.layer : b.layer;
  if (!layersOverlap(la, lb)) return null;
  // normalize order
  const [k1, o1, k2, o2] = ka <= kb ? [ka, a, kb, b] : [kb, b, ka, a];
  if (k1 === 'pad' && k2 === 'pad') return distPadToPad(o1, o2);
  if (k1 === 'pad' && k2 === 'pour') {
    const polys = pourPolyListOf(o2);
    if (polys) return distPointToPour(o1.x, o1.y, Math.max(o1.w, o1.h) / 2, polys);
    if (o2.bbox) return distPointToBBox(o1.x, o1.y, Math.max(o1.w, o1.h) / 2, o2.bbox);
    return null;
  }
  if (k1 === 'pad' && k2 === 'track') return distSegToPad(o2.x1, o2.y1, o2.x2, o2.y2, o2.width, o1);
  if (k1 === 'pad' && k2 === 'via') return distPointToPad(o2.x, o2.y, o2.dia / 2, o1);
  if (k1 === 'pour' && k2 === 'pour') {
    const pa = pourPolyListOf(o1), pb = pourPolyListOf(o2);
    if (pa && pb) return distPourToPour(pa, pb);
    const bb = o1.bbox, cb = o2.bbox;
    if (!bb || !cb) return null;
    const dx = Math.max(0, Math.max(bb.x0 - cb.x1, cb.x0 - bb.x1));
    const dy = Math.max(0, Math.max(bb.y0 - cb.y1, cb.y0 - bb.y1));
    return Math.hypot(dx, dy);
  }
  if (k1 === 'pour' && k2 === 'track') {
    const polys = pourPolyListOf(o1);
    if (polys) return distSegToPour(o2.x1, o2.y1, o2.x2, o2.y2, o2.width / 2, polys);
    if (o1.bbox) return distSegToBBox(o2.x1, o2.y1, o2.x2, o2.y2, o2.width / 2, o1.bbox);
    return null;
  }
  if (k1 === 'pour' && k2 === 'via') {
    const polys = pourPolyListOf(o1);
    if (polys) return distPointToPour(o2.x, o2.y, o2.dia / 2, polys);
    if (o1.bbox) return distPointToBBox(o2.x, o2.y, o2.dia / 2, o1.bbox);
    return null;
  }
  if (k1 === 'track' && k2 === 'track') return Math.max(0, distSegToSeg(o1.x1, o1.y1, o1.x2, o1.y2, o2.x1, o2.y1, o2.x2, o2.y2) - (o1.width + o2.width) / 2);
  if (k1 === 'track' && k2 === 'via') return Math.max(0, pointToSeg(o2.x, o2.y, o1.x1, o1.y1, o1.x2, o1.y2) - o1.width / 2 - o2.dia / 2);
  if (k1 === 'via' && k2 === 'via') return Math.max(0, Math.hypot(o1.x - o2.x, o1.y - o2.y) - (o1.dia + o2.dia) / 2);
  return null;
}

function pourRingsOf(o) {
  return Array.isArray(o && o.rings) && o.rings.length ? o.rings : null;
}

/**
 * The copper polygon list for a pour object: the real POURED fill polygons when present, else the POUR outline.
 * Returns an array of fill entries ({ rings: [...] }) or null.
 */
function pourPolyListOf(o) {
  if (!o) return null;
  if (Array.isArray(o.pouredPolys) && o.pouredPolys.length) return o.pouredPolys;
  const rings = pourRingsOf(o);
  if (rings) return [{ rings }];
  return null;
}

/** Minimum distance between two pour polygon lists (each an array of even-odd fill entries). */
function distPourToPour(pa, pb) {
  let best = Infinity;
  for (const fa of pa) {
    for (const fb of pb) {
      const d = distPolyToPoly(fa.rings, fb.rings);
      if (d < best) best = d;
      if (best === 0) return 0;
    }
  }
  return best === Infinity ? null : best;
}



// ---- Pour polygon geometry (POUR.path is [[x, y, 'L', x, y, ...], ...]) ----
function polyRings(path) {
  const out = [];
  const walk = (arr) => {
    if (!Array.isArray(arr)) return;
    if (Array.isArray(arr[0])) { for (const sub of arr) walk(sub); return; }
    let i = 0;
    const ring = [];
    while (i < arr.length) {
      if (typeof arr[i] === 'number' && typeof arr[i + 1] === 'number') { ring.push([arr[i], arr[i + 1]]); i += 2; }
      else if (typeof arr[i] === 'string') { i += 1; }
      else i += 1;
    }
    if (ring.length >= 3) out.push(ring);
  };
  walk(path);
  return out;
}
function pointInRing(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]; const [xj, yj] = ring[j];
    if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
function pointInPolyRings(px, py, rings) {
  // even-odd across all rings (outer + holes)
  let inside = false;
  for (const r of rings) if (pointInRing(px, py, r)) inside = !inside;
  return inside;
}
function distPointToPoly(px, py, rings) {
  if (pointInPolyRings(px, py, rings)) return 0;
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const d = pointToSeg(px, py, a[0], a[1], b[0], b[1]);
      if (d < best) best = d;
    }
  }
  return best;
}
function segmentsIntersect(a, b) {
  // a/b = [x1,y1,x2,y2]
  const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const A=[a[0],a[1]], B=[a[2],a[3]], C=[b[0],b[1]], D=[b[2],b[3]];
  const o1=o(A,B,C), o2=o(A,B,D), o3=o(C,D,A), o4=o(C,D,B);
  const eps=1e-9;
  if (((o1>eps&&o2<-eps)||(o1<-eps&&o2>eps)) && ((o3>eps&&o4<-eps)||(o3<-eps&&o4>eps))) return true;
  const on=(P,Q,R)=>Math.abs(o(P,Q,R))<=eps && R[0]>=Math.min(P[0],Q[0])-eps && R[0]<=Math.max(P[0],Q[0])+eps && R[1]>=Math.min(P[1],Q[1])-eps && R[1]<=Math.max(P[1],Q[1])+eps;
  if (on(A,B,C)||on(A,B,D)||on(C,D,A)||on(C,D,B)) return true;
  return false;
}
function distSegToPoly(x1, y1, x2, y2, halfW, rings) {
  if (pointInPolyRings(x1, y1, rings) || pointInPolyRings(x2, y2, rings)) return 0;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      if (segmentsIntersect([x1, y1, x2, y2], [a[0], a[1], b[0], b[1]])) return 0;
    }
  }
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      // distance between the segment and this polygon edge
      const d = Math.min(
        pointToSeg(a[0], a[1], x1, y1, x2, y2), pointToSeg(b[0], b[1], x1, y1, x2, y2),
        pointToSeg(x1, y1, a[0], a[1], b[0], b[1]), pointToSeg(x2, y2, a[0], a[1], b[0], b[1]),
      );
      if (d < best) best = d;
    }
  }
  return Math.max(0, best - halfW);
}
function distPolyToPoly(ringsA, ringsB) {
  // sample-free: if any vertex of A is inside B (or vice versa) they overlap
  for (const r of ringsA) for (const p of r) if (pointInPolyRings(p[0], p[1], ringsB)) return 0;
  for (const r of ringsB) for (const p of r) if (pointInPolyRings(p[0], p[1], ringsA)) return 0;
  let best = Infinity;
  for (const ra of ringsA) for (let i = 0; i < ra.length; i++) {
    const a = ra[i], b = ra[(i + 1) % ra.length];
    for (const rb of ringsB) for (let j = 0; j < rb.length; j++) {
      const c = rb[j], d = rb[(j + 1) % rb.length];
      if (segmentsIntersect([a[0], a[1], b[0], b[1]], [c[0], c[1], d[0], d[1]])) return 0;
      const dd = Math.min(pointToSeg(a[0], a[1], c[0], c[1], d[0], d[1]), pointToSeg(b[0], b[1], c[0], c[1], d[0], d[1]), pointToSeg(c[0], c[1], a[0], a[1], b[0], b[1]), pointToSeg(d[0], d[1], a[0], a[1], b[0], b[1]));
      if (dd < best) best = dd;
    }
  }
  return best;
}

/**
 * Local pin-escape exemption: restrict the track↔pad clearance to the part of the track OUTSIDE the local
 * escape zone (≤ escapeZoneMil from the pad body) of the same-net pads the track actually starts/ends on.
 * Returns the exact clearance (mil, ≥ 0) over that outside portion, or null when the whole track lies
 * inside those local escape zones (an intrinsic package-pitch stub).
 *
 * Distance to a convex pad body is convex along a line, so each escape zone cuts a single parameter
 * interval out of the segment; the remaining middle part is what the strict HV threshold applies to.
 */
function clearanceOutsideEscape(track, pad, escapePads, escapeZoneMil = ESCAPE_ZONE_MIL) {
  // Fixed local pin-escape radius only — NEVER scale with track.width / 2, or a wide power trunk
  // (e.g. 60-150mil) would swallow and exempt a direct short or clearance violation against a
  // neighbouring same-component pad.
  const R = Math.max(0, Number(escapeZoneMil) || 0);
  const x1 = track.x1, y1 = track.y1, x2 = track.x2, y2 = track.y2;
  const at = (t) => [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
  const distAt = (t, q) => { const [px, py] = at(t); return distPointToPad(px, py, 0, q); };
  let start = 0, end = 1;
  for (const q of escapePads || []) {
    const d0 = distAt(0, q), d1 = distAt(1, q);
    if (d0 <= R && d1 <= R) return null; // both endpoints in the same convex escape zone => whole track inside
    if (d0 <= R) {
      let lo = 0, hi = 1;
      for (let k = 0; k < 48; k++) { const mid = (lo + hi) / 2; if (distAt(mid, q) <= R) lo = mid; else hi = mid; }
      start = Math.max(start, lo);
    } else if (d1 <= R) {
      let lo = 0, hi = 1;
      for (let k = 0; k < 48; k++) { const mid = (lo + hi) / 2; if (distAt(mid, q) <= R) hi = mid; else lo = mid; }
      end = Math.min(end, hi);
    }
  }
  if (end - start <= 1e-6) return null;
  const [ax, ay] = at(start);
  const [bx, by] = at(end);
  return distSegToPad(ax, ay, bx, by, Number(track.width) || 0, pad);
}

// ---- Real poured-copper polygons (POURED.pourFill[].path) ----
// EasyEDA Pro POURED path: array of rings; each ring is a flat token stream: [x, y, "L", x, y, ..., "ARC", angle, x, y, ...].
// Coordinates are in 10-mil units (multiply by 10 → mil). "ARC" = circular arc from the current point to (x, y)
// sweeping `angle` degrees; the center is the of the two candidates whose tangent at the start point continues
// the incoming segment (tangent continuity), which reproduces the EDA's pour fillets.
function arcCenter(S, E, angDeg, incomingDir) {
  const dx = E[0] - S[0], dy = E[1] - S[1];
  const c = Math.hypot(dx, dy);
  if (!(c > 1e-9) || !(angDeg > 1e-6)) return null;
  const th = (angDeg * Math.PI) / 180;
  const r = c / (2 * Math.sin(th / 2));
  if (!Number.isFinite(r) || r > 1e7) return null;
  const M = [(S[0] + E[0]) / 2, (S[1] + E[1]) / 2];
  const h = Math.sqrt(Math.max(0, r * r - (c / 2) * (c / 2)));
  const perp = [-dy / c, dx / c];
  const C1 = [M[0] + perp[0] * h, M[1] + perp[1] * h];
  const C2 = [M[0] - perp[0] * h, M[1] - perp[1] * h];
  if (incomingDir && (incomingDir[0] || incomingDir[1])) {
    const tangentDot = (C) => {
      // tangent at S is perpendicular to (S - C)
      const vx = S[0] - C[0], vy = S[1] - C[1];
      const tx = -vy, ty = vx;
      return tx * incomingDir[0] + ty * incomingDir[1];
    };
    return tangentDot(C1) >= tangentDot(C2) ? C1 : C2;
  }
  return C1;
}

function sampleArc(S, E, angDeg, C) {
  if (!C) return [E];
  const a1 = Math.atan2(S[1] - C[1], S[0] - C[0]);
  const a2 = Math.atan2(E[1] - C[1], E[0] - C[0]);
  let delta = a2 - a1;
  while (delta <= -Math.PI) delta += 2 * Math.PI;
  while (delta > Math.PI) delta -= 2 * Math.PI;
  // choose direction that matches the declared sweep magnitude
  const th = (Math.abs(angDeg) * Math.PI) / 180;
  if (Math.abs(Math.abs(delta) - th) > 0.05) {
    const alt = delta > 0 ? delta - 2 * Math.PI : delta + 2 * Math.PI;
    if (Math.abs(Math.abs(alt) - th) < Math.abs(Math.abs(delta) - th)) delta = alt;
  }
  const steps = Math.max(2, Math.ceil(Math.abs(delta) / (Math.PI / 24)));
  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const a = a1 + (delta * i) / steps;
    pts.push([C[0] + Math.cos(a) * Math.hypot(S[0] - C[0], S[1] - C[1]), C[1] + Math.sin(a) * Math.hypot(S[0] - C[0], S[1] - C[1])]);
  }
  return pts;
}

/**
 * Flatten POURED.pourFill into exact copper polygons (mil).
 * Returns an array of fill entries: { rings: [ [ [x,y], ... ], ... ] } (each fill entry is even-odd).
 */
function pourFillPolys(pourFill, scale = 10) {
  if (!Array.isArray(pourFill)) return [];
  const out = [];
  for (const fill of pourFill) {
    if (!fill || !Array.isArray(fill.path)) continue;
    const rings = [];
    for (const flat of fill.path) {
      if (!Array.isArray(flat)) continue;
      let i = 0;
      let cur = null;
      let incoming = null;
      const pts = [];
      if (typeof flat[0] === 'number' && typeof flat[1] === 'number') { cur = [flat[0], flat[1]]; pts.push(cur); i = 2; }
      while (i < flat.length) {
        const tok = flat[i];
        if (tok === 'L') {
          i++;
          while (i < flat.length && typeof flat[i] === 'number') {
            const nxt = [flat[i], flat[i + 1]];
            if (cur) incoming = [nxt[0] - cur[0], nxt[1] - cur[1]];
            cur = nxt; pts.push(cur); i += 2;
          }
        } else if (tok === 'ARC') {
          i++;
          const ang = Number(flat[i]);
          const end = [Number(flat[i + 1]), Number(flat[i + 2])];
          i += 3;
          if (cur) {
            const C = arcCenter(cur, end, ang, incoming);
            const ap = sampleArc(cur, end, ang, C);
            for (const p of ap) pts.push(p);
            incoming = ap.length ? [ap[ap.length - 1][0] - (ap.length > 1 ? ap[ap.length - 2][0] : cur[0]), ap[ap.length - 1][1] - (ap.length > 1 ? ap[ap.length - 2][1] : cur[1])] : null;
            cur = end;
          } else { cur = end; pts.push(cur); }
        } else {
          i++;
        }
      }
      if (pts.length >= 2) rings.push(pts.map(([x, y]) => [x * scale, y * scale]));
    }
    if (rings.length) out.push({ rings });
  }
  return out;
}

/** A point is inside a fill entry when the even-odd crossing count over ALL of its rings (outer + holes) is odd. */
function pointInFill(px, py, fill) {
  let odd = false;
  for (const ring of fill.rings) if (pointInRing(px, py, ring)) odd = !odd;
  return odd;
}

/** Minimum distance from a segment (with half-width) to a pour (list of even-odd fill polygons). */
function distSegToPour(x1, y1, x2, y2, halfW, pour) {
  let best = Infinity;
  for (const f of pour) {
    if (pointInFill(x1, y1, f) || pointInFill(x2, y2, f)) return 0;
    for (const ring of f.rings) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        if (segmentsIntersect([x1, y1, x2, y2], [a[0], a[1], b[0], b[1]])) return 0;
        const d = Math.min(pointToSeg(a[0], a[1], x1, y1, x2, y2), pointToSeg(b[0], b[1], x1, y1, x2, y2), pointToSeg(x1, y1, a[0], a[1], b[0], b[1]), pointToSeg(x2, y2, a[0], a[1], b[0], b[1]));
        if (d < best) best = d;
      }
    }
  }
  if (best === Infinity) return null;
  return Math.max(0, best - halfW);
}

/** Minimum distance from a point (radius r) to a pour. */
function distPointToPour(px, py, r, pour) {
  let best = Infinity;
  for (const f of pour) {
    if (pointInFill(px, py, f)) return 0;
    for (const ring of f.rings) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        const d = pointToSeg(px, py, a[0], a[1], b[0], b[1]);
        if (d < best) best = d;
      }
    }
  }
  if (best === Infinity) return null;
  return Math.max(0, best - r);
}

module.exports = {
  ESCAPE_ZONE_MIL,
  pointToSeg,
  distSegToPad,
  distPointToPad,
  distPadToPad,
  distSegToBBox,
  distPointToBBox,
  pointInPad,
  layersOverlap,
  pairDistance,
  polyRings,
  pourFillPolys,
  distSegToPour,
  distPointToPour,
  pointInPolyRings,
  distPointToPoly,
  distSegToPoly,
  distPolyToPoly,
  clearanceOutsideEscape,
};
