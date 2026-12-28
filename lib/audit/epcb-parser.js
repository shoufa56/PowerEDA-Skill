'use strict';

const fs = require('fs');
const path = require('path');
const { distSegToSeg, analyzeRoutingAngles } = require('../pcb/grid-router');
const clr = require('./clearance');
const { VERIFIED_CATALOG } = require('../parts/lcsc-selector');
const { isHvClearancePair, isLowDeltaBootstrapPair: sharedLowDeltaBootstrapPair, DEFAULT_HV_NETS } = require('../pcb/rules');

/**
 * Parse an EasyEDA Pro V3 log-document (.epcb2 or .esch2) using the official
 * eventual-consistency rule: for each (type, id), keep the record with the largest ticket;
 * records with empty inner body ("") represent deletions.
 */
function parseV3LogDocument(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const latest = new Map(); // key = `${type}:${id}` -> { ticket, type, id, data }
  const metaList = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('||');
    if (sep < 0) continue;
    let outer;
    try {
      outer = JSON.parse(trimmed.slice(0, sep));
    } catch {
      continue;
    }
    const type = outer.type;
    const id = outer.id;
    const ticket = Number(outer.ticket ?? 0);
    let innerStr = trimmed.slice(sep + 2);
    if (innerStr.endsWith('|')) innerStr = innerStr.slice(0, -1);

    // EasyEDA Pro V3 embeds every unique library device as a `type: "META", id: "META"` block — preserve ALL of them!
    if (type === 'META' && innerStr && innerStr !== '""') {
      try {
        metaList.push({ ticket, ...JSON.parse(innerStr) });
      } catch {}
      continue;
    }

    const key = `${type}:${id}`;
    const prev = latest.get(key);
    if (prev && prev.ticket > ticket) continue;

    if (!innerStr || innerStr === '""') {
      latest.set(key, { ticket, type, id, deleted: true, data: null });
    } else {
      try {
        latest.set(key, { ticket, type, id, deleted: false, data: JSON.parse(innerStr) });
      } catch {
        // Ignore non-JSON meta records
      }
    }
  }

  const byType = {};
  for (const rec of latest.values()) {
    if (rec.deleted || !rec.data) continue;
    (byType[rec.type] = byType[rec.type] || []).push({ id: rec.id, ...rec.data });
  }
  byType.META_LIST = metaList;
  return byType;
}

/**
 * Locate .epcb2 and .esch2 files inside an .eprj3 folder project.
 */
function locateProjectFiles(eprj3Path) {
  const dir = fs.statSync(eprj3Path).isDirectory() ? eprj3Path : path.dirname(eprj3Path);
  const pcbs = [];
  const schs = [];
  const entries = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    const fullDir = path.join(dir, entry.name);
    if (lower === 'pcb') {
      for (const f of fs.readdirSync(fullDir)) {
        if (f.toLowerCase().endsWith('.epcb2')) pcbs.push(path.join(fullDir, f));
      }
    } else if (lower === 'sch' || lower === 'sheet') {
      for (const sub of fs.readdirSync(fullDir)) {
        const subPath = path.join(fullDir, sub);
        if (fs.statSync(subPath).isDirectory()) {
          for (const f of fs.readdirSync(subPath)) {
            if (f.toLowerCase().endsWith('.esch2')) schs.push(path.join(subPath, f));
          }
        } else if (sub.toLowerCase().endsWith('.esch2')) {
          schs.push(subPath);
        }
      }
    }
  }
  return { dir, pcbs: pcbs.sort(), schs: schs.sort() };
}

function distPtToSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function getPolyBBox(pathArr) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const scan = (arr) => {
    if (!Array.isArray(arr)) return;
    if (Array.isArray(arr[0])) {
      for (const sub of arr) scan(sub);
      return;
    }
    let i = 0;
    while (i < arr.length) {
      if (typeof arr[i] === 'number' && typeof arr[i + 1] === 'number') {
        const x = arr[i], y = arr[i + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        i += 2;
      } else if (arr[i] === 'R' && typeof arr[i + 1] === 'number') {
        const x = arr[i + 1], yTop = arr[i + 2], w = arr[i + 3], h = arr[i + 4];
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x + w);
        minY = Math.min(minY, yTop - h);
        maxY = Math.max(maxY, yTop);
        i += 7;
      } else if (arr[i] === 'ARC') {
        i += 2; // skip 'ARC' and angle
      } else {
        i += 1;
      }
    }
  };
  scan(pathArr);
  if (!Number.isFinite(minX)) return null;
  return {
    x0: Number(minX.toFixed(1)),
    y0: Number(minY.toFixed(1)),
    x1: Number(maxX.toFixed(1)),
    y1: Number(maxY.toFixed(1)),
    widthMil: Number((maxX - minX).toFixed(1)),
    heightMil: Number((maxY - minY).toFixed(1)),
  };
}

function bboxGapMil(a, b) {
  const dx = Math.max(0, Math.max(a.x0 - b.x1, b.x0 - a.x1));
  const dy = Math.max(0, Math.max(a.y0 - b.y1, b.y0 - a.y1));
  if (dx === 0 && dy === 0) return 0;
  return Number(Math.hypot(dx, dy).toFixed(1));
}

function distPtToAabb(px, py, hw, hh) {
  const dx = Math.max(0, Math.abs(px) - hw);
  const dy = Math.max(0, Math.abs(py) - hh);
  return Math.hypot(dx, dy);
}

/**
 * Exact Euclidean distance from segment (x1,y1)-(x2,y2) to axis-aligned box [-hw, hw] x [-hh, hh].
 */
function distSegToLocalBox(x1, y1, x2, y2, hw, hh) {
  if (Math.abs(x1) <= hw && Math.abs(y1) <= hh) return 0;
  if (Math.abs(x2) <= hw && Math.abs(y2) <= hh) return 0;
  const corners = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  let best = Math.min(distPtToAabb(x1, y1, hw, hh), distPtToAabb(x2, y2, hw, hh));
  for (let i = 0; i < 4; i++) {
    const [cx1, cy1] = corners[i];
    const [cx2, cy2] = corners[(i + 1) % 4];
    const d = distSegToSeg(x1, y1, x2, y2, cx1, cy1, cx2, cy2);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

function toPadLocal(px, py, pad) {
  const dx = px - pad.x;
  const dy = py - pad.y;
  const rad = -(pad.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [dx * c - dy * s, dx * s + dy * c];
}

function distSegToPadEdge(x1, y1, x2, y2, segWidth, pad) {
  const hw = pad.w / 2;
  const hh = pad.h / 2;
  let d;
  if (pad.shape === 'ELLIPSE' && Math.abs(pad.w - pad.h) < 1.0) {
    d = distPtToSeg(pad.x, pad.y, x1, y1, x2, y2) - hw;
  } else {
    const [lx1, ly1] = toPadLocal(x1, y1, pad);
    const [lx2, ly2] = toPadLocal(x2, y2, pad);
    d = distSegToLocalBox(lx1, ly1, lx2, ly2, hw, hh);
  }
  return d - segWidth / 2;
}

function getPadWorldCorners(pad) {
  const hw = pad.w / 2;
  const hh = pad.h / 2;
  const rad = (pad.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const local = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  return local.map(([lx, ly]) => [pad.x + lx * c - ly * s, pad.y + lx * s + ly * c]);
}

function distPadToPadEdge(padA, padB) {
  const aCircle = padA.shape === 'ELLIPSE' && Math.abs(padA.w - padA.h) < 1.0;
  const bCircle = padB.shape === 'ELLIPSE' && Math.abs(padB.w - padB.h) < 1.0;
  if (aCircle && bCircle) {
    return Math.hypot(padA.x - padB.x, padA.y - padB.y) - (padA.w + padB.w) / 2;
  }
  if (aCircle) {
    const [lx, ly] = toPadLocal(padA.x, padA.y, padB);
    return distPtToAabb(lx, ly, padB.w / 2, padB.h / 2) - padA.w / 2;
  }
  if (bCircle) {
    const [lx, ly] = toPadLocal(padB.x, padB.y, padA);
    return distPtToAabb(lx, ly, padA.w / 2, padA.h / 2) - padB.w / 2;
  }
  const cA = getPadWorldCorners(padA);
  const cB = getPadWorldCorners(padB);
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const [ax1, ay1] = cA[i];
    const [ax2, ay2] = cA[(i + 1) % 4];
    const d1 = distSegToPadEdge(ax1, ay1, ax2, ay2, 0, padB);
    if (d1 < best) best = d1;
    if (best <= 0) return 0;
    const [bx1, by1] = cB[i];
    const [bx2, by2] = cB[(i + 1) % 4];
    const d2 = distSegToPadEdge(bx1, by1, bx2, by2, 0, padA);
    if (d2 < best) best = d2;
    if (best <= 0) return 0;
  }
  return best;
}

/**
 * Parse all embedded subdocuments inside an EasyEDA Pro V3 .epcb2 file, returning the active
 * PCB subdocument and a map of embedded FOOTPRINT subdocuments keyed by uuid.
 * Falls back cleanly for minimal synthetic test fixtures without DOCHEAD.
 */
function parseEpcb2Documents(epcb2Path) {
  const raw = fs.readFileSync(epcb2Path, 'utf8');
  const lines = raw.split(/\r?\n/);
  const hasDocHead = lines.some((l) => l.includes('"type":"DOCHEAD"'));

  const docMaps = [];
  let curDoc = hasDocHead ? null : { docType: 'PCB', uuid: 'default', latest: new Map() };
  if (curDoc) docMaps.push(curDoc);
  let failedRecordCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('||');
    if (sep < 0) continue;
    let outer;
    try { outer = JSON.parse(trimmed.slice(0, sep)); } catch { failedRecordCount++; continue; }
    const type = outer.type;
    const id = outer.id;
    const ticket = Number(outer.ticket ?? 0);
    let innerStr = trimmed.slice(sep + 2);
    if (innerStr.endsWith('|')) innerStr = innerStr.slice(0, -1);

    if (type === 'DOCHEAD') {
      try {
        const head = JSON.parse(innerStr);
        curDoc = { docType: head.docType || '', uuid: String(head.uuid || ''), latest: new Map() };
        docMaps.push(curDoc);
      } catch {
        failedRecordCount++;
      }
      continue;
    }
    if (!curDoc) continue;

    const key = `${type}:${id}`;
    const prev = curDoc.latest.get(key);
    if (prev && prev.ticket > ticket) continue;

    if (!innerStr || innerStr === '""') {
      curDoc.latest.set(key, { ticket, type, id, deleted: true, data: null });
    } else {
      try {
        curDoc.latest.set(key, { ticket, type, id, deleted: false, data: JSON.parse(innerStr) });
      } catch {
        failedRecordCount++;
      }
    }
  }

  function materialize(latest) {
    const byType = {};
    for (const rec of latest.values()) {
      if (rec.deleted || !rec.data) continue;
      (byType[rec.type] = byType[rec.type] || []).push({ id: rec.id, ...rec.data });
    }
    return byType;
  }

  const footprints = new Map();
  let pcb = {};
  for (const d of docMaps) {
    if (d.docType === 'FOOTPRINT' && d.uuid) {
      footprints.set(d.uuid, materialize(d.latest));
    } else if (d.docType === 'PCB') {
      pcb = materialize(d.latest);
    }
  }
  return { pcb, footprints, failedRecordCount };
}

/**
 * Extract raw .epcb2 subdocument records and parse diagnostics for downstream routing-review geometry modeling.
 * Strictly read-only and 100% backward-compatible with analyzeEpcb2Geometry().
 */
function extractPcbRawPrimitives(epcb2Path) {
  const { pcb, footprints, failedRecordCount } = parseEpcb2Documents(epcb2Path);
  const polys = pcb.POLY || [];
  let boardBounds = null;
  for (const pl of polys) {
    if (pl.layerId === 11 && pl.path) {
      const bb = getPolyBBox(pl.path);
      if (bb) boardBounds = bb;
    }
  }
  return {
    epcb2Path,
    pcb,
    footprints,
    boardBounds,
    failedRecordCount,
  };
}

/**
 * Parse ONLY the active PCB subdocument inside an EasyEDA Pro V3 .epcb2 file
 * (falling back to the full file for minimal synthetic test fixtures without DOCHEAD).
 */
function parsePcbSubdocument(epcb2Path) {
  return parseEpcb2Documents(epcb2Path).pcb;
}

/**
 * Extract quantitative PCB geometry metrics directly from an on-disk .epcb2 file.
 * Single source of truth for both manifest and standalone audits!
 */
function analyzeEpcb2Geometry(epcb2Path, options = {}) {
  const { pcb: records, footprints } = parseEpcb2Documents(epcb2Path);
  const lines = records.LINE || [];
  const vias = records.VIA || [];
  const pours = records.POUR || [];
  const pouredList = records.POURED || [];
  const comps = records.COMPONENT || [];
  const attrs = records.ATTR || [];
  const polys = records.POLY || [];
  const standalonePads = records.PAD || [];
  const padNetRecords = records.PAD_NET || [];

  // Dangling POURED integrity check (catches REF_DANGLING before manufacturing!)
  const activePourIds = new Set(pours.map((p) => String(p.id)));
  const danglingPouredIds = [];
  for (const pr of pouredList) {
    let parentPourId = null;
    try {
      const arr = JSON.parse(pr.id);
      if (Array.isArray(arr) && arr[0] === 'POURED' && arr[1]) parentPourId = String(arr[1]);
    } catch {}
    if (!parentPourId || !activePourIds.has(parentPourId)) {
      danglingPouredIds.push(pr.id);
    }
  }

  // Board outline bounds (Layer 11 = BOARD_OUTLINE)
  let boardBounds = null;
  for (const pl of polys) {
    if (pl.layerId === 11 && pl.path) {
      const bb = getPolyBBox(pl.path);
      if (bb) boardBounds = bb;
    }
  }

  // Map component id -> designator & properties from ATTR records
  const compAttrs = {};
  for (const a of attrs) {
    if (!a.parentId) continue;
    compAttrs[a.parentId] = compAttrs[a.parentId] || {};
    if (a.key) compAttrs[a.parentId][a.key] = a.value;
  }

  const components = comps.map((c) => {
    const ca = compAttrs[c.id] || {};
    return {
      id: c.id,
      designator: ca.Designator || c.designator || '',
      supplierId: ca['Supplier Part'] || ca.supplierId || '',
      name: ca.Name || c.name || '',
      x: Number(c.x ?? 0),
      y: Number(c.y ?? 0),
      rotation: Number(c.angle ?? c.rotation ?? 0),
      layerId: c.layerId,
    };
  });

  // Copper tracks — ALL copper layers (1 Top, 2 Bottom, 15/16 inner, …). Restricting to L1/L2 left inner-layer
  // copper completely unaudited. (Layer 11 = board outline / 3 = silkscreen are not copper and stay excluded.)
  const tracks = lines
    .filter((l) => l.layerId != null && l.layerId !== 11 && l.layerId !== 3 && l.layerId !== 13 && l.layerId !== 14)
    .map((l) => ({
      id: l.id,
      net: l.netName || '',
      layer: l.layerId,
      x1: Number(l.startX),
      y1: Number(l.startY),
      x2: Number(l.endX),
      y2: Number(l.endY),
      width: Number(l.width),
      len: Math.hypot(Number(l.endX) - Number(l.startX), Number(l.endY) - Number(l.startY)),
    }));

  // Per-net trunk widths AND true absolute minimum width (never hiding narrow aux taps!)
  const widthsByNet = {};
  const maxWidthByNet = {};
  const allMinWidthByNet = {};
  const narrowAuxSegCountByNet = {};
  for (const t of tracks) {
    if (!t.net) continue;
    maxWidthByNet[t.net] = Math.max(maxWidthByNet[t.net] || 0, t.width);
    allMinWidthByNet[t.net] = allMinWidthByNet[t.net] == null ? t.width : Math.min(allMinWidthByNet[t.net], t.width);
    if (t.width < 28) narrowAuxSegCountByNet[t.net] = (narrowAuxSegCountByNet[t.net] || 0) + 1;
    (widthsByNet[t.net] = widthsByNet[t.net] || []).push(t);
  }
  const trunkMinWidthByNet = {};
  for (const [net, segs] of Object.entries(widthsByNet)) {
    const wideTrunks = segs.filter((s) => s.width >= 28 && s.len >= 25);
    const medTrunks = segs.filter((s) => s.width >= 18 && s.len >= 25);
    const longSegs = segs.filter((s) => s.len >= 65);
    const chosen = wideTrunks.length ? wideTrunks : (medTrunks.length ? medTrunks : (longSegs.length ? longSegs : segs));
    trunkMinWidthByNet[net] = Math.min(...chosen.map((s) => s.width));
  }

  // SW-to-FB minimum edge-to-edge Euclidean distance & high-impedance FB total length
  const swTracks = tracks.filter((t) => t.net === 'SW');
  const fbTracks = tracks.filter((t) => t.net === 'FB');
  const swTotalLenMil = Number(swTracks.reduce((a, b) => a + b.len, 0).toFixed(1));
  const fbTotalLenMil = fbTracks.length ? Number(fbTracks.reduce((a, b) => a + b.len, 0).toFixed(1)) : null;
  let minSwToFbMil = null;
  if (swTracks.length && fbTracks.length) {
    let best = Infinity;
    for (const a of swTracks) {
      for (const b of fbTracks) {
        const d = distSegToSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - (a.width + b.width) / 2;
        if (d < best) best = d;
      }
    }
    minSwToFbMil = Number(Math.max(0, best).toFixed(1));
  }

  // Real poured copper polygons from POURED records (parent id = pour id): the actual filled copper with
  // DRC clearance cutouts. Used for track↔pour / via↔pour distance; falls back to the POUR outline if absent.
  const pouredPolyByParent = new Map();
  for (const pr of pouredList) {
    let parentPourId = null;
    try {
      const arr = JSON.parse(pr.id);
      if (Array.isArray(arr) && arr[0] === 'POURED' && arr[1]) parentPourId = String(arr[1]);
    } catch {}
    if (!parentPourId || !pr.pourFill) continue;
    const polys = clr.pourFillPolys(pr.pourFill);
    if (!polys.length) continue;
    const cur = pouredPolyByParent.get(parentPourId) || [];
    cur.push(...polys);
    pouredPolyByParent.set(parentPourId, cur);
  }

  // Copper Pour geometry & per-net multi-layer current-sharing metadata
  const pourDetails = pours.map((p) => {
    const bb = getPolyBBox(p.path);
    const rings = clr.polyRings(p.path);
    const pouredPolys = pouredPolyByParent.get(String(p.id)) || null;
    const shortDimMil = bb ? Math.min(bb.widthMil, bb.heightMil) : 0;
    const areaSqMil = bb ? Number((bb.widthMil * bb.heightMil).toFixed(0)) : 0;
    const isFullPlane = Boolean(boardBounds && bb && bb.widthMil >= boardBounds.widthMil * 0.55 && bb.heightMil >= boardBounds.heightMil * 0.75);
    return {
      id: p.id,
      name: p.name || '',
      net: String(p.netName || ''),
      layerId: Number(p.layerId),
      order: Number(p.order ?? 0),
      bbox: bb,
      rings,
      pouredPolys,
      shortDimMil,
      areaSqMil,
      isFullPlane,
    };
  });

  const pourSummaryByNet = {};
  for (const pd of pourDetails) {
    if (!pd.net) continue;
    const cur = pourSummaryByNet[pd.net] || { layers: [], count: 0, regions: [], minShortDimMil: Infinity, maxShortDimMil: 0 };
    if (!cur.layers.includes(pd.layerId)) cur.layers.push(pd.layerId);
    cur.count += 1;
    cur.regions.push({ layerId: pd.layerId, name: pd.name, shortDimMil: pd.shortDimMil, bbox: pd.bbox });
    if (pd.shortDimMil > 0) {
      cur.minShortDimMil = Math.min(cur.minShortDimMil, pd.shortDimMil);
      cur.maxShortDimMil = Math.max(cur.maxShortDimMil, pd.shortDimMil);
    }
    pourSummaryByNet[pd.net] = cur;
  }
  for (const cur of Object.values(pourSummaryByNet)) {
    if (!Number.isFinite(cur.minShortDimMil)) cur.minShortDimMil = 0;
  }

  const bottomGndPours = pourDetails.filter((p) => p.layerId === 2 && ['GND', 'PGND'].includes(p.net.toUpperCase()));
  const topPowerPours = pourDetails.filter((p) => p.layerId === 1);
  const innerGndPours = pourDetails.filter((p) => (p.layerId === 15 || p.layerId === 16) && ['GND', 'PGND'].includes(p.net.toUpperCase()));
  const innerPowerPours = pourDetails.filter((p) => (p.layerId === 15 || p.layerId === 16) && !['GND', 'PGND'].includes(p.net.toUpperCase()));
  const detectedLayerCount = (innerGndPours.length > 0 || innerPowerPours.length > 0) ? 4 : 2;
  const bottomNonGndTracks = tracks.filter((t) => t.layer === 2 && !['GND', 'PGND'].includes(String(t.net || '').toUpperCase())).length;

  // Vias using REAL EasyEDA Pro .epcb2 fields (centerX, centerY, viaDiameter, holeDiameter, netName)
  const parsedVias = vias.map((v) => ({
    id: v.id,
    net: String(v.netName || ''),
    x: Number(v.centerX ?? v.x ?? 0),
    y: Number(v.centerY ?? v.y ?? 0),
    dia: Number(v.viaDiameter ?? v.outerDiameter ?? 24),
    drill: Number(v.holeDiameter ?? v.drill ?? 12),
  }));
  const viaCountByNet = {};
  for (const v of parsedVias) {
    if (!v.net) continue;
    viaCountByNet[v.net] = (viaCountByNet[v.net] || 0) + 1;
  }
  const gndVias = parsedVias.filter((v) => ['GND', 'PGND'].includes(v.net.toUpperCase()));
  // Single-source-of-truth interior thermal/return GND vias (excludes perimeter via fence within 105mil of board edge!)
  const interiorGndVias = boardBounds
    ? gndVias.filter((v) =>
        v.x > boardBounds.x0 + 105 && v.x < boardBounds.x1 - 105 &&
        v.y > boardBounds.y0 + 105 && v.y < boardBounds.y1 - 105)
    : gndVias;
  const powerNetVias = parsedVias.filter((v) => ['VBUS', 'SW', 'Q2_S', 'VIN', 'VOUT'].includes(v.net.toUpperCase()));

  // Standalone PCB pads (test points, mounting holes, fiducials)
  const parsedStandalonePads = standalonePads
    .filter((pd) => pd.netName)
    .map((pd) => {
      const def = pd.defaultPad || {};
      const w = Number(def.width ?? (Array.isArray(pd.size) ? pd.size[0] : 30));
      const h = Number(def.height ?? (Array.isArray(pd.size) ? pd.size[1] : 30));
      return {
        net: String(pd.netName),
        layer: Number(pd.layerId ?? 1),
        x: Number(pd.centerX ?? pd.x ?? 0),
        y: Number(pd.centerY ?? pd.y ?? 0),
        r: Math.max(w, h) / 2,
      };
    });

  // Embedded FOOTPRINT component pads transformed into world PCB coordinates + mapped via PAD_NET
  const padNetByCompPadId = new Map();
  const padNetByCompPadNum = new Map();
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

  const componentPads = [];
  for (const c of comps) {
    const ca = compAttrs[c.id] || {};
    const fpUuid = String(ca.Footprint || c.footprintId || '').trim();
    if (!fpUuid) continue;
    const fpDoc = footprints.get(fpUuid);
    if (!fpDoc || !Array.isArray(fpDoc.PAD) || !fpDoc.PAD.length) continue;
    const ref = ca.Designator || c.designator || c.id;
    const cx = Number(c.x ?? 0);
    const cy = Number(c.y ?? 0);
    const cAngle = Number(c.angle ?? c.rotation ?? 0);
    const isBottom = Number(c.layerId ?? 1) === 2;
    const rad = (cAngle * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);

    for (const p of fpDoc.PAD) {
      const num = String(p.num ?? '');
      const net = padNetByCompPadId.get(`${c.id}:${p.id}`) || padNetByCompPadNum.get(`${c.id}:${num}`) || '';
      const def = p.defaultPad || {};
      const w = Number(def.width ?? (Array.isArray(p.size) ? p.size[0] : 24));
      const h = Number(def.height ?? (Array.isArray(p.size) ? p.size[1] : 24));
      if (!(w > 0) || !(h > 0)) continue;
      const lx = (isBottom ? -1 : 1) * Number(p.centerX ?? p.x ?? 0);
      const ly = Number(p.centerY ?? p.y ?? 0);
      const wx = cx + lx * cosA - ly * sinA;
      const wy = cy + lx * sinA + ly * cosA;
      const rawLayer = Number(p.layerId ?? 1);
      const layer = rawLayer === 12 ? 12 : (isBottom ? (rawLayer === 1 ? 2 : 1) : rawLayer);
      const padAngle = (cAngle + Number(p.padAngle ?? 0)) % 360;
      componentPads.push({
        compId: c.id,
        ref,
        num,
        padId: p.id,
        net,
        layer,
        plated: p.plated !== false,
        x: wx,
        y: wy,
        w,
        h,
        angle: padAngle,
        shape: String(def.padType || 'RECT').toUpperCase(),
      });
    }
  }

  // Measure ALL real inter-net clearances with exact (unrounded) distances.
  // Coverage: track↔track / track↔via / via↔via / track↔pad / via↔pad / pad↔pad / track↔pour / via↔pour / pour↔pour,
  // over EVERY copper layer a LINE/VIA/POUR actually lives on (not just L1/L2), through-hole (layer 12) touching all.
  // HV statistics are compared on the UNROUNDED value (22.96mil must NOT read as 23.0mil PASS).
  const hvNetList = options.hvNets || DEFAULT_HV_NETS;
  const hvNetSet = new Set(hvNetList.map((s) => String(s).toUpperCase()));
  const allNetTracks = tracks.filter((t) => t.net);
  let minTrackToTrackAllMil = null;
  let minTrackToTrackPair = null;
  let minHvClearanceMil = null; // rounded (1 decimal) for display
  let minHvClearanceRawMil = null; // exact unrounded value used for threshold decisions
  let minHvClearanceDetail = null;
  let minTrackToViaMil = null;
  let minViaToViaMil = null;
  let minTrackToCompPadMil = null;
  let minTrackToCompPadPair = null;
  let minTrackToSameCompPadMil = null;
  let minCompPadToCompPadMil = null;
  let minCompPadToCompPadPair = null;
  let minPourToPourSameLayerMil = null;
  let minPourToPourPair = null;
  let minTrackToPourMil = null;
  let minViaToPadMil = null;
  let minViaToPourMil = null;
  let hvPairCount = 0; // number of HV-object pairs actually measured (0 => HV data missing)

  const updateHvMin = (d, detail) => {
    const raw = Math.max(0, Number(d));
    if (!Number.isFinite(raw)) return;
    hvPairCount++;
    if (minHvClearanceRawMil == null || raw < minHvClearanceRawMil) {
      minHvClearanceRawMil = raw;
      minHvClearanceMil = Number(raw.toFixed(1));
      minHvClearanceDetail = detail;
    }
  };

  // Same-component pin-pitch exemption: ONLY inside the local escape zone of the pad. A long track that merely
  // touches a same-net pad of a component must NOT be exempt from that component's other (foreign-net) pads —
  // once it leaves the escape zone the strict HV clearance applies again.
  const ESCAPE_ZONE_MIL = clr.ESCAPE_ZONE_MIL;

  // Build the clearance-object lists once (used by every pair kind below).
  const clrTracks = allNetTracks.map((t) => ({ kind: 'track', net: t.net, layer: t.layer, x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, width: t.width, refObj: t }));
  const clrVias = parsedVias.filter((v) => v.net).map((v) => ({ kind: 'via', net: v.net, layer: 12, x: v.x, y: v.y, dia: v.dia, refObj: v }));
  const clrPads = componentPads.filter((p) => p.net).map((p) => ({ ...p, kind: 'pad' }));
  const clrPours = pourDetails.filter((p) => p.net && p.bbox && p.bbox.widthMil > 0 && p.bbox.heightMil > 0).map((p) => ({ kind: 'pour', net: p.net, layerId: p.layerId, bbox: p.bbox, rings: p.rings, pouredPolys: p.pouredPolys, name: p.name, refObj: p }));

  const describe = (o) => (o.kind === 'track' ? `走线 ${o.net}(L${o.layer})`
    : o.kind === 'via' ? `过孔 ${o.net}`
    : o.kind === 'pad' ? `器件焊盘 ${o.ref}.${o.num}(${o.net})`
    : `铺铜 ${o.name || o.net}(L${o.layerId})`);

  // A track is "in the local escape zone" of a same-net pad when one of its endpoints sits on that pad's body
  // (≤ ESCAPE_ZONE_MIL) — only then is the same-component foreign-net pitch exempt for that pad.
  const trackTouchPad = (t, pad) => {
    if (t.net !== pad.net) return false;
    const d = clr.distSegToPad(t.x1, t.y1, t.x2, t.y2, 0, pad);
    return d <= ESCAPE_ZONE_MIL;
  };

  // ---- 1) track ↔ track (same copper layer) ----
  for (let i = 0; i < allNetTracks.length; i++) {
    const a = allNetTracks[i];
    for (let j = i + 1; j < allNetTracks.length; j++) {
      const b = allNetTracks[j];
      if (a.net === b.net || a.layer !== b.layer) continue;
      const raw = clr.pairDistance({ kind: 'track', x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, width: a.width, layer: a.layer }, { kind: 'track', x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2, width: b.width, layer: b.layer });
      const rawVal = raw == null ? null : raw;
      if (rawVal == null) continue;
      if (minTrackToTrackAllMil == null || rawVal < minTrackToTrackAllMil) {
        minTrackToTrackAllMil = rawVal;
        minTrackToTrackPair = `${a.net}↔${b.net}(L${a.layer})`;
      }
      if (isHvClearancePair(a.net, b.net, hvNetList)) {
        updateHvMin(rawVal, `走线 ${a.net}↔${b.net}(L${a.layer})`);
      }
    }
  }

  // ---- 2) track ↔ via ----
  for (const a of allNetTracks) {
    for (const v of parsedVias) {
      if (!v.net || v.net === a.net) continue;
      const raw = clr.pairDistance({ kind: 'track', x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, width: a.width, layer: a.layer }, { kind: 'via', x: v.x, y: v.y, dia: v.dia, layer: 12 });
      if (raw == null) continue;
      if (minTrackToViaMil == null || raw < minTrackToViaMil) minTrackToViaMil = raw;
      if (isHvClearancePair(a.net, v.net, hvNetList)) updateHvMin(raw, `走线 ${a.net}↔过孔 ${v.net}`);
    }
  }

  // Escape-zone map: for each track, per component, the SAME-NET pads its endpoint actually escapes from
  // (the pin's local escape zone only — the rest of the track keeps the strict hostile-net clearance).
  const escapePadsByTrack = new Map();
  for (const a of allNetTracks) {
    const byComp = new Map();
    for (const cp of componentPads) {
      if (!cp.net || cp.net !== a.net) continue;
      if (cp.layer !== 12 && cp.layer !== a.layer) continue;
      const d1 = clr.distPointToPad(a.x1, a.y1, 0, cp);
      const d2 = clr.distPointToPad(a.x2, a.y2, 0, cp);
      if (d1 > ESCAPE_ZONE_MIL && d2 > ESCAPE_ZONE_MIL) continue;
      if (!byComp.has(cp.compId)) byComp.set(cp.compId, []);
      byComp.get(cp.compId).push(cp);
    }
    escapePadsByTrack.set(a, byComp);
  }

  // ---- 3) track ↔ pad (component + standalone) ----
  for (const a of allNetTracks) {
    const escapeByComp = escapePadsByTrack.get(a) || new Map();
    for (const pd of parsedStandalonePads) {
      if (pd.net === a.net) continue;
      if (pd.layer !== 12 && pd.layer !== a.layer) continue;
      // distance from the track segment to the round pad: use pointToSeg - r - width/2 for an accurate value
      const d = Math.max(0, clr.pointToSeg(pd.x, pd.y, a.x1, a.y1, a.x2, a.y2) - a.width / 2 - pd.r);
      if (isHvClearancePair(a.net, pd.net, hvNetList)) updateHvMin(d, `走线 ${a.net}↔焊盘 ${pd.net}`);
    }
    for (const cp of componentPads) {
      if (!cp.net || cp.net === a.net) continue;
      if (cp.layer !== 12 && cp.layer !== a.layer) continue;
      const raw = clr.distSegToPad(a.x1, a.y1, a.x2, a.y2, a.width, cp);
      // Same-component exemption: ONLY for the local pin-escape part of a track that starts/ends on a
      // same-net pad of that component (≤ ESCAPE_ZONE_MIL from the pad body). Once the track leaves that
      // local escape zone, the strict clearance against the component's other (foreign-net) pads applies
      // again — a long track cannot hide behind the component's package-pitch exemption.
      const escapePads = escapeByComp.get(cp.compId);
      if (escapePads && escapePads.length) {
        if (minTrackToSameCompPadMil == null || raw < minTrackToSameCompPadMil) minTrackToSameCompPadMil = raw;
        const strictRaw = clr.clearanceOutsideEscape({ x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, width: a.width }, cp, escapePads);
        if (strictRaw == null) continue; // the whole track stays inside the local escape zone(s)
        if (minTrackToCompPadMil == null || strictRaw < minTrackToCompPadMil) {
          minTrackToCompPadMil = strictRaw;
          minTrackToCompPadPair = `${a.net}(L${a.layer})↔${cp.ref}.${cp.num}(${cp.net})`;
        }
        if (isHvClearancePair(a.net, cp.net, hvNetList)) {
          updateHvMin(strictRaw, `走线 ${a.net}↔器件焊盘 ${cp.ref}.${cp.num}(${cp.net})`);
        }
        continue;
      }
      if (minTrackToCompPadMil == null || raw < minTrackToCompPadMil) {
        minTrackToCompPadMil = raw;
        minTrackToCompPadPair = `${a.net}(L${a.layer})↔${cp.ref}.${cp.num}(${cp.net})`;
      }
      if (isHvClearancePair(a.net, cp.net, hvNetList)) {
        updateHvMin(raw, `走线 ${a.net}↔器件焊盘 ${cp.ref}.${cp.num}(${cp.net})`);
      }
    }
  }

  // ---- 4) pad ↔ pad (cross-component) ----
  const netComponentPads = componentPads.filter((p) => p.net);
  for (let i = 0; i < netComponentPads.length; i++) {
    const a = netComponentPads[i];
    for (let j = i + 1; j < netComponentPads.length; j++) {
      const b = netComponentPads[j];
      if (a.compId === b.compId || a.net === b.net) continue;
      if (a.layer !== 12 && b.layer !== 12 && a.layer !== b.layer) continue;
      const d = clr.distPadToPad(a, b);
      if (minCompPadToCompPadMil == null || d < minCompPadToCompPadMil) {
        minCompPadToCompPadMil = d;
        minCompPadToCompPadPair = `${a.ref}.${a.num}(${a.net})↔${b.ref}.${b.num}(${b.net})`;
      }
      if (isHvClearancePair(a.net, b.net, hvNetList)) {
        updateHvMin(d, `器件焊盘 ${a.ref}.${a.num}(${a.net})↔${b.ref}.${b.num}(${b.net})`);
      }
    }
  }

  // ---- 5) via ↔ via ----
  for (let i = 0; i < parsedVias.length; i++) {
    const a = parsedVias[i];
    if (!a.net) continue;
    for (let j = i + 1; j < parsedVias.length; j++) {
      const b = parsedVias[j];
      if (!b.net || a.net === b.net) continue;
      const d = Math.max(0, Math.hypot(a.x - b.x, a.y - b.y) - (a.dia + b.dia) / 2);
      if (minViaToViaMil == null || d < minViaToViaMil) minViaToViaMil = d;
      if (isHvClearancePair(a.net, b.net, hvNetList)) updateHvMin(d, `过孔 ${a.net}↔${b.net}`);
    }
  }

  // ---- 6) via ↔ pad (component pads + standalone) ----
  for (const v of parsedVias) {
    if (!v.net) continue;
    for (const cp of componentPads) {
      if (!cp.net || cp.net === v.net) continue;
      // a via is through-hole: it touches every copper layer a pad is on
      const d = clr.distPointToPad(v.x, v.y, v.dia / 2, cp);
      if (minViaToPadMil == null || d < minViaToPadMil) minViaToPadMil = d;
      if (isHvClearancePair(v.net, cp.net, hvNetList)) {
        updateHvMin(d, `过孔 ${v.net}↔器件焊盘 ${cp.ref}.${cp.num}(${cp.net})`);
      }
    }
    for (const pd of parsedStandalonePads) {
      if (pd.net === v.net) continue;
      const d = clr.distPointToPad(v.x, v.y, v.dia / 2, { net: pd.net, layer: pd.layer, x: pd.x, y: pd.y, w: pd.r * 2, h: pd.r * 2, angle: 0, shape: 'ELLIPSE' });
      if (isHvClearancePair(v.net, pd.net, hvNetList)) updateHvMin(d, `过孔 ${v.net}↔焊盘 ${pd.net}`);
    }
  }

  // ---- 7) pour ↔ pour (same layer, non-nested) ----
  for (let i = 0; i < pourDetails.length; i++) {
    const a = pourDetails[i];
    if (!a.bbox || !a.net) continue;
    for (let j = i + 1; j < pourDetails.length; j++) {
      const b = pourDetails[j];
      if (!b.bbox || !b.net || a.net === b.net || a.layerId !== b.layerId) continue;
      // Skip nested background pour (full-board GND/PGND contains a higher-priority island)
      const aContainsB = a.bbox.x0 <= b.bbox.x0 && a.bbox.x1 >= b.bbox.x1 && a.bbox.y0 <= b.bbox.y0 && a.bbox.y1 >= b.bbox.y1;
      const bContainsA = b.bbox.x0 <= a.bbox.x0 && b.bbox.x1 >= a.bbox.x1 && b.bbox.y0 <= a.bbox.y0 && b.bbox.y1 >= a.bbox.y1;
      if (aContainsB || bContainsA) continue;
      const g = clr.pairDistance(
        { kind: 'pour', layerId: a.layerId, bbox: a.bbox, rings: a.rings, pouredPolys: a.pouredPolys },
        { kind: 'pour', layerId: b.layerId, bbox: b.bbox, rings: b.rings, pouredPolys: b.pouredPolys },
      );
      if (g == null) continue;
      if (minPourToPourSameLayerMil == null || g < minPourToPourSameLayerMil) {
        minPourToPourSameLayerMil = g;
        minPourToPourPair = `${a.name || a.net}↔${b.name || b.net}(L${a.layerId})`;
      }
      if (isHvClearancePair(a.net, b.net, hvNetList)) {
        updateHvMin(g, `铺铜 ${a.name || a.net}↔${b.name || b.net}(L${a.layerId})`);
      }
    }
  }

  // ---- 8) track ↔ pour ----
  for (const t of allNetTracks) {
    for (const p of clrPours) {
      if (p.net === t.net) continue;
      if (p.layerId !== t.layer) continue;
      const d = clr.pairDistance(
        { kind: 'track', layer: t.layer, x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, width: t.width },
        { kind: 'pour', layerId: p.layerId, bbox: p.bbox, rings: p.rings, pouredPolys: p.pouredPolys },
      );
      if (d == null) continue;
      if (minTrackToPourMil == null || d < minTrackToPourMil) minTrackToPourMil = d;
      if (isHvClearancePair(t.net, p.net, hvNetList)) updateHvMin(d, `走线 ${t.net}(L${t.layer})↔铺铜 ${p.name || p.net}`);
    }
  }

  // ---- 9) via ↔ pour (via is through-hole → any pour layer) ----
  for (const v of parsedVias) {
    if (!v.net) continue;
    for (const p of clrPours) {
      if (p.net === v.net) continue;
      const d = clr.pairDistance(
        { kind: 'via', x: v.x, y: v.y, dia: v.dia },
        { kind: 'pour', layerId: p.layerId, bbox: p.bbox, rings: p.rings, pouredPolys: p.pouredPolys },
      );
      if (d == null) continue;
      if (minViaToPourMil == null || d < minViaToPourMil) minViaToPourMil = d;
      if (isHvClearancePair(v.net, p.net, hvNetList)) updateHvMin(d, `过孔 ${v.net}↔铺铜 ${p.name || p.net}`);
    }
  }

  // Build pad-cluster bounding boxes per component (fallback DFM-01 body overlap check for standalone .eprj3 audits!)
  const pads = standalonePads;
  const padsByParent = new Map();
  for (const pd of pads) {
    const pid = pd.parentId || (pd.groupId ? String(pd.groupId) : '');
    if (!pid) continue;
    if (!padsByParent.has(pid)) padsByParent.set(pid, []);
    padsByParent.get(pid).push(pd);
  }
  const padBBoxes = {};
  for (const c of components) {
    if (!c.designator) continue;
    const cPads = padsByParent.get(c.id) || [];
    if (!cPads.length) continue;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pd of cPads) {
      const px = Number(pd.centerX ?? pd.x ?? 0), py = Number(pd.centerY ?? pd.y ?? 0);
      const sz = Array.isArray(pd.size) ? pd.size : [pd.defaultPad?.width || 30, pd.defaultPad?.height || 30];
      const hw = (Number(sz[0]) || 30) / 2 + 8;
      const hh = (Number(sz[1]) || 30) / 2 + 8;
      minX = Math.min(minX, px - hw);
      minY = Math.min(minY, py - hh);
      maxX = Math.max(maxX, px + hw);
      maxY = Math.max(maxY, py + hh);
    }
    if (Number.isFinite(minX)) {
      padBBoxes[c.designator] = {
        minX: Number(minX.toFixed(1)),
        minY: Number(minY.toFixed(1)),
        maxX: Number(maxX.toFixed(1)),
        maxY: Number(maxY.toFixed(1)),
      };
    }
  }
  const padEntries = Object.entries(padBBoxes);
  const padCollisions = [];
  const padTightPairs = [];
  let minPadGapMil = null;
  for (let i = 0; i < padEntries.length; i++) {
    for (let j = i + 1; j < padEntries.length; j++) {
      const [ra, ba] = padEntries[i];
      const [rb, bb] = padEntries[j];
      const dx = Math.max(0, Math.max(ba.minX - bb.maxX, bb.minX - ba.maxX));
      const dy = Math.max(0, Math.max(ba.minY - bb.maxY, bb.minY - ba.maxY));
      const gap = (dx === 0 && dy === 0)
        ? -Number(Math.min(Math.min(ba.maxX, bb.maxX) - Math.max(ba.minX, bb.minX), Math.min(ba.maxY, bb.maxY) - Math.max(ba.minY, bb.minY)).toFixed(1))
        : Number(Math.hypot(dx, dy).toFixed(1));
      if (minPadGapMil == null || gap < minPadGapMil) minPadGapMil = gap;
      if (gap < 0) padCollisions.push({ a: ra, b: rb, overlapMil: Number((-gap).toFixed(1)) });
      else if (gap < 35) padTightPairs.push({ a: ra, b: rb, gapMil: gap });
    }
  }
  const padBodyClearanceVerification = padEntries.length > 1
    ? {
        checkedComponents: padEntries.length,
        collisionCount: padCollisions.length,
        minComponentGapMil: minPadGapMil,
        bodyCollisions: padCollisions,
        tightBodyPairs: padTightPairs,
      }
    : null;

  // ---- 10) Exact-geometry dangling / isolated via detection ----
  // Strictly separates IEEE-754 floating-point epsilon (<= 1e-4 mil -> CONNECTED)
  // from real physical air gaps:
  //   1e-4 < gap <= 0.25 mil -> UNKNOWN (ambiguous boundary, never assumed connected)
  //   gap > 0.25 mil         -> DANGLING (confirmed isolated, e.g. 0.5 mil or 1.5 mil)
  const VIA_FLOAT_EPS_MIL = 1e-4;
  const VIA_UNKNOWN_BAND_MIL = 0.25;
  const danglingVias = [];
  const ambiguousVias = [];
  for (const v of parsedVias) {
    if (!v.net) {
      danglingVias.push({ x: Number(v.x.toFixed(1)), y: Number(v.y.toFixed(1)), net: '', status: 'DANGLING', minGapMil: null, reason: 'EMPTY_NET_VIA' });
      continue;
    }
    const vr = (v.dia || 24) / 2;
    let minGap = Infinity;

    for (const t of allNetTracks) {
      if (t.net !== v.net) continue;
      const gap = Math.max(0, distPtToSeg(v.x, v.y, t.x1, t.y1, t.x2, t.y2) - vr - (t.width || 10) / 2);
      if (gap < minGap) minGap = gap;
    }
    if (minGap > VIA_FLOAT_EPS_MIL) {
      for (const p of clrPours) {
        if (p.net !== v.net) continue;
        const d = clr.pairDistance(
          { kind: 'via', x: v.x, y: v.y, dia: v.dia },
          { kind: 'pour', layerId: p.layerId, bbox: p.bbox, rings: p.rings, pouredPolys: p.pouredPolys }
        );
        if (d != null && d < minGap) minGap = d;
      }
    }
    if (minGap > VIA_FLOAT_EPS_MIL) {
      for (const cp of componentPads) {
        if (cp.net !== v.net) continue;
        const d = clr.distPointToPad(v.x, v.y, vr, cp);
        if (d != null && d < minGap) minGap = d;
      }
      for (const pd of parsedStandalonePads) {
        if (pd.net !== v.net) continue;
        const d = Math.max(0, Math.hypot(v.x - pd.x, v.y - pd.y) - vr - (pd.r || 15));
        if (d < minGap) minGap = d;
      }
    }

    if (minGap <= VIA_FLOAT_EPS_MIL) continue;
    const roundedGap = Number.isFinite(minGap) ? Number(minGap.toFixed(4)) : null;
    if (minGap <= VIA_UNKNOWN_BAND_MIL) {
      ambiguousVias.push({ x: Number(v.x.toFixed(1)), y: Number(v.y.toFixed(1)), net: v.net, status: 'UNKNOWN', minGapMil: roundedGap, reason: 'BOUNDARY_GAP_REQUIRES_VERIFICATION' });
    } else {
      danglingVias.push({ x: Number(v.x.toFixed(1)), y: Number(v.y.toFixed(1)), net: v.net, status: 'DANGLING', minGapMil: roundedGap, reason: 'ISOLATED_VIA_NO_COPPER_CONTACT' });
    }
  }

  // Deduplicated expected PTH (plated through-hole) count: vias + electrical plated through-hole pads.
  // Excludes unplated mechanical holes so Gerber PTH completeness check has zero false positives.
  const pthCoordKeys = new Set();
  const pthKey = (x, y) => `${Math.round(Number(x || 0) / 2)},${Math.round(Number(y || 0) / 2)}`;
  for (const v of parsedVias) pthCoordKeys.add(pthKey(v.x, v.y));
  const platedThPads = componentPads.filter((p) => p.layer === 12 && p.plated !== false && Boolean(p.net));
  for (const p of platedThPads) pthCoordKeys.add(pthKey(p.x, p.y));
  const standalonePthPads = parsedStandalonePads.filter((p) => p.layer === 12 && Boolean(p.net));
  for (const p of standalonePthPads) pthCoordKeys.add(pthKey(p.x, p.y));

  const routingQuality = analyzeRoutingAngles(tracks);

  return {
    epcb2Path,
    boardBounds,
    componentCount: components.length,
    components,
    trackCount: tracks.length,
    viaCount: parsedVias.length,
    throughHolePadCount: platedThPads.length + standalonePthPads.length,
    expectedPthHoleCount: pthCoordKeys.size,
    danglingViaCount: danglingVias.length,
    danglingVias,
    ambiguousViaCount: ambiguousVias.length,
    ambiguousVias,
    gndViaCount: gndVias.length,
    interiorGndViaCount: interiorGndVias.length,
    powerNetViaCount: powerNetVias.length,
    viaCountByNet,
    pourCount: pours.length,
    pouredCount: pouredList.length,
    danglingPouredCount: danglingPouredIds.length,
    danglingPouredIds,
    pourSummaryByNet,
    topPowerPourCount: topPowerPours.length,
    innerGndPourCount: innerGndPours.length,
    innerPowerPourCount: innerPowerPours.length,
    detectedLayerCount,
    hasSolidBottomGndPour: bottomGndPours.length > 0,
    bottomNonGndTracks,
    swTotalLenMil,
    fbTotalLenMil,
    minSwToFbMil,
    minTrackToTrackClearanceMil: minTrackToTrackAllMil == null ? null : Number(minTrackToTrackAllMil.toFixed(1)),
    minTrackToTrackPair,
    minTrackToViaMil: minTrackToViaMil == null ? null : Number(minTrackToViaMil.toFixed(1)),
    minViaToViaMil: minViaToViaMil == null ? null : Number(minViaToViaMil.toFixed(1)),
    componentPadCount: componentPads.length,
    minTrackToCompPadMil: minTrackToCompPadMil == null ? null : Number(minTrackToCompPadMil.toFixed(1)),
    minTrackToCompPadPair,
    minTrackToSameCompPadMil: minTrackToSameCompPadMil == null ? null : Number(minTrackToSameCompPadMil.toFixed(1)),
    minCompPadToCompPadMil: minCompPadToCompPadMil == null ? null : Number(minCompPadToCompPadMil.toFixed(1)),
    minCompPadToCompPadPair,
    minPourToPourSameLayerMil: minPourToPourSameLayerMil == null ? null : Number(minPourToPourSameLayerMil.toFixed(1)),
    minPourToPourPair,
    // Exact (unrounded) clearance values — the audit compares these against the threshold; the Mil fields are
    // presentation rounding only (22.96 must never PASS as 23.0).
    minHvClearanceMil,
    minHvClearanceRawMil,
    minHvClearanceDetail,
    hvPairCount,
    minTrackToPourMil: minTrackToPourMil == null ? null : Number(minTrackToPourMil.toFixed(1)),
    minViaToPadMil: minViaToPadMil == null ? null : Number(minViaToPadMil.toFixed(1)),
    minViaToPourMil: minViaToPourMil == null ? null : Number(minViaToPourMil.toFixed(1)),
    measuredLayerIds: Array.from(new Set(allNetTracks.map((t) => t.layer))).sort((a, b) => a - b),
    trunkMinWidthByNet,
    allMinWidthByNet,
    narrowAuxSegCountByNet,
    maxWidthByNet,
    padBodyClearanceVerification,
    routingQuality,
  };
}

/**
 * Infer electrical stress ratings from LCSC attributes/descriptions for ANY third-party .eprj3 component.
 */
function inferPartRatingsFromAttrs(designator, attrs) {
  const sid = String(attrs['Supplier Part'] || attrs.supplierId || '').trim();
  const name = String(attrs['Manufacturer Part'] || attrs.Name || '').trim();
  const fp = String(attrs['Supplier Footprint'] || attrs.Footprint || '').trim();
  const desc = [
    attrs.Value,
    attrs.Name,
    attrs['LCSC Part Name'],
    attrs.Description,
    attrs['Voltage Rating'],
    attrs['Temperature Coefficient'],
    attrs['Manufacturer Part'],
  ].filter(Boolean).join(' ');

  // 1. Exact match (or prefix before _Cxxxx suffix) against curated catalog first (richest ratings)
  const catalogList = Object.values(VERIFIED_CATALOG);
  const catHit = catalogList.find(
    (c) => (sid && c.supplierId === sid) || (name && (c.name === name || c.name.startsWith(`${name}_`)))
  );
  if (catHit) {
    return {
      category: catHit.category,
      ratings: { ...catHit.ratings },
      footprint: fp || catHit.footprint,
      supplierId: sid || catHit.supplierId || '',
    };
  }

  // 2. Regex inference for arbitrary external/third-party LCSC components
  const ref = String(designator || '').toUpperCase();
  const ratings = {};
  let category = 'other';

  if (ref.startsWith('F') || /PPTC|FUSE|保险丝/i.test(desc)) {
    category = 'fuse';
    const vm = desc.match(/(\d+(?:\.\d+)?)\s*V\b/i);
    if (vm) ratings.vMaxV = Number(vm[1]);
  } else if (/TVS|SMBJ|SMAJ|SMCJ|PESD/i.test(desc)) {
    category = 'tvs';
    const tvsM = desc.match(/SM[ABC]J(\d+(?:\.\d+)?)/i);
    if (tvsM) {
      ratings.vrwmV = Number(tvsM[1]);
      ratings.vcMaxV = Number((ratings.vrwmV * 1.62).toFixed(1));
    }
  } else if (ref.startsWith('L') || /uH|µH|电感/i.test(desc)) {
    category = 'inductor';
    const uhM = desc.match(/(\d+(?:\.\d+)?)\s*[uµ]H/i);
    if (uhM) ratings.inductanceUH = Number(uhM[1]);
    const aM = desc.match(/(?:Isat|饱和|电流)[^\d]*(\d+(?:\.\d+)?)\s*A/i) || desc.match(/(\d+(?:\.\d+)?)\s*A\b/);
    if (aM) ratings.iSatA = Number(aM[1]);
  } else if (ref.startsWith('C')) {
    category = 'capacitor';
    const ufM = desc.match(/(\d+(?:\.\d+)?)\s*[uµ]F/i);
    const nfM = desc.match(/(\d+(?:\.\d+)?)\s*nF/i);
    if (ufM) ratings.capUF = Number(ufM[1]);
    else if (nfM) ratings.capUF = Number(nfM[1]) / 1000;
    const vM = desc.match(/(\d+(?:\.\d+)?)\s*V\b/i);
    if (vM) ratings.voltageV = Number(vM[1]);
    const dielM = desc.match(/\b(C0G|NP0|X7R|X5R|Y5V)\b/i);
    if (dielM) ratings.dielectric = dielM[1].toUpperCase();
    const pkgM = (fp + ' ' + desc).match(/\b(0402|0603|0805|1206|1210)\b/);
    if (pkgM) ratings.pkg = pkgM[1];
    ratings.type = /电解|铝电解|ELECTROLYTIC|CAP-TH/i.test(fp + ' ' + desc) ? 'ELECTROLYTIC' : 'MLCC';
  } else if (ref.startsWith('R')) {
    category = 'resistor';
    const kM = desc.match(/(\d+(?:\.\d+)?)\s*k[ΩR]?/i);
    const rM = desc.match(/(\d+(?:\.\d+)?)\s*[ΩR]\b/i);
    if (kM) ratings.ohms = Number(kM[1]) * 1000;
    else if (rM) ratings.ohms = Number(rM[1]);
  } else if (ref.startsWith('D')) {
    category = /SS\d|肖特基|SCHOTTKY/i.test(desc) ? 'schottky' : 'diode';
  } else if (ref.startsWith('U')) {
    category = 'ic';
  } else if (ref.startsWith('J')) {
    category = 'connector';
  }

  return { category, ratings, footprint: fp };
}

/**
 * Extract full BOM parts (Designator, LCSC C-ID, Footprint, Inferred Ratings) directly from ANY
 * standalone .eprj3 project's .esch2 + .epcb2 files so `audit --eprj3` runs ALL 16 rules!
 */
function extractProjectParts(eprj3Path) {
  if (!eprj3Path || !fs.existsSync(eprj3Path)) return [];
  const files = locateProjectFiles(eprj3Path);
  const byRef = new Map();

  function ingestFile(docPath, isPcb) {
    const records = parseV3LogDocument(docPath);
    const comps = records.COMPONENT || [];
    const attrs = records.ATTR || [];
    const metas = records.META_LIST || [];

    // Index embedded device META blocks by symbol name & title (real EasyEDA Pro V3 .esch2/.epcb2 format!)
    const metaBySymbol = new Map();
    const metaByTitle = new Map();
    for (const m of metas) {
      const ma = m.attributes || {};
      if (m.title) metaByTitle.set(String(m.title), ma);
      if (ma.SymbolName) {
        try {
          const sn = JSON.parse(ma.SymbolName);
          if (sn && sn.name) metaBySymbol.set(String(sn.name), ma);
        } catch {}
      }
      if (ma.FootprintName) {
        try {
          const fn = JSON.parse(ma.FootprintName);
          if (fn && fn.name) metaBySymbol.set(String(fn.name), ma);
        } catch {}
      }
    }

    const attrByParent = {};
    for (const a of attrs) {
      if (!a.parentId || !a.key || a.value == null) continue;
      attrByParent[a.parentId] = attrByParent[a.parentId] || {};
      attrByParent[a.parentId][a.key] = a.value;
    }

    for (const c of comps) {
      const ca = attrByParent[c.id] || {};
      const ref = String(ca.Designator || c.designator || '').trim();
      // Skip sheet frames, net flags, and non-component graphic symbols
      if (!ref || !/^[A-Z]{1,3}\d+[A-Z]?$/i.test(ref)) continue;
      if (/^(GND|VCC|VDD|VIN|VOUT|NET)/i.test(ref)) continue;

      // Inherit library META attributes first, then overlay non-null instance ATTR overrides!
      const partBase = String(c.partId || '').replace(/\.\d+$/, '');
      const inherited = metaBySymbol.get(partBase) || metaByTitle.get(partBase) || metaByTitle.get(ca['Manufacturer Part']) || {};

      const prev = byRef.get(ref) || { ref, attrs: {}, hasPcbFootprint: false };
      for (const [k, v] of Object.entries(inherited)) {
        if (v != null && v !== '' && (prev.attrs[k] == null || prev.attrs[k] === '')) {
          prev.attrs[k] = v;
        }
      }
      for (const [k, v] of Object.entries(ca)) {
        if (v != null && v !== '') prev.attrs[k] = v;
      }
      if (isPcb) prev.hasPcbFootprint = true;
      byRef.set(ref, prev);
    }
  }

  for (const s of files.schs) ingestFile(s, false);
  for (const p of files.pcbs) ingestFile(p, true);

  const parts = [];
  for (const [ref, entry] of byRef.entries()) {
    const a = entry.attrs;
    const inferred = inferPartRatingsFromAttrs(ref, a);
    const supplierId = String(a['Supplier Part'] || a.supplierId || inferred.supplierId || '').trim();
    const footprint = String(a['Supplier Footprint'] || a.Footprint || inferred.footprint || (entry.hasPcbFootprint ? 'PCB_FOOTPRINT' : '')).trim();
    const name = String(a['Manufacturer Part'] || a.Name || a.Value || ref).trim();
    parts.push({
      ref,
      role: a['LCSC Part Name'] || a.Description || inferred.category,
      category: inferred.category,
      supplierId,
      name,
      footprint,
      ratings: inferred.ratings,
    });
  }
  return parts.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
}

module.exports = {
  parseV3LogDocument,
  parseEpcb2Documents,
  extractPcbRawPrimitives,
  locateProjectFiles,
  analyzeEpcb2Geometry,
  inferPartRatingsFromAttrs,
  extractProjectParts,
};
