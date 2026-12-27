'use strict';

/**
 * Pre-Fabrication Formal Release Sign-Off Gate (P0-6).
 *
 * Strictly separates debug/prototype export from formal production release export (`export --release`).
 * Enforces:
 *  1. Safety report exists & matches current project version.
 *  2. Current .epcb2 (and .esch2) SHA-256 matches the hashes recorded when the safety report was generated
 *     (blocks release immediately if the PCB/schematic was modified after safety audit!).
 *  3. Gerber ZIP SHA-256 matches the hash recorded in the safety report (when Gerber was audited/supplied).
 *  4. Zero CRITICAL and Zero UNKNOWN findings.
 *  5. Every WARNING finding is explicitly signed off with engineer name & rationale.
 */

const fs = require('fs');
const crypto = require('crypto');
const { locateProjectFiles } = require('../audit/epcb-parser');

function sha256File(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256Files(filePaths = []) {
  const valid = filePaths.filter((p) => p && fs.existsSync(p)).sort();
  if (!valid.length) return null;
  const h = crypto.createHash('sha256');
  for (const p of valid) {
    h.update(fs.readFileSync(p));
    h.update('\n');
  }
  return h.digest('hex');
}

function computeProjectHashes(eprj3Path = null, gerberPath = null) {
  let pcbFiles = [];
  let schFiles = [];
  if (eprj3Path && fs.existsSync(eprj3Path)) {
    const files = locateProjectFiles(eprj3Path);
    pcbFiles = files.pcbs || [];
    schFiles = files.schs || [];
  }
  return {
    eprj3Path: eprj3Path || null,
    pcbFiles,
    schFiles,
    pcbSha256: sha256Files(pcbFiles),
    schSha256: sha256Files(schFiles),
    gerberPath: gerberPath || null,
    gerberSha256: sha256File(gerberPath),
  };
}

/**
 * Verify formal release sign-off conditions. Fail-closed on any mismatch or missing proof.
 */
function verifyReleaseSignOff({
  safetyReport,
  eprj3Path = null,
  gerberPath = null,
  simReport = null,
  simReportPath = null,
  requireSimulation = false,
  signOff = null,
  expectedProjectVersion = null,
}) {
  const failures = [];
  const unsignedWarnings = [];

  if (!safetyReport || typeof safetyReport !== 'object') {
    return {
      ok: false,
      failures: ['MISSING_SAFETY_REPORT: 正式发布导出必须提供有效的安全审查报告 (--safety-report)'],
      checkedHashes: null,
      unsignedWarnings: [],
    };
  }

  if (!String(safetyReport.schemaVersion || '').startsWith('powereda-safety-review/')) {
    failures.push(`INVALID_SCHEMA: 安全报告 schemaVersion 无效 (${safetyReport.schemaVersion || '缺失'})`);
  }

  const art = safetyReport.artifacts || {};

  // 1. Project version consistency
  if (expectedProjectVersion) {
    if (!art.projectVersion) {
      failures.push(`VERSION_MISSING: 安全报告未记录工程版本 (期望 ${expectedProjectVersion})`);
    } else if (String(art.projectVersion) !== String(expectedProjectVersion)) {
      failures.push(`VERSION_MISMATCH: 安全报告版本 (${art.projectVersion}) 与当前工程版本 (${expectedProjectVersion}) 不一致`);
    }
  }

  // 2. Compute live hashes of current PCB / SCH / Gerber
  const live = computeProjectHashes(eprj3Path || art.eprj3Path, gerberPath || art.gerberPath);

  // 3. PCB SHA-256 anti-tamper check
  if (!art.pcbSha256) {
    failures.push('PCB_HASH_MISSING: 安全报告未绑定 .epcb2 文件哈希，无法证明审查后未修改 PCB');
  } else if (!live.pcbSha256) {
    failures.push('PCB_FILE_MISSING: 无法读取当前工程 .epcb2 文件以校验哈希');
  } else if (art.pcbSha256 !== live.pcbSha256) {
    failures.push(
      `PCB_MODIFIED_AFTER_AUDIT: 当前 .epcb2 哈希 (${live.pcbSha256.slice(0, 12)}) 与安全报告 (${art.pcbSha256.slice(0, 12)}) 不一致 — 审查完成后 PCB 已被修改，必须重新执行 safety-audit！`
    );
  }

  // 4. Schematic SHA-256 anti-tamper check (if recorded)
  if (art.schSha256 && live.schSha256 && art.schSha256 !== live.schSha256) {
    failures.push(
      `SCH_MODIFIED_AFTER_AUDIT: 当前 .esch2 哈希 (${live.schSha256.slice(0, 12)}) 与安全报告 (${art.schSha256.slice(0, 12)}) 不一致`
    );
  }

  // 5. Gerber SHA-256 consistency check
  if (!art.gerberSha256) {
    failures.push('GERBER_HASH_MISSING: 安全报告未绑定 Gerber ZIP 哈希，正式发板前必须先完成独立 Gerber 几何复核');
  } else if (!live.gerberSha256) {
    failures.push('GERBER_FILE_MISSING: 无法读取 Gerber ZIP 以校验哈希一致');
  } else if (art.gerberSha256 !== live.gerberSha256) {
    failures.push(
      `GERBER_HASH_MISMATCH: 当前 Gerber ZIP 哈希 (${live.gerberSha256.slice(0, 12)}) 与安全报告 (${art.gerberSha256.slice(0, 12)}) 不一致`
    );
  }

  // 6. Zero CRITICAL and Zero UNKNOWN
  const sum = safetyReport.summary || {};
  if ((sum.critical ?? 1) > 0) {
    failures.push(`CRITICAL_PRESENT: 安全报告存在 ${sum.critical} 项 CRITICAL 致命问题，严禁放行`);
  }
  if ((sum.unknown ?? 1) > 0) {
    failures.push(`UNKNOWN_PRESENT: 安全报告存在 ${sum.unknown} 项 UNKNOWN 未确认项，严禁放行`);
  }

  // 7. All WARNING items explicitly signed off
  const warnings = (safetyReport.findings || []).filter((f) => f.status === 'WARNING');
  if (warnings.length > 0) {
    const ackMap = signOff?.acknowledgedWarnings || {};
    const signer = signOff?.signer || null;
    if (!signer) {
      failures.push(`SIGNOFF_MISSING_SIGNER: 存在 ${warnings.length} 项 WARNING，必须提供签核人 (signOff.signer)`);
    }
    for (const w of warnings) {
      const ack = ackMap[w.id];
      const validAck = (typeof ack === 'string' && ack.trim().length > 0) ||
        (ack && typeof ack === 'object' && typeof ack.reason === 'string' && ack.reason.trim().length > 0);
      if (!validAck) {
        unsignedWarnings.push(w.id);
      }
    }
    if (unsignedWarnings.length > 0) {
      failures.push(`UNSIGNED_WARNINGS: 以下 WARNING 尚未完成人工签核确认: ${unsignedWarnings.join(', ')}`);
    }
  }

  // 8. NGSpice simulation verification gate (enforced whenever requireSimulation=true,
  //    or safetyReport bound a simReportSha256, or caller explicitly supplied simReport/simReportPath)
  const effectiveSimPath = simReportPath || art.simReportPath || null;
  const shouldCheckSim = Boolean(requireSimulation || art.simReportSha256 || simReport || simReportPath);
  let actualSimSha256 = null;
  let actualSimVerdict = null;
  if (shouldCheckSim) {
    let resolvedSim = simReport;
    if (!resolvedSim && effectiveSimPath) {
      if (fs.existsSync(effectiveSimPath)) {
        actualSimSha256 = sha256File(effectiveSimPath);
        try {
          resolvedSim = JSON.parse(fs.readFileSync(effectiveSimPath, 'utf8'));
        } catch (e) {
          failures.push(`SIM_REPORT_INVALID_JSON: 无法解析仿真报告 (${e.message})`);
        }
      } else {
        failures.push(`SIM_REPORT_FILE_MISSING: 无法读取仿真报告文件 (${effectiveSimPath})`);
      }
    } else if (resolvedSim && effectiveSimPath && fs.existsSync(effectiveSimPath)) {
      actualSimSha256 = sha256File(effectiveSimPath);
    } else if (resolvedSim) {
      actualSimSha256 = crypto.createHash('sha256').update(Buffer.from(JSON.stringify(resolvedSim), 'utf8')).digest('hex');
    }

    if (!resolvedSim) {
      if (!failures.some((f) => f.startsWith('SIM_REPORT_'))) {
        failures.push('SIM_REPORT_MISSING: 正式发布要求提供已完成求解的 NGSpice 仿真报告 (--sim-report)');
      }
    } else {
      actualSimVerdict = resolvedSim.verdict || 'UNKNOWN';
      if (!String(resolvedSim.schemaVersion || '').startsWith('powereda-sim-report/')) {
        failures.push(`SIM_INVALID_SCHEMA: 仿真报告 schemaVersion 无效 (${resolvedSim.schemaVersion || '缺失'})`);
      }
      if (safetyReport.topology && resolvedSim.topology &&
          String(resolvedSim.topology).toLowerCase() !== String(safetyReport.topology).toLowerCase()) {
        failures.push(`SIM_TOPOLOGY_MISMATCH: 仿真拓扑 (${resolvedSim.topology}) 与安全报告拓扑 (${safetyReport.topology}) 不一致`);
      }
      if (art.simReportSha256 && actualSimSha256 && art.simReportSha256 !== actualSimSha256) {
        failures.push(
          `SIM_REPORT_MODIFIED_AFTER_AUDIT: 当前仿真报告哈希 (${actualSimSha256.slice(0, 12)}) 与安全报告 (${art.simReportSha256.slice(0, 12)}) 不一致`
        );
      }
      const executedCorners = (resolvedSim.corners || []).filter((c) => c.executionStatus === 'EXECUTED');
      if (actualSimVerdict === 'SIM_FAIL') {
        failures.push('SIM_VERDICT_FAIL: NGSpice 仿真判定为 SIM_FAIL（电应力/纹波/直通越限），严禁正式发板');
      } else if (actualSimVerdict === 'SIM_WARNING') {
        const ackMap = signOff?.acknowledgedWarnings || {};
        const simAck = ackMap['SIM-01'] || signOff?.acknowledgedSimulationWarning;
        const hasSimAck = (typeof simAck === 'string' && simAck.trim().length > 0) ||
          (simAck && typeof simAck === 'object' && typeof simAck.reason === 'string' && simAck.reason.trim().length > 0);
        if (!signOff?.signer || !hasSimAck) {
          failures.push('UNSIGNED_SIM_WARNING: 仿真判定为 SIM_WARNING，必须在 signOff 中签核 SIM-01 后方可放行');
        }
      } else if (actualSimVerdict !== 'SIM_PASS' || executedCorners.length === 0) {
        failures.push(`SIM_VERDICT_INCOMPLETE: 仿真未完成真实求解 (verdict=${actualSimVerdict}, executed=${executedCorners.length})，禁止放行`);
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    unsignedWarnings,
    checkedHashes: {
      expectedPcbSha256: art.pcbSha256 || null,
      actualPcbSha256: live.pcbSha256 || null,
      expectedGerberSha256: art.gerberSha256 || null,
      actualGerberSha256: live.gerberSha256 || null,
      expectedSimSha256: art.simReportSha256 || null,
      actualSimSha256,
      simVerdict: actualSimVerdict || art.simVerdict || null,
      projectVersion: art.projectVersion || null,
    },
  };
}

module.exports = {
  sha256File,
  sha256Files,
  computeProjectHashes,
  verifyReleaseSignOff,
};
