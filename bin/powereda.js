#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { calculatePowerDesign, renderCalculationMarkdown } = require('../lib/calc');
const { EdaClient } = require('../lib/eda/client');
const { generatePowerSchematic } = require('../lib/schematic/builder');
const { routePowerPcb } = require('../lib/pcb/pipeline');
const { auditPowerDesign, renderAuditMarkdown } = require('../lib/audit/auditor');
const { revisePowerProject, renderEcoMarkdown } = require('../lib/revise/reviser');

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
  console.log(`PowerEDA-Skill CLI v0.5.0

Usage:
  node bin/powereda.js detect
  node bin/powereda.js calc     --spec <spec.json> [--out <calc.json>] [--md <calc.md>]
  node bin/powereda.js generate --spec <spec.json> [--name <projectName>] [--out-dir <dir>] [--headless | --live-ui]
  node bin/powereda.js route    --manifest <manifest.json> [--out-dir <dir>] [--headless | --live-ui] [--preview-3d]
  node bin/powereda.js audit    (--manifest <manifest.json> | --fixture <flawed.json> | --eprj3 <path> --spec <spec.json>) [--pcb-report <pcb.json>] [--out <audit.json>] [--md <audit.md>]
  node bin/powereda.js revise   --manifest <manifest.json> --new-spec <spec_eco.json> [--out-dir <dir>] [--headless | --live-ui] [--preview-3d]
  node bin/powereda.js help
`);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  if (!cmd || cmd === 'help' || flags.help) {
    usage();
    process.exit(0);
  }
  if (cmd === 'detect') {
    const client = new EdaClient();
    console.log(JSON.stringify(client.detect(), null, 2));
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
    }, null, 2));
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
    });
    console.log(JSON.stringify({
      projectName: report.projectName,
      routingEngine: report.routingEngine,
      placedComponentCount: report.placedComponentCount,
      routingMetrics: report.routingMetrics,
      edaVerification: {
        createdLines: report.edaVerification.createdLines,
        createdVias: report.edaVerification.createdVias,
        pouredRegionCount: report.edaVerification.pouredRegionCount,
        ratlinesTotal: report.edaVerification.ratlinesTotal,
        drcCount: report.edaVerification.drcCount,
        drcSummary: report.edaVerification.drcSummary,
      },
      pcbReportPath: report.pcbReportPath,
    }, null, 2));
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
      };
      title = `PowerEDA 电源专项审查报告 — ${m.projectName}`;
    } else if (flags.eprj3 && flags.spec) {
      const spec = JSON.parse(fs.readFileSync(flags.spec, 'utf8'));
      auditInput = { spec, eprj3Path: flags.eprj3 };
      title = `PowerEDA 独立工程审查报告 — ${path.basename(flags.eprj3)}`;
    } else {
      throw new Error('audit requires --manifest <file>, --fixture <file>, or --eprj3 <path> --spec <file>');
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
    return;
  }
  if (cmd === 'revise') {
    if (!flags.manifest || !flags['new-spec']) {
      throw new Error('revise requires --manifest <manifest.json> and --new-spec <spec_eco.json>');
    }
    const manifest = JSON.parse(fs.readFileSync(flags.manifest, 'utf8'));
    const newSpec = JSON.parse(fs.readFileSync(flags['new-spec'], 'utf8'));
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
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
