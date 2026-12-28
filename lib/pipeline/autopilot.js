'use strict';

/**
 * PowerEDA Unified End-to-End Autopilot Pipeline:
 *   Design -> Simulate -> Audit & Safety Review -> Auto-Remediate (ECO) -> Re-Verify -> Release Gate
 *
 * Supports two execution modes:
 *  - `offline: true`  : Pure Node.js + bundled WASM NGSpice closed-loop verification (zero external EDA dependency)
 *  - `offline: false` : Full live JLCEDA Pro flow (generate -> route -> simulate -> audit/safety -> ECO revise -> re-verify)
 */

const fs = require('fs');
const path = require('path');
const pkg = require('../../package.json');
const { calculatePowerDesign, renderCalculationMarkdown, validatePowerSpec } = require('../calc');
const { buildSchematicBlueprint, checkPolarityAndBusShorts, autoFixPolarityOrientation } = require('../schematic/topologies');
const { buildPowerPlacementPlan } = require('../pcb/placer');
const { exportBomFiles } = require('../parts/lcsc-selector');
const { generatePowerSchematic } = require('../schematic/builder');
const { routePowerPcb } = require('../pcb/pipeline');
const { runCircuitSimulation, renderSimulationMarkdown } = require('../sim');
const { auditPowerDesign, renderAuditMarkdown } = require('../audit/auditor');
const { runSafetyReview, renderSafetyMarkdown, verifyReleaseSignOff } = require('../safety');
const { revisePowerProject, evaluateEcoGate } = require('../revise/reviser');

const PIPELINE_SCHEMA_VERSION = 'powereda-pipeline/v1';

/**
 * Deterministic engineering auto-remediation planner.
 * Inspects audit + simulation + safety findings and proposes safe, bounded spec adjustments
 * without ever fabricating missing user ratings or silently bypassing hard safety blockers.
 */
function buildAutoRemediationSpec({ spec, calc, auditReport = null, simReport = null, safetyReport = null }) {
  const nextSpec = JSON.parse(JSON.stringify(spec));
  const actions = [];
  const topo = String(calc?.topology || spec?.topology || '').toLowerCase();

  const auditFindings = auditReport?.findings || [];
  const safetyFindings = safetyReport?.findings || [];
  const simFindings = (simReport?.corners || []).flatMap((c) => c.analysis?.findings || []);

  // 1. Buck / Boost output ripple or inductor ripple ratio excess -> tighten rippleRatio
  const hasRippleIssue =
    simFindings.some((f) => /ripple|纹波/i.test(`${f.id || ''} ${f.detail || ''}`) && (f.severity === 'FAIL' || f.severity === 'WARNING')) ||
    auditFindings.some((f) => (f.status === 'CRITICAL' || f.status === 'WARNING') && /ripple|纹波/i.test(`${f.title || ''} ${f.measured || ''}`));
  if ((topo === 'buck' || topo === 'boost') && hasRippleIssue) {
    const curRatio = Number(nextSpec.rippleRatio ?? (topo === 'boost' ? 0.35 : 0.30));
    if (curRatio > 0.18) {
      const nextRatio = Number(Math.max(0.15, curRatio - 0.10).toFixed(2));
      nextSpec.rippleRatio = nextRatio;
      actions.push({
        rule: 'AUTO-RIPPLE-01',
        field: 'rippleRatio',
        before: curRatio,
        after: nextRatio,
        reason: '仿真或审查检出输出/电感纹波偏高，收紧电感纹波系数以增大感量与滤波裕量',
      });
    }
  }

  // 2. Buck UVLO startup failure -> enable calculated E96 UVLO divider
  const hasUvloIssue = auditFindings.some((f) => f.id === 'UVLO-01' && (f.status === 'CRITICAL' || f.status === 'WARNING'));
  if (topo === 'buck' && hasUvloIssue && !nextSpec.uvloDivider) {
    nextSpec.uvloDivider = true;
    actions.push({
      rule: 'AUTO-UVLO-01',
      field: 'uvloDivider',
      before: Boolean(spec.uvloDivider),
      after: true,
      reason: 'UVLO-01 检出欠压启动风险，启用自动 E96 UVLO 分压计算',
    });
  }

  // 3. Half-Bridge shoot-through or insufficient dead-time -> increase deadTimeMinNs
  const hasShootThrough = simFindings.some(
    (f) => /shoot|直通|overlap|重叠/i.test(`${f.id || ''} ${f.detail || ''}`) && (f.severity === 'FAIL' || f.severity === 'WARNING')
  );
  if (topo === 'halfbridge' && hasShootThrough) {
    const curDt = Number(nextSpec.deadTimeMinNs ?? 600);
    if (curDt < 1200) {
      const nextDt = Math.min(1200, Math.max(600, curDt + 200));
      nextSpec.deadTimeMinNs = nextDt;
      actions.push({
        rule: 'AUTO-HB-DT-01',
        field: 'deadTimeMinNs',
        before: curDt,
        after: nextDt,
        reason: '半桥仿真检出上下管直通/重叠风险，自动增加死区时间',
      });
    }
  }

  // 4. Half-Bridge shunt power overload -> increase parallel shunt count
  const hasShuntOverload =
    auditFindings.some((f) => /shunt|采样电阻/i.test(`${f.title || ''} ${f.measured || ''}`) && f.status === 'CRITICAL') ||
    safetyFindings.some((f) => /shunt|采样电阻/i.test(`${f.title || ''} ${f.measured || ''}`) && f.status === 'CRITICAL');
  if (topo === 'halfbridge' && hasShuntOverload) {
    const curCount = Number(nextSpec.shuntCount ?? 4);
    if (curCount < 6) {
      const nextCount = Math.min(6, curCount + 2);
      nextSpec.shuntCount = nextCount;
      actions.push({
        rule: 'AUTO-HB-SHUNT-01',
        field: 'shuntCount',
        before: curCount,
        after: nextCount,
        reason: '低端采样电阻功率裕量不足，增加并联采样电阻数量',
      });
    }
  }

  // 5. Copper / thermal margin warning or HV clearance squeeze on 1oz board -> upgrade to 2oz copper
  const hasThermalOrCopperIssue =
    auditFindings.some((f) => /THM|热|载流|线宽/i.test(`${f.id || ''} ${f.title || ''}`) && f.status === 'CRITICAL') ||
    safetyFindings.some((f) => f.category === '热安全' && f.status === 'CRITICAL');
  const hasHvClearanceSqueeze =
    auditFindings.some((f) => f.id === 'PCB-02' && (f.status === 'CRITICAL' || f.status === 'WARNING'));
  if (hasThermalOrCopperIssue || hasHvClearanceSqueeze) {
    const curOz = Number(nextSpec.copperOz ?? 1);
    if (curOz < 2) {
      nextSpec.copperOz = 2;
      actions.push({
        rule: 'AUTO-COPPER-01',
        field: 'copperOz',
        before: curOz,
        after: 2,
        reason: hasHvClearanceSqueeze
          ? '高压/电气间距偏紧，将铜厚升级为 2oz 以缩减同等载流所需线宽并释放爬电间距'
          : '检出热/载流严重告警，将 PCB 铜厚从 1oz 升级为 2oz 以降低温升与阻抗',
      });
    }
  }

  // 6. Body collision (DFM-01) or persistent HV clearance squeeze -> expand board outline by 10% for placer collision resolution
  const hasBodyCollision = auditFindings.some((f) => f.id === 'DFM-01' && f.status === 'CRITICAL');
  if (hasBodyCollision || (hasHvClearanceSqueeze && Number(nextSpec.copperOz ?? 1) >= 2)) {
    const curW = Number(nextSpec.boardOutlineMil?.width || calc?.boardOutlineMil?.width || 2680);
    const curH = Number(nextSpec.boardOutlineMil?.height || calc?.boardOutlineMil?.height || 1340);
    if (curW < 5200 && curH < 4400) {
      const nextBoard = { width: Math.round(curW * 1.1), height: Math.round(curH * 1.1) };
      nextSpec.boardOutlineMil = nextBoard;
      actions.push({
        rule: 'AUTO-BOARD-01',
        field: 'boardOutlineMil',
        before: { width: curW, height: curH },
        after: nextBoard,
        reason: hasBodyCollision
          ? 'DFM-01 检出器件实体碰撞，自动将板框宽高扩展 10% 并触发自适应布局消解碰撞'
          : '2oz 铜厚下高压间距仍偏紧，自动将板框宽高扩展 10% 释放高压布线走廊',
      });
    }
  }

  return {
    changed: actions.length > 0,
    nextSpec,
    actions,
  };
}

/**
 * Detect dangling/isolated vias after copper pour edits (vias not overlapping any same-net track or pour).
 */
function detectDanglingVias(vias = [], tracks = [], pours = []) {
  const dangling = [];
  for (const v of vias) {
    const net = String(v.net || '');
    if (!net) {
      dangling.push({ ...v, reason: 'EMPTY_NET_VIA' });
      continue;
    }
    const r = Number(v.outerDiaMil || v.diameterMil || 24) / 2 + 4;
    const hitPour = pours.some((p) => {
      if (String(p.net || '') !== net) return false;
      const x0 = Math.min(p.x0, p.x1) - r;
      const x1 = Math.max(p.x0, p.x1) + r;
      const y0 = Math.min(p.y0, p.y1) - r;
      const y1 = Math.max(p.y0, p.y1) + r;
      return v.x >= x0 && v.x <= x1 && v.y >= y0 && v.y <= y1;
    });
    if (hitPour) continue;
    const hitTrack = tracks.some((t) => {
      if (String(t.net || '') !== net) return false;
      const tw = Number(t.widthMil || t.width || 12) / 2 + r;
      const minX = Math.min(t.x1, t.x2) - tw;
      const maxX = Math.max(t.x1, t.x2) + tw;
      const minY = Math.min(t.y1, t.y2) - tw;
      const maxY = Math.max(t.y1, t.y2) + tw;
      return v.x >= minX && v.x <= maxX && v.y >= minY && v.y <= maxY;
    });
    if (!hitTrack) {
      dangling.push({ ...v, reason: 'ISOLATED_VIA_NO_TRACK_OR_POUR' });
    }
  }
  return { count: dangling.length, dangling };
}

function summarizeIteration({ round, spec, calc, simReport, auditReport, safetyReport, ecoReport, remediationActions }) {
  return {
    round,
    spec,
    topology: calc.topology,
    simVerdict: simReport?.verdict || 'NOT_RUN',
    auditSummary: auditReport?.summary || null,
    safetySummary: safetyReport?.summary || null,
    ecoGatePassed: ecoReport ? Boolean(ecoReport.gatePassed) : null,
    ecoGateFailures: ecoReport ? (ecoReport.gateFailures || []) : [],
    remediationActions: remediationActions || [],
  };
}

async function runAutopilotPipeline({
  spec,
  projectName = null,
  outDir = null,
  offline = true,
  optimize = false,
  headless = true,
  liveUi = false,
  keepOpen = false,
  engine = null,
  ngspiceBin = null,
  sweep = false,
  safetyProfile = {},
  gerberPath = null,
  signOff = null,
  projectVersion = null,
  autoRemediate = true,
  maxRemediationRounds = 2,
  requireReleaseGate = false,
  edaClient = null,
} = {}) {
  validatePowerSpec(spec);
  const topo = String(spec.topology).toLowerCase();
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 12);
  const resolvedName = projectName || `${spec.name || `PowerEDA-${topo}`}-${stamp}`;
  const workDir = path.resolve(outDir || path.join('out/pipeline', resolvedName));
  fs.mkdirSync(workDir, { recursive: true });

  const iterations = [];
  let currentSpec = JSON.parse(JSON.stringify(spec));
  let manifest = null;
  let pcbReport = null;
  let lastCalc = null;
  let lastBlueprint = null;
  let lastBomFiles = null;
  let lastSimReport = null;
  let lastSimPath = null;
  let lastAuditReport = null;
  let lastAuditPath = null;
  let lastSafetyReport = null;
  let lastSafetyPath = null;
  let lastEcoReport = null;

  const maxRounds = autoRemediate ? Math.max(0, Number(maxRemediationRounds) || 0) : 0;

  for (let round = 0; round <= maxRounds; round++) {
    const roundDir = path.join(workDir, `round_${round}`);
    fs.mkdirSync(roundDir, { recursive: true });

    // ---- Stage 1: Design (Calc + Blueprint + Polarity/Short Pre-Check + Adaptive Floorplan) ----
    lastCalc = calculatePowerDesign(currentSpec);
    lastBlueprint = buildSchematicBlueprint(lastCalc);
    const polarityCheck = checkPolarityAndBusShorts(lastBlueprint);
    if (!polarityCheck.ok && autoRemediate) {
      const fixedPol = autoFixPolarityOrientation(lastBlueprint);
      lastBlueprint = fixedPol.blueprint;
    }
    const placementPreview = buildPowerPlacementPlan(lastCalc.topology, lastCalc, lastBlueprint.parts);
    fs.writeFileSync(path.join(roundDir, 'calc.json'), JSON.stringify(lastCalc, null, 2), 'utf8');
    fs.writeFileSync(path.join(roundDir, 'calc.md'), renderCalculationMarkdown(lastCalc), 'utf8');
    fs.writeFileSync(path.join(roundDir, 'placement_plan.json'), JSON.stringify(placementPreview.adaptabilitySummary || { board: placementPreview.board }, null, 2), 'utf8');

    let effectiveParts = lastBlueprint.parts;
    let effectiveEprj3 = manifest?.eprj3Path || null;

    if (!offline) {
      if (round === 0) {
        manifest = await generatePowerSchematic({
          calc: lastCalc,
          projectName: resolvedName,
          outDir: roundDir,
          edaClient,
          headless: liveUi ? false : headless,
          keepOpen,
        });
        pcbReport = await routePowerPcb({
          manifest,
          outDir: roundDir,
          edaClient,
          headless: liveUi ? false : headless,
          liveUi,
          keepOpen,
          optimize,
        });
        effectiveParts = manifest.parts;
        effectiveEprj3 = manifest.eprj3Path;
        lastBomFiles = manifest.bomFiles;
      } else {
        lastEcoReport = await revisePowerProject({
          manifest,
          newSpec: currentSpec,
          outDir: roundDir,
          edaClient,
          headless: liveUi ? false : headless,
          liveUi,
          keepOpen,
        });
        const ecoManifestPath = path.join(roundDir, `${manifest.projectName}_ECO_manifest.json`);
        if (fs.existsSync(ecoManifestPath)) {
          manifest = JSON.parse(fs.readFileSync(ecoManifestPath, 'utf8'));
        }
        effectiveParts = manifest.parts;
        effectiveEprj3 = manifest.eprj3Path;
      }
    } else {
      lastBomFiles = exportBomFiles(effectiveParts, roundDir, `${resolvedName}_r${round}`);
    }

    // ---- Stage 2: NGSpice Circuit Simulation ----
    const simDir = path.join(roundDir, 'sim');
    const simSupported = ['buck', 'boost', 'halfbridge'].includes(lastCalc.topology);
    if (simSupported) {
      lastSimReport = runCircuitSimulation({
        ...(manifest ? { manifest } : { spec: currentSpec, calc: lastCalc }),
        outDir: simDir,
        engine,
        ngspiceBin,
        sweep,
      });
      lastSimPath = path.join(simDir, 'simulation.json');
      const simMdPath = path.join(simDir, 'simulation.md');
      fs.writeFileSync(lastSimPath, JSON.stringify(lastSimReport, null, 2) + '\n', 'utf8');
      fs.writeFileSync(simMdPath, renderSimulationMarkdown(lastSimReport, `PowerEDA 仿真报告 — ${resolvedName} (Round ${round})`, simDir), 'utf8');
    } else {
      lastSimReport = null;
      lastSimPath = null;
    }

    // ---- Stage 3: Engineering Audit + Independent Safety Review (with simulation linked!) ----
    lastAuditReport = auditPowerDesign({
      spec: currentSpec,
      calc: lastCalc,
      parts: effectiveParts,
      pcbMetrics: pcbReport?.routingMetrics || null,
      eprj3Path: effectiveEprj3,
      edaVerification: pcbReport?.edaVerification || null,
      formatValidation: pcbReport?.formatIntegrity?.officialFormatValidation || null,
    });
    lastAuditPath = path.join(roundDir, 'audit.json');
    fs.writeFileSync(lastAuditPath, JSON.stringify(lastAuditReport, null, 2), 'utf8');
    fs.writeFileSync(path.join(roundDir, 'audit.md'), renderAuditMarkdown(lastAuditReport, `PowerEDA 工程审查报告 — ${resolvedName} (Round ${round})`), 'utf8');

    lastSafetyReport = runSafetyReview({
      spec: currentSpec,
      calc: lastCalc,
      parts: effectiveParts,
      eprj3Path: effectiveEprj3,
      gerberPath,
      simReport: lastSimReport,
      simReportPath: lastSimPath,
      safetyProfile,
      projectVersion: projectVersion || safetyProfile.projectVersion || pkg.version,
    });
    lastSafetyPath = path.join(roundDir, 'safety.json');
    fs.writeFileSync(lastSafetyPath, JSON.stringify(lastSafetyReport, null, 2), 'utf8');
    fs.writeFileSync(path.join(roundDir, 'safety.md'), renderSafetyMarkdown(lastSafetyReport, `PowerEDA 安全审查报告 — ${resolvedName} (Round ${round})`), 'utf8');

    // ---- Stage 4: Decide whether Auto-Remediation is needed & possible ----
    const needsRemediation =
      (lastAuditReport.summary.critical > 0) ||
      (lastSimReport && (lastSimReport.verdict === 'SIM_FAIL' || lastSimReport.verdict === 'SIM_WARNING')) ||
      (lastSafetyReport.summary.critical > 0);

    let plan = { changed: false, nextSpec: currentSpec, actions: [] };
    if (needsRemediation && round < maxRounds) {
      plan = buildAutoRemediationSpec({
        spec: currentSpec,
        calc: lastCalc,
        auditReport: lastAuditReport,
        simReport: lastSimReport,
        safetyReport: lastSafetyReport,
      });
    }

    iterations.push(
      summarizeIteration({
        round,
        spec: currentSpec,
        calc: lastCalc,
        simReport: lastSimReport,
        auditReport: lastAuditReport,
        safetyReport: lastSafetyReport,
        ecoReport: lastEcoReport,
        remediationActions: plan.actions,
      })
    );

    if (!plan.changed) {
      break;
    }
    currentSpec = plan.nextSpec;
  }

  // ---- Stage 5: Final Gate & Optional Release Sign-Off Verification ----
  let releaseVerification = null;
  if (requireReleaseGate || signOff) {
    releaseVerification = verifyReleaseSignOff({
      safetyReport: lastSafetyReport,
      eprj3Path: manifest?.eprj3Path || null,
      gerberPath,
      simReport: lastSimReport,
      simReportPath: lastSimPath,
      requireSimulation: ['buck', 'boost', 'halfbridge'].includes(lastCalc.topology),
      signOff,
      expectedProjectVersion: projectVersion || safetyProfile.projectVersion || pkg.version,
    });
  }

  const gateFailures = [];
  if ((lastAuditReport?.summary?.critical ?? 0) > 0) {
    gateFailures.push(`audit.critical=${lastAuditReport.summary.critical}`);
  }
  if (lastSimReport && (lastSimReport.verdict === 'SIM_FAIL' || lastSimReport.verdict === 'SIM_INCOMPLETE')) {
    gateFailures.push(`sim=${lastSimReport.verdict}`);
  }
  if (lastEcoReport) {
    const ecoGate = evaluateEcoGate(lastEcoReport);
    if (!ecoGate.ok) gateFailures.push(...ecoGate.failures.map((f) => `eco.${f}`));
  }
  if (requireReleaseGate && releaseVerification && !releaseVerification.ok) {
    gateFailures.push(...releaseVerification.failures.map((f) => `release.${f}`));
  }

  let verdict = 'PIPELINE_PASS';
  if (gateFailures.length > 0) {
    verdict = 'PIPELINE_BLOCKED';
  } else if (
    (lastAuditReport?.summary?.warning ?? 0) > 0 ||
    lastSimReport?.verdict === 'SIM_WARNING' ||
    lastSafetyReport?.summary?.releaseDecision !== 'READY_FOR_ENGINEERING_SIGN_OFF'
  ) {
    verdict = 'PIPELINE_CONDITIONAL_HOLD';
  }

  const report = {
    schemaVersion: PIPELINE_SCHEMA_VERSION,
    toolVersion: pkg.version,
    generatedAt: new Date().toISOString(),
    projectName: resolvedName,
    mode: offline ? 'offline' : 'live',
    topology: lastCalc.topology,
    verdict,
    gatePassed: gateFailures.length === 0,
    gateFailures,
    remediationRoundsExecuted: Math.max(0, iterations.length - 1),
    iterations,
    artifacts: {
      workDir,
      eprj3Path: manifest?.eprj3Path || null,
      manifestPath: manifest?.manifestPath || null,
      bomCsv: lastBomFiles?.csvPath || null,
      bomMd: lastBomFiles?.mdPath || null,
      simReportPath: lastSimPath,
      auditReportPath: lastAuditPath,
      safetyReportPath: lastSafetyPath,
    },
    final: {
      spec: currentSpec,
      simVerdict: lastSimReport?.verdict || 'N/A',
      auditSummary: lastAuditReport?.summary || null,
      safetySummary: lastSafetyReport?.summary || null,
      releaseVerification,
    },
  };

  const reportJsonPath = path.join(workDir, 'pipeline_report.json');
  const reportMdPath = path.join(workDir, 'pipeline_report.md');
  fs.writeFileSync(reportJsonPath, JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(reportMdPath, renderAutopilotMarkdown(report), 'utf8');
  report.reportJsonPath = reportJsonPath;
  report.reportMdPath = reportMdPath;
  return report;
}

function renderAutopilotMarkdown(report) {
  const lines = [
    `# PowerEDA 端到端自动闭环总控报告 — ${report.projectName}`,
    '',
    `- **总体结论**：\`${report.verdict}\`（模式：\`${report.mode}\` · 拓扑：\`${report.topology}\` · 整改轮次：**${report.remediationRoundsExecuted}**）`,
    `- **门禁状态**：${report.gatePassed ? '✅ PASS' : `🚫 BLOCKED (${report.gateFailures.join(', ')})`}`,
    `- **仿真判定**：\`${report.final.simVerdict}\``,
    `- **工程审查**：CRITICAL=${report.final.auditSummary?.critical ?? 'N/A'} / WARNING=${report.final.auditSummary?.warning ?? 'N/A'} / PASS=${report.final.auditSummary?.pass ?? 'N/A'}`,
    `- **安全放行判定**：\`${report.final.safetySummary?.releaseDecision || 'N/A'}\`（CRITICAL=${report.final.safetySummary?.critical ?? 'N/A'}, UNKNOWN=${report.final.safetySummary?.unknown ?? 'N/A'}, WARNING=${report.final.safetySummary?.warning ?? 'N/A'}）`,
    '',
    '## 迭代闭环轨迹（Design → Simulate → Audit → Remediate → Re-Verify）',
    '',
    '| 轮次 | 仿真结论 | 工程审查 (C/W/P) | 安全放行判定 | 触发的自动整改 |',
    '|---|---|---|---|---|',
  ];
  for (const it of report.iterations || []) {
    const a = it.auditSummary || {};
    const rem = it.remediationActions?.length
      ? it.remediationActions.map((r) => `${r.rule}: ${r.field} ${r.before}→${r.after}`).join('; ')
      : '无（闭环收敛）';
    lines.push(
      `| Round ${it.round} | \`${it.simVerdict}\` | ${a.critical ?? '-'}/${a.warning ?? '-'}/${a.pass ?? '-'} | \`${it.safetySummary?.releaseDecision || '-'}\` | ${rem} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

module.exports = {
  PIPELINE_SCHEMA_VERSION,
  buildAutoRemediationSpec,
  detectDanglingVias,
  runAutopilotPipeline,
  renderAutopilotMarkdown,
};
