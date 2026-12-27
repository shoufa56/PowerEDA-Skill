'use strict';

// One short-lived Node process per corner. No shared ngspice state between runs.
// Read the numeric result protocol exposed by the EasyEDA extension's own build.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const vendorDir = path.resolve(__dirname, '../../vendor/ngspice');

function readVerified(file, sha256) {
  const bytes = fs.readFileSync(path.join(vendorDir, file));
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`${file} SHA-256 mismatch`);
  }
  return bytes;
}

function extractWaveform(raw, signals) {
  const plot = raw.plots?.find(p => p.name === raw.currentPlot);
  if (raw.protocolVersion !== 2 || !/^tran\d+$/i.test(plot?.name) || !Array.isArray(plot.vectors)) {
    throw new Error('Missing NGspice transient plot (protocol v2)');
  }
  const vectors = ['time', ...signals].map(signal => {
    // The real-valued NGspice vector names are node and element#branch.
    const key = signal.toLowerCase().replace(/^v\((.+)\)$/, '$1').replace(/^i\((.+)\)$/, '$1#branch');
    const vector = plot.vectors.find(v => v.name.toLowerCase() === key);
    if (vector?.valueType !== 'real' || !Array.isArray(vector.real) || !vector.real.every(Number.isFinite)) {
      throw new Error(`Missing or invalid transient vector: ${signal}`);
    }
    return vector.real;
  });
  const time = vectors[0];
  if (time.length < 3 || vectors.some(v => v.length !== time.length)) throw new Error('Incomplete vectors');
  const rows = [`time ${signals.join(' ')}`];
  for (let i = 0; i < time.length; i++) rows.push(vectors.map(v => v[i]).join(' '));
  return rows.join('\n') + '\n';
}

async function solve({ deck, signals }) {
  const { sha256 } = require('../../vendor/ngspice/manifest.json');
  readVerified('ngspice.js', sha256['ngspice.js']);
  const wasmBinary = readVerified('ngspice.wasm', sha256['ngspice.wasm']);
  const createModule = require('../../vendor/ngspice/ngspice.js');
  const mod = await createModule({ wasmBinary, noInitialRun: true, print: console.error, printErr: console.error });
  // These decks use built-in SPICE primitives only. Do not request optional XSPICE .cm libraries.
  mod.FS.mkdirTree('/usr/share/ngspice/scripts');
  mod.FS.writeFile('/usr/share/ngspice/scripts/spinit', '* PowerEDA SPICE primitives\n');
  const engine = new mod.NgSpiceWasm();
  try {
    engine.loadNetlist(deck, '');
    // The WASM command parser looks up branch identifiers in lower case.
    if (engine.command('save ' + signals.join(' ').toLowerCase()) !== 0) throw new Error('NGspice save failed');
    const status = engine.run();
    const raw = JSON.parse(engine.getRawResultJson());
    const { errors, warnings } = raw.diagnostics || {};
    if (!Array.isArray(errors) || !Array.isArray(warnings)) throw new Error('Missing NGspice diagnostics');
    if (status !== 0 || errors.length) throw new Error(`NGspice status ${status}: ${errors.join('\n')}`);
    for (const w of warnings) console.error('Warning:', w);
    return extractWaveform(raw, signals);
  } finally {
    engine.delete();
  }
}

if (require.main === module) {
  solve(JSON.parse(fs.readFileSync(0, 'utf8'))).then(wave => process.stdout.write(wave)).catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
