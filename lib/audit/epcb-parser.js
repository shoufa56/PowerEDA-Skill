'use strict';

const fs = require('fs');
const path = require('path');
const { distSegToSeg, analyzeRoutingAngles } = require('../pcb/grid-router');
const { VERIFIED_CATALOG } = require('../parts/lcsc-selector');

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
  const pcbDir = path.join(dir, 'pcb');
  const schDir = path.join(dir, 'sch');
  const pcbs = [];
  const schs = [];

  if (fs.existsSync(pcbDir)) {
    for (const f of fs.readdirSync(pcbDir)) {
      if (f.endsWith('.epcb2')) pcbs.push(path.join(pcbDir, f));
    }
  }
  if (fs.existsSync(schDir)) {
    for (const sub of fs.readdirSync(schDir)) {
      const subPath = path.join(schDir, sub);
      if (fs.statSync(subPath).isDirectory()) {
        for (const f of fs.readdirSync(subPath)) {
          if (f.endsWith('.esch2')) schs.push(path.join(subPath, f));
        }
      } else if (sub.endsWith('.esch2')) {
        schs.push(subPath);
      }
    }
  }
  return { dir, pcbs, schs };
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

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf('||');
    if (sep < 0) continue;
    let outer;
    try { outer = JSON.parse(trimmed.slice(0, sep)); } catch { continue; }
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
      } catch {}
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
      } catch {}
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
  return { pcb, footprints };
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

  // Copper tracks (Layer 1 Top & Layer 2 Bottom)
  const tracks = lines
    .filter((l) => l.layerId === 1 || l.layerId === 2)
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

  // Copper Pour geometry & per-net multi-layer current-sharing metadata
  const pourDetails = pours.map((p) => {
    const bb = getPolyBBox(p.path);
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
        x: wx,
        y: wy,
        w,
        h,
        angle: padAngle,
        shape: String(def.padType || 'RECT').toUpperCase(),
      });
    }
  }

  // Measure ALL real inter-net clearances (track↔track, track↔via, via↔via, track↔pad, cross-comp pad↔pad, pour↔pour)
  const hvNetSet = new Set((options.hvNets || ['VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID']).map((s) => String(s).toUpperCase()));
  const allNetTracks = tracks.filter((t) => t.net);
  let minTrackToTrackAllMil = null;
  let minTrackToTrackPair = null;
  let minHvClearanceMil = null;
  let minHvClearanceDetail = null;
  let minTrackToViaMil = null;
  let minViaToViaMil = null;
  let minTrackToCompPadMil = null;
  let minTrackToCompPadPair = null;
  let minCompPadToCompPadMil = null;
  let minCompPadToCompPadPair = null;
  let minPourToPourSameLayerMil = null;
  let minPourToPourPair = null;

  const updateHvMin = (d, detail) => {
    const val = Number(Math.max(0, d).toFixed(1));
    if (minHvClearanceMil == null || val < minHvClearanceMil) {
      minHvClearanceMil = val;
      minHvClearanceDetail = detail;
    }
  };

  const isLowDeltaBootstrapPair = (netA, netB) => {
    const a = String(netA || '').toUpperCase();
    const b = String(netB || '').toUpperCase();
    const hiSide = new Set(['SW', 'VB', 'HO_DRV', 'HO_G', 'HO_OUT']);
    const loSide = new Set(['Q2_S', 'LO_DRV', 'LO_G', 'LO_OUT', 'PGND', 'GND']);
    if (hiSide.has(a) && hiSide.has(b)) return true;
    if (loSide.has(a) && loSide.has(b)) return true;
    return false;
  };

  // Pre-index which components each track directly lands on (same-net pad contact)
  // so intrinsic package pin-pitch (e.g. SOT-23-6 / 0805 adjacent pad exit) is separated
  // from cross-component track-to-pad clearance!
  const padsByNet = new Map();
  for (const cp of componentPads) {
    if (!cp.net) continue;
    if (!padsByNet.has(cp.net)) padsByNet.set(cp.net, []);
    padsByNet.get(cp.net).push(cp);
  }

  let minTrackToSameCompPadMil = null;

  for (let i = 0; i < allNetTracks.length; i++) {
    const a = allNetTracks[i];
    const aHv = hvNetSet.has(a.net.toUpperCase());
    const sameNetPads = padsByNet.get(a.net) || [];
    const touchingComps = new Set();
    for (const sp of sameNetPads) {
      if (sp.layer !== 12 && sp.layer !== a.layer) continue;
      if (distSegToPadEdge(a.x1, a.y1, a.x2, a.y2, 0, sp) <= 1.0) {
        touchingComps.add(sp.compId);
      }
    }
    for (let j = i + 1; j < allNetTracks.length; j++) {
      const b = allNetTracks[j];
      if (a.net === b.net || a.layer !== b.layer) continue;
      const d = distSegToSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - (a.width + b.width) / 2;
      const val = Number(Math.max(0, d).toFixed(1));
      if (minTrackToTrackAllMil == null || val < minTrackToTrackAllMil) {
        minTrackToTrackAllMil = val;
        minTrackToTrackPair = `${a.net}↔${b.net}(L${a.layer})`;
      }
      if ((aHv || hvNetSet.has(b.net.toUpperCase())) && !isLowDeltaBootstrapPair(a.net, b.net)) {
        updateHvMin(d, `走线 ${a.net}↔${b.net}(L${a.layer})`);
      }
    }
    for (const v of parsedVias) {
      if (!v.net || v.net === a.net) continue;
      const d = distPtToSeg(v.x, v.y, a.x1, a.y1, a.x2, a.y2) - a.width / 2 - v.dia / 2;
      const val = Number(Math.max(0, d).toFixed(1));
      if (minTrackToViaMil == null || val < minTrackToViaMil) minTrackToViaMil = val;
      if ((aHv || hvNetSet.has(v.net.toUpperCase())) && !isLowDeltaBootstrapPair(a.net, v.net)) {
        updateHvMin(d, `走线 ${a.net}↔过孔 ${v.net}`);
      }
    }
    for (const pd of parsedStandalonePads) {
      if (pd.net === a.net) continue;
      if (pd.layer !== 12 && pd.layer !== a.layer) continue;
      const d = distPtToSeg(pd.x, pd.y, a.x1, a.y1, a.x2, a.y2) - a.width / 2 - pd.r;
      if ((aHv || hvNetSet.has(pd.net.toUpperCase())) && !isLowDeltaBootstrapPair(a.net, pd.net)) {
        updateHvMin(d, `走线 ${a.net}↔焊盘 ${pd.net}`);
      }
    }
    for (const cp of componentPads) {
      if (!cp.net || cp.net === a.net) continue;
      if (cp.layer !== 12 && cp.layer !== a.layer) continue;
      const d = distSegToPadEdge(a.x1, a.y1, a.x2, a.y2, a.width, cp);
      const val = Number(Math.max(0, d).toFixed(1));
      if (touchingComps.has(cp.compId)) {
        if (minTrackToSameCompPadMil == null || val < minTrackToSameCompPadMil) {
          minTrackToSameCompPadMil = val;
        }
        continue;
      }
      if (minTrackToCompPadMil == null || val < minTrackToCompPadMil) {
        minTrackToCompPadMil = val;
        minTrackToCompPadPair = `${a.net}(L${a.layer})↔${cp.ref}.${cp.num}(${cp.net})`;
      }
      if ((aHv || hvNetSet.has(cp.net.toUpperCase())) && !isLowDeltaBootstrapPair(a.net, cp.net)) {
        updateHvMin(d, `走线 ${a.net}↔器件焊盘 ${cp.ref}.${cp.num}(${cp.net})`);
      }
    }
  }

  // Cross-component pad-to-pad clearance (explicitly exempts same-component fixed package pin pitch!)
  const netComponentPads = componentPads.filter((p) => p.net);
  for (let i = 0; i < netComponentPads.length; i++) {
    const a = netComponentPads[i];
    const aHv = hvNetSet.has(a.net.toUpperCase());
    for (let j = i + 1; j < netComponentPads.length; j++) {
      const b = netComponentPads[j];
      if (a.compId === b.compId || a.net === b.net) continue;
      if (a.layer !== 12 && b.layer !== 12 && a.layer !== b.layer) continue;
      const d = distPadToPadEdge(a, b);
      const val = Number(Math.max(0, d).toFixed(1));
      if (minCompPadToCompPadMil == null || val < minCompPadToCompPadMil) {
        minCompPadToCompPadMil = val;
        minCompPadToCompPadPair = `${a.ref}.${a.num}(${a.net})↔${b.ref}.${b.num}(${b.net})`;
      }
      if ((aHv || hvNetSet.has(b.net.toUpperCase())) && !isLowDeltaBootstrapPair(a.net, b.net)) {
        updateHvMin(d, `器件焊盘 ${a.ref}.${a.num}(${a.net})↔${b.ref}.${b.num}(${b.net})`);
      }
    }
  }

  for (let i = 0; i < parsedVias.length; i++) {
    const a = parsedVias[i];
    if (!a.net) continue;
    const aHv = hvNetSet.has(a.net.toUpperCase());
    for (let j = i + 1; j < parsedVias.length; j++) {
      const b = parsedVias[j];
      if (!b.net || a.net === b.net) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y) - (a.dia + b.dia) / 2;
      const val = Number(Math.max(0, d).toFixed(1));
      if (minViaToViaMil == null || val < minViaToViaMil) minViaToViaMil = val;
      if (aHv || hvNetSet.has(b.net.toUpperCase())) {
        updateHvMin(d, `过孔 ${a.net}↔${b.net}`);
      }
    }
  }

  // Same-layer non-background pour-to-pour separation (e.g., IN2_VBUS_30A <-> IN2_SW_30A <-> IN2_Q2S_30A, GND <-> PGND)
  for (let i = 0; i < pourDetails.length; i++) {
    const a = pourDetails[i];
    if (!a.bbox || !a.net) continue;
    for (let j = i + 1; j < pourDetails.length; j++) {
      const b = pourDetails[j];
      if (!b.bbox || !b.net || a.net === b.net || a.layerId !== b.layerId) continue;
      // Skip nested background pour (e.g., full-board GND/PGND pour that contains an island with higher priority; JLCEDA enforces DRC clearance around it)
      const aContainsB = a.bbox.x0 <= b.bbox.x0 && a.bbox.x1 >= b.bbox.x1 && a.bbox.y0 <= b.bbox.y0 && a.bbox.y1 >= b.bbox.y1;
      const bContainsA = b.bbox.x0 <= a.bbox.x0 && b.bbox.x1 >= a.bbox.x1 && b.bbox.y0 <= a.bbox.y0 && b.bbox.y1 >= a.bbox.y1;
      if (aContainsB || bContainsA) continue;
      const g = bboxGapMil(a.bbox, b.bbox);
      if (g > 0 && (minPourToPourSameLayerMil == null || g < minPourToPourSameLayerMil)) {
        minPourToPourSameLayerMil = g;
        minPourToPourPair = `${a.name || a.net}↔${b.name || b.net}(L${a.layerId})`;
      }
      if (g > 0 && (hvNetSet.has(a.net.toUpperCase()) || hvNetSet.has(b.net.toUpperCase()))) {
        updateHvMin(g, `铺铜 ${a.name || a.net}↔${b.name || b.net}(L${a.layerId})`);
      }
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

  const routingQuality = analyzeRoutingAngles(tracks);

  return {
    epcb2Path,
    boardBounds,
    componentCount: components.length,
    components,
    trackCount: tracks.length,
    viaCount: parsedVias.length,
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
    minTrackToTrackClearanceMil: minTrackToTrackAllMil,
    minTrackToTrackPair,
    minTrackToViaMil,
    minViaToViaMil,
    componentPadCount: componentPads.length,
    minTrackToCompPadMil,
    minTrackToCompPadPair,
    minTrackToSameCompPadMil,
    minCompPadToCompPadMil,
    minCompPadToCompPadPair,
    minPourToPourSameLayerMil,
    minPourToPourPair,
    minHvClearanceMil,
    minHvClearanceDetail,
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
  locateProjectFiles,
  analyzeEpcb2Geometry,
  inferPartRatingsFromAttrs,
  extractProjectParts,
};
