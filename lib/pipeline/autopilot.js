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
const { buildPowerPlacementPlan, resolveMaxBoardOutlineMil } = require('../pcb/placer');
const { exportBomFiles } = require('../parts/lcsc-selector');
const { generatePowerSchematic } = require('../schematic/builder');
const { routePowerPcb } = require('../pcb/pipeline');
const { runCircuitSimulation, renderSimulationMarkdown } = require('../sim');
const { auditPowerDesign, renderAuditMarkdown } = require('../audit/auditor');
const { runSafetyReview, renderSafetyMarkdown, verifyReleaseSignOff } = require('../safety');
const { revisePowerProject, evaluateEcoGate } = require('../revise/reviser');

const PIPELINE_SCHEMA_VERSION = 'powereda-pipeline/v1';

/**
 * Unified severity/status accessor across auditor (`severity`), safety (`status`), and simulation (`severity`).
 */
function findingLevel(f) {
  return String(f?.severity || f?.status || '').trim().toUpperCase();
}

/**
 * Deterministic engineering auto-remediation planner.
 * Inspects audit + simulation + safety findings and proposes safe, bounded spec adjustments
 * without ever fabricating missing user ratings or silently bypassing hard safety blockers or board size caps.
 */
function buildAutoRemediationSpec({ spec, calc = null, placementPlan = null, auditReport = null, simReport = null, safetyReport = null }) {
  const nextSpec = JSON.parse(JSON.stringify(spec));
  const actions = [];
  const blockedActions = [];
  const topo = String(calc?.topology || spec?.topology || '').toLowerCase();

  const auditFindings = auditReport?.findings || [];
  const safetyFindings = safetyReport?.findings || [];
  const simFindings = (simReport?.corners || []).flatMap((c) => c.analysis?.findings || []);

  // 1. Buck / Boost output ripple or inductor ripple ratio excess -> tighten rippleRatio
  const hasRippleIssue =
    simFindings.some((f) => /ripple|纹波/i.test(`${f.id || ''} ${f.detail || ''}`) && ['FAIL', 'CRITICAL', 'WARNING'].includes(findingLevel(f))) ||
    auditFindings.some((f) => ['CRITICAL', 'WARNING'].includes(findingLevel(f)) && /ripple|纹波/i.test(`${f.title || ''} ${f.measured || ''}`));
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
  const hasUvloIssue = auditFindings.some((f) => f.id === 'UVLO-01' && ['CRITICAL', 'WARNING'].includes(findingLevel(f)));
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
    (f) => /shoot|直通|overlap|重叠/i.test(`${f.id || ''} ${f.detail || ''}`) && ['FAIL', 'CRITICAL', 'WARNING'].includes(findingLevel(f))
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
    auditFindings.some((f) => /shunt|采样电阻/i.test(`${f.title || ''} ${f.measured || ''}`) && findingLevel(f) === 'CRITICAL') ||
    safetyFindings.some((f) => /shunt|采样电阻/i.test(`${f.title || ''} ${f.measured || ''}`) && findingLevel(f) === 'CRITICAL');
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
    auditFindings.some((f) => /THM|热|载流|线宽/i.test(`${f.id || ''} ${f.title || ''}`) && findingLevel(f) === 'CRITICAL') ||
    safetyFindings.some((f) => f.category === '热安全' && findingLevel(f) === 'CRITICAL');
  const hasHvClearanceSqueeze =
    auditFindings.some((f) => f.id === 'PCB-02' && ['CRITICAL', 'WARNING'].includes(findingLevel(f)));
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

  // 6. Body collision (DFM-01) or persistent HV clearance squeeze -> expand board outline up to 10%,
  //    reading the ACTUAL current placement plan board size (never falling back to hardcoded Buck 2680x1340!)
  //    and STRICTLY respecting user hard size caps (`spec.maxBoardSizeMm` / `spec.maxBoardOutlineMil`)!
  const hasBodyCollision = auditFindings.some((f) => f.id === 'DFM-01' && findingLevel(f) === 'CRITICAL');
  if (hasBodyCollision || (hasHvClearanceSqueeze && Number(nextSpec.copperOz ?? 1) >= 2)) {
    let resolvedBoard = nextSpec.boardOutlineMil || placementPlan?.board || calc?.boardOutlineMil || null;
    if (!resolvedBoard || !(Number(resolvedBoard.width) > 0 && Number(resolvedBoard.height) > 0)) {
      try {
        const effCalc = (calc && calc.spec) ? calc : calculatePowerDesign(nextSpec);
        const livePlan = buildPowerPlacementPlan(topo || effCalc.topology, effCalc);
        if (livePlan?.board?.width > 0 && livePlan?.board?.height > 0) {
          resolvedBoard = { width: livePlan.board.width, height: livePlan.board.height };
        }
      } catch {}
    }
    if (resolvedBoard && Number(resolvedBoard.width) > 0 && Number(resolvedBoard.height) > 0) {
      const curW = Math.round(Number(resolvedBoard.width));
      const curH = Math.round(Number(resolvedBoard.height));
      const maxCap = resolveMaxBoardOutlineMil(nextSpec);
      const maxW = maxCap?.width ?? 5200;
      const maxH = maxCap?.height ?? 4400;
      const targetW = Math.min(maxW, Math.round(curW * 1.1));
      const targetH = Math.min(maxH, Math.round(curH * 1.1));
      // Guarantee board expansion NEVER shrinks the board even if current board is already >= maxCap!
      const nextW = Math.max(curW, targetW);
      const nextH = Math.max(curH, targetH);
      if (nextW > curW || nextH > curH) {
        const nextBoard = { width: nextW, height: nextH };
        nextSpec.boardOutlineMil = nextBoard;
        actions.push({
          rule: 'AUTO-BOARD-01',
          field: 'boardOutlineMil',
          before: { width: curW, height: curH },
          after: nextBoard,
          reason: hasBodyCollision
            ? `DFM-01 检出器件实体碰撞，在尺寸上限内扩展板框至 ${nextBoard.width}x${nextBoard.height}mil 以消解碰撞`
            : `2oz 铜厚下高压间距仍偏紧，在尺寸上限内扩展板框至 ${nextBoard.width}x${nextBoard.height}mil 释放高压走廊`,
        });
      } else {
        blockedActions.push({
          rule: 'AUTO-BOARD-01',
          reason: `当前实际板框 (${curW}x${curH}mil) 已达到或超过用户尺寸上限 (${maxW}x${maxH}mil)，禁止继续扩板`,
        });
      }
    } else {
      blockedActions.push({
        rule: 'AUTO-BOARD-01',
        reason: '无法确定当前拓扑的实际板框尺寸，拒绝使用硬编码默认尺寸扩板',
      });
    }
  }

  return {
    changed: actions.length > 0,
    nextSpec,
    actions,
    blockedActions,
  };
}

function distPointToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointInPolygon(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

const VIA_FLOAT_EPS_MIL = 1e-4;
const VIA_UNKNOWN_BAND_MIL = 0.25;

/**
 * Exact-geometry detection of dangling/isolated vias after copper pour edits.
 * Strictly separates floating-point rounding (`<= 1e-4 mil` = connected) from real physical air gaps:
 *  - gap <= 1e-4 mil        -> CONNECTED
 *  - 1e-4 < gap <= 0.25 mil -> UNKNOWN (ambiguous boundary; never falsely marked connected)
 *  - gap > 0.25 mil         -> DANGLING (confirmed isolated, e.g. 0.5 mil or 1.5 mil gap)
 */
function detectDanglingVias(vias = [], tracks = [], pours = [], pads = [], { floatEpsMil = VIA_FLOAT_EPS_MIL, unknownBandMil = VIA_UNKNOWN_BAND_MIL } = {}) {
  const dangling = [];
  const unknown = [];
  for (const v of vias) {
    const net = String(v.net || '');
    if (!net) {
      dangling.push({ ...v, status: 'DANGLING', minGapMil: null, reason: 'EMPTY_NET_VIA' });
      continue;
    }
    const r = Number(v.outerDiaMil || v.diameterMil || v.dia || 24) / 2;
    let minGap = Infinity;

    for (const p of pours) {
      if (String(p.net || '') !== net) continue;
      let gap;
      if (Array.isArray(p.polygon) && p.polygon.length >= 3) {
        if (pointInPolygon(v.x, v.y, p.polygon)) {
          gap = 0;
        } else {
          let edgeMin = Infinity;
          for (let i = 0; i < p.polygon.length; i++) {
            const a = p.polygon[i];
            const b = p.polygon[(i + 1) % p.polygon.length];
            edgeMin = Math.min(edgeMin, distPointToSegment(v.x, v.y, a[0], a[1], b[0], b[1]));
          }
          gap = Math.max(0, edgeMin - r);
        }
      } else {
        const x0 = Math.min(p.x0, p.x1);
        const x1 = Math.max(p.x0, p.x1);
        const y0 = Math.min(p.y0, p.y1);
        const y1 = Math.max(p.y0, p.y1);
        const dx = Math.max(0, x0 - v.x, v.x - x1);
        const dy = Math.max(0, y0 - v.y, v.y - y1);
        gap = Math.max(0, Math.hypot(dx, dy) - r);
      }
      if (gap < minGap) minGap = gap;
    }

    for (const t of tracks) {
      if (String(t.net || '') !== net) continue;
      const tw = Number(t.widthMil || t.width || 12) / 2;
      const gap = Math.max(0, distPointToSegment(v.x, v.y, t.x1, t.y1, t.x2, t.y2) - r - tw);
      if (gap < minGap) minGap = gap;
    }

    for (const pd of pads) {
      if (String(pd.net || '') !== net) continue;
      const pr = Math.max(Number(pd.w || pd.width || 20), Number(pd.h || pd.height || 20)) / 2;
      const gap = Math.max(0, Math.hypot(v.x - pd.x, v.y - pd.y) - r - pr);
      if (gap < minGap) minGap = gap;
    }

    if (minGap <= floatEpsMil) continue;
    const roundedGap = Number.isFinite(minGap) ? Number(minGap.toFixed(4)) : null;
    if (minGap <= unknownBandMil) {
      unknown.push({ ...v, status: 'UNKNOWN', minGapMil: roundedGap, reason: 'BOUNDARY_GAP_REQUIRES_VERIFICATION' });
    } else {
      dangling.push({ ...v, status: 'DANGLING', minGapMil: roundedGap, reason: 'ISOLATED_VIA_NO_TRACK_OR_POUR' });
    }
  }
  return { count: dangling.length, dangling, unknownCount: unknown.length, unknown };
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
          blueprint: lastBlueprint,
          projectName: resolvedName,
          outDir: roundDir,
          edaClient,
          headless: liveUi ? false : headless,
          keepOpen,
          autoFixPolarity: autoRemediate,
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
        placementPlan: placementPreview,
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
