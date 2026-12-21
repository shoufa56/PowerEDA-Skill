'use strict';

/**
 * Custom Power-Aware 2-Layer Grid A* PCB Router (Pure Node.js, NO autoRouting!).
 *
 * Key power-electronics routing features:
 *  1. IPC-2152 per-net trace widths (wide power trunks vs thin sensitive signals)
 *  2. Automatic fine-pitch pad neck-down (clean entry into SOT-23-6 / MBS pins without clearance DRC)
 *  3. Priority routing order: SW (compact high dv/dt island) -> High-current Power -> Sensitive FB/EN/BST
 *  4. EMI Repulsion field: FB/EN signals incur heavy A* cost near SW tracks & inductor body
 *  5. Solid Bottom GND Reference Plane protection:
 *     - Bottom layer penalized heavily for signal routing so GND plane stays intact
 *     - Bottom layer under SW hot-loop forbidden for non-GND traces
 *     - Every Top-layer SMD GND pad gets an obstacle-free stitching via straight into Bottom GND pour!
 *  6. Obstacle-checked thermal via array generation (never shorts foreign pads or tracks!)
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
  // pad.pad shape: ["RECT", w, h, r] or ["ELLIPSE", w, h] or ["OVAL", w, h]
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
  // Fast conservative bound + exact endpoint-to-segment distances (sufficient since routed segments don't cross)
  return Math.min(
    distPointToSeg(ax1, ay1, bx1, by1, bx2, by2),
    distPointToSeg(ax2, ay2, bx1, by1, bx2, by2),
    distPointToSeg(bx1, by1, ax1, ay1, ax2, ay2),
    distPointToSeg(bx2, by2, ax1, ay1, ax2, ay2)
  );
}

/**
 * Compute MST edges connecting all pads of a net (Prim's algorithm).
 */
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
 * High-current power pads form the primary trunk MST FIRST so heavy switching/load current
 * NEVER daisy-chains through tiny auxiliary pads (like 0603 bootstrap C3 or feedback R2/R1)!
 * Auxiliary low-current taps then branch off the closest primary power pad.
 */
function buildPowerNetEdges(net, pads) {
  if (pads.length <= 1) return [];
  const isAuxPad = (p) =>
    p.ref.startsWith('R') ||
    (net === 'SW' && p.ref.startsWith('C')); // bootstrap cap on SW

  const primary = pads.filter((p) => !isAuxPad(p));
  const aux = pads.filter((p) => isAuxPad(p));

  if (primary.length < 2) {
    return buildNetMst(pads).map(([a, b]) => ({ a, b, isAux: false }));
  }

  const edges = buildNetMst(primary).map(([a, b]) => ({ a, b, isAux: false }));
  for (const ap of aux) {
    let best = primary[0];
    let bestD = Infinity;
    for (const pp of primary) {
      const d = Math.hypot(ap.x - pp.x, ap.y - pp.y);
      if (d < bestD) { bestD = d; best = pp; }
    }
    edges.push({ a: ap, b: best, isAux: true });
  }
  return edges;
}

/**
 * Route an entire 2-layer power board with power-electronics engineering constraints.
 *
 * @param {object} input
 * @param {{x0:number,y0:number,width:number,height:number}} input.board
 * @param {Array<{ref:string,num:string,net:string,x:number,y:number,layer:number,pad:Array,rot?:number}>} input.pads
 * @param {object} input.pcbConstraints - from calculatePowerDesign()
 * @param {Array}  input.thermalViaZones - desired thermal via arrays from placer
 * @param {Array}  input.emiKeepouts - [{x, y, radiusMil}] around inductor body
 * @returns {{segments, vias, failedConnections, metrics}}
 */
function routePowerBoard({ board, pads, pcbConstraints, thermalViaZones = [], emiKeepouts = [] }) {
  const GRID = 10; // 10 mil (0.254mm) resolution
  const MARGIN = 40; // keep copper >= 40 mil (1.0mm) from board outline edge!
  const cols = Math.floor(board.width / GRID) + 1;
  const rows = Math.floor(board.height / GRID) + 1;

  const toGX = (x) => Math.max(0, Math.min(cols - 1, Math.round((x - board.x0) / GRID)));
  const toGY = (y) => Math.max(0, Math.min(rows - 1, Math.round((y - board.y0) / GRID)));
  const toWX = (gx) => board.x0 + gx * GRID;
  const toWY = (gy) => board.y0 + gy * GRID;

  const minClearance = Math.max(10, pcbConstraints?.minClearanceMil || 10);
  const swToFbMin = Math.max(40, pcbConstraints?.minSwToFbClearanceMil || 40);
  const netWidths = pcbConstraints?.minTraceWidthMil || {};

  // Keep ALL pads (including NC / empty-net pads!) in allPads so the router NEVER shorts over an NC pad!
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

  const segments = []; // { net, layer(1|2), x1, y1, x2, y2, width }
  const vias = [];     // { net, x, y, drill, dia, role }
  const failedConnections = [];

  // Helper: check if a circle/point at (wx, wy) with radius R collides with any foreign pad/segment/via on layer
  function isClearForNet(wx, wy, radius, layer, net, extraClearance = 0) {
    if (
      wx - radius < board.x0 + MARGIN ||
      wx + radius > board.x0 + board.width - MARGIN ||
      wy - radius < board.y0 + MARGIN ||
      wy + radius > board.y0 + board.height - MARGIN
    ) {
      return false;
    }
    const clr = minClearance + extraClearance;
    // Check foreign pads
    for (const p of allPads) {
      if (p.net === net) continue;
      // Multi-layer (12) through-hole pads block BOTH layer 1 and layer 2!
      if (p.layer !== 12 && p.layer !== layer) continue;
      const dx = Math.max(0, Math.abs(wx - p.x) - p.hw);
      const dy = Math.max(0, Math.abs(wy - p.y) - p.hh);
      if (dx * dx + dy * dy < Math.pow(radius + clr, 2)) return false;
    }
    // Check foreign routed segments
    for (const s of segments) {
      if (s.net === net || s.layer !== layer) continue;
      const d = distPointToSeg(wx, wy, s.x1, s.y1, s.x2, s.y2);
      if (d < radius + s.width / 2 + clr) return false;
    }
    // Check foreign vias (through-hole -> block both layers!)
    for (const v of vias) {
      if (v.net === net) continue;
      const d = Math.hypot(wx - v.x, wy - v.y);
      if (d < radius + v.dia / 2 + clr) return false;
    }
    return true;
  }

  // Helper: check if a via at (wx, wy) is clear on BOTH layers AND respects minimum drill-to-drill spacing even for same-net vias!
  function isViaClear(wx, wy, dia, net, extraClearance = 2, drill = 14) {
    const r = dia / 2;
    if (!isClearForNet(wx, wy, r, 1, net, extraClearance)) return false;
    if (!isClearForNet(wx, wy, r, 2, net, extraClearance)) return false;
    // Enforce same-net hole-to-hole clearance (JLCEDA DRC requires >= 12 mil edge-to-edge -> use >= 18 mil!)
    for (const v of vias) {
      const minCenterDist = Math.max((v.dia + dia) / 2 + 10, (v.drill + drill) / 2 + 18);
      if (Math.hypot(wx - v.x, wy - v.y) < minCenterDist) return false;
    }
    // Also avoid placing a via inside any through-hole pad (even same-net!) to prevent Hole-to-Hole DRC
    for (const p of allPads) {
      if (p.layer === 12) {
        const minD = Math.max(p.hw, p.hh) + r + 14;
        if (Math.hypot(wx - p.x, wy - p.y) < minD) return false;
      }
    }
    return true;
  }

  // Helper: sample along a candidate straight segment to confirm zero foreign collisions
  function isSegmentClear(x1, y1, x2, y2, width, layer, net, extraClearance = 0) {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.max(4, Math.ceil(len / 8));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const sx = x1 + (x2 - x1) * t;
      const sy = y1 + (y2 - y1) * t;
      if (!isClearForNet(sx, sy, width / 2, layer, net, extraClearance)) return false;
    }
    return true;
  }

  // Fine-pitch pad escape stub: for narrow SMD pads (e.g. SOT-23-6), exit cleanly perpendicular to avoid side shorting
  function computePadEntry(pad, traceWidth) {
    const isFinePitch = pad.hw < 16 || pad.hh < 16;
    const neckWidth = isFinePitch ? Math.min(traceWidth, Math.max(10, Math.floor(Math.min(pad.hw, pad.hh) * 1.6))) : traceWidth;
    // Try exact pad snapped grid cell first if clear; otherwise step outward along cardinal directions
    const gx0 = toGX(pad.x), gy0 = toGY(pad.y);
    const padLayer = pad.layer === 2 ? 2 : 1; // Multi(12) starts on layer 1 (or 2)

    // If grid cell differs from exact pad center, always emit exact pad-to-grid entry stub so connectivity is 100% exact!
    if (!isFinePitch && isClearForNet(toWX(gx0), toWY(gy0), traceWidth / 2, padLayer, pad.net, 0)) {
      const wx0 = toWX(gx0), wy0 = toWY(gy0);
      const stub = Math.hypot(wx0 - pad.x, wy0 - pad.y) >= 0.5
        ? { net: pad.net, layer: padLayer, x1: pad.x, y1: pad.y, x2: wx0, y2: wy0, width: neckWidth }
        : null;
      return { gx: gx0, gy: gy0, layer: padLayer, stub };
    }

    // Exit OUTWARD away from component body center first so fine-pitch IC pins NEVER route backward through the IC!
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

    // Try OUTWARD direction first across dist=1..14 so IC pins NEVER escape backward through the package body!
    for (const [dx, dy] of dirs) {
      for (let dist = 1; dist <= 14; dist++) {
        const tx = gx0 + dx * dist;
        const ty = gy0 + dy * dist;
        const wx = toWX(tx), wy = toWY(ty);
        if (!isClearForNet(wx, wy, traceWidth / 2, padLayer, pad.net, 0)) continue;
        let ok = true;
        for (let t = 0.3; t <= 0.85; t += 0.22) {
          if (!isClearForNet(pad.x + (wx - pad.x) * t, pad.y + (wy - pad.y) * t, neckWidth / 2, padLayer, pad.net, -2)) {
            ok = false; break;
          }
        }
        if (!ok) continue;
        return {
          gx: tx,
          gy: ty,
          layer: padLayer,
          stub: { net: pad.net, layer: padLayer, x1: pad.x, y1: pad.y, x2: wx, y2: wy, width: neckWidth },
        };
      }
    }
    const wx0 = toWX(gx0), wy0 = toWY(gy0);
    return {
      gx: gx0,
      gy: gy0,
      layer: padLayer,
      stub: Math.hypot(wx0 - pad.x, wy0 - pad.y) >= 0.5
        ? { net: pad.net, layer: padLayer, x1: pad.x, y1: pad.y, x2: wx0, y2: wy0, width: neckWidth }
        : null,
    };
  }

  // Build A* obstacle + EMI penalty grid for one net
  function buildGridForNet(net, width, isSensitive, isAc, startPt = null, goalPt = null) {
    const r = width / 2;
    const extraClr = isAc ? 8 : 0; // extra electrical clearance on AC nets!
    const blocked = [new Uint8Array(cols * rows), new Uint8Array(cols * rows)];
    const emiCost = new Float32Array(cols * rows);

    // 1. Mark board edge margin blocked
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

    // 2. Mark foreign pads blocked using exact rounded-corner Euclidean distance (matches isClearForNet!)
    const clr = minClearance + extraClr;
    const radClr2 = Math.pow(r + clr, 2);
    for (const p of allPads) {
      if (p.net === net) continue;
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

    // 3. Mark foreign segments blocked + SW EMI repulsion zone for sensitive nets
    for (const s of segments) {
      if (s.net === net) continue;
      const lIdx = s.layer === 2 ? 1 : 0;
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
          // Protect solid GND plane directly beneath SW node!
          if (isSwSeg && d < s.width / 2 + 25) blocked[1][idx] = 1;
          // Hard + soft EMI exclusion for sensitive nets (FB/EN) around SW!
          // Exempt a 95 mil pin-escape halo around the IC's own FB/EN pad so fine-pitch SOT-23-6 pins can always exit cleanly away from SW!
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

    // 4. Mark foreign vias blocked on BOTH layers
    for (const v of vias) {
      if (v.net === net) continue;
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

    // 5. Magnetic EMI keepout under/near power inductor for sensitive FB signals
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
              emiCost[gy * cols + gx] += 60;
            }
          }
        }
      }
    }

    return { blocked, emiCost };
  }

  // 2-Layer A* search with strong Top-layer preference (preserving Bottom solid GND plane!)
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

    // Allow start & goal cells even if close to own pad
    blocked[sL][start.gy * cols + start.gx] = 0;
    blocked[gL][goal.gy * cols + goal.gx] = 0;

    const heap = new MinHeap();
    gScore[startIdx] = 0;
    heap.push({ idx: startIdx, f: Math.abs(start.gx - goal.gx) + Math.abs(start.gy - goal.gy) });

    // 8-directional routing (orthogonal + 45-degree power-friendly corners!)
    const DIRS = [
      [1, 0, 1.0], [-1, 0, 1.0], [0, 1, 1.0], [0, -1, 1.0],
      [1, 1, 1.42], [1, -1, 1.42], [-1, 1, 1.42], [-1, -1, 1.42],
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

      // Layer cost: Bottom layer (l=1) penalized 3.5x to keep bottom GND plane intact!
      const layerMul = l === 1 ? 3.5 : 1.0;

      for (let d = 0; d < DIRS.length; d++) {
        const nx = gx + DIRS[d][0];
        const ny = gy + DIRS[d][1];
        if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
        const cellIdx = ny * cols + nx;
        if (blocked[l][cellIdx]) continue;
        // For diagonal moves, also require both orthogonal neighbors unblocked to avoid clipping corners!
        if (d >= 4) {
          if (blocked[l][gy * cols + nx] || blocked[l][ny * cols + gx]) continue;
        }
        const nIdx = l * N + cellIdx;
        if (closed[nIdx]) continue;

        const bendPenalty = (prevD >= 0 && prevD !== d) ? 0.45 : 0;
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

      // Layer switch (via): only when via fits cleanly on BOTH layers!
      const otherL = 1 - l;
      const cellIdx = gy * cols + gx;
      if (!blocked[otherL][cellIdx]) {
        const nIdx = otherL * N + cellIdx;
        if (!closed[nIdx] && isViaClear(toWX(gx), toWY(gy), viaDia, net, 2)) {
          const ng = curG + 18; // high via cost discourages unnecessary layer jumps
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

    if (found < 0) return null;

    // Reconstruct path & compress collinear steps into clean segments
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

  // ---- PHASE 1: Determine power-aware net routing order (excluding GND, which uses solid Bottom plane + vias!) ----
  const nonGndNets = Object.keys(padsByNet).filter((n) => n !== 'GND');
  const priorityOf = (n) => {
    if (n === 'SW') return 0; // Highest priority: shortest possible high dv/dt island!
    if (['VIN', 'VOUT', 'VRECT', 'VIN_RAW', 'AC_L', 'AC_N', 'AC_IN'].includes(n)) return 1;
    if (n === 'BST') return 2;
    return 3; // Sensitive signals (FB, EN) route last with SW EMI avoidance!
  };
  nonGndNets.sort((a, b) => priorityOf(a) - priorityOf(b));

  for (const net of nonGndNets) {
    const netPads = padsByNet[net];
    if (netPads.length < 2) continue;
    const targetWidth = netWidths[net] || (priorityOf(net) <= 1 ? 24 : 12);
    const isSensitive = ['FB', 'EN'].includes(net);
    const isAc = net.startsWith('AC_');
    const viaDrill = targetWidth >= 24 ? 16 : 12;
    const viaDia = targetWidth >= 24 ? 32 : 24;

    const edges = buildPowerNetEdges(net, netPads);
    for (const { a: pA, b: pB, isAux: isAuxTap } of edges) {
      let routed = null;
      const widthCandidates = isAuxTap
        ? [Math.min(targetWidth, 14), 12, 10]
        : (targetWidth >= 24 ? [targetWidth, Math.max(20, targetWidth - 6), 16] : [targetWidth, 12]);
      for (const w of widthCandidates) {
        const entryA = computePadEntry(pA, w);
        const entryB = computePadEntry(pB, w);
        const { blocked, emiCost } = buildGridForNet(net, w, isSensitive, isAc, pA, pB);
        const res = runAStar(entryA, entryB, blocked, emiCost, viaDia, net);
        if (res) {
          const segRole = isSensitive ? 'signal' : (isAuxTap ? 'aux_tap' : 'power_trunk');
          if (entryA.stub) segments.push({ ...entryA.stub, role: 'neck_stub' });
          if (entryB.stub) segments.push({ ...entryB.stub, role: 'neck_stub' });
          for (const s of res.segs) segments.push({ net, width: w, role: segRole, ...s });
          for (const v of res.pathVias) vias.push({ net, x: v.x, y: v.y, drill: viaDrill, dia: viaDia, role: 'signal_jump' });
          routed = { width: w };
          break;
        }
      }
      if (!routed) {
        failedConnections.push({ net, from: `${pA.ref}.${pA.num}`, to: `${pB.ref}.${pB.num}` });
      }
    }
  }

  // ---- PHASE 2: Drop every Top-layer SMD GND pad into the Solid Bottom GND Reference Plane via stitching vias! ----
  const gndPads = padsByNet.GND || [];
  const gndStubWidth = Math.min(24, netWidths.GND || 24);
  for (const gp of gndPads) {
    if (gp.layer === 12 || gp.layer === 2) continue; // Through-hole & Bottom pads connect directly to Bottom GND pour!
    const isFine = gp.hw < 16 || gp.hh < 16;
    const stubW = isFine ? 12 : Math.min(20, gndStubWidth);
    const vDrill = isFine ? 12 : 16;
    const vDia = isFine ? 24 : 30;
    const gx0 = toGX(gp.x), gy0 = toGY(gp.y);

    // Search spiral rings around GND pad for closest obstacle-free via site
    let placedVia = null;
    outer: for (let rad = 3; rad <= 16; rad++) {
      for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
          const wx = toWX(gx0 + dx), wy = toWY(gy0 + dy);
          if (!isViaClear(wx, wy, vDia, 'GND', 3)) continue;
          // Verify straight stub on Top layer doesn't collide with any foreign obstacle!
          if (!isSegmentClear(gp.x, gp.y, wx, wy, stubW, 1, 'GND', 1)) continue;
          segments.push({ net: 'GND', layer: 1, x1: gp.x, y1: gp.y, x2: wx, y2: wy, width: stubW, role: 'gnd_stitch' });
          vias.push({ net: 'GND', x: wx, y: wy, drill: vDrill, dia: vDia, role: 'gnd_stitch', ref: gp.ref });
          placedVia = { wx, wy };
          break outer;
        }
      }
    }
    if (!placedVia) {
      failedConnections.push({ net: 'GND', from: `${gp.ref}.${gp.num}`, to: 'BOTTOM_GND_PLANE' });
    }
  }

  // ---- PHASE 3: Place Thermal Via Arrays (strictly obstacle-checked against all pads/tracks/vias!) ----
  let thermalViasPlaced = 0;
  for (const z of thermalViaZones) {
    const net = z.net || 'GND';
    const drill = 12; // ~0.3mm thermal via drill
    const dia = 24;   // ~0.6mm thermal via pad
    for (let r = 0; r < z.rows; r++) {
      for (let c = 0; c < z.cols; c++) {
        const vx = Math.round(z.cx + (c - (z.cols - 1) / 2) * z.pitch);
        const vy = Math.round(z.cy + (r - (z.rows - 1) / 2) * z.pitch);
        if (isViaClear(vx, vy, dia, net, 4, drill)) {
          if (net === 'GND') {
            vias.push({ net, x: vx, y: vy, drill, dia, role: 'thermal_via', zone: z.label });
            thermalViasPlaced++;
          } else {
            // Connect to closest same-net pad ONLY if straight trace is 100% obstacle-free!
            const targetPad = (padsByNet[net] || []).sort((a, b) => Math.hypot(a.x - vx, a.y - vy) - Math.hypot(b.x - vx, b.y - vy))[0];
            if (targetPad && Math.hypot(targetPad.x - vx, targetPad.y - vy) < 300 && isSegmentClear(targetPad.x, targetPad.y, vx, vy, 18, 1, net, 2)) {
              vias.push({ net, x: vx, y: vy, drill, dia, role: 'thermal_via', zone: z.label });
              segments.push({ net, layer: 1, x1: targetPad.x, y1: targetPad.y, x2: vx, y2: vy, width: 18, role: 'thermal' });
              thermalViasPlaced++;
            }
          }
        }
      }
    }
  }

  // ---- PHASE 4: Compute quantitative power PCB metrics ----
  const swSegs = segments.filter((s) => s.net === 'SW');
  const fbSegs = segments.filter((s) => s.net === 'FB');
  const swTotalLenMil = Number(swSegs.reduce((acc, s) => acc + Math.hypot(s.x2 - s.x1, s.y2 - s.y1), 0).toFixed(1));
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
    metrics: {
      segmentCount: segments.length,
      viaCount: vias.length,
      gndStitchVias: vias.filter((v) => v.role === 'gnd_stitch').length,
      thermalViasPlaced,
      bottomNonGndSegments: bottomNonGndSegs,
      swTotalLenMil,
      minSwToFbMil,
      powerTrunkWidthByNet,
      minWidthByNet,
    },
  };
}

module.exports = { routePowerBoard, getPadHalfExtents, distPointToSeg, distSegToSeg };
