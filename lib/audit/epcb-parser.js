'use strict';

const fs = require('fs');
const path = require('path');
const { distSegToSeg } = require('../pcb/grid-router');

/**
 * Parse an EasyEDA Pro V3 log-document (.epcb2 or .esch2) using the official
 * eventual-consistency rule: for each (type, id), keep the record with the largest ticket;
 * records with empty inner body ("") represent deletions.
 */
function parseV3LogDocument(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const latest = new Map(); // key = `${type}:${id}` -> { ticket, type, id, data }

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
    // Power trunks connecting tightly-packed filter banks (e.g. F1->D2->C1->C2->L1) can be 25-60mil segments;
    // collect wide power trunk segments (>= 18 mil, >= 25 mil long) FIRST so thin bias taps don't mask a 40mil bus!
    const highSegs = segs.filter((s) => s.width >= 18 && s.len >= 25);
    const longSegs = segs.filter((s) => s.len >= 65);
    const chosen = highSegs.length ? highSegs : (longSegs.length ? longSegs : segs);
    trunkMinWidthByNet[net] = Math.min(...chosen.map((s) => s.width));
  }

  // SW-to-FB minimum edge-to-edge Euclidean distance
  const swTracks = tracks.filter((t) => t.net === 'SW');
  const fbTracks = tracks.filter((t) => t.net === 'FB');
  const swTotalLenMil = Number(swTracks.reduce((a, b) => a + b.len, 0).toFixed(1));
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

  const bottomGndPours = pours.filter((p) => p.layerId === 2 && String(p.netName || '').toUpperCase() === 'GND');
  const topPowerPours = pours.filter((p) => p.layerId === 1);
  const bottomNonGndTracks = tracks.filter((t) => t.layer === 2 && t.net !== 'GND').length;
  const gndVias = vias.filter((v) => String(v.netName || '').toUpperCase() === 'GND');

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

  return {
    epcb2Path,
    componentCount: components.length,
    components,
    trackCount: tracks.length,
    viaCount: vias.length,
    gndViaCount: gndVias.length,
    pourCount: pours.length,
    topPowerPourCount: topPowerPours.length,
    hasSolidBottomGndPour: bottomGndPours.length > 0,
    bottomNonGndTracks,
    swTotalLenMil,
    minSwToFbMil,
    minTrackToTrackClearanceMil,
    trunkMinWidthByNet,
    maxWidthByNet,
  };
}

module.exports = {
  parseV3LogDocument,
  locateProjectFiles,
  analyzeEpcb2Geometry,
};
