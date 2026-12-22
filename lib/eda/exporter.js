'use strict';

const fs = require('fs');
const path = require('path');
const { EdaClient, toForwardSlash } = require('./client');

const DEFAULT_FORMATS = ['gerber', 'bom', 'pnp', 'step'];
const SUPPORTED_FORMATS = new Set(DEFAULT_FORMATS);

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
function verifyExportedArtifact(filePath, format) {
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
  edaClient = null,
}) {
  if (!eprj3Path || !fs.existsSync(eprj3Path)) {
    throw new Error(`Project .eprj3 path does not exist: ${eprj3Path}`);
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
    const verification = verifyExportedArtifact(targetPaths[fmt], fmt);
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
  const report = {
    exportedAt: new Date().toISOString(),
    projectName: basePrefix,
    eprj3Path,
    outDir: resolvedOutDir,
    requestedFormats: targetFormats,
    formatValidation,
    artifacts,
    failedArtifacts,
    allPassed: failedArtifacts.length === 0 && formatOk,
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
  exportManufacturingFiles,
};
