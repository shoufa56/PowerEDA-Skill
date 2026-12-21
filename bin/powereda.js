#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { calculatePowerDesign, renderCalculationMarkdown } = require('../lib/calc');
const { EdaClient } = require('../lib/eda/client');
const { generatePowerSchematic } = require('../lib/schematic/builder');
const { routePowerPcb } = require('../lib/pcb/pipeline');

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
  console.log(`PowerEDA-Skill CLI v0.2.0

Usage:
  node bin/powereda.js detect
  node bin/powereda.js calc     --spec <spec.json> [--out <calc.json>] [--md <calc.md>]
  node bin/powereda.js generate --spec <spec.json> [--name <projectName>] [--out-dir <dir>] [--headless]
  node bin/powereda.js route    --manifest <manifest.json> [--out-dir <dir>] [--headless]
  node bin/powereda.js help

Upcoming commands (M4):
  audit      Power margin, overvoltage, thermal & EMI audit on .eprj3
  revise     Incremental ECO revision with locked constraints & re-verification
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
      headless: Boolean(flags.headless),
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
      drcWarningCount: v.drcWarningCount,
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
      headless: Boolean(flags.headless),
    });
    console.log(JSON.stringify({
      projectName: report.projectName,
      routingEngine: report.routingEngine,
      placedComponentCount: report.placedComponentCount,
      routingMetrics: report.routingMetrics,
      edaVerification: report.edaVerification,
      pcbReportPath: report.pcbReportPath,
    }, null, 2));
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
