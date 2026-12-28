'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EdaClient, toForwardSlash } = require('./client');
const { extractZipEntries, parseGerberLayer, parseExcellonDrill } = require('../safety/gerber-parser');

const DEFAULT_FORMATS = ['gerber', 'bom', 'pnp', 'step'];
const SUPPORTED_FORMATS = new Set(DEFAULT_FORMATS);
const FAB_UPLOAD_FORMATS = new Set(['gerber', 'bom', 'pnp']);
const REVIEW_ONLY_EXTENSIONS = new Set(['.eprj3', '.epcb2', '.esch2', '.step', '.stp', '.html', '.png', '.jpg', '.jpeg', '.md', '.json', '.log', '.cir']);
const PROJECT_ARCHIVE_ENTRY_RE = /\.(eprj3|epcb2|esch2)$/i;

// Strict layer matchers for real RS-274X / Gerber X2 / Excellon archives (never matches README.txt!)
const TOP_COPPER_RE = /(?:^|\/)(?:[^/]+\.gtl|[^/]*(?:toplayer|top_copper|f[._-]?cu)[^/]*\.(?:gbr|gtl))$/i;
const BOT_COPPER_RE = /(?:^|\/)(?:[^/]+\.gbl|[^/]*(?:bottomlayer|bottom_copper|b[._-]?cu)[^/]*\.(?:gbr|gbl))$/i;
const INNER_L1_RE = /(?:^|\/)(?:[^/]+\.(?:g1|gl2|gp1)|[^/]*(?:innerlayer1|inner1|in1[._-]?cu|l2)[^/]*\.(?:gbr|g1|gp1))$/i;
const INNER_L2_RE = /(?:^|\/)(?:[^/]+\.(?:g2|gl3|gp2)|[^/]*(?:innerlayer2|inner2|in2[._-]?cu|l3)[^/]*\.(?:gbr|g2|gp2))$/i;
const OUTLINE_RE = /(?:^|\/)(?:[^/]+\.(?:gko|gm1|gm13)|[^/]*(?:outline|boardoutline|edge[._-]?cuts)[^/]*\.(?:gbr|gko|gm1))$/i;
const DRILL_RE = /(?:^|\/)(?:[^/]+\.(?:drl|xln|ncd)|[^/]*(?:drill|pth|npth)[^/]*\.txt)$/i;
const GERBER_HEADER_RE = /%FS|%MO|%ADD|G04|M02\*/i;
const EXCELLON_HEADER_RE = /M48|METRIC|INCH|T\d+C/i;

function validateGerberLayerEntry(entry, label) {
  if (!entry) return { ok: false, reason: `missing ${label}` };
  const text = typeof entry.content === 'string' ? entry.content : '';
  if (!entry.uncompSize || entry.uncompSize <= 0 || text.trim().length === 0) {
    return { ok: false, reason: `${label} (${entry.name}) is empty (0 bytes)` };
  }
  if (!GERBER_HEADER_RE.test(text)) {
    return { ok: false, reason: `${label} (${entry.name}) missing valid RS-274X/X2 Gerber format directives` };
  }
  const parsed = parseGerberLayer(text);
  const primCount = parsed?.primitives?.length || 0;
  if (primCount <= 0) {
    return { ok: false, reason: `${label} (${entry.name}) contains 0 drawable copper/outline primitives` };
  }
  return { ok: true, primCount };
}

const NPTH_DRILL_NAME_RE = /(?:^|[\/._-])(?:npth|non[._-]?plated)(?:$|[\/._-])/i;

function validateDrillEntries(entries, { expectedMinPthCount = null, requirePth = true } = {}) {
  if (!entries.length) return { ok: false, reason: 'missing DRL(Drill)' };
  const pthCoords = new Set();
  const npthCoords = new Set();
  let pthFileCount = 0;
  let npthFileCount = 0;
  const emptyFiles = [];
  let hasValidHeader = false;
  const coordKey = (h) => `${Math.round(Number(h.x ?? h.x1 ?? 0) * 20)},${Math.round(Number(h.y ?? h.y1 ?? 0) * 20)}`;

  for (const entry of entries) {
    const text = typeof entry.content === 'string' ? entry.content : '';
    if (!entry.uncompSize || entry.uncompSize <= 0 || text.trim().length === 0) {
      emptyFiles.push(entry.name);
      continue;
    }
    if (EXCELLON_HEADER_RE.test(text)) hasValidHeader = true;
    const isNpth = NPTH_DRILL_NAME_RE.test(entry.normName || entry.name || '') || /%TF\.FileFunction,NonPlated/i.test(text);
    const parsed = parseExcellonDrill(text);
    const items = [...(parsed?.holes || []), ...(parsed?.slots || [])];
    if (isNpth) {
      npthFileCount++;
      for (const h of items) npthCoords.add(coordKey(h));
    } else {
      pthFileCount++;
      for (const h of items) pthCoords.add(coordKey(h));
    }
  }

  const uniquePthCount = pthCoords.size;
  const uniqueNpthCount = npthCoords.size;

  if (emptyFiles.length === entries.length) {
    return { ok: false, reason: `DRL(Drill) file(s) are empty (0 bytes): ${emptyFiles.join(', ')}` };
  }
  if (!hasValidHeader) {
    return { ok: false, reason: `DRL(Drill) missing valid Excellon header (M48/METRIC/INCH/T..C)` };
  }
  if (uniquePthCount + uniqueNpthCount <= 0) {
    return { ok: false, reason: `DRL(Drill) contains 0 drill holes/slots` };
  }
  if (requirePth && (pthFileCount === 0 || uniquePthCount === 0)) {
    return {
      ok: false,
      reason: `DRL(PTH) missing plated through-hole drill data (found 0 PTH holes and ${uniqueNpthCount} NPTH hole(s) across ${npthFileCount} NPTH file(s))`,
    };
  }
  if (expectedMinPthCount != null && Number(expectedMinPthCount) > 0 && uniquePthCount < Number(expectedMinPthCount)) {
    return {
      ok: false,
      reason: `DRL(PTH) unique plated hole count (${uniquePthCount}) < PCB expected PTH vias+pads (${expectedMinPthCount})`,
    };
  }
  return { ok: true, uniquePthCount, uniqueNpthCount, totalHoles: uniquePthCount + uniqueNpthCount };
}

function sha256OfFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * Decode CSV/TSV buffer that may be UTF-16LE (with FF FE BOM, as emitted by JLCEDA Pro)
 * or UTF-8 (with or without EF BB BF BOM).
 */
function decodeTabularBuffer(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.slice(2).toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }
  return buf.toString('utf8');
}

/**
 * Verify integrity of an exported manufacturing artifact on disk.
 * Pure, deterministic check usable both after live export and in unit tests.
 */
function verifyExportedArtifact(filePath, format, { expectedLayers = null, expectedMinPthCount = null, requirePth = true } = {}) {
  const result = {
    format,
    filePath,
    fileName: filePath ? path.basename(filePath) : null,
    exists: false,
    sizeBytes: 0,
    valid: false,
    checks: [],
    errors: [],
  };

  if (!filePath || !fs.existsSync(filePath)) {
    result.errors.push('Exported file does not exist on disk');
    return result;
  }

  const stat = fs.statSync(filePath);
  result.exists = true;
  result.sizeBytes = stat.size;
  if (stat.size <= 0) {
    result.errors.push('Exported file is empty (0 bytes)');
    return result;
  }

  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const isZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

  if (format === 'gerber') {
    if (!isZip) {
      result.errors.push('Gerber archive missing ZIP magic header (PK\\x03\\x04)');
    } else {
      result.checks.push('ZIP header verified');
      const zipInfo = extractZipEntries(filePath);
      if (!zipInfo || !zipInfo.ok) {
        result.errors.push(`Gerber ZIP failed full archive parsing (${zipInfo?.error || 'corrupt or truncated ZIP'})`);
      } else {
        const entries = (zipInfo.entries || []).map((e) => ({ ...e, normName: String(e.name || '').replace(/\\/g, '/') }));
        if (entries.length === 0) {
          result.errors.push('Gerber ZIP contains 0 entries');
        } else {
          // 1. Unconditionally reject any archive containing EDA source files (.eprj3/.epcb2/.esch2)
          const projectFiles = entries.filter((e) => PROJECT_ARCHIVE_ENTRY_RE.test(e.normName)).map((e) => e.normName);
          if (projectFiles.length > 0) {
            result.errors.push(
              `ZIP archive contains EDA project source files (${projectFiles.slice(0, 3).join(', ')}) — DO NOT upload to PCB fab!`
            );
          }

          // 2. Verify required manufacturing layers exist AND contain real non-empty drawable geometry / drill holes
          const topEntry = entries.find((e) => TOP_COPPER_RE.test(e.normName));
          const botEntry = entries.find((e) => BOT_COPPER_RE.test(e.normName));
          const outlineEntry = entries.find((e) => OUTLINE_RE.test(e.normName));
          const drillEntries = entries.filter((e) => DRILL_RE.test(e.normName));
          const inner1Entry = entries.find((e) => INNER_L1_RE.test(e.normName));
          const inner2Entry = entries.find((e) => INNER_L2_RE.test(e.normName));

          const missingLayers = [];
          const contentErrors = [];
          const checkLayer = (entry, label) => {
            if (!entry) { missingLayers.push(label); return null; }
            const v = validateGerberLayerEntry(entry, label);
            if (!v.ok) contentErrors.push(v.reason);
            return v;
          };

          const topCheck = checkLayer(topEntry, 'GTL(Top Copper)');
          const botCheck = checkLayer(botEntry, 'GBL(Bottom Copper)');
          const outlineCheck = checkLayer(outlineEntry, 'GKO/GM1(Board Outline)');

          let drillCheck = null;
          if (!drillEntries.length) {
            missingLayers.push('DRL(Drill)');
          } else {
            drillCheck = validateDrillEntries(drillEntries, { expectedMinPthCount, requirePth });
            if (!drillCheck.ok) contentErrors.push(drillCheck.reason);
          }

          let inner1Check = null;
          let inner2Check = null;
          if (Number(expectedLayers || 2) >= 4) {
            inner1Check = checkLayer(inner1Entry, 'G1(Inner Copper 1)');
            inner2Check = checkLayer(inner2Entry, 'G2(Inner Copper 2)');
          } else {
            // Even if expectedLayers is omitted, validate G1/G2 content whenever present (rejects blank 0-byte inner files!)
            if (inner1Entry) inner1Check = checkLayer(inner1Entry, 'G1(Inner Copper 1)');
            if (inner2Entry) inner2Check = checkLayer(inner2Entry, 'G2(Inner Copper 2)');
          }

          if (missingLayers.length > 0) {
            result.errors.push(`Gerber ZIP missing mandatory manufacturing layer(s): ${missingLayers.join(', ')}`);
          }
          for (const ce of contentErrors) {
            result.errors.push(`Gerber content invalid: ${ce}`);
          }
          if (missingLayers.length === 0 && contentErrors.length === 0) {
            const layerSummary = ['GTL', 'GBL', ...(inner1Entry ? ['G1'] : []), ...(inner2Entry ? ['G2'] : []), 'Outline', 'Drill'];
            const totalPrims = (topCheck?.primCount || 0) + (botCheck?.primCount || 0) + (inner1Check?.primCount || 0) + (inner2Check?.primCount || 0);
            result.checks.push(
              `layers=${layerSummary.join('+')}`,
              `copperPrims=${totalPrims}`,
              `outlinePrims=${outlineCheck?.primCount || 0}`,
              `pthHoles=${drillCheck?.uniquePthCount || 0}`,
              `npthHoles=${drillCheck?.uniqueNpthCount || 0}`,
              `entries=${entries.length}`
            );
          }
        }
      }
    }
    if (stat.size < 128) {
      result.errors.push(`Gerber ZIP suspiciously small (${stat.size} bytes)`);
    } else {
      result.checks.push(`size=${stat.size}B`);
    }
  } else if (format === 'bom' || format === 'pnp') {
    if (ext === '.xlsx') {
      if (!isZip) {
        result.errors.push(`${format.toUpperCase()} XLSX missing ZIP/OOXML magic header`);
      } else {
        result.checks.push('XLSX OOXML header verified');
      }
      if (stat.size < 512) {
        result.errors.push(`${format.toUpperCase()} XLSX suspiciously small (${stat.size} bytes)`);
      } else {
        result.checks.push(`size=${stat.size}B`);
      }
    } else {
      const text = decodeTabularBuffer(buf);
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length < 2) {
        result.errors.push(`${format.toUpperCase()} tabular file has fewer than 2 non-empty lines (${lines.length})`);
      } else {
        result.checks.push(`rows=${lines.length - 1} (header + data)`);
      }
    }
  } else if (format === 'step') {
    const head = buf.slice(0, Math.min(buf.length, 4096)).toString('ascii');
    const tail = buf.slice(Math.max(0, buf.length - 4096)).toString('ascii');
    if (!head.includes('ISO-10303-21')) {
      result.errors.push('STEP file missing ISO-10303-21 header');
    } else {
      result.checks.push('ISO-10303-21 header verified');
    }
    if (!tail.includes('END-ISO-10303-21')) {
      result.errors.push('STEP file missing END-ISO-10303-21 trailer');
    } else {
      result.checks.push('END-ISO-10303-21 trailer verified');
    }
  } else {
    result.errors.push(`Unsupported artifact format: ${format}`);
  }

  result.valid = result.errors.length === 0;
  return result;
}

function parseFormatsList(formatsInput) {
  if (!formatsInput) return [...DEFAULT_FORMATS];
  const raw = Array.isArray(formatsInput)
    ? formatsInput
    : String(formatsInput).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!raw.length) return [...DEFAULT_FORMATS];
  const invalid = raw.filter((f) => !SUPPORTED_FORMATS.has(f));
  if (invalid.length) {
    throw new Error(`Unsupported export format(s): ${invalid.join(', ')}. Supported: ${DEFAULT_FORMATS.join(', ')}`);
  }
  return Array.from(new Set(raw));
}

/**
 * Validate that a `fab_upload/` directory strictly contains ONLY allowed PCB/SMT factory upload files
 * (Gerber ZIP, BOM, PickAndPlace, and README) and NEVER engineering review archives or EDA project files.
 */
function validateFabUploadDirectory(fabUploadDir, { expectedLayers = null, expectedMinPthCount = null } = {}) {
  const violations = [];
  if (!fabUploadDir || !fs.existsSync(fabUploadDir)) {
    return { ok: false, violations: ['FAB_UPLOAD_DIR_MISSING'] };
  }
  const files = fs.readdirSync(fabUploadDir);
  for (const name of files) {
    const full = path.join(fabUploadDir, name);
    if (fs.statSync(full).isDirectory()) {
      violations.push(`UNEXPECTED_SUBDIR: ${name}`);
      continue;
    }
    if (name === '00_FAB_UPLOAD_ONLY_README.txt') continue;
    const lower = name.toLowerCase();
    const ext = path.extname(lower);
    if (REVIEW_ONLY_EXTENSIONS.has(ext)) {
      violations.push(`FORBIDDEN_REVIEW_FILE_IN_FAB_UPLOAD: ${name}`);
      continue;
    }
    if (/(-design|-complete|-review)\.zip$/i.test(lower)) {
      violations.push(`PROJECT_ARCHIVE_IN_FAB_UPLOAD: ${name}`);
      continue;
    }
    if (ext === '.zip') {
      const v = verifyExportedArtifact(full, 'gerber', { expectedLayers, expectedMinPthCount });
      if (!v.valid) {
        violations.push(`INVALID_GERBER_ZIP(${name}): ${v.errors.join('; ')}`);
      }
    }
  }
  return { ok: violations.length === 0, violations, fileCount: files.length };
}

/**
 * Physically separate factory upload artifacts (`fab_upload/`) from engineering review artifacts
 * (`review_pack/`) and emit a SHA-256 `delivery_manifest.json` so users never upload a design/review
 * archive to a PCB/SMT manufacturer by mistake.
 */
function packageFabDelivery({
  outDir,
  projectName,
  artifacts = {},
  extraReviewFiles = [],
  expectedLayers = null,
  expectedMinPthCount = null,
  releaseMode = false,
  releaseVerification = null,
}) {
  const rootDir = path.resolve(outDir);
  const fabUploadDir = path.join(rootDir, 'fab_upload');
  const reviewPackDir = path.join(rootDir, 'review_pack');

  // Recreate clean segregated delivery folders so stale files never linger
  fs.rmSync(fabUploadDir, { recursive: true, force: true });
  fs.rmSync(reviewPackDir, { recursive: true, force: true });
  fs.mkdirSync(fabUploadDir, { recursive: true });
  fs.mkdirSync(reviewPackDir, { recursive: true });

  const fabFiles = [];
  const reviewFiles = [];

  for (const [fmt, art] of Object.entries(artifacts || {})) {
    if (!art || !art.filePath || !fs.existsSync(art.filePath)) continue;
    const fileName = path.basename(art.filePath);
    if (FAB_UPLOAD_FORMATS.has(fmt) && art.passed !== false && art.valid !== false) {
      const dest = path.join(fabUploadDir, fileName);
      fs.copyFileSync(art.filePath, dest);
      fabFiles.push({
        format: fmt,
        fileName,
        path: dest,
        usage: fmt === 'gerber' ? 'PCB_FAB_UPLOAD' : fmt === 'bom' ? 'SMT_BOM_UPLOAD' : 'SMT_PNP_UPLOAD',
        sha256: sha256OfFile(dest),
        sizeBytes: fs.statSync(dest).size,
      });
    } else {
      const dest = path.join(reviewPackDir, fileName);
      fs.copyFileSync(art.filePath, dest);
      reviewFiles.push({
        format: fmt,
        fileName,
        path: dest,
        usage: 'ENGINEERING_REVIEW_ONLY',
        sha256: sha256OfFile(dest),
        sizeBytes: fs.statSync(dest).size,
      });
    }
  }

  for (const extraPath of extraReviewFiles || []) {
    if (!extraPath || !fs.existsSync(extraPath)) continue;
    const fileName = path.basename(extraPath);
    const dest = path.join(reviewPackDir, fileName);
    fs.copyFileSync(extraPath, dest);
    reviewFiles.push({
      format: 'review',
      fileName,
      path: dest,
      usage: 'ENGINEERING_REVIEW_ONLY',
      sha256: sha256OfFile(dest),
      sizeBytes: fs.statSync(dest).size,
    });
  }

  const fabReadme = [
    `PowerEDA 制板/SMT 唯一上传目录 (FAB UPLOAD ONLY) — ${projectName}`,
    `导出模式: ${releaseMode ? 'FORMAL_RELEASE_SIGNED_OFF (已通过正式安全与仿真门禁)' : 'DEBUG_ONLY (仅限打样/调试，未经正式生产签核)'}`,
    '',
    '=== 请仅上传以下文件到嘉立创打板/SMT 网站 ===',
    ...fabFiles.map((f) => `- [${f.usage}] ${f.fileName}  (SHA-256: ${f.sha256.slice(0, 16)}, ${f.sizeBytes} B)`),
    '',
    '注意：review_pack/ 中的 3D STEP、安全审查、仿真报告、实拍图与工程文件严禁上传至板厂！',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(fabUploadDir, '00_FAB_UPLOAD_ONLY_README.txt'), fabReadme, 'utf8');

  const reviewReadme = [
    `PowerEDA 工程复核资料包 (DO NOT UPLOAD TO PCB FAB) — ${projectName}`,
    '',
    '本目录仅用于工程师内部评审、3D 结构装配检查、安全签核与仿真复核，严禁直接上传到板厂下单！',
    ...reviewFiles.map((f) => `- [${f.format}] ${f.fileName}  (SHA-256: ${f.sha256.slice(0, 16)}, ${f.sizeBytes} B)`),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(reviewPackDir, '00_DO_NOT_UPLOAD_TO_FAB.txt'), reviewReadme, 'utf8');

  const fabDirCheck = validateFabUploadDirectory(fabUploadDir, { expectedLayers, expectedMinPthCount });
  const deliveryManifest = {
    schemaVersion: 'powereda-delivery-package/v1',
    generatedAt: new Date().toISOString(),
    projectName,
    releaseMode: Boolean(releaseMode),
    releaseGatePassed: releaseMode ? Boolean(releaseVerification?.ok) : null,
    fabUploadDir,
    reviewPackDir,
    fabUploadValidation: fabDirCheck,
    fabFiles,
    reviewFiles,
  };
  const deliveryManifestPath = path.join(rootDir, `${projectName}_delivery_manifest.json`);
  fs.writeFileSync(deliveryManifestPath, JSON.stringify(deliveryManifest, null, 2), 'utf8');
  deliveryManifest.deliveryManifestPath = deliveryManifestPath;
  return deliveryManifest;
}

/**
 * Export manufacturing files (Gerber ZIP, BOM, Pick & Place, 3D STEP) directly via official
 * JLCEDA Pro CLI (`pcb_ManufactureData` + `sys_FileSystem.saveFileToFileSystem`),
 * verify every exported artifact on disk, and optionally run `lceda-pro format validate`.
 */
async function exportManufacturingFiles({
  eprj3Path,
  projectId = null,
  outDir,
  prefix = null,
  formats = DEFAULT_FORMATS,
  bomFormat = 'csv',
  pnpFormat = 'csv',
  pnpUnit = 'mm',
  stepElements = ['Component Model'],
  headless = true,
  validateFormat = true,
  releaseMode = false,
  releaseVerification = null,
  extraReviewFiles = [],
  expectedLayers = null,
  expectedMinPthCount = null,
  edaClient = null,
}) {
  if (!eprj3Path || !fs.existsSync(eprj3Path)) {
    throw new Error(`Project .eprj3 path does not exist: ${eprj3Path}`);
  }
  let resolvedLayers = expectedLayers ? Number(expectedLayers) : null;
  let resolvedMinPth = expectedMinPthCount != null ? Number(expectedMinPthCount) : null;
  if (!resolvedLayers || resolvedMinPth == null) {
    try {
      const { locateProjectFiles, analyzeEpcb2Geometry } = require('../audit/epcb-parser');
      const files = locateProjectFiles(eprj3Path);
      if (files.pcbs.length) {
        const g = analyzeEpcb2Geometry(files.pcbs[0]);
        if (!resolvedLayers && g?.detectedLayerCount) resolvedLayers = g.detectedLayerCount;
        if (resolvedMinPth == null && typeof g?.expectedPthHoleCount === 'number' && g.expectedPthHoleCount > 0) {
          resolvedMinPth = g.expectedPthHoleCount;
        }
      }
    } catch {}
  }
  const targetFormats = parseFormatsList(formats);
  const normBomExt = String(bomFormat || 'csv').toLowerCase() === 'xlsx' ? 'xlsx' : 'csv';
  const normPnpExt = String(pnpFormat || 'csv').toLowerCase() === 'xlsx' ? 'xlsx' : 'csv';
  const normPnpUnit = String(pnpUnit || 'mm').toLowerCase() === 'mil' ? 'mil' : 'mm';

  const resolvedOutDir = path.resolve(outDir || path.join(path.dirname(eprj3Path), 'manufacturing'));
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const basePrefix = prefix || path.basename(eprj3Path, path.extname(eprj3Path));
  const client = edaClient || new EdaClient();

  let formatValidation = null;
  if (validateFormat && typeof client.validateProjectFormat === 'function') {
    formatValidation = client.validateProjectFormat(eprj3Path, { lenient: true });
  }

  const targetPaths = {
    gerber: path.join(resolvedOutDir, `${basePrefix}_Gerber.zip`),
    bom: path.join(resolvedOutDir, `${basePrefix}_BOM.${normBomExt}`),
    pnp: path.join(resolvedOutDir, `${basePrefix}_PickAndPlace.${normPnpExt}`),
    step: path.join(resolvedOutDir, `${basePrefix}_3D.step`),
  };

  // Remove stale target files before exporting so verification never reads old outputs
  for (const fmt of targetFormats) {
    if (fs.existsSync(targetPaths[fmt])) {
      try { fs.unlinkSync(targetPaths[fmt]); } catch {}
    }
  }

  const exportDetails = await client.withSession(async (sid) => {
    const loaded = client.waitProjectLoaded(sid, 45000, projectId);
    const openCode = `
      const { pcbUuid } = __CLI__.args;
      const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
      if (!tabId || !(await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000))) {
        throw new Error('PCB document failed to load for manufacturing export');
      }
      await eda.dmt_EditorControl.activateDocument(tabId);
      await new Promise(r => setTimeout(r, 800));
      return { tabId };
    `;
    client.invoke(sid, openCode, { pcbUuid: loaded.pcb.uuid }, 90000);

    const singleExportCode = `
      const { fmt, basePrefix, destPath, normBomExt, normPnpExt, normPnpUnit, stepElements } = __CLI__.args;
      async function saveArtifact(fileObj, target) {
        if (!fileObj) return { ok: false, reason: 'EDA API returned undefined/null File' };
        const saved = await eda.sys_FileSystem.saveFileToFileSystem(target, fileObj);
        return {
          ok: Boolean(saved),
          apiFileName: fileObj.name || null,
          apiFileSize: typeof fileObj.size === 'number' ? fileObj.size : null,
          apiFileType: fileObj.type || null,
          reason: saved ? null : 'saveFileToFileSystem returned false',
        };
      }
      try {
        let fileObj = null;
        if (fmt === 'gerber') {
          fileObj = await eda.pcb_ManufactureData.getGerberFile(basePrefix + '_Gerber');
        } else if (fmt === 'bom') {
          fileObj = await eda.pcb_ManufactureData.getBomFile(basePrefix + '_BOM', normBomExt);
        } else if (fmt === 'pnp') {
          fileObj = await eda.pcb_ManufactureData.getPickAndPlaceFile(basePrefix + '_PickAndPlace', normPnpExt, normPnpUnit);
        } else if (fmt === 'step') {
          fileObj = await eda.pcb_ManufactureData.get3DFile(
            basePrefix + '_3D',
            'step',
            stepElements,
            'Outfit',
            true
          );
        }
        return await saveArtifact(fileObj, destPath);
      } catch (err) {
        return { ok: false, reason: err && err.message ? err.message : String(err) };
      }
    `;

    const results = {};
    for (const fmt of targetFormats) {
      try {
        results[fmt] = client.invoke(sid, singleExportCode, {
          fmt,
          basePrefix,
          destPath: toForwardSlash(targetPaths[fmt]),
          normBomExt,
          normPnpExt,
          normPnpUnit,
          stepElements,
        }, fmt === 'step' ? 120000 : 60000);
      } catch (err) {
        results[fmt] = { ok: false, reason: err.message };
      }
    }
    return { project: basePrefix, results };
  }, {
    projectPath: eprj3Path,
    // JLCEDA Pro's 3D STEP engine requires a visible WebGL renderer (headless: true hangs on get3DFile)
    headless: targetFormats.includes('step') ? false : Boolean(headless),
    keepOpen: false,
  });

  const artifacts = {};
  const failedArtifacts = [];
  for (const fmt of targetFormats) {
    const apiMeta = exportDetails?.results?.[fmt] || { ok: false, reason: 'No export result returned' };
    const verification = verifyExportedArtifact(targetPaths[fmt], fmt, {
      expectedLayers: resolvedLayers,
      expectedMinPthCount: resolvedMinPth,
    });
    const passed = Boolean(apiMeta.ok && verification.valid);
    artifacts[fmt] = {
      ...verification,
      apiMeta,
      passed,
    };
    if (!passed) {
      failedArtifacts.push({
        format: fmt,
        reason: apiMeta.reason || verification.errors.join('; ') || 'Verification failed',
      });
    }
  }

  const formatOk = !formatValidation || Boolean(formatValidation.ok);
  const deliveryPackage = packageFabDelivery({
    outDir: resolvedOutDir,
    projectName: basePrefix,
    artifacts,
    extraReviewFiles,
    expectedLayers: resolvedLayers,
    expectedMinPthCount: resolvedMinPth,
    releaseMode,
    releaseVerification,
  });
  const report = {
    exportedAt: new Date().toISOString(),
    projectName: basePrefix,
    eprj3Path,
    outDir: resolvedOutDir,
    requestedFormats: targetFormats,
    formatValidation,
    artifacts,
    failedArtifacts,
    deliveryPackage,
    allPassed: failedArtifacts.length === 0 && formatOk && deliveryPackage.fabUploadValidation.ok,
  };

  const manifestOutPath = path.join(resolvedOutDir, `${basePrefix}_export_manifest.json`);
  fs.writeFileSync(manifestOutPath, JSON.stringify(report, null, 2), 'utf8');
  report.exportManifestPath = manifestOutPath;
  return report;
}

module.exports = {
  DEFAULT_FORMATS,
  SUPPORTED_FORMATS,
  decodeTabularBuffer,
  verifyExportedArtifact,
  parseFormatsList,
  validateFabUploadDirectory,
  packageFabDelivery,
  exportManufacturingFiles,
};
