#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { calculatePowerDesign, renderCalculationMarkdown } = require('../lib/calc');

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
  console.log(`PowerEDA-Skill CLI v0.1.0

Usage:
  node bin/powereda.js calc --spec <spec.json> [--out <report.json>] [--md <report.md>]
  node bin/powereda.js help

Upcoming commands (M2-M4):
  generate   Select verified LCSC parts & build schematic (.eprj3)
  route      Custom power-aware PCB placement & routing (NO autoRouting)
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
  if (cmd === 'calc') {
    if (!flags.spec) {
      console.error('Error: --spec <spec.json> is required');
      process.exit(1);
    }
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
  console.error(`Unknown command: ${cmd}`);
  usage();
  process.exit(1);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
