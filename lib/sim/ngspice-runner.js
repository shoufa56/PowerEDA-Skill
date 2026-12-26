'use strict';

/**
 * PowerEDA Stage 3–4 — Standalone NGSpice Batch Runner & Detector.
 *
 * Strictly fail-closed: when `ngspice` is not installed on the host machine, NEVER fabricates
 * simulation waveforms or PASS verdicts — returns `executionStatus: 'BLOCKED_BY_MISSING_ENGINE'`.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CANDIDATE_PATHS = [
  process.env.NGSPICE_BIN,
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
  const candidates = explicitBin ? [explicitBin, ...CANDIDATE_PATHS] : CANDIDATE_PATHS;
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ['-v'], { encoding: 'utf8', timeout: 5000, shell: false });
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
    installHint: '请安装开源 ngspice（Windows: winget install ngspice 或下载 Spice64 并配置 PATH / NGSPICE_BIN）',
  };
}

function runNgspiceBatch({ deck, workDir, deckName = 'circuit.cir', waveformFile = 'wave.dat', ngspiceBin = null, timeoutMs = 60000 } = {}) {
  const det = detectNgspice(ngspiceBin);
  fs.mkdirSync(workDir, { recursive: true });
  const cirPath = path.join(workDir, deckName);
  const logPath = path.join(workDir, deckName.replace(/\.cir$/i, '.log'));
  const wavePath = path.join(workDir, waveformFile);
  fs.writeFileSync(cirPath, deck, 'utf8');

  if (!det.ok) {
    return {
      ok: false,
      executionStatus: 'BLOCKED_BY_MISSING_ENGINE',
      engine: det,
      cirPath,
      logPath: null,
      wavePath: null,
      error: `NGSpice 未安装或不在 PATH 中：${det.installHint}`,
    };
  }

  if (fs.existsSync(wavePath)) {
    try { fs.unlinkSync(wavePath); } catch {}
  }

  const res = spawnSync(det.executable, ['-b', cirPath, '-o', logPath], {
    cwd: workDir,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
  });

  const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : `${res.stdout || ''}\n${res.stderr || ''}`;
  const hasSimError = /timestep too small|singular matrix|no convergence|fatal error|aborting/i.test(logText);
  const waveExists = fs.existsSync(wavePath) && fs.statSync(wavePath).size > 0;

  if (res.status !== 0 || hasSimError || !waveExists) {
    return {
      ok: false,
      executionStatus: 'SIMULATION_FAILED',
      engine: det,
      exitCode: res.status,
      cirPath,
      logPath,
      wavePath: waveExists ? wavePath : null,
      error: hasSimError ? 'NGSpice 求解收敛失败或网表报错（详见 log）' : `NGSpice 退出码=${res.status}，未生成有效波形数据`,
      logTail: logText.slice(-1200),
    };
  }

  return {
    ok: true,
    executionStatus: 'EXECUTED',
    engine: det,
    exitCode: 0,
    cirPath,
    logPath,
    wavePath,
    logTail: logText.slice(-800),
  };
}

module.exports = {
  detectNgspice,
  runNgspiceBatch,
};
