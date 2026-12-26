'use strict';

/**
 * PCB Routing Review — 5-Class Ground Plane & Return-Path Audit (v4.1).
 *
 * Explicitly distinguishes 5 ground copper structures (NEVER judges solely by island count/area!):
 *   1. GENUINELY_ISOLATED_DEAD_COPPER   — ground copper island with 0 pads & 0 vias (dead copper -> WARNING)
 *   2. INTENTIONAL_ISOLATED_DOMAIN      — distinct ground domain (e.g. GND vs PGND) carrying real pads
 *   3. SINGLE_POINT_LINKED_GROUND       — two ground domains joined by a star-point bridge (e.g. 0Ω R13 / net-tie)
 *   4. MULTI_LAYER_VIA_STITCHED_GROUND  — same-layer separated island stitched via valid ground vias to main plane
 *   5. CLEARANCE_CUTOUT_NARROW_CHANNEL  — narrow return neck caused by pad/via clearance cutouts
 *
 * Also checks cross-layer return-via proximity for non-ground signal/power layer transitions.
 */

const clr = require('../audit/clearance');
const { MIL_TO_MM } = require('./error-model');

const GROUND_NETS = new Set(['GND', 'PGND', 'AGND', 'DGND', 'SGND']);
const DEFAULT_RETURN_VIA_RADIUS_MIL = 150; // Configurable heuristic
const DEFAULT_NARROW_NECK_MIL = 40;        // Configurable heuristic

function ringSignedAreaSqMil(ring) {
  if (!ring || ring.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    sum += x1 * y2 - x2 * y1;
  }
  return 0.5 * sum;
}

function fillNetAreaSqMil(fill) {
  if (!fill?.rings?.length) return 0;
  // Largest ring is outer contour; inner rings are clearance holes
  const areas = fill.rings.map((r) => Math.abs(ringSignedAreaSqMil(r))).sort((a, b) => b - a);
  let net = areas[0] || 0;
  for (let i = 1; i < areas.length; i++) net -= areas[i];
  return Math.max(0, net);
}

function fillBBox(fill) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of fill.rings || []) {
    for (const [x, y] of r) {
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return Number.isFinite(x0) ? { x0, y0, x1, y1 } : null;
}

function pointInsideFill(px, py, fill) {
  let odd = false;
  for (const ring of fill.rings || []) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
    }
    if (inside) odd = !odd;
  }
  return odd;
}

/**
 * Estimate minimum channel neck width inside a fill polygon using horizontal & vertical chord slices.
 */
function estimateMinNeckWidthMil(fill, bb) {
  if (!bb) return null;
  const w = bb.x1 - bb.x0, h = bb.y1 - bb.y0;
  if (w < 10 || h < 10) return Math.min(w, h);

  // Sample 9 interior scanlines along the longer axis to detect cutout pinch necks
  const sampleAxis = w >= h ? 'X' : 'Y';
  const steps = 9;
  let minSpan = Infinity;
  let pinchCoord = null;

  for (let i = 1; i < steps; i++) {
    const frac = i / steps;
    const coord = sampleAxis === 'X' ? bb.x0 + frac * w : bb.y0 + frac * h;
    // Collect intersections of scanline with all rings (outer + holes)
    const cuts = [];
    for (const ring of fill.rings || []) {
      for (let k = 0; k < ring.length; k++) {
        const [x1, y1] = ring[k];
        const [x2, y2] = ring[(k + 1) % ring.length];
        const a1 = sampleAxis === 'X' ? x1 : y1;
        const a2 = sampleAxis === 'X' ? x2 : y2;
        const b1 = sampleAxis === 'X' ? y1 : x1;
        const b2 = sampleAxis === 'X' ? y2 : x2;
        if ((a1 <= coord && a2 > coord) || (a2 <= coord && a1 > coord)) {
          const t = (coord - a1) / (a2 - a1);
          cuts.push(b1 + t * (b2 - b1));
        }
      }
    }
    cuts.sort((a, b) => a - b);
    // Inside intervals are pairs [cuts[0], cuts[1]], [cuts[2], cuts[3]], ...
    // Only evaluate total conducting width across the scanline (if split by a hole, each branch width counts!)
    let totalConducting = 0;
    for (let m = 0; m + 1 < cuts.length; m += 2) {
      totalConducting += cuts[m + 1] - cuts[m];
    }
    if (cuts.length >= 2 && totalConducting > 0 && totalConducting < minSpan) {
      minSpan = totalConducting;
      pinchCoord = sampleAxis === 'X' ? { x: Number(coord.toFixed(1)), y: Number(((bb.y0 + bb.y1) / 2).toFixed(1)) }
        : { x: Number(((bb.x0 + bb.x1) / 2).toFixed(1)), y: Number(coord.toFixed(1)) };
    }
  }
  return Number.isFinite(minSpan) ? { minNeckMil: Number(minSpan.toFixed(1)), pinchCoord } : null;
}

/**
 * Audit Ground Plane Continuity, 5-Class Copper Island Categorization & Cross-Layer Return Vias.
 */
function analyzeGroundAndReturnPaths(geometryModel, options = {}) {
  const returnViaRadiusMil = Number(options.returnViaRadiusMil ?? DEFAULT_RETURN_VIA_RADIUS_MIL);
  const narrowNeckWarnMil = Number(options.narrowNeckWarnMil ?? DEFAULT_NARROW_NECK_MIL);

  // Discover all ground nets present in pads, vias, or pours
  const groundNetsPresent = new Set();
  for (const p of [...geometryModel.pads, ...geometryModel.vias, ...geometryModel.pours]) {
    if (p.net && GROUND_NETS.has(p.net.toUpperCase())) groundNetsPresent.add(p.net);
  }
  const gndNetList = [...groundNetsPresent].sort();

  const groundPours = geometryModel.pours.filter((p) => p.net && GROUND_NETS.has(p.net.toUpperCase()));
  const groundVias = geometryModel.vias.filter((v) => v.net && GROUND_NETS.has(v.net.toUpperCase()) && v.connectedCopperLayers.length >= 2);
  const groundPads = geometryModel.pads.filter((pd) => pd.net && GROUND_NETS.has(pd.net.toUpperCase()) && pd.connectedCopperLayers.length > 0);

  // 1. Identify Intentional Isolated Ground Domains & Single-Point Star Bridges (e.g. R13 0Ω linking GND <-> PGND)
  const intentionalIsolatedDomains = [];
  for (const gn of gndNetList) {
    const domPads = groundPads.filter((p) => p.net === gn);
    const domPours = groundPours.filter((p) => p.net === gn);
    if (domPads.length > 0 || domPours.length > 0) {
      intentionalIsolatedDomains.push({
        classification: 'INTENTIONAL_ISOLATED_DOMAIN',
        net: gn,
        padCount: domPads.length,
        pourCount: domPours.length,
        layers: [...new Set(domPours.map((p) => p.layer))].sort((a, b) => a - b),
      });
    }
  }

  // Detect 2-pin single-point star bridges connecting two different ground nets!
  const singlePointLinkedGrounds = [];
  const padsByRef = new Map();
  for (const pd of geometryModel.pads) {
    if (!pd.ref || pd.isStandalone) continue;
    if (!padsByRef.has(pd.ref)) padsByRef.set(pd.ref, []);
    padsByRef.get(pd.ref).push(pd);
  }
  for (const [ref, pds] of padsByRef.entries()) {
    if (pds.length !== 2) continue;
    const [p1, p2] = pds;
    if (p1.net && p2.net && p1.net !== p2.net && GROUND_NETS.has(p1.net.toUpperCase()) && GROUND_NETS.has(p2.net.toUpperCase())) {
      singlePointLinkedGrounds.push({
        classification: 'SINGLE_POINT_LINKED_GROUND',
        bridgeRef: ref,
        netA: p1.net,
        netB: p2.net,
        bridgeLocation: { x: Number(((p1.x + p2.x) / 2).toFixed(1)), y: Number(((p1.y + p2.y) / 2).toFixed(1)) },
      });
    }
  }

  // 2. Inspect EVERY individual POURED fill island on ground nets -> classify accurately!
  const genuinelyIsolatedDeadCopper = [];
  const multiLayerViaStitchedRegions = [];
  const narrowReturnChannels = [];
  const activeConnectedIslands = [];

  for (const pr of groundPours) {
    const netPadsOnLayer = groundPads.filter((p) => p.net === pr.net && p.connectedCopperLayers.includes(pr.layer));
    const netViasOnLayer = groundVias.filter((v) => v.net === pr.net && v.connectedCopperLayers.includes(pr.layer));
    const netTracksOnLayer = geometryModel.lines.filter((l) => l.net === pr.net && l.layer === pr.layer);

    for (let idx = 0; idx < (pr.fills || []).length; idx++) {
      const fill = pr.fills[idx];
      const bb = fillBBox(fill);
      const areaSqMil = fillNetAreaSqMil(fill);
      const areaMm2 = Number((areaSqMil * MIL_TO_MM * MIL_TO_MM).toFixed(3));
      if (areaSqMil < 1.0) continue; // ignore degenerate zero-area slivers

      const touchingPads = netPadsOnLayer.filter(
        (p) => pointInsideFill(p.x, p.y, fill) || (clr.distPointToPour(p.x, p.y, Math.max(p.w, p.h) / 2, [fill]) ?? Infinity) <= 1.0
      );
      const touchingVias = netViasOnLayer.filter(
        (v) => pointInsideFill(v.x, v.y, fill) || (clr.distPointToPour(v.x, v.y, v.dia / 2, [fill]) ?? Infinity) <= 1.0
      );
      const touchingTracks = netTracksOnLayer.filter(
        (l) => (clr.distSegToPour(l.x1, l.y1, l.x2, l.y2, l.width / 2, [fill]) ?? Infinity) <= 1.0
      );

      if (touchingPads.length === 0 && touchingVias.length === 0 && touchingTracks.length === 0) {
        // Truly floating dead copper island!
        genuinelyIsolatedDeadCopper.push({
          classification: 'GENUINELY_ISOLATED_DEAD_COPPER',
          pourId: pr.id,
          islandIndex: idx,
          net: pr.net,
          layer: pr.layer,
          areaMm2,
          center: bb ? { x: Number(((bb.x0 + bb.x1) / 2).toFixed(1)), y: Number(((bb.y0 + bb.y1) / 2).toFixed(1)) } : null,
        });
      } else if (touchingPads.length === 0 && touchingVias.length > 0) {
        // Same-layer island stitched through valid ground vias to other copper layers -> NOT dead copper!
        const stitchedLayers = [...new Set(touchingVias.flatMap((v) => v.connectedCopperLayers))].sort((a, b) => a - b);
        multiLayerViaStitchedRegions.push({
          classification: 'MULTI_LAYER_VIA_STITCHED_GROUND',
          pourId: pr.id,
          islandIndex: idx,
          net: pr.net,
          layer: pr.layer,
          areaMm2,
          stitchViaCount: touchingVias.length,
          connectedLayers: stitchedLayers,
        });
      } else {
        activeConnectedIslands.push({
          pourId: pr.id,
          islandIndex: idx,
          net: pr.net,
          layer: pr.layer,
          areaMm2,
          padCount: touchingPads.length,
          viaCount: touchingVias.length,
        });
      }

      // Check for narrow clearance-cutout channels on meaningful return planes (area >= 20 mm²)
      if (areaMm2 >= 20) {
        const neck = estimateMinNeckWidthMil(fill, bb);
        if (neck && neck.minNeckMil < narrowNeckWarnMil) {
          const isEdgeSliver = Boolean(
            geometryModel.boardBounds && neck.pinchCoord && (
              neck.pinchCoord.x - geometryModel.boardBounds.x0 < 80 ||
              geometryModel.boardBounds.x1 - neck.pinchCoord.x < 80 ||
              neck.pinchCoord.y - geometryModel.boardBounds.y0 < 80 ||
              geometryModel.boardBounds.y1 - neck.pinchCoord.y < 80
            )
          );
          narrowReturnChannels.push({
            classification: 'CLEARANCE_CUTOUT_NARROW_CHANNEL',
            severity: isEdgeSliver ? 'INFO' : 'WARNING',
            pourId: pr.id,
            net: pr.net,
            layer: pr.layer,
            minNeckMil: neck.minNeckMil,
            pinchCoord: neck.pinchCoord,
            isEdgeSliver,
          });
        }
      }
    }
  }

  // 3. Cross-Layer Return-Via Proximity Check for non-ground Signal / Power vias
  const missingReturnVias = [];
  const checkedSignalVias = [];
  for (const v of geometryModel.vias) {
    if (!v.net || GROUND_NETS.has(v.net.toUpperCase()) || v.connectedCopperLayers.length < 2) continue;
    // Find nearest ground via sharing >= 2 copper layers with this via
    let nearestDist = Infinity;
    let nearestViaId = null;
    for (const gv of groundVias) {
      const shared = gv.connectedCopperLayers.filter((l) => v.connectedCopperLayers.includes(l));
      if (shared.length < 2) continue;
      const d = Math.hypot(gv.x - v.x, gv.y - v.y);
      if (d < nearestDist) { nearestDist = d; nearestViaId = gv.id; }
    }
    const rec = {
      viaId: v.id,
      net: v.net,
      x: v.x,
      y: v.y,
      nearestGroundViaId: nearestViaId,
      nearestGroundViaDistMil: Number.isFinite(nearestDist) ? Number(nearestDist.toFixed(1)) : null,
      withinThreshold: nearestDist <= returnViaRadiusMil,
    };
    checkedSignalVias.push(rec);
    if (!rec.withinThreshold) missingReturnVias.push(rec);
  }

  const hasAnyGroundPlane = groundPours.length > 0;
  const criticalNeckCount = narrowReturnChannels.filter((n) => n.severity === 'WARNING').length;
  const status = !hasAnyGroundPlane && gndNetList.length > 0
    ? 'CRITICAL'
    : (genuinelyIsolatedDeadCopper.length > 0 || criticalNeckCount > 0 || missingReturnVias.length > 0)
      ? 'WARNING'
      : 'PASS';

  return {
    status,
    groundNets: gndNetList,
    hasGroundPlane: hasAnyGroundPlane,
    intentionalIsolatedDomains,
    singlePointLinkedGrounds,
    multiLayerViaStitchedRegions,
    genuinelyIsolatedDeadCopper,
    narrowReturnChannels,
    activeConnectedIslandCount: activeConnectedIslands.length,
    returnViaCheck: {
      returnViaRadiusMil,
      thresholdNote: '可配置经验初始预警值，非行业标准',
      checkedTransitionViaCount: checkedSignalVias.length,
      missingReturnViaCount: missingReturnVias.length,
      missingReturnVias,
    },
  };
}

module.exports = {
  DEFAULT_RETURN_VIA_RADIUS_MIL,
  DEFAULT_NARROW_NECK_MIL,
  analyzeGroundAndReturnPaths,
};
