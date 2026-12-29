#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');
const { calculatePowerDesign, renderCalculationMarkdown, validatePowerSpec } = require('../lib/calc');
const { EdaClient, probeHostEda } = require('../lib/eda/client');
const { exportManufacturingFiles } = require('../lib/eda/exporter');
const { lookupLcscParts } = require('../lib/parts/lcsc-selector');
const { generatePowerSchematic } = require('../lib/schematic/builder');
const { routePowerPcb } = require('../lib/pcb/pipeline');
const { auditPowerDesign, renderAuditMarkdown, evaluateFormatGate } = require('../lib/audit/auditor');
const { runSafetyReview, renderSafetyMarkdown, verifyReleaseSignOff } = require('../lib/safety');
const { runPcbRoutingReview, renderRoutingReviewMarkdown } = require('../lib/pcb-routing-review');
const { runCircuitSimulation, renderSimulationMarkdown } = require('../lib/sim');
const { revisePowerProject, renderEcoMarkdown, evaluateEcoGate } = require('../lib/revise/reviser');
const { runAutopilotPipeline, renderAutopilotMarkdown } = require('../lib/pipeline/autopilot');

function parseArgs(argv) {
  const cmd = argv[2];
  const flags = {};
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) flags[k] = true;
      else { flags[k] = next; i++; }
    }
  }
  return { cmd, flags };
}

function usage() {
  console.log(`PowerEDA-Skill CLI v${pkg.version}

Usage:
  node bin/powereda.js detect [--connect] [--open-download] [--allow-fail]
  node bin/powereda.js lookup   --query <part-or-C-id> [--limit <n>]
  node bin/powereda.js calc     --spec <spec.json> [--out <calc.json>] [--md <calc.md>]
  node bin/powereda.js generate --spec <spec.json> [--name <projectName>] [--out-dir <dir>] [--headless | --live-ui] [--allow-fail]
  node bin/powereda.js route    --manifest <manifest.json> [--out-dir <dir>] [--optimize] [--headless | --live-ui] [--preview-3d] [--no-format-validate] [--allow-fail]
  node bin/powereda.js audit    (--manifest <manifest.json> | --fixture <flawed.json> | --eprj3 <path> --spec <spec.json>) [--pcb-report <pcb.json>] [--out <audit.json>] [--md <audit.md>] [--format-validate] [--strict | --allow-fail]
  node bin/powereda.js safety-audit (--manifest <manifest.json> | --eprj3 <path> --spec <spec.json> | --fixture <safety_fixture.json>) [--safety-profile <safety.json>] [--gerber <board_Gerber.zip>] [--sim-report <sim.json>] [--project-version <ver>] [--out <safety.json>] [--md <safety.md>] [--strict | --allow-fail]
  node bin/powereda.js routing-review (--eprj3 <path> | --epcb2 <path> | --manifest <manifest.json>) [--esch2 <path>] [--spec <spec.json>] [--topology buck|boost|halfbridge] [--gerber <board_Gerber.zip>] [--min-clearance-mil <n>] [--skip-mfg] [--out <review.json>] [--md <review.md>] [--quiet] [--allow-fail]
  node bin/powereda.js simulate (--spec <spec.json> | --manifest <manifest.json>) [--engine wasm|native] [--ngspice-bin <path>] [--sweep] [--netlist-only] [--compare-csv <lceda.csv>] [--out-dir <dir>] [--out <sim.json>] [--md <sim.md>] [--quiet] [--allow-fail]
  node bin/powereda.js export   (--manifest <manifest.json> | --eprj3 <path>) [--out-dir <dir>] [--prefix <name>] [--formats gerber,bom,pnp,step] [--bom-format csv|xlsx] [--pnp-format csv|xlsx] [--pnp-unit mm|mil] [--headless | --live-ui] [--no-format-validate] [--release --safety-report <safety.json> [--sign-off <signoff.json>] [--gerber <gerber.zip>] [--sim-report <sim.json>] [--require-sim] [--project-version <ver>] [--verify-only]] [--allow-fail]
  node bin/powereda.js revise   --manifest <manifest.json> --new-spec <spec_eco.json> [--out-dir <dir>] [--headless | --live-ui] [--preview-3d] [--allow-fail]
  node bin/powereda.js pipeline --spec <spec.json> [--name <projectName>] [--out-dir <dir>] [--offline | --live] [--optimize] [--engine wasm|native] [--sweep] [--safety-profile <safety.json>] [--gerber <gerber.zip>] [--sign-off <signoff.json>] [--project-version <ver>] [--no-remediate] [--max-remediate <n>] [--require-release-gate] [--quiet] [--allow-fail]
  node bin/powereda.js help
`);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help) {
    usage();
    process.exit(0);
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') {
    console.log(`PowerEDA-Skill v${pkg.version}`);
    process.exit(0);
  }
  if (cmd === 'detect') {
    const res = probeHostEda({
      connect: Boolean(flags.connect),
      openDownload: Boolean(flags['open-download']),
    });
    console.log(JSON.stringify(res, null, 2));
    if ((res.status === 'NOT_INSTALLED' || res.status === 'VERSION_TOO_OLD') && !flags['allow-fail']) {
      console.error(`EDA CLI CHECK (${res.status}): ${res.nextAction}`);
      process.exit(2);
    }
    return;
  }
  if (cmd === 'lookup') {
    if (!flags.query) throw new Error('lookup requires --query <part-or-C-id>');
    const res = await lookupLcscParts({
      query: flags.query,
      limit: flags.limit ? Number(flags.limit) : 5,
    });
    console.log(JSON.stringify(res, null, 2));
    if (res.matchedCount === 0 && !flags['allow-fail']) {
      console.error(`GATE FAILED (lookup): no verified LCSC parts found for "${flags.query}"`);
      process.exit(2);
    }
    return;
  }
  if (cmd === 'calc') {
    if (!flags.spec) throw new Error('--spec <spec.json> is required');
    const spec = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
    const result = calculatePowerDesign(spec);
    const md = renderCalculationMarkdown(result);
    if (flags.out) {
      fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
      fs.writeFileSync(flags.out, JSON.stringify(result, null, 2), 'utf8');
    }
    if (flags.md) {
      fs.mkdirSync(path.dirname(path.resolve(flags.md)), { recursive: true });
      fs.writeFileSync(flags.md, md, 'utf8');
    }
    if (!flags.quiet) process.stdout.write(md);
    return;
  }
  if (cmd === 'generate') {
    if (!flags.spec) throw new Error('--spec <spec.json> is required');
    const spec = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
    const calc = calculatePowerDesign(spec);
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 12);
    const projectName = flags.name || `${spec.name || 'PowerEDA'}-${stamp}`;
    const outDir = flags['out-dir'] ? path.resolve(flags['out-dir']) : undefined;
    const manifest = await generatePowerSchematic({
      calc,
      projectName,
      outDir,
      headless: flags['live-ui'] ? false : Boolean(flags.headless),
      keepOpen: Boolean(flags['keep-open']),
    });
    const v = manifest.schematicVerification;
    const gateFailures = [];
    if (v.wireErrors && v.wireErrors.length > 0) gateFailures.push(`wireErrors=${v.wireErrors.length}`);
    if (v.overlapCount > 0) gateFailures.push(`overlapCount=${v.overlapCount}`);
    if (v.drcErrorCount > 0) gateFailures.push(`drcErrorCount=${v.drcErrorCount}`);
    if (v.outOfSheetCount > 0) gateFailures.push(`outOfSheetCount=${v.outOfSheetCount}`);
    console.log(JSON.stringify({
      projectName: manifest.projectName,
      eprj3Path: manifest.eprj3Path,
      manifestPath: manifest.manifestPath,
      bomCsv: manifest.bomFiles.csvPath,
      bomMd: manifest.bomFiles.mdPath,
      partCount: manifest.parts.length,
      wiredCount: v.wiredCount,
      wireErrors: v.wireErrors,
      overlapCount: v.overlapCount,
      drcErrorCount: v.drcErrorCount,
      outOfSheetCount: v.outOfSheetCount,
      nets: v.nets,
      gatePassed: gateFailures.length === 0,
      gateFailures,
    }, null, 2));
    if (gateFailures.length && !flags['allow-fail']) {
      console.error(`GATE FAILED (generate): ${gateFailures.join(', ')}`);
      process.exit(2);
    }
    return;
  }
  if (cmd === 'route') {
    if (!flags.manifest) throw new Error('--manifest <manifest.json> is required');
    const manifest = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
    const outDir = flags['out-dir'] ? path.resolve(flags['out-dir']) : path.dirname(path.resolve(flags.manifest));
    const report = await routePowerPcb({
      manifest,
      outDir,
      headless: flags['live-ui'] ? false : Boolean(flags.headless),
      liveUi: Boolean(flags['live-ui']),
      keepOpen: Boolean(flags['keep-open'] || flags['live-ui']),
      open3d: Boolean(flags['preview-3d']),
      // route validates format by default; --no-format-validate explicitly opts out, --format-validate is accepted as an explicit request
      validateFormat: !flags['no-format-validate'],
      optimize: Boolean(flags.optimize),
    });
    const gateFailures = [];
    const failedConns = report.routingMetrics?.failedConnections || [];
    const acuteCnt = report.routingMetrics?.routingQuality?.totalAcuteCount || 0;
    const oddCnt = report.routingMetrics?.routingQuality?.oddAngleCount || 0;
    const collisions = report.bodyClearanceVerification?.collisionCount || 0;
    const dangling = report.formatIntegrity?.remainingDangling || 0;
    const fmtVal = report.formatIntegrity?.officialFormatValidation;
    if (failedConns.length > 0) gateFailures.push(`failedConnections=${failedConns.length}`);
    if ((report.edaVerification?.ratlinesTotal ?? 0) > 0) gateFailures.push(`ratlinesTotal=${report.edaVerification.ratlinesTotal}`);
    if ((report.edaVerification?.drcCount ?? 0) > 0) gateFailures.push(`drcCount=${report.edaVerification.drcCount}`);
    if (collisions > 0) gateFailures.push(`collisionCount=${collisions}`);
    if (acuteCnt > 0) gateFailures.push(`acuteAngles=${acuteCnt}`);
    if (oddCnt > 0) gateFailures.push(`oddAngles=${oddCnt}`);
    if (dangling > 0) gateFailures.push(`danglingPoured=${dangling}`);
    // Fail-closed: when format validation is requested (default, unless --no-format-validate), it MUST have
    // actually run (checked === true) and report zero errors and zero dangling refs.
    gateFailures.push(...evaluateFormatGate(fmtVal, { required: !flags['no-format-validate'] }).failures);
    console.log(JSON.stringify({
      projectName: report.projectName,
      routingEngine: report.routingEngine,
      placedComponentCount: report.placedComponentCount,
      routingMetrics: report.routingMetrics,
      formatIntegrity: report.formatIntegrity,
      edaVerification: {
        createdLines: report.edaVerification.createdLines,
        createdVias: report.edaVerification.createdVias,
        pouredRegionCount: report.edaVerification.pouredRegionCount,
        ratlinesTotal: report.edaVerification.ratlinesTotal,
        drcCount: report.edaVerification.drcCount,
        drcSummary: report.edaVerification.drcSummary,
      },
      pcbReportPath: report.pcbReportPath,
      gatePassed: gateFailures.length === 0,
      gateFailures,
    }, null, 2));
    if (gateFailures.length && !flags['allow-fail']) {
      console.error(`GATE FAILED (route): ${gateFailures.join(', ')}`);
      process.exit(2);
    }
    return;
  }
  if (cmd === 'audit') {
    let auditInput;
    let title = 'PowerEDA 电源专项审查报告';
    if (flags.fixture) {
      const fx = JSON.parse(fs.readFileSync(flags.fixture, 'utf8'));
      auditInput = fx;
      title = `PowerEDA 电源专项审查报告（隐患板对照）`;
    } else if (flags.manifest) {
      const m = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
      const defaultPcb = path.join(path.dirname(path.resolve(flags.manifest)), `${m.projectName}_pcb_report.json`);
      const pcbPath = flags['pcb-report'] || (fs.existsSync(defaultPcb) ? defaultPcb : null);
      const pcbRep = pcbPath ? JSON.parse(fs.readFileSync(pcbPath, 'utf8')) : null;
      auditInput = {
        spec: m.calc.spec,
        calc: m.calc,
        parts: m.parts,
        pcbMetrics: pcbRep?.routingMetrics || null,
        eprj3Path: m.eprj3Path,
        edaVerification: pcbRep?.edaVerification || null,
        formatValidation: pcbRep?.formatIntegrity?.officialFormatValidation || null,
      };
      title = `PowerEDA 电源专项审查报告 — ${m.projectName}`;
    } else if (flags.eprj3 && flags.spec) {
      const spec = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
      validatePowerSpec(spec);
      auditInput = { spec, eprj3Path: flags.eprj3 };
      title = `PowerEDA 独立工程审查报告 — ${path.basename(flags.eprj3)}`;
    } else {
      throw new Error('audit requires --manifest <file>, --fixture <file>, or --eprj3 <path> --spec <file>');
    }

    if (flags['format-validate'] && auditInput.eprj3Path) {
      const client = new EdaClient();
      auditInput.formatValidation = client.validateProjectFormat(auditInput.eprj3Path, { lenient: true });
    }

    const report = auditPowerDesign(auditInput);
    const md = renderAuditMarkdown(report, title);
    if (flags.out) {
      fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
      fs.writeFileSync(flags.out, JSON.stringify(report, null, 2), 'utf8');
    }
    if (flags.md) {
      fs.mkdirSync(path.dirname(path.resolve(flags.md)), { recursive: true });
      fs.writeFileSync(flags.md, md, 'utf8');
    }
    if (!flags.quiet) process.stdout.write(md);
    if (!flags.fixture && !flags['allow-fail']) {
      // Fail-closed for --format-validate: the official validator must have run and reported zero errors /
      // zero dangling refs; an unchecked or missing result fails the gate.
      if (flags['format-validate']) {
        const fg = evaluateFormatGate(auditInput.formatValidation, { required: true });
        if (!fg.ok) {
          console.error(`GATE FAILED (audit --format-validate): ${fg.failures.join(', ')}`);
          process.exit(2);
        }
      }
      if (report.summary.critical > 0) {
        console.error(`GATE FAILED (audit): ${report.summary.critical} CRITICAL findings (verdict=${report.summary.verdict})`);
        process.exit(2);
      }
      if (flags.strict && report.summary.warning > 0) {
        console.error(`GATE FAILED (audit --strict): ${report.summary.warning} WARNING findings (verdict=${report.summary.verdict})`);
        process.exit(2);
      }
    }
    return;
  }
  if (cmd === 'safety-audit') {
    let reviewInput;
    let title = 'PowerEDA 打板前独立安全审查报告（Pre-Fabrication Safety Review）';
    const profileFromFlag = flags['safety-profile']
      ? JSON.parse(fs.readFileSync(flags['safety-profile'], 'utf8'))
      : null;

    if (flags.fixture) {
      const fx = JSON.parse(fs.readFileSync(flags.fixture, 'utf8'));
      reviewInput = {
        ...fx,
        safetyProfile: { ...(fx.safetyProfile || {}), ...(profileFromFlag || {}) },
        gerberPath: flags.gerber || fx.gerberPath || null,
      };
      title = `PowerEDA 打板前独立安全审查报告 — ${fx.name || path.basename(flags.fixture)}`;
    } else if (flags.manifest) {
      const m = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
      reviewInput = {
        spec: m.calc.spec,
        calc: m.calc,
        parts: m.parts,
        eprj3Path: m.eprj3Path,
        gerberPath: flags.gerber || null,
        safetyProfile: profileFromFlag || {},
      };
      title = `PowerEDA 打板前独立安全审查报告 — ${m.projectName}`;
    } else if (flags.eprj3 && flags.spec) {
      const spec = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
      validatePowerSpec(spec);
      reviewInput = {
        spec,
        eprj3Path: flags.eprj3,
        gerberPath: flags.gerber || null,
        safetyProfile: profileFromFlag || {},
      };
      title = `PowerEDA 打板前独立安全审查报告 — ${path.basename(flags.eprj3)}`;
    } else {
      throw new Error('safety-audit requires --manifest <file>, --fixture <file>, or --eprj3 <path> --spec <file>');
    }

    if (flags['project-version']) {
      reviewInput.projectVersion = String(flags['project-version']);
    }
    if (flags['sim-report']) {
      reviewInput.simReportPath = path.resolve(flags['sim-report']);
    }
    const report = runSafetyReview(reviewInput);
    const md = renderSafetyMarkdown(report, title);
    if (flags.out) {
      fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
      fs.writeFileSync(flags.out, JSON.stringify(report, null, 2), 'utf8');
    }
    if (flags.md) {
      fs.mkdirSync(path.dirname(path.resolve(flags.md)), { recursive: true });
      fs.writeFileSync(flags.md, md, 'utf8');
    }
    if (!flags.quiet) process.stdout.write(md);
    if (!flags.fixture && !flags['allow-fail']) {
      if (report.summary.critical > 0 || report.summary.unknown > 0) {
        console.error(
          `SAFETY GATE BLOCKED: ${report.summary.critical} CRITICAL, ${report.summary.unknown} UNKNOWN (decision=${report.summary.releaseDecision})`
        );
        process.exit(2);
      }
      if (flags.strict && report.summary.warning > 0) {
        console.error(
          `SAFETY GATE HOLD (--strict): ${report.summary.warning} WARNING (decision=${report.summary.releaseDecision})`
        );
        process.exit(2);
      }
    }
    return;
  }
  if (cmd === 'export') {
    let eprj3Path = flags.eprj3 || null;
    let projectId = null;
    let defaultOutDir = null;
    let defaultPrefix = null;
    if (flags.manifest) {
      const m = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
      eprj3Path = eprj3Path || m.eprj3Path;
      projectId = m.projectId || null;
      defaultOutDir = path.join(path.dirname(path.resolve(flags.manifest)), 'manufacturing');
      defaultPrefix = m.projectName || null;
    }
    if (!eprj3Path) {
      throw new Error('export requires --manifest <manifest.json> or --eprj3 <path>');
    }
    const isReleaseMode = Boolean(flags.release);
    let releaseVerification = null;
    if (isReleaseMode) {
      if (!flags['safety-report']) {
        console.error('RELEASE GATE BLOCKED: 正式发布导出 (--release) 必须提供 --safety-report <safety.json>');
        process.exit(2);
      }
      const safetyReport = JSON.parse(fs.readFileSync(flags['safety-report'], 'utf8'));
      const signOff = flags['sign-off'] ? JSON.parse(fs.readFileSync(flags['sign-off'], 'utf8')) : null;
      releaseVerification = verifyReleaseSignOff({
        safetyReport,
        eprj3Path,
        gerberPath: flags.gerber || safetyReport.artifacts?.gerberPath || null,
        simReportPath: flags['sim-report'] ? path.resolve(flags['sim-report']) : (safetyReport.artifacts?.simReportPath || null),
        requireSimulation: Boolean(flags['require-sim']),
        signOff,
        expectedProjectVersion: flags['project-version'] || safetyReport.artifacts?.projectVersion || null,
      });
      if (!releaseVerification.ok) {
        console.log(JSON.stringify({
          exportMode: 'FORMAL_RELEASE_BLOCKED',
          eprj3Path,
          releaseVerification,
          gatePassed: false,
          gateFailures: releaseVerification.failures,
        }, null, 2));
        console.error(`RELEASE GATE BLOCKED: ${releaseVerification.failures.join(' | ')}`);
        process.exit(2);
      }
      if (flags['verify-only']) {
        console.log(JSON.stringify({
          exportMode: 'FORMAL_RELEASE_VERIFIED',
          eprj3Path,
          releaseVerification,
          gatePassed: true,
          gateFailures: [],
        }, null, 2));
        return;
      }
    }
    const outDir = flags['out-dir'] ? path.resolve(flags['out-dir']) : defaultOutDir;
    const extraReviewFiles = [
      flags['safety-report'] ? path.resolve(flags['safety-report']) : null,
      flags['sim-report'] ? path.resolve(flags['sim-report']) : null,
      flags['sign-off'] ? path.resolve(flags['sign-off']) : null,
    ].filter(Boolean);
    const report = await exportManufacturingFiles({
      eprj3Path,
      projectId,
      outDir,
      prefix: flags.prefix || defaultPrefix,
      formats: flags.formats || undefined,
      bomFormat: flags['bom-format'] || 'csv',
      pnpFormat: flags['pnp-format'] || 'csv',
      pnpUnit: flags['pnp-unit'] || 'mm',
      headless: flags['live-ui'] ? false : true,
      validateFormat: !flags['no-format-validate'],
      releaseMode: isReleaseMode,
      releaseVerification,
      extraReviewFiles,
    });
    const gateFailures = [];
    // Fail-closed: when --no-format-validate is NOT passed, the official format validator must have run and
    // reported zero errors and zero dangling refs. A missing / unchecked result fails the gate.
    gateFailures.push(...evaluateFormatGate(report.formatValidation, { required: !flags['no-format-validate'] }).failures);
    for (const f of report.failedArtifacts || []) {
      gateFailures.push(`${f.format}:${f.reason}`);
    }
    if (report.deliveryPackage && !report.deliveryPackage.fabUploadValidation?.ok) {
      gateFailures.push(`fab_upload:${report.deliveryPackage.fabUploadValidation.violations.join('; ')}`);
    }
    console.log(JSON.stringify({
      exportMode: isReleaseMode ? 'FORMAL_RELEASE_SIGNED_OFF' : 'DEBUG_ONLY',
      releaseWarning: isReleaseMode ? null : '普通调试导出，未经正式安全签核 (--release)，禁止直接用于批量/正式发板',
      releaseVerification,
      projectName: report.projectName,
      eprj3Path: report.eprj3Path,
      outDir: report.outDir,
      fabUploadDir: report.deliveryPackage?.fabUploadDir || null,
      reviewPackDir: report.deliveryPackage?.reviewPackDir || null,
      deliveryManifestPath: report.deliveryPackage?.deliveryManifestPath || null,
      requestedFormats: report.requestedFormats,
      formatValidation: report.formatValidation ? {
        ok: report.formatValidation.ok,
        fileCount: report.formatValidation.fileCount,
        totalErrors: report.formatValidation.totalErrors,
        refDanglingCount: report.formatValidation.refDanglingCount,
      } : null,
      artifacts: Object.fromEntries(
        Object.entries(report.artifacts).map(([k, v]) => [k, {
          fileName: v.fileName,
          sizeBytes: v.sizeBytes,
          valid: v.valid,
          passed: v.passed,
          checks: v.checks,
          errors: v.errors,
        }])
      ),
      exportManifestPath: report.exportManifestPath,
      gatePassed: gateFailures.length === 0,
      gateFailures,
    }, null, 2));
    if (gateFailures.length && !flags['allow-fail']) {
      console.error(`GATE FAILED (export): ${gateFailures.join(', ')}`);
      process.exit(2);
    }
    return;
  }
  if (cmd === 'revise') {
    if (!flags.manifest || !flags['new-spec']) {
      throw new Error('revise requires --manifest <manifest.json> and --new-spec <spec_eco.json>');
    }
    const manifest = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
    const newSpec = JSON.parse(fs.readFileSync(flags['new-spec'], 'utf8'));
    validatePowerSpec(newSpec);
    const outDir = flags['out-dir'] ? path.resolve(flags['out-dir']) : path.dirname(path.resolve(flags.manifest));
    const eco = await revisePowerProject({
      manifest,
      newSpec,
      outDir,
      headless: flags['live-ui'] ? false : Boolean(flags.headless),
      liveUi: Boolean(flags['live-ui']),
      keepOpen: Boolean(flags['keep-open'] || flags['live-ui']),
      open3d: Boolean(flags['preview-3d']),
    });
    process.stdout.write(renderEcoMarkdown(eco));
    console.log('\nECO Report JSON:', eco.ecoJsonPath);
    const ecoGate = evaluateEcoGate(eco, { requireFormatValidate: Boolean(flags['format-validate']) });
    if (!ecoGate.ok && !flags['allow-fail']) {
      console.error(`GATE FAILED (revise): ${ecoGate.failures.join(', ')}`);
      process.exit(2);
    }
    return;
  }
  if (cmd === 'routing-review') {
    let eprj3Path = flags.eprj3 || null;
    let epcb2Path = flags.epcb2 || null;
    let esch2Paths = flags.esch2 ? String(flags.esch2).split(',').map((s) => s.trim()).filter(Boolean) : null;
    let spec = null;
    let specPath = flags.spec || null;
    let title = 'PowerEDA PCB 布线质量与拓扑审查报告';

    if (flags.manifest) {
      const m = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
      eprj3Path = eprj3Path || m.eprj3Path;
      spec = m.calc?.spec || null;
      title = `PowerEDA PCB 布线质量审查报告 — ${m.projectName}`;
    } else if (eprj3Path) {
      title = `PowerEDA PCB 布线质量审查报告 — ${path.basename(eprj3Path)}`;
    } else if (epcb2Path) {
      title = `PowerEDA PCB 布线质量审查报告 — ${path.basename(epcb2Path)}`;
    } else {
      throw new Error('routing-review requires --eprj3 <path>, --epcb2 <path>, or --manifest <manifest.json>');
    }

    const designRules = {};
    if (flags['min-clearance-mil'] != null) {
      designRules.minClearanceMil = Number(flags['min-clearance-mil']);
    }

    const report = runPcbRoutingReview({
      eprj3Path,
      epcb2Path,
      esch2Paths,
      spec,
      specPath,
      topology: flags.topology || null,
      gerberPath: flags.gerber || null,
      skipManufacturing: Boolean(flags['skip-mfg']),
      designRules,
    });
    const md = renderRoutingReviewMarkdown(report, title);
    if (flags.out) {
      fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
      fs.writeFileSync(flags.out, JSON.stringify(report, null, 2), 'utf8');
    }
    if (flags.md) {
      fs.mkdirSync(path.dirname(path.resolve(flags.md)), { recursive: true });
      fs.writeFileSync(flags.md, md, 'utf8');
    }
    if (!flags.quiet) process.stdout.write(md);
    if (!flags['allow-fail'] && report.verdict !== 'ANALYSIS_PASS') {
      console.error(
        `ROUTING REVIEW GATE (${report.verdict}): score=${report.score.earnedPoints}/${report.score.evaluableMaxPoints} (coverage=${report.score.coveragePct}%)`
      );
      process.exit(2);
    }
    return;
  }
  if (cmd === 'simulate') {
    if (Boolean(flags.spec) === Boolean(flags.manifest)) throw new Error('simulate requires exactly one of --spec or --manifest');
    for (const key of ['spec', 'manifest', 'engine', 'ngspice-bin', 'out-dir', 'out', 'md', 'compare-csv']) {
      if (flags[key] === true) throw new Error(`--${key} requires a value`);
    }
    const input = JSON.parse(fs.readFileSync(flags.spec || flags.manifest, 'utf8'));
    const spec = flags.spec ? input : null;
    const manifest = flags.manifest ? input : null;
    const topology = String(spec?.topology || manifest?.calc?.topology || '').toLowerCase();
    const outDir = path.resolve(flags['out-dir'] || path.join('out/sim', `${topology}_sim`));
    const name = spec?.name || manifest?.projectName || topology;
    const report = runCircuitSimulation({
      spec,
      manifest,
      outDir,
      engine: flags.engine,
      compareCsv: flags['compare-csv'],
      sweep: Boolean(flags.sweep),
      netlistOnly: Boolean(flags['netlist-only']),
      ngspiceBin: flags['ngspice-bin'] || null,
    });
    const jsonPath = path.resolve(flags.out || path.join(outDir, 'simulation.json'));
    const mdPath = path.resolve(flags.md || path.join(outDir, 'simulation.md'));
    const md = renderSimulationMarkdown(report, `PowerEDA NGspice 电路仿真报告 — ${name}`, path.dirname(mdPath));
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(mdPath, md);
    if (!flags.quiet) process.stdout.write(md);
    if (!flags['allow-fail'] && (report.verdict === 'SIM_FAIL' || report.verdict === 'SIM_INCOMPLETE')) {
      console.error(`SIMULATION GATE (${report.verdict}): engine=${report.engine?.version || 'NOT_INSTALLED'}`);
      process.exit(2);
    }
    return;
  }
  if (cmd === 'pipeline') {
    if (!flags.spec) throw new Error('pipeline requires --spec <spec.json>');
    const spec = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
    const safetyProfile = flags['safety-profile']
      ? JSON.parse(fs.readFileSync(flags['safety-profile'], 'utf8'))
      : {};
    const signOff = flags['sign-off']
      ? JSON.parse(fs.readFileSync(flags['sign-off'], 'utf8'))
      : null;
    const isOffline = flags.live ? false : true;
    const report = await runAutopilotPipeline({
      spec,
      projectName: flags.name || null,
      outDir: flags['out-dir'] ? path.resolve(flags['out-dir']) : null,
      offline: isOffline,
      optimize: Boolean(flags.optimize),
      headless: flags['live-ui'] ? false : true,
      liveUi: Boolean(flags['live-ui']),
      keepOpen: Boolean(flags['keep-open'] || flags['live-ui']),
      engine: flags.engine || null,
      ngspiceBin: flags['ngspice-bin'] || null,
      sweep: Boolean(flags.sweep),
      safetyProfile,
      gerberPath: flags.gerber ? path.resolve(flags.gerber) : null,
      signOff,
      projectVersion: flags['project-version'] || null,
      autoRemediate: !flags['no-remediate'],
      maxRemediationRounds: flags['max-remediate'] != null ? Number(flags['max-remediate']) : 2,
      requireReleaseGate: Boolean(flags['require-release-gate']),
    });
    if (!flags.quiet) {
      process.stdout.write(renderAutopilotMarkdown(report));
      console.log('\nPipeline Report JSON:', report.reportJsonPath);
    }
    if (!report.gatePassed && !flags['allow-fail']) {
      console.error(`GATE FAILED (pipeline): ${report.gateFailures.join(', ')}`);
      process.exit(2);
    }
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
