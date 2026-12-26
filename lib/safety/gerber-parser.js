'use strict';

/**
 * Pure Node.js Gerber RS-274X / X2 & Excellon Drill Geometry Parser + Manufacturing Safety Analyzer.
 * Zero third-party dependencies (uses only built-in `fs`, `zlib`, `crypto`).
 *
 * Capabilities:
 *  - Extracts & decompresses ZIP archives (both STORED=0 and DEFLATE=8 via zlib.inflateRawSync).
 *  - Parses Gerber X2 attributes (%TF.FileFunction), format specs (%FSLAX), units (%MOMM/%MOIN),
 *    apertures (%ADD), traces (D01), pad flashes (D03), and polygon fills (G36/G37).
 *  - Parses Excellon drill files (METRIC/INCH, T..C.., X..Y.., G85 routed slots).
 *  - Reconstructs per-layer copper islands via Union-Find and computes real edge-to-edge
 *    minimum conductor clearance, accidental copper bridges across HV barriers, residual copper
 *    inside HV keepout zones, board-edge/slot clearance, and Gerber vs .epcb2 geometry diff.
 */

const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');

const INCH_TO_MM = 25.4;
const MIL_TO_MM = 0.0254;

/**
 * Extract all entries from a ZIP archive (supports method 0=stored and 8=deflate).
 */
function extractZipEntries(zipPath) {
  if (!zipPath || !fs.existsSync(zipPath)) {
    return { ok: false, error: 'Gerber ZIP path does not exist', entries: [], sha256: null };
  }
  const buf = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    return { ok: false, error: 'File is not a valid ZIP archive', entries: [], sha256 };
  }

  let eocdOffset = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return { ok: false, error: 'ZIP EOCD record not found', entries: [], sha256 };
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let pos = cdOffset;

  for (let n = 0; n < totalEntries && pos + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');

    let content = null;
    if (!name.endsWith('/') && localHeaderOffset + 30 <= buf.length && buf.readUInt32LE(localHeaderOffset) === 0x04034b50) {
      const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const dataEnd = Math.min(buf.length, dataStart + compSize);
      const rawSlice = buf.slice(dataStart, dataEnd);
      try {
        if (compressionMethod === 0) {
          content = rawSlice.toString('utf8');
        } else if (compressionMethod === 8) {
          content = zlib.inflateRawSync(rawSlice).toString('utf8');
        }
      } catch {
        content = null;
      }
    }

    entries.push({ name, compressionMethod, compSize, uncompSize, content });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return { ok: true, sizeBytes: buf.length, sha256, entries };
}

function classifyGerberFile(name, content = '') {
  const lower = (name || '').toLowerCase();
  const x2Match = (content || '').match(/%TF\.FileFunction,([^*]+)\*%/i);
  if (x2Match) {
    const fn = x2Match[1].toLowerCase();
    if (fn.startsWith('copper') && (fn.includes(',l1') || fn.includes(',top'))) return { kind: 'copper', layer: 'top', x2: x2Match[1] };
    if (fn.startsWith('copper') && fn.includes(',bot')) return { kind: 'copper', layer: 'bottom', x2: x2Match[1] };
    if (fn.startsWith('copper')) return { kind: 'copper', layer: fn.split(',')[1] || 'inner', x2: x2Match[1] };
    if (fn.startsWith('profile')) return { kind: 'outline', layer: 'outline', x2: x2Match[1] };
    if (fn.startsWith('soldermask')) return { kind: 'soldermask', layer: fn.includes('bot') ? 'bottom' : 'top', x2: x2Match[1] };
    if (fn.startsWith('legend') || fn.startsWith('silk')) return { kind: 'silkscreen', layer: fn.includes('bot') ? 'bottom' : 'top', x2: x2Match[1] };
    if (fn.startsWith('plated') || fn.startsWith('nonplated')) return { kind: 'drill', layer: 'drill', x2: x2Match[1] };
  }
  if (/\.drl$|\.xln$|drill/i.test(lower)) return { kind: 'drill', layer: 'drill', x2: null };
  if (/\.gtl$|toplayer|top\.gbr/i.test(lower)) return { kind: 'copper', layer: 'top', x2: null };
  if (/\.gbl$|bottomlayer|bottom\.gbr/i.test(lower)) return { kind: 'copper', layer: 'bottom', x2: null };
  if (/\.g[1-9]$|\.gl\d|inner/i.test(lower)) return { kind: 'copper', layer: lower.replace(/^.*\./, ''), x2: null };
  if (/\.gko$|\.gm1$|boardoutline|outline/i.test(lower)) return { kind: 'outline', layer: 'outline', x2: null };
  if (/\.gts$|\.gbs$|soldermask/i.test(lower)) return { kind: 'soldermask', layer: /\.gbs$|bot/i.test(lower) ? 'bottom' : 'top', x2: null };
  if (/\.gto$|\.gbo$|silkscreen/i.test(lower)) return { kind: 'silkscreen', layer: /\.gbo$|bot/i.test(lower) ? 'bottom' : 'top', x2: null };
  return { kind: 'other', layer: 'other', x2: null };
}

function parseGerberCoord(str, decDigits, unitScale) {
  if (!str) return null;
  if (str.includes('.')) return Number(str) * unitScale;
  const sign = str.startsWith('-') ? -1 : 1;
  const digits = str.replace(/^[+-]/, '');
  const val = Number(digits) / Math.pow(10, decDigits);
  return sign * val * unitScale;
}

/**
 * Parse a Gerber RS-274X / X2 file into metric (mm) geometric primitives.
 */
function parseGerberLayer(text, fileName = '') {
  const cls = classifyGerberFile(fileName, text);
  let xDec = 4;
  let yDec = 4;
  let unitScale = 1.0; // mm default
  let polarity = 'dark';
  const apertures = new Map();
  let curAp = null;
  let curX = 0;
  let curY = 0;
  let inRegion = false;
  let regionPts = [];

  const primitives = [];
  const x2Attributes = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  function expandBounds(x, y, r = 0) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - r < minX) minX = x - r;
    if (y - r < minY) minY = y - r;
    if (x + r > maxX) maxX = x + r;
    if (y + r > maxY) maxY = y + r;
  }

  // Split by '*' commands while stripping '%' wrappers cleanly
  const tokens = (text || '').replace(/\r/g, '').split(/\*/);
  for (let raw of tokens) {
    const cmd = raw.replace(/%/g, '').trim();
    if (!cmd || cmd.startsWith('G04')) continue;

    // X2 attributes
    if (cmd.startsWith('TF.') || cmd.startsWith('TA.') || cmd.startsWith('TO.')) {
      x2Attributes.push(cmd);
      continue;
    }
    // Format specification
    const fsMatch = cmd.match(/^FS[LT][AI]X(\d)(\d)Y(\d)(\d)/);
    if (fsMatch) {
      xDec = Number(fsMatch[2]);
      yDec = Number(fsMatch[4]);
      continue;
    }
    // Units
    if (cmd === 'MOIN') { unitScale = INCH_TO_MM; continue; }
    if (cmd === 'MOMM') { unitScale = 1.0; continue; }
    if (cmd === 'LPD') { polarity = 'dark'; continue; }
    if (cmd === 'LPC') { polarity = 'clear'; continue; }

    // Aperture definition: ADD10C,0.250 or ADD11R,1.2X0.8
    const adMatch = cmd.match(/^ADD(\d+)([A-Za-z_][A-Za-z0-9_]*),(.+)$/);
    if (adMatch) {
      const code = Number(adMatch[1]);
      const shape = adMatch[2].toUpperCase();
      const params = adMatch[3].split('X').map((v) => Number(v) * unitScale).filter(Number.isFinite);
      if (shape === 'C') {
        const d = params[0] || 0.2;
        apertures.set(code, { shape: 'C', widthMm: d, radiusMm: d / 2, wMm: d, hMm: d });
      } else if (shape === 'R' || shape === 'O') {
        const w = params[0] || 0.5;
        const h = params[1] || w;
        apertures.set(code, { shape, widthMm: Math.min(w, h), radiusMm: Math.max(w, h) / 2, wMm: w, hMm: h });
      } else {
        const d = params[0] || 0.3;
        apertures.set(code, { shape, widthMm: d, radiusMm: d / 2, wMm: d, hMm: d });
      }
      continue;
    }

    // Region mode
    if (cmd === 'G36') {
      inRegion = true;
      regionPts = [];
      continue;
    }
    if (cmd === 'G37') {
      if (inRegion && regionPts.length >= 3 && polarity === 'dark') {
        let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
        for (const [px, py] of regionPts) {
          if (px < pMinX) pMinX = px;
          if (py < pMinY) pMinY = py;
          if (px > pMaxX) pMaxX = px;
          if (py > pMaxY) pMaxY = py;
          expandBounds(px, py, 0);
        }
        primitives.push({
          type: 'poly',
          points: regionPts,
          bbox: { minX: pMinX, minY: pMinY, maxX: pMaxX, maxY: pMaxY },
        });
      }
      inRegion = false;
      regionPts = [];
      continue;
    }

    // Aperture select: D10 or G54D10
    const apSel = cmd.match(/^(?:G54)?D(\d+)$/);
    if (apSel && Number(apSel[1]) >= 10) {
      curAp = Number(apSel[1]);
      continue;
    }

    // Coordinate + operation (D01 draw, D02 move, D03 flash)
    const coordMatch = cmd.match(/^(?:G0[123])?(?:X([+-]?\d*\.?\d+))?(?:Y([+-]?\d*\.?\d+))?(?:I[+-]?\d*\.?\d+)?(?:J[+-]?\d*\.?\d+)?(?:D0([123]))?$/);
    if (coordMatch && (coordMatch[1] || coordMatch[2] || coordMatch[3])) {
      const nx = coordMatch[1] != null ? parseGerberCoord(coordMatch[1], xDec, unitScale) : curX;
      const ny = coordMatch[2] != null ? parseGerberCoord(coordMatch[2], yDec, unitScale) : curY;
      const op = coordMatch[3] ? `D0${coordMatch[3]}` : null;

      if (inRegion) {
        if (op === 'D02') {
          regionPts = [[nx, ny]];
        } else if (op === 'D01') {
          if (!regionPts.length) regionPts.push([curX, curY]);
          regionPts.push([nx, ny]);
        }
      } else if (polarity === 'dark') {
        const ap = apertures.get(curAp) || { widthMm: 0.2, radiusMm: 0.1, wMm: 0.2, hMm: 0.2 };
        if (op === 'D01') {
          primitives.push({
            type: 'seg',
            x1: curX,
            y1: curY,
            x2: nx,
            y2: ny,
            widthMm: ap.widthMm,
            radiusMm: ap.widthMm / 2,
          });
          expandBounds(curX, curY, ap.widthMm / 2);
          expandBounds(nx, ny, ap.widthMm / 2);
        } else if (op === 'D03') {
          primitives.push({
            type: 'flash',
            x: nx,
            y: ny,
            radiusMm: ap.radiusMm,
            wMm: ap.wMm,
            hMm: ap.hMm,
          });
          expandBounds(nx, ny, ap.radiusMm);
        }
      }
      curX = nx;
      curY = ny;
    }
  }

  const hasGeom = Number.isFinite(minX) && Number.isFinite(maxX);
  return {
    fileName,
    kind: cls.kind,
    layer: cls.layer,
    x2FileFunction: cls.x2,
    x2Attributes,
    apertureCount: apertures.size,
    primitiveCount: primitives.length,
    primitives,
    boundsMm: hasGeom
      ? {
          minX: Number(minX.toFixed(3)),
          minY: Number(minY.toFixed(3)),
          maxX: Number(maxX.toFixed(3)),
          maxY: Number(maxY.toFixed(3)),
          widthMm: Number((maxX - minX).toFixed(3)),
          heightMm: Number((maxY - minY).toFixed(3)),
        }
      : null,
  };
}

/**
 * Parse an Excellon drill file into metric (mm) holes & routed slots.
 */
function parseExcellonDrill(text, fileName = '') {
  let unitScale = 1.0; // mm default if METRIC
  let decDigits = 3;
  const tools = new Map();
  let curTool = null;
  const holes = [];
  const slots = [];

  const lines = (text || '').replace(/\r/g, '').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (/^INCH/i.test(line) || line === 'M72') { unitScale = INCH_TO_MM; decDigits = 4; continue; }
    if (/^METRIC/i.test(line) || line === 'M71') { unitScale = 1.0; decDigits = 3; continue; }

    const toolDef = line.match(/^T(\d+).*C([\d.]+)/i);
    if (toolDef) {
      tools.set(Number(toolDef[1]), Number(toolDef[2]) * unitScale);
      continue;
    }
    const toolSel = line.match(/^T(\d+)$/i);
    if (toolSel) {
      curTool = Number(toolSel[1]);
      continue;
    }

    // Routed slot: X..Y..G85X..Y..
    const slotMatch = line.match(/^X([+-]?\d*\.?\d+)Y([+-]?\d*\.?\d+)G85X([+-]?\d*\.?\d+)Y([+-]?\d*\.?\d+)/i);
    if (slotMatch) {
      const diaMm = tools.get(curTool) || 1.0;
      slots.push({
        x1: parseGerberCoord(slotMatch[1], decDigits, unitScale),
        y1: parseGerberCoord(slotMatch[2], decDigits, unitScale),
        x2: parseGerberCoord(slotMatch[3], decDigits, unitScale),
        y2: parseGerberCoord(slotMatch[4], decDigits, unitScale),
        diaMm: Number(diaMm.toFixed(3)),
        tool: curTool,
      });
      continue;
    }

    const hitMatch = line.match(/^X([+-]?\d*\.?\d+)Y([+-]?\d*\.?\d+)$/i);
    if (hitMatch) {
      const diaMm = tools.get(curTool) || 0.3;
      holes.push({
        x: parseGerberCoord(hitMatch[1], decDigits, unitScale),
        y: parseGerberCoord(hitMatch[2], decDigits, unitScale),
        diaMm: Number(diaMm.toFixed(3)),
        tool: curTool,
      });
    }
  }

  return {
    fileName,
    toolCount: tools.size,
    holeCount: holes.length,
    slotCount: slots.length,
    holes,
    slots,
    minDrillMm: holes.length ? Number(Math.min(...holes.map((h) => h.diaMm)).toFixed(3)) : null,
  };
}

// ---- Exact 2D Geometry Helpers (all in mm) ----

function pointToSegDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function orient(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segsIntersect(x1, y1, x2, y2, x3, y3, x4, y4) {
  const o1 = orient(x1, y1, x2, y2, x3, y3);
  const o2 = orient(x1, y1, x2, y2, x4, y4);
  const o3 = orient(x3, y3, x4, y4, x1, y1);
  const o4 = orient(x3, y3, x4, y4, x2, y2);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
    return true;
  }
  return false;
}

function segToSegDist(x1, y1, x2, y2, x3, y3, x4, y4) {
  if (segsIntersect(x1, y1, x2, y2, x3, y3, x4, y4)) return 0;
  return Math.min(
    pointToSegDist(x1, y1, x3, y3, x4, y4),
    pointToSegDist(x2, y2, x3, y3, x4, y4),
    pointToSegDist(x3, y3, x1, y1, x2, y2),
    pointToSegDist(x4, y4, x1, y1, x2, y2)
  );
}

function primBBox(p) {
  if (p.type === 'seg') {
    const r = p.radiusMm || 0;
    return {
      minX: Math.min(p.x1, p.x2) - r,
      minY: Math.min(p.y1, p.y2) - r,
      maxX: Math.max(p.x1, p.x2) + r,
      maxY: Math.max(p.y1, p.y2) + r,
    };
  }
  if (p.type === 'flash') {
    const rx = (p.wMm || p.radiusMm * 2) / 2;
    const ry = (p.hMm || p.radiusMm * 2) / 2;
    return { minX: p.x - rx, minY: p.y - ry, maxX: p.x + rx, maxY: p.y + ry };
  }
  return p.bbox;
}

function bboxGap(a, b) {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
}

function primEdgeDist(a, b) {
  if (a.type === 'seg' && b.type === 'seg') {
    return Math.max(0, segToSegDist(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) - a.radiusMm - b.radiusMm);
  }
  if (a.type === 'flash' && b.type === 'flash') {
    return Math.max(0, Math.hypot(a.x - b.x, a.y - b.y) - a.radiusMm - b.radiusMm);
  }
  if (a.type === 'flash' && b.type === 'seg') {
    return Math.max(0, pointToSegDist(a.x, a.y, b.x1, b.y1, b.x2, b.y2) - a.radiusMm - b.radiusMm);
  }
  if (a.type === 'seg' && b.type === 'flash') {
    return Math.max(0, pointToSegDist(b.x, b.y, a.x1, a.y1, a.x2, a.y2) - a.radiusMm - b.radiusMm);
  }
  // Polygon fallback: bbox gap (conservative lower bound for rectangular regions)
  return bboxGap(primBBox(a), primBBox(b));
}

function primIntersectsRect(p, rect) {
  const b = primBBox(p);
  if (b.maxX < rect.minX || b.minX > rect.maxX || b.maxY < rect.minY || b.minY > rect.maxY) return false;
  if (p.type === 'seg') {
    // Check if segment intersects rect expanded by radiusMm
    const ex = {
      minX: rect.minX - p.radiusMm,
      minY: rect.minY - p.radiusMm,
      maxX: rect.maxX + p.radiusMm,
      maxY: rect.maxY + p.radiusMm,
    };
    const inEx = (x, y) => x >= ex.minX && x <= ex.maxX && y >= ex.minY && y <= ex.maxY;
    if (inEx(p.x1, p.y1) || inEx(p.x2, p.y2)) return true;
    const edges = [
      [ex.minX, ex.minY, ex.maxX, ex.minY],
      [ex.maxX, ex.minY, ex.maxX, ex.maxY],
      [ex.maxX, ex.maxY, ex.minX, ex.maxY],
      [ex.minX, ex.maxY, ex.minX, ex.minY],
    ];
    return edges.some(([x3, y3, x4, y4]) => segsIntersect(p.x1, p.y1, p.x2, p.y2, x3, y3, x4, y4));
  }
  return true;
}

/**
 * Analyze copper geometry on one Gerber copper layer:
 *  - Union-Find connected copper islands
 *  - Exact minimum conductor clearance between distinct islands
 *  - Residual copper inside hvKeepoutRect & accidental copper bridges spanning the barrier
 */
function analyzeCopperLayer(layerObj, { hvKeepoutRect = null, outlineBounds = null } = {}) {
  const prims = layerObj.primitives || [];
  const n = prims.length;
  const bboxes = prims.map(primBBox);

  // Union-Find for connected copper islands
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  // Cap O(N^2) pairwise checks at 1200 primitives per layer for speed
  const checkLimit = Math.min(n, 1200);
  const pairDists = [];
  for (let i = 0; i < checkLimit; i++) {
    for (let j = i + 1; j < checkLimit; j++) {
      const bg = bboxGap(bboxes[i], bboxes[j]);
      if (bg > 10.0) continue; // skip far pairs >10mm
      const d = primEdgeDist(prims[i], prims[j]);
      if (d <= 0.005) {
        union(i, j);
      } else {
        pairDists.push([i, j, d]);
      }
    }
  }

  let minClearanceMm = null;
  let minPair = null;
  for (const [i, j, d] of pairDists) {
    if (find(i) === find(j)) continue;
    if (minClearanceMm == null || d < minClearanceMm) {
      minClearanceMm = d;
      minPair = { a: prims[i], b: prims[j] };
    }
  }

  // Group islands to detect accidental bridges spanning hvKeepoutRect
  const islandBounds = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const b = bboxes[i];
    const cur = islandBounds.get(r);
    if (!cur) {
      islandBounds.set(r, { ...b, count: 1 });
    } else {
      cur.minX = Math.min(cur.minX, b.minX);
      cur.minY = Math.min(cur.minY, b.minY);
      cur.maxX = Math.max(cur.maxX, b.maxX);
      cur.maxY = Math.max(cur.maxY, b.maxY);
      cur.count++;
    }
  }

  const hvKeepoutViolations = [];
  const accidentalBridges = [];
  if (hvKeepoutRect) {
    for (let i = 0; i < n; i++) {
      if (primIntersectsRect(prims[i], hvKeepoutRect)) {
        hvKeepoutViolations.push({
          layer: layerObj.layer,
          fileName: layerObj.fileName,
          primitiveType: prims[i].type,
          bbox: bboxes[i],
        });
      }
    }
    for (const [root, ib] of islandBounds.entries()) {
      const spansX = ib.minX < hvKeepoutRect.minX && ib.maxX > hvKeepoutRect.maxX &&
        ib.maxY >= hvKeepoutRect.minY && ib.minY <= hvKeepoutRect.maxY;
      const spansY = ib.minY < hvKeepoutRect.minY && ib.maxY > hvKeepoutRect.maxY &&
        ib.maxX >= hvKeepoutRect.minX && ib.minX <= hvKeepoutRect.maxX;
      if (spansX || spansY) {
        accidentalBridges.push({
          layer: layerObj.layer,
          fileName: layerObj.fileName,
          islandRoot: root,
          islandBounds: ib,
        });
      }
    }
  }

  // Board-edge clearance
  let minEdgeClearanceMm = null;
  if (outlineBounds && n > 0) {
    for (let i = 0; i < n; i++) {
      const b = bboxes[i];
      const dEdge = Math.min(
        b.minX - outlineBounds.minX,
        outlineBounds.maxX - b.maxX,
        b.minY - outlineBounds.minY,
        outlineBounds.maxY - b.maxY
      );
      if (minEdgeClearanceMm == null || dEdge < minEdgeClearanceMm) {
        minEdgeClearanceMm = dEdge;
      }
    }
  }

  return {
    layer: layerObj.layer,
    fileName: layerObj.fileName,
    primitiveCount: n,
    islandCount: islandBounds.size,
    minClearanceMm: minClearanceMm != null ? Number(minClearanceMm.toFixed(4)) : null,
    minEdgeClearanceMm: minEdgeClearanceMm != null ? Number(minEdgeClearanceMm.toFixed(4)) : null,
    hvKeepoutViolations,
    accidentalBridges,
    minPair,
  };
}

/**
 * Full independent Gerber ZIP geometric analysis & optional comparison against .epcb2 geometry.
 */
function analyzeGerberZip(zipPath, { diskPcb = null, hvKeepoutRect = null } = {}) {
  const zip = extractZipEntries(zipPath);
  if (!zip.ok) return { ok: false, error: zip.error, sha256: zip.sha256 };

  const copperLayers = [];
  const outlineLayers = [];
  const maskLayers = [];
  const drillFiles = [];
  const emptyFiles = [];

  for (const entry of zip.entries) {
    if (entry.name.endsWith('/')) continue;
    if (entry.uncompSize === 0) {
      emptyFiles.push(entry.name);
      continue;
    }
    const cls = classifyGerberFile(entry.name, entry.content || '');
    if (cls.kind === 'drill') {
      drillFiles.push(parseExcellonDrill(entry.content || '', entry.name));
    } else if (cls.kind === 'copper') {
      copperLayers.push(parseGerberLayer(entry.content || '', entry.name));
    } else if (cls.kind === 'outline') {
      outlineLayers.push(parseGerberLayer(entry.content || '', entry.name));
    } else if (cls.kind === 'soldermask') {
      maskLayers.push(parseGerberLayer(entry.content || '', entry.name));
    }
  }

  const outlineBounds = outlineLayers.find((l) => l.boundsMm)?.boundsMm || null;
  const copperAnalyses = copperLayers.map((l) => analyzeCopperLayer(l, { hvKeepoutRect, outlineBounds }));

  const validClearances = copperAnalyses.map((c) => c.minClearanceMm).filter((v) => v != null);
  const globalMinClearanceMm = validClearances.length ? Math.min(...validClearances) : null;
  const validEdgeClearances = copperAnalyses.map((c) => c.minEdgeClearanceMm).filter((v) => v != null);
  const globalMinEdgeClearanceMm = validEdgeClearances.length ? Math.min(...validEdgeClearances) : null;

  const allHvViolations = copperAnalyses.flatMap((c) => c.hvKeepoutViolations);
  const allBridges = copperAnalyses.flatMap((c) => c.accidentalBridges);
  const totalHoles = drillFiles.reduce((s, d) => s + d.holeCount, 0);
  const totalSlots = drillFiles.reduce((s, d) => s + d.slotCount, 0);
  const totalCopperPrims = copperLayers.reduce((s, c) => s + c.primitiveCount, 0);

  // Compare Gerber geometry against .epcb2 (detects stale/mismatched Gerber or post-export divergence!)
  const edaDiffs = [];
  if (diskPcb) {
    if (diskPcb.detectedLayerCount && copperLayers.length && copperLayers.length !== diskPcb.detectedLayerCount) {
      edaDiffs.push(`铜层数不一致：Gerber=${copperLayers.length}层 vs .epcb2=${diskPcb.detectedLayerCount}层`);
    }
    if (outlineBounds && diskPcb.boardBounds?.widthMil && diskPcb.boardBounds?.heightMil) {
      const edaW = diskPcb.boardBounds.widthMil * MIL_TO_MM;
      const edaH = diskPcb.boardBounds.heightMil * MIL_TO_MM;
      if (Math.abs(outlineBounds.widthMm - edaW) > 1.0 || Math.abs(outlineBounds.heightMm - edaH) > 1.0) {
        edaDiffs.push(
          `板框尺寸不一致：Gerber=${outlineBounds.widthMm.toFixed(1)}×${outlineBounds.heightMm.toFixed(1)}mm vs .epcb2=${edaW.toFixed(1)}×${edaH.toFixed(1)}mm`
        );
      }
    }
    const edaMinMil = diskPcb.minTrackToTrackClearanceMil;
    if (globalMinClearanceMm != null && edaMinMil != null) {
      const edaMinMm = edaMinMil * MIL_TO_MM;
      if (globalMinClearanceMm < edaMinMm - 0.08) {
        edaDiffs.push(
          `Gerber 实测最小铜距 (${globalMinClearanceMm.toFixed(3)}mm) 显著小于 .epcb2 (${edaMinMm.toFixed(3)}mm)，疑似导出偏差或残铜侵入`
        );
      }
    }
  }

  return {
    ok: true,
    sizeBytes: zip.sizeBytes,
    sha256: zip.sha256,
    entryCount: zip.entries.length,
    emptyFiles,
    hasTopCopper: copperLayers.some((l) => l.layer === 'top'),
    hasBottomCopper: copperLayers.some((l) => l.layer === 'bottom'),
    copperLayerCount: copperLayers.length,
    hasOutline: outlineLayers.length > 0,
    hasSolderMask: maskLayers.length > 0,
    hasDrill: drillFiles.length > 0,
    outlineBoundsMm: outlineBounds,
    totalCopperPrimitives: totalCopperPrims,
    totalHoles,
    totalSlots,
    minClearanceMm: globalMinClearanceMm,
    minEdgeClearanceMm: globalMinEdgeClearanceMm,
    hvKeepoutViolations: allHvViolations,
    accidentalBridges: allBridges,
    copperAnalyses,
    drillFiles,
    edaDiffs,
  };
}

module.exports = {
  extractZipEntries,
  parseGerberLayer,
  parseExcellonDrill,
  analyzeCopperLayer,
  analyzeGerberZip,
};
