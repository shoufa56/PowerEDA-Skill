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
    let entrySha256 = null;
    if (!name.endsWith('/') && localHeaderOffset + 30 <= buf.length && buf.readUInt32LE(localHeaderOffset) === 0x04034b50) {
      const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const dataEnd = Math.min(buf.length, dataStart + compSize);
      const rawSlice = buf.slice(dataStart, dataEnd);
      try {
        if (compressionMethod === 0) {
          entrySha256 = crypto.createHash('sha256').update(rawSlice).digest('hex');
          content = rawSlice.toString('utf8');
        } else if (compressionMethod === 8) {
          const inflated = zlib.inflateRawSync(rawSlice);
          entrySha256 = crypto.createHash('sha256').update(inflated).digest('hex');
          content = inflated.toString('utf8');
        }
      } catch {
        content = null;
      }
    }

    entries.push({ name, compressionMethod, compSize, uncompSize, sha256: entrySha256, content });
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
  if (/\.gdd$|drilldrawing/i.test(lower)) return { kind: 'other', layer: 'drill_drawing', x2: null };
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
  let xInt = 4;
  let xDec = 4;
  let yInt = 4;
  let yDec = 4;
  let hasFormatSpec = false;
  let unit = null;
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
  let hasX2NetAttributes = false;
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
      if (cmd.startsWith('TO.N,')) hasX2NetAttributes = true;
      continue;
    }
    // Format specification
    const fsMatch = cmd.match(/^FS[LT][AI]X(\d)(\d)Y(\d)(\d)/);
    if (fsMatch) {
      hasFormatSpec = true;
      xInt = Number(fsMatch[1]);
      xDec = Number(fsMatch[2]);
      yInt = Number(fsMatch[3]);
      yDec = Number(fsMatch[4]);
      continue;
    }
    // Units
    if (cmd === 'MOIN') { unit = 'in'; unitScale = INCH_TO_MM; continue; }
    if (cmd === 'MOMM') { unit = 'mm'; unitScale = 1.0; continue; }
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
  const precisionMm = hasFormatSpec ? Math.pow(10, -Math.max(xDec, yDec)) * unitScale : null;
  return {
    fileName,
    kind: cls.kind,
    layer: cls.layer,
    x2FileFunction: cls.x2,
    x2Attributes,
    hasX2NetAttributes,
    netProvenance: hasX2NetAttributes ? 'x2_to_n_attribute' : 'unknown_from_gerber',
    formatSpec: {
      found: hasFormatSpec,
      xInt,
      xDec,
      yInt,
      yDec,
      unit,
      coordinatePrecisionMm: precisionMm != null ? Number(precisionMm.toExponential(4)) : null,
      quantizationErrorMm: precisionMm != null ? Number((0.5 * precisionMm).toExponential(4)) : null,
    },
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
 * Parse an Excellon drill file into metric (mm) holes, routed slots, PTH/NPTH classification & process tags.
 */
function parseExcellonDrill(text, fileName = '', entrySha256 = null) {
  let unitScale = 1.0; // mm default if METRIC
  let decDigits = 3;
  const tools = new Map();
  let curTool = null;
  const holes = [];
  const slots = [];
  const processTags = new Set();

  // Classify PTH / NPTH strictly from X2 FileFunction, Excellon header comments, or explicit filename tokens
  const rawText = text || '';
  const lowerName = (fileName || '').toLowerCase();
  let platingClass = 'UNCLASSIFIED';
  if (/nonplated|non_plated|npth/i.test(rawText) || /npth|non[-_]?plated/i.test(lowerName)) {
    platingClass = 'NPTH';
  } else if (/TF\.FileFunction,Plated|TYPE\s*=\s*PLATED|;\s*PTH\b/i.test(rawText) || /\bpth\b|_pth|plated/i.test(lowerName)) {
    platingClass = 'PTH';
  }
  const procRe = /;\s*(?:PROCESS|TYPE)\s*[:=]\s*([A-Z0-9_-]+)/gi;
  let pm;
  while ((pm = procRe.exec(rawText)) !== null) {
    const tag = pm[1].toUpperCase();
    if (!['PLATED', 'NON_PLATED', 'PTH', 'NPTH'].includes(tag)) processTags.add(tag);
  }
  if (/backdrill/i.test(lowerName)) processTags.add('BACKDRILL');
  if (/counterbore|countersink|step/i.test(lowerName)) processTags.add('COUNTERBORE');

  const lines = rawText.replace(/\r/g, '').split('\n');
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
    sha256: entrySha256 || crypto.createHash('sha256').update(Buffer.from(rawText, 'utf8')).digest('hex'),
    platingClass,
    processTags: [...processTags],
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

// ---- v4.1 Independent Gerber Outline Closure, Multi-Contour, Drill Overlap & Layer Registration ----

function pointInPolygon2d(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

function polygonAreaMm2(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(0.5 * s);
}

/**
 * Analyze Gerber board outline contours with unified endpoint clustering tolerance (default 0.05mm),
 * independent raw maxEndpointGapMm reporting, vertex degrees, self-intersection, and multi-contour
 * classification (OUTER_BOARD_OUTLINE, INTERNAL_CUTOUT, INTERNAL_SLOT, INTERNAL_OPEN_SLOT).
 */
function analyzeOutlineContours(outlineLayers = [], clusterTolMm = 0.05) {
  const segs = [];
  for (const ol of outlineLayers) {
    for (const p of ol.primitives || []) {
      if (p.type === 'seg' && Math.hypot(p.x2 - p.x1, p.y2 - p.y1) > 1e-6) {
        segs.push({ x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2 });
      }
    }
  }
  if (!segs.length) {
    return {
      status: 'CRITICAL',
      closureMode: 'MISSING',
      clusterToleranceMm: clusterTolMm,
      maxEndpointGapMm: null,
      outerOutlineCount: 0,
      internalCutoutCount: 0,
      internalSlotCount: 0,
      internalOpenSlotCount: 0,
      selfIntersectionCount: 0,
      contours: [],
    };
  }

  // Cluster endpoints consistently within clusterTolMm while tracking raw maxEndpointGapMm!
  const vertices = []; // { x, y, rawPts: [[x,y], ...] }
  let maxEndpointGapMm = 0;
  function getClusterId(x, y) {
    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i];
      const d = Math.hypot(x - v.x, y - v.y);
      if (d <= clusterTolMm) {
        for (const [rx, ry] of v.rawPts) {
          const g = Math.hypot(x - rx, y - ry);
          if (g > maxEndpointGapMm) maxEndpointGapMm = g;
        }
        v.rawPts.push([x, y]);
        v.x = v.rawPts.reduce((s, p) => s + p[0], 0) / v.rawPts.length;
        v.y = v.rawPts.reduce((s, p) => s + p[1], 0) / v.rawPts.length;
        return i;
      }
    }
    vertices.push({ x, y, rawPts: [[x, y]] });
    return vertices.length - 1;
  }

  const edges = segs.map((s, idx) => ({
    idx,
    u: getClusterId(s.x1, s.y1),
    v: getClusterId(s.x2, s.y2),
    ...s,
  }));

  const adj = new Map();
  for (const e of edges) {
    if (!adj.has(e.u)) adj.set(e.u, []);
    if (!adj.has(e.v)) adj.set(e.v, []);
    adj.get(e.u).push(e);
    adj.get(e.v).push(e);
  }

  // Extract connected contour components
  const visitedEdge = new Set();
  const rawContours = [];
  for (const startEdge of edges) {
    if (visitedEdge.has(startEdge.idx)) continue;
    const compEdges = [];
    const compVerts = new Set();
    const stack = [startEdge.u, startEdge.v];
    while (stack.length) {
      const cur = stack.pop();
      if (compVerts.has(cur)) continue;
      compVerts.add(cur);
      for (const e of adj.get(cur) || []) {
        if (!visitedEdge.has(e.idx)) {
          visitedEdge.add(e.idx);
          compEdges.push(e);
          stack.push(e.u, e.v);
        }
      }
    }

    const degCounts = { deg1: 0, deg2: 0, degGt2: 0 };
    const deg1Verts = [];
    for (const vid of compVerts) {
      const d = (adj.get(vid) || []).length;
      if (d === 1) { degCounts.deg1++; deg1Verts.push(vertices[vid]); }
      else if (d === 2) degCounts.deg2++;
      else if (d > 2) degCounts.degGt2++;
    }
    let minOpenGapMm = null;
    if (deg1Verts.length >= 2) {
      minOpenGapMm = Infinity;
      for (let i = 0; i < deg1Verts.length; i++) {
        for (let j = i + 1; j < deg1Verts.length; j++) {
          const d = Math.hypot(deg1Verts[i].x - deg1Verts[j].x, deg1Verts[i].y - deg1Verts[j].y);
          if (d < minOpenGapMm) minOpenGapMm = d;
        }
      }
    }
    const isClosedSimple = degCounts.deg1 === 0 && degCounts.degGt2 === 0 && compEdges.length >= 3;

    // Self-intersection test across all non-adjacent edge pairs
    let selfIntersections = 0;
    for (let i = 0; i < compEdges.length; i++) {
      for (let j = i + 1; j < compEdges.length; j++) {
        const ea = compEdges[i], eb = compEdges[j];
        if (ea.u === eb.u || ea.u === eb.v || ea.v === eb.u || ea.v === eb.v) continue;
        if (segsIntersect(ea.x1, ea.y1, ea.x2, ea.y2, eb.x1, eb.y1, eb.x2, eb.y2)) {
          selfIntersections++;
        }
      }
    }

    // Reconstruct ordered polygon ring when closed simple
    let ring = [];
    if (isClosedSimple) {
      const usedE = new Set();
      let curV = compEdges[0].u;
      ring.push([vertices[curV].x, vertices[curV].y]);
      while (usedE.size < compEdges.length) {
        const nextE = (adj.get(curV) || []).find((e) => !usedE.has(e.idx));
        if (!nextE) break;
        usedE.add(nextE.idx);
        curV = nextE.u === curV ? nextE.v : nextE.u;
        ring.push([vertices[curV].x, vertices[curV].y]);
      }
      if (ring.length > 1) ring.pop(); // remove duplicated closing point
    }

    const xs = [...compVerts].map((id) => vertices[id].x);
    const ys = [...compVerts].map((id) => vertices[id].y);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const widthMm = maxX - minX;
    const heightMm = maxY - minY;
    const aspectRatio = Math.min(widthMm, heightMm) > 1e-6 ? Math.max(widthMm, heightMm) / Math.min(widthMm, heightMm) : Infinity;
    const areaMm2 = isClosedSimple && selfIntersections === 0 ? polygonAreaMm2(ring) : 0;

    rawContours.push({
      edgeCount: compEdges.length,
      vertexCount: compVerts.size,
      isClosedSimple,
      openEndpointCount: degCounts.deg1,
      minOpenGapMm: minOpenGapMm != null && Number.isFinite(minOpenGapMm) ? minOpenGapMm : null,
      branchVertexCount: degCounts.degGt2,
      selfIntersectionCount: selfIntersections,
      boundsMm: { minX: Number(minX.toFixed(3)), minY: Number(minY.toFixed(3)), maxX: Number(maxX.toFixed(3)), maxY: Number(maxY.toFixed(3)), widthMm: Number(widthMm.toFixed(3)), heightMm: Number(heightMm.toFixed(3)) },
      aspectRatio: Number.isFinite(aspectRatio) ? Number(aspectRatio.toFixed(2)) : null,
      areaMm2: Number(areaMm2.toFixed(3)),
      ring,
      samplePt: [vertices[[...compVerts][0]].x, vertices[[...compVerts][0]].y],
    });
  }

  // Classify contours by containment nesting
  const closedValid = rawContours.filter((c) => c.isClosedSimple && c.selfIntersectionCount === 0);
  const contours = rawContours.map((c) => {
    const insideAnother = closedValid.some(
      (parent) => parent !== c && parent.areaMm2 > c.areaMm2 && pointInPolygon2d(c.samplePt[0], c.samplePt[1], parent.ring)
    );
    let contourClass;
    if (c.selfIntersectionCount > 0) {
      contourClass = 'SELF_INTERSECTING_OUTLINE';
    } else if (c.branchVertexCount > 0) {
      contourClass = 'BRANCHING_OUTLINE';
    } else if (c.isClosedSimple) {
      if (!insideAnother) contourClass = 'OUTER_BOARD_OUTLINE';
      else contourClass = (c.aspectRatio != null && c.aspectRatio >= 3.0) ? 'INTERNAL_SLOT' : 'INTERNAL_CUTOUT';
    } else {
      contourClass = insideAnother ? 'INTERNAL_OPEN_SLOT' : 'OPEN_OUTER_OUTLINE';
    }
    return {
      contourClass,
      edgeCount: c.edgeCount,
      isClosedSimple: c.isClosedSimple,
      openEndpointCount: c.openEndpointCount,
      minOpenGapMm: c.minOpenGapMm != null ? Number(c.minOpenGapMm.toFixed(4)) : null,
      branchVertexCount: c.branchVertexCount,
      selfIntersectionCount: c.selfIntersectionCount,
      boundsMm: c.boundsMm,
      aspectRatio: c.aspectRatio,
      areaMm2: c.areaMm2,
    };
  });

  const outerOutlines = contours.filter((c) => c.contourClass === 'OUTER_BOARD_OUTLINE');
  const openOuters = contours.filter((c) => c.contourClass === 'OPEN_OUTER_OUTLINE');
  const selfIntTotal = contours.reduce((s, c) => s + c.selfIntersectionCount, 0);
  const branchTotal = contours.reduce((s, c) => s + c.branchVertexCount, 0);
  for (const oo of openOuters) {
    if (oo.minOpenGapMm != null && oo.minOpenGapMm > maxEndpointGapMm) {
      maxEndpointGapMm = oo.minOpenGapMm;
    }
  }

  let status = 'PASS';
  let closureMode = maxEndpointGapMm > 1e-6 ? 'CLOSED_WITHIN_TOLERANCE' : 'EXACT';
  if (selfIntTotal > 0) {
    status = 'CRITICAL';
    closureMode = 'SELF_INTERSECTING';
  } else if (outerOutlines.length === 0 || openOuters.length > 0 || branchTotal > 0) {
    status = 'CRITICAL';
    closureMode = 'OPEN';
  }

  return {
    status,
    closureMode,
    clusterToleranceMm: clusterTolMm,
    maxEndpointGapMm: Number(maxEndpointGapMm.toFixed(4)),
    outerOutlineCount: outerOutlines.length,
    multipleOuterOutlines: outerOutlines.length > 1,
    internalCutoutCount: contours.filter((c) => c.contourClass === 'INTERNAL_CUTOUT').length,
    internalSlotCount: contours.filter((c) => c.contourClass === 'INTERNAL_SLOT').length,
    internalOpenSlotCount: contours.filter((c) => c.contourClass === 'INTERNAL_OPEN_SLOT').length,
    selfIntersectionCount: selfIntTotal,
    contours,
  };
}

/**
 * 5-Level Drill Classification & Overlap/Duplication Audit (v4.1 severity rules):
 *  - Duplicate files / identical hole sets default to WARNING (only CRITICAL if confirmed active conflict).
 *  - Confirmed PTH vs NPTH overlap at same coordinate (<=0.02mm) -> CRITICAL.
 *  - Different diameters or distinct process tags (BACKDRILL/COUNTERBORE/STEP_DRILL) -> PROCESS_DEFINED_OVERLAP (WARNING/INFO, NEVER CRITICAL!).
 */
function analyzeDrillClassificationAndOverlap(drillFiles = [], options = {}) {
  const coordTolMm = Number(options.drillCoordTolMm ?? 0.02);
  const confirmedActiveSet = new Set(options.confirmedActiveFabDrillFiles || []);
  const strictMicroCritical = Boolean(options.strictMicroDrillDuplicateCritical);

  const classification = drillFiles.map((d) => ({
    fileName: d.fileName,
    sha256: d.sha256,
    platingClass: d.platingClass,
    processTags: d.processTags,
    holeCount: d.holeCount,
    slotCount: d.slotCount,
    minDrillMm: d.minDrillMm,
  }));

  const issues = [];
  const holeSetSig = (d) =>
    d.holes
      .map((h) => `${Math.round(h.x / coordTolMm)},${Math.round(h.y / coordTolMm)},${h.diaMm.toFixed(3)}`)
      .sort()
      .join('|');

  // 1. Cross-file duplicate file / identical hole-set / PTH-NPTH / process overlap checks
  for (let i = 0; i < drillFiles.length; i++) {
    for (let j = i + 1; j < drillFiles.length; j++) {
      const a = drillFiles[i], b = drillFiles[j];
      const hasDistinctProcess = (a.processTags.length > 0 || b.processTags.length > 0) &&
        a.processTags.join(',') !== b.processTags.join(',');
      const confirmedPthNpthConflict = (a.platingClass === 'PTH' && b.platingClass === 'NPTH') ||
        (a.platingClass === 'NPTH' && b.platingClass === 'PTH');

      // Check identical SHA-256 duplicate file
      if (a.sha256 && b.sha256 && a.sha256 === b.sha256) {
        const bothActive = confirmedActiveSet.has(a.fileName) && confirmedActiveSet.has(b.fileName);
        issues.push({
          type: 'IDENTICAL_DUPLICATE_DRILL_FILE',
          severity: bothActive ? 'CRITICAL' : 'WARNING',
          files: [a.fileName, b.fileName],
          detail: `钻孔文件 ${a.fileName} 与 ${b.fileName} SHA-256 完全相同（默认 WARNING；确认双层同时发板时升级 CRITICAL）`,
        });
        continue;
      }

      // Check identical coordinate + diameter set across different files
      if (a.holes.length > 0 && a.holes.length === b.holes.length && holeSetSig(a) === holeSetSig(b)) {
        issues.push({
          type: confirmedPthNpthConflict ? 'PTH_NPTH_CONFLICT_OVERLAP' : 'IDENTICAL_HOLE_SET_DUPLICATE',
          severity: confirmedPthNpthConflict ? 'CRITICAL' : 'WARNING',
          files: [a.fileName, b.fileName],
          detail: confirmedPthNpthConflict
            ? `已确认 PTH (${a.platingClass}) 与 NPTH (${b.platingClass}) 钻孔坐标完全冲突`
            : `两钻孔文件坐标与孔径集合 100% 重合（默认 WARNING，须确认非重复导出）`,
        });
        continue;
      }

      // Pairwise coordinate overlap check between file a and file b
      let pthNpthHits = 0;
      let processDefinedHits = 0;
      let sameDiaOverlapHits = 0;
      for (const ha of a.holes) {
        for (const hb of b.holes) {
          if (Math.hypot(ha.x - hb.x, ha.y - hb.y) <= coordTolMm) {
            const diffDia = Math.abs(ha.diaMm - hb.diaMm) > 0.02;
            if (confirmedPthNpthConflict && !hasDistinctProcess) {
              pthNpthHits++;
            } else if (hasDistinctProcess || diffDia) {
              processDefinedHits++;
            } else {
              sameDiaOverlapHits++;
            }
          }
        }
      }
      if (pthNpthHits > 0) {
        issues.push({
          type: 'PTH_NPTH_CONFLICT_OVERLAP',
          severity: 'CRITICAL',
          files: [a.fileName, b.fileName],
          count: pthNpthHits,
          detail: `检出 ${pthNpthHits} 处已确认 PTH 与 NPTH 同坐标镀铜工艺冲突`,
        });
      }
      if (processDefinedHits > 0) {
        issues.push({
          type: 'PROCESS_DEFINED_OVERLAP',
          severity: 'INFO',
          files: [a.fileName, b.fileName],
          count: processDefinedHits,
          detail: `检出 ${processDefinedHits} 处同坐标不同孔径/工艺定义重叠（如背钻/沉孔/阶梯孔），不判定为制造错误`,
        });
      }
      if (sameDiaOverlapHits > 0) {
        issues.push({
          type: 'PARTIAL_COORDINATE_OVERLAP',
          severity: 'WARNING',
          files: [a.fileName, b.fileName],
          count: sameDiaOverlapHits,
          detail: `两钻孔文件存在 ${sameDiaOverlapHits} 处同坐标同孔径重叠，须人工核查`,
        });
      }
    }
  }

  // 2. Same-file duplicate hits
  for (const d of drillFiles) {
    let sameDiaDup = 0;
    let microDup = 0;
    let diffDiaOverlap = 0;
    for (let i = 0; i < d.holes.length; i++) {
      for (let j = i + 1; j < d.holes.length; j++) {
        const ha = d.holes[i], hb = d.holes[j];
        if (Math.hypot(ha.x - hb.x, ha.y - hb.y) <= coordTolMm) {
          if (Math.abs(ha.diaMm - hb.diaMm) > 0.02) diffDiaOverlap++;
          else {
            sameDiaDup++;
            if (ha.diaMm <= 0.45) microDup++;
          }
        }
      }
    }
    if (sameDiaDup > 0) {
      const sev = strictMicroCritical && microDup > 0 && d.processTags.length === 0 ? 'CRITICAL' : 'WARNING';
      issues.push({
        type: 'SAME_FILE_DUPLICATE_HIT',
        severity: sev,
        files: [d.fileName],
        count: sameDiaDup,
        detail: `${d.fileName} 内部检出 ${sameDiaDup} 处同坐标同孔径重复钻孔`,
      });
    }
    if (diffDiaOverlap > 0) {
      issues.push({
        type: 'PROCESS_DEFINED_OVERLAP',
        severity: 'INFO',
        files: [d.fileName],
        count: diffDiaOverlap,
        detail: `${d.fileName} 内部检出 ${diffDiaOverlap} 处同坐标不同孔径重叠（阶梯孔/二次扩孔工艺），不判定为制造错误`,
      });
    }
  }

  const hasUnclassified = classification.some((c) => c.platingClass === 'UNCLASSIFIED');
  const status = issues.some((i) => i.severity === 'CRITICAL')
    ? 'CRITICAL'
    : (drillFiles.length === 0 || hasUnclassified)
      ? 'UNKNOWN'
      : issues.some((i) => i.severity === 'WARNING')
        ? 'WARNING'
        : 'PASS';

  return { status, classification, issues };
}

/**
 * Inter-Layer Registration & Alignment Check (v4.1 — NEVER flags CRITICAL from layer BBox differences alone!):
 *  1. Checks copper primitives against closed outer board outline (> 0.10mm overhang -> CRITICAL).
 *  2. Matches PTH drill hits against Top/Bottom copper D03 flashes -> median registration shift > 0.15mm -> CRITICAL.
 *  3. Layer BBox differences are strictly advisory (INFO).
 */
function analyzeGerberLayerAlignment(copperLayers = [], drillFiles = [], outlineAnalysis = null) {
  const outer = (outlineAnalysis?.contours || []).find((c) => c.contourClass === 'OUTER_BOARD_OUTLINE');
  const outerBounds = outer?.boundsMm || null;

  const outOfOutlineLayers = [];
  if (outerBounds) {
    for (const cl of copperLayers) {
      if (!cl.boundsMm) continue;
      const b = cl.boundsMm;
      const over = Math.max(
        outerBounds.minX - b.minX,
        b.maxX - outerBounds.maxX,
        outerBounds.minY - b.minY,
        b.maxY - outerBounds.maxY
      );
      if (over > 0.10) {
        outOfOutlineLayers.push({ layer: cl.layer, fileName: cl.fileName, overhangMm: Number(over.toFixed(3)) });
      }
    }
  }

  // Common feature registration: PTH drills (or all drills if platingClass is PTH/UNCLASSIFIED) vs copper D03 flashes
  const refHoles = drillFiles.filter((d) => d.platingClass !== 'NPTH').flatMap((d) => d.holes);
  const layerRegistrations = [];
  const shiftedLayers = [];

  for (const cl of copperLayers) {
    const flashes = (cl.primitives || []).filter((p) => p.type === 'flash');
    if (!refHoles.length || !flashes.length) {
      layerRegistrations.push({ layer: cl.layer, fileName: cl.fileName, matchedCount: 0, status: 'NO_COMMON_FEATURES' });
      continue;
    }
    const dxs = [];
    const dys = [];
    const errs = [];
    for (const h of refHoles) {
      let bestR = Infinity, bdx = 0, bdy = 0;
      for (const fl of flashes) {
        const dx = fl.x - h.x, dy = fl.y - h.y;
        const r = Math.hypot(dx, dy);
        if (r < bestR) { bestR = r; bdx = dx; bdy = dy; }
      }
      if (bestR <= 2.0) {
        dxs.push(bdx); dys.push(bdy); errs.push(bestR);
      }
    }
    if (errs.length === 0) {
      // Every single drill failed to find any flash within 2.0mm -> check if whole layer shifted > 2mm!
      layerRegistrations.push({ layer: cl.layer, fileName: cl.fileName, matchedCount: 0, totalRefHoles: refHoles.length, status: 'UNMATCHED_FEATURES' });
      continue;
    }
    const med = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
    const medDx = med(dxs), medDy = med(dys);
    const medianShiftMm = Number(Math.hypot(medDx, medDy).toFixed(4));
    const sortedErrs = [...errs].sort((a, b) => a - b);
    const p95ErrorMm = Number(sortedErrs[Math.min(sortedErrs.length - 1, Math.floor(sortedErrs.length * 0.95))].toFixed(4));
    const rec = {
      layer: cl.layer,
      fileName: cl.fileName,
      matchedCount: errs.length,
      totalRefHoles: refHoles.length,
      medianOffsetMm: { dx: Number(medDx.toFixed(4)), dy: Number(medDy.toFixed(4)) },
      medianShiftMm,
      p95ErrorMm,
      status: medianShiftMm > 0.15 ? 'MISALIGNED' : 'ALIGNED',
    };
    layerRegistrations.push(rec);
    if (errs.length >= 2 && medianShiftMm > 0.15) shiftedLayers.push(rec);
  }

  // Strictly advisory layer BBox difference hint (NEVER triggers CRITICAL!)
  const bboxDiffAdvisory = [];
  const withBounds = copperLayers.filter((c) => c.boundsMm);
  if (withBounds.length >= 2) {
    const refB = withBounds[0].boundsMm;
    for (let i = 1; i < withBounds.length; i++) {
      const b = withBounds[i].boundsMm;
      const dw = Math.abs(b.widthMm - refB.widthMm);
      const dh = Math.abs(b.heightMm - refB.heightMm);
      if (dw > 1.0 || dh > 1.0) {
        bboxDiffAdvisory.push({
          severity: 'INFO',
          layers: [withBounds[0].layer, withBounds[i].layer],
          deltaWidthMm: Number(dw.toFixed(2)),
          deltaHeightMm: Number(dh.toFixed(2)),
          note: '各铜层图形外包框不同属常见现象，仅作初步提示，不作为层间错位判定依据',
        });
      }
    }
  }

  const anyMatched = layerRegistrations.some((r) => r.matchedCount > 0);
  const status = (outOfOutlineLayers.length > 0 || shiftedLayers.length > 0)
    ? 'CRITICAL'
    : !anyMatched
      ? 'UNKNOWN'
      : 'PASS';

  return {
    status,
    outOfOutlineLayers,
    shiftedLayers,
    layerRegistrations,
    bboxDiffAdvisory,
  };
}

/**
 * Full independent Gerber ZIP geometric analysis & optional comparison against .epcb2 geometry.
 */
function analyzeGerberZip(zipPath, { diskPcb = null, hvKeepoutRect = null, clusterTolMm = 0.05, drillOptions = {} } = {}) {
  const zip = extractZipEntries(zipPath);
  if (!zip.ok) return { ok: false, error: zip.error, sha256: zip.sha256 };

  const copperLayers = [];
  const outlineLayers = [];
  const maskLayers = [];
  const drillFiles = [];
  const emptyFiles = [];
  const fileHashes = [];

  for (const entry of zip.entries) {
    if (entry.name.endsWith('/')) continue;
    const cls = classifyGerberFile(entry.name, entry.content || '');
    fileHashes.push({
      name: entry.name,
      kind: cls.kind,
      layer: cls.layer,
      sizeBytes: entry.uncompSize,
      sha256: entry.sha256,
    });
    if (entry.uncompSize === 0) {
      emptyFiles.push(entry.name);
      continue;
    }
    if (cls.kind === 'drill') {
      drillFiles.push(parseExcellonDrill(entry.content || '', entry.name, entry.sha256));
    } else if (cls.kind === 'copper') {
      copperLayers.push(parseGerberLayer(entry.content || '', entry.name));
    } else if (cls.kind === 'outline') {
      outlineLayers.push(parseGerberLayer(entry.content || '', entry.name));
    } else if (cls.kind === 'soldermask') {
      maskLayers.push(parseGerberLayer(entry.content || '', entry.name));
    }
  }

  const outlineBounds = outlineLayers.find((l) => l.boundsMm)?.boundsMm || null;
  const outlineAnalysis = analyzeOutlineContours(outlineLayers, clusterTolMm);
  const drillAudit = analyzeDrillClassificationAndOverlap(drillFiles, drillOptions);
  const layerAlignment = analyzeGerberLayerAlignment(copperLayers, drillFiles, outlineAnalysis);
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
  const missingFormatSpecFiles = [...copperLayers, ...outlineLayers]
    .filter((l) => l.primitiveCount > 0 && !l.formatSpec?.found)
    .map((l) => l.fileName);

  // Compare Gerber geometry against .epcb2 (detects stale/mismatched Gerber or post-export divergence!)
  const edaDiffs = [];
  if (diskPcb) {
    const edaLayerCount = diskPcb.detectedLayerCount || (diskPcb.copperStack ? diskPcb.copperStack.length : null);
    if (edaLayerCount && copperLayers.length && copperLayers.length !== edaLayerCount) {
      edaDiffs.push(`铜层数不一致：Gerber=${copperLayers.length}层 vs .epcb2=${edaLayerCount}层`);
    }
    const edaBb = diskPcb.boardBounds;
    const edaWMil = edaBb?.widthMil ?? (edaBb ? edaBb.x1 - edaBb.x0 : null);
    const edaHMil = edaBb?.heightMil ?? (edaBb ? edaBb.y1 - edaBb.y0 : null);
    if (outlineBounds && edaWMil && edaHMil) {
      const edaW = edaWMil * MIL_TO_MM;
      const edaH = edaHMil * MIL_TO_MM;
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
    fileHashes,
    entryCount: zip.entries.length,
    emptyFiles,
    missingFormatSpecFiles,
    hasTopCopper: copperLayers.some((l) => l.layer === 'top'),
    hasBottomCopper: copperLayers.some((l) => l.layer === 'bottom'),
    copperLayerCount: copperLayers.length,
    hasOutline: outlineLayers.length > 0,
    hasSolderMask: maskLayers.length > 0,
    hasDrill: drillFiles.length > 0,
    outlineBoundsMm: outlineBounds,
    outlineAnalysis,
    drillAudit,
    layerAlignment,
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
  analyzeOutlineContours,
  analyzeDrillClassificationAndOverlap,
  analyzeGerberLayerAlignment,
  analyzeGerberZip,
};
