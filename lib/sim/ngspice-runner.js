'use strict';

// Default to the pinned offline build. Native ngspice is always an explicit choice.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CANDIDATE_PATHS = [
  'ngspice_con',
  'ngspice',
  'C:\\Spice64\\bin\\ngspice_con.exe',
  'C:\\Spice64\\bin\\ngspice.exe',
  'C:\\Program Files\\ngspice\\bin\\ngspice_con.exe',
  'C:\\Program Files\\ngspice\\bin\\ngspice.exe',
  'C:\\msys64\\ucrt64\\bin\\ngspice.exe',
  'C:\\msys64\\mingw64\\bin\\ngspice.exe',
  '/usr/bin/ngspice',
  '/usr/local/bin/ngspice',
  '/opt/homebrew/bin/ngspice',
].filter(Boolean);

function detectNgspice(explicitBin = null) {
  const selected = explicitBin || process.env.NGSPICE_BIN;
  const candidates = selected ? [selected] : CANDIDATE_PATHS;
  for (const candidate of candidates) {
    const bin = /[\\/]/.test(candidate) ? path.resolve(candidate) : candidate;
    try {
      const r = spawnSync(bin, ['-v'], { encoding: 'utf8', timeout: 5000, shell: false, windowsHide: true });
      const out = `${r.stdout || ''}\n${r.stderr || ''}`;
      if (r.status === 0 && /ngspice/i.test(out)) {
        const verLine = out.split(/\r?\n/).find((l) => /ngspice/i.test(l)) || 'ngspice (detected)';
        return { ok: true, executable: bin, version: verLine.trim() };
      }
    } catch {}
  }
  return {
    ok: false,
    executable: null,
    version: null,
    installHint: '未找到指定的原生 NGspice。移除 --ngspice-bin 和 --engine native 可使用随项目提供的 WASM 引擎。',
  };
}

function selectEngine(engine, ngspiceBin) {
  const kind = engine ?? (ngspiceBin ? 'native' : 'wasm');
  if (kind === 'native') return { kind, ...detectNgspice(ngspiceBin) };
  if (kind !== 'wasm' || ngspiceBin) throw new Error('Use --engine wasm or --engine native [--ngspice-bin <path>]');
  const dir = path.resolve(__dirname, '../../vendor/ngspice');
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    for (const file of ['ngspice.js', 'ngspice.wasm']) {
      if (!fs.statSync(path.join(dir, file)).isFile()) throw new Error(file);
    }
    return { kind, ok: true, version: manifest.version, commit: manifest.commit, sha256: manifest.sha256 };
  } catch (err) {
    return { kind, ok: false, version: null, installHint: `项目内的 vendor/ngspice 文件不完整。${err.message}` };
  }
}

function injectRelaxedConvergenceOptions(deck) {
  const relaxedLine = '.options method=gear reltol=5e-3 abstol=1e-9 vntol=1e-4 gmin=1e-10 itl4=200';
  if (/^\.options\b/im.test(deck)) {
    return deck.replace(/^\.options\b.*$/im, `$&\n${relaxedLine}`);
  }
  return deck.replace(/^\.end\b/im, `${relaxedLine}\n.end`);
}

function runNgspiceBatch({ deck, signals, workDir, deckName = 'circuit.cir', waveformFile = 'wave.dat',
  ngspiceBin = null, engine = selectEngine(undefined, ngspiceBin), timeoutMs = 60000,
  autoRetryConvergence = true } = {}) {
  workDir = path.resolve(workDir);
  fs.mkdirSync(workDir, { recursive: true });
  const cirPath = path.join(workDir, deckName);
  const logPath = path.join(workDir, deckName.replace(/\.cir$/i, '.log'));
  const wavePath = path.join(workDir, waveformFile);
  fs.writeFileSync(cirPath, deck, 'utf8');

  const files = { engine, cirPath, logPath, wavePath: null };
  if (!engine.ok) {
    return {
      ok: false,
      executionStatus: 'BLOCKED_BY_MISSING_ENGINE',
      ...files,
      logPath: null,
      error: engine.installHint,
    };
  }

  const options = { cwd: workDir, encoding: 'utf8', timeout: timeoutMs, shell: false, windowsHide: true, maxBuffer: 64 << 20 };
  const wasm = engine.kind === 'wasm';
  const executeOnce = (activeDeck) => {
    fs.writeFileSync(cirPath, activeDeck, 'utf8');
    // A previous attempt must never stand in for a failed run.
    fs.rmSync(wavePath, { force: true });
    fs.rmSync(logPath, { force: true });
    const res = wasm
      ? spawnSync(process.execPath, [path.join(__dirname, 'wasm-worker.js')], { ...options, input: JSON.stringify({ deck: activeDeck, signals }) })
      : spawnSync(engine.executable, ['-b', deckName, '-o', path.basename(logPath)], options);
    const logText = [
      !wasm && fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '',
      !wasm && res.stdout, res.stderr, res.error?.message,
    ].filter(Boolean).join('\n').trim();
    const hasConvergenceErr = /timestep too small|singular matrix|no convergence/i.test(logText);
    const hasSimError = hasConvergenceErr || /fatal error|aborting|simulation interrupted|^error:/im.test(logText);
    const waveExists = wasm ? Boolean(res.stdout?.trim()) : fs.existsSync(wavePath) && fs.statSync(wavePath).size > 0;
    return { res, logText, hasConvergenceErr, hasSimError, waveExists };
  };

  let attempt = executeOnce(deck);
  let convergenceFallbackUsed = false;

  if (autoRetryConvergence && attempt.hasConvergenceErr && (attempt.res.error || attempt.res.status !== 0 || attempt.hasSimError || !attempt.waveExists)) {
    const relaxedDeck = injectRelaxedConvergenceOptions(deck);
    const retry = executeOnce(relaxedDeck);
    if (!retry.res.error && retry.res.status === 0 && !retry.hasSimError && retry.waveExists) {
      attempt = retry;
      convergenceFallbackUsed = true;
    }
  }

  fs.writeFileSync(
    logPath,
    `${engine.version} | exit=${attempt.res.status}${convergenceFallbackUsed ? ' | convergenceFallback=gear-relaxed' : ''}\n${attempt.logText}\n`
  );
  if (attempt.res.error || attempt.res.status !== 0 || attempt.hasSimError || !attempt.waveExists) {
    return { ...files, ok: false, executionStatus: 'SIMULATION_FAILED', exitCode: attempt.res.status,
      convergenceFallbackUsed: false,
      error: `NGspice 求解失败 (exit=${attempt.res.status}) ${attempt.logText.slice(-500) || '未生成有效波形'}` };
  }
  if (wasm) fs.writeFileSync(wavePath, attempt.res.stdout);
  return { ...files, ok: true, executionStatus: 'EXECUTED', exitCode: 0, wavePath,
    convergenceFallbackUsed,
    hasWarning: convergenceFallbackUsed || /warning:/i.test(attempt.logText), logTail: attempt.logText.slice(-800) };
}

module.exports = {
  detectNgspice,
  selectEngine,
  injectRelaxedConvergenceOptions,
  runNgspiceBatch,
};
