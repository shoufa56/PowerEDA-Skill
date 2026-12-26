'use strict';

/**
 * PCB Routing Review — Real Copper Geometry Model, Spatial Index, Cross-Layer Connectivity
 * & Strict Separation of Same-Net Connectivity vs Inter-Net Conflicts (v4.1).
 *
 * Accepts either a real EasyEDA Pro V3 .epcb2 file path OR an in-memory synthetic PCB descriptor
 * for deterministic verification testing. Strictly read-only.
 */

const fs = require('fs');
const { extractPcbRawPrimitives } = require('../audit/epcb-parser');
const clr = require('../audit/clearance');
const {
  GEOMETRY_ALGORITHM_VERSION,
  computeCoordinateQuantization,
  computeTransformErrorBound,
  reconstructThreePointArc,
  evaluateSameNetContact,
  evaluateInterNetShort,
} = require('./error-model');

const NON_COPPER_LAYERS = new Set([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14]);
const SPATIAL_CELL_MIL = 250;

function isCopperLayerId(layerId) {
  const n = Number(layerId);
  // EasyEDA Pro copper layer IDs: 1 = Top, 2 = Bottom, 15..46 = Inner1..Inner32.
  // Excludes silkscreen/mask/outline/multi-layer (3..14) and dielectric core IDs (>=100, e.g. 361=FR4).
  return Number.isInteger(n) && (n === 1 || n === 2 || (n >= 15 && n <= 46));
}

function primBBox(p) {
  if (p.bbox) return p.bbox;
  if (p.type === 'LINE') {
    const hw = (p.width || 0) / 2;
    return {
      x0: Math.min(p.x1, p.x2) - hw,
      y0: Math.min(p.y1, p.y2) - hw,
      x1: Math.max(p.x1, p.x2) + hw,
      y1: Math.max(p.y1, p.y2) + hw,
    };
  }
  if (p.type === 'ARC') {
    const hw = (p.width || 0) / 2;
    if (p.arc?.ok) {
      let x0 = Math.min(p.x1, p.x2), y0 = Math.min(p.y1, p.y2);
      let x1 = Math.max(p.x1, p.x2), y1 = Math.max(p.y1, p.y2);
      for (const ch of p.arc.chords) {
        x0 = Math.min(x0, ch.x1, ch.x2);
        y0 = Math.min(y0, ch.y1, ch.y2);
        x1 = Math.max(x1, ch.x1, ch.x2);
        y1 = Math.max(y1, ch.y1, ch.y2);
      }
      return { x0: x0 - hw, y0: y0 - hw, x1: x1 + hw, y1: y1 + hw };
    }
    return {
      x0: Math.min(p.x1, p.x2, p.xr ?? p.x1) - hw,
      y0: Math.min(p.y1, p.y2, p.yr ?? p.y1) - hw,
      x1: Math.max(p.x1, p.x2, p.xr ?? p.x1) + hw,
      y1: Math.max(p.y1, p.y2, p.yr ?? p.y1) + hw,
    };
  }
  if (p.type === 'VIA') {
    const r = (p.dia || 0) / 2;
    return { x0: p.x - r, y0: p.y - r, x1: p.x + r, y1: p.y + r };
  }
  if (p.type === 'PAD') {
    const r = Math.hypot((p.w || 0) / 2, (p.h || 0) / 2);
    return { x0: p.x - r, y0: p.y - r, x1: p.x + r, y1: p.y + r };
  }
  return { x0: 0, y0: 0, x1: 0, y1: 0 };
}

function bboxesWithin(a, b, margin = 0) {
  return !(a.x1 + margin < b.x0 || b.x1 + margin < a.x0 || a.y1 + margin < b.y0 || b.y1 + margin < a.y0);
}

/**
 * Parse ordered copper stackup from LAYER_PHYS records (sorted by zIndex).
 */
function buildCopperStackup(layerPhysRecords = [], observedCopperLayers = []) {
  const physMap = new Map();
  for (const lp of layerPhysRecords || []) {
    let lid = lp.layerId;
    if (lid == null && typeof lp.id === 'string') {
      try {
        const arr = JSON.parse(lp.id);
        if (Array.isArray(arr) && arr[0] === 'LAYER_PHYS') lid = Number(arr[1]);
      } catch {}
    }
    if (!isCopperLayerId(lid)) continue;
    physMap.set(Number(lid), {
      layerId: Number(lid),
      zIndex: lp.zIndex != null ? Number(lp.zIndex) : null,
      thicknessMil: lp.thickness != null ? Number(lp.thickness) : null,
      material: lp.material || null,
    });
  }

  const allObserved = [...new Set(observedCopperLayers.filter(isCopperLayerId))];
  const physWithZ = [...physMap.values()].filter((x) => x.zIndex != null && Number.isFinite(x.zIndex));

  if (physWithZ.length >= 2) {
    physWithZ.sort((a, b) => a.zIndex - b.zIndex);
    const ordered = physWithZ.map((x) => x.layerId);
    const missingFromPhys = allObserved.filter((l) => !ordered.includes(l));
    if (missingFromPhys.length === 0) {
      return {
        copperStack: ordered,
        stackupComplete: true,
        layerPhysById: physMap,
        stackupSource: 'LAYER_PHYS_ZINDEX',
      };
    }
    // EasyEDA Pro real 4L boards often emit LAYER_PHYS only for Top (1) and Bottom (2) while inner
    // copper pours/tracks live on canonical EasyEDA Pro inner IDs 15 (IN1), 16 (IN2), ... strictly between 1 & 2.
    if (ordered.includes(1) && ordered.includes(2) && missingFromPhys.every((l) => l >= 15 && l <= 46)) {
      const innerSorted = [...new Set([...ordered.filter((l) => l >= 15 && l <= 46), ...missingFromPhys])].sort((a, b) => a - b);
      return {
        copperStack: [1, ...innerSorted, 2],
        stackupComplete: true,
        layerPhysById: physMap,
        stackupSource: 'EASYEDA_CANONICAL_INNER_WITH_LAYER_PHYS',
      };
    }
    return {
      copperStack: [...ordered, ...missingFromPhys],
      stackupComplete: false,
      layerPhysById: physMap,
      stackupSource: 'PARTIAL_LAYER_PHYS',
    };
  }

  // Fallback for 2-layer boards without LAYER_PHYS: L1 (Top) -> L2 (Bottom) is unambiguously ordered.
  // For >2 layers without LAYER_PHYS zIndex order, mark stackupComplete = false so blind/buried vias fail closed (UNKNOWN)!
  if (allObserved.length <= 2 && allObserved.every((l) => l === 1 || l === 2)) {
    return {
      copperStack: [1, 2],
      stackupComplete: true,
      layerPhysById: physMap,
      stackupSource: 'STANDARD_2L_FALLBACK',
    };
  }

  return {
    copperStack: allObserved.length ? allObserved.sort((a, b) => a - b) : [1, 2],
    stackupComplete: false,
    layerPhysById: physMap,
    stackupSource: 'MISSING_MULTI_LAYER_STACKUP_ORDER',
  };
}

/**
 * Resolve exact connected copper layers for a via or through-hole pad (v4.1 cross-layer contract).
 */
function resolveVerticalConnectedLayers(item, copperStack, stackupComplete) {
  // 1. Non-plated hole (NPTH) NEVER bridges copper layers electrically
  if (item.plated === false || String(item.holeType || '').toUpperCase() === 'NPTH') {
    return {
      verticalClass: 'NPTH_HOLE',
      connectedCopperLayers: [],
      crossLayerStatus: 'RESOLVED',
      reason: null,
    };
  }

  if (item.plated === 'UNKNOWN') {
    return {
      verticalClass: 'UNKNOWN_PLATING',
      connectedCopperLayers: [],
      crossLayerStatus: 'UNKNOWN',
      reason: 'MISSING_PLATING_ATTRIBUTE',
    };
  }

  const unused = new Set(Array.isArray(item.unusedInnerLayers) ? item.unusedInnerLayers.map(Number) : []);

  // 2. Pad (SMD single-layer OR PTH multi-layer)
  if (item.kind === 'PAD') {
    if (item.layer !== 12) {
      return {
        verticalClass: 'SMD_PAD',
        connectedCopperLayers: isCopperLayerId(item.layer) ? [item.layer] : [],
        crossLayerStatus: 'RESOLVED',
        reason: null,
      };
    }
    if (Array.isArray(item.connectedLayers) && item.connectedLayers.length) {
      return {
        verticalClass: 'PTH_PAD',
        connectedCopperLayers: item.connectedLayers.filter((l) => isCopperLayerId(l) && !unused.has(l)),
        crossLayerStatus: 'RESOLVED',
        reason: null,
      };
    }
    if (copperStack.length > 2 && !stackupComplete) {
      return {
        verticalClass: 'PTH_PAD',
        connectedCopperLayers: [],
        crossLayerStatus: 'UNKNOWN',
        reason: 'MISSING_MULTI_LAYER_STACKUP_ORDER',
      };
    }
    return {
      verticalClass: 'PTH_PAD',
      connectedCopperLayers: copperStack.filter((l) => !unused.has(l)),
      crossLayerStatus: 'RESOLVED',
      reason: null,
    };
  }

  // 3. Via (THROUGH_VIA / BLIND_VIA / BURIED_VIA)
  const rawType = String(item.viaType || 'NORMAL').toUpperCase();
  const hasStartEnd = item.startLayerId != null && item.endLayerId != null;

  if (rawType === 'BLIND' || rawType === 'BURIED' || (hasStartEnd && rawType !== 'NORMAL')) {
    const vClass = rawType === 'BURIED' ? 'BURIED_VIA' : 'BLIND_VIA';
    if (!hasStartEnd) {
      return {
        verticalClass: vClass,
        connectedCopperLayers: [],
        crossLayerStatus: 'UNKNOWN',
        reason: `MISSING_START_END_LAYERS_FOR_${vClass}`,
      };
    }
    if (!stackupComplete) {
      return {
        verticalClass: vClass,
        connectedCopperLayers: [],
        crossLayerStatus: 'UNKNOWN',
        reason: 'MISSING_MULTI_LAYER_STACKUP_ORDER',
      };
    }
    const i1 = copperStack.indexOf(Number(item.startLayerId));
    const i2 = copperStack.indexOf(Number(item.endLayerId));
    if (i1 < 0 || i2 < 0) {
      return {
        verticalClass: vClass,
        connectedCopperLayers: [],
        crossLayerStatus: 'UNKNOWN',
        reason: 'VIA_LAYER_NOT_IN_STACKUP',
      };
    }
    const lo = Math.min(i1, i2);
    const hi = Math.max(i1, i2);
    const span = copperStack.slice(lo, hi + 1).filter((l) => !unused.has(l));
    // Verify blind vs buried semantics if rawType was generic
    const touchesOuter = span.includes(copperStack[0]) || span.includes(copperStack[copperStack.length - 1]);
    const finalClass = (rawType === 'BLIND' || rawType === 'BURIED')
      ? vClass
      : (touchesOuter && span.length < copperStack.length ? 'BLIND_VIA' : (!touchesOuter ? 'BURIED_VIA' : 'THROUGH_VIA'));
    return {
      verticalClass: finalClass,
      connectedCopperLayers: span,
      crossLayerStatus: 'RESOLVED',
      reason: null,
    };
  }

  if (rawType === 'NORMAL' || rawType === 'THROUGH') {
    if (copperStack.length > 2 && !stackupComplete) {
      return {
        verticalClass: 'THROUGH_VIA',
        connectedCopperLayers: [],
        crossLayerStatus: 'UNKNOWN',
        reason: 'MISSING_MULTI_LAYER_STACKUP_ORDER',
      };
    }
    return {
      verticalClass: 'THROUGH_VIA',
      connectedCopperLayers: copperStack.filter((l) => !unused.has(l)),
      crossLayerStatus: 'RESOLVED',
      reason: null,
    };
  }

  return {
    verticalClass: 'UNKNOWN_VIA_TYPE',
    connectedCopperLayers: [],
    crossLayerStatus: 'UNKNOWN',
    reason: `UNSUPPORTED_VIA_TYPE:${rawType}`,
  };
}

/**
 * Spatial Grid Index per copper layer for fast candidate neighbor lookup.
 */
class LayerSpatialIndex {
  constructor(cellSizeMil = SPATIAL_CELL_MIL) {
    this.cellSize = cellSizeMil;
    this.bucketsByLayer = new Map(); // layerId -> Map("gx,gy" -> prim[])
  }

  insert(prim, layers) {
    const bb = primBBox(prim);
    const gx0 = Math.floor(bb.x0 / this.cellSize);
    const gy0 = Math.floor(bb.y0 / this.cellSize);
    const gx1 = Math.floor(bb.x1 / this.cellSize);
    const gy1 = Math.floor(bb.y1 / this.cellSize);
    for (const layerId of layers) {
      let map = this.bucketsByLayer.get(layerId);
      if (!map) { map = new Map(); this.bucketsByLayer.set(layerId, map); }
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const key = `${gx},${gy}`;
          let arr = map.get(key);
          if (!arr) { arr = []; map.set(key, arr); }
          arr.push(prim);
        }
      }
    }
  }

  queryNeighbors(prim, layerId, marginMil = 0) {
    const map = this.bucketsByLayer.get(layerId);
    if (!map) return [];
    const bb = primBBox(prim);
    const gx0 = Math.floor((bb.x0 - marginMil) / this.cellSize);
    const gy0 = Math.floor((bb.y0 - marginMil) / this.cellSize);
    const gx1 = Math.floor((bb.x1 + marginMil) / this.cellSize);
    const gy1 = Math.floor((bb.y1 + marginMil) / this.cellSize);
    const seen = new Set();
    const out = [];
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const arr = map.get(`${gx},${gy}`);
        if (!arr) continue;
        for (const cand of arr) {
          if (cand === prim || seen.has(cand.uid)) continue;
          seen.add(cand.uid);
          if (bboxesWithin(bb, primBBox(cand), marginMil)) out.push(cand);
        }
      }
    }
    return out;
  }
}

function normalizeFromEpcb2(epcb2Path) {
  const raw = extractPcbRawPrimitives(epcb2Path);
  const { pcb, footprints, boardBounds, failedRecordCount } = raw;

  const compAttrs = {};
  for (const a of pcb.ATTR || []) {
    if (!a.parentId || !a.key) continue;
    compAttrs[a.parentId] = compAttrs[a.parentId] || {};
    compAttrs[a.parentId][a.key] = a.value;
  }

  const components = (pcb.COMPONENT || []).map((c) => {
    const ca = compAttrs[c.id] || {};
    return {
      id: c.id,
      ref: ca.Designator || c.designator || '',
      supplierId: ca['Supplier Part'] || ca.supplierId || '',
      name: ca.Name || c.name || '',
      footprintUuid: String(ca.Footprint || c.footprintId || '').trim(),
      x: Number(c.x ?? 0),
      y: Number(c.y ?? 0),
      rotation: Number(c.angle ?? c.rotation ?? 0),
      layerId: Number(c.layerId ?? 1),
    };
  });

  // PAD_NET mapping
  const padNetByCompPadId = new Map();
  const padNetByCompPadNum = new Map();
  const padNetRecords = pcb.PAD_NET || [];
  for (const pn of padNetRecords) {
    const netName = String(pn.padNet || '').trim();
    if (!netName) continue;
    try {
      const arr = JSON.parse(pn.id);
      if (Array.isArray(arr) && arr[0] === 'PAD_NET' && arr[1]) {
        if (arr[3]) padNetByCompPadId.set(`${arr[1]}:${arr[3]}`, netName);
        if (arr[2] != null) padNetByCompPadNum.set(`${arr[1]}:${arr[2]}`, netName);
      }
    } catch {}
  }

  // Nets metadata (netType / differentialName / equalLengthGroupName)
  const netMeta = {};
  for (const n of pcb.NET || []) {
    let name = '';
    try {
      const arr = JSON.parse(n.id);
      if (Array.isArray(arr) && arr[0] === 'NET') name = String(arr[1] || '');
    } catch {}
    if (!name) continue;
    netMeta[name] = {
      netType: n.netType || null,
      differentialName: n.differentialName || null,
      equalLengthGroupName: n.equalLengthGroupName || null,
    };
  }

  // Component pads transformed to world coordinates
  const pads = [];
  for (const c of components) {
    const fpDoc = c.footprintUuid ? footprints.get(c.footprintUuid) : null;
    if (!fpDoc || !Array.isArray(fpDoc.PAD)) continue;
    const isBottom = c.layerId === 2;
    const rad = (c.rotation * Math.PI) / 180;
    const cosA = Math.cos(rad), sinA = Math.sin(rad);
    const compMag = Math.max(1, Math.abs(c.x), Math.abs(c.y));
    const compQ = computeCoordinateQuantization({ source: 'epcb2', coordMagMil: compMag });

    for (const p of fpDoc.PAD) {
      const num = String(p.num ?? '');
      const net = padNetByCompPadId.get(`${c.id}:${p.id}`) || padNetByCompPadNum.get(`${c.id}:${num}`) || '';
      const def = p.defaultPad || {};
      const w = Number(def.width ?? (Array.isArray(p.size) ? p.size[0] : 24));
      const h = Number(def.height ?? (Array.isArray(p.size) ? p.size[1] : 24));
      if (!(w > 0) || !(h > 0)) continue;
      const lx = Number(p.centerX ?? p.x ?? 0);
      const ly = Number(p.centerY ?? p.y ?? 0);
      const mlx = (isBottom ? -1 : 1) * lx;
      const wx = c.x + mlx * cosA - ly * sinA;
      const wy = c.y + mlx * sinA + ly * cosA;
      const rawLayer = Number(p.layerId ?? 1);
      const layer = rawLayer === 12 ? 12 : (isBottom ? (rawLayer === 1 ? 2 : 1) : rawLayer);
      const hole = p.hole || null;
      const holeType = hole?.holeType ? String(hole.holeType).toUpperCase() : null;
      const isNpth = holeType === 'NPTH' || (layer === 12 && !net && hole && (w <= Number(hole.width || 0) + 0.5));
      const localR = Math.hypot(lx, ly);
      const localQ = computeCoordinateQuantization({ source: 'epcb2', coordMagMil: Math.max(1, localR) });
      const steps = [];
      if (isBottom) steps.push({ type: 'mirror' });
      steps.push({
        type: 'rigid',
        localRadiusMil: localR,
        localQuantMil: localQ.quantizationErrorMil,
        compQuantMil: compQ.quantizationErrorMil,
        angleDeg: c.rotation,
        coordMagMil: Math.max(compMag, Math.abs(wx), Math.abs(wy)),
      });

      pads.push({
        id: `${c.id}:${p.id}`,
        compId: c.id,
        ref: c.ref,
        num,
        net,
        layer,
        x: wx,
        y: wy,
        w,
        h,
        angle: (c.rotation + Number(p.padAngle ?? 0)) % 360,
        shape: String(def.padType || 'RECT').toUpperCase(),
        holeType: isNpth ? 'NPTH' : holeType,
        plated: isNpth ? false : (layer === 12 ? true : undefined),
        transformSteps: steps,
        quantErrorMil: localQ.quantizationErrorMil,
        coordinatePrecision: localQ.coordinatePrecision,
      });
    }
  }

  // Standalone pads (test points, mounting holes)
  for (const pd of pcb.PAD || []) {
    const def = pd.defaultPad || {};
    const w = Number(def.width ?? (Array.isArray(pd.size) ? pd.size[0] : 30));
    const h = Number(def.height ?? (Array.isArray(pd.size) ? pd.size[1] : 30));
    const layer = Number(pd.layerId ?? 1);
    const hole = pd.hole || null;
    const holeType = hole?.holeType ? String(hole.holeType).toUpperCase() : null;
    const net = String(pd.netName || '').trim();
    const isNpth = holeType === 'NPTH' || (!net && layer === 12 && hole && w <= Number(hole.width || 0) + 1);
    const x = Number(pd.centerX ?? pd.x ?? 0);
    const y = Number(pd.centerY ?? pd.y ?? 0);
    const q = computeCoordinateQuantization({ source: 'epcb2', coordMagMil: Math.max(1, Math.abs(x), Math.abs(y)) });
    pads.push({
      id: String(pd.id),
      compId: null,
      ref: String(pd.num || pd.id),
      num: String(pd.num || '1'),
      net,
      layer,
      x,
      y,
      w,
      h,
      angle: Number(pd.padAngle ?? 0),
      shape: String(def.padType || 'ELLIPSE').toUpperCase(),
      holeType: isNpth ? 'NPTH' : holeType,
      plated: isNpth ? false : (layer === 12 ? true : undefined),
      transformSteps: [],
      quantErrorMil: q.quantizationErrorMil,
      coordinatePrecision: q.coordinatePrecision,
      isStandalone: true,
    });
  }

  // Lines (copper layers only)
  const lines = (pcb.LINE || [])
    .filter((l) => isCopperLayerId(l.layerId))
    .map((l) => {
      const x1 = Number(l.startX), y1 = Number(l.startY), x2 = Number(l.endX), y2 = Number(l.endY);
      const q = computeCoordinateQuantization({ source: 'epcb2', coordMagMil: Math.max(1, Math.abs(x1), Math.abs(y1), Math.abs(x2), Math.abs(y2)) });
      return {
        id: String(l.id),
        net: String(l.netName || '').trim(),
        layer: Number(l.layerId),
        x1, y1, x2, y2,
        width: Number(l.width ?? 0),
        quantErrorMil: q.quantizationErrorMil,
        coordinatePrecision: q.coordinatePrecision,
      };
    });

  // Arcs (PCB subdoc copper layers only)
  const arcs = (pcb.ARC || [])
    .filter((a) => isCopperLayerId(a.layerId))
    .map((a) => {
      const x1 = Number(a.startX), y1 = Number(a.startY);
      const xr = Number(a.referX), yr = Number(a.referY);
      const x2 = Number(a.endX), y2 = Number(a.endY);
      const q = computeCoordinateQuantization({ source: 'epcb2', coordMagMil: Math.max(1, Math.abs(x1), Math.abs(y1), Math.abs(x2), Math.abs(y2)) });
      return {
        id: String(a.id),
        net: String(a.netName || '').trim(),
        layer: Number(a.layerId),
        x1, y1, xr, yr, x2, y2,
        width: Number(a.width ?? a.strokeWidth ?? 0),
        quantErrorMil: q.quantizationErrorMil,
        coordinatePrecision: q.coordinatePrecision,
      };
    });

  // Vias
  const vias = (pcb.VIA || []).map((v) => {
    const x = Number(v.centerX ?? v.x ?? 0);
    const y = Number(v.centerY ?? v.y ?? 0);
    const q = computeCoordinateQuantization({ source: 'epcb2', coordMagMil: Math.max(1, Math.abs(x), Math.abs(y)) });
    return {
      id: String(v.id),
      net: String(v.netName || '').trim(),
      x,
      y,
      dia: Number(v.viaDiameter ?? v.outerDiameter ?? 24),
      drill: Number(v.holeDiameter ?? v.drill ?? 12),
      viaType: v.viaType || 'NORMAL',
      startLayerId: v.startLayerId != null ? Number(v.startLayerId) : null,
      endLayerId: v.endLayerId != null ? Number(v.endLayerId) : null,
      plated: v.plated !== undefined ? v.plated : true,
      unusedInnerLayers: Array.isArray(v.unusedInnerLayers) ? v.unusedInnerLayers : [],
      quantErrorMil: q.quantizationErrorMil,
      coordinatePrecision: q.coordinatePrecision,
    };
  });

  // Pours & POURED fills (POURED uses 10-mil units scaled x10 via clr.pourFillPolys)
  const pouredByParent = new Map();
  for (const pr of pcb.POURED || []) {
    let parentId = null;
    try {
      const arr = JSON.parse(pr.id);
      if (Array.isArray(arr) && arr[0] === 'POURED' && arr[1]) parentId = String(arr[1]);
    } catch {}
    if (!parentId || !pr.pourFill) continue;
    const fills = clr.pourFillPolys(pr.pourFill);
    if (!fills.length) continue;
    const cur = pouredByParent.get(parentId) || [];
    cur.push(...fills);
    pouredByParent.set(parentId, cur);
  }

  const pours = (pcb.POUR || []).map((p) => {
    const fills = pouredByParent.get(String(p.id)) || null;
    const outlineRings = clr.polyRings(p.path);
    const hasPoured = Boolean(fills && fills.length);
    const effectiveFills = hasPoured ? fills : (outlineRings.length ? [{ rings: outlineRings }] : []);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const f of effectiveFills) {
      for (const r of f.rings) {
        for (const [px, py] of r) {
          if (px < x0) x0 = px; if (px > x1) x1 = px;
          if (py < y0) y0 = py; if (py > y1) y1 = py;
        }
      }
    }
    const maxMag = Number.isFinite(x1) ? Math.max(1, Math.abs(x0), Math.abs(y0), Math.abs(x1), Math.abs(y1)) : 1;
    const q = computeCoordinateQuantization({ source: hasPoured ? 'epcb2_poured_10mil' : 'epcb2', coordMagMil: maxMag });
    return {
      id: String(p.id),
      name: p.name || '',
      net: String(p.netName || '').trim(),
      layer: Number(p.layerId),
      fills: effectiveFills,
      hasRealPouredFill: hasPoured,
      degradedOutlineFallback: !hasPoured,
      bbox: Number.isFinite(x0) ? { x0, y0, x1, y1 } : null,
      quantErrorMil: q.quantizationErrorMil,
      coordinatePrecision: q.coordinatePrecision,
    };
  });

  return {
    sourcePath: epcb2Path,
    boardBounds,
    layerPhys: pcb.LAYER_PHYS || [],
    components,
    pads,
    lines,
    arcs,
    vias,
    pours,
    netMeta,
    padNetRecordCount: padNetRecords.length,
    failedRecordCount,
  };
}

/**
 * Build complete v4.1 PCB Geometry Model from either an .epcb2 path or a synthetic PCB object.
 */
function buildPcbGeometryModel(input, options = {}) {
  const designRules = options.designRules || {};
  const minClearanceReqMil = Number(designRules.minClearanceMil ?? 6.0);
  const ncPinSet = new Set((designRules.ncPins || []).map((s) => String(s).toUpperCase()));
  const intentionalUnconnectedSet = new Set((designRules.intentionallyUnconnectedNets || []).map((s) => String(s).toUpperCase()));

  const data = typeof input === 'string' && fs.existsSync(input)
    ? normalizeFromEpcb2(input)
    : {
        sourcePath: input?.sourcePath || null,
        boardBounds: input?.boardBounds || null,
        layerPhys: input?.layerPhys || [],
        components: input?.components || [],
        pads: input?.pads || [],
        lines: input?.lines || [],
        arcs: input?.arcs || [],
        vias: input?.vias || [],
        pours: input?.pours || [],
        netMeta: input?.netMeta || {},
        padNetRecordCount: input?.padNetRecordCount != null ? input.padNetRecordCount : (input?.pads || []).filter((p) => p.net).length,
        failedRecordCount: input?.failedRecordCount || 0,
      };

  // Discover observed copper layers
  const observedLayers = [];
  for (const l of data.lines) observedLayers.push(l.layer);
  for (const a of data.arcs) observedLayers.push(a.layer);
  for (const p of data.pours) observedLayers.push(p.layer);
  for (const pd of data.pads) if (pd.layer !== 12) observedLayers.push(pd.layer);
  for (const v of data.vias) {
    if (v.startLayerId != null) observedLayers.push(v.startLayerId);
    if (v.endLayerId != null) observedLayers.push(v.endLayerId);
  }
  const stackInfo = buildCopperStackup(data.layerPhys, observedLayers);

  // Build normalized primitives with error bounds & cross-layer spans
  const primitives = [];
  const pads = [];
  const lines = [];
  const arcs = [];
  const vias = [];
  const pours = [];
  const unknownCrossLayerItems = [];
  let uidCounter = 1;

  for (const l of data.lines) {
    const q = l.quantErrorMil != null ? l.quantErrorMil
      : computeCoordinateQuantization({ source: l.coordSource || 'epcb2', coordMagMil: Math.max(1, Math.abs(l.x1), Math.abs(l.y1), Math.abs(l.x2), Math.abs(l.y2)), decimalPlaces: l.decimalPlaces }).quantizationErrorMil;
    const item = {
      uid: `L${uidCounter++}`,
      id: l.id || `line_${uidCounter}`,
      type: 'LINE',
      net: String(l.net || '').trim(),
      layer: Number(l.layer),
      connectedCopperLayers: isCopperLayerId(l.layer) ? [Number(l.layer)] : [],
      x1: Number(l.x1), y1: Number(l.y1), x2: Number(l.x2), y2: Number(l.y2),
      width: Number(l.width ?? 0),
      lengthMil: Math.hypot(Number(l.x2) - Number(l.x1), Number(l.y2) - Number(l.y1)),
      quantErrorMil: q,
      transformErrMil: computeTransformErrorBound(l.transformSteps || []),
      coordinatePrecision: l.coordinatePrecision || 'epcb2_mil_ieee754',
      hasValidGeometry: Number.isFinite(Number(l.x1)) && Number.isFinite(Number(l.x2)),
    };
    item.bbox = primBBox(item);
    lines.push(item);
    primitives.push(item);
  }

  for (const a of data.arcs) {
    const q = a.quantErrorMil != null ? a.quantErrorMil
      : computeCoordinateQuantization({ source: a.coordSource || 'epcb2', coordMagMil: Math.max(1, Math.abs(a.x1), Math.abs(a.y1), Math.abs(a.x2), Math.abs(a.y2)), decimalPlaces: a.decimalPlaces }).quantizationErrorMil;
    const xfErr = computeTransformErrorBound(a.transformSteps || []);
    const arcObj = reconstructThreePointArc({
      x1: Number(a.x1), y1: Number(a.y1),
      xr: Number(a.xr), yr: Number(a.yr),
      x2: Number(a.x2), y2: Number(a.y2),
      width: Number(a.width ?? 0),
      sourceQuantMil: q || 0,
      transformErrMil: xfErr,
      maxSagittaMil: options.maxSagittaMil ?? 0.05,
    });
    const item = {
      uid: `A${uidCounter++}`,
      id: a.id || `arc_${uidCounter}`,
      type: 'ARC',
      net: String(a.net || '').trim(),
      layer: Number(a.layer),
      connectedCopperLayers: isCopperLayerId(a.layer) ? [Number(a.layer)] : [],
      x1: Number(a.x1), y1: Number(a.y1), xr: Number(a.xr), yr: Number(a.yr), x2: Number(a.x2), y2: Number(a.y2),
      width: Number(a.width ?? 0),
      arc: arcObj,
      lengthMil: arcObj.ok ? arcObj.arcLengthMil : null,
      quantErrorMil: q,
      transformErrMil: xfErr,
      coordinatePrecision: a.coordinatePrecision || 'epcb2_mil_ieee754',
      hasValidGeometry: arcObj.ok,
    };
    item.bbox = primBBox(item);
    arcs.push(item);
    primitives.push(item);
  }

  for (const pd of data.pads) {
    const q = pd.quantErrorMil != null ? pd.quantErrorMil
      : computeCoordinateQuantization({ source: pd.coordSource || 'epcb2', coordMagMil: Math.max(1, Math.abs(pd.x), Math.abs(pd.y)), decimalPlaces: pd.decimalPlaces }).quantizationErrorMil;
    const vInfo = resolveVerticalConnectedLayers({ ...pd, kind: 'PAD' }, stackInfo.copperStack, stackInfo.stackupComplete);
    const item = {
      uid: `P${uidCounter++}`,
      id: pd.id || `${pd.ref}.${pd.num}`,
      type: 'PAD',
      compId: pd.compId || null,
      ref: String(pd.ref || ''),
      num: String(pd.num || ''),
      refPin: pd.ref ? `${pd.ref}.${pd.num}` : String(pd.id || ''),
      net: String(pd.net || '').trim(),
      layer: Number(pd.layer ?? 1),
      verticalClass: vInfo.verticalClass,
      connectedCopperLayers: vInfo.connectedCopperLayers,
      crossLayerStatus: vInfo.crossLayerStatus,
      crossLayerReason: vInfo.reason,
      x: Number(pd.x), y: Number(pd.y),
      w: Number(pd.w), h: Number(pd.h),
      angle: Number(pd.angle ?? 0),
      shape: String(pd.shape || 'RECT').toUpperCase(),
      holeType: pd.holeType || null,
      plated: pd.plated,
      isStandalone: Boolean(pd.isStandalone),
      quantErrorMil: q,
      transformErrMil: computeTransformErrorBound(pd.transformSteps || []),
      coordinatePrecision: pd.coordinatePrecision || 'epcb2_mil_ieee754',
      hasValidGeometry: Number.isFinite(Number(pd.x)) && Number.isFinite(Number(pd.y)) && Number(pd.w) > 0 && Number(pd.h) > 0,
    };
    item.bbox = primBBox(item);
    if (vInfo.crossLayerStatus === 'UNKNOWN') unknownCrossLayerItems.push({ uid: item.uid, refPin: item.refPin, reason: vInfo.reason });
    pads.push(item);
    primitives.push(item);
  }

  for (const v of data.vias) {
    const q = v.quantErrorMil != null ? v.quantErrorMil
      : computeCoordinateQuantization({ source: v.coordSource || 'epcb2', coordMagMil: Math.max(1, Math.abs(v.x), Math.abs(v.y)), decimalPlaces: v.decimalPlaces }).quantizationErrorMil;
    const vInfo = resolveVerticalConnectedLayers({ ...v, kind: 'VIA' }, stackInfo.copperStack, stackInfo.stackupComplete);
    const item = {
      uid: `V${uidCounter++}`,
      id: v.id || `via_${uidCounter}`,
      type: 'VIA',
      net: String(v.net || '').trim(),
      x: Number(v.x), y: Number(v.y),
      dia: Number(v.dia ?? 24),
      drill: Number(v.drill ?? 12),
      viaType: v.viaType || 'NORMAL',
      startLayerId: v.startLayerId != null ? Number(v.startLayerId) : null,
      endLayerId: v.endLayerId != null ? Number(v.endLayerId) : null,
      plated: v.plated,
      verticalClass: vInfo.verticalClass,
      connectedCopperLayers: vInfo.connectedCopperLayers,
      crossLayerStatus: vInfo.crossLayerStatus,
      crossLayerReason: vInfo.reason,
      quantErrorMil: q,
      transformErrMil: computeTransformErrorBound(v.transformSteps || []),
      coordinatePrecision: v.coordinatePrecision || 'epcb2_mil_ieee754',
      hasValidGeometry: Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.y)) && Number(v.dia) > 0,
    };
    item.bbox = primBBox(item);
    if (vInfo.crossLayerStatus === 'UNKNOWN') unknownCrossLayerItems.push({ uid: item.uid, id: item.id, reason: vInfo.reason });
    vias.push(item);
    primitives.push(item);
  }

  for (const pr of data.pours) {
    const fills = pr.fills || [];
    const hasValid = fills.length > 0 && pr.bbox != null;
    const item = {
      uid: `R${uidCounter++}`,
      id: pr.id || `pour_${uidCounter}`,
      type: 'POURED',
      name: pr.name || '',
      net: String(pr.net || '').trim(),
      layer: Number(pr.layer),
      connectedCopperLayers: isCopperLayerId(pr.layer) ? [Number(pr.layer)] : [],
      fills,
      hasRealPouredFill: pr.hasRealPouredFill !== false,
      degradedOutlineFallback: Boolean(pr.degradedOutlineFallback),
      bbox: pr.bbox,
      quantErrorMil: pr.quantErrorMil != null ? pr.quantErrorMil : computeCoordinateQuantization({ source: 'epcb2_poured_10mil', coordMagMil: 100 }).quantizationErrorMil,
      transformErrMil: computeTransformErrorBound(pr.transformSteps || []),
      coordinatePrecision: pr.coordinatePrecision || 'epcb2_10mil_ieee754',
      hasValidGeometry: hasValid,
    };
    pours.push(item);
    primitives.push(item);
  }

  // Insert all electrical copper primitives into per-layer spatial grid index
  const spatialIndex = new LayerSpatialIndex(SPATIAL_CELL_MIL);
  for (const prim of primitives) {
    if (prim.connectedCopperLayers.length > 0) {
      spatialIndex.insert(prim, prim.connectedCopperLayers);
    }
  }

  // ---- 1. SAME-NET PHYSICAL CONNECTIVITY (strictly separated from inter-net conflicts!) ----
  const primByUid = new Map(primitives.map((p) => [p.uid, p]));
  const parent = new Map(primitives.map((p) => [p.uid, p.uid]));
  const find = (u) => {
    let r = u;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(u) !== r) { const nx = parent.get(u); parent.set(u, r); u = nx; }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const contactEdges = []; // verified CONNECTED same-net pairs (used by path-tracer!)
  const nearContactGaps = [];
  const ambiguousContacts = [];
  const checkedSamePairs = new Set();

  for (const prim of primitives) {
    if (!prim.net || prim.connectedCopperLayers.length === 0) continue;
    for (const lid of prim.connectedCopperLayers) {
      const neighbors = spatialIndex.queryNeighbors(prim, lid, 1.5);
      for (const nb of neighbors) {
        if (nb.net !== prim.net) continue;
        const pk = prim.uid < nb.uid ? `${prim.uid}|${nb.uid}` : `${nb.uid}|${prim.uid}`;
        if (checkedSamePairs.has(pk)) continue;
        checkedSamePairs.add(pk);

        const res = evaluateSameNetContact(prim, nb);
        if (res.status === 'CONNECTED') {
          union(prim.uid, nb.uid);
          contactEdges.push({ a: prim.uid, b: nb.uid, net: prim.net, layer: lid, confidence: res.confidence });
        } else if (res.status === 'DISCONNECTED' && res.nearGapHint) {
          nearContactGaps.push({
            net: prim.net,
            layer: lid,
            a: prim.uid,
            b: nb.uid,
            gapMil: Number(res.errorReport.dEdge.toFixed(4)),
            hint: res.nearGapHint,
            confidence: res.confidence,
          });
        } else if (res.status === 'UNKNOWN') {
          ambiguousContacts.push({
            net: prim.net,
            layer: lid,
            a: prim.uid,
            b: nb.uid,
            reason: res.reason,
            errorReport: res.errorReport,
          });
        }
      }
    }
  }

  // Group electrical pads by net & compute connected component count K_n
  const padsByNet = new Map();
  const ncPads = [];
  const npthPads = [];
  for (const pd of pads) {
    if (pd.verticalClass === 'NPTH_HOLE') { npthPads.push(pd); continue; }
    if (ncPinSet.has(pd.refPin.toUpperCase()) || (!pd.net && pd.isStandalone)) {
      ncPads.push(pd);
      continue;
    }
    if (!pd.net) continue;
    if (!padsByNet.has(pd.net)) padsByNet.set(pd.net, []);
    padsByNet.get(pd.net).push(pd);
  }

  const netConnectivity = {};
  const brokenNets = [];
  const unknownNets = [];
  const hasNetlist = data.padNetRecordCount > 0 || padsByNet.size > 0;

  for (const [net, netPads] of padsByNet.entries()) {
    if (intentionalUnconnectedSet.has(net.toUpperCase()) || netPads.length < 2) {
      netConnectivity[net] = {
        net,
        padCount: netPads.length,
        componentCount: netPads.length ? 1 : 0,
        status: 'N/A',
        reason: netPads.length < 2 ? 'SINGLE_PAD_NET' : 'INTENTIONALLY_UNCONNECTED_BY_RULE',
        components: [netPads.map((p) => p.refPin)],
      };
      continue;
    }

    const compMap = new Map();
    for (const pd of netPads) {
      const root = find(pd.uid);
      if (!compMap.has(root)) compMap.set(root, []);
      compMap.get(root).push(pd.refPin);
    }
    const compList = [...compMap.values()];
    const hasNetAmbiguity = ambiguousContacts.some((x) => x.net === net) ||
      unknownCrossLayerItems.some((u) => primByUid.get(u.uid)?.net === net);
    const hasNetNearGap = nearContactGaps.filter((x) => x.net === net);

    let status;
    if (compList.length === 1) {
      status = 'PASS';
    } else if (hasNetAmbiguity && hasNetNearGap.length === 0) {
      status = 'UNKNOWN';
      unknownNets.push(net);
    } else {
      status = 'CRITICAL';
      brokenNets.push({ net, componentCount: compList.length, components: compList, nearContactGaps: hasNetNearGap });
    }

    netConnectivity[net] = {
      net,
      padCount: netPads.length,
      componentCount: compList.length,
      status,
      components: compList,
      nearContactGaps: hasNetNearGap,
    };
  }

  const sameNetStatus = !hasNetlist
    ? 'UNKNOWN'
    : brokenNets.length > 0
      ? 'CRITICAL'
      : (unknownNets.length > 0 || unknownCrossLayerItems.length > 0)
        ? 'UNKNOWN'
        : 'PASS';

  // ---- 2. INTER-NET PHYSICAL CONFLICTS (strictly separate from same-net connectivity!) ----
  const interNetConflicts = [];
  const checkedInterPairs = new Set();
  const skipPoursInInterCheck = Boolean(options.skipPoursInInterCheck);

  for (const prim of primitives) {
    if (!prim.net || prim.connectedCopperLayers.length === 0) continue;
    if (skipPoursInInterCheck && prim.type === 'POURED') continue;
    for (const lid of prim.connectedCopperLayers) {
      const neighbors = spatialIndex.queryNeighbors(prim, lid, minClearanceReqMil + 0.5);
      for (const nb of neighbors) {
        if (!nb.net || nb.net === prim.net) continue;
        if (skipPoursInInterCheck && nb.type === 'POURED') continue;
        // Exempt same-component fine-pitch pad-to-pad physical pitch
        if (prim.type === 'PAD' && nb.type === 'PAD' && prim.compId && prim.compId === nb.compId) continue;
        const pk = prim.uid < nb.uid ? `${prim.uid}|${nb.uid}|${lid}` : `${nb.uid}|${prim.uid}|${lid}`;
        if (checkedInterPairs.has(pk)) continue;
        checkedInterPairs.add(pk);

        const res = evaluateInterNetShort(prim, nb, minClearanceReqMil);
        if (res.status === 'CRITICAL' || res.status === 'UNKNOWN') {
          interNetConflicts.push({
            status: res.status,
            conflictType: res.conflictType,
            layer: lid,
            netA: prim.net,
            netB: nb.net,
            primA: { uid: prim.uid, type: prim.type, id: prim.id },
            primB: { uid: nb.uid, type: nb.type, id: nb.id },
            distanceMil: res.errorReport?.dEdge != null ? Number(res.errorReport.dEdge.toFixed(4)) : null,
            thresholdMil: minClearanceReqMil,
            confidence: res.confidence,
            errorReport: res.errorReport,
          });
        }
      }
    }
  }

  return {
    geometryAlgorithmVersion: GEOMETRY_ALGORITHM_VERSION,
    sourcePath: data.sourcePath,
    boardBounds: data.boardBounds,
    copperStack: stackInfo.copperStack,
    stackupComplete: stackInfo.stackupComplete,
    stackupSource: stackInfo.stackupSource,
    layerPhysById: stackInfo.layerPhysById,
    components: data.components,
    pads,
    lines,
    arcs,
    vias,
    pours,
    primitives,
    primByUid,
    netMeta: data.netMeta,
    spatialIndex,
    contactEdges,
    sameNetConnectivity: {
      status: sameNetStatus,
      hasNetlist,
      netConnectivity,
      brokenNets,
      unknownNets,
      nearContactGaps,
      ambiguousContacts,
      unknownCrossLayerItems,
      ncPadCount: ncPads.length,
      npthPadCount: npthPads.length,
    },
    interNetConflicts: {
      status: interNetConflicts.some((c) => c.status === 'CRITICAL')
        ? 'CRITICAL'
        : interNetConflicts.some((c) => c.status === 'UNKNOWN') ? 'UNKNOWN' : 'PASS',
      shortCount: interNetConflicts.filter((c) => c.conflictType === 'SHORT_OVERLAP').length,
      clearanceViolationCount: interNetConflicts.filter((c) => c.conflictType === 'CLEARANCE_VIOLATION').length,
      conflicts: interNetConflicts,
    },
    inputCounts: {
      components: data.components.length,
      pads: pads.length,
      padNetRecords: data.padNetRecordCount,
      lines: lines.length,
      arcs: arcs.length,
      vias: vias.length,
      pours: pours.length,
      pouredFills: pours.filter((p) => p.hasRealPouredFill).length,
      nets: padsByNet.size,
    },
    parseDiagnostics: {
      failedRecordCount: data.failedRecordCount,
      degradedFallbackCount: pours.filter((p) => p.degradedOutlineFallback).length,
    },
  };
}

module.exports = {
  SPATIAL_CELL_MIL,
  isCopperLayerId,
  buildCopperStackup,
  resolveVerticalConnectedLayers,
  LayerSpatialIndex,
  buildPcbGeometryModel,
};
