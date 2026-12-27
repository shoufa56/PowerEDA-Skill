'use strict';

/**
 * PowerEDA-Skill Independent Pre-Fabrication Safety Review Engine (lib/safety/).
 *
 * Strictly enforces 5-state release gating:
 *   PASS | WARNING | CRITICAL | UNKNOWN | N/A
 *
 * - CRITICAL > 0 or UNKNOWN > 0 => BLOCKED (prohibited from release; CLI exit code 2).
 * - WARNING > 0 (0 CRITICAL, 0 UNKNOWN) => CONDITIONAL_HOLD (requires explicit human engineering sign-off).
 * - Never fabricates missing ratings, never treats ERC/DRC=0 as safety sign-off,
 *   never marks unexecuted simulations/tests/Hi-Pot as PASS, and never claims third-party certification.
 * - Stamps SHA-256 artifact hashes (.epcb2, .esch2, Gerber ZIP) and project version for formal release sign-off.
 */

const fs = require('fs');
const crypto = require('crypto');
const pkg = require('../../package.json');
const { calculatePowerDesign } = require('../calc');
const { withHalfBridgeHvNets } = require('../pcb/rules');
const { locateProjectFiles, analyzeEpcb2Geometry, extractProjectParts } = require('../audit/epcb-parser');
const { runInsulationSafetyChecks, computeInsulationCoordination } = require('./insulation');
const { runFmeaSafetyChecks } = require('./fmea');
const { runComponentStressChecks } = require('./component-stress');
const { runThermalMatrixSafetyChecks } = require('./thermal-matrix');
const { runViaCurrentSafetyChecks } = require('./via-current');
const { runEmiReturnSafetyChecks } = require('./emi-return');
const { runManufacturingSafetyChecks, listZipEntries } = require('./manufacturing');
const { analyzeGerberZip } = require('./gerber-parser');
const { computeProjectHashes, verifyReleaseSignOff, sha256File } = require('./release-gate');
const { buildBringUpTestPlan } = require('./bringup-plan');

const VALID_STATUSES = new Set(['PASS', 'WARNING', 'CRITICAL', 'UNKNOWN', 'N/A']);

function evaluateSimulationSafetyCheck({ topology, simReport = null, simReportPath = null }) {
  let resolvedReport = simReport;
  let simSha256 = null;

  if (!resolvedReport && simReportPath) {
    if (!fs.existsSync(simReportPath)) {
      return {
        provided: true,
        simReportPath,
        simReportSha256: null,
        simVerdict: 'MISSING',
        simulationSummary: null,
        findings: [{
          id: 'SIM-01',
          category: '电路仿真',
          status: 'UNKNOWN',
          title: 'NGSpice 仿真报告文件缺失',
          measured: `文件不存在: ${simReportPath}`,
          threshold: '必须提供有效且完成求解的 simulation.json',
          source: 'simReportPath',
          advice: '请先运行 `powereda simulate` 生成仿真报告后再执行 safety-audit。',
        }],
      };
    }
    simSha256 = sha256File(simReportPath);
    try {
      resolvedReport = JSON.parse(fs.readFileSync(simReportPath, 'utf8'));
    } catch (e) {
      return {
        provided: true,
        simReportPath,
        simReportSha256: simSha256,
        simVerdict: 'INVALID',
        simulationSummary: null,
        findings: [{
          id: 'SIM-01',
          category: '电路仿真',
          status: 'CRITICAL',
          title: 'NGSpice 仿真报告 JSON 解析失败',
          measured: e.message,
          threshold: '合法的 powereda-sim-report JSON',
          source: 'simReportPath',
          advice: '请重新生成 simulation.json。',
        }],
      };
    }
  } else if (resolvedReport && simReportPath && fs.existsSync(simReportPath)) {
    simSha256 = sha256File(simReportPath);
  } else if (resolvedReport) {
    simSha256 = crypto.createHash('sha256').update(Buffer.from(JSON.stringify(resolvedReport), 'utf8')).digest('hex');
  }

  if (!resolvedReport) {
    return {
      provided: false,
      simReportPath: null,
      simReportSha256: null,
      simVerdict: null,
      simulationSummary: null,
      findings: [],
    };
  }

  const schemaOk = String(resolvedReport.schemaVersion || '').startsWith('powereda-sim-report/');
  const simTopo = String(resolvedReport.topology || '').toLowerCase();
  const verdict = String(resolvedReport.verdict || 'UNKNOWN');
  const corners = Array.isArray(resolvedReport.corners) ? resolvedReport.corners : [];
  const executedCorners = corners.filter((c) => c.executionStatus === 'EXECUTED');
  const engineVer = resolvedReport.engine?.version || 'NOT_INSTALLED';

  const summaryObj = {
    verdict,
    topology: simTopo || null,
    engine: engineVer,
    cornerCount: corners.length,
    executedCornerCount: executedCorners.length,
    specSha256: resolvedReport.reproducibility?.specSha256 || null,
    netlistHashes: resolvedReport.reproducibility?.netlistHashes || [],
  };

  if (!schemaOk) {
    return {
      provided: true,
      simReportPath: simReportPath || null,
      simReportSha256: simSha256,
      simVerdict: verdict,
      simulationSummary: summaryObj,
      findings: [{
        id: 'SIM-01',
        category: '电路仿真',
        status: 'CRITICAL',
        title: '仿真报告 schema 无效',
        measured: `schemaVersion=${resolvedReport.schemaVersion || '缺失'}`,
        threshold: 'powereda-sim-report/*',
        source: 'simulation.json',
        advice: '请使用 `powereda simulate` 生成标准仿真报告。',
      }],
    };
  }

  if (simTopo && topology && simTopo !== String(topology).toLowerCase()) {
    return {
      provided: true,
      simReportPath: simReportPath || null,
      simReportSha256: simSha256,
      simVerdict: verdict,
      simulationSummary: summaryObj,
      findings: [{
        id: 'SIM-01',
        category: '电路仿真',
        status: 'CRITICAL',
        title: '仿真报告拓扑与当前审查板不匹配',
        measured: `sim=${simTopo}, board=${topology}`,
        threshold: '仿真报告与审查工程必须为同一拓扑',
        source: 'simulation.json',
        advice: '禁止跨工程/跨拓扑复用仿真报告，请对当前工程重新运行 `powereda simulate`。',
      }],
    };
  }

  let status = 'UNKNOWN';
  let title = '电路仿真未完成求解（禁止虚假放行）';
  let advice = '必须使用真实 NGSpice（内置 WASM 或原生二进制）完成求解并确认波形指标后方可放行。';
  if (verdict === 'SIM_PASS' && executedCorners.length > 0) {
    status = 'PASS';
    title = 'NGSpice 功率级电路仿真通过';
    advice = '已通过开环功率级仿真；仍需结合首板实测验证闭环稳定性与温升。';
  } else if (verdict === 'SIM_WARNING' && executedCorners.length > 0) {
    status = 'WARNING';
    title = 'NGSpice 功率级仿真存在告警，需人工复核签核';
    advice = '请核对仿真报告中的 WARNING 项（纹波/应力/求解器警告），确认裕量可接受后在 signOff 中签核 SIM-01。';
  } else if (verdict === 'SIM_FAIL') {
    status = 'CRITICAL';
    title = 'NGSpice 功率级仿真检出电应力/纹波/直通越限';
    advice = '禁止发板！请根据 simulation.json 整改电感/电容/死区/耐压选型后重新仿真验证。';
  }

  return {
    provided: true,
    simReportPath: simReportPath || null,
    simReportSha256: simSha256,
    simVerdict: verdict,
    simulationSummary: summaryObj,
    findings: [{
      id: 'SIM-01',
      category: '电路仿真',
      status,
      title,
      measured: `verdict=${verdict}, executed=${executedCorners.length}/${corners.length}, engine=${engineVer}`,
      threshold: 'SIM_PASS（或经人工签核的 SIM_WARNING）且至少 1 个工况实际求解',
      source: simReportPath ? 'simulation.json' : 'simReport',
      advice,
    }],
  };
}

const ENGINEERING_DISCLAIMER =
  '本报告由 PowerEDA-Skill 打板前独立安全审查辅助工具生成，仅用于工程自检与风险暴露，不等同于第三方安规认证（如 IEC / UL / CCC）。' +
  'ERC / DRC / 格式校验 0 报错绝不代表 PCB 已满足安全打板条件；所有未执行的电磁仿真、温升实测与耐压试验均保持未执行/待核验状态，绝不标记为 PASS。';

function runSafetyReview({
  spec,
  calc = null,
  parts = [],
  eprj3Path = null,
  diskPcb = null,
  gerberPath = null,
  simReport = null,
  simReportPath = null,
  safetyProfile = {},
  projectVersion = null,
}) {
  const c = withHalfBridgeHvNets(calc || calculatePowerDesign(spec));
  let resolvedDiskPcb = diskPcb;
  let effectiveParts = Array.isArray(parts) ? parts : [];

  if (eprj3Path && fs.existsSync(eprj3Path)) {
    const files = locateProjectFiles(eprj3Path);
    if (!resolvedDiskPcb && files.pcbs.length) {
      resolvedDiskPcb = analyzeEpcb2Geometry(files.pcbs[0], { hvNets: c.pcbConstraints?.hvNets });
    }
    if (effectiveParts.length === 0) {
      effectiveParts = extractProjectParts(eprj3Path);
    }
  }

  const hashes = computeProjectHashes(eprj3Path, gerberPath);

  const ins = runInsulationSafetyChecks({ spec: c.spec, calc: c, diskPcb: resolvedDiskPcb, safetyProfile });
  const fmeaRes = runFmeaSafetyChecks({ spec: c.spec, calc: c, parts: effectiveParts, safetyProfile });
  const stressRes = runComponentStressChecks({ spec: c.spec, calc: c, parts: effectiveParts, safetyProfile });
  const thermalRes = runThermalMatrixSafetyChecks({
    spec: c.spec,
    calc: c,
    parts: effectiveParts,
    diskPcb: resolvedDiskPcb,
    safetyProfile,
  });
  const viaRes = runViaCurrentSafetyChecks({ spec: c.spec, calc: c, diskPcb: resolvedDiskPcb, safetyProfile });
  const emiRes = runEmiReturnSafetyChecks({ spec: c.spec, calc: c, diskPcb: resolvedDiskPcb, safetyProfile });
  const mfgRes = runManufacturingSafetyChecks({
    spec: c.spec,
    calc: c,
    diskPcb: resolvedDiskPcb,
    insulationCoord: ins.coordination,
    gerberPath,
    safetyProfile,
  });
  const simRes = evaluateSimulationSafetyCheck({
    topology: c.topology,
    simReport,
    simReportPath,
  });
  const bringUpPlan = buildBringUpTestPlan({ spec: c.spec, calc: c, safetyProfile });

  const findings = [
    ...ins.findings,
    ...fmeaRes.findings,
    ...stressRes.findings,
    ...thermalRes.findings,
    ...viaRes.findings,
    ...emiRes.findings,
    ...mfgRes.findings,
    ...simRes.findings,
  ];

  for (const f of findings) {
    if (!VALID_STATUSES.has(f.status)) {
      throw new Error(`Invalid safety finding status "${f.status}" on rule ${f.id}`);
    }
  }

  const counts = {
    totalChecks: findings.length,
    pass: findings.filter((f) => f.status === 'PASS').length,
    warning: findings.filter((f) => f.status === 'WARNING').length,
    critical: findings.filter((f) => f.status === 'CRITICAL').length,
    unknown: findings.filter((f) => f.status === 'UNKNOWN').length,
    na: findings.filter((f) => f.status === 'N/A').length,
  };

  let releaseDecision;
  let releaseSummary;
  if (counts.critical > 0 || counts.unknown > 0) {
    releaseDecision = 'BLOCKED';
    releaseSummary = `禁止放行：检出 ${counts.critical} 项 CRITICAL 与 ${counts.unknown} 项 UNKNOWN（关键安全参数缺失或存在致命风险）`;
  } else if (counts.warning > 0) {
    releaseDecision = 'CONDITIONAL_HOLD';
    releaseSummary = `有条件暂缓放行：0 CRITICAL / 0 UNKNOWN，但存在 ${counts.warning} 项 WARNING 风险须逐项人工签核确认与首板实测`;
  } else {
    releaseDecision = 'READY_FOR_ENGINEERING_SIGN_OFF';
    releaseSummary = '工程辅助检查通过（0 CRITICAL / 0 UNKNOWN / 0 WARNING），请完成人工终审与首板实测验证';
  }

  return {
    schemaVersion: 'powereda-safety-review/v2',
    toolVersion: pkg.version,
    generatedAt: new Date().toISOString(),
    topology: c.topology,
    disclaimer: ENGINEERING_DISCLAIMER,
    artifacts: {
      projectVersion: projectVersion || safetyProfile.projectVersion || pkg.version,
      eprj3Path: hashes.eprj3Path,
      pcbSha256: hashes.pcbSha256,
      schSha256: hashes.schSha256,
      gerberPath: hashes.gerberPath,
      gerberSha256: hashes.gerberSha256,
      simReportPath: simRes.simReportPath,
      simReportSha256: simRes.simReportSha256,
      simVerdict: simRes.simVerdict,
    },
    simulationSummary: simRes.simulationSummary,
    summary: {
      ...counts,
      releaseDecision,
      releaseSummary,
      canRelease: releaseDecision === 'READY_FOR_ENGINEERING_SIGN_OFF',
    },
    insulationCoordination: ins.coordination,
    fmea: fmeaRes.fmea,
    thermalMatrix: {
      worstVinLabel: thermalRes.worstVinLabel,
      effThetaJA: thermalRes.effThetaJA,
      thermalBoundary: thermalRes.thermalBoundary,
      assumesExternalHeatsink: thermalRes.assumesExternalHeatsink,
      rows: thermalRes.matrix,
    },
    viaAmpacity: viaRes.singleVia,
    gerberAnalysis: mfgRes.gerberAnalysis
      ? {
          ok: mfgRes.gerberAnalysis.ok,
          copperLayerCount: mfgRes.gerberAnalysis.copperLayerCount,
          totalCopperPrimitives: mfgRes.gerberAnalysis.totalCopperPrimitives,
          totalHoles: mfgRes.gerberAnalysis.totalHoles,
          totalSlots: mfgRes.gerberAnalysis.totalSlots,
          minClearanceMm: mfgRes.gerberAnalysis.minClearanceMm,
          minEdgeClearanceMm: mfgRes.gerberAnalysis.minEdgeClearanceMm,
          hvKeepoutViolationCount: mfgRes.gerberAnalysis.hvKeepoutViolations?.length || 0,
          accidentalBridgeCount: mfgRes.gerberAnalysis.accidentalBridges?.length || 0,
          edaDiffs: mfgRes.gerberAnalysis.edaDiffs || [],
        }
      : null,
    findings,
    bringUpPlan,
  };
}

function renderSafetyMarkdown(report, title = 'PowerEDA 打板前独立安全审查报告（Pre-Fabrication Safety Review）') {
  const s = report.summary;
  const icon = {
    PASS: '🟢 PASS',
    WARNING: '🟡 WARNING',
    CRITICAL: '🔴 CRITICAL',
    UNKNOWN: '🟣 UNKNOWN',
    'N/A': '⚪ N/A',
  };
  const lines = [
    `# ${title}`,
    '',
    `> ⚠️ **工程定位声明**：${report.disclaimer}`,
    '',
    '## 一、安全放行判定总览',
    '',
    `- **放行结论**：\`${s.releaseDecision}\` — ${s.releaseSummary}`,
    `- **拓扑**：\`${report.topology}\` · **版本**：\`${report.artifacts?.projectVersion || report.toolVersion}\` · **生成时间**：${report.generatedAt}`,
    `- **产物哈希锁定**：PCB=\`${report.artifacts?.pcbSha256 ? report.artifacts.pcbSha256.slice(0, 12) : 'N/A'}\` · Gerber=\`${report.artifacts?.gerberSha256 ? report.artifacts.gerberSha256.slice(0, 12) : 'N/A'}\`${report.artifacts?.simReportSha256 ? ` · Sim=\`${report.artifacts.simReportSha256.slice(0, 12)}\` (\`${report.artifacts.simVerdict}\`)` : ''}`,
    `- **统计**：共 **${s.totalChecks}** 项 | 🔴 CRITICAL: **${s.critical}** | 🟣 UNKNOWN: **${s.unknown}** | 🟡 WARNING: **${s.warning}** | 🟢 PASS: **${s.pass}** | ⚪ N/A: **${s.na}**`,
    '',
    '## 二、逐项安全审查明细',
    '',
    '| 规则 | 类别 | 状态 | 结论 | 实测 / 依据 | 安全要求 | 数据来源 |',
    '|---|---|---|---|---|---|---|',
  ];

  for (const f of report.findings) {
    lines.push(
      `| \`${f.id}\` | ${f.category} | ${icon[f.status] || f.status} | ${f.title} | ${f.measured} | ${f.threshold} | ${f.source} |`
    );
  }

  const blockers = report.findings.filter((f) => f.status === 'CRITICAL' || f.status === 'UNKNOWN');
  const warnings = report.findings.filter((f) => f.status === 'WARNING');
  if (blockers.length) {
    lines.push('', '### 🚫 阻断放行项（CRITICAL / UNKNOWN，必须先整改或补齐参数）', '');
    for (const b of blockers) {
      lines.push(`- **[\`${b.id}\` ${b.status}] ${b.title}**：${b.advice}`);
    }
  }
  if (warnings.length) {
    lines.push('', '### ⚠️ 人工签核与风险确认项（WARNING）', '');
    for (const w of warnings) {
      lines.push(`- **[\`${w.id}\` WARNING] ${w.title}**：${w.advice}`);
    }
  }

  if (report.fmea && report.fmea.length) {
    lines.push(
      '',
      '## 三、单点故障分析表（FMEA）',
      '',
      '| 编号 | 关联规则 | 故障模式 | 原因 | 影响 | 现有保护措施 | 严重度 | 剩余风险 |',
      '|---|---|---|---|---|---|---|---|'
    );
    for (const row of report.fmea) {
      lines.push(
        `| ${row.id} | \`${row.ruleId}\` | ${row.faultMode} | ${row.cause} | ${row.effect} | ${row.existingMitigation} | ${row.severity} | ${row.residualRisk} |`
      );
    }
  }

  if (report.thermalMatrix?.rows?.length) {
    lines.push(
      '',
      `## 四、多工况热安全矩阵（${report.thermalMatrix.worstVinLabel}，有效热阻 ${report.thermalMatrix.effThetaJA ?? '未提供'}°C/W）`,
      '',
      '| 环境温度 Ta | 空载 (0%) | 半载 (50%) | 满载 (100%) |',
      '|---|---|---|---|'
    );
    for (const r of report.thermalMatrix.rows) {
      const c0 = r.cases['空载(0%)'];
      const c50 = r.cases['半载(50%)'];
      const c100 = r.cases['满载(100%)'];
      lines.push(
        `| ${r.ambientC}°C | ${c0.tjC}°C (${c0.powerW}W, ${c0.verdict}) | ${c50.tjC}°C (${c50.powerW}W, ${c50.verdict}) | ${c100.tjC}°C (${c100.powerW}W, ${c100.verdict}) |`
      );
    }
  }

  if (report.bringUpPlan?.steps?.length) {
    lines.push(
      '',
      '## 五、首板测试计划（所有测试项初始为 `NOT_EXECUTED`）',
      '',
      `> ${report.bringUpPlan.note}`,
      ''
    );
    for (const st of report.bringUpPlan.steps) {
      lines.push(`### 步骤 ${st.step}：${st.stage}（状态：\`${st.status}\`）`);
      lines.push(`- **目标**：${st.objective}`);
      lines.push(`- **测试方法**：${st.procedure}`);
      lines.push(`- **通过判据**：${st.passCriteria}`);
      lines.push(`- **所需设备**：${st.equipment.join('、')}`);
      if (st.safetyWarning) lines.push(`- **安全警告**：${st.safetyWarning}`);
      lines.push('');
    }
  }

  return lines.join('\n') + '\n';
}

module.exports = {
  VALID_STATUSES,
  ENGINEERING_DISCLAIMER,
  runSafetyReview,
  renderSafetyMarkdown,
  computeInsulationCoordination,
  listZipEntries,
  analyzeGerberZip,
  computeProjectHashes,
  verifyReleaseSignOff,
};
