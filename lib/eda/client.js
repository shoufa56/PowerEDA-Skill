'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CANDIDATE_EXECUTABLES = process.platform === 'win32'
  ? [
      process.env.LCEDA_CLI,
      'lceda-pro',
      'easyeda-pro',
      'D:/lceda-pro/lceda-pro.exe',
      'C:/Program Files/lceda-pro/lceda-pro.exe',
      'C:/Program Files/easyeda-pro/easyeda-pro.exe',
    ].filter(Boolean)
  : [process.env.LCEDA_CLI, 'lceda-pro', 'easyeda-pro'].filter(Boolean);

function toForwardSlash(p) {
  return String(p).replace(/\\/g, '/');
}

function parseJsonEnvelope(stdout, stderr, cmdDesc) {
  const raw = (stdout || '').trim();
  if (!raw) {
    throw new Error(`CLI returned empty output for ${cmdDesc}. stderr=${(stderr || '').trim()}`);
  }
  // Find first JSON object line in case stray logs preceded it
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < start) {
    throw new Error(`CLI non-JSON output for ${cmdDesc}: ${raw.slice(0, 300)}`);
  }
  return JSON.parse(raw.slice(start, end + 1));
}

class EdaClient {
  constructor(executable = null) {
    this.executable = executable || this._detectExecutable();
    this.version = null;
  }

  _detectExecutable() {
    for (const cand of CANDIDATE_EXECUTABLES) {
      const r = spawnSync(cand, ['--help'], { encoding: 'utf8', shell: false, timeout: 15000 });
      if (r.status === 0 && (r.stdout || '').match(/(JLCEDA|EasyEDA)\s+Pro/i)) {
        const m = (r.stdout || '').match(/((?:JLCEDA|EasyEDA)\s+Pro\s+[\w.-]+)/i);
        if (m) this.version = m[1];
        return cand;
      }
    }
    throw new Error('Could not detect lceda-pro or easyeda-pro CLI. Ensure JLCEDA Pro v4.1.70+ desktop client is installed.');
  }

  run(args, timeoutMs = 60000) {
    const r = spawnSync(this.executable, args, {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      shell: false,
      timeout: timeoutMs + 15000,
    });
    if (r.error) throw r.error;
    return parseJsonEnvelope(r.stdout, r.stderr, args.slice(0, 2).join(' '));
  }

  detect() {
    if (!this.version) {
      const h = spawnSync(this.executable, ['--help'], { encoding: 'utf8', shell: false, timeout: 15000 });
      const m = (h.stdout || '').match(/((?:JLCEDA|EasyEDA)\s+Pro\s+[\w.-]+)/i);
      if (m) this.version = m[1];
    }
    const doctor = this.run(['doctor']);
    const mode = this.run(['mode', 'query']);
    return {
      executable: this.executable,
      version: this.version,
      doctor: doctor.ok ? doctor.value : doctor,
      mode: mode.ok ? mode.value : mode,
    };
  }

  open({ projectPath = null, headless = false } = {}) {
    const args = ['open'];
    if (projectPath) args.push('--path', toForwardSlash(projectPath));
    if (headless) args.push('--headless', 'true');
    const env = this.run(args, 60000);
    if (!env.ok) {
      throw new Error(`open failed: ${env.error?.code} ${env.error?.message}`);
    }
    return env.value;
  }

  close(sessionId, destroy = true) {
    const args = ['session', 'close', '--session', String(sessionId)];
    if (destroy) args.push('--destroy');
    return this.run(args, 30000);
  }

  listSessions() {
    const env = this.run(['session', 'list'], 15000);
    if (!env.ok) throw new Error(`session list failed: ${env.error?.message}`);
    return env.value;
  }

  /**
   * Execute JS async body inside a session using --code-file (safe on Windows, avoids 32KB limit).
   */
  invoke(sessionId, codeStr, argsObj = undefined, timeoutMs = 120000) {
    const tmpDir = path.join(os.tmpdir(), 'powereda-cli');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tag = crypto.randomBytes(6).toString('hex');
    const codeFile = path.join(tmpDir, `inv_${tag}.js`);
    fs.writeFileSync(codeFile, codeStr, 'utf8');
    try {
      const argv = [
        'invoke',
        '--session', String(sessionId),
        '--code-file', toForwardSlash(codeFile),
        '--timeout', String(timeoutMs),
      ];
      if (argsObj !== undefined) {
        argv.push('--args', JSON.stringify(argsObj));
      }
      const env = this.run(argv, timeoutMs);
      if (!env.ok) {
        const msg = env.error ? `${env.error.code}: ${env.error.message}` : JSON.stringify(env);
        throw new Error(`invoke failed: ${msg}`);
      }
      return env.value;
    } finally {
      try { fs.unlinkSync(codeFile); } catch {}
    }
  }

  formatValidate(filePath) {
    const env = this.run(['format', 'validate', '--file', toForwardSlash(filePath)], 30000);
    if (!env.ok) {
      throw new Error(`format validate failed: ${env.error?.message}`);
    }
    return env.value;
  }

  /**
   * Helper: run a callback inside a managed CLI session and guarantee cleanup (--destroy).
   */
  async withSession(fn, openOpts = {}) {
    const sess = this.open(openOpts);
    try {
      return await fn(sess.sessionId, sess);
    } finally {
      try { this.close(sess.sessionId, true); } catch {}
    }
  }
}

module.exports = { EdaClient, toForwardSlash };
