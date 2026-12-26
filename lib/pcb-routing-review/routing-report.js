'use strict';

/**
 * PCB Routing Review — Weight-Based Scoring, Coverage, Cross-Dimension Deduplication,
 * Independent 3-State Verdict, Reproducibility Fingerprint & Markdown Renderer (v4.1).
 *
 * Guarantees:
 *  - Every check item carries explicit `weightPoints`, `criticality`, `executionStatus` (4 states),
 *    `resultStatus` (5 states), `rootCauseKey`, `dedupKey`, and `evidenceType` (4-level taxonomy).
 *  - `coveragePct` is strictly weight-based (NEVER check-count based).
 *  - Order-independent & idempotent: shuffling checkResults or submitting duplicate checkIds
 *    yields byte-identical scores, deductions, and verdicts.
 *  - `UNKNOWN` / `NOT_EXECUTED` / `BLOCKED_BY_MISSING_INPUT` NEVER fabricate error deductions and
 *    NEVER silently convert into `PASS` or `N/A`.
 *  - `verdict` (`ANALYSIS_PASS` | `ANALYSIS_BLOCKED` | `ANALYSIS_INCOMPLETE`) is strictly
 *    decoupled from numerical score.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const pkg = require('../../package.json');
const { GEOMETRY_ALGORITHM_VERSION } = require('./error-model');

const REPORT_SCHEMA_VERSION = 'powereda-routing-review/v1.1';

const VALID_EXECUTION_STATUSES = new Set([
  'EXECUTED',
  'NOT_EXECUTED',
  'BLOCKED_BY_MISSING_INPUT',
  'SKIPPED_BY_CONFIG',
]);

const VALID_RESULT_STATUSES = new Set([
  'PASS',
  'WARNING',
  'CRITICAL',
  'UNKNOWN',
  'N/A',
]);

const VALID_EVIDENCE_TYPES = new Set([
  'FACT_FROM_FILE',
  'DERIVED_BY_ALGORITHM',
  'MODEL_ASSUMPTION',
  'UNVERIFIED_LIMITATION',
]);

const DEFAULT_CROSS_DIMENSION_POLICY = Object.freeze({
  mode: 'attenuate_secondary', // 'attenuate_secondary' | 'zero_secondary' | 'full'
  secondaryFactor: 0.25,
  primaryDimensionPriority: [
    'connectivity',
    'manufacturing',
    'powerLoop',
    'criticalRouting',
    'groundReturn',
    'viaTransitions',
    'congestionDetour',
  ],
});

/**
 * Canonical Stage 2 registered check catalog (sum of weightPoints across 7 dimensions = 100).
 */
const DEFAULT_CHECK_SPECS = Object.freeze([
  // connectivity (20)
  { checkId: 'RT-CON-01', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10, title: '同网真实铜箔几何连通性' },
  { checkId: 'RT-CON-02', dimension: 'connectivity', criticality: 'CRITICAL_GATE', weightPoints: 10, title: '异网物理短路与安全间距冲突' },
  // powerLoop (20)
  { checkId: 'RT-LOOP-01', dimension: 'powerLoop', criticality: 'CRITICAL_GATE', weightPoints: 10, title: '拓扑功率换流回路识别与闭合验证' },
  { checkId: 'RT-LOOP-02', dimension: 'powerLoop', criticality: 'CRITICAL_GATE', weightPoints: 6, title: '功率路径铜厚/线宽合规性' },
  { checkId: 'RT-LOOP-03', dimension: 'powerLoop', criticality: 'NON_CRITICAL', weightPoints: 4, title: '关键器件布局紧凑度与功率流单调性' },
  // groundReturn (15)
  { checkId: 'RT-GND-01', dimension: 'groundReturn', criticality: 'CRITICAL_GATE', weightPoints: 6, title: '参考地平面存在性与隔离域核验' },
  { checkId: 'RT-GND-02', dimension: 'groundReturn', criticality: 'NON_CRITICAL', weightPoints: 5, title: '孤立死铜岛与狭窄回流通道检查' },
  { checkId: 'RT-GND-03', dimension: 'groundReturn', criticality: 'NON_CRITICAL', weightPoints: 4, title: '跨层换层过孔回流地过孔邻近性' },
  // criticalRouting (15)
  { checkId: 'RT-GATE-01', dimension: 'criticalRouting', criticality: 'CRITICAL_GATE', weightPoints: 6, title: '半桥栅极驱动审查段、完整回路与分项对称性' },
  { checkId: 'RT-SENSE-01', dimension: 'criticalRouting', criticality: 'CRITICAL_GATE', weightPoints: 5, title: '低阻采样电阻并联核验与 Kelvin 四线采样' },
  { checkId: 'RT-SW-01', dimension: 'criticalRouting', criticality: 'CRITICAL_GATE', weightPoints: 4, title: '开关节点拓扑交叉确认、净铜面积与耦合隔离' },
  // viaTransitions (10)
  { checkId: 'RT-VIA-01', dimension: 'viaTransitions', criticality: 'CRITICAL_GATE', weightPoints: 5, title: '过孔跨层连接完整性与 5 类分类' },
  { checkId: 'RT-VIA-02', dimension: 'viaTransitions', criticality: 'NON_CRITICAL', weightPoints: 5, title: '潜在冗余往返换层评估' },
  // congestionDetour (10)
  { checkId: 'RT-DET-01', dimension: 'congestionDetour', criticality: 'NON_CRITICAL', weightPoints: 4, title: '加权网络 MST 绕行系数' },
  { checkId: 'RT-OCC-01', dimension: 'congestionDetour', criticality: 'NON_CRITICAL', weightPoints: 3, title: '几何铜箔并集占用率 (κ_occ)' },
  { checkId: 'RT-PRS-01', dimension: 'congestionDetour', criticality: 'CRITICAL_GATE', weightPoints: 3, title: '切面布线资源压力 (ψ_res)' },
  // manufacturing (10)
  { checkId: 'RT-MFG-01', dimension: 'manufacturing', criticality: 'CRITICAL_GATE', weightPoints: 3, title: 'Gerber 归档完整性、逐文件 SHA-256 与层映射' },
  { checkId: 'RT-MFG-02', dimension: 'manufacturing', criticality: 'CRITICAL_GATE', weightPoints: 3, title: '板框闭合性、多轮廓与自相交检查' },
  { checkId: 'RT-MFG-03', dimension: 'manufacturing', criticality: 'CRITICAL_GATE', weightPoints: 2, title: '钻孔 PTH/NPTH 分类与重复/冲突分级判定' },
  { checkId: 'RT-MFG-04', dimension: 'manufacturing', criticality: 'CRITICAL_GATE', weightPoints: 2, title: 'Gerber 层间特征配准对齐与 .epcb2 几何一致性' },
]);

const STATIC_ANALYSIS_DISCLAIMER =
  '本报告基于静态几何与规则分析，不等同于 SPICE、3D 电磁场 (EM)、信号/电源完整性 (SI/PI) 仿真、温升实测或第三方安规认证；分数绝不覆盖硬性安全阻断门槛。';

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256FileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return sha256Buffer(fs.readFileSync(filePath));
}

/**
 * Probe local Git runtime metadata cleanly (never throws if Git is absent or directory is not a repo).
 */
function probeGitRuntime(cwd = process.cwd()) {
  try {
    const rev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 3000 });
    if (rev.status !== 0 || !rev.stdout?.trim()) {
      return { gitCommit: 'UNAVAILABLE', gitDirty: null, dirtyDiffSha256: null };
    }
    const gitCommit = rev.stdout.trim();
    const st = spawnSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', timeout: 3000 });
    const statusText = (st.stdout || '').trim();
    const gitDirty = statusText.length > 0;
    let dirtyDiffSha256 = null;
    if (gitDirty) {
      const diff = spawnSync('git', ['diff', 'HEAD'], { cwd, encoding: 'utf8', maxBuffer: 1 << 24, timeout: 5000 });
      dirtyDiffSha256 = sha256Buffer(Buffer.from(`${statusText}\n---\n${diff.stdout || ''}`, 'utf8'));
    }
    return { gitCommit, gitDirty, dirtyDiffSha256 };
  } catch {
    return { gitCommit: 'UNAVAILABLE', gitDirty: null, dirtyDiffSha256: null };
  }
}

/**
 * Core v4.1 Scoring, Weight Coverage, Intra/Cross-Dimension Deduplication & Independent 3-State Verdict Engine.
 */
function evaluateScoreAndVerdict(registeredCheckSpecs = DEFAULT_CHECK_SPECS, checkResults = [], policyOverride = {}) {
  const policy = {
    ...DEFAULT_CROSS_DIMENSION_POLICY,
    ...(policyOverride || {}),
    primaryDimensionPriority: Array.isArray(policyOverride?.primaryDimensionPriority)
      ? policyOverride.primaryDimensionPriority
      : DEFAULT_CROSS_DIMENSION_POLICY.primaryDimensionPriority,
  };

  // 0. Order independence & idempotence: sort results deterministically by checkId and reject duplicate checkId entries
  const sortedResults = [...(checkResults || [])].sort((a, b) => String(a.checkId || '').localeCompare(String(b.checkId || '')));
  const resultById = new Map();
  const duplicateCheckIds = [];
  for (const r of sortedResults) {
    if (!r || !r.checkId) continue;
    if (resultById.has(r.checkId)) {
      duplicateCheckIds.push(r.checkId);
      continue;
    }
    if (r.executionStatus && !VALID_EXECUTION_STATUSES.has(r.executionStatus)) {
      throw new Error(`Invalid executionStatus "${r.executionStatus}" on check ${r.checkId}`);
    }
    if (r.resultStatus && !VALID_RESULT_STATUSES.has(r.resultStatus)) {
      throw new Error(`Invalid resultStatus "${r.resultStatus}" on check ${r.checkId}`);
    }
    if (r.evidenceType && !VALID_EVIDENCE_TYPES.has(r.evidenceType)) {
      throw new Error(`Invalid evidenceType "${r.evidenceType}" on check ${r.checkId}`);
    }
    resultById.set(r.checkId, r);
  }

  // 1. Align every registered check: missing records NEVER silently convert to PASS or N/A!
  const sortedSpecs = [...(registeredCheckSpecs || [])].sort((a, b) => String(a.checkId).localeCompare(String(b.checkId)));
  const normalizedChecks = sortedSpecs.map((spec) => {
    const rec = resultById.get(spec.checkId);
    if (!rec) {
      return {
        checkId: spec.checkId,
        dimension: spec.dimension,
        criticality: spec.criticality || 'CRITICAL_GATE',
        title: spec.title || spec.checkId,
        applicable: true,
        executionStatus: 'NOT_EXECUTED',
        resultStatus: 'UNKNOWN',
        weightPoints: Number(spec.weightPoints),
        deductionPoints: 0,
        rootCauseKey: `missing_exec:${spec.checkId}`,
        dedupKey: `missing_exec:${spec.checkId}`,
        severity: 'UNKNOWN',
        evidenceType: 'UNVERIFIED_LIMITATION',
        measured: '未执行',
        threshold: '须执行全部适用关键检查',
        affected: [],
        confidence: 'LOW',
        reason: 'CHECK_NOT_EXECUTED',
      };
    }
    return {
      checkId: spec.checkId,
      dimension: rec.dimension || spec.dimension,
      criticality: rec.criticality || spec.criticality || 'CRITICAL_GATE',
      title: rec.title || spec.title || spec.checkId,
      applicable: rec.applicable !== undefined ? Boolean(rec.applicable) : (rec.resultStatus !== 'N/A'),
      executionStatus: rec.executionStatus || 'EXECUTED',
      resultStatus: rec.resultStatus || 'UNKNOWN',
      weightPoints: rec.weightPoints != null ? Number(rec.weightPoints) : Number(spec.weightPoints),
      deductionPoints: Number(rec.deductionPoints || 0),
      rootCauseKey: rec.rootCauseKey || rec.dedupKey || spec.checkId,
      dedupKey: rec.dedupKey || rec.rootCauseKey || spec.checkId,
      severity: rec.severity || rec.resultStatus || 'UNKNOWN',
      evidenceType: rec.evidenceType || 'DERIVED_BY_ALGORITHM',
      measured: rec.measured ?? '',
      threshold: rec.threshold ?? '',
      affected: Array.isArray(rec.affected) ? rec.affected : [],
      confidence: rec.confidence || 'HIGH',
      reason: rec.reason || '',
    };
  });

  // Also include any ad-hoc check results not in registeredCheckSpecs (sorted deterministically)
  const specIds = new Set(sortedSpecs.map((s) => s.checkId));
  for (const [cid, rec] of resultById.entries()) {
    if (specIds.has(cid)) continue;
    normalizedChecks.push({
      checkId: cid,
      dimension: rec.dimension,
      criticality: rec.criticality || 'NON_CRITICAL',
      title: rec.title || cid,
      applicable: rec.applicable !== undefined ? Boolean(rec.applicable) : (rec.resultStatus !== 'N/A'),
      executionStatus: rec.executionStatus || 'EXECUTED',
      resultStatus: rec.resultStatus || 'UNKNOWN',
      weightPoints: Number(rec.weightPoints || 0),
      deductionPoints: Number(rec.deductionPoints || 0),
      rootCauseKey: rec.rootCauseKey || rec.dedupKey || cid,
      dedupKey: rec.dedupKey || rec.rootCauseKey || cid,
      severity: rec.severity || rec.resultStatus || 'UNKNOWN',
      evidenceType: rec.evidenceType || 'DERIVED_BY_ALGORITHM',
      measured: rec.measured ?? '',
      threshold: rec.threshold ?? '',
      affected: Array.isArray(rec.affected) ? rec.affected : [],
      confidence: rec.confidence || 'HIGH',
      reason: rec.reason || '',
    });
  }
  normalizedChecks.sort((a, b) => a.checkId.localeCompare(b.checkId));

  // 2. Weight-based applicable & evaluable accounting per dimension
  const dimState = {};
  for (const c of normalizedChecks) {
    const st = (dimState[c.dimension] ||= {
      dimension: c.dimension,
      applicableWeight: 0,
      evaluableWeight: 0,
      unknownOrUnexecutedWeight: 0,
      earnedWeight: 0,
      status: 'N/A',
      checkIds: [],
    });
    st.checkIds.push(c.checkId);
    if (!c.applicable || c.resultStatus === 'N/A') continue;
    st.applicableWeight = Number((st.applicableWeight + c.weightPoints).toFixed(4));
    const isEvaluable = c.executionStatus === 'EXECUTED' && c.resultStatus !== 'UNKNOWN';
    if (isEvaluable) {
      st.evaluableWeight = Number((st.evaluableWeight + c.weightPoints).toFixed(4));
    } else {
      st.unknownOrUnexecutedWeight = Number((st.unknownOrUnexecutedWeight + c.weightPoints).toFixed(4));
    }
  }

  // 3. Collect valid raw deductions (strictly EXCLUDING UNKNOWN, N/A, and non-EXECUTED checks!)
  const rawDeds = normalizedChecks
    .filter((c) => c.applicable && c.executionStatus === 'EXECUTED' && c.resultStatus !== 'UNKNOWN' && c.resultStatus !== 'N/A' && c.deductionPoints > 0)
    .map((c) => ({
      ruleId: c.checkId,
      dimension: c.dimension,
      dedupKey: c.dedupKey,
      rootCauseKey: c.rootCauseKey,
      rawDeduction: Number(c.deductionPoints),
      effectiveDeduction: 0,
      deduplicatedIntra: false,
      crossDimFactor: 1.0,
      measured: c.measured,
      threshold: c.threshold,
      evidenceSource: c.evidenceType,
      affected: c.affected,
      confidence: c.confidence,
      reason: c.reason,
    }));

  // 4. Intra-dimension dedupKey deduplication (max rawDeduction wins; tie broken by lowest ruleId)
  const intraWinner = new Map();
  for (const d of rawDeds) {
    const k = `${d.dimension}::${d.dedupKey}`;
    const prev = intraWinner.get(k);
    if (!prev || d.rawDeduction > prev.rawDeduction || (d.rawDeduction === prev.rawDeduction && d.ruleId < prev.ruleId)) {
      intraWinner.set(k, d);
    }
  }
  for (const d of rawDeds) {
    const win = intraWinner.get(`${d.dimension}::${d.dedupKey}`) === d;
    d.deduplicatedIntra = !win;
    d.effectiveDeduction = win ? d.rawDeduction : 0;
  }

  // 5. Cross-dimension rootCauseKey attenuation (order-independent via primaryDimensionPriority)
  const byRoot = new Map();
  for (const d of rawDeds) {
    if (d.deduplicatedIntra) continue;
    const rk = d.rootCauseKey || d.dedupKey;
    if (!byRoot.has(rk)) byRoot.set(rk, []);
    byRoot.get(rk).push(d);
  }
  for (const group of byRoot.values()) {
    const dims = [...new Set(group.map((g) => g.dimension))].sort((a, b) => {
      const ia = policy.primaryDimensionPriority.indexOf(a);
      const ib = policy.primaryDimensionPriority.indexOf(b);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
    });
    if (dims.length <= 1 || policy.mode === 'full') continue;
    const primaryDim = dims[0];
    const factor = policy.mode === 'zero_secondary' ? 0 : Number(policy.secondaryFactor ?? 0.25);
    for (const d of group) {
      if (d.dimension !== primaryDim) {
        d.crossDimFactor = factor;
        d.effectiveDeduction = Number((d.effectiveDeduction * factor).toFixed(2));
      }
    }
  }

  // 6. Per-dimension earned points (floored at 0) & global weight-based coveragePct
  let totalApp = 0;
  let totalEval = 0;
  let totalUnk = 0;
  let totalEarned = 0;

  for (const [dim, st] of Object.entries(dimState)) {
    const dimChecks = normalizedChecks.filter((c) => c.dimension === dim && c.applicable && c.resultStatus !== 'N/A');
    if (dimChecks.length === 0) {
      st.status = 'N/A';
      st.earnedWeight = 0;
      continue;
    }
    const dedSum = rawDeds.filter((d) => d.dimension === dim).reduce((s, d) => s + d.effectiveDeduction, 0);
    st.earnedWeight = Number(Math.max(0, st.evaluableWeight - dedSum).toFixed(2));
    st.status = dimChecks.some((c) => c.executionStatus === 'EXECUTED' && c.resultStatus === 'CRITICAL') ? 'CRITICAL'
      : dimChecks.some((c) => c.executionStatus !== 'EXECUTED' || c.resultStatus === 'UNKNOWN') ? 'UNKNOWN'
      : dimChecks.some((c) => c.resultStatus === 'WARNING') ? 'WARNING'
      : 'PASS';

    totalApp += st.applicableWeight;
    totalEval += st.evaluableWeight;
    totalUnk += st.unknownOrUnexecutedWeight;
    totalEarned += st.earnedWeight;
  }

  const coveragePct = totalApp > 0 ? Number(((totalEval / totalApp) * 100).toFixed(1)) : 0;
  const normalizedScore100 = totalEval > 0 ? Math.round((totalEarned / totalEval) * 100) : null;

  // 7. Independent 3-state Verdict (completely decoupled from numerical score!)
  const hasCritical = normalizedChecks.some(
    (c) => c.applicable && c.executionStatus === 'EXECUTED' && c.resultStatus === 'CRITICAL'
  );
  const blockingIncompleteChecks = normalizedChecks.filter(
    (c) => c.applicable && c.resultStatus !== 'N/A' && c.criticality === 'CRITICAL_GATE' &&
      (c.executionStatus !== 'EXECUTED' || c.resultStatus === 'UNKNOWN')
  );
  const nonCriticalSkipped = normalizedChecks.filter(
    (c) => c.applicable && c.resultStatus !== 'N/A' && c.criticality !== 'CRITICAL_GATE' &&
      (c.executionStatus !== 'EXECUTED' || c.resultStatus === 'UNKNOWN')
  );

  let verdict;
  if (hasCritical) {
    verdict = 'ANALYSIS_BLOCKED';
  } else if (blockingIncompleteChecks.length > 0 || totalEval === 0) {
    verdict = 'ANALYSIS_INCOMPLETE';
  } else {
    verdict = 'ANALYSIS_PASS';
  }

  const executedChecks = normalizedChecks
    .filter((c) => c.executionStatus === 'EXECUTED')
    .map((c) => c.checkId);
  const unexecutedChecks = normalizedChecks
    .filter((c) => c.applicable && c.resultStatus !== 'N/A' && c.executionStatus !== 'EXECUTED')
    .map((c) => ({ checkId: c.checkId, criticality: c.criticality, executionStatus: c.executionStatus, reason: c.reason }));

  const partialCoverageWarning = verdict === 'ANALYSIS_PASS' && coveragePct < 100
    ? `存在 ${nonCriticalSkipped.length} 项非关键检查未执行/未知（覆盖率 ${coveragePct}%），得分标记为 provisional`
    : null;

  return {
    verdict,
    partialCoverageWarning,
    score: {
      earnedPoints: Number(totalEarned.toFixed(2)),
      evaluableMaxPoints: Number(totalEval.toFixed(2)),
      applicableMaxPoints: Number(totalApp.toFixed(2)),
      unevaluatedUnknownPoints: Number(totalUnk.toFixed(2)),
      coveragePct,
      normalizedScore100,
      scoreProvisional: coveragePct < 100 || normalizedScore100 === null,
      dimensions: dimState,
    },
    checks: normalizedChecks,
    deductions: rawDeds,
    executedChecks,
    unexecutedChecks,
    duplicateCheckIds,
    crossDimensionDeductionPolicy: policy,
  };
}

/**
 * Build full v4.1 Reproducibility Fingerprint block.
 */
function buildReproducibilityFingerprint({
  epcb2Path = null,
  esch2Paths = [],
  specPath = null,
  spec = null,
  gerberPath = null,
  gerberFileHashes = [],
  configSnapshot = {},
  inputCounts = {},
  parseDiagnostics = {},
  executedChecks = [],
  unexecutedChecks = [],
  runtimeProbe = null,
} = {}) {
  const git = typeof runtimeProbe === 'function' ? runtimeProbe() : probeGitRuntime();
  const missingInputFiles = [];
  if (!epcb2Path || !fs.existsSync(epcb2Path)) missingInputFiles.push('epcb2');
  if (!esch2Paths || !esch2Paths.length) missingInputFiles.push('esch2');
  if (!gerberPath || !fs.existsSync(gerberPath)) missingInputFiles.push('gerberZip');

  const esch2Sha256 = (esch2Paths || [])
    .filter((p) => p && fs.existsSync(p))
    .sort()
    .map((p) => ({ file: path.basename(p), sha256: sha256FileSafe(p) }));

  const specSha256 = specPath && fs.existsSync(specPath)
    ? sha256FileSafe(specPath)
    : (spec ? sha256Buffer(Buffer.from(JSON.stringify(spec), 'utf8')) : null);

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    geometryAlgorithmVersion: GEOMETRY_ALGORITHM_VERSION,
    inputHashes: {
      epcb2Sha256: sha256FileSafe(epcb2Path),
      esch2Sha256,
      specSha256,
      gerberZipSha256: sha256FileSafe(gerberPath),
      gerberFileHashes: gerberFileHashes || [],
    },
    runtime: {
      gitCommit: git.gitCommit || 'UNAVAILABLE',
      gitDirty: git.gitDirty ?? null,
      dirtyDiffSha256: git.dirtyDiffSha256 || null,
      nodeVersion: process.version,
      toolVersion: pkg.version,
    },
    configSnapshot,
    inputCounts,
    parseDiagnostics: {
      failedRecordCount: parseDiagnostics.failedRecordCount || 0,
      degradedFallbackCount: parseDiagnostics.degradedFallbackCount || 0,
      missingInputFiles,
      missingDataItems: parseDiagnostics.missingDataItems || [],
    },
    executedChecks,
    unexecutedChecks,
  };
}

/**
 * Render structured RoutingReviewReport to Markdown.
 */
function renderRoutingReviewMarkdown(report, title = 'PowerEDA PCB 布线质量与拓扑审查报告') {
  const s = report.score || {};
  const rep = report.reproducibility || {};
  const lines = [
    `# ${title}`,
    '',
    `> ⚠️ **工程定位声明**：${report.disclaimer || STATIC_ANALYSIS_DISCLAIMER}`,
    '',
    '## 一、结论与评分总览',
    '',
    `- **最终结论（独立于分数）**：\`${report.verdict}\``,
    `- **可评估得分**：\`${s.earnedPoints ?? 0} / ${s.evaluableMaxPoints ?? 0}\`（归一化 100 分制：\`${s.normalizedScore100 ?? 'N/A'}\`${s.scoreProvisional ? ' [PROVISIONAL]' : ''}）`,
    `- **权重覆盖率**：\`${s.coveragePct ?? 0}%\`（适用总权重 \`${s.applicableMaxPoints ?? 0}\`，未评估/UNKNOWN 权重 \`${s.unevaluatedUnknownPoints ?? 0}\`）`,
    `- **算法版本 / Schema**：\`${report.geometryAlgorithmVersion || GEOMETRY_ALGORITHM_VERSION}\` / \`${report.schemaVersion || REPORT_SCHEMA_VERSION}\``,
    `- **可复现指纹**：PCB=\`${rep.inputHashes?.epcb2Sha256 ? rep.inputHashes.epcb2Sha256.slice(0, 12) : 'N/A'}\` · Gerber=\`${rep.inputHashes?.gerberZipSha256 ? rep.inputHashes.gerberZipSha256.slice(0, 12) : 'N/A'}\` · Git=\`${rep.runtime?.gitCommit ? rep.runtime.gitCommit.slice(0, 10) : 'UNAVAILABLE'}\`${rep.runtime?.gitDirty ? ` (dirty:${(rep.runtime.dirtyDiffSha256 || '').slice(0, 8)})` : ''} · Node \`${rep.runtime?.nodeVersion || process.version}\``,
  ];
  if (report.partialCoverageWarning) {
    lines.push(`- **覆盖率提示**：${report.partialCoverageWarning}`);
  }

  lines.push('', '## 二、各维度权重得分', '', '| 维度 | 状态 | 得分 / 可评权重 | 适用权重 | 未知/未执行权重 |', '|---|---|---|---|---|');
  for (const [dim, st] of Object.entries(s.dimensions || {})) {
    lines.push(`| \`${dim}\` | \`${st.status}\` | ${st.earnedWeight} / ${st.evaluableWeight} | ${st.applicableWeight} | ${st.unknownOrUnexecutedWeight} |`);
  }

  lines.push('', '## 三、逐项检查与证据来源明细', '', '| 检查项 | 维度 | 关键性 | 执行状态 | 结论 | 权重 | 证据分类 | 实测 / 说明 |', '|---|---|---|---|---|---|---|---|');
  for (const c of report.checks || []) {
    lines.push(`| \`${c.checkId}\` | ${c.dimension} | ${c.criticality} | ${c.executionStatus} | \`${c.resultStatus}\` | ${c.weightPoints} | \`${c.evidenceType}\` | ${c.measured || c.reason || '-'} |`);
  }

  if (report.deductions?.length) {
    lines.push('', '## 四、扣分与去重明细', '', '| 规则 | 维度 | 原始扣分 | 有效扣分 | 同维去重 | 跨维系数 | 根因键 | 说明 |', '|---|---|---|---|---|---|---|---|');
    for (const d of report.deductions) {
      lines.push(`| \`${d.ruleId}\` | ${d.dimension} | ${d.rawDeduction} | ${d.effectiveDeduction} | ${d.deduplicatedIntra ? '是' : '否'} | ${d.crossDimFactor} | \`${d.rootCauseKey}\` | ${d.reason || d.measured} |`);
    }
  }

  if (rep.unexecutedChecks?.length) {
    lines.push('', '## 五、未执行检查清单', '');
    for (const u of rep.unexecutedChecks) {
      lines.push(`- \`${u.checkId}\` (${u.criticality}) — \`${u.executionStatus}\`: ${u.reason || '输入缺失或配置跳过'}`);
    }
  }

  if (report.evidencePartition) {
    const ep = report.evidencePartition;
    if (ep.MODEL_ASSUMPTION?.length) {
      lines.push('', '## 六、模型假设声明 (`MODEL_ASSUMPTION`)', '');
      for (const item of ep.MODEL_ASSUMPTION) lines.push(`- ${item}`);
    }
    if (ep.UNVERIFIED_LIMITATION?.length) {
      lines.push('', '## 七、未验证局限声明 (`UNVERIFIED_LIMITATION`)', '');
      for (const item of ep.UNVERIFIED_LIMITATION) lines.push(`- ${item}`);
    }
  }

  return lines.join('\n') + '\n';
}

module.exports = {
  REPORT_SCHEMA_VERSION,
  VALID_EXECUTION_STATUSES,
  VALID_RESULT_STATUSES,
  VALID_EVIDENCE_TYPES,
  DEFAULT_CROSS_DIMENSION_POLICY,
  DEFAULT_CHECK_SPECS,
  STATIC_ANALYSIS_DISCLAIMER,
  probeGitRuntime,
  evaluateScoreAndVerdict,
  buildReproducibilityFingerprint,
  renderRoutingReviewMarkdown,
};
