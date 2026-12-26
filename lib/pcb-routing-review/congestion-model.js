'use strict';

/**
 * PCB Routing Review — Dual Congestion Model:
 *   1. Geometric Copper Occupancy Rate (κ_occ) via Sub-Grid Union Bitmap (no double-counting,
 *      explicit boundaryAreaUncertaintyEstimate, provenAreaErrorBound = null unless proven).
 *   2. Cutline Routing Resource Pressure (ψ_res) heuristic (diagonal projection, merged obstacle
 *      intervals, arc multi-crossing vs discrete-chord deduplication, zero-channel states,
 *      UNKNOWN on missing width/clearance rules).
 *
 * Also exports estimateCopperUnionAreaMm2() for exact per-layer copper geometry union area
 * (excluding COMPONENT_INTERNAL_EDGE, supporting POURED polygons with clearance holes).
 */

const clr = require('../audit/clearance');
const { exactPointToArcCenterline, MIL_TO_MM } = require('./error-model');

const DEFAULT_CONGESTION_CONFIG = Object.freeze({
  cellSizeMil: 200,
  gridResolutionMil: 5,
  occupancyWarn: 0.75,        // Configurable empirical initial warning threshold (NOT an industry standard)
  routingPressureWarn: 0.80,  // Configurable empirical initial warning threshold (NOT an industry standard)
});

function boxDistToSeg(cx, cy, halfSide, x1, y1, x2, y2) {
  // Exact minimum distance from axis-aligned square [cx-h, cx+h] x [cy-h, cy+h] to segment
  const dCenter = clr.pointToSeg(cx, cy, x1, y1, x2, y2);
  const diag = Math.SQRT2 * halfSide;
  if (dCenter > diag + 1e-9) {
    // Lower bound shortcut only when strictly outside; refine exact square-to-segment distance
    const x0 = cx - halfSide, x1b = cx + halfSide, y0 = cy - halfSide, y1b = cy + halfSide;
    if (x1 >= x0 && x1 <= x1b && y1 >= y0 && y1 <= y1b) return 0;
    if (x2 >= x0 && x2 <= x1b && y2 >= y0 && y2 <= y1b) return 0;
    return clr.distSegToBBox(x1, y1, x2, y2, 0, { x0, y0, x1: x1b, y1: y1b });
  }
  return clr.distSegToBBox(x1, y1, x2, y2, 0, { x0: cx - halfSide, y0: cy - halfSide, x1: cx + halfSide, y1: cy + halfSide });
}

function padContainsPoint(px, py, pad) {
  const hw = pad.w / 2, hh = pad.h / 2;
  if (pad.shape === 'ELLIPSE' && Math.abs(pad.w - pad.h) < 1.0) {
    return Math.hypot(px - pad.x, py - pad.y) <= hw + 1e-9;
  }
  const dx = px - pad.x, dy = py - pad.y;
  const rad = -((Number(pad.angle) || 0) * Math.PI) / 180;
  const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
  const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
  return Math.abs(lx) <= hw + 1e-9 && Math.abs(ly) <= hh + 1e-9;
}

function squareIntersectsPad(cx, cy, halfSide, pad) {
  // Quick AABB rejection using outer radius
  const maxR = Math.hypot(pad.w / 2, pad.h / 2) + Math.SQRT2 * halfSide;
  if (Math.hypot(cx - pad.x, cy - pad.y) > maxR + 1e-9) return 0; // 0 = outside

  const corners = [
    [cx - halfSide, cy - halfSide],
    [cx + halfSide, cy - halfSide],
    [cx + halfSide, cy + halfSide],
    [cx - halfSide, cy + halfSide],
  ];
  let insideCount = 0;
  for (const [qx, qy] of corners) {
    if (padContainsPoint(qx, qy, pad)) insideCount++;
  }
  if (insideCount === 4) return 2; // strictly inside
  if (insideCount > 0 || padContainsPoint(cx, cy, pad)) return 1; // partial boundary

  // Check if pad center lies inside sub-cell box (handles tiny sub-grid pads!)
  if (Math.abs(pad.x - cx) <= halfSide && Math.abs(pad.y - cy) <= halfSide) return 1;

  // Edge-to-pad distance <= halfSide for thin rotated pads cutting through sub-cell
  const d = clr.distPointToPad(cx, cy, 0, pad);
  if (d <= Math.SQRT2 * halfSide) {
    // Check 4 box edges against pad
    for (let i = 0; i < 4; i++) {
      const [ax, ay] = corners[i];
      const [bx, by] = corners[(i + 1) % 4];
      if (clr.distSegToPad(ax, ay, bx, by, 0, pad) <= 1e-6) return 1;
    }
  }
  return 0;
}

function squareIntersectsPrimitive(cx, cy, halfSide, prim) {
  const halfDiag = Math.SQRT2 * halfSide;

  if (prim.type === 'LINE') {
    const hw = (prim.width || 0) / 2;
    const dCenter = clr.pointToSeg(cx, cy, prim.x1, prim.y1, prim.x2, prim.y2);
    if (dCenter <= hw - halfDiag) return 2; // strictly inside
    if (dCenter > hw + halfDiag + 1e-9) return 0;
    const dBox = boxDistToSeg(cx, cy, halfSide, prim.x1, prim.y1, prim.x2, prim.y2);
    return dBox <= hw + 1e-9 ? 1 : 0;
  }

  if (prim.type === 'ARC') {
    if (!prim.arc?.ok) return 0;
    const hw = (prim.width || 0) / 2;
    const dCenter = exactPointToArcCenterline(cx, cy, prim.arc);
    if (dCenter <= hw - halfDiag) return 2;
    if (dCenter > hw + halfDiag + 1e-9) return 0;
    // Check center + 4 sub-cell corners against exact arc centerline (catches thin sub-grid arcs)
    if (dCenter <= hw + halfSide) return 1;
    const corners = [
      [cx - halfSide, cy - halfSide], [cx + halfSide, cy - halfSide],
      [cx + halfSide, cy + halfSide], [cx - halfSide, cy + halfSide],
    ];
    for (const [qx, qy] of corners) {
      if (exactPointToArcCenterline(qx, qy, prim.arc) <= hw + 1e-9) return 1;
    }
    return 0;
  }

  if (prim.type === 'VIA') {
    const r = (prim.dia || 0) / 2;
    const dx = Math.max(0, Math.abs(prim.x - cx) - halfSide);
    const dy = Math.max(0, Math.abs(prim.y - cy) - halfSide);
    if (Math.hypot(dx, dy) > r + 1e-9) return 0;
    const dCenter = Math.hypot(prim.x - cx, prim.y - cy);
    return dCenter + halfDiag <= r ? 2 : 1;
  }

  if (prim.type === 'PAD') {
    return squareIntersectsPad(cx, cy, halfSide, prim);
  }

  if (prim.type === 'POURED') {
    if (!prim.fills || !prim.fills.length || !prim.bbox) return 0;
    const bb = prim.bbox;
    if (cx + halfSide < bb.x0 || cx - halfSide > bb.x1 || cy + halfSide < bb.y0 || cy - halfSide > bb.y1) return 0;
    const corners = [
      [cx - halfSide, cy - halfSide], [cx + halfSide, cy - halfSide],
      [cx + halfSide, cy + halfSide], [cx - halfSide, cy + halfSide],
    ];
    const inFill = (px, py) => prim.fills.some((f) => {
      let odd = false;
      for (const ring of f.rings) {
        // Point-in-ring ray cast (same even-odd semantics as clearance.js, handles holes accurately!)
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const [xi, yi] = ring[i], [xj, yj] = ring[j];
          if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
        }
        if (inside) odd = !odd;
      }
      return odd;
    });
    let cnt = 0;
    for (const [qx, qy] of corners) if (inFill(qx, qy)) cnt++;
    const cIn = inFill(cx, cy);
    if (cnt === 4 && cIn) return 2;
    if (cnt > 0 || cIn) return 1;
    return 0;
  }

  return 0;
}

/**
 * Rasterize union of a set of real copper primitives inside a bounding box using a sub-grid bitmap.
 * Returns estimated union area (mil² & mm²), boundary sub-cell uncertainty estimate, and provenAreaErrorBound=null.
 * Strictly ignores any COMPONENT_INTERNAL_EDGE!
 */
function rasterizeCopperUnionInRect(prims, rect, gridResolutionMil = 5) {
  const r = Math.max(0.5, Number(gridResolutionMil) || 5);
  const w = Math.max(0, rect.x1 - rect.x0);
  const h = Math.max(0, rect.y1 - rect.y0);
  const cellAreaSqMil = w * h;
  if (!(cellAreaSqMil > 0)) {
    return {
      estimatedCopperAreaSqMil: 0,
      estimatedCopperAreaMm2: 0,
      occupancyRatio: 0,
      boundarySubCellCount: 0,
      boundaryAreaUncertaintyEstimate: 0,
      provenAreaErrorBound: null,
    };
  }

  const nx = Math.max(1, Math.ceil(w / r));
  const ny = Math.max(1, Math.ceil(h / r));
  const dx = w / nx;
  const dy = h / ny;
  const subArea = dx * dy;
  const halfSide = Math.max(dx, dy) / 2;
  const grid = new Uint8Array(nx * ny); // 0=empty, 1=boundary, 2=strictly_inside

  // Filter out COMPONENT_INTERNAL_EDGE and out-of-rect primitives
  const validPrims = prims.filter((p) => {
    if (!p || p.edgeType === 'COMPONENT_INTERNAL_EDGE') return false;
    if (!p.bbox) return true;
    return !(p.bbox.x1 < rect.x0 || p.bbox.x0 > rect.x1 || p.bbox.y1 < rect.y0 || p.bbox.y0 > rect.y1);
  });

  for (const p of validPrims) {
    const bb = p.bbox || rect;
    const ix0 = Math.max(0, Math.floor((bb.x0 - rect.x0) / dx));
    const ix1 = Math.min(nx - 1, Math.floor((bb.x1 - rect.x0) / dx));
    const iy0 = Math.max(0, Math.floor((bb.y0 - rect.y0) / dy));
    const iy1 = Math.min(ny - 1, Math.floor((bb.y1 - rect.y0) / dy));
    for (let iy = iy0; iy <= iy1; iy++) {
      const cy = rect.y0 + (iy + 0.5) * dy;
      const rowOff = iy * nx;
      for (let ix = ix0; ix <= ix1; ix++) {
        if (grid[rowOff + ix] === 2) continue; // already strictly inside union
        const cx = rect.x0 + (ix + 0.5) * dx;
        const st = squareIntersectsPrimitive(cx, cy, halfSide, p);
        if (st > grid[rowOff + ix]) grid[rowOff + ix] = st;
      }
    }
  }

  let occupied = 0;
  let boundary = 0;
  for (let iy = 0; iy < ny; iy++) {
    const rowOff = iy * nx;
    for (let ix = 0; ix < nx; ix++) {
      const v = grid[rowOff + ix];
      if (v === 0) continue;
      occupied++;
      if (v === 1) {
        boundary++;
      } else {
        // Check 8-connected neighbors for any empty cell
        let touchesEmpty = false;
        outer:
        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            if (ox === 0 && oy === 0) continue;
            const nx2 = ix + ox, ny2 = iy + oy;
            if (nx2 >= 0 && nx2 < nx && ny2 >= 0 && ny2 < ny && grid[ny2 * nx + nx2] === 0) {
              touchesEmpty = true;
              break outer;
            }
          }
        }
        if (touchesEmpty) boundary++;
      }
    }
  }

  const estSqMil = occupied * subArea;
  const estMm2 = estSqMil * MIL_TO_MM * MIL_TO_MM;
  const occRatio = Math.min(1, estSqMil / cellAreaSqMil);
  const boundaryUncertainty = Math.min(1, (boundary * subArea) / cellAreaSqMil);

  return {
    estimatedCopperAreaSqMil: Number(estSqMil.toFixed(2)),
    estimatedCopperAreaMm2: Number(estMm2.toFixed(4)),
    occupancyRatio: Number(occRatio.toFixed(4)),
    boundarySubCellCount: boundary,
    boundaryAreaUncertaintyEstimate: Number(boundaryUncertainty.toFixed(4)),
    provenAreaErrorBound: null, // Strict mathematical upper bound is NOT claimed for arbitrary sub-grid shapes!
  };
}

/**
 * Reusable helper: compute per-layer real copper geometry union area (mm²) for a list of primitives
 * (supports POURED with holes, LINE, ARC, PAD, VIA; NEVER counts COMPONENT_INTERNAL_EDGE!).
 */
function estimateCopperUnionAreaByLayerMm2(primitives, gridResolutionMil = 5) {
  const byLayer = new Map();
  for (const p of primitives || []) {
    if (!p || p.edgeType === 'COMPONENT_INTERNAL_EDGE') continue;
    for (const lid of p.connectedCopperLayers || (p.layer != null ? [p.layer] : [])) {
      if (!byLayer.has(lid)) byLayer.set(lid, []);
      byLayer.get(lid).push(p);
    }
  }

  const areaByLayerMm2 = {};
  const detailsByLayer = {};
  for (const [lid, prims] of byLayer.entries()) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of prims) {
      if (!p.bbox) continue;
      if (p.bbox.x0 < x0) x0 = p.bbox.x0;
      if (p.bbox.y0 < y0) y0 = p.bbox.y0;
      if (p.bbox.x1 > x1) x1 = p.bbox.x1;
      if (p.bbox.y1 > y1) y1 = p.bbox.y1;
    }
    if (!Number.isFinite(x0) || x1 <= x0 || y1 <= y0) {
      areaByLayerMm2[String(lid)] = 0;
      continue;
    }
    // Cap bitmap size gracefully on very large spans by raising resolution if needed while reporting actual resolution
    const spanMax = Math.max(x1 - x0, y1 - y0);
    const effRes = spanMax / gridResolutionMil > 300 ? Number((spanMax / 300).toFixed(2)) : gridResolutionMil;
    const r = rasterizeCopperUnionInRect(prims, { x0, y0, x1, y1 }, effRes);
    areaByLayerMm2[String(lid)] = r.estimatedCopperAreaMm2;
    detailsByLayer[String(lid)] = {
      areaMethod: 'subgrid_union_bitmap_v1',
      gridResolutionMil: effRes,
      estimatedCopperAreaMm2: r.estimatedCopperAreaMm2,
      boundaryAreaUncertaintyEstimate: r.boundaryAreaUncertaintyEstimate,
      provenAreaErrorBound: null,
      areaConfidence: 'MEDIUM',
      areaEvidence: 'DERIVED_BY_ALGORITHM',
    };
  }
  return { areaByLayerMm2, detailsByLayer };
}

/**
 * Compute B1 Geometric Copper Occupancy across all cells and copper layers.
 * Excludes full-board POURED ground planes from ordinary trace/pad/via occupancy.
 */
function analyzeGeometricOccupancy(geometryModel, config = {}) {
  const cfg = { ...DEFAULT_CONGESTION_CONFIG, ...config };
  const bb = geometryModel.boardBounds;
  if (!bb || !(bb.x1 > bb.x0) || !(bb.y1 > bb.y0)) {
    return {
      status: 'UNKNOWN',
      reason: 'MISSING_BOARD_BOUNDS',
      maxOccupancyRatio: null,
      cells: [],
      hotspots: [],
    };
  }

  // Check for missing trace widths or pad sizes
  const hasMissingGeom = geometryModel.lines.some((l) => !(l.width > 0)) ||
    geometryModel.arcs.some((a) => !(a.width > 0)) ||
    geometryModel.pads.some((p) => !p.hasValidGeometry);

  const cellSize = cfg.cellSizeMil;
  const cols = Math.max(1, Math.ceil((bb.x1 - bb.x0) / cellSize));
  const rows = Math.max(1, Math.ceil((bb.y1 - bb.y0) / cellSize));
  const cells = [];
  let maxOcc = 0;

  for (const lid of geometryModel.copperStack) {
    // Ordinary occupancy strictly excludes POURED planes (ground/power planes audited separately!)
    const layerPrims = geometryModel.primitives.filter(
      (p) => p.type !== 'POURED' && p.connectedCopperLayers.includes(lid)
    );
    if (!layerPrims.length) continue;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const rect = {
          x0: bb.x0 + c * cellSize,
          y0: bb.y0 + r * cellSize,
          x1: Math.min(bb.x1, bb.x0 + (c + 1) * cellSize),
          y1: Math.min(bb.y1, bb.y0 + (r + 1) * cellSize),
        };
        const localPrims = layerPrims.filter(
          (p) => p.bbox && !(p.bbox.x1 < rect.x0 || p.bbox.x0 > rect.x1 || p.bbox.y1 < rect.y0 || p.bbox.y0 > rect.y1)
        );
        if (!localPrims.length) continue;

        const res = rasterizeCopperUnionInRect(localPrims, rect, cfg.gridResolutionMil);
        if (res.occupancyRatio > maxOcc) maxOcc = res.occupancyRatio;
        cells.push({
          cellId: `L${lid}_C${c}_R${r}`,
          layer: lid,
          bounds: rect,
          areaMethod: 'subgrid_union_bitmap_v1',
          gridResolutionMil: cfg.gridResolutionMil,
          occupancyRatio: res.occupancyRatio,
          estimatedCopperArea: res.estimatedCopperAreaSqMil,
          estimatedCopperAreaMm2: res.estimatedCopperAreaMm2,
          boundarySubCellCount: res.boundarySubCellCount,
          boundaryAreaUncertaintyEstimate: res.boundaryAreaUncertaintyEstimate,
          provenAreaErrorBound: null,
          areaConfidence: hasMissingGeom ? 'LOW' : 'MEDIUM',
          areaEvidence: 'DERIVED_BY_ALGORITHM',
          approximationLimitations: [
            '子栅格并集位图面积仅为估算值（不含整板 POURED 地平面），严禁直接用于亚 mil 级制造合格判定',
            'provenAreaErrorBound 为 null：对任意旋转或亚栅格细铜箔不宣称严格数学误差上界',
          ],
        });
      }
    }
  }

  cells.sort((a, b) => b.occupancyRatio - a.occupancyRatio);
  const hotspots = cells.filter((c) => c.occupancyRatio > cfg.occupancyWarn).slice(0, 10);
  const status = hasMissingGeom ? 'UNKNOWN' : (hotspots.length > 0 ? 'WARNING' : 'PASS');

  return {
    status,
    reason: hasMissingGeom ? 'MISSING_PRIMITIVE_WIDTH_OR_GEOMETRY' : null,
    occupancyWarnThreshold: cfg.occupancyWarn,
    thresholdNote: '可配置经验初始预警值，非行业标准',
    maxOccupancyRatio: Number(maxOcc.toFixed(4)),
    evaluatedCellCount: cells.length,
    hotspots,
    cells,
  };
}

// ============================================================================
// B2. Cutline Routing Resource Pressure Heuristic (ψ_res) — Full Section J Spec
// ============================================================================

function mergeIntervals(intervals, eps = 1e-6) {
  if (!intervals.length) return [];
  const sorted = intervals
    .filter((iv) => Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] >= iv[0])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!sorted.length) return [];
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1] + eps) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

/**
 * Subtract a merged union of obstacle intervals from a 1D interval [a, b], returning remaining free pieces.
 */
function subtractIntervals([a, b], obstacles) {
  let pieces = [[a, b]];
  for (const [oa, ob] of obstacles) {
    const next = [];
    for (const [pa, pb] of pieces) {
      if (ob <= pa || oa >= pb) {
        next.push([pa, pb]);
      } else {
        if (oa > pa) next.push([pa, oa]);
        if (ob < pb) next.push([ob, pb]);
      }
    }
    pieces = next;
    if (!pieces.length) break;
  }
  return pieces;
}

/**
 * Compute exact 1D intersection span of a LINE capsule with an axis-aligned cutline.
 * Cutline is either H: y = cutCoord, x in [c0, c1], OR V: x = cutCoord, y in [c0, c1].
 */
function intersectLineCapsuleWithCutline(line, axis, cutCoord, c0, c1) {
  // Normalize to horizontal cutline y = 0, x in [0, L]
  const u1 = (axis === 'H' ? line.x1 : line.y1) - c0;
  const v1 = (axis === 'H' ? line.y1 : line.x1) - cutCoord;
  const u2 = (axis === 'H' ? line.x2 : line.y2) - c0;
  const v2 = (axis === 'H' ? line.y2 : line.x2) - cutCoord;
  const L = c1 - c0;
  const hw = (line.width || 0) / 2;

  // Quick perpendicular reject
  if (Math.min(v1, v2) > hw + 1e-9 || Math.max(v1, v2) < -hw - 1e-9) return null;

  const du = u2 - u1, dv = v2 - v1;
  const segLen = Math.hypot(du, dv);
  const angleRad = segLen > 1e-12 ? Math.atan2(Math.abs(dv), Math.abs(du)) : Math.PI / 2;
  const isNearParallel = angleRad < (5 * Math.PI) / 180;

  // Exact capsule-line intersection: find x in [0, L] where dist((x, 0), seg((u1,v1)-(u2,v2))) <= hw.
  // Analytical union of: (a) infinite strip intersection clamped to projection, plus (b) endpoint circles of radius hw!
  const spans = [];
  // Endpoint discs at (u1, v1) and (u2, v2)
  for (const [eu, ev] of [[u1, v1], [u2, v2]]) {
    if (Math.abs(ev) <= hw) {
      const dx = Math.sqrt(Math.max(0, hw * hw - ev * ev));
      spans.push([eu - dx, eu + dx]);
    }
  }
  // Segment body strip intersection with v = 0
  if (segLen > 1e-12) {
    if (Math.abs(dv) > 1e-9) {
      // Solve perpendicular distance |(x - u1)*dv - (0 - v1)*du| / segLen <= hw AND projection t in [0, 1]
      // At v=0, centerline hits x_c = u1 - v1 * (du / dv), strip half-width along cutline = hw * segLen / |dv| = hw / sin(theta)!
      const xc = u1 - (v1 * du) / dv;
      const halfSpan = (hw * segLen) / Math.abs(dv);
      // Clip strip endpoints to where projection onto segment is within [0, 1]:
      // Exact convex intersection of capsule with y=0 -> bounded by union of endpoint circles & strip segment
      const tLow = (-v1 - hw * Math.abs(du) / segLen) / dv;
      const tHigh = (-v1 + hw * Math.abs(du) / segLen) / dv;
      const tMin = Math.max(0, Math.min(tLow, tHigh));
      const tMax = Math.min(1, Math.max(tLow, tHigh));
      if (tMax >= tMin) {
        // Compute exact [a, b] where strip intersects y=0
        const aStrip = xc - halfSpan;
        const bStrip = xc + halfSpan;
        // Clamp strip to capsule bounding x range
        const uMin = Math.min(u1, u2) - hw;
        const uMax = Math.max(u1, u2) + hw;
        spans.push([Math.max(aStrip, uMin), Math.min(bStrip, uMax)]);
      }
    } else if (Math.abs(v1) <= hw) {
      // Strictly parallel segment within hw of cutline
      spans.push([Math.min(u1, u2) - hw, Math.max(u1, u2) + hw]);
    }
  }

  const merged = mergeIntervals(spans);
  if (!merged.length) return null;
  const a = Math.max(0, merged[0][0]);
  const b = Math.min(L, merged[merged.length - 1][1]);
  // Exterior endpoint tangency (span width <= 1e-4 mil) is NOT a physical channel crossing
  if (b - a <= 1e-4) return null;

  return {
    a,
    b,
    widthMil: b - a,
    angleDeg: Number(((angleRad * 180) / Math.PI).toFixed(2)),
    isNearParallel,
    net: line.net,
    primUid: line.uid,
    primType: 'LINE',
  };
}

/**
 * Intersect an ARC capsule with a cutline: merges contiguous discrete chords of the SAME crossing,
 * while preserving 2 distinct intervals when a U-shaped ARC crosses the cutline twice!
 */
function intersectArcCapsuleWithCutline(arcPrim, axis, cutCoord, c0, c1) {
  if (!arcPrim.arc?.ok) return [];
  const rawSpans = [];
  for (const ch of arcPrim.arc.chords) {
    const hit = intersectLineCapsuleWithCutline(
      { ...ch, width: arcPrim.width, net: arcPrim.net, uid: arcPrim.uid },
      axis, cutCoord, c0, c1
    );
    if (hit) rawSpans.push([hit.a, hit.b]);
  }
  // Merge contiguous chord spans (gap <= 0.1 mil) belonging to the SAME single arc crossing;
  // genuinely separate 2nd crossing of a U-arc remains a 2nd independent interval!
  const merged = mergeIntervals(rawSpans, 0.1);
  return merged
    .filter(([a, b]) => b - a > 1e-4)
    .map(([a, b], idx) => ({
      a,
      b,
      widthMil: b - a,
      angleDeg: null,
      isNearParallel: false,
      net: arcPrim.net,
      primUid: arcPrim.uid,
      primType: 'ARC',
      crossingIndex: idx,
    }));
}

/**
 * Project a PAD or VIA obstacle (expanded by obsClearance) onto 1D cutline [0, L].
 */
function projectObstacleToCutline(obs, axis, cutCoord, c0, c1, obsClearance = 0) {
  const L = c1 - c0;
  const u = (axis === 'H' ? obs.x : obs.y) - c0;
  const v = (axis === 'H' ? obs.y : obs.x) - cutCoord;

  if (obs.type === 'VIA' || (obs.type === 'PAD' && obs.shape === 'ELLIPSE' && Math.abs(obs.w - obs.h) < 1.0)) {
    const r = ((obs.type === 'VIA' ? obs.dia : obs.w) / 2) + obsClearance;
    if (Math.abs(v) >= r) return null;
    const dx = Math.sqrt(Math.max(0, r * r - v * v));
    const a = Math.max(0, u - dx), b = Math.min(L, u + dx);
    return b > a ? { interval: [a, b], net: obs.net, uid: obs.uid } : null;
  }

  if (obs.type === 'PAD') {
    // Rotated rectangular pad expanded by obsClearance -> intersect 4 edges with cutline
    const hw = obs.w / 2 + obsClearance;
    const hh = obs.h / 2 + obsClearance;
    const rad = ((Number(obs.angle) || 0) * Math.PI) / 180;
    const cs = Math.cos(rad), sn = Math.sin(rad);
    const corners = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([lx, ly]) => {
      const wx = obs.x + lx * cs - ly * sn;
      const wy = obs.y + lx * sn + ly * cs;
      return axis === 'H' ? [wx - c0, wy - cutCoord] : [wy - c0, wx - cutCoord];
    });
    const hits = [];
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = corners[i];
      const [x2, y2] = corners[(i + 1) % 4];
      if ((y1 <= 0 && y2 >= 0) || (y2 <= 0 && y1 >= 0)) {
        if (Math.abs(y2 - y1) < 1e-9) {
          hits.push(x1, x2);
        } else {
          const t = -y1 / (y2 - y1);
          hits.push(x1 + t * (x2 - x1));
        }
      }
    }
    if (!hits.length) return null;
    const a = Math.max(0, Math.min(...hits));
    const b = Math.min(L, Math.max(...hits));
    return b > a ? { interval: [a, b], net: obs.net, uid: obs.uid } : null;
  }
  return null;
}

/**
 * Evaluate routing resource pressure ψ_res along ONE cutline of a cell.
 */
function evaluateCutlinePressure(layerPrims, axis, cutCoord, c0, c1, { minClearanceMil, warnThreshold = 0.80 } = {}) {
  const L = c1 - c0;
  if (minClearanceMil == null || !Number.isFinite(Number(minClearanceMil)) || Number(minClearanceMil) < 0) {
    return {
      status: 'UNKNOWN',
      reason: 'MISSING_CLEARANCE_RULE',
      routingPressure: null,
      channelState: 'UNKNOWN',
      pressureMethod: 'cutline_projection_heuristic_v1',
      crossedTraceCount: 0,
      requiredChannelWidth: null,
      availableChannelWidth: null,
      obstructionIntervals: [],
      confidence: 'LOW',
      limitations: ['缺少设计最小间距规则，无法计算布线资源压力'],
    };
  }
  const clrReq = Number(minClearanceMil);

  // 1. Collect & merge obstacle intervals (PADs + VIAs on this layer)
  const rawObs = [];
  for (const p of layerPrims) {
    if (p.type !== 'PAD' && p.type !== 'VIA') continue;
    const proj = projectObstacleToCutline(p, axis, cutCoord, c0, c1, 0);
    if (proj) rawObs.push(proj);
  }
  const mergedObs = mergeIntervals(rawObs.map((o) => o.interval));
  const obstructedWidth = mergedObs.reduce((s, [a, b]) => s + (b - a), 0);
  const availableChannelWidth = Math.max(0, L - obstructedWidth);

  // 2. Collect crossing LINE & ARC spans (check missing trace width -> UNKNOWN!)
  const crossings = [];
  let hasForcedObstructionOverlap = false;
  let nearParallelCount = 0;

  for (const p of layerPrims) {
    if (p.type === 'LINE') {
      if (!(p.width > 0)) {
        return {
          status: 'UNKNOWN',
          reason: 'MISSING_TRACE_WIDTH',
          routingPressure: null,
          channelState: 'UNKNOWN',
          pressureMethod: 'cutline_projection_heuristic_v1',
          crossedTraceCount: 0,
          requiredChannelWidth: null,
          availableChannelWidth: Number(availableChannelWidth.toFixed(2)),
          obstructionIntervals: mergedObs,
          confidence: 'LOW',
          limitations: [`走线 ${p.id} 缺少有效线宽，无法计算资源压力`],
        };
      }
      const hit = intersectLineCapsuleWithCutline(p, axis, cutCoord, c0, c1);
      if (!hit) continue;
      if (hit.isNearParallel) nearParallelCount++;
      crossings.push(hit);
    } else if (p.type === 'ARC') {
      if (!(p.width > 0)) {
        return {
          status: 'UNKNOWN',
          reason: 'MISSING_ARC_WIDTH',
          routingPressure: null,
          channelState: 'UNKNOWN',
          pressureMethod: 'cutline_projection_heuristic_v1',
          crossedTraceCount: 0,
          requiredChannelWidth: null,
          availableChannelWidth: Number(availableChannelWidth.toFixed(2)),
          obstructionIntervals: mergedObs,
          confidence: 'LOW',
          limitations: [`弧线 ${p.id} 缺少有效线宽`],
        };
      }
      const hits = intersectArcCapsuleWithCutline(p, axis, cutCoord, c0, c1);
      crossings.push(...hits);
    }
  }

  // 3. Reconcile trace crossings with obstacles (prevent double-counting same-net pad exits; detect forced obstruction overlap)
  const effectiveCrossings = [];
  for (const cr of crossings) {
    const freePieces = subtractIntervals([cr.a, cr.b], mergedObs);
    const freeW = freePieces.reduce((s, [pa, pb]) => s + (pb - pa), 0);
    if (freeW > 1e-4) {
      effectiveCrossings.push({ ...cr, effectiveWidthMil: freeW });
    } else {
      // Trace is completely inside an obstacle interval — check whether it's an alien-net obstacle
      const alienObs = rawObs.some((o) => o.net !== cr.net && o.interval[0] < cr.b && o.interval[1] > cr.a);
      if (alienObs) {
        hasForcedObstructionOverlap = true;
        effectiveCrossings.push({ ...cr, effectiveWidthMil: cr.widthMil });
      }
    }
  }

  const N = effectiveCrossings.length;
  const sumTraceW = effectiveCrossings.reduce((s, c) => s + c.effectiveWidthMil, 0);
  const requiredChannelWidth = N > 0 ? sumTraceW + Math.max(0, N - 1) * clrReq : 0;

  let routingPressure;
  let channelState;
  let status;
  if (availableChannelWidth <= 1e-6) {
    if (N === 0) {
      routingPressure = 0;
      channelState = 'OBSTRUCTED_UNUSED';
      status = 'PASS';
    } else {
      routingPressure = Infinity;
      channelState = hasForcedObstructionOverlap ? 'FORCED_OBSTRUCTION_CROSSING' : 'COMPLETELY_BLOCKED';
      status = 'WARNING';
    }
  } else {
    routingPressure = Number((requiredChannelWidth / availableChannelWidth).toFixed(4));
    if (hasForcedObstructionOverlap) {
      channelState = 'FORCED_OBSTRUCTION_CROSSING';
      status = 'WARNING';
    } else if (routingPressure > 1.0) {
      channelState = 'OVER_CAPACITY_PRESSURE';
      status = 'WARNING';
    } else if (routingPressure > warnThreshold) {
      channelState = 'HIGH_PRESSURE';
      status = 'WARNING';
    } else {
      channelState = 'NORMAL';
      status = 'PASS';
    }
  }

  return {
    status,
    reason: null,
    routingPressure,
    channelState,
    pressureMethod: 'cutline_projection_heuristic_v1',
    crossedTraceCount: N,
    requiredChannelWidth: Number(requiredChannelWidth.toFixed(2)),
    availableChannelWidth: Number(availableChannelWidth.toFixed(2)),
    obstructionIntervals: mergedObs.map(([a, b]) => [Number(a.toFixed(2)), Number(b.toFixed(2))]),
    nearParallelCount,
    forcedObstructionOverlap: hasForcedObstructionOverlap,
    confidence: nearParallelCount > 0 ? 'MEDIUM' : 'HIGH',
    limitations: [
      '切面投影布线资源压力为启发式拥挤指标，不等同于精确物理通道容量或独立 DRC 校验',
      'routingPressure > 1.0 表示投影需求超过无障碍自由切面宽，提示局部间距压缩/绕行/换层压力',
    ],
  };
}

/**
 * Compute B2 Cutline Routing Resource Pressure across all cells & copper layers.
 */
function analyzeRoutingResourcePressure(geometryModel, config = {}) {
  const cfg = { ...DEFAULT_CONGESTION_CONFIG, ...config };
  const bb = geometryModel.boardBounds;
  if (!bb || !(bb.x1 > bb.x0) || !(bb.y1 > bb.y0)) {
    return {
      status: 'UNKNOWN',
      reason: 'MISSING_BOARD_BOUNDS',
      maxRoutingPressure: null,
      cells: [],
      hotspots: [],
    };
  }
  const minClearanceMil = config.minClearanceMil;
  if (minClearanceMil == null || !Number.isFinite(Number(minClearanceMil))) {
    return {
      status: 'UNKNOWN',
      reason: 'MISSING_CLEARANCE_RULE',
      maxRoutingPressure: null,
      cells: [],
      hotspots: [],
    };
  }

  const cellSize = cfg.cellSizeMil;
  const cols = Math.max(1, Math.ceil((bb.x1 - bb.x0) / cellSize));
  const rows = Math.max(1, Math.ceil((bb.y1 - bb.y0) / cellSize));
  const cells = [];
  let maxP = 0;
  let hasUnknown = false;

  for (const lid of geometryModel.copperStack) {
    const layerPrims = geometryModel.primitives.filter(
      (p) => p.type !== 'POURED' && p.connectedCopperLayers.includes(lid)
    );
    if (!layerPrims.length) continue;

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const rect = {
          x0: bb.x0 + c * cellSize,
          y0: bb.y0 + r * cellSize,
          x1: Math.min(bb.x1, bb.x0 + (c + 1) * cellSize),
          y1: Math.min(bb.y1, bb.y0 + (r + 1) * cellSize),
        };
        const localPrims = layerPrims.filter(
          (p) => p.bbox && !(p.bbox.x1 < rect.x0 || p.bbox.x0 > rect.x1 || p.bbox.y1 < rect.y0 || p.bbox.y0 > rect.y1)
        );
        if (!localPrims.length) continue;

        const hRes = evaluateCutlinePressure(localPrims, 'H', (rect.y0 + rect.y1) / 2, rect.x0, rect.x1, {
          minClearanceMil,
          warnThreshold: cfg.routingPressureWarn,
        });
        const vRes = evaluateCutlinePressure(localPrims, 'V', (rect.x0 + rect.x1) / 2, rect.y0, rect.y1, {
          minClearanceMil,
          warnThreshold: cfg.routingPressureWarn,
        });

        if (hRes.status === 'UNKNOWN' || vRes.status === 'UNKNOWN') {
          hasUnknown = true;
          cells.push({ cellId: `L${lid}_C${c}_R${r}`, layer: lid, cutlineAxis: 'H/V', ...(hRes.status === 'UNKNOWN' ? hRes : vRes) });
          continue;
        }

        const pickH = (hRes.routingPressure === Infinity && vRes.routingPressure !== Infinity) ||
          (hRes.routingPressure >= vRes.routingPressure);
        const worst = pickH ? { cutlineAxis: 'H', ...hRes } : { cutlineAxis: 'V', ...vRes };
        if (worst.routingPressure > maxP) maxP = worst.routingPressure;
        cells.push({ cellId: `L${lid}_C${c}_R${r}`, layer: lid, bounds: rect, ...worst });
      }
    }
  }

  cells.sort((a, b) => (b.routingPressure ?? -1) - (a.routingPressure ?? -1));
  const hotspots = cells.filter((c) => c.status === 'WARNING').slice(0, 10);
  const status = hasUnknown ? 'UNKNOWN' : (hotspots.length > 0 ? 'WARNING' : 'PASS');

  return {
    status,
    reason: hasUnknown ? 'MISSING_DESIGN_RULE_OR_WIDTH' : null,
    routingPressureWarnThreshold: cfg.routingPressureWarn,
    thresholdNote: '可配置经验初始预警值，非行业标准',
    maxRoutingPressure: maxP,
    evaluatedCellCount: cells.length,
    hotspots,
    cells,
  };
}

module.exports = {
  DEFAULT_CONGESTION_CONFIG,
  mergeIntervals,
  subtractIntervals,
  rasterizeCopperUnionInRect,
  estimateCopperUnionAreaByLayerMm2,
  analyzeGeometricOccupancy,
  evaluateCutlinePressure,
  analyzeRoutingResourcePressure,
};
