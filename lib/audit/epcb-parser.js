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

/**
 * Extract quantitative PCB geometry metrics directly from an on-disk .epcb2 file.
 */
function analyzeEpcb2Geometry(epcb2Path) {
  const records = parseV3LogDocument(epcb2Path);
  const lines = records.LINE || [];
  const vias = records.VIA || [];
  const pours = records.POUR || [];
  const comps = records.COMPONENT || [];
  const attrs = records.ATTR || [];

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
      rotation: Number(c.rotation ?? 0),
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

  // Per-net trunk widths (ignoring short fine-pitch neck stubs < 65 mil if longer trunks exist)
  const widthsByNet = {};
  const maxWidthByNet = {};
  for (const t of tracks) {
    if (!t.net) continue;
    maxWidthByNet[t.net] = Math.max(maxWidthByNet[t.net] || 0, t.width);
    (widthsByNet[t.net] = widthsByNet[t.net] || []).push(t);
  }
  const trunkMinWidthByNet = {};
  for (const [net, segs] of Object.entries(widthsByNet)) {
    // Power trunks connecting filter banks (e.g. F1->C1->C2->U1 or L1->C4->C5->J2) use standardized wide tracks;
    // when a dedicated main bus (>= 28mil) is present, ignore short auxiliary probe/via tie stubs (< 28mil) so
    // oscilloscope test points or 4-layer inner-plane stitching stubs don't mask a 40-60mil power trunk!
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

  const bottomGndPours = pours.filter((p) => p.layerId === 2 && ['GND', 'PGND'].includes(String(p.netName || '').toUpperCase()));
  const topPowerPours = pours.filter((p) => p.layerId === 1);
  const innerGndPours = pours.filter((p) => (p.layerId === 15 || p.layerId === 16) && ['GND', 'PGND'].includes(String(p.netName || '').toUpperCase()));
  const innerPowerPours = pours.filter((p) => (p.layerId === 15 || p.layerId === 16) && !['GND', 'PGND'].includes(String(p.netName || '').toUpperCase()));
  const detectedLayerCount = (innerGndPours.length > 0 || innerPowerPours.length > 0) ? 4 : 2;
  const bottomNonGndTracks = tracks.filter((t) => t.layer === 2 && !['GND', 'PGND'].includes(String(t.net || '').toUpperCase())).length;
  const gndVias = vias.filter((v) => ['GND', 'PGND'].includes(String(v.netName || '').toUpperCase()));

  // Measure actual minimum inter-net track-to-track edge clearance (ignoring short fine-pitch neck stubs < 65mil)
  let minTrackToTrackClearanceMil = null;
  const longTracks = tracks.filter((t) => t.len >= 65 && t.net);
  for (let i = 0; i < longTracks.length; i++) {
    for (let j = i + 1; j < longTracks.length; j++) {
      const a = longTracks[i], b = longTracks[j];
      if (a.net === b.net || a.layer !== b.layer) continue;
      const d = distSegToSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - (a.width + b.width) / 2;
      if (minTrackToTrackClearanceMil == null || d < minTrackToTrackClearanceMil) {
        minTrackToTrackClearanceMil = d;
      }
    }
  }
  if (minTrackToTrackClearanceMil != null) {
    minTrackToTrackClearanceMil = Number(Math.max(0, minTrackToTrackClearanceMil).toFixed(1));
  }

  // Build pad-cluster bounding boxes per component (fallback DFM-01 body overlap check for standalone .eprj3 audits!)
  const pads = records.PAD || [];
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
      const px = Number(pd.x ?? 0), py = Number(pd.y ?? 0);
      const sz = Array.isArray(pd.size) ? pd.size : [30, 30];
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
    componentCount: components.length,
    components,
    trackCount: tracks.length,
    viaCount: vias.length,
    gndViaCount: gndVias.length,
    pourCount: pours.length,
    topPowerPourCount: topPowerPours.length,
    innerGndPourCount: innerGndPours.length,
    innerPowerPourCount: innerPowerPours.length,
    detectedLayerCount,
    hasSolidBottomGndPour: bottomGndPours.length > 0,
    bottomNonGndTracks,
    swTotalLenMil,
    fbTotalLenMil,
    minSwToFbMil,
    minTrackToTrackClearanceMil,
    trunkMinWidthByNet,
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
