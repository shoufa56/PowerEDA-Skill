'use strict';

const { buildPowerDrcRuleSpec, classifyNet } = require('./rules');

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

function distSegToSeg(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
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
    (net === 'SW' && (p.ref.startsWith('C') || (p.ref === 'U1' && (p.hw < 16 || p.hh < 16)))) ||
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
    edges.push({ a: ap, b: best, isAux: true });
  }
  return edges;
}

/**
 * Generate clean geometric Top-layer path candidates (straight, 45° chamfered doglegs, mitered L).
 */
function buildDirectCandidates(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const adx = Math.abs(dx), ady = Math.abs(dy);
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const cands = [];

  // 1. Exact straight line (aligned H, V, or 45°)
  if (adx < 1 || ady < 1 || Math.abs(adx - ady) < 1) {
    cands.push([[x1, y1], [x2, y2]]);
    return cands;
  }

  // 2. Clean 45° chamfered doglegs (the gold standard of manual power PCB routing!)
  if (adx >= ady) {
    // (a) Symmetric centered H -> 45° -> H
    const mx = (x1 + x2) / 2;
    const h = ady / 2;
    if (adx > ady + 10) {
      cands.push([[x1, y1], [mx - sx * h, y1], [mx + sx * h, y2], [x2, y2]]);
    }
    // (b) H then 45°
    cands.push([[x1, y1], [x2 - sx * ady, y1], [x2, y2]]);
    // (c) 45° then H
    cands.push([[x1, y1], [x1 + sx * ady, y2], [x2, y2]]);
  } else {
    const my = (y1 + y2) / 2;
    const h = adx / 2;
    if (ady > adx + 10) {
      cands.push([[x1, y1], [x1, my - sy * h], [x2, my + sy * h], [x2, y2]]);
    }
    cands.push([[x1, y1], [x1, y2 - sy * adx], [x2, y2]]);
    cands.push([[x1, y1], [x2, y1 + sy * adx], [x2, y2]]);
  }

  // 3. Mitered orthogonal L-bends (replaces sharp 90° corners with 25mil 45° bevels!)
  const m = Math.min(25, adx * 0.4, ady * 0.4);
  if (m >= 6) {
    cands.push([[x1, y1], [x2 - sx * m, y1], [x2, y1 + sy * m], [x2, y2]]);
    cands.push([[x1, y1], [x1, y2 - sy * m], [x1 + sx * m, y2], [x2, y2]]);
  } else {
    cands.push([[x1, y1], [x2, y1], [x2, y2]]);
    cands.push([[x1, y1], [x1, y2], [x2, y2]]);
  }
  return cands;
}

/**
 * Check if a candidate segment direction is clean orthogonal or 45-degree.
 */
function isCleanAngle(x1, y1, x2, y2) {
  const dx = Math.abs(x2 - x1), dy = Math.abs(y2 - y1);
  if (dx < 0.5 || dy < 0.5) return true;
  return Math.abs(dx - dy) <= 1.5;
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
    const cls = classifyNet(net);
    // Include +1.5..2.0 mil engineering manufacturing margin above strict JLCEDA DRC limits
    // so curved track endcaps and grid quantization NEVER trigger borderline clearance DRC!
    if (cls === 'PWR_AC') {
      return { track: (clrCfg.acTrackToTrack || 20) + 2.5, pad: (clrCfg.acTrackToPad || 12) + 2, via: 18 };
    }
    if (cls === 'PWR_MAIN' || cls === 'PWR_SW' || cls === 'GND_PLANE') {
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

  const segments = []; // { net, layer(1|2), x1, y1, x2, y2, width, role }
  const vias = [];     // { net, x, y, drill, dia, role }
  const failedConnections = [];

  // Check if a point/circle (wx, wy, radius) clears outline, mounting holes, foreign pads, foreign tracks, and foreign vias
  function isClearForNet(wx, wy, radius, layer, net, extraClearance = 0) {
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
    for (const p of allPads) {
      if (p.net === net) continue;
      if (p.layer !== 12 && p.layer !== layer) continue;
      const otherProf = p.net ? clearanceProfileFor(p.net) : prof;
      const reqPadClr = Math.max(padClr, otherProf.pad + extraClearance);
      const dx = Math.max(0, Math.abs(wx - p.x) - p.hw);
      const dy = Math.max(0, Math.abs(wy - p.y) - p.hh);
      if (dx * dx + dy * dy < Math.pow(radius + reqPadClr, 2)) return false;
    }
    // Check foreign routed segments
    for (const s of segments) {
      if (s.net === net || s.layer !== layer) continue;
      const otherProf = clearanceProfileFor(s.net);
      const reqTrkClr = Math.max(trkClr, otherProf.track + extraClearance);
      const d = distPointToSeg(wx, wy, s.x1, s.y1, s.x2, s.y2);
      if (d < radius + s.width / 2 + reqTrkClr) return false;
    }
    // Check foreign vias
    for (const v of vias) {
      if (v.net === net) continue;
      const otherProf = clearanceProfileFor(v.net);
      const reqViaClr = Math.max(viaClr, otherProf.via + extraClearance);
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
      if (!isClearForNet(sx, sy, width / 2, layer, net, extraClearance)) return false;
      if (emiOpts?.isSensitive && !isEmiClearForSensitive(sx, sy, width / 2, emiOpts.startPt, emiOpts.goalPt)) {
        return false;
      }
    }
    return true;
  }

  // Fine-pitch pad escape stub (outward from component body center)
  function computePadEntry(pad, traceWidth) {
    const isFinePitch = pad.hw < 16 || pad.hh < 16;
    const neckWidth = isFinePitch ? Math.min(traceWidth, Math.max(10, Math.floor(Math.min(pad.hw, pad.hh) * 1.55))) : traceWidth;
    const gx0 = toGX(pad.x), gy0 = toGY(pad.y);
    const padLayer = pad.layer === 2 ? 2 : 1;

    if (!isFinePitch && isClearForNet(toWX(gx0), toWY(gy0), traceWidth / 2, padLayer, pad.net, 0)) {
      const wx0 = toWX(gx0), wy0 = toWY(gy0);
      const stub = Math.hypot(wx0 - pad.x, wy0 - pad.y) >= 0.5
        ? { net: pad.net, layer: padLayer, x1: pad.x, y1: pad.y, x2: wx0, y2: wy0, width: neckWidth }
        : null;
      return { gx: gx0, gy: gy0, wx: wx0, wy: wy0, layer: padLayer, isFinePitch, stub };
    }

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

    for (const [dx, dy] of dirs) {
      for (let dist = 1; dist <= 14; dist++) {
        const tx = gx0 + dx * dist;
        const ty = gy0 + dy * dist;
        const wx = toWX(tx), wy = toWY(ty);
        if (!isClearForNet(wx, wy, traceWidth / 2, padLayer, pad.net, 0)) continue;
        let ok = true;
        for (let t = 0.2; t <= 0.9; t += 0.14) {
          if (!isClearForNet(pad.x + (wx - pad.x) * t, pad.y + (wy - pad.y) * t, neckWidth / 2, padLayer, pad.net, 0)) {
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
          stub: { net: pad.net, layer: padLayer, x1: pad.x, y1: pad.y, x2: wx, y2: wy, width: neckWidth },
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
      stub: Math.hypot(wx0 - pad.x, wy0 - pad.y) >= 0.5
        ? { net: pad.net, layer: padLayer, x1: pad.x, y1: pad.y, x2: wx0, y2: wy0, width: neckWidth }
        : null,
    };
  }

  /**
   * Direct-Path-First Clean Geometric Router (Top Layer, 0 vias, razor-straight / 45° bends!).
   * Tries exact pad centers first when neither pad is fine-pitch, else entry points.
   */
  function tryCleanDirectRoute(pA, pB, entryA, entryB, width, net, isSensitive) {
    if (entryA.layer !== 1 || entryB.layer !== 1) return null;
    const emiOpts = { isSensitive, startPt: pA, goalPt: pB, skipEnds: false };

    // Prefer exact pad-center-to-pad-center straight/45° line if neither pad requires neck-down!
    const pairs = [];
    if (!entryA.isFinePitch && !entryB.isFinePitch) {
      pairs.push({ x1: pA.x, y1: pA.y, x2: pB.x, y2: pB.y, useStubs: false });
    }
    pairs.push({ x1: entryA.wx, y1: entryA.wy, x2: entryB.wx, y2: entryB.wy, useStubs: true });

    for (const pair of pairs) {
      const cands = buildDirectCandidates(pair.x1, pair.y1, pair.x2, pair.y2);
      for (const pts of cands) {
        let ok = true;
        for (let i = 0; i < pts.length - 1; i++) {
          if (!isSegmentClear(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], width, 1, net, 0.5, {
            ...emiOpts,
            skipEnds: !pair.useStubs && (i === 0 || i === pts.length - 2),
          })) {
            ok = false; break;
          }
        }
        if (ok) {
          const segs = [];
          for (let i = 0; i < pts.length - 1; i++) {
            if (Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) >= 0.5) {
              segs.push({ layer: 1, x1: pts[i][0], y1: pts[i][1], x2: pts[i + 1][0], y2: pts[i + 1][1] });
            }
          }
          return { segs, pathVias: [], usedDirectExact: !pair.useStubs };
        }
      }
    }
    return null;
  }

  /**
   * Post-A* Path Smoother: replaces jagged multi-step A* zigzags with clean H / V / 45° shortcuts
   * while verifying every candidate shortcut against all obstacles & EMI rules.
   */
  function smoothSegments(rawSegs, width, net, isSensitive, startPt, goalPt) {
    if (rawSegs.length <= 1) return rawSegs;
    const emiOpts = { isSensitive, startPt, goalPt, skipEnds: false };
    const result = [];

    // Group contiguous same-layer segments into vertex chains
    let idx = 0;
    while (idx < rawSegs.length) {
      const layer = rawSegs[idx].layer;
      const pts = [[rawSegs[idx].x1, rawSegs[idx].y1]];
      while (idx < rawSegs.length && rawSegs[idx].layer === layer) {
        pts.push([rawSegs[idx].x2, rawSegs[idx].y2]);
        idx++;
      }

      // Greedy farthest clean-angle shortcut pass
      const smoothed = [pts[0]];
      let i = 0;
      while (i < pts.length - 1) {
        let jumped = false;
        for (let j = pts.length - 1; j > i + 1; j--) {
          const [ax, ay] = pts[i];
          const [bx, by] = pts[j];
          // 1. Try direct clean-angle (0/45/90°) shortcut
          if (isCleanAngle(ax, ay, bx, by) && isSegmentClear(ax, ay, bx, by, width, layer, net, 0.5, emiOpts)) {
            smoothed.push([bx, by]);
            i = j;
            jumped = true;
            break;
          }
          // 2. Try 2-segment 45° dogleg shortcut when skipping >= 3 jagged vertices
          if (j >= i + 3) {
            const cands = buildDirectCandidates(ax, ay, bx, by).slice(0, 3);
            for (const c of cands) {
              let ok = true;
              for (let k = 0; k < c.length - 1; k++) {
                if (!isSegmentClear(c[k][0], c[k][1], c[k + 1][0], c[k + 1][1], width, layer, net, 0.5, emiOpts)) {
                  ok = false; break;
                }
              }
              if (ok) {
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

      // Collapse collinear consecutive vertices
      const cleanPts = [smoothed[0]];
      for (let k = 1; k < smoothed.length - 1; k++) {
        const prev = cleanPts[cleanPts.length - 1];
        const cur = smoothed[k];
        const next = smoothed[k + 1];
        const cross = (cur[0] - prev[0]) * (next[1] - cur[1]) - (cur[1] - prev[1]) * (next[0] - cur[0]);
        if (Math.abs(cross) > 0.5) cleanPts.push(cur);
      }
      cleanPts.push(smoothed[smoothed.length - 1]);

      for (let k = 0; k < cleanPts.length - 1; k++) {
        if (Math.hypot(cleanPts[k + 1][0] - cleanPts[k][0], cleanPts[k + 1][1] - cleanPts[k][1]) >= 0.5) {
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
      const clr = Math.max(prof.pad, otherProf.pad);
      const radClr2 = Math.pow(r + clr, 2);
      const rx = p.hw + r + clr;
      const ry = p.hh + r + clr;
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
          if (dx * dx + dy2 >= radClr2) continue;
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
      const clr = Math.max(prof.track, otherProf.track);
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
          if (isSwSeg && d < s.width / 2 + 25) blocked[1][idx] = 1;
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
      const clr = Math.max(prof.via, otherProf.via);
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

    return { blocked, emiCost };
  }

  // 2-Layer A* search with strong Top-layer preference & strong bend penalty for sleek traces
  function runAStar(start, goal, blocked, emiCost, viaDia, net) {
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

    const heap = new MinHeap();
    gScore[startIdx] = 0;
    heap.push({ idx: startIdx, f: Math.hypot(start.gx - goal.gx, start.gy - goal.gy) });

    const DIRS = [
      [1, 0, 1.0], [-1, 0, 1.0], [0, 1, 1.0], [0, -1, 1.0],
      [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414],
    ];

    let found = -1;
    let expansions = 0;
    const MAX_EXPANSIONS = 120000;

    while (heap.size > 0 && expansions < MAX_EXPANSIONS) {
      const cur = heap.pop();
      const idx = cur.idx;
      if (closed[idx]) continue;
      closed[idx] = 1;
      expansions++;

      if (idx === goalIdx) { found = idx; break; }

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

        // Higher bend penalty (1.2) produces long, straight, hand-routed looking lines!
        const bendPenalty = (prevD >= 0 && prevD !== d) ? 1.2 : 0;
        const stepCost = DIRS[d][2] * layerMul + bendPenalty + emiCost[cellIdx];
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
      let prio;
      if (net === 'Q2_S') prio = edge.isAux ? 4 : 0; // Drop straight south from Q2.S into RS1..RS4 before SW routes out!
      else if (net === 'SW') prio = edge.isAux ? 0.8 : 0.4;
      else if (['VBUS', 'VIN_RAW', 'VIN_PROT', 'VIN', 'VOUT', 'V3V3', 'VRECT', 'AC_IN', 'AC_L', 'AC_N'].includes(net)) prio = edge.isAux ? 4 : 1;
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
    const candidates = [];
    for (let dist = 3; dist <= 12; dist++) {
      candidates.push([0, dyPrimary * dist]);
      candidates.push([1, dyPrimary * dist]);
      candidates.push([-1, dyPrimary * dist]);
      candidates.push([2, dyPrimary * dist]);
      candidates.push([-2, dyPrimary * dist]);
    }
    for (let rad = 3; rad <= 18; rad++) {
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
          candidates.push([dx, dy]);
        }
      }
    }

    let placedVia = null;
    for (const [dx, dy] of candidates) {
      const wx = toWX(gx0 + dx), wy = toWY(gy0 + dy);
      if (!isViaClear(wx, wy, vDia, planeNet, 3, vDrill)) continue;
      if (!isSegmentClear(gp.x, gp.y, wx, wy, stubW, 1, planeNet, 1, { skipEnds: true })) continue;
      segments.push({ net: planeNet, layer: 1, x1: gp.x, y1: gp.y, x2: wx, y2: wy, width: stubW, role: 'gnd_stitch' });
      vias.push({ net: planeNet, x: wx, y: wy, drill: vDrill, dia: vDia, role: 'gnd_stitch', ref: gp.ref });
      placedVia = { wx, wy };
      break;
    }
    // Master Power Rule: Place a 2nd parallel low-inductance return via next to high-current capacitor / TVS / shunt pads!
    if (placedVia && !isFine && /^([CD]|RS)\d+$/.test(gp.ref)) {
      for (const offset of [[40, 0], [-40, 0], [0, dyPrimary * 40]]) {
        const vx2 = placedVia.wx + offset[0];
        const vy2 = placedVia.wy + offset[1];
        if (!isViaClear(vx2, vy2, vDia, planeNet, 4, vDrill)) continue;
        if (!isSegmentClear(placedVia.wx, placedVia.wy, vx2, vy2, stubW, 1, planeNet, 1, { skipEnds: true })) continue;
        segments.push({ net: planeNet, layer: 1, x1: placedVia.wx, y1: placedVia.wy, x2: vx2, y2: vy2, width: stubW, role: 'gnd_stitch' });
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

    const { net, a: pA, b: pB, isAux: isAuxTap } = task;
    const targetWidth = netWidths[net] || (task.prio <= 1 ? 30 : 10);
    // Keep BOTH high-Z FB AND R2's VOUT Kelvin-sense trace cleanly out of L1's magnetic EMI zone!
    const isSensitive = ['FB'].includes(net) || (net === 'VOUT' && isAuxTap && (pA.ref === 'R2' || pB.ref === 'R2'));
    const viaDrill = targetWidth >= 24 && !isAuxTap ? 16 : 12;
    const viaDia = targetWidth >= 24 && !isAuxTap ? 32 : 24;

    let routed = null;
    // Cap trace width to <= 60mil when directly touching 100mil-pitch TO-220 leads (Q1/Q2)
    // so adjacent TO-220 pins keep >= 30mil clearance while TOP+IN2 2oz pours carry full 30A!
    const touchesTo220 = ['Q1', 'Q2'].includes(pA.ref) || ['Q1', 'Q2'].includes(pB.ref);
    const effTargetWidth = touchesTo220 ? Math.min(targetWidth, 60) : targetWidth;
    const widthCandidates = isAuxTap
      ? [Math.min(effTargetWidth, 14), 12, 10]
      : (effTargetWidth >= 24 ? [effTargetWidth, Math.max(24, effTargetWidth - 10), 20] : [effTargetWidth, 10]);

    for (const w of widthCandidates) {
      const entryA = computePadEntry(pA, w);
      const entryB = computePadEntry(pB, w);

      // Step A: Try razor-clean direct geometric H / V / 45° route FIRST!
      let res = tryCleanDirectRoute(pA, pB, entryA, entryB, w, net, isSensitive);
      let usedDirect = Boolean(res);

      // Step B: Fall back to 2-layer grid A* + 45°/orthogonal path smoother!
      if (!res) {
        const { blocked, emiCost } = buildGridForNet(net, w, isSensitive, pA, pB);
        const astar = runAStar(entryA, entryB, blocked, emiCost, viaDia, net);
        if (astar) {
          res = {
            segs: smoothSegments(astar.segs, w, net, isSensitive, pA, pB),
            pathVias: astar.pathVias,
            usedDirectExact: false,
          };
        }
      }

      if (res) {
        const segRole = ['FB', 'EN', 'BST'].includes(net) ? 'signal' : (isAuxTap ? 'aux_tap' : 'power_trunk');
        if (!res.usedDirectExact) {
          if (entryA.stub) segments.push({ ...entryA.stub, role: 'neck_stub' });
          if (entryB.stub) segments.push({ ...entryB.stub, role: 'neck_stub' });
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

  const bottomNonGndSegs = segments.filter((s) => s.layer === 2 && s.net !== 'GND').length;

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
    },
  };
}

module.exports = {
  routePowerBoard,
  getPadHalfExtents,
  distPointToSeg,
  distSegToSeg,
  buildDirectCandidates,
  isCleanAngle,
};
