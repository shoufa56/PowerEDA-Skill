'use strict';

/**
 * PCB Routing Review — Independent Gerber & Manufacturing Audit (RT-MFG-01 ~ RT-MFG-04, v4.1).
 *
 * Wraps the pure-Node Gerber RS-274X/X2 & Excellon analyzer (`lib/safety/gerber-parser.js`)
 * into standardized Stage 2 check items with:
 *  - Per-file SHA-256 inventory (binds report to exact manufacturing artifacts)
 *  - Unified-tolerance multi-contour board outline closure & self-intersection check
 *  - PTH/NPTH drill classification & 5-level overlap/duplication severity
 *  - Common-feature inter-layer registration alignment (anti-BBox false-positive) & .epcb2 diff
 *  - Explicit netProvenance boundary (never pretends Gerber carries electrical net names without %TO.N)
 */

const fs = require('fs');
const { analyzeGerberZip } = require('../safety/gerber-parser');

function runManufacturingRoutingAudit({
  gerberPath = null,
  geometryModel = null,
  expectedLayerCount = null,
  skipManufacturing = false,
  clusterTolMm = 0.05,
  drillOptions = {},
  hvKeepoutRectMm = null,
} = {}) {
  const mfgIds = [
    { checkId: 'RT-MFG-01', weightPoints: 3 },
    { checkId: 'RT-MFG-02', weightPoints: 3 },
    { checkId: 'RT-MFG-03', weightPoints: 2 },
    { checkId: 'RT-MFG-04', weightPoints: 2 },
  ];

  if (skipManufacturing) {
    return {
      status: 'N/A',
      archiveSha256: null,
      fileHashes: [],
      gerberAnalysis: null,
      checks: mfgIds.map((m) => ({
        ...m,
        dimension: 'manufacturing',
        criticality: 'NON_CRITICAL',
        applicable: false,
        executionStatus: 'SKIPPED_BY_CONFIG',
        resultStatus: 'N/A',
        deductionPoints: 0,
        dedupKey: `mfg_skipped:${m.checkId}`,
        rootCauseKey: 'mfg_skipped',
        evidenceType: 'UNVERIFIED_LIMITATION',
        confidence: 'HIGH',
        measured: '配置跳过制造审查',
        threshold: 'N/A',
        affected: [],
        reason: 'SKIPPED_BY_CONFIG',
      })),
    };
  }

  if (!gerberPath || !fs.existsSync(gerberPath)) {
    return {
      status: 'UNKNOWN',
      archiveSha256: null,
      fileHashes: [],
      gerberAnalysis: null,
      checks: mfgIds.map((m) => ({
        ...m,
        dimension: 'manufacturing',
        criticality: 'CRITICAL_GATE',
        applicable: true,
        executionStatus: 'BLOCKED_BY_MISSING_INPUT',
        resultStatus: 'UNKNOWN',
        deductionPoints: 0,
        dedupKey: `missing_gerber:${m.checkId}`,
        rootCauseKey: 'missing_gerber',
        evidenceType: 'UNVERIFIED_LIMITATION',
        confidence: 'LOW',
        measured: '未提供 Gerber ZIP 制造包',
        threshold: '必须提供真实 Gerber ZIP 归档完成独立制造审查',
        affected: [],
        reason: 'MISSING_GERBER_ZIP',
      })),
    };
  }

  const gbr = analyzeGerberZip(gerberPath, {
    diskPcb: geometryModel,
    hvKeepoutRect: hvKeepoutRectMm,
    clusterTolMm,
    drillOptions,
  });

  if (!gbr.ok) {
    return {
      status: 'CRITICAL',
      archiveSha256: gbr.sha256,
      fileHashes: [],
      gerberAnalysis: gbr,
      checks: mfgIds.map((m) => ({
        ...m,
        dimension: 'manufacturing',
        criticality: 'CRITICAL_GATE',
        applicable: true,
        executionStatus: 'EXECUTED',
        resultStatus: 'CRITICAL',
        deductionPoints: m.weightPoints,
        dedupKey: 'corrupt_gerber_zip',
        rootCauseKey: 'corrupt_gerber_zip',
        evidenceType: 'FACT_FROM_FILE',
        confidence: 'HIGH',
        measured: gbr.error,
        threshold: '合法可解压 Gerber ZIP 归档',
        affected: [gerberPath],
        reason: 'CORRUPT_GERBER_ZIP',
      })),
    };
  }

  const targetLayers = expectedLayerCount || (geometryModel?.copperStack?.length || 2);
  const checks = [];

  // ---- RT-MFG-01: Archive Integrity, Per-File SHA-256, Format Spec & Copper Layer Mapping ----
  const missingLayers = [];
  if (!gbr.hasTopCopper) missingLayers.push('TOP');
  if (!gbr.hasBottomCopper) missingLayers.push('BOTTOM');
  if (!gbr.hasOutline) missingLayers.push('OUTLINE');
  if (!gbr.hasSolderMask) missingLayers.push('SOLDERMASK');
  if (!gbr.hasDrill) missingLayers.push('DRILL');
  if (targetLayers >= 4 && gbr.copperLayerCount < targetLayers) {
    missingLayers.push(`INNER(${gbr.copperLayerCount}/${targetLayers})`);
  }

  let mfg01Status = 'PASS';
  let mfg01Ded = 0;
  let mfg01Reason = 'Gerber 层结构完整且含逐文件 SHA-256';
  if (missingLayers.length || gbr.emptyFiles.length) {
    mfg01Status = 'CRITICAL';
    mfg01Ded = 3;
    mfg01Reason = `缺失关键层(${missingLayers.join('/')})或空文件(${gbr.emptyFiles.join('/')})`;
  } else if (gbr.totalCopperPrimitives === 0 || gbr.missingFormatSpecFiles.length > 0) {
    mfg01Status = 'UNKNOWN';
    mfg01Ded = 0;
    mfg01Reason = gbr.totalCopperPrimitives === 0
      ? 'Gerber 铜层图元为 0（拒绝空壳文件放行）'
      : `缺少 %FS 坐标格式声明: ${gbr.missingFormatSpecFiles.join(', ')}`;
  }

  checks.push({
    checkId: 'RT-MFG-01',
    dimension: 'manufacturing',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: mfg01Status,
    weightPoints: 3,
    deductionPoints: mfg01Ded,
    dedupKey: 'gerber_integrity',
    rootCauseKey: 'gerber_integrity',
    evidenceType: mfg01Status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'FACT_FROM_FILE',
    confidence: mfg01Status === 'UNKNOWN' ? 'LOW' : 'HIGH',
    measured: `文件=${gbr.fileHashes.length}，铜层=${gbr.copperLayerCount}/${targetLayers}，铜图元=${gbr.totalCopperPrimitives}，ZIP=${gbr.sha256.slice(0, 12)}…`,
    threshold: `${targetLayers} 铜层 + 阻焊 + 板框 + 钻孔 + 有效 %FS 格式声明 + 逐文件 SHA-256`,
    affected: [...missingLayers, ...gbr.emptyFiles, ...gbr.missingFormatSpecFiles],
    reason: mfg01Reason,
  });

  // ---- RT-MFG-02: Board Outline Closure, Multi-Contour & Self-Intersection ----
  const oa = gbr.outlineAnalysis;
  checks.push({
    checkId: 'RT-MFG-02',
    dimension: 'manufacturing',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: oa.status,
    weightPoints: 3,
    deductionPoints: oa.status === 'CRITICAL' ? 3 : 0,
    dedupKey: 'gerber_outline_closure',
    rootCauseKey: 'gerber_outline_closure',
    evidenceType: 'DERIVED_BY_ALGORITHM',
    confidence: 'HIGH',
    measured: `mode=${oa.closureMode}，聚类容差=${oa.clusterToleranceMm}mm，最大原始间隙=${oa.maxEndpointGapMm ?? 'N/A'}mm，外框=${oa.outerOutlineCount}，内镂空=${oa.internalCutoutCount}，内槽=${oa.internalSlotCount}，自相交=${oa.selfIntersectionCount}`,
    threshold: '外板框闭合无自相交（统一聚类容差并如实报告原始最大间隙）',
    affected: oa.status === 'CRITICAL' ? ['BOARD_OUTLINE'] : [],
    reason: oa.status === 'PASS' ? '板框闭合与多轮廓结构正常' : `板框异常(${oa.closureMode})`,
  });

  // ---- RT-MFG-03: Drill PTH/NPTH Classification & 5-Level Duplication/Overlap ----
  const da = gbr.drillAudit;
  checks.push({
    checkId: 'RT-MFG-03',
    dimension: 'manufacturing',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: da.status,
    weightPoints: 2,
    deductionPoints: da.status === 'CRITICAL' ? 2 : (da.status === 'WARNING' ? 1 : 0),
    dedupKey: 'gerber_drill_audit',
    rootCauseKey: 'gerber_drill_audit',
    evidenceType: da.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
    confidence: da.status === 'UNKNOWN' ? 'LOW' : 'HIGH',
    measured: `钻孔文件=${da.classification.length}（${da.classification.map((c) => `${c.fileName}:${c.platingClass}`).join(', ')}），问题=${da.issues.length}`,
    threshold: '明确 PTH/NPTH 分类，0 已确认 PTH/NPTH 冲突（重复文件默认 WARNING，合法工艺重叠不误判 CRITICAL）',
    affected: da.issues.flatMap((i) => i.files),
    reason: da.issues.length ? da.issues.map((i) => `${i.type}(${i.severity})`).join('；') : '钻孔分类与坐标核验通过',
  });

  // ---- RT-MFG-04: Inter-Layer Registration Alignment & .epcb2 Consistency ----
  const la = gbr.layerAlignment;
  const hasEdaDiff = gbr.edaDiffs.length > 0;
  const hasEdgeFail = gbr.minEdgeClearanceMm != null && gbr.minEdgeClearanceMm < 0.25;
  let mfg04Status = la.status;
  if (hasEdaDiff || hasEdgeFail) mfg04Status = 'CRITICAL';
  checks.push({
    checkId: 'RT-MFG-04',
    dimension: 'manufacturing',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: mfg04Status,
    weightPoints: 2,
    deductionPoints: mfg04Status === 'CRITICAL' ? 2 : 0,
    dedupKey: 'gerber_alignment_consistency',
    rootCauseKey: 'gerber_alignment_consistency',
    evidenceType: mfg04Status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
    confidence: mfg04Status === 'UNKNOWN' ? 'LOW' : 'HIGH',
    measured: `层配准=${la.status}（越框=${la.outOfOutlineLayers.length}，错位=${la.shiftedLayers.length}，BBox提示=${la.bboxDiffAdvisory.length}），板边铜距=${gbr.minEdgeClearanceMm ?? 'N/A'}mm，EDA差异=${gbr.edaDiffs.length}`,
    threshold: '铜皮不越框(>0.10mm)、共同特征配准中位偏移 ≤ 0.15mm、与 .epcb2 几何一致（BBox 差异仅作提示不判 CRITICAL）',
    affected: [...la.outOfOutlineLayers.map((x) => x.layer), ...la.shiftedLayers.map((x) => x.layer), ...gbr.edaDiffs],
    reason: hasEdaDiff ? gbr.edaDiffs.join('；') : (la.status === 'CRITICAL' ? '检出层间系统性错位或铜皮越出板框' : (la.status === 'UNKNOWN' ? '缺少共同钻孔/焊盘特征点无法确认层间配准' : '层间配准与板边一致性通过')),
  });

  const overallStatus = checks.some((c) => c.resultStatus === 'CRITICAL')
    ? 'CRITICAL'
    : checks.some((c) => c.resultStatus === 'UNKNOWN')
      ? 'UNKNOWN'
      : checks.some((c) => c.resultStatus === 'WARNING')
        ? 'WARNING'
        : 'PASS';

  return {
    status: overallStatus,
    archiveSha256: gbr.sha256,
    fileHashes: gbr.fileHashes,
    gerberAnalysis: gbr,
    checks,
  };
}

module.exports = { runManufacturingRoutingAudit };
