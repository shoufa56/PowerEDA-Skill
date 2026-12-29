'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { locateProjectFiles } = require('../audit/epcb-parser');

const EDA_OFFICIAL_URLS = {
  downloadCn: 'https://lceda.cn/page/download',
  downloadGlobal: 'https://easyeda.com/page/download',
  cliDocsCn: 'https://prodocs.lceda.cn/cn/api/guide/cli.html',
  minCliVersion: '4.1.70',
  recommendedCliVersion: '4.1.120',
};

function parseEdaSemver(versionStr) {
  const m = String(versionStr || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = Array.isArray(a) ? a : parseEdaSemver(a);
  const pb = Array.isArray(b) ? b : parseEdaSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function getCandidateExecutables({ platform = process.platform, env = process.env } = {}) {
  const list = [];
  if (env && env.LCEDA_CLI) list.push(env.LCEDA_CLI);
  list.push('lceda-pro', 'easyeda-pro');
  if (platform === 'win32') {
    const drives = ['C', 'D', 'E', 'F'];
    for (const d of drives) {
      list.push(
        `${d}:/lceda-pro/lceda-pro.exe`,
        `${d}:/Program Files/lceda-pro/lceda-pro.exe`,
        `${d}:/Program Files (x86)/lceda-pro/lceda-pro.exe`,
        `${d}:/Program Files/JLCEDA Pro/lceda-pro.exe`,
        `${d}:/Program Files/easyeda-pro/easyeda-pro.exe`,
      );
    }
    if (env && env.LOCALAPPDATA) {
      const base = toForwardSlash(env.LOCALAPPDATA);
      list.push(
        `${base}/Programs/lceda-pro/lceda-pro.exe`,
        `${base}/Programs/easyeda-pro/easyeda-pro.exe`,
      );
    }
  } else if (platform === 'darwin') {
    list.push(
      '/Applications/JLCEDA Pro.app/Contents/MacOS/lceda-pro',
      '/Applications/EasyEDA Pro.app/Contents/MacOS/easyeda-pro',
    );
  } else {
    list.push(
      '/opt/lceda-pro/lceda-pro',
      '/opt/easyeda-pro/easyeda-pro',
      '/usr/local/bin/lceda-pro',
    );
  }
  return Array.from(new Set(list.filter(Boolean)));
}

const CANDIDATE_EXECUTABLES = getCandidateExecutables();

function openUrlInBrowser(url) {
  if (process.platform === 'win32') {
    const r = spawnSync('cmd', ['/c', 'start', '', url], { stdio: 'ignore', timeout: 8000 });
    return r.status === 0;
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('open', [url], { stdio: 'ignore', timeout: 8000 });
    return r.status === 0;
  }
  const r = spawnSync('xdg-open', [url], { stdio: 'ignore', timeout: 8000 });
  return r.status === 0;
}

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
    const candidates = getCandidateExecutables();
    for (const cand of candidates) {
      // Skip explicit filesystem paths that don't exist to avoid unnecessary spawn latency
      if ((cand.includes('/') || cand.includes('\\')) && !fs.existsSync(cand)) continue;
      const r = spawnSync(cand, ['--help'], { encoding: 'utf8', shell: false, timeout: 15000 });
      if (r.status === 0 && (r.stdout || '').match(/(JLCEDA|EasyEDA)\s+Pro/i)) {
        const m = (r.stdout || '').match(/((?:JLCEDA|EasyEDA)\s+Pro\s+[\w.-]+)/i);
        if (m) this.version = m[1];
        return cand;
      }
    }
    throw new Error(
      `Could not detect lceda-pro or easyeda-pro CLI. Download JLCEDA Pro v${EDA_OFFICIAL_URLS.recommendedCliVersion}+ from ${EDA_OFFICIAL_URLS.downloadCn} (Global: ${EDA_OFFICIAL_URLS.downloadGlobal}) or set LCEDA_CLI. Docs: ${EDA_OFFICIAL_URLS.cliDocsCn}`
    );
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

/**
 * Non-throwing host EDA probe: detects whether JLCEDA Pro / EasyEDA Pro CLI is installed,
 * checks version >= 4.1.70 (recommended 4.1.120+), checks bridge connectivity via `doctor`,
 * optionally auto-connects (`connect: true`) when installed-but-not-connected, and optionally
 * opens the official download page (`openDownload: true`) when not installed or outdated.
 */
function probeHostEda({
  connect = false,
  openDownload = false,
  executable = null,
  candidates = null,
  execRunner = null,
  openUrlFn = openUrlInBrowser,
} = {}) {
  const runner = execRunner || ((bin, args, timeoutMs = 15000) => spawnSync(bin, args, {
    encoding: 'utf8',
    maxBuffer: 1 << 24,
    shell: false,
    timeout: timeoutMs,
  }));

  const searchList = executable
    ? [executable]
    : (Array.isArray(candidates) ? candidates : getCandidateExecutables());

  let foundBin = null;
  let version = null;
  for (const cand of searchList) {
    if (!execRunner && (cand.includes('/') || cand.includes('\\')) && !fs.existsSync(cand)) continue;
    const h = runner(cand, ['--help'], 15000);
    if (h && h.status === 0 && (h.stdout || '').match(/(JLCEDA|EasyEDA)\s+Pro/i)) {
      foundBin = cand;
      const m = (h.stdout || '').match(/((?:JLCEDA|EasyEDA)\s+Pro\s+[\w.-]+)/i);
      version = m ? m[1] : null;
      break;
    }
  }

  const baseInfo = {
    minCliVersion: EDA_OFFICIAL_URLS.minCliVersion,
    recommendedCliVersion: EDA_OFFICIAL_URLS.recommendedCliVersion,
    downloadPage: EDA_OFFICIAL_URLS.downloadCn,
    downloadPageGlobal: EDA_OFFICIAL_URLS.downloadGlobal,
    cliDocs: EDA_OFFICIAL_URLS.cliDocsCn,
    offlineAvailable: true,
    connectAttempted: false,
    downloadOpened: false,
  };

  if (!foundBin) {
    let downloadOpened = false;
    if (openDownload && typeof openUrlFn === 'function') {
      try { downloadOpened = Boolean(openUrlFn(EDA_OFFICIAL_URLS.downloadCn)); } catch { downloadOpened = false; }
    }
    return {
      status: 'NOT_INSTALLED',
      installed: false,
      connected: false,
      executable: null,
      version: null,
      doctor: null,
      mode: null,
      ...baseInfo,
      downloadOpened,
      nextAction: `未检测到嘉立创 EDA 专业版 CLI（lceda-pro）。请先从官方下载页安装 V${EDA_OFFICIAL_URLS.recommendedCliVersion}+（${EDA_OFFICIAL_URLS.downloadCn}），安装并登录后运行 "node bin/powereda.js detect --connect" 验证连接；若已安装在自定义目录，可设置环境变量 LCEDA_CLI。等待期间可直接使用 calc / simulate / audit 等离线功能。`,
    };
  }

  const verCmp = compareSemver(version, EDA_OFFICIAL_URLS.minCliVersion);
  if (verCmp !== null && verCmp < 0) {
    let downloadOpened = false;
    if (openDownload && typeof openUrlFn === 'function') {
      try { downloadOpened = Boolean(openUrlFn(EDA_OFFICIAL_URLS.downloadCn)); } catch { downloadOpened = false; }
    }
    return {
      status: 'VERSION_TOO_OLD',
      installed: true,
      connected: false,
      executable: foundBin,
      version,
      doctor: null,
      mode: null,
      ...baseInfo,
      downloadOpened,
      nextAction: `检测到 ${version}，低于最低 CLI 支持版本 V${EDA_OFFICIAL_URLS.minCliVersion}（推荐 V${EDA_OFFICIAL_URLS.recommendedCliVersion}+）。请前往 ${EDA_OFFICIAL_URLS.downloadCn} 升级后再运行 "node bin/powereda.js detect --connect"。`,
    };
  }

  const runJson = (args, timeoutMs = 30000) => {
    const r = runner(foundBin, args, timeoutMs);
    if (!r || r.error) return { ok: false, error: { message: r?.error?.message || 'spawn failed' } };
    try {
      return parseJsonEnvelope(r.stdout, r.stderr, args.join(' '));
    } catch (e) {
      return { ok: false, error: { message: e.message } };
    }
  };

  let doctorEnv = runJson(['doctor'], 20000);
  let doctor = doctorEnv.ok ? doctorEnv.value : doctorEnv;
  let connected = Boolean(doctor && doctor.connected === true);
  let connectAttempted = false;

  if (!connected && connect) {
    connectAttempted = true;
    const opened = runJson(['open', '--headless', 'true'], 60000);
    if (opened && opened.ok && opened.value && opened.value.sessionId) {
      try { runJson(['session', 'close', '--session', String(opened.value.sessionId), '--destroy'], 20000); } catch {}
    }
    doctorEnv = runJson(['doctor'], 20000);
    doctor = doctorEnv.ok ? doctorEnv.value : doctorEnv;
    connected = Boolean(doctor && doctor.connected === true);
  }

  const modeEnv = runJson(['mode', 'query'], 15000);
  const mode = modeEnv.ok ? modeEnv.value : modeEnv;

  const status = connected ? 'READY' : 'INSTALLED_NOT_CONNECTED';
  const nextAction = connected
    ? '嘉立创 EDA 专业版 CLI 已就绪并连接，可直接执行 generate / route / audit / export / revise。'
    : '已检测到嘉立创 EDA 专业版 CLI，但桌面桥接尚未连接。运行 "node bin/powereda.js detect --connect" 可自动唤起后台连接，或手动打开嘉立创 EDA 专业版客户端。';

  return {
    status,
    installed: true,
    connected,
    executable: foundBin,
    version,
    doctor,
    mode,
    ...baseInfo,
    connectAttempted,
    nextAction,
  };
}

module.exports = {
  EdaClient,
  EDA_OFFICIAL_URLS,
  toForwardSlash,
  parseEdaSemver,
  compareSemver,
  getCandidateExecutables,
  openUrlInBrowser,
  probeHostEda,
};
