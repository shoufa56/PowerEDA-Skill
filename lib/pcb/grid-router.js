'use strict';

const { buildPowerDrcRuleSpec, classifyNet, isHvClearancePair, isLowDeltaBootstrapPair } = require('./rules');

/**
 * Custom Power-Aware 2-Layer Clean PCB Router (Pure Node.js, NO autoRouting!).
 *
 * v2 Power-Electronics & Aesthetics Upgrades:
 *  1. Standardized IPC-2152 trace width tiers (10 / 12 / 24 / 30 / 40 / 60 mil) & tiered clearances
 *     (Signal 10mil, DC Power 12mil, AC Safety 20mil, SW<->FB EMI >= 50mil, Mounting Hole keepouts).
 *  2. Direct-Path-First Geometric Router (straight, 45-degree chamfered H-45-H / V-45-V, mitered L)
 *     so aligned power buses render as razor-straight hand-routed copper highways!
 *  3. Post-A* 45-degree / Orthogonal Path Smoother that eliminates jagged stair-steps and micro-jogs
 *     while strictly verifying clearance along every shortened segment.
 *  4. Routing priority: SW -> High-Current Power Trunks -> BST -> FB (stays 100% Top Layer!) -> EN.
 *  5. Aligned GND stitching vias (prefer straight south drop away from top power bus) + symmetric
 *     obstacle-checked thermal via arrays into the solid Bottom GND Reference Plane.
 */

class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      const t = a[p]; a[p] = a[i]; a[i] = t;
      i = p;
    }
  }
  pop() {
    const a = this.a;
    if (!a.length) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      const n = a.length;
      while (true) {
        let s = i;
        const l = 2 * i + 1, r = l + 1;
        if (l < n && a[l].f < a[s].f) s = l;
        if (r < n && a[r].f < a[s].f) s = r;
        if (s === i) break;
        const t = a[i]; a[i] = a[s]; a[s] = t;
        i = s;
      }
    }
    return top;
  }
}

function getPadHalfExtents(pad) {
  let w = 40, h = 40;
  if (Array.isArray(pad.pad) && pad.pad.length >= 3) {
    w = Number(pad.pad[1]) || 40;
    h = Number(pad.pad[2]) || 40;
  }
  const rotRad = ((Number(pad.rot) || 0) * Math.PI) / 180;
  const c = Math.abs(Math.cos(rotRad));
  const s = Math.abs(Math.sin(rotRad));
  const effW = w * c + h * s;
  const effH = w * s + h * c;
  return { hw: effW / 2, hh: effH / 2 };
}

function distPointToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function orient2d(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegBox(ax, ay, bx, by, px, py) {
  return px >= Math.min(ax, bx) - 1e-9 && px <= Math.max(ax, bx) + 1e-9
    && py >= Math.min(ay, by) - 1e-9 && py <= Math.max(ay, by) + 1e-9;
}

/**
 * True when segments AB and CD intersect (proper crossing, touching endpoint, or collinear overlap).
 */
function segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
  const o1 = orient2d(ax1, ay1, ax2, ay2, bx1, by1);
  const o2 = orient2d(ax1, ay1, ax2, ay2, bx2, by2);
  const o3 = orient2d(bx1, by1, bx2, by2, ax1, ay1);
  const o4 = orient2d(bx1, by1, bx2, by2, ax2, ay2);
  const eps = 1e-9;
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) return true;
  if (Math.abs(o1) <= eps && onSegBox(ax1, ay1, ax2, ay2, bx1, by1)) return true;
  if (Math.abs(o2) <= eps && onSegBox(ax1, ay1, ax2, ay2, bx2, by2)) return true;
  if (Math.abs(o3) <= eps && onSegBox(bx1, by1, bx2, by2, ax1, ay1)) return true;
  if (Math.abs(o4) <= eps && onSegBox(bx1, by1, bx2, by2, ax2, ay2)) return true;
  return false;
}

/**
 * Exact Euclidean distance between two segments. A crossing (including collinear overlap) is 0 —
 * an endpoint-only minimum would report a positive "clearance" for a cross that shorts two nets.
 */
function distSegToSeg(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) return 0;
  return Math.min(
    distPointToSeg(ax1, ay1, bx1, by1, bx2, by2),
    distPointToSeg(ax2, ay2, bx1, by1, bx2, by2),
    distPointToSeg(bx1, by1, ax1, ay1, ax2, ay2),
    distPointToSeg(bx2, by2, ax1, ay1, ax2, ay2)
  );
}

function buildNetMst(pads) {
  if (pads.length <= 1) return [];
  const used = new Array(pads.length).fill(false);
  used[0] = true;
  const edges = [];
  for (let k = 1; k < pads.length; k++) {
    let bestD = Infinity, bu = -1, bv = -1;
    for (let u = 0; u < pads.length; u++) {
      if (!used[u]) continue;
      for (let v = 0; v < pads.length; v++) {
        if (used[v]) continue;
        const d = Math.hypot(pads[u].x - pads[v].x, pads[u].y - pads[v].y);
        if (d < bestD) { bestD = d; bu = u; bv = v; }
      }
    }
    if (bu >= 0 && bv >= 0) {
      used[bv] = true;
      edges.push([pads[bu], pads[bv]]);
    }
  }
  return edges;
}

/**
 * Build power-aware net topology edges:
 * Primary high-current pads connect in left-to-right / MST order FIRST so heavy power current
 * NEVER daisy-chains through tiny auxiliary 0603 pads (C3 boot cap or R1/R2 sense resistors).
 */
function buildPowerNetEdges(net, pads) {
  if (pads.length <= 1) return [];
  const isAuxPad = (p) =>
    /^R\d+$/.test(p.ref) || // Signal/bleed/sense resistors (excludes RS1..RS4 alloy power shunts!)
    p.ref.startsWith('TP') || // Oscilloscope test points
    (net === 'VOUT' && p.ref === 'U2') || // Cascaded Post-LDO taps VOUT cleanly downward from C6!
    (net === 'VBUS' && p.ref === 'D4') || // Shunt TVS taps cleanly off main VBUS bus!
    (net === 'SW' && (p.ref.startsWith('C') || (p.ref === 'U1' && pads.some((q) => q.ref === 'Q1')))) ||
    (net === 'VIN' && p.ref === 'ZD1') || // Zener clamp taps cleanly off VIN!
    (net === 'VIN' && p.ref === 'U1' && (p.hw < 16 || p.hh < 16) && pads.some((q) => q.ref === 'L1')); // Boost IC low-current bias IN pin!

  const primary = pads.filter((p) => !isAuxPad(p));
  const aux = pads.filter((p) => isAuxPad(p));

  if (primary.length < 2) {
    return buildNetMst(pads).map(([a, b]) => ({ a, b, isAux: false }));
  }

  // Sort primary power rail pads left-to-right when they form a linear power bus (VIN, VOUT, VRECT)
  // so the trunk runs cleanly left-to-right without backtracking!
  let edges;
  if (['VIN', 'VOUT', 'VRECT', 'VIN_RAW'].includes(net)) {
    const sorted = [...primary].sort((a, b) => a.x - b.x || a.y - b.y);
    edges = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      edges.push({ a: sorted[i], b: sorted[i + 1], isAux: false });
    }
  } else {
    edges = buildNetMst(primary).map(([a, b]) => ({ a, b, isAux: false }));
  }

  for (const ap of aux) {
    // Master Power Rule — True Kelvin-Sense Feedback:
    // Output divider R2 MUST tap the quiet downstream output capacitor (C5/C6, furthest from noisy L1!),
    // NEVER the noisy inductor L1 or diode D1!
    let pool = primary;
    if (net === 'VOUT' && ap.ref.startsWith('R')) {
      const capPads = primary.filter((pp) => pp.ref.startsWith('C'));
      if (capPads.length) {
        if (ap.ref === 'R2' && capPads.length >= 2) {
          // Pick downstream capacitor (2nd cap or further right) so R2 Kelvin sense bypasses L1 cleanly!
          const sortedCaps = [...capPads].sort((u, v) => u.x - v.x);
          pool = [sortedCaps[Math.min(1, sortedCaps.length - 1)]];
        } else {
          pool = capPads;
        }
      }
    }
    let best = pool[0];
    let bestD = Infinity;
    for (const pp of pool) {
      const d = Math.hypot(ap.x - pp.x, ap.y - pp.y);
      if (d < bestD) { bestD = d; best = pp; }
    }
    // Preserve heavy branch width for power auxiliary stages (U2 LDO input >=50mil IPC-2152, D4 surge TVS)
    const powerBranchMinWidth = (net === 'VOUT' && ap.ref === 'U2') ? 50 : (net === 'VBUS' && ap.ref === 'D4') ? 60 : null;
    edges.push({ a: ap, b: best, isAux: true, powerBranchMinWidth });
  }
  return edges;
}

/**
 * Compute interior angle in degrees [0..180] between ray (V->A) and ray (V->B).
 *   180° = straight, 135° = ideal 45° chamfered corner, 90° = right angle, <88.5° = ACUTE (forbidden!)
 */
function interiorAngleDeg(ax, ay, vx, vy, bx, by) {
  const ux = ax - vx, uy = ay - vy;
  const wx = bx - vx, wy = by - vy;
  const lu = Math.hypot(ux, uy), lw = Math.hypot(wx, wy);
  if (lu < 0.05 || lw < 0.05) return 180;
  const dot = Math.max(-1, Math.min(1, (ux * wx + uy * wy) / (lu * lw)));
  return (Math.acos(dot) * 180) / Math.PI;
}

/**
 * Strict 0° / 45° / 90° / 135° segment angle checker (prevents arbitrary slanted stubs!).
 */
function isCleanAngle(x1, y1, x2, y2, tolDeg = 0.9) {
  const dx = x2 - x1, dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 0.1) return true;
  const deg = (((Math.atan2(dy, dx) * 180) / Math.PI) % 180 + 180) % 180;
  const nearest = Math.round(deg / 45) * 45;
  return Math.abs(deg - nearest) <= tolDeg;
}

/**
 * Proper segment-segment interior intersection test (returns crossing angle in [0..90] if intersecting in interior).
 */
function interiorCrossingAngle(a, b) {
  const rX = a.x2 - a.x1, rY = a.y2 - a.y1;
  const sX = b.x2 - b.x1, sY = b.y2 - b.y1;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-6) return null;
  const qpx = b.x1 - a.x1, qpy = b.y1 - a.y1;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t > 0.02 && t < 0.98 && u > 0.02 && u < 0.98) {
    const lr = Math.hypot(rX, rY), ls = Math.hypot(sX, sY);
    const dot = Math.min(1, Math.abs((rX * sX + rY * sY) / (lr * ls)));
    return (Math.acos(dot) * 180) / Math.PI;
  }
  return null;
}

/**
 * Authoritative PCB routing geometry quality analyzer (shared by router, .epcb2 parser & PCB-03 audit rule!).
 * Measures acute joints (<88.5°), mid-segment acute T-junctions, non-45° slanted segments, and 90° un-mitered L-bends.
 */
function analyzeRoutingAngles(tracks) {
  const segs = (tracks || []).filter((s) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) >= 0.2);
  let oddAngleCount = 0;
  const oddSamples = [];
  for (const s of segs) {
    if (!isCleanAngle(s.x1, s.y1, s.x2, s.y2, 1.2)) {
      oddAngleCount++;
      if (oddSamples.length < 10) {
        oddSamples.push({ net: s.net, layer: s.layer, p1: [+s.x1.toFixed(1), +s.y1.toFixed(1)], p2: [+s.x2.toFixed(1), +s.y2.toFixed(1)] });
      }
    }
  }

  // Group shared vertices per (net, layer)
  const byKey = new Map();
  const addRay = (x, y, ox, oy, net, layer) => {
    const k = `${net}|${layer}|${Math.round(x * 2)},${Math.round(y * 2)}`;
    if (!byKey.has(k)) byKey.set(k, { x, y, net, layer, rays: [] });
    const vx = ox - x, vy = oy - y;
    const len = Math.hypot(vx, vy);
    if (len >= 0.2) byKey.get(k).rays.push({ vx: vx / len, vy: vy / len, len });
  };
  for (const s of segs) {
    addRay(s.x1, s.y1, s.x2, s.y2, s.net || '', s.layer);
    addRay(s.x2, s.y2, s.x1, s.y1, s.net || '', s.layer);
  }

  let acuteJointCount = 0;
  let rightAngleBendCount = 0;
  const acuteSamples = [];
  for (const v of byKey.values()) {
    if (v.rays.length < 2) continue;
    for (let i = 0; i < v.rays.length; i++) {
      for (let j = i + 1; j < v.rays.length; j++) {
        const dot = Math.max(-1, Math.min(1, v.rays[i].vx * v.rays[j].vx + v.rays[i].vy * v.rays[j].vy));
        const deg = (Math.acos(dot) * 180) / Math.PI;
        if (deg < 88.5) {
          acuteJointCount++;
          if (acuteSamples.length < 12) {
            acuteSamples.push({ net: v.net, layer: v.layer, deg: +deg.toFixed(1), x: +v.x.toFixed(1), y: +v.y.toFixed(1) });
          }
        } else if (deg <= 91.5 && v.rays.length === 2) {
          rightAngleBendCount++;
        }
      }
    }
  }

  // Mid-segment acute T-junctions & acute X-crossings on same (net, layer)
  let midAcuteCount = 0;
  for (let i = 0; i < segs.length; i++) {
    const a = segs[i];
    for (let j = 0; j < segs.length; j++) {
      if (i === j) continue;
      const b = segs[j];
      if ((a.net || '') !== (b.net || '') || a.layer !== b.layer) continue;
      const bx = b.x2 - b.x1, by = b.y2 - b.y1;
      const bl2 = bx * bx + by * by;
      if (bl2 < 1) continue;
      const bl = Math.sqrt(bl2);
      for (const [ex, ey, ox, oy] of [[a.x1, a.y1, a.x2, a.y2], [a.x2, a.y2, a.x1, a.y1]]) {
        const t = ((ex - b.x1) * bx + (ey - b.y1) * by) / bl2;
        if (t <= 0.02 || t >= 0.98) continue;
        const px = b.x1 + t * bx, py = b.y1 + t * by;
        if (Math.hypot(ex - px, ey - py) > 2.0) continue;
        const ax = ox - ex, ay = oy - ey;
        const al = Math.hypot(ax, ay);
        if (al < 0.2) continue;
        const dot = Math.min(1, Math.abs((ax * bx + ay * by) / (al * bl)));
        const deg = (Math.acos(dot) * 180) / Math.PI;
        if (deg < 88.5) {
          midAcuteCount++;
          if (acuteSamples.length < 12) {
            acuteSamples.push({ net: a.net, layer: a.layer, deg: +deg.toFixed(1), x: +ex.toFixed(1), y: +ey.toFixed(1), kind: 'mid_t' });
          }
        }
      }
      if (j > i) {
        const crossDeg = interiorCrossingAngle(a, b);
        if (crossDeg != null && crossDeg < 88.5) {
          midAcuteCount++;
          if (acuteSamples.length < 12) {
            acuteSamples.push({ net: a.net, layer: a.layer, deg: +crossDeg.toFixed(1), kind: 'cross' });
          }
        }
      }
    }
  }

  return {
    totalSegments: segs.length,
    acuteJointCount,
    midAcuteCount,
    totalAcuteCount: acuteJointCount + midAcuteCount,
    oddAngleCount,
    rightAngleBendCount,
    acuteSamples,
    oddSamples,
  };
}

/**
 * Generate clean geometric Top-layer path candidates — STRICTLY 0°/45°/90° with 135° obtuse chamfer bends!
 * Axial-entry candidates (exiting A & entering B strictly H or V -> 90°/180° T-junctions at pads, ZERO 45° V-angles!)
 * are ALWAYS ranked FIRST before diagonal-entry fallbacks.
 */
function buildDirectCandidates(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const adx = Math.abs(dx), ady = Math.abs(dy);
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const cands = [];

  // 1. Exact straight line (aligned H, V, or exact 45°)
  if (adx < 0.5 || ady < 0.5 || Math.abs(adx - ady) < 0.5) {
    cands.push([[x1, y1], [x2, y2]]);
    if (adx < 0.5 || ady < 0.5) return cands;
    // For exact 45° pad-to-pad pairs, ALSO provide axial-entry H-45-V / V-45-H fallbacks in case 45° causes acute V at pad!
  }

  // 2. Centered & split axial-entry H-45-H / V-45-V doglegs (exit & enter strictly axial, ONLY 135° obtuse bends!)
  if (adx > ady + 4) {
    const mx = (x1 + x2) / 2;
    const h = ady / 2;
    cands.push([[x1, y1], [mx - sx * h, y1], [mx + sx * h, y2], [x2, y2]]);
    // Early & late 45° shifts (both keep strictly horizontal pad exits/entries!)
    const padBuf = Math.min(24, (adx - ady) * 0.25);
    if (padBuf >= 3) {
      cands.push([[x1, y1], [x1 + sx * padBuf, y1], [x1 + sx * (padBuf + ady), y2], [x2, y2]]);
      cands.push([[x1, y1], [x2 - sx * (padBuf + ady), y1], [x2 - sx * padBuf, y2], [x2, y2]]);
    }
  } else if (ady > adx + 4) {
    const my = (y1 + y2) / 2;
    const h = adx / 2;
    cands.push([[x1, y1], [x1, my - sy * h], [x2, my + sy * h], [x2, y2]]);
    const padBuf = Math.min(24, (ady - adx) * 0.25);
    if (padBuf >= 3) {
      cands.push([[x1, y1], [x1, y1 + sy * padBuf], [x2, y1 + sy * (padBuf + adx)], [x2, y2]]);
      cands.push([[x1, y1], [x1, y2 - sy * (padBuf + adx)], [x2, y2 - sy * padBuf], [x2, y2]]);
    }
  }

  // 3. Generous & medium 45°-mitered L-bends (exit strictly H/V, enter strictly V/H, ONLY 135° obtuse bends!)
  for (const cap of [45, 22, 10, 4]) {
    const m = Math.min(cap, adx * 0.42, ady * 0.42);
    if (m >= 2.5) {
      cands.push([[x1, y1], [x2 - sx * m, y1], [x2, y1 + sy * m], [x2, y2]]);
      cands.push([[x1, y1], [x1, y2 - sy * m], [x1 + sx * m, y2], [x2, y2]]);
    }
  }

  // 4. Single-45° doglegs (only used if strictly verified non-acute against all existing same-net traces!)
  if (adx > ady) {
    cands.push([[x1, y1], [x2 - sx * ady, y1], [x2, y2]]);
    cands.push([[x1, y1], [x1 + sx * ady, y2], [x2, y2]]);
  } else if (ady > adx) {
    cands.push([[x1, y1], [x1, y2 - sy * adx], [x2, y2]]);
    cands.push([[x1, y1], [x2, y1 + sy * adx], [x2, y2]]);
  }

  return cands;
}

/**
 * Route an entire 2-layer power board with standardized widths, clearances, and clean 45° aesthetics.
 */
function routePowerBoard({
  board,
  pads,
  pcbConstraints,
  ruleSpec = null,
  thermalViaZones = [],
  emiKeepouts = [],
  mountingHoles = [],
  perimeterViaFence = null,
  planeNets = ['GND'],
}) {
  const planeNetSet = new Set(planeNets || ['GND']);
  const GRID = 10; // 10 mil (0.254mm) resolution
  const MARGIN = Math.max(35, (ruleSpec?.clearancesMil?.boardOutline || 20) + 15);
  const cols = Math.floor(board.width / GRID) + 1;
  const rows = Math.floor(board.height / GRID) + 1;

  const toGX = (x) => Math.max(0, Math.min(cols - 1, Math.round((x - board.x0) / GRID)));
  const toGY = (y) => Math.max(0, Math.min(rows - 1, Math.round((y - board.y0) / GRID)));
  const toWX = (gx) => board.x0 + gx * GRID;
  const toWY = (gy) => board.y0 + gy * GRID;

  // Resolve standardized widths & clearances from ruleSpec (or fallback to pcbConstraints)
  const presentNets = Array.from(new Set(pads.map((p) => p.net).filter(Boolean)));
  const effectiveRules = ruleSpec || buildPowerDrcRuleSpec('generic', { pcbConstraints }, presentNets);
  const netWidths = effectiveRules.standardizedWidthsMil;
  const clrCfg = effectiveRules.clearancesMil;
  const swToFbMin = Math.max(50, clrCfg.swToFbMin || pcbConstraints?.minSwToFbClearanceMil || 50);

  function clearanceProfileFor(net) {
    // Base (non-HV) profile: +1.5..2.0 mil engineering margin above strict JLCEDA DRC limits so curved
    // track endcaps and grid quantization NEVER trigger borderline clearance DRC.
    // HV pairs (PWR_HV net vs any non-bootstrap net) are additionally enforced at hvTrackToTrack+1 in
    // isClearForNet()/buildGridForNet() via hvPairReq(), using the SAME threshold as PCB_Drc PowerEDA_Clr_HV
    // and the PCB-02 auditor.
    const isHb = (effectiveRules.topology || '') === 'halfbridge';
    const cls = classifyNet(net, isHb ? 'halfbridge' : '');
    if (cls === 'PWR_AC') {
      return { track: (clrCfg.acTrackToTrack || 20) + 2.5, pad: (clrCfg.acTrackToPad || 12) + 2, via: 18 };
    }
    if (cls === 'PWR_MAIN' || cls === 'PWR_SW' || cls === 'GND_PLANE' || cls === 'PWR_HV') {
      return { track: (clrCfg.powerTrackToTrack || 12) + 2.0, pad: (clrCfg.powerTrackToSmdPad || 8) + 1.5, via: 12 };
    }
    return { track: (clrCfg.signalTrackToTrack || 10) + 1.5, pad: 9.0, via: 11 };
  }

  // Keep ALL pads (including NC / empty-net pads!) so we NEVER short over an NC pad!
  const padsByNet = {};
  const allPads = [];
  for (const p of pads) {
    const ext = getPadHalfExtents(p);
    const enriched = { ...p, net: p.net || '', hw: ext.hw, hh: ext.hh };
    allPads.push(enriched);
    if (enriched.net) {
      (padsByNet[enriched.net] = padsByNet[enriched.net] || []).push(enriched);
    }
  }

  // HV half-bridge clearance (mil) — same threshold as PCB_Drc PowerEDA_Clr_HV & PCB-02 auditor.
  // The pairing classifier (who is HV / which pairs are low-delta bootstrap exempt) is SHARED with
  // lib/audit/epcb-parser.js via lib/pcb/rules.js isHvClearancePair(), so the router and the
  // .epcb2 HV statistics can never disagree.
  // One exemption keeps the rule physically routable: pads of the SAME component (intrinsic package
  // pitch, e.g. TO-220 100mil lead pitch / SOIC-8 / 0805) keep the fine-pitch floor.
  const hvClrActive = effectiveRules.topology === 'halfbridge' && clrCfg.hvTrackToTrack;
  let hvThreshold = hvClrActive ? clrCfg.hvTrackToTrack : 0; // DRC exact (23mil); grid uses 1mil rounded cells
  const hvPairReq = (netA, netB) => {
    if (!hvClrActive) return 0;
    // Also enforce hvThreshold on SW↔VB so SW/VB tracks keep >=23mil from C4/C5 opposite pads (matching
    // JLCEDA native PowerEDA_Clr_HV DRC, which applies 23mil to all SW↔foreign-net pairs).
    const a = String(netA || '').toUpperCase();
    const b = String(netB || '').toUpperCase();
    if ((a === 'SW' && b === 'VB') || (a === 'VB' && b === 'SW')) return hvThreshold;
    if (!isHvClearancePair(netA, netB)) return 0;
    return hvThreshold;
  };

  const segments = []; // { net, layer(1|2), x1, y1, x2, y2, width, role }
  const vias = [];     // { net, x, y, drill, dia, role }
  const failedConnections = [];

  // Check if a point/circle (wx, wy, radius) clears outline, mounting holes, foreign pads, foreign tracks, and foreign vias
  function isClearForNet(wx, wy, radius, layer, net, extraClearance = 0, sameComp = null) {
    const sameCompId = sameComp && sameComp.compId != null ? sameComp.compId : null;
    const sameCompRef = sameComp && sameComp.ref ? sameComp.ref : null;
    if (
      wx - radius < board.x0 + MARGIN ||
      wx + radius > board.x0 + board.width - MARGIN ||
      wy - radius < board.y0 + MARGIN ||
      wy + radius > board.y0 + board.height - MARGIN
    ) {
      return false;
    }
    // Mounting hole keepout (BOTH layers!)
    for (const mh of mountingHoles) {
      const mhR = (mh.keepoutMil || 115) + radius + 5;
      if (Math.hypot(wx - mh.x, wy - mh.y) < mhR) return false;
    }

    const prof = clearanceProfileFor(net);
    const padClr = Math.max(7.5, prof.pad + extraClearance);
    const trkClr = Math.max(9.5, prof.track + extraClearance);
    const viaClr = Math.max(9.5, prof.via + extraClearance);

    // Check foreign pads
    const inLocalEscape = !sameComp?.pad || (
      Math.hypot(
        Math.max(0, Math.abs(wx - sameComp.pad.x) - sameComp.pad.hw),
        Math.max(0, Math.abs(wy - sameComp.pad.y) - sameComp.pad.hh)
      ) <= 3.0
    );
    for (const p of allPads) {
      if (p.net === net) continue;
      if (p.layer !== 12 && p.layer !== layer) continue;
      const otherProf = p.net ? clearanceProfileFor(p.net) : prof;
      const isSameComp = inLocalEscape && ((sameCompId != null && p.compId != null && sameCompId === p.compId) || (sameCompRef && p.ref === sameCompRef));
      const hvPairPad = isSameComp ? 0 : hvPairReq(net, p.net);
      const reqPadClr = Math.max(padClr, otherProf.pad + extraClearance, hvPairPad);
      const dx = Math.max(0, Math.abs(wx - p.x) - p.hw);
      const dy = Math.max(0, Math.abs(wy - p.y) - p.hh);
      if (dx * dx + dy * dy < Math.pow(radius + reqPadClr, 2)) return false;
    }
    // Check foreign routed segments
    for (const s of segments) {
      if (s.net === net || s.layer !== layer) continue;
      const otherProf = clearanceProfileFor(s.net);
      const hvPairTrk = hvPairReq(net, s.net);
      const reqTrkClr = Math.max(trkClr, otherProf.track + extraClearance, hvPairTrk);
      const d = distPointToSeg(wx, wy, s.x1, s.y1, s.x2, s.y2);
      if (d < radius + s.width / 2 + reqTrkClr) return false;
    }
    // Check foreign vias
    for (const v of vias) {
      if (v.net === net) continue;
      const otherProf = clearanceProfileFor(v.net);
      const hvPairVia = hvPairReq(net, v.net);
      const reqViaClr = Math.max(viaClr, otherProf.via + extraClearance, hvPairVia);
      const d = Math.hypot(wx - v.x, wy - v.y);
      if (d < radius + v.dia / 2 + reqViaClr) return false;
    }
    return true;
  }

  // Check SW <-> sensitive EMI spacing along a candidate point
  function isEmiClearForSensitive(wx, wy, radius, startPt, goalPt) {
    const nearPin =
      (startPt && Math.hypot(wx - startPt.x, wy - startPt.y) < 95) ||
      (goalPt && Math.hypot(wx - goalPt.x, wy - goalPt.y) < 95);
    if (nearPin) return true;
    for (const s of segments) {
      if (s.net !== 'SW') continue;
      const d = distPointToSeg(wx, wy, s.x1, s.y1, s.x2, s.y2);
      if (d < swToFbMin + s.width / 2 + radius) return false;
    }
    for (const k of emiKeepouts) {
      if (Math.hypot(wx - k.x, wy - k.y) < k.radiusMil) return false;
    }
    return true;
  }

  function isViaClear(wx, wy, dia, net, extraClearance = 2, drill = 14) {
    const r = dia / 2;
    if (!isClearForNet(wx, wy, r, 1, net, extraClearance)) return false;
    if (!isClearForNet(wx, wy, r, 2, net, extraClearance)) return false;
    for (const v of vias) {
      const minCenterDist = Math.max((v.dia + dia) / 2 + 11, (v.drill + drill) / 2 + 18);
      if (Math.hypot(wx - v.x, wy - v.y) < minCenterDist) return false;
    }
    for (const p of allPads) {
      if (p.layer === 12) {
        const minD = Math.max(p.hw, p.hh) + r + 15;
        if (Math.hypot(wx - p.x, wy - p.y) < minD) return false;
      }
    }
    return true;
  }

  function isSegmentClear(x1, y1, x2, y2, width, layer, net, extraClearance = 0, emiOpts = null) {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.max(6, Math.ceil(len / 4));
    for (let i = 0; i <= steps; i++) {
      // Skip exact endpoints (0 and 1) only when checking stubs anchored inside own pad
      if (emiOpts?.skipEnds && (i === 0 || i === steps)) continue;
      const t = i / steps;
      const sx = x1 + (x2 - x1) * t;
      const sy = y1 + (y2 - y1) * t;
      if (!isClearForNet(sx, sy, width / 2, layer, net, extraClearance, emiOpts && emiOpts.sameComp)) return false;
      if (emiOpts?.isSensitive && !isEmiClearForSensitive(sx, sy, width / 2, emiOpts.startPt, emiOpts.goalPt)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Evaluate whether a candidate sequence of same-layer segments introduces ANY acute angle (< 88.5°),
   * mid-segment acute T-junction, acute X-crossing, or non-45° slanted segment — both internally AND
   * against every already-routed segment on the same (net, layer)!
   */
  function evaluateChainAngles(chainSegs, net) {
    let minInternalDeg = 180;
    let minJunctionDeg = 180;
    let hasOddAngle = false;
    const validSegs = chainSegs.filter((s) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) >= 0.2);

    for (let i = 0; i < validSegs.length; i++) {
      const a = validSegs[i];
      if (!isCleanAngle(a.x1, a.y1, a.x2, a.y2, 1.0)) hasOddAngle = true;
      if (i > 0) {
        const prev = validSegs[i - 1];
        if (prev.layer === a.layer && Math.hypot(prev.x2 - a.x1, prev.y2 - a.y1) <= 1.5) {
          const deg = interiorAngleDeg(prev.x1, prev.y1, a.x1, a.y1, a.x2, a.y2);
          if (deg < minInternalDeg) minInternalDeg = deg;
        }
      }
    }

    // Check against already committed same-net segments on the same layer
    const sameNetSegs = segments.filter((s) => s.net === net && Math.hypot(s.x2 - s.x1, s.y2 - s.y1) >= 0.2);
    for (const a of validSegs) {
      const ax = a.x2 - a.x1, ay = a.y2 - a.y1;
      const al = Math.hypot(ax, ay);
      for (const b of sameNetSegs) {
        if (b.layer !== a.layer) continue;
        const bx = b.x2 - b.x1, by = b.y2 - b.y1;
        const bl2 = bx * bx + by * by;
        const bl = Math.sqrt(bl2);

        // 1. Shared vertex angle check (all 4 endpoint pairs)
        for (const [axp, ayp, aox, aoy] of [[a.x1, a.y1, a.x2, a.y2], [a.x2, a.y2, a.x1, a.y1]]) {
          for (const [bxp, byp, box, boy] of [[b.x1, b.y1, b.x2, b.y2], [b.x2, b.y2, b.x1, b.y1]]) {
            if (Math.hypot(axp - bxp, ayp - byp) <= 2.2) {
              const deg = interiorAngleDeg(aox, aoy, axp, ayp, box, boy);
              if (deg < minJunctionDeg) minJunctionDeg = deg;
            }
          }
          // 2. Endpoint of A lands on interior of B (T-junction)
          const t = ((axp - b.x1) * bx + (ayp - b.y1) * by) / bl2;
          if (t > 0.02 && t < 0.98) {
            const px = b.x1 + t * bx, py = b.y1 + t * by;
            if (Math.hypot(axp - px, ayp - py) <= 2.2) {
              const dot = Math.min(1, Math.abs(((aox - axp) * bx + (aoy - ayp) * by) / (al * bl)));
              const deg = (Math.acos(dot) * 180) / Math.PI;
              if (deg < minJunctionDeg) minJunctionDeg = deg;
            }
          }
        }
        // 3. Endpoint of B lands on interior of A
        const al2 = al * al;
        for (const [bxp, byp, box, boy] of [[b.x1, b.y1, b.x2, b.y2], [b.x2, b.y2, b.x1, b.y1]]) {
          const t = ((bxp - a.x1) * ax + (byp - a.y1) * ay) / al2;
          if (t > 0.02 && t < 0.98) {
            const px = a.x1 + t * ax, py = a.y1 + t * ay;
            if (Math.hypot(bxp - px, byp - py) <= 2.2) {
              const dot = Math.min(1, Math.abs(((box - bxp) * ax + (boy - byp) * ay) / (bl * al)));
              const deg = (Math.acos(dot) * 180) / Math.PI;
              if (deg < minJunctionDeg) minJunctionDeg = deg;
            }
          }
        }
        // 4. Proper X-crossing in interiors
        const crossDeg = interiorCrossingAngle(a, b);
        if (crossDeg != null && crossDeg < minJunctionDeg) minJunctionDeg = crossDeg;
      }
    }
    return {
      minInternalDeg,
      minJunctionDeg,
      hasOddAngle,
      hasAcute: minInternalDeg < 88.5 || minJunctionDeg < 88.5,
      isObtuse: minInternalDeg >= 133 && minJunctionDeg >= 88.5 && !hasOddAngle,
    };
  }

  /**
   * Build a 100% clean 0°/45°/90° transition from an arbitrary off-grid pad coordinate (px, py)
   * to a grid anchor (tx, ty) — NEVER emits an arbitrary-angle slanted stub!
   */
  function buildCleanPadStubs(px, py, tx, ty, width, layer, net, outDir = null) {
    const dx = tx - px, dy = ty - py;
    const adx = Math.abs(dx), ady = Math.abs(dy);
    if (Math.hypot(dx, dy) < 0.3) return [];
    if (isCleanAngle(px, py, tx, ty, 0.8)) {
      return [{ net, layer, x1: px, y1: py, x2: tx, y2: ty, width }];
    }
    // Construct axial-out + 45° chamfer (strictly 135° obtuse bend!)
    const sx = Math.sign(dx), sy = Math.sign(dy);
    const cands = [];
    if (adx > ady) {
      // Exit horizontally along y=py, then 45° to (tx, ty)
      cands.push([[px, py], [tx - sx * ady, py], [tx, ty]]);
      cands.push([[px, py], [px + sx * ady, ty], [tx, ty]]);
    } else {
      // Exit vertically along x=px, then 45° to (tx, ty)
      cands.push([[px, py], [px, ty - sy * adx], [tx, ty]]);
      cands.push([[px, py], [tx, py + sy * adx], [tx, ty]]);
    }
    // Always prefer axial-first exit from the pad (cands[0]) -> NEVER exit pad at 45° unless blocked!
    for (const pts of cands) {
      const segList = [];
      let ok = true;
      for (let i = 0; i < pts.length - 1; i++) {
        if (Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) < 0.2) continue;
        if (!isSegmentClear(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], width, layer, net, 0, { skipEnds: i === 0 })) {
          ok = false; break;
        }
        segList.push({ net, layer, x1: pts[i][0], y1: pts[i][1], x2: pts[i + 1][0], y2: pts[i + 1][1], width });
      }
      if (ok && segList.length && !evaluateChainAngles(segList, net).hasAcute) return segList;
    }
    // Fallback to first clean axial+45° candidate (still strictly 0°/45°/90°!)
    const pts = cands[0];
    const out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      if (Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) >= 0.2) {
        out.push({ net, layer, x1: pts[i][0], y1: pts[i][1], x2: pts[i + 1][0], y2: pts[i + 1][1], width });
      }
    }
    return out;
  }

  // Clean axial pad escape (outward from component body center, ZERO arbitrary-angle slanted stubs!)
  function computePadEntry(pad, traceWidth) {
    const isFinePitch = pad.hw < 14 || pad.hh < 14;
    const neckWidth = isFinePitch ? Math.min(traceWidth, Math.max(10, Math.floor(Math.min(pad.hw, pad.hh) * 1.55))) : traceWidth;
    const gx0 = toGX(pad.x), gy0 = toGY(pad.y);
    const padLayer = pad.layer === 2 ? 2 : 1;

    let dirs;
    if (pad.compX != null && pad.compY != null) {
      const vx = pad.x - pad.compX;
      const vy = pad.y - pad.compY;
      if (Math.abs(vy) >= Math.abs(vx)) {
        const sy = vy >= 0 ? 1 : -1;
        const sx = vx >= 0 ? 1 : -1;
        dirs = [[0, sy], [sx, 0], [-sx, 0], [0, -sy]];
      } else {
        const sx = vx >= 0 ? 1 : -1;
        const sy = vy >= 0 ? 1 : -1;
        dirs = [[sx, 0], [0, sy], [0, -sy], [-sx, 0]];
      }
    } else {
      dirs = pad.hh >= pad.hw
        ? [[0, 1], [0, -1], [1, 0], [-1, 0]]
        : [[1, 0], [-1, 0], [0, 1], [0, -1]];
    }

    if (!isFinePitch && isClearForNet(toWX(gx0), toWY(gy0), traceWidth / 2, padLayer, pad.net, 0, { ref: pad.ref, compId: pad.compId })) {
      const wx0 = toWX(gx0), wy0 = toWY(gy0);
      const stubs = buildCleanPadStubs(pad.x, pad.y, wx0, wy0, neckWidth, padLayer, pad.net, dirs[0]);
      return { gx: gx0, gy: gy0, wx: wx0, wy: wy0, layer: padLayer, isFinePitch, stubs, outDir: dirs[0] };
    }

    for (const [dx, dy] of dirs) {
      for (let dist = 1; dist <= 14; dist++) {
        const tx = gx0 + dx * dist;
        const ty = gy0 + dy * dist;
        const wx = toWX(tx), wy = toWY(ty);
        if (!isClearForNet(wx, wy, traceWidth / 2, padLayer, pad.net, 0, { ref: pad.ref, compId: pad.compId })) continue;
        const stubs = buildCleanPadStubs(pad.x, pad.y, wx, wy, neckWidth, padLayer, pad.net, [dx, dy]);
        let ok = stubs.length > 0;
        for (let k = 0; k < stubs.length; k++) {
          if (!isSegmentClear(stubs[k].x1, stubs[k].y1, stubs[k].x2, stubs[k].y2, neckWidth, padLayer, pad.net, 0, { skipEnds: k === 0, sameComp: { ref: pad.ref, compId: pad.compId } })) {
            ok = false; break;
          }
        }
        if (!ok) continue;
        return {
          gx: tx,
          gy: ty,
          wx,
          wy,
          layer: padLayer,
          isFinePitch,
          stubs,
          outDir: [dx, dy],
        };
      }
    }
    const wx0 = toWX(gx0), wy0 = toWY(gy0);
    return {
      gx: gx0,
      gy: gy0,
      wx: wx0,
      wy: wy0,
      layer: padLayer,
      isFinePitch,
      stubs: buildCleanPadStubs(pad.x, pad.y, wx0, wy0, neckWidth, padLayer, pad.net, dirs[0]),
      outDir: dirs[0],
    };
  }

  /**
   * Direct-Path-First Clean Geometric Router (Top Layer, 0 vias, STRICTLY >= 135° obtuse bends & 0 acute junctions!).
   */
  function tryCleanDirectRoute(pA, pB, entryA, entryB, width, net, isSensitive) {
    if (entryA.layer !== 1 || entryB.layer !== 1) return null;
    const emiOpts = { isSensitive, startPt: pA, goalPt: pB, skipEnds: false };

    const pairs = [];
    if (!entryA.isFinePitch && !entryB.isFinePitch) {
      pairs.push({ x1: pA.x, y1: pA.y, x2: pB.x, y2: pB.y, useStubs: false });
    }
    // Also try clean axial escape out of fine-pitch pad (e.g. U1 pin exits straight 18mil, then clean 45° to pB!)
    if (entryA.isFinePitch && !entryB.isFinePitch && entryA.outDir) {
      const [ox, oy] = entryA.outDir;
      for (const d of [18, 26, 36]) {
        const ax = pA.x + ox * d, ay = pA.y + oy * d;
        const nw = Math.min(width, Math.max(10, Math.floor(Math.min(pA.hw, pA.hh) * 1.55)));
        if (isSegmentClear(pA.x, pA.y, ax, ay, nw, 1, net, 0, { skipEnds: true }) && isClearForNet(ax, ay, width / 2, 1, net, 0)) {
          pairs.push({
            x1: ax, y1: ay, x2: pB.x, y2: pB.y, useStubs: false,
            preStubs: [{ net, layer: 1, x1: pA.x, y1: pA.y, x2: ax, y2: ay, width: nw }],
          });
        }
      }
    }
    if (entryB.isFinePitch && !entryA.isFinePitch && entryB.outDir) {
      const [ox, oy] = entryB.outDir;
      for (const d of [18, 26, 36]) {
        const bx = pB.x + ox * d, by = pB.y + oy * d;
        const nw = Math.min(width, Math.max(10, Math.floor(Math.min(pB.hw, pB.hh) * 1.55)));
        if (isSegmentClear(pB.x, pB.y, bx, by, nw, 1, net, 0, { skipEnds: true }) && isClearForNet(bx, by, width / 2, 1, net, 0)) {
          pairs.push({
            x1: pA.x, y1: pA.y, x2: bx, y2: by, useStubs: false,
            postStubs: [{ net, layer: 1, x1: bx, y1: by, x2: pB.x, y2: pB.y, width: nw }],
          });
        }
      }
    }
    pairs.push({ x1: entryA.wx, y1: entryA.wy, x2: entryB.wx, y2: entryB.wy, useStubs: true });

    let bestAcceptable = null;
    for (const pair of pairs) {
      const cands = buildDirectCandidates(pair.x1, pair.y1, pair.x2, pair.y2);
      for (const pts of cands) {
        let ok = true;
        const segs = [];
        for (let i = 0; i < pts.length - 1; i++) {
          if (Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) < 0.3) continue;
          if (!isSegmentClear(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], width, 1, net, 0.5, {
            ...emiOpts,
            skipEnds: !pair.useStubs && !pair.preStubs && i === 0 || !pair.useStubs && !pair.postStubs && i === pts.length - 2,
          })) {
            ok = false; break;
          }
          segs.push({ layer: 1, x1: pts[i][0], y1: pts[i][1], x2: pts[i + 1][0], y2: pts[i + 1][1] });
        }
        if (!ok || !segs.length) continue;

        const fullChain = [
          ...(pair.preStubs || (pair.useStubs ? entryA.stubs : [])),
          ...segs.map((s) => ({ ...s, net, width })),
          ...(pair.postStubs || (pair.useStubs ? [...entryB.stubs].reverse().map((s) => ({ ...s, x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1 })) : [])),
        ];
        const ang = evaluateChainAngles(fullChain, net);
        if (ang.hasAcute || ang.hasOddAngle) continue;

        const resObj = {
          segs,
          pathVias: [],
          usedDirectExact: !pair.useStubs,
          extraStubs: [...(pair.preStubs || []), ...(pair.postStubs || [])],
        };
        // Immediately return the first strictly obtuse (>=135°) clean route!
        if (ang.isObtuse) return resObj;
        if (!bestAcceptable) bestAcceptable = resObj;
      }
    }
    return bestAcceptable;
  }

  /**
   * Replace any unavoidable 90° bend in a polyline with a clean 135°–135° 45°-chamfered bevel!
   */
  function miterRightAngles(pts, width, layer, net, emiOpts) {
    if (pts.length < 3) return pts;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const prev = out[out.length - 1];
      const cur = pts[i];
      const next = pts[i + 1];
      const deg = interiorAngleDeg(prev[0], prev[1], cur[0], cur[1], next[0], next[1]);
      if (deg >= 84 && deg <= 96) {
        const l1 = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
        const l2 = Math.hypot(next[0] - cur[0], next[1] - cur[1]);
        let mitered = false;
        for (const cap of [24, 14, 8, 4]) {
          const m = Math.min(cap, l1 * 0.4, l2 * 0.4);
          if (m < 2.5) continue;
          const p1 = [cur[0] - ((cur[0] - prev[0]) / l1) * m, cur[1] - ((cur[1] - prev[1]) / l1) * m];
          const p2 = [cur[0] + ((next[0] - cur[0]) / l2) * m, cur[1] + ((next[1] - cur[1]) / l2) * m];
          if (isCleanAngle(p1[0], p1[1], p2[0], p2[1], 1.0) && isSegmentClear(p1[0], p1[1], p2[0], p2[1], width, layer, net, 0.5, emiOpts)) {
            out.push(p1, p2);
            mitered = true;
            break;
          }
        }
        if (!mitered) out.push(cur);
      } else {
        out.push(cur);
      }
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  /**
   * Post-A* Path Smoother: replaces jagged multi-step A* zigzags with clean H / V / 45° shortcuts,
   * strictly enforcing >= 133° obtuse internal bends, 0 acute same-net junctions, and automatic 90° beveling!
   */
  function smoothSegments(rawSegs, width, net, isSensitive, startPt, goalPt, preStubs = [], postStubs = []) {
    if (rawSegs.length <= 1) return rawSegs;
    const emiOpts = { isSensitive, startPt, goalPt, skipEnds: false };
    const result = [];

    // Group contiguous same-layer segments into vertex chains
    let idx = 0;
    while (idx < rawSegs.length) {
      const layer = rawSegs[idx].layer;
      const isFirstChain = idx === 0;
      const pts = [[rawSegs[idx].x1, rawSegs[idx].y1]];
      while (idx < rawSegs.length && rawSegs[idx].layer === layer) {
        pts.push([rawSegs[idx].x2, rawSegs[idx].y2]);
        idx++;
      }
      const isLastChain = idx >= rawSegs.length;

      // Helper to verify shortcut segment(s) don't introduce acute bends at join vertices!
      const shortcutAngleOk = (curSmoothed, candPts, nextIdx) => {
        const testSegs = [];
        if (curSmoothed.length >= 2) {
          const pPrev = curSmoothed[curSmoothed.length - 2];
          const pCur = curSmoothed[curSmoothed.length - 1];
          testSegs.push({ layer, x1: pPrev[0], y1: pPrev[1], x2: pCur[0], y2: pCur[1] });
        } else if (isFirstChain && preStubs.length) {
          const st = preStubs[preStubs.length - 1];
          testSegs.push({ layer: st.layer, x1: st.x1, y1: st.y1, x2: st.x2, y2: st.y2 });
        }
        for (let k = 0; k < candPts.length - 1; k++) {
          testSegs.push({ layer, x1: candPts[k][0], y1: candPts[k][1], x2: candPts[k + 1][0], y2: candPts[k + 1][1] });
        }
        if (nextIdx < pts.length - 1) {
          testSegs.push({ layer, x1: pts[nextIdx][0], y1: pts[nextIdx][1], x2: pts[nextIdx + 1][0], y2: pts[nextIdx + 1][1] });
        } else if (isLastChain && postStubs.length) {
          const st = postStubs[0];
          testSegs.push({ layer: st.layer, x1: st.x2, y1: st.y2, x2: st.x1, y2: st.y1 });
        }
        const evalA = evaluateChainAngles(testSegs, net);
        return !evalA.hasAcute && !evalA.hasOddAngle && evalA.minInternalDeg >= 133;
      };

      // Greedy farthest clean-angle shortcut pass (strictly >= 133° bends!)
      const smoothed = [pts[0]];
      let i = 0;
      while (i < pts.length - 1) {
        let jumped = false;
        for (let j = pts.length - 1; j > i + 1; j--) {
          const [ax, ay] = pts[i];
          const [bx, by] = pts[j];
          if (isCleanAngle(ax, ay, bx, by, 0.8) && isSegmentClear(ax, ay, bx, by, width, layer, net, 0.5, emiOpts)) {
            if (shortcutAngleOk(smoothed, [[ax, ay], [bx, by]], j)) {
              smoothed.push([bx, by]);
              i = j;
              jumped = true;
              break;
            }
          }
          if (j >= i + 3) {
            const cands = buildDirectCandidates(ax, ay, bx, by).slice(0, 6);
            for (const c of cands) {
              let ok = true;
              for (let k = 0; k < c.length - 1; k++) {
                if (!isSegmentClear(c[k][0], c[k][1], c[k + 1][0], c[k + 1][1], width, layer, net, 0.5, emiOpts)) {
                  ok = false; break;
                }
              }
              if (ok && shortcutAngleOk(smoothed, c, j)) {
                for (let k = 1; k < c.length; k++) smoothed.push(c[k]);
                i = j;
                jumped = true;
                break;
              }
            }
            if (jumped) break;
          }
        }
        if (!jumped) {
          smoothed.push(pts[i + 1]);
          i++;
        }
      }

      // Collapse collinear consecutive vertices, then miter any remaining 90° corners into 135°-135° bevels!
      const dedup = [smoothed[0]];
      for (let k = 1; k < smoothed.length - 1; k++) {
        const prev = dedup[dedup.length - 1];
        const cur = smoothed[k];
        const next = smoothed[k + 1];
        const cross = (cur[0] - prev[0]) * (next[1] - cur[1]) - (cur[1] - prev[1]) * (next[0] - cur[0]);
        if (Math.abs(cross) > 0.5) dedup.push(cur);
      }
      dedup.push(smoothed[smoothed.length - 1]);
      const cleanPts = miterRightAngles(dedup, width, layer, net, emiOpts);

      for (let k = 0; k < cleanPts.length - 1; k++) {
        if (Math.hypot(cleanPts[k + 1][0] - cleanPts[k][0], cleanPts[k + 1][1] - cleanPts[k][1]) >= 0.3) {
          result.push({
            layer,
            x1: cleanPts[k][0],
            y1: cleanPts[k][1],
            x2: cleanPts[k + 1][0],
            y2: cleanPts[k + 1][1],
          });
        }
      }
    }
    return result;
  }

  // Build A* obstacle + EMI penalty grid for one net
  function buildGridForNet(net, width, isSensitive, startPt = null, goalPt = null) {
    const r = width / 2;
    const prof = clearanceProfileFor(net);
    const blocked = [new Uint8Array(cols * rows), new Uint8Array(cols * rows)];
    const emiCost = new Float32Array(cols * rows);

    // 1. Board edge margin
    const mCells = Math.ceil((MARGIN + r) / GRID);
    for (let l = 0; l < 2; l++) {
      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          if (gx < mCells || gx >= cols - mCells || gy < mCells || gy >= rows - mCells) {
            blocked[l][gy * cols + gx] = 1;
          }
        }
      }
    }

    // 1b. Mounting hole keepout zones (both layers)
    for (const mh of mountingHoles) {
      const rad = (mh.keepoutMil || 115) + r + 5;
      const minX = Math.max(0, Math.floor((mh.x - rad - board.x0) / GRID));
      const maxX = Math.min(cols - 1, Math.ceil((mh.x + rad - board.x0) / GRID));
      const minY = Math.max(0, Math.floor((mh.y - rad - board.y0) / GRID));
      const maxY = Math.min(rows - 1, Math.ceil((mh.y + rad - board.y0) / GRID));
      for (let gy = minY; gy <= maxY; gy++) {
        const wy = toWY(gy);
        for (let gx = minX; gx <= maxX; gx++) {
          const wx = toWX(gx);
          if (Math.hypot(wx - mh.x, wy - mh.y) < rad) {
            const idx = gy * cols + gx;
            blocked[0][idx] = 1;
            blocked[1][idx] = 1;
          }
        }
      }
    }

    // 2. Foreign pads (exact rounded-corner Euclidean distance!)
    for (const p of allPads) {
      if (p.net === net) continue;
      const otherProf = p.net ? clearanceProfileFor(p.net) : prof;
      const baseClr = Math.max(prof.pad, otherProf.pad);
      const fullClr = Math.max(baseClr, hvPairReq(net, p.net));
      const sameStartComp = Boolean(startPt && startPt.ref && p.ref === startPt.ref);
      const sameGoalComp = Boolean(goalPt && goalPt.ref && p.ref === goalPt.ref);
      const rx = p.hw + r + fullClr;
      const ry = p.hh + r + fullClr;
      const minX = Math.max(0, Math.floor((p.x - rx - board.x0) / GRID));
      const maxX = Math.min(cols - 1, Math.ceil((p.x + rx - board.x0) / GRID));
      const minY = Math.max(0, Math.floor((p.y - ry - board.y0) / GRID));
      const maxY = Math.min(rows - 1, Math.ceil((p.y + ry - board.y0) / GRID));
      for (let gy = minY; gy <= maxY; gy++) {
        const wy = toWY(gy);
        const dy = Math.max(0, Math.abs(wy - p.y) - p.hh);
        const dy2 = dy * dy;
        for (let gx = minX; gx <= maxX; gx++) {
          const wx = toWX(gx);
          const dx = Math.max(0, Math.abs(wx - p.x) - p.hw);
          const inLocalEsc =
            (sameStartComp && Math.hypot(Math.max(0, Math.abs(wx - startPt.x) - (startPt.hw || 0)), Math.max(0, Math.abs(wy - startPt.y) - (startPt.hh || 0))) <= 3.0) ||
            (sameGoalComp && Math.hypot(Math.max(0, Math.abs(wx - goalPt.x) - (goalPt.hw || 0)), Math.max(0, Math.abs(wy - goalPt.y) - (goalPt.hh || 0))) <= 3.0);
          const effClr = inLocalEsc ? baseClr : fullClr;
          if (dx * dx + dy2 >= Math.pow(r + effClr, 2)) continue;
          const idx = gy * cols + gx;
          if (p.layer === 12 || p.layer === 1) blocked[0][idx] = 1;
          if (p.layer === 12 || p.layer === 2) blocked[1][idx] = 1;
        }
      }
    }

    // 3. Foreign segments + SW EMI repulsion field
    for (const s of segments) {
      if (s.net === net) continue;
      const lIdx = s.layer === 2 ? 1 : 0;
      const otherProf = clearanceProfileFor(s.net);
      const clr = Math.max(prof.track, otherProf.track, hvPairReq(net, s.net));
      const rad = s.width / 2 + r + clr;
      const isSwSeg = s.net === 'SW';
      const scanRad = (isSensitive && isSwSeg) ? Math.max(rad, swToFbMin + 60) : rad;
      const minX = Math.max(0, Math.floor((Math.min(s.x1, s.x2) - scanRad - board.x0) / GRID));
      const maxX = Math.min(cols - 1, Math.ceil((Math.max(s.x1, s.x2) + scanRad - board.x0) / GRID));
      const minY = Math.max(0, Math.floor((Math.min(s.y1, s.y2) - scanRad - board.y0) / GRID));
      const maxY = Math.min(rows - 1, Math.ceil((Math.max(s.y1, s.y2) + scanRad - board.y0) / GRID));
      for (let gy = minY; gy <= maxY; gy++) {
        const wy = toWY(gy);
        for (let gx = minX; gx <= maxX; gx++) {
          const wx = toWX(gx);
          const d = distPointToSeg(wx, wy, s.x1, s.y1, s.x2, s.y2);
          const idx = gy * cols + gx;
          if (d < rad) blocked[lIdx][idx] = 1;
          if (isSwSeg && !hvClrActive && d < s.width / 2 + 25) blocked[1][idx] = 1; // HV boards: bottom PGND plane clearance governed by hvPairReq
          if (isSensitive && isSwSeg) {
            const nearPin =
              (startPt && Math.hypot(wx - startPt.x, wy - startPt.y) < 95) ||
              (goalPt && Math.hypot(wx - goalPt.x, wy - goalPt.y) < 95);
            if (!nearPin && d < swToFbMin + s.width / 2 + r) {
              blocked[0][idx] = 1;
              blocked[1][idx] = 1;
            } else if (d < swToFbMin + 60) {
              emiCost[idx] += 60;
            }
          }
        }
      }
    }

    // 4. Foreign vias (both layers)
    for (const v of vias) {
      if (v.net === net) continue;
      const otherProf = clearanceProfileFor(v.net);
      const clr = Math.max(prof.via, otherProf.via, hvPairReq(net, v.net));
      const rad = v.dia / 2 + r + clr;
      const minX = Math.max(0, Math.floor((v.x - rad - board.x0) / GRID));
      const maxX = Math.min(cols - 1, Math.ceil((v.x + rad - board.x0) / GRID));
      const minY = Math.max(0, Math.floor((v.y - rad - board.y0) / GRID));
      const maxY = Math.min(rows - 1, Math.ceil((v.y + rad - board.y0) / GRID));
      for (let gy = minY; gy <= maxY; gy++) {
        const wy = toWY(gy);
        for (let gx = minX; gx <= maxX; gx++) {
          const wx = toWX(gx);
          if (Math.hypot(wx - v.x, wy - v.y) < rad) {
            const idx = gy * cols + gx;
            blocked[0][idx] = 1;
            blocked[1][idx] = 1;
          }
        }
      }
    }

    // 5. Inductor magnetic EMI keepout for sensitive nets
    if (isSensitive && emiKeepouts.length) {
      for (const k of emiKeepouts) {
        const minX = Math.max(0, Math.floor((k.x - k.radiusMil - board.x0) / GRID));
        const maxX = Math.min(cols - 1, Math.ceil((k.x + k.radiusMil - board.x0) / GRID));
        const minY = Math.max(0, Math.floor((k.y - k.radiusMil - board.y0) / GRID));
        const maxY = Math.min(rows - 1, Math.ceil((k.y + k.radiusMil - board.y0) / GRID));
        for (let gy = minY; gy <= maxY; gy++) {
          const wy = toWY(gy);
          for (let gx = minX; gx <= maxX; gx++) {
            const wx = toWX(gx);
            if (Math.hypot(wx - k.x, wy - k.y) < k.radiusMil) {
              emiCost[gy * cols + gx] += 70;
            }
          }
        }
      }
    }

    // 3b. Mark existing SAME-NET segment orientations so strict anti-acute A* NEVER crosses/T-joins same-net trunks at 45°!
    //     bit 1 = H, bit 2 = V, bit 4 = Diag (+45°), bit 8 = Diag (-45°)
    const sameNetAxis = [new Uint8Array(cols * rows), new Uint8Array(cols * rows)];
    for (const s of segments) {
      if (s.net !== net) continue;
      const lIdx = s.layer === 2 ? 1 : 0;
      const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
      const len = Math.hypot(dx, dy);
      if (len < 0.5) continue;
      let bit = 0;
      if (Math.abs(dy) < 0.5) bit = 1;
      else if (Math.abs(dx) < 0.5) bit = 2;
      else if (dx * dy > 0) bit = 4;
      else bit = 8;
      const steps = Math.max(2, Math.ceil(len / (GRID * 0.5)));
      for (let i = 0; i <= steps; i++) {
        const wx = s.x1 + (dx * i) / steps;
        const wy = s.y1 + (dy * i) / steps;
        const gx = toGX(wx), gy = toGY(wy);
        sameNetAxis[lIdx][gy * cols + gx] |= bit;
      }
    }

    return { blocked, emiCost, sameNetAxis };
  }

  /**
   * Direct Perpendicular T-Tap to Existing Same-Net Trunk:
   * Lets auxiliary branches (R14->Q2_S, U1.6->SW, D4->VBUS, U2.3->VOUT, TP_*) connect straight
   * at an exact 90° perpendicular T-junction into the nearest H/V trunk — ZERO 45° acute T-joins!
   */
  function tryPerpendicularTrunkTap(pFrom, entryFrom, width, net, isSensitive) {
    if (entryFrom.layer !== 1) return null;
    const trunks = segments.filter((s) => s.net === net && s.layer === 1 && Math.hypot(s.x2 - s.x1, s.y2 - s.y1) >= 20);
    if (!trunks.length) return null;
    const emiOpts = { isSensitive, startPt: pFrom, goalPt: pFrom, skipEnds: false };

    const startVariants = [];
    if (!entryFrom.isFinePitch) {
      startVariants.push({ x: pFrom.x, y: pFrom.y, preStubs: [] });
    }
    if (entryFrom.isFinePitch && entryFrom.outDir) {
      const [ox, oy] = entryFrom.outDir;
      const nw = Math.min(width, Math.max(10, Math.floor(Math.min(pFrom.hw, pFrom.hh) * 1.55)));
      for (const d of [18, 28]) {
        const ax = pFrom.x + ox * d, ay = pFrom.y + oy * d;
        if (isSegmentClear(pFrom.x, pFrom.y, ax, ay, nw, 1, net, 0, { skipEnds: true }) && isClearForNet(ax, ay, width / 2, 1, net, 0)) {
          startVariants.push({ x: ax, y: ay, preStubs: [{ net, layer: 1, x1: pFrom.x, y1: pFrom.y, x2: ax, y2: ay, width: nw }] });
        }
      }
    }

    const candidates = [];
    for (const sv of startVariants) {
      for (const t of trunks) {
        const isH = Math.abs(t.y1 - t.y2) < 0.2;
        const isV = Math.abs(t.x1 - t.x2) < 0.2;
        if (!isH && !isV) continue;
        if (isH) {
          const minX = Math.min(t.x1, t.x2) + 8, maxX = Math.max(t.x1, t.x2) - 8;
          if (maxX <= minX) continue;
          const clampedX = Math.max(minX, Math.min(maxX, sv.x));
          const tapXList = [clampedX];
          if (Math.abs(sv.x - clampedX) > 2) tapXList.push(Number(((minX + maxX) / 2).toFixed(1)));
          for (const tx of tapXList) {
            const ty = t.y1;
            const d = Math.hypot(tx - sv.x, ty - sv.y);
            if (d < 8 || d > 950) continue;
            // Construct strictly vertical arrival at (tx, ty) so T-junction on horizontal trunk is EXACTLY 90°!
            const dy = ty - sv.y, dx = tx - sv.x;
            const sy = Math.sign(dy), sx = Math.sign(dx);
            const adx = Math.abs(dx), ady = Math.abs(dy);
            const pathList = [];
            if (adx < 0.5) {
              pathList.push([[sv.x, sv.y], [tx, ty]]);
            } else if (ady > adx + 12) {
              // H/V/45° arriving strictly vertically into (tx, ty)!
              const buf = Math.min(20, (ady - adx) * 0.45);
              pathList.push([[sv.x, sv.y], [sv.x, sv.y + sy * buf], [tx, sv.y + sy * (buf + adx)], [tx, ty]]);
              pathList.push([[sv.x, sv.y], [tx - sx * Math.min(20, adx * 0.4), sv.y], [tx, sv.y + sy * Math.min(20, adx * 0.4)], [tx, ty]]);
            } else if (ady >= 16) {
              const m = Math.min(24, adx * 0.4, ady * 0.45);
              if (m >= 4) pathList.push([[sv.x, sv.y], [tx - sx * m, sv.y], [tx, sv.y + sy * m], [tx, ty]]);
            }
            for (const pts of pathList) candidates.push({ dist: d, pts, preStubs: sv.preStubs });
          }
        } else if (isV) {
          const minY = Math.min(t.y1, t.y2) + 8, maxY = Math.max(t.y1, t.y2) - 8;
          if (maxY <= minY) continue;
          const clampedY = Math.max(minY, Math.min(maxY, sv.y));
          const tapYList = [clampedY];
          if (Math.abs(sv.y - clampedY) > 2) tapYList.push(Number(((minY + maxY) / 2).toFixed(1)));
          for (const ty of tapYList) {
            const tx = t.x1;
            const d = Math.hypot(tx - sv.x, ty - sv.y);
            if (d < 8 || d > 950) continue;
            // Construct strictly horizontal arrival at (tx, ty) so T-junction on vertical trunk is EXACTLY 90°!
            const dy = ty - sv.y, dx = tx - sv.x;
            const sy = Math.sign(dy), sx = Math.sign(dx);
            const adx = Math.abs(dx), ady = Math.abs(dy);
            const pathList = [];
            if (ady < 0.5) {
              pathList.push([[sv.x, sv.y], [tx, ty]]);
            } else if (adx > ady + 12) {
              const buf = Math.min(20, (adx - ady) * 0.45);
              pathList.push([[sv.x, sv.y], [sv.x + sx * buf, sv.y], [sv.x + sx * (buf + ady), ty], [tx, ty]]);
              pathList.push([[sv.x, sv.y], [sv.x, ty - sy * Math.min(20, ady * 0.4)], [sv.x + sx * Math.min(20, ady * 0.4), ty], [tx, ty]]);
            } else if (adx >= 16) {
              const m = Math.min(24, ady * 0.4, adx * 0.45);
              if (m >= 4) pathList.push([[sv.x, sv.y], [sv.x, ty - sy * m], [sv.x + sx * m, ty], [tx, ty]]);
            }
            for (const pts of pathList) candidates.push({ dist: d, pts, preStubs: sv.preStubs });
          }
        }
      }
    }
    candidates.sort((a, b) => a.dist - b.dist);
    for (const c of candidates) {
      let ok = true;
      const segs = [];
      for (let i = 0; i < c.pts.length - 1; i++) {
        if (Math.hypot(c.pts[i + 1][0] - c.pts[i][0], c.pts[i + 1][1] - c.pts[i][1]) < 0.3) continue;
        if (!isSegmentClear(c.pts[i][0], c.pts[i][1], c.pts[i + 1][0], c.pts[i + 1][1], width, 1, net, 0.5, {
          ...emiOpts,
          skipEnds: !c.preStubs.length && i === 0,
        })) {
          ok = false; break;
        }
        segs.push({ layer: 1, x1: c.pts[i][0], y1: c.pts[i][1], x2: c.pts[i + 1][0], y2: c.pts[i + 1][1] });
      }
      if (!ok || !segs.length) continue;
      const fullChain = [...c.preStubs, ...segs.map((s) => ({ ...s, net, width }))];
      const ang = evaluateChainAngles(fullChain, net);
      if (ang.isObtuse) {
        return { segs, pathVias: [], usedDirectExact: true, extraStubs: c.preStubs };
      }
    }
    return null;
  }

  /**
   * Seamless Exact-Pad Attachment for A* Paths:
   * Eliminates crooked 5-mil grid-snap hooks and 0° foldbacks by snapping A* start/end segments
   * directly onto exact (pA.x, pA.y) and (pB.x, pB.y) using strictly >= 135° clean candidates!
   */
  function attachExactPadsToAStar(pA, pB, entryA, entryB, smoothedSegs, width, net, isSensitive) {
    if (!smoothedSegs.length) return { segs: smoothedSegs, extraStubs: [], usedDirectExact: false };
    const emiOpts = { isSensitive, startPt: pA, goalPt: pB, skipEnds: false };
    const out = smoothedSegs.map((s) => ({ ...s }));
    const extraStubs = [];

    // Helper: attach one end directly from pad P to waypoint out[idx] without any crooked micro-stub!
    // The replacement leg is checked with the pad's own component as sameComp so the intrinsic package
    // pitch (e.g. TO-220 100mil leads) is exempt from the HV threshold, while every other foreign pad and
    // all foreign traces keep the full HV clearance (hvPairReq).
    function snapEnd(isStart, pad, entry) {
      const padComp = { ref: pad.ref, compId: pad.compId, pad };
      if (entry.isFinePitch) {
        // Use clean axial fine-pitch escape stubs
        for (const st of entry.stubs || []) extraStubs.push(st);
        return true;
      }
      // Try connecting pad directly to waypoint k=0, 1, 2 along the A* path (eliminating short crooked grid-snap stubs!)
      const padLayer = pad.layer === 2 ? 2 : 1;
      const maxK = Math.min(2, out.length - 1);
      for (let k = 0; k <= maxK; k++) {
        const seg = isStart ? out[k] : out[out.length - 1 - k];
        if (seg.layer !== padLayer) break;
        const farX = isStart ? seg.x2 : seg.x1;
        const farY = isStart ? seg.y2 : seg.y1;
        if (k === 0 && Math.hypot(pad.x - (isStart ? seg.x1 : seg.x2), pad.y - (isStart ? seg.y1 : seg.y2)) < 0.25) return true;

        const directCands = buildDirectCandidates(pad.x, pad.y, farX, farY);
        for (const pts of directCands) {
          let ok = true;
          const repl = [];
          for (let i = 0; i < pts.length - 1; i++) {
            if (Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) < 0.3) continue;
            if (!isSegmentClear(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], width, seg.layer, net, 0.5, {
              ...emiOpts,
              skipEnds: i === 0,
              sameComp: padComp,
            })) {
              ok = false; break;
            }
            repl.push({ layer: seg.layer, x1: pts[i][0], y1: pts[i][1], x2: pts[i + 1][0], y2: pts[i + 1][1] });
          }
          if (!ok || !repl.length) continue;
          const directedRepl = isStart ? repl : repl.reverse().map((r) => ({ ...r, x1: r.x2, y1: r.y2, x2: r.x1, y2: r.y1 }));
          const testFull = isStart
            ? [...directedRepl, ...out.slice(k + 1)]
            : [...out.slice(0, out.length - 1 - k), ...directedRepl];
          const ang = evaluateChainAngles(testFull.map((s) => ({ ...s, net, width })), net);
          if (!ang.hasAcute && !ang.hasOddAngle) {
            if (isStart) out.splice(0, k + 1, ...directedRepl);
            else out.splice(out.length - 1 - k, k + 1, ...directedRepl);
            return true;
          }
        }
      }
      // Fallback: keep clean axial+45° entry stubs
      for (const st of entry.stubs || []) extraStubs.push(st);
      return false;
    }

    snapEnd(true, pA, entryA);
    snapEnd(false, pB, entryB);
    return { segs: out, extraStubs, usedDirectExact: true };
  }

  // 2-Layer A* search with strict anti-acute-angle enforcement, same-net junction protection & Top-layer preference
  function runAStar(start, goal, blocked, emiCost, viaDia, net, pA = null, pB = null, sameNetAxis = null, strictNoAcute = true, goalLayerAlt = false) {
    const N = cols * rows;
    const totalStates = 2 * N;
    const gScore = new Float32Array(totalStates).fill(Infinity);
    const parent = new Int32Array(totalStates).fill(-1);
    const parentDir = new Int8Array(totalStates).fill(-1);
    const closed = new Uint8Array(totalStates);

    const stateId = (l, gx, gy) => l * N + gy * cols + gx;
    const sL = start.layer === 2 ? 1 : 0;
    const gL = goal.layer === 2 ? 1 : 0;
    const startIdx = stateId(sL, start.gx, start.gy);
    const goalIdx = stateId(gL, goal.gx, goal.gy);

    blocked[sL][start.gy * cols + start.gx] = 0;
    blocked[gL][goal.gy * cols + goal.gx] = 0;

    const DIRS = [
      [1, 0, 1.0], [-1, 0, 1.0], [0, 1, 1.0], [0, -1, 1.0],
      [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414],
    ];
    const DIR_BIT = [1, 1, 2, 2, 4, 8, 8, 4];

    // Gather existing same-net rays near start & goal so A* NEVER leaves/arrives at an acute (< 88.5°) V-angle!
    const getIncidentRays = (pt, layer) => {
      if (!pt) return [];
      const rays = [];
      for (const s of segments) {
        if (s.net !== net || s.layer !== layer) continue;
        if (Math.hypot(s.x1 - pt.x, s.y1 - pt.y) <= 16) {
          const l = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
          if (l > 0.5) rays.push([(s.x2 - s.x1) / l, (s.y2 - s.y1) / l]);
        }
        if (Math.hypot(s.x2 - pt.x, s.y2 - pt.y) <= 16) {
          const l = Math.hypot(s.x1 - s.x2, s.y1 - s.y2);
          if (l > 0.5) rays.push([(s.x1 - s.x2) / l, (s.y1 - s.y2) / l]);
        }
      }
      return rays;
    };
    const startRays = getIncidentRays(pA || { x: start.wx, y: start.wy }, start.layer);
    const goalRays = getIncidentRays(pB || { x: goal.wx, y: goal.wy }, goal.layer);

    // Prevent immediate foldback OR <135° kink against fine-pitch axial escape stubs ONLY!
    // (Non-fine-pitch pads snap directly via attachExactPadsToAStar and discard grid stubs.)
    const stubBackRay = (entry) => {
      if (!entry.isFinePitch || !entry.stubs || !entry.stubs.length) return null;
      const st = entry.stubs[entry.stubs.length - 1];
      const l = Math.hypot(st.x2 - st.x1, st.y2 - st.y1);
      return l > 0.2 ? [(st.x1 - st.x2) / l, (st.y1 - st.y2) / l] : null;
    };
    const startStubRay = stubBackRay(start);
    const goalStubRay = stubBackRay(goal);

    const heap = new MinHeap();
    gScore[startIdx] = 0;
    heap.push({ idx: startIdx, f: Math.hypot(start.gx - goal.gx, start.gy - goal.gy) });

    let found = -1;
    let expansions = 0;
    const MAX_EXPANSIONS = 120000;

    while (heap.size > 0 && expansions < MAX_EXPANSIONS) {
      const cur = heap.pop();
      const idx = cur.idx;
      if (closed[idx]) continue;
      closed[idx] = 1;
      expansions++;

      if (idx === goalIdx || (goalLayerAlt && idx === (1 - gL) * N + goal.gy * cols + goal.gx)) { found = idx; break; }

      const l = idx >= N ? 1 : 0;
      const rem = idx - l * N;
      const gy = Math.floor(rem / cols);
      const gx = rem - gy * cols;
      const curG = gScore[idx];
      const prevD = parentDir[idx];

      // Strong bottom-layer penalty keeps Bottom GND Plane continuous!
      const layerMul = l === 1 ? 4.5 : 1.0;

      for (let d = 0; d < DIRS.length; d++) {
        const nx = gx + DIRS[d][0];
        const ny = gy + DIRS[d][1];
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const cellIdx = ny * cols + nx;
        if (blocked[l][cellIdx]) continue;
        if (d >= 4) {
          if (blocked[l][gy * cols + nx] || blocked[l][ny * cols + gx]) continue;
        }
        const nIdx = l * N + cellIdx;
        if (closed[nIdx]) continue;

        const vx = DIRS[d][0] / DIRS[d][2], vy = DIRS[d][1] / DIRS[d][2];

        // Prevent oblique 45° X-crossings or 45° T-joins on existing same-net trunks!
        if (strictNoAcute && sameNetAxis && nIdx !== goalIdx && idx !== startIdx) {
          const curAxis = sameNetAxis[l][gy * cols + gx];
          const nxtAxis = sameNetAxis[l][cellIdx];
          const myBit = DIR_BIT[d];
          const isDiagStep = myBit === 4 || myBit === 8;
          const hitsOblique = (mask) => (isDiagStep ? (mask & 3) !== 0 : (mask & 12) !== 0);
          if (hitsOblique(curAxis) || hitsOblique(nxtAxis)) continue;
        }

        // Prevent leaving start or entering goal at an acute angle (< 88.5°) with existing same-net traces or stubs!
        let extraAnglePen = 0;
        if (idx === startIdx) {
          if (startStubRay && (vx * startStubRay[0] + vy * startStubRay[1]) > 0.05) {
            if (strictNoAcute) continue;
            extraAnglePen += 60;
          }
          let badStart = false;
          for (const [rx, ry] of startRays) {
            if (vx * rx + vy * ry > 0.05) { badStart = true; break; }
          }
          if (badStart) {
            if (strictNoAcute) continue;
            extraAnglePen += 60;
          }
        }
        if (nIdx === goalIdx) {
          if (goalStubRay && ((-vx) * goalStubRay[0] + (-vy) * goalStubRay[1]) > 0.05) {
            if (strictNoAcute) continue;
            extraAnglePen += 60;
          }
          let badGoal = false;
          for (const [rx, ry] of goalRays) {
            if ((-vx) * rx + (-vy) * ry > 0.05) { badGoal = true; break; }
          }
          if (badGoal) {
            if (strictNoAcute) continue;
            extraAnglePen += 60;
          }
        }

        // STRICT ANTI-ACUTE-ANGLE TURN ENFORCEMENT INSIDE A*:
        //  - 0° turn (180° straight): penalty 0
        //  - ±45° turn (135° obtuse bend — IDEAL!): penalty 1.5
        //  - ±90° turn (90° right angle): heavy penalty 16.0 (later mitered to 135°-135°!)
        //  - ±135° / 180° turn (45° / 0° ACUTE HAIRPIN!): HARD FORBIDDEN!
        let bendPenalty = 0;
        if (prevD >= 0 && prevD !== d) {
          const ux = DIRS[prevD][0] / DIRS[prevD][2], uy = DIRS[prevD][1] / DIRS[prevD][2];
          const cosTurn = ux * vx + uy * vy;
          if (cosTurn < -0.25) continue; // HARD FORBID acute hairpin bends (< 90° interior)!
          bendPenalty = cosTurn > 0.45 ? 1.5 : 16.0;
        }
        const stepCost = DIRS[d][2] * layerMul + bendPenalty + extraAnglePen + emiCost[cellIdx];
        const ng = curG + stepCost;
        if (ng < gScore[nIdx]) {
          gScore[nIdx] = ng;
          parent[nIdx] = idx;
          parentDir[nIdx] = d;
          const h = Math.max(Math.abs(nx - goal.gx), Math.abs(ny - goal.gy));
          heap.push({ idx: nIdx, f: ng + h });
        }
      }

      // Layer switch (via) — heavily penalized AND enforces >= 50 mil spacing from any prior via on the same path (ZERO Hole-to-Hole DRC!)
      const otherL = 1 - l;
      const cellIdx = gy * cols + gx;
      if (!blocked[otherL][cellIdx]) {
        const nIdx = otherL * N + cellIdx;
        if (!closed[nIdx] && isViaClear(toWX(gx), toWY(gy), viaDia, net, 2)) {
          let tooCloseToPathVia = false;
          let back = idx;
          let steps = 0;
          while (back >= 0 && steps < 18) {
            if (parentDir[back] === -2) {
              const bRem = back - (back >= N ? N : 0);
              const bgy = Math.floor(bRem / cols);
              const bgx = bRem - bgy * cols;
              if (Math.hypot((gx - bgx) * GRID, (gy - bgy) * GRID) < Math.max(50, viaDia + 20)) {
                tooCloseToPathVia = true;
                break;
              }
            }
            back = parent[back];
            steps++;
          }
          if (!tooCloseToPathVia) {
            const ng = curG + 28;
            if (ng < gScore[nIdx]) {
              gScore[nIdx] = ng;
              parent[nIdx] = idx;
              parentDir[nIdx] = -2;
              const h = Math.max(Math.abs(gx - goal.gx), Math.abs(gy - goal.gy));
              heap.push({ idx: nIdx, f: ng + h });
            }
          }
        }
      }
    }

    if (found < 0) return null;

    const raw = [];
    let cur = found;
    while (cur >= 0) {
      const l = cur >= N ? 1 : 0;
      const rem = cur - l * N;
      const gy = Math.floor(rem / cols);
      const gx = rem - gy * cols;
      raw.push({ layer: l === 1 ? 2 : 1, gx, gy, wx: toWX(gx), wy: toWY(gy) });
      cur = parent[cur];
    }
    raw.reverse();

    const segs = [];
    const pathVias = [];
    let runStart = raw[0];
    let prev = raw[0];
    let dirX = 0, dirY = 0;

    for (let i = 1; i < raw.length; i++) {
      const pt = raw[i];
      if (pt.layer !== prev.layer) {
        if (runStart.wx !== prev.wx || runStart.wy !== prev.wy) {
          segs.push({ layer: runStart.layer, x1: runStart.wx, y1: runStart.wy, x2: prev.wx, y2: prev.wy });
        }
        pathVias.push({ x: pt.wx, y: pt.wy });
        runStart = pt;
        prev = pt;
        dirX = 0; dirY = 0;
        continue;
      }
      const dx = Math.sign(pt.wx - prev.wx);
      const dy = Math.sign(pt.wy - prev.wy);
      if (dirX === 0 && dirY === 0) {
        dirX = dx; dirY = dy;
      } else if (dx !== dirX || dy !== dirY) {
        segs.push({ layer: runStart.layer, x1: runStart.wx, y1: runStart.wy, x2: prev.wx, y2: prev.wy });
        runStart = prev;
        dirX = dx; dirY = dy;
      }
      prev = pt;
    }
    if (runStart.wx !== prev.wx || runStart.wy !== prev.wy) {
      segs.push({ layer: runStart.layer, x1: runStart.wx, y1: runStart.wy, x2: prev.wx, y2: prev.wy });
    }
    return { segs, pathVias };
  }

  // ---- PHASE 1: Route all non-GND edges in strict power-electronics & anti-trapping priority order ----
  // Order:
  //   0: SW (compact high dv/dt island)
  //   1: Primary Power Trunks (VIN_RAW, VIN, VOUT, VRECT, AC_*)
  //   2: BST (tight bootstrap loop)
  //   3: FB (sensitive analog feedback — 100% Top Layer before any bias/EN tap can block it!)
  //   (Then drop fine-pitch IC GND stitching via so bias/EN taps NEVER trap IC GND!)
  //   4: Auxiliary Power Taps (R1.VIN, R2.VOUT, Boost U1.VIN bias)
  //   5: EN & other static control signals
  const nonGndNets = Object.keys(padsByNet).filter((n) => !planeNetSet.has(n));
  const routeTasks = [];
  for (const net of nonGndNets) {
    const netPads = padsByNet[net];
    if (netPads.length < 2) continue;
    const edges = buildPowerNetEdges(net, netPads);
    for (const edge of edges) {
      const edgeDist = Math.hypot(edge.a.x - edge.b.x, edge.a.y - edge.b.y);
      let prio;
      if (net === 'Q2_S') prio = edge.isAux ? 4 : 0 + edgeDist * 1e-6; // Drop straight south from Q2.S into RS1..RS4 before SW routes out!
      else if (net === 'SW') prio = (edge.isAux ? 0.8 : 0.4) + edgeDist * 1e-6; // Shortest primary SW link first (Q1->Q2 before Q2->J2)!
      else if (['HIN', 'LIN'].includes(net)) prio = edge.isAux ? 4.5 : 0.9 + edgeDist * 1e-6; // Route J4->R11/R12 straight east BEFORE VCC_12V!
      else if (['VBUS', 'VIN_RAW', 'VIN_PROT', 'VIN', 'VOUT', 'V3V3', 'VRECT', 'AC_IN', 'AC_L', 'AC_N'].includes(net)) prio = (edge.isAux ? 4 : 1) + edgeDist * 1e-6;
      else if (['BST', 'VB', 'BOOT_A', 'HO_DRV', 'LO_DRV', 'Q1_G', 'Q2_G'].includes(net)) prio = 2;
      else if (['FB', 'ISENSE'].includes(net)) prio = 3;
      else prio = 5;
      routeTasks.push({ net, prio, ...edge });
    }
  }
  routeTasks.sort((a, b) => a.prio - b.prio);

  let directRoutedEdges = 0;
  let astarRoutedEdges = 0;
  const stitchedGndPadKeys = new Set();

  function stitchOneGndPad(gp, planeNet = 'GND') {
    const pKey = `${gp.ref}.${gp.num}`;
    if (stitchedGndPadKeys.has(pKey)) return;
    stitchedGndPadKeys.add(pKey);
    if (gp.layer === 12 || gp.layer === 2) return;
    const gndStubWidth = Math.min(24, netWidths[planeNet] || netWidths.GND || 24);
    const isFine = gp.hw < 16 || gp.hh < 16;
    const stubW = isFine ? 12 : Math.min(24, gndStubWidth);
    const vDrill = isFine ? 12 : 16;
    const vDia = isFine ? 24 : 32;
    const gx0 = toGX(gp.x), gy0 = toGY(gp.y);

    const preferSouth = gp.compY == null || gp.y <= gp.compY + 2;
    const dyPrimary = preferSouth ? -1 : 1;
    // STRICT AXIAL GND STITCHING FIRST (exact gp.x / gp.y -> ZERO crooked 95°/100° slanted stubs!)
    const axialOffsets = [];
    for (let dist = 25; dist <= 130; dist += 5) axialOffsets.push([0, dyPrimary * dist]);
    for (let dist = 25; dist <= 130; dist += 5) axialOffsets.push([0, -dyPrimary * dist]);
    for (let dist = 25; dist <= 120; dist += 5) {
      axialOffsets.push([dist, 0]);
      axialOffsets.push([-dist, 0]);
    }

    let placedVia = null;
    for (const [ox, oy] of axialOffsets) {
      const wx = Number((gp.x + ox).toFixed(1));
      const wy = Number((gp.y + oy).toFixed(1));
      if (!isViaClear(wx, wy, vDia, planeNet, 3, vDrill)) continue;
      if (!isSegmentClear(gp.x, gp.y, wx, wy, stubW, 1, planeNet, 1, { skipEnds: true })) continue;
      const candSeg = { net: planeNet, layer: 1, x1: gp.x, y1: gp.y, x2: wx, y2: wy, width: stubW, role: 'gnd_stitch' };
      if (evaluateChainAngles([candSeg], planeNet).hasAcute) continue;
      segments.push(candSeg);
      vias.push({ net: planeNet, x: wx, y: wy, drill: vDrill, dia: vDia, role: 'gnd_stitch', ref: gp.ref });
      placedVia = { wx, wy };
      break;
    }
    // Fallback: clean 2-segment axial + 45° (135° obtuse bend!) via escape if all 4 straight axes are blocked
    if (!placedVia) {
      outer2:
      for (let rad = 30; rad <= 160; rad += 10) {
        for (const [sx, sy] of [[1, dyPrimary], [-1, dyPrimary], [1, -dyPrimary], [-1, -dyPrimary]]) {
          for (const leg of [15, 25, 40]) {
            const mx = Number((gp.x).toFixed(1)), my = Number((gp.y + sy * leg).toFixed(1));
            const wx = Number((mx + sx * rad).toFixed(1)), wy = Number((my + sy * rad).toFixed(1));
            if (!isViaClear(wx, wy, vDia, planeNet, 3, vDrill)) continue;
            const s1 = { net: planeNet, layer: 1, x1: gp.x, y1: gp.y, x2: mx, y2: my, width: stubW, role: 'gnd_stitch' };
            const s2 = { net: planeNet, layer: 1, x1: mx, y1: my, x2: wx, y2: wy, width: stubW, role: 'gnd_stitch' };
            if (!isSegmentClear(s1.x1, s1.y1, s1.x2, s1.y2, stubW, 1, planeNet, 1, { skipEnds: true })) continue;
            if (!isSegmentClear(s2.x1, s2.y1, s2.x2, s2.y2, stubW, 1, planeNet, 1, { skipEnds: false })) continue;
            if (evaluateChainAngles([s1, s2], planeNet).hasAcute) continue;
            segments.push(s1, s2);
            vias.push({ net: planeNet, x: wx, y: wy, drill: vDrill, dia: vDia, role: 'gnd_stitch', ref: gp.ref });
            placedVia = { wx, wy };
            break outer2;
          }
        }
      }
    }
    // Master Power Rule: Place a 2nd parallel low-inductance return via next to high-current capacitor / TVS / shunt pads!
    if (placedVia && !isFine && /^([CD]|RS)\d+$/.test(gp.ref)) {
      for (const offset of [[40, 0], [-40, 0], [0, dyPrimary * 40]]) {
        const vx2 = placedVia.wx + offset[0];
        const vy2 = placedVia.wy + offset[1];
        if (!isViaClear(vx2, vy2, vDia, planeNet, 4, vDrill)) continue;
        if (!isSegmentClear(placedVia.wx, placedVia.wy, vx2, vy2, stubW, 1, planeNet, 1, { skipEnds: true })) continue;
        const tieSeg = { net: planeNet, layer: 1, x1: placedVia.wx, y1: placedVia.wy, x2: vx2, y2: vy2, width: stubW, role: 'gnd_stitch' };
        if (evaluateChainAngles([tieSeg], planeNet).hasAcute) continue;
        segments.push(tieSeg);
        vias.push({ net: planeNet, x: vx2, y: vy2, drill: vDrill, dia: vDia, role: 'gnd_stitch', ref: gp.ref });
        break;
      }
    }
    if (!placedVia) {
      failedConnections.push({ net: planeNet, from: pKey, to: `BOTTOM_${planeNet}_PLANE` });
    }
  }

  let didFineGnd = false;
  for (const task of routeTasks) {
    // Drop fine-pitch IC GND vias RIGHT after FB (prio 3) and BEFORE aux power taps (prio 4) / EN (prio 5)!
    if (!didFineGnd && task.prio >= 4) {
      didFineGnd = true;
      for (const pn of planeNetSet) {
        for (const gp of padsByNet[pn] || []) {
          if (gp.hw < 16 || gp.hh < 16) stitchOneGndPad(gp, pn);
        }
      }
    }

    const { net, isAux: isAuxTap, powerBranchMinWidth } = task;
    const wideBus = effectiveRules.topology === 'halfbridge' && netWidths[net] === 100 && presentNets.includes('IN_RAW') && presentNets.includes('OUT_SW')
      && (net === 'SW' || net === 'VBUS') && (!isAuxTap || powerBranchMinWidth);
    // Offset the round end of a 100 mil track into the outer end of the 98 mil
    // TO-220 pad. The copper overlaps the pad without squeezing adjacent pins.
    const contact = (pad, peer) => {
      if (!wideBus || !['Q1', 'Q2'].includes(pad.ref) || pad.layer !== 12 ||
          Math.abs(pad.hh - 49.2) > 0.5 || Math.abs(pad.hw - 39.35) > 0.5) return pad;
      // Keep 23 mil even to the rectangular bounding box of the next lead.
      // Extend the annulus by 0.5 mm at 68 mil width to reinforce the overlap.
      const sign = Math.sign(peer.y - pad.y);
      if (sign) segments.push({ net, layer: 1, x1: pad.x, y1: pad.y, x2: pad.x,
        y2: pad.y + sign * 20, width: 68, role: 'neck_stub' });
      return { ...pad, y: pad.y + sign * 94 };
    };
    const pA = contact(task.a, task.b), pB = contact(task.b, task.a);
    const targetWidth = powerBranchMinWidth || netWidths[net] || (task.prio <= 1 ? 30 : 10);
    // Keep BOTH high-Z FB AND R2's VOUT Kelvin-sense trace cleanly out of L1's magnetic EMI zone!
    const isSensitive = ['FB'].includes(net) || (net === 'VOUT' && isAuxTap && (pA.ref === 'R2' || pB.ref === 'R2'));
    const viaDrill = targetWidth >= 24 && !isAuxTap ? 16 : 12;
    const viaDia = targetWidth >= 24 && !isAuxTap ? 32 : 24;

    let routed = null;
    // Cap trace width to <= 60mil when directly touching 100mil-pitch TO-220 leads (Q1/Q2)
    // so adjacent TO-220 pins keep >= 30mil clearance while TOP+IN2 2oz pours carry full 30A!
    const touchesNarrowPowerPad = ['Q1', 'Q2'].includes(pA.ref) || ['Q1', 'Q2'].includes(pB.ref)
      || (net === 'VBUS' && (['C3', 'C10'].includes(pA.ref) || ['C3', 'C10'].includes(pB.ref)));
    const effTargetWidth = wideBus ? netWidths[net] : touchesNarrowPowerPad ? Math.min(targetWidth, 60) : targetWidth;
    const widthCandidates = (isAuxTap && !powerBranchMinWidth)
      ? [Math.min(effTargetWidth, 14), 12, 10]
      : (effTargetWidth >= 24 ? [effTargetWidth, Math.max(24, effTargetWidth - 10), 20] : [effTargetWidth, 10]);

    for (const w of widthCandidates) {
      const entryA = computePadEntry(pA, w);
      const entryB = computePadEntry(pB, w);

      // Step A0: For auxiliary branches (or T-taps), prefer an exact 90° perpendicular tap into an existing H/V trunk!
      let res = isAuxTap ? tryPerpendicularTrunkTap(pA, entryA, w, net, isSensitive) : null;
      // Step A1: Try razor-clean direct geometric H / V / 45° route FIRST (strictly 0 acute angles!)
      if (!res) res = tryCleanDirectRoute(pA, pB, entryA, entryB, w, net, isSensitive);
      let usedDirect = Boolean(res);

      // Step B: Fall back to 2-layer grid A* (strictly 0-acute mode first, relaxed fallback only if blocked!)
      if (!res) {
        const { blocked, emiCost, sameNetAxis } = buildGridForNet(net, w, isSensitive, pA, pB);
        const goalThAlt = hvClrActive && ((pA && pA.layer === 12) || (pB && pB.layer === 12));
        let astar = runAStar(entryA, entryB, blocked, emiCost, viaDia, net, pA, pB, sameNetAxis, true, goalThAlt);
        if (!astar) astar = runAStar(entryA, entryB, blocked, emiCost, viaDia, net, pA, pB, sameNetAxis, false, goalThAlt);
        if (astar) {
          const smoothed = smoothSegments(astar.segs, w, net, isSensitive, pA, pB, entryA.stubs, entryB.stubs);
          const attached = attachExactPadsToAStar(pA, pB, entryA, entryB, smoothed, w, net, isSensitive);
          res = {
            segs: attached.segs,
            pathVias: astar.pathVias,
            usedDirectExact: attached.usedDirectExact,
            extraStubs: attached.extraStubs,
          };
        }
      }

      if (res) {
        const segRole = ['FB', 'EN', 'BST'].includes(net) ? 'signal' : (isAuxTap ? 'aux_tap' : 'power_trunk');
        if (res.extraStubs && res.extraStubs.length) {
          for (const st of res.extraStubs) segments.push({ ...st, role: 'neck_stub' });
        } else if (!res.usedDirectExact) {
          for (const st of entryA.stubs || []) segments.push({ ...st, role: 'neck_stub' });
          for (const st of entryB.stubs || []) segments.push({ ...st, role: 'neck_stub' });
        }
        for (const s of res.segs) segments.push({ net, width: w, role: segRole, ...s });
        for (const v of res.pathVias) vias.push({ net, x: v.x, y: v.y, drill: viaDrill, dia: viaDia, role: 'signal_jump' });
        if (usedDirect) directRoutedEdges++; else astarRoutedEdges++;
        routed = { width: w };
        break;
      }
    }
    if (!routed) {
      failedConnections.push({ net, from: `${pA.ref}.${pA.num}`, to: `${pB.ref}.${pB.num}` });
    }
  }

  // ---- PHASE 2: Drop all remaining Top-layer SMD GND/PGND pads into Solid Bottom/Inner Planes ----
  for (const pn of planeNetSet) {
    for (const gp of padsByNet[pn] || []) {
      stitchOneGndPad(gp, pn);
    }
  }

  // ---- PHASE 3: Symmetric Obstacle-Checked Thermal & Power-Plane Stitching Via Arrays ----
  let thermalViasPlaced = 0;
  for (const z of thermalViaZones) {
    const net = z.net || 'GND';
    const drill = z.drill || 12; // 0.3mm thermal via (or larger power stitch via)
    const dia = z.dia || 24;
    for (let r = 0; r < z.rows; r++) {
      for (let c = 0; c < z.cols; c++) {
        const vx = Math.round(z.cx + (c - (z.cols - 1) / 2) * z.pitch);
        const vy = Math.round(z.cy + (r - (z.rows - 1) / 2) * z.pitch);
        if (isViaClear(vx, vy, dia, net, 4, drill)) {
          if (planeNetSet.has(net) || z.directPourStitch) {
            vias.push({ net, x: vx, y: vy, drill, dia, role: 'thermal_via', zone: z.label });
            thermalViasPlaced++;
          } else {
            const targetPad = (padsByNet[net] || []).sort((a, b) => Math.hypot(a.x - vx, a.y - vy) - Math.hypot(b.x - vx, b.y - vy))[0];
            const stitchW = Math.max(24, Math.min(netWidths[net] || 30, 48));
            if (targetPad && Math.hypot(targetPad.x - vx, targetPad.y - vy) < 350 && isSegmentClear(targetPad.x, targetPad.y, vx, vy, stitchW, 1, net, 2, { skipEnds: true })) {
              vias.push({ net, x: vx, y: vy, drill, dia, role: 'thermal_via', zone: z.label });
              segments.push({ net, layer: 1, x1: targetPad.x, y1: targetPad.y, x2: vx, y2: vy, width: stitchW, role: 'thermal' });
              thermalViasPlaced++;
            }
          }
        }
      }
    }
  }

  // ---- PHASE 3b: Master EVM Perimeter GND/PGND Shielding Via Fence ----
  let fenceViasPlaced = 0;
  if (perimeterViaFence && perimeterViaFence.enabled) {
    const pitch = perimeterViaFence.pitch || 220;
    const inset = perimeterViaFence.inset || 70;
    const minX = Math.max(board.x0 + 280, perimeterViaFence.minX || (board.x0 + 280));
    const maxX = board.x0 + board.width - 280;
    const splitX = perimeterViaFence.splitNetAtX ?? null;
    const rightNet = perimeterViaFence.rightNet || 'GND';
    const yRows = [board.y0 + inset, board.y0 + board.height - inset];
    const drill = 12, dia = 24;
    for (const fy of yRows) {
      for (let fx = minX; fx <= maxX; fx += pitch) {
        if (splitX != null && Math.abs(fx - splitX) < 70) continue;
        const fNet = (splitX != null && fx > splitX) ? rightNet : 'GND';
        if (isViaClear(fx, fy, dia, fNet, 6, drill)) {
          vias.push({ net: fNet, x: Math.round(fx), y: Math.round(fy), drill, dia, role: 'gnd_fence' });
          fenceViasPlaced++;
        }
      }
    }
  }

  // ---- PHASE 3c: Deduplicate & Merge Overlapping Collinear Same-Net Segments (eliminates 0° overlap artifacts!) ----
  const cleanedSegments = [];
  for (const s of segments) {
    if (Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 0.25) continue;
    // Normalize direction so (x1,y1) <= (x2,y2) lexicographically for clean overlap comparison
    let sx1 = s.x1, sy1 = s.y1, sx2 = s.x2, sy2 = s.y2;
    if (sx1 > sx2 || (Math.abs(sx1 - sx2) < 0.05 && sy1 > sy2)) {
      [sx1, sy1, sx2, sy2] = [sx2, sy2, sx1, sy1];
    }
    let merged = false;
    for (let i = 0; i < cleanedSegments.length; i++) {
      const e = cleanedSegments[i];
      if (e.net !== s.net || e.layer !== s.layer) continue;
      // Check if s and e are strictly collinear (same infinite line within 0.4mil)
      const edx = e.x2 - e.x1, edy = e.y2 - e.y1;
      const elen = Math.hypot(edx, edy);
      const ux = edx / elen, uy = edy / elen;
      const d1 = Math.abs((sx1 - e.x1) * uy - (sy1 - e.y1) * ux);
      const d2 = Math.abs((sx2 - e.x1) * uy - (sy2 - e.y1) * ux);
      if (d1 > 0.4 || d2 > 0.4) continue;
      const t1 = (sx1 - e.x1) * ux + (sy1 - e.y1) * uy;
      const t2 = (sx2 - e.x1) * ux + (sy2 - e.y1) * uy;
      const sMin = Math.min(t1, t2), sMax = Math.max(t1, t2);
      // Merge ONLY if segments genuinely overlap (including wider trunk covering narrow stub!)
      const overlap = Math.min(elen, sMax) - Math.max(0, sMin);
      if (overlap > 0.25) {
        if (sMin >= -0.3 && sMax <= elen + 0.3 && e.width >= s.width) {
          merged = true; break;
        }
        if (sMin <= 0.3 && sMax >= elen - 0.3 && s.width >= e.width) {
          e.x1 = sx1; e.y1 = sy1; e.x2 = sx2; e.y2 = sy2; e.width = s.width;
          merged = true; break;
        }
        if (Math.abs(e.width - s.width) <= 0.5) {
          const nMin = Math.min(0, sMin), nMax = Math.max(elen, sMax);
          e.x1 = Number((e.x1 + ux * nMin).toFixed(2));
          e.y1 = Number((e.y1 + uy * nMin).toFixed(2));
          e.x2 = Number((e.x1 + ux * (nMax - nMin)).toFixed(2));
          e.y2 = Number((e.y1 + uy * (nMax - nMin)).toFixed(2));
          merged = true; break;
        }
      }
    }
    if (!merged) cleanedSegments.push({ ...s, x1: sx1, y1: sy1, x2: sx2, y2: sy2 });
  }
  segments.length = 0;
  for (const s of cleanedSegments) segments.push(s);

  // ---- PHASE 3B: Post-Routing 90° L-Bend Chamfer Pass (turns remaining degree-2 90° bends into 135°–135° bevels!) ----
  {
    const eps = 1.0;
    const isNearPadOrVia = (x, y, net, layer) => {
      for (const p of pads) {
        if (p.net !== net) continue;
        if (p.layer !== 12 && p.layer !== layer) continue;
        if (Math.hypot(p.x - x, p.y - y) <= 3.0) return true;
      }
      for (const v of vias) {
        if (v.net !== net) continue;
        if (Math.hypot(v.x - x, v.y - y) <= 3.0) return true;
      }
      return false;
    };

    const maxPasses = 2;
    for (let pass = 0; pass < maxPasses; pass++) {
      let changed = false;
      const newChamfers = [];
      const touchedSegs = new Set();

      for (let i = 0; i < segments.length; i++) {
        if (touchedSegs.has(i)) continue;
        const a = segments[i];
        const la = Math.hypot(a.x2 - a.x1, a.y2 - a.y1);
        if (la < 8) continue;

        for (const endA of [1, 2]) {
          const vx = endA === 1 ? a.x1 : a.x2;
          const vy = endA === 1 ? a.y1 : a.y2;
          const axOther = endA === 1 ? a.x2 : a.x1;
          const ayOther = endA === 1 ? a.y2 : a.y1;

          // Collect all same-net same-layer segments touching (vx, vy)
          const incident = [];
          let midHit = false;
          for (let j = 0; j < segments.length; j++) {
            const s = segments[j];
            if (s.net !== a.net || s.layer !== a.layer) continue;
            const d1 = Math.hypot(s.x1 - vx, s.y1 - vy);
            const d2 = Math.hypot(s.x2 - vx, s.y2 - vy);
            if (d1 <= eps) incident.push({ idx: j, end: 1 });
            else if (d2 <= eps) incident.push({ idx: j, end: 2 });
            else if (distPointToSeg(vx, vy, s.x1, s.y1, s.x2, s.y2) <= eps) {
              midHit = true;
              break;
            }
          }
          if (midHit || incident.length !== 2) continue;
          const otherInc = incident.find((inc) => inc.idx !== i);
          if (!otherInc || touchedSegs.has(otherInc.idx)) continue;
          const b = segments[otherInc.idx];
          if (Math.abs(a.width - b.width) > 0.5) continue;
          const lb = Math.hypot(b.x2 - b.x1, b.y2 - b.y1);
          if (lb < 8) continue;

          const bxOther = otherInc.end === 1 ? b.x2 : b.x1;
          const byOther = otherInc.end === 1 ? b.y2 : b.y1;
          const deg = interiorAngleDeg(axOther, ayOther, vx, vy, bxOther, byOther);
          if (deg < 88 || deg > 92) continue;
          if (isNearPadOrVia(vx, vy, a.net, a.layer)) continue;

          const uxA = (axOther - vx) / la;
          const uyA = (ayOther - vy) / la;
          const uxB = (bxOther - vx) / lb;
          const uyB = (byOther - vy) / lb;

          let mitered = false;
          for (const cap of [24, 16, 10, 6, 4]) {
            const m = Math.min(cap, la * 0.38, lb * 0.38);
            if (m < 3.0) continue;
            const p1x = Number((vx + uxA * m).toFixed(2));
            const p1y = Number((vy + uyA * m).toFixed(2));
            const p2x = Number((vx + uxB * m).toFixed(2));
            const p2y = Number((vy + uyB * m).toFixed(2));
            if (!isCleanAngle(p1x, p1y, p2x, p2y, 1.0)) continue;
            const emiOpts = { isSensitive: a.net === 'FB', skipEnds: false };
            if (!isSegmentClear(p1x, p1y, p2x, p2y, a.width, a.layer, a.net, 0.5, emiOpts)) continue;

            // Ensure chamfer segment doesn't cross or form acute angle with any other same-net segment
            let safeSameNet = true;
            for (let k = 0; k < segments.length; k++) {
              if (k === i || k === otherInc.idx) continue;
              const s = segments[k];
              if (s.net !== a.net || s.layer !== a.layer) continue;
              if (distSegToSeg(p1x, p1y, p2x, p2y, s.x1, s.y1, s.x2, s.y2) < 1.5) {
                safeSameNet = false;
                break;
              }
            }
            if (!safeSameNet) continue;

            if (endA === 1) { a.x1 = p1x; a.y1 = p1y; } else { a.x2 = p1x; a.y2 = p1y; }
            if (otherInc.end === 1) { b.x1 = p2x; b.y1 = p2y; } else { b.x2 = p2x; b.y2 = p2y; }
            newChamfers.push({
              net: a.net,
              layer: a.layer,
              x1: p1x,
              y1: p1y,
              x2: p2x,
              y2: p2y,
              width: a.width,
              role: a.role,
            });
            touchedSegs.add(i);
            touchedSegs.add(otherInc.idx);
            changed = true;
            mitered = true;
            break;
          }
          if (mitered) break;
        }
      }
      for (const ch of newChamfers) segments.push(ch);
      if (!changed) break;
    }
  }

  // ---- PHASE 4: Quantitative Power PCB & Clearance Metrics ----
  const swSegs = segments.filter((s) => s.net === 'SW');
  const fbSegs = segments.filter((s) => s.net === 'FB');
  const swTotalLenMil = Number(swSegs.reduce((acc, s) => acc + Math.hypot(s.x2 - s.x1, s.y2 - s.y1), 0).toFixed(1));
  const fbTotalLenMil = Number(fbSegs.reduce((acc, s) => acc + Math.hypot(s.x2 - s.x1, s.y2 - s.y1), 0).toFixed(1));
  let minSwToFbMil = null;
  if (swSegs.length && fbSegs.length) {
    let best = Infinity;
    for (const a of swSegs) {
      for (const b of fbSegs) {
        const d = distSegToSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - (a.width + b.width) / 2;
        if (d < best) best = d;
      }
    }
    minSwToFbMil = Number(Math.max(0, best).toFixed(1));
  }

  // Measure actual minimum inter-net track-to-track clearance on the same layer!
  let minTrackToTrackClearanceMil = null;
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i];
    if (a.role === 'neck_stub') continue;
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j];
      if (b.role === 'neck_stub' || a.net === b.net || a.layer !== b.layer) continue;
      const d = distSegToSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - (a.width + b.width) / 2;
      if (minTrackToTrackClearanceMil == null || d < minTrackToTrackClearanceMil) {
        minTrackToTrackClearanceMil = d;
      }
    }
  }
  if (minTrackToTrackClearanceMil != null) {
    minTrackToTrackClearanceMil = Number(Math.max(0, minTrackToTrackClearanceMil).toFixed(1));
  }

  const minWidthByNet = {};
  const powerTrunkWidthByNet = {};
  for (const s of segments) {
    const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
    if (s.role === 'power_trunk') {
      powerTrunkWidthByNet[s.net] = powerTrunkWidthByNet[s.net] == null ? s.width : Math.min(powerTrunkWidthByNet[s.net], s.width);
    }
    if (s.role === 'neck_stub' && len < 65) continue;
    minWidthByNet[s.net] = minWidthByNet[s.net] == null ? s.width : Math.min(minWidthByNet[s.net], s.width);
  }

  const bottomNonGndSegs = segments.filter((s) => s.layer === 2 && !planeNetSet.has(s.net)).length;
  const routingQuality = analyzeRoutingAngles(segments);

  return {
    segments,
    vias,
    failedConnections,
    ruleSpec: effectiveRules,
    metrics: {
      segmentCount: segments.length,
      directRoutedEdges,
      astarRoutedEdges,
      viaCount: vias.length,
      gndStitchVias: vias.filter((v) => v.role === 'gnd_stitch').length,
      gndFenceVias: fenceViasPlaced,
      thermalViasPlaced,
      bottomNonGndSegments: bottomNonGndSegs,
      swTotalLenMil,
      fbTotalLenMil,
      minSwToFbMil,
      minTrackToTrackClearanceMil,
      powerTrunkWidthByNet,
      minWidthByNet,
      standardizedWidthsMil: netWidths,
      routingQuality,
    },
  };
}

module.exports = {
  routePowerBoard,
  analyzeRoutingAngles,
  interiorAngleDeg,
  isCleanAngle,
  getPadHalfExtents,
  distPointToSeg,
  distSegToSeg,
  segmentsIntersect,
  buildDirectCandidates,
  isCleanAngle,
};
