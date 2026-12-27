'use strict';

const { parseNgspiceWrdata, analyzeSimulationWaveforms } = require('./waveform-analyzer');

// Single transient dataset, shared time axis. The LCEDA extension writes a
// UTF-8 BOM and unit-bearing headers, with branch currents such as l1#branch.
function header(name) {
  return name === 'time' ? 'Time (s)' : `${name} (${name.startsWith('v(') ? 'V' : 'A'})`;
}

function renderWaveformCsv(parsed, d) {
  const rows = [['time', ...d.signals].map(header).join(',')];
  for (let i = 0; i < parsed.sampleCount; i++) {
    rows.push(d.waveformColumns.map(name => parsed.series[name][i]).join(','));
  }
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}

function readWaveformCsv(text, d) {
  const [first, ...rows] = text.trim().split(/\r?\n/);
  const normalize = s => s.trim().replace(/^"|"$/g, '').toLowerCase()
    .replace(/^([a-z0-9_]+)#branch /, 'i($1) ');
  const columns = first.split(',').map(normalize);
  const indices = ['time', ...d.signals].map(signal => {
    const key = normalize(header(signal));
    return columns.indexOf(key) === columns.lastIndexOf(key) ? columns.indexOf(key) : -1;
  });
  if (indices.includes(-1)) return { ok: false, error: 'LCEDA_CSV_MISSING_OR_DUPLICATE_SIGNAL' };
  const selected = rows.map(line => {
    const fields = line.split(',');
    if (fields.length !== columns.length) return 'NaN';
    return indices.map(i => fields[i].trim().replace(/^"|"$/g, '') || 'NaN').join(' ');
  });
  return parseNgspiceWrdata(selected.join('\n'), d.waveformColumns);
}

function compareWaveformCsv(text, d, spec, reference) {
  const parsed = readWaveformCsv(text, d);
  const imported = analyzeSimulationWaveforms(parsed, { ...d, spec });
  const delta = {};
  for (const [key, value] of Object.entries(imported.metrics)) {
    if (!['sampleCount', 'steadyStateSamples', 'shootThroughOverlapSamples'].includes(key)) {
      delta[key] = Number((value - reference.metrics[key]).toPrecision(8));
    }
  }
  // The CSV has no trusted circuit identity. Report differences without
  // certifying the circuit, or changing the result of the local solve.
  return { imported, delta };
}

module.exports = { renderWaveformCsv, compareWaveformCsv };
