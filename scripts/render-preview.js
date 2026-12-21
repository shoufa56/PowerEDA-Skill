'use strict';

/**
 * High-precision local SVG + PNG visual renderer for EasyEDA Pro .esch2 and .epcb2 files.
 * Renders true-scale tracks (real line widths!), pads, vias, copper pours, board outline,
 * component labels, and schematic wires + junction dots so engineers and agents can visually
 * inspect layout & routing quality without any GUI screenshot flakiness.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseV3LogDocument, locateProjectFiles } = require('../lib/audit/epcb-parser');

const NET_COLORS = {
  VIN_RAW: '#FF6D00',
  VIN: '#E53935',
  SW: '#FFD600',
  VOUT: '#00E676',
  VRECT: '#FF5252',
  AC_IN: '#E040FB',
  AC_L: '#CE93D8',
  AC_N: '#BA68C8',
  FB: '#40C4FF',
  EN: '#80D8FF',
  BST: '#FFAB40',
  GND: '#43A047',
};

function colorForNet(net, layer) {
  if (NET_COLORS[net]) return NET_COLORS[net];
  return layer === 2 ? '#29B6F6' : '#EF5350';
}

function renderPcbSvg(epcb2Path, title = '', pcbReportPath = null) {
  const rec = parseV3LogDocument(epcb2Path);
  const lines = rec.LINE || [];
  const polylines = rec.POLY || rec.POLYLINE || [];
  const vias = rec.VIA || [];
  const pours = rec.POUR || [];
  const comps = rec.COMPONENT || [];
  const rawPads = rec.PAD || [];
  const attrs = rec.ATTR || [];
  const report = pcbReportPath && fs.existsSync(pcbReportPath)
    ? JSON.parse(fs.readFileSync(pcbReportPath, 'utf8'))
    : null;
  const reportPads = report?.pads || [];
  const mountingHoles = report?.mountingHoles || [];

  const attrByParent = {};
  for (const a of attrs) {
    if (!a.parentId || !a.key) continue;
    (attrByParent[a.parentId] = attrByParent[a.parentId] || {})[a.key] = a.value;
  }

  // Compute bounding box from board outline, pours, lines, and components
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const expand = (x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  if (report?.boardOutlineMil) {
    const b = report.boardOutlineMil;
    expand(b.x0, b.y0); expand(b.x0 + b.width, b.y0 + b.height);
  }
  for (const l of lines) { expand(l.startX, l.startY); expand(l.endX, l.endY); }
  for (const c of comps) { expand(c.x - 100, c.y - 100); expand(c.x + 100, c.y + 100); }
  for (const p of pours) {
    const arr = Array.isArray(p.path?.[0]) ? p.path[0] : (p.path || []);
    for (let i = 0; i < arr.length; i++) {
      if (typeof arr[i] === 'number' && typeof arr[i + 1] === 'number') {
        expand(arr[i], arr[i + 1]); i++;
      }
    }
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 1920; maxY = 1140; }
  const padMargin = 140;
  minX -= padMargin; minY -= padMargin; maxX += padMargin; maxY += padMargin;
  const W = maxX - minX, H = maxY - minY;
  const sx = (x) => (x - minX).toFixed(1);
  const sy = (y) => (maxY - y).toFixed(1);

  const svg = [];
  svg.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W.toFixed(1)} ${H.toFixed(1)}" width="1600" height="${Math.round(1600 * H / W)}" style="background:#0d1117;font-family:Consolas,monospace">`);

  // Subtle 100mil engineering grid inside board
  if (report?.boardOutlineMil) {
    const b = report.boardOutlineMil;
    for (let gx = b.x0; gx <= b.x0 + b.width; gx += 100) {
      svg.push(`<line x1="${sx(gx)}" y1="${sy(b.y0)}" x2="${sx(gx)}" y2="${sy(b.y0 + b.height)}" stroke="#1e293b" stroke-width="1.5"/>`);
    }
    for (let gy = b.y0; gy <= b.y0 + b.height; gy += 100) {
      svg.push(`<line x1="${sx(b.x0)}" y1="${sy(gy)}" x2="${sx(b.x0 + b.width)}" y2="${sy(gy)}" stroke="#1e293b" stroke-width="1.5"/>`);
    }
  }

  // 1. Pours (Bottom GND translucent green first, then Top power copper islands!)
  const sortedPours = [...pours].sort((a, b) => (b.layerId || 0) - (a.layerId || 0));
  for (const p of sortedPours) {
    const pts = [];
    const arr = Array.isArray(p.path?.[0]) ? p.path[0] : (p.path || []);
    for (let i = 0; i < arr.length; i++) {
      if (typeof arr[i] === 'number' && typeof arr[i + 1] === 'number') {
        pts.push(`${sx(arr[i])},${sy(arr[i + 1])}`);
        i++;
      }
    }
    if (pts.length >= 3) {
      const isBot = p.layerId === 2;
      const col = isBot ? '#1b5e20' : colorForNet(p.netName, 1);
      svg.push(`<polygon points="${pts.join(' ')}" fill="${col}" fill-opacity="${isBot ? '0.26' : '0.22'}" stroke="${col}" stroke-width="${isBot ? 4 : 5}" stroke-dasharray="${isBot ? '14,7' : 'none'}"/>`);
    }
  }

  // 2. Board outline (layer 11)
  for (const l of lines) {
    if (l.layerId === 11) {
      svg.push(`<line x1="${sx(l.startX)}" y1="${sy(l.startY)}" x2="${sx(l.endX)}" y2="${sy(l.endY)}" stroke="#FFEE58" stroke-width="8"/>`);
    }
  }
  for (const pl of polylines) {
    if (pl.layerId === 11) {
      const pts = [];
      const arr = Array.isArray(pl.path?.[0]) ? pl.path[0] : (pl.path || pl.polygon || []);
      for (let i = 0; i < arr.length; i++) {
        if (typeof arr[i] === 'number' && typeof arr[i + 1] === 'number') {
          pts.push(`${sx(arr[i])},${sy(arr[i + 1])}`); i++;
        }
      }
      if (pts.length >= 2) svg.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="#FFEE58" stroke-width="8"/>`);
    }
  }

  // 3. Bottom Layer Tracks (layer 2)
  for (const l of lines) {
    if (l.layerId !== 2) continue;
    svg.push(`<line x1="${sx(l.startX)}" y1="${sy(l.startY)}" x2="${sx(l.endX)}" y2="${sy(l.endY)}" stroke="#29B6F6" stroke-width="${Math.max(4, l.width || 10)}" stroke-linecap="round" opacity="0.88"/>`);
  }

  // 4. Top Layer Tracks (layer 1, true scale width!)
  for (const l of lines) {
    if (l.layerId !== 1) continue;
    const col = colorForNet(l.netName, 1);
    svg.push(`<line x1="${sx(l.startX)}" y1="${sy(l.startY)}" x2="${sx(l.endX)}" y2="${sy(l.endY)}" stroke="${col}" stroke-width="${Math.max(4, l.width || 10)}" stroke-linecap="round" opacity="0.93"/>`);
  }

  // 5. True-scale Component Pads (from pcb_report.json) + NPTH Mounting Holes
  for (const pd of reportPads) {
    const px = Number(pd.x), py = Number(pd.y);
    const shape = Array.isArray(pd.pad) ? pd.pad : ['RECT', 36, 36];
    const kind = String(shape[0] || 'RECT').toUpperCase();
    const pw = Number(shape[1]) || 36, ph = Number(shape[2]) || 36;
    const rot = -(Number(pd.rot) || 0);
    const isTh = pd.layer === 12;
    const fill = isTh ? '#FBC02D' : '#CFD8DC';
    const stroke = colorForNet(pd.net, pd.layer);
    if (kind === 'ELLIPSE' || kind === 'CIRCLE') {
      svg.push(`<ellipse cx="${sx(px)}" cy="${sy(py)}" rx="${(pw / 2).toFixed(1)}" ry="${(ph / 2).toFixed(1)}" fill="${fill}" fill-opacity="0.92" stroke="${stroke}" stroke-width="3" transform="rotate(${rot} ${sx(px)} ${sy(py)})"/>`);
      if (isTh) svg.push(`<circle cx="${sx(px)}" cy="${sy(py)}" r="${(Math.min(pw, ph) * 0.28).toFixed(1)}" fill="#0d1117"/>`);
    } else {
      svg.push(`<rect x="${(Number(sx(px)) - pw / 2).toFixed(1)}" y="${(Number(sy(py)) - ph / 2).toFixed(1)}" width="${pw.toFixed(1)}" height="${ph.toFixed(1)}" rx="4" fill="${fill}" fill-opacity="0.92" stroke="${stroke}" stroke-width="3" transform="rotate(${rot} ${sx(px)} ${sy(py)})"/>`);
    }
  }
  for (const mh of mountingHoles) {
    const rDrill = (mh.drillMil || 126) / 2;
    const rKeep = mh.keepoutMil || 115;
    svg.push(`<circle cx="${sx(mh.x)}" cy="${sy(mh.y)}" r="${rKeep}" fill="none" stroke="#90A4AE" stroke-width="3" stroke-dasharray="8,6" opacity="0.65"/>`);
    svg.push(`<circle cx="${sx(mh.x)}" cy="${sy(mh.y)}" r="${rDrill}" fill="#0d1117" stroke="#FFD54F" stroke-width="6"/>`);
    svg.push(`<text x="${sx(mh.x)}" y="${sy(mh.y) + 8}" fill="#FFD54F" font-size="24" text-anchor="middle">${mh.id}</text>`);
  }
  if (!reportPads.length) {
    for (const pd of rawPads) {
      const px = Number(pd.x ?? pd.centerX ?? 0), py = Number(pd.y ?? pd.centerY ?? 0);
      const col = pd.layerId === 12 ? '#FFCA28' : '#ECEFF1';
      svg.push(`<circle cx="${sx(px)}" cy="${sy(py)}" r="16" fill="${col}" fill-opacity="0.8"/>`);
    }
  }

  // 6. Vias (outer ring + dark drill hole)
  for (const v of vias) {
    const rOuter = (Number(v.viaDiameter || 24) / 2).toFixed(1);
    const rHole = (Number(v.holeDiameter || 12) / 2).toFixed(1);
    const col = v.netName === 'GND' ? '#81C784' : '#FFF176';
    svg.push(`<circle cx="${sx(v.centerX)}" cy="${sy(v.centerY)}" r="${rOuter}" fill="${col}" stroke="#263238" stroke-width="2"/>`);
    svg.push(`<circle cx="${sx(v.centerX)}" cy="${sy(v.centerY)}" r="${rHole}" fill="#0d1117"/>`);
  }

  // 7. Component Silkscreen Outlines & Labels
  const padsByRef = {};
  for (const pd of reportPads) (padsByRef[pd.ref] = padsByRef[pd.ref] || []).push(pd);
  for (const c of comps) {
    const ca = attrByParent[c.id] || {};
    const ref = ca.Designator || c.designator || '';
    const cx = Number(c.x ?? 0), cy = Number(c.y ?? 0);
    const rps = padsByRef[ref] || [];
    if (rps.length >= 2) {
      const xs = rps.map((p) => p.x), ys = rps.map((p) => p.y);
      const bx0 = Math.min(...xs) - 24, bx1 = Math.max(...xs) + 24;
      const by0 = Math.min(...ys) - 24, by1 = Math.max(...ys) + 24;
      svg.push(`<rect x="${sx(bx0)}" y="${sy(by1)}" width="${(bx1 - bx0).toFixed(1)}" height="${(by1 - by0).toFixed(1)}" fill="none" stroke="#ECEFF1" stroke-width="3" stroke-dasharray="8,5" opacity="0.55" rx="6"/>`);
      svg.push(`<text x="${sx((bx0 + bx1) / 2)}" y="${sy(by1) - 10}" fill="#FFFFFF" font-size="30" font-weight="bold" text-anchor="middle">${ref}</text>`);
    } else {
      svg.push(`<rect x="${sx(cx - 32)}" y="${sy(cy + 22)}" width="64" height="44" fill="none" stroke="#B0BEC5" stroke-width="3" stroke-dasharray="6,4" opacity="0.7"/>`);
      svg.push(`<text x="${sx(cx)}" y="${sy(cy) - 28}" fill="#FFFFFF" font-size="30" font-weight="bold" text-anchor="middle">${ref}</text>`);
    }
  }

  // Legend, Dimensions & Title
  const dimText = report?.boardOutlineMil
    ? ` | ${(report.boardOutlineMil.width * 0.0254).toFixed(1)}×${(report.boardOutlineMil.height * 0.0254).toFixed(1)}mm | DRC=${report.edaVerification?.drcCount ?? '?'} | Rats=${report.edaVerification?.ratlinesTotal ?? '?'}`
    : '';
  svg.push(`<text x="24" y="48" fill="#FFFFFF" font-size="36" font-weight="bold">${title || path.basename(epcb2Path)}${dimText}</text>`);
  const legend = [['VIN', '#E53935'], ['SW', '#FFD600'], ['VOUT', '#00E676'], ['FB', '#40C4FF'], ['GND(Bot)', '#43A047'], ['AC', '#E040FB'], ['BotTrk', '#29B6F6']];
  legend.forEach(([k, col], idx) => {
    const lx = 24 + idx * 180;
    svg.push(`<rect x="${lx}" y="${H - 52}" width="24" height="16" fill="${col}"/><text x="${lx + 32}" y="${H - 38}" fill="#CFD8DC" font-size="24">${k}</text>`);
  });

  svg.push('</svg>');
  return svg.join('\n');
}

function renderSchSvg(esch2Path, title = '') {
  const rec = parseV3LogDocument(esch2Path);
  const lines = rec.LINE || [];
  const comps = rec.COMPONENT || [];
  const attrs = rec.ATTR || [];
  const rects = rec.RECT || rec.RECTANGLE || [];
  const texts = rec.TEXT || [];

  const attrByParent = {};
  for (const a of attrs) {
    if (!a.parentId || !a.key) continue;
    (attrByParent[a.parentId] = attrByParent[a.parentId] || {})[a.key] = a.value;
  }

  const minX = 60, minY = 100, maxX = 1140, maxY = 770;
  const W = maxX - minX, H = maxY - minY;
  const sx = (x) => (x - minX).toFixed(1);
  const sy = (y) => (maxY - y).toFixed(1);

  const svg = [];
  svg.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="1600" height="${Math.round(1600 * H / W)}" style="background:#FFFFFF;font-family:Consolas,sans-serif">`);
  svg.push(`<rect x="2" y="2" width="${W - 4}" height="${H - 4}" fill="none" stroke="#90A4AE" stroke-width="2"/>`);

  // Module rectangles (standalone RECT records with partId === '' and dotX1/dotY1/dotX2/dotY2)
  for (const r of rects) {
    if (r.partId) continue;
    const x1 = Number(r.dotX1 ?? r.x ?? r.startX ?? 0);
    const y1 = Number(r.dotY1 ?? r.y ?? r.startY ?? 0);
    const x2 = Number(r.dotX2 ?? (x1 + (r.width || 0)));
    const y2 = Number(r.dotY2 ?? (y1 + (r.height || 0)));
    const rx = Math.min(x1, x2), ry = Math.min(y1, y2);
    const rw = Math.abs(x2 - x1), rh = Math.abs(y2 - y1);
    if (rw > 40 && rh > 40 && rx >= 50 && rx < 1150) {
      svg.push(`<rect x="${sx(rx)}" y="${sy(ry + rh)}" width="${rw}" height="${rh}" fill="#F8FAFC" fill-opacity="0.55" stroke="#90A4AE" stroke-width="1.5" stroke-dasharray="6,4" rx="4"/>`);
    }
  }

  // Wires (LINE with lineGroup) + compute junction dots (degree >= 3)
  const deg = new Map();
  const incDeg = (x, y) => {
    const k = `${Number(x).toFixed(1)},${Number(y).toFixed(1)}`;
    deg.set(k, (deg.get(k) || 0) + 1);
  };
  for (const l of lines) {
    if (!l.lineGroup) continue;
    svg.push(`<line x1="${sx(l.startX)}" y1="${sy(l.startY)}" x2="${sx(l.endX)}" y2="${sy(l.endY)}" stroke="#1565C0" stroke-width="2.2" stroke-linecap="round"/>`);
    incDeg(l.startX, l.startY);
    incDeg(l.endX, l.endY);
  }
  for (const [k, d] of deg.entries()) {
    if (d >= 3) {
      const [x, y] = k.split(',').map(Number);
      svg.push(`<circle cx="${sx(x)}" cy="${sy(y)}" r="3.5" fill="#1565C0"/>`);
    }
  }

  // Components
  for (const c of comps) {
    const ca = attrByParent[c.id] || {};
    const ref = ca.Designator || '';
    const nm = ca.Name || '';
    const cx = Number(c.x ?? 0), cy = Number(c.y ?? 0);
    if (cx < 50 || cx > 1150 || cy < 80 || cy > 760) continue;
    const isFlag = !ref || ref.startsWith('GND') || nm === 'GND' || nm === 'POWER';
    if (isFlag) {
      svg.push(`<circle cx="${sx(cx)}" cy="${sy(cy)}" r="4" fill="#D32F2F"/>`);
      svg.push(`<text x="${sx(cx)}" y="${sy(cy) + 14}" fill="#B71C1C" font-size="11" text-anchor="middle">${ca.Net || nm || ref}</text>`);
    } else {
      svg.push(`<rect x="${sx(cx - 18)}" y="${sy(cy + 16)}" width="36" height="32" fill="#FFF8E1" stroke="#BF360C" stroke-width="1.8" rx="3"/>`);
      svg.push(`<text x="${sx(cx)}" y="${sy(cy) + 4}" fill="#BF360C" font-size="12" font-weight="bold" text-anchor="middle">${ref}</text>`);
    }
  }

  // Net labels & title texts
  for (const a of attrs) {
    if (a.key === 'Net' && a.value && Number.isFinite(a.x) && Number.isFinite(a.y) && a.x > 60 && a.x < 1140) {
      svg.push(`<rect x="${sx(a.x) - 2}" y="${sy(a.y) - 12}" width="${a.value.length * 7 + 8}" height="14" fill="#E3F2FD" rx="2"/>`);
      svg.push(`<text x="${sx(a.x) + 2}" y="${sy(a.y) - 1}" fill="#0D47A1" font-size="11" font-weight="bold">${a.value}</text>`);
    }
  }
  for (const t of texts) {
    const str = t.value ?? t.text;
    if (str && Number.isFinite(t.x) && Number.isFinite(t.y) && t.x > 60 && t.x < 1140) {
      svg.push(`<text x="${sx(t.x)}" y="${sy(t.y)}" fill="#37474F" font-size="11.5" font-weight="bold">${String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`);
    }
  }
  if (title) svg.push(`<text x="12" y="20" fill="#263238" font-size="15" font-weight="bold">${title}</text>`);

  svg.push('</svg>');
  return svg.join('\n');
}

function svgToPngWithEdge(svgPath, pngPath, width = 1600, height = 1050) {
  const edgePaths = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ];
  const edge = edgePaths.find((p) => fs.existsSync(p));
  if (!edge) return null;
  const htmlPath = svgPath.replace(/\.svg$/, '.html');
  const svgContent = fs.readFileSync(svgPath, 'utf8');
  fs.writeFileSync(htmlPath, `<!doctype html><html><body style="margin:0;padding:0;overflow:hidden;background:#0f1419">${svgContent}</body></html>`, 'utf8');
  const fileUrl = 'file:///' + path.resolve(htmlPath).replace(/\\/g, '/');
  spawnSync(edge, [
    '--headless=new',
    '--disable-gpu',
    `--window-size=${width},${height}`,
    `--screenshot=${path.resolve(pngPath)}`,
    fileUrl,
  ], { timeout: 20000 });
  try { fs.unlinkSync(htmlPath); } catch {}
  return fs.existsSync(pngPath) ? pngPath : null;
}

function renderProjectPreviews(eprj3Path, outDir, prefix, pcbReportPath = null) {
  fs.mkdirSync(outDir, { recursive: true });
  const files = locateProjectFiles(eprj3Path);
  const res = {};
  if (files.schs.length) {
    const svg = renderSchSvg(files.schs[0], `${prefix} Schematic`);
    const svgPath = path.join(outDir, `${prefix}_sch.svg`);
    const pngPath = path.join(outDir, `${prefix}_sch.png`);
    fs.writeFileSync(svgPath, svg, 'utf8');
    res.schSvg = svgPath;
    res.schPng = svgToPngWithEdge(svgPath, pngPath, 1600, 1000);
  }
  if (files.pcbs.length) {
    const svg = renderPcbSvg(files.pcbs[0], `${prefix} PCB`, pcbReportPath);
    const svgPath = path.join(outDir, `${prefix}_pcb.svg`);
    const pngPath = path.join(outDir, `${prefix}_pcb.png`);
    fs.writeFileSync(svgPath, svg, 'utf8');
    res.pcbSvg = svgPath;
    res.pcbPng = svgToPngWithEdge(svgPath, pngPath, 1600, 1050);
  }
  return res;
}

if (require.main === module) {
  const [eprj3, outDir, prefix, pcbReport] = process.argv.slice(2);
  console.log(JSON.stringify(renderProjectPreviews(eprj3, outDir || 'out/previews', prefix || 'preview', pcbReport || null), null, 2));
}

module.exports = { renderPcbSvg, renderSchSvg, renderProjectPreviews };
