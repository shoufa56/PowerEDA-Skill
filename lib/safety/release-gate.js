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

  return {
    ok: failures.length === 0,
    failures,
    unsignedWarnings,
    checkedHashes: {
      expectedPcbSha256: art.pcbSha256 || null,
      actualPcbSha256: live.pcbSha256 || null,
      expectedGerberSha256: art.gerberSha256 || null,
      actualGerberSha256: live.gerberSha256 || null,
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
