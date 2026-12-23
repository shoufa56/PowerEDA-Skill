'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { locateProjectFiles } = require('../audit/epcb-parser');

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
   * Execute JS async body inside a session using --code-file (safe on Windows, avoids 32KB CreateProcess limit
   * for BOTH code AND large args payloads on complex 40+ part 4-layer boards!).
   */
  invoke(sessionId, codeStr, argsObj = undefined, timeoutMs = 120000) {
    const tmpDir = path.join(os.tmpdir(), 'powereda-cli');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tag = crypto.randomBytes(6).toString('hex');
    const codeFile = path.join(tmpDir, `inv_${tag}.js`);
    const argsJson = argsObj !== undefined ? JSON.stringify(argsObj) : null;
    const inlineArgs = Boolean(argsJson && argsJson.length > 6000);
    const finalCode = inlineArgs
      ? `const __POWEREDA_INLINE_ARGS__ = ${argsJson};\n${codeStr.replace(/__CLI__\.args/g, '__POWEREDA_INLINE_ARGS__')}`
      : codeStr;
    fs.writeFileSync(codeFile, finalCode, 'utf8');
    try {
      const argv = [
        'invoke',
        '--session', String(sessionId),
        '--code-file', toForwardSlash(codeFile),
        '--timeout', String(timeoutMs),
      ];
      if (argsJson !== null && !inlineArgs) {
        argv.push('--args', argsJson);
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

  formatValidate(filePath, { lenient = true, maxProblems = 50 } = {}) {
    const argv = ['format', 'validate', '--file', toForwardSlash(filePath)];
    if (lenient) argv.push('--lenient');
    if (Number.isFinite(Number(maxProblems)) && Number(maxProblems) > 0) {
      argv.push('--max-problems', String(Math.floor(Number(maxProblems))));
    }
    const env = this.run(argv, 30000);
    if (!env.ok) {
      throw new Error(`format validate failed: ${env.error?.message}`);
    }
    const res = env.value;
    // Fail-closed response validation: an empty `{}` or a result missing the required numeric error
    // counters must NEVER be treated as "0 errors" by the caller.
    if (!res || typeof res !== 'object' || Array.isArray(res)) {
      throw new Error('format validate returned malformed response (not an object)');
    }
    const summary = res.summary;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary) || typeof summary.error !== 'number' || !Number.isFinite(summary.error)) {
      throw new Error('format validate returned malformed response (missing numeric summary.error)');
    }
    for (const k of ['warning', 'info']) {
      if (summary[k] != null && (typeof summary[k] !== 'number' || !Number.isFinite(summary[k]))) {
        throw new Error(`format validate returned malformed response (summary.${k} is not a number)`);
      }
    }
    if (summary.byCode != null && (typeof summary.byCode !== 'object' || Array.isArray(summary.byCode))) {
      throw new Error('format validate returned malformed response (summary.byCode is not an object)');
    }
    if (res.problems != null && !Array.isArray(res.problems)) {
      throw new Error('format validate returned malformed response (problems is not an array)');
    }
    return res;
  }

  /**
   * Run official `lceda-pro format validate` across every .esch2 and .epcb2 in an .eprj3 project.
   * Uses `--lenient` by default so legacy editor-omitted schema fields remain warnings while structural
   * errors (`error > 0`) and dangling cross-references (`REF_DANGLING > 0`) are strictly caught.
   */
  validateProjectFormat(eprj3Path, { lenient = true, maxProblems = 50 } = {}) {
    if (!eprj3Path || !fs.existsSync(eprj3Path)) {
      return {
        checked: false,
        ok: false,
        eprj3Path: eprj3Path || null,
        error: 'Project path does not exist',
        fileCount: 0,
        totalErrors: 0,
        totalWarnings: 0,
        refDanglingCount: 0,
        byCode: {},
        files: [],
      };
    }
    const located = locateProjectFiles(eprj3Path);
    const targets = [
      ...(located.schs || []).map((f) => ({ file: f, type: 'sch' })),
      ...(located.pcbs || []).map((f) => ({ file: f, type: 'pcb' })),
    ];
    let totalErrors = 0;
    let totalWarnings = 0;
    let refDanglingCount = 0;
    const byCode = {};
    const files = [];

    for (const t of targets) {
      let res;
      try {
        res = this.formatValidate(t.file, { lenient, maxProblems });
      } catch (e) {
        return {
          checked: false,
          ok: false,
          eprj3Path,
          error: `format validate failed for ${path.basename(t.file)}: ${e.message}`,
          fileCount: 0,
          totalErrors: null,
          totalWarnings: null,
          refDanglingCount: null,
          byCode: {},
          files: [],
        };
      }
      const summary = res && typeof res === 'object' ? res.summary : null;
      if (!summary || typeof summary !== 'object' || Array.isArray(summary) || typeof summary.error !== 'number' || !Number.isFinite(summary.error)) {
        return {
          checked: false,
          ok: false,
          eprj3Path,
          error: `format validate returned malformed/empty response for ${path.basename(t.file)} (missing numeric summary.error)`,
          fileCount: 0,
          totalErrors: null,
          totalWarnings: null,
          refDanglingCount: null,
          byCode: {},
          files: [],
        };
      }
      const errCnt = Number(summary.error || 0);
      const warnCnt = Number(summary.warning || 0);
      const infoCnt = Number(summary.info || 0);
      const codeMap = summary.byCode || {};
      const dangling = Number(codeMap.REF_DANGLING || 0);
      totalErrors += errCnt;
      totalWarnings += warnCnt;
      refDanglingCount += dangling;
      for (const [k, v] of Object.entries(codeMap)) {
        byCode[k] = (byCode[k] || 0) + Number(v || 0);
      }
      files.push({
        file: t.file,
        name: path.basename(t.file),
        type: t.type,
        ok: errCnt === 0 && dangling === 0,
        error: errCnt,
        warning: warnCnt,
        info: infoCnt,
        refDangling: dangling,
        byCode: codeMap,
        problems: (res.problems || []).filter((p) => p.severity === 'error' || p.code === 'REF_DANGLING'),
      });
    }

    return {
      checked: true,
      lenient: Boolean(lenient),
      eprj3Path,
      fileCount: files.length,
      ok: files.length > 0 && totalErrors === 0 && refDanglingCount === 0,
      totalErrors,
      totalWarnings,
      refDanglingCount,
      byCode,
      files,
    };
  }

  /**
   * Wait until an opened .eprj3 project finishes loading its project tree & PCB/SCH list.
   * If optional projectId is passed and --path did not auto-bind within 4s, falls back to openProject(projectId).
   */
  waitProjectLoaded(sessionId, timeoutMs = 30000, projectId = null) {
    const code = `
      const maxSteps = Math.max(4, Math.ceil((__CLI__.args.timeoutMs || 30000) / 500));
      const fallbackPid = __CLI__.args.projectId || null;
      let retriedOpen = false;
      for (let i = 0; i < maxSteps; i++) {
        const cur = await eda.dmt_Project.getCurrentProjectInfo();
        const schs = await eda.dmt_Schematic.getAllSchematicsInfo();
        const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
        if (cur && schs && schs.length) {
          let pcb = (pcbs && pcbs.length) ? pcbs[0] : null;
          if (!pcb) {
            const boards = await eda.dmt_Board.getAllBoardsInfo();
            const bName = boards && boards[0] ? boards[0].name : undefined;
            const newPcbUuid = await eda.dmt_Pcb.createPcb(bName);
            await eda.dmt_Project.waitForReady(cur.uuid, 30000);
            const refreshed = await eda.dmt_Pcb.getAllPcbsInfo();
            pcb = (refreshed || []).find(p => p.uuid === newPcbUuid) || (refreshed && refreshed[0]) || null;
          }
          if (pcb) {
            return {
              waitedMs: i * 500,
              project: { uuid: cur.uuid, name: cur.name, friendlyName: cur.friendlyName },
              schematic: schs[0],
              pcb,
            };
          }
        }
        if (i === 8 && fallbackPid && !retriedOpen) {
          retriedOpen = true;
          try { await eda.dmt_Project.openProject(fallbackPid); } catch {}
        }
        await new Promise(r => setTimeout(r, 500));
      }
      throw new Error('Timed out waiting for project tree to load');
    `;
    return this.invoke(sessionId, code, { timeoutMs, projectId }, timeoutMs + 15000);
  }

  /**
   * Helper: run a callback inside a managed CLI session and guarantee cleanup (--destroy),
   * unless `openOpts.keepOpen === true` (used by `--live-ui` so the user can inspect the live desktop window!).
   */
  async withSession(fn, openOpts = {}) {
    const { keepOpen = false, ...restOpts } = openOpts;
    const sess = this.open(restOpts);
    try {
      return await fn(sess.sessionId, sess);
    } finally {
      if (!keepOpen) {
        try { this.close(sess.sessionId, true); } catch {}
      }
    }
  }
}

module.exports = { EdaClient, toForwardSlash };
