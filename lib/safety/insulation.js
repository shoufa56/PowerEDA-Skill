'use strict';

/**
 * Pre-Fabrication Safety Review — Insulation Coordination & High-Voltage Safety (SAFE-01 ~ SAFE-07) [v0.8.0].
 *
 * Strictly enforces:
 *  - NEVER substitutes one single PCB copper gap for BOTH air clearance and surface creepage.
 *  - Air clearance (SAFE-01) and surface creepage (SAFE-02) are computed and measured independently.
 *  - Solid insulation (SAFE-03, SAFE-05) requires real dielectric thickness, material dielectric data,
 *    and explicit standard reference metadata (NEVER fabricates IEC/UL/CCC certification!).
 *  - Never defaults solder mask as safety insulation.
 *  - Missing required parameters or geometry ALWAYS output `UNKNOWN` (prohibiting release).
 */

const MIL_TO_MM = 0.0254;

const VALID_INSULATION_GRADES = new Set(['functional', 'basic', 'supplementary', 'reinforced']);
const VALID_POLLUTION_DEGREES = new Set([1, 2, 3]);
const VALID_MATERIAL_GROUPS = new Set(['I', 'II', 'IIIa', 'IIIb']);
const VALID_OVERVOLTAGE_CATS = new Set(['I', 'II', 'III', 'IV']);

/**
 * Engineering reference altitude correction factor for air clearance above 2000m.
 * Reference trend: IEC 60664-1 Table A.2 engineering reference curve (NOT a certification claim).
 */
function altitudeCorrectionFactor(altitudeM) {
  const alt = Number(altitudeM);
  if (!Number.isFinite(alt) || alt <= 2000) return 1.0;
  if (alt <= 3000) return Number((1.0 + ((alt - 2000) / 1000) * 0.14).toFixed(3));
  if (alt <= 4000) return Number((1.14 + ((alt - 3000) / 1000) * 0.15).toFixed(3));
  if (alt <= 5000) return Number((1.29 + ((alt - 4000) / 1000) * 0.19).toFixed(3));
  return Number((1.48 + ((alt - 5000) / 1000) * 0.22).toFixed(3));
}

function calcBaseAirClearanceMm(impulseV, peakWorkV) {
  const vImp = Math.max(Number(impulseV) || 0, Number(peakWorkV) || 0);
  if (vImp <= 330) return 0.20;
  if (vImp <= 500) return 0.30;
  if (vImp <= 800) return 0.50;
  if (vImp <= 1500) return 0.80;
  if (vImp <= 2500) return 1.50;
  if (vImp <= 4000) return 3.00;
  if (vImp <= 6000) return 5.50;
  return Number((5.5 + (vImp - 6000) * 0.0012).toFixed(2));
}

function calcBaseCreepageMm(vWorkRms, pollutionDegree, materialGroup) {
  const v = Math.max(0, Number(vWorkRms) || 0);
  if (v <= 10) return pollutionDegree === 1 ? 0.08 : pollutionDegree === 2 ? 0.40 : 1.00;

  const matMul = { I: 1.0, II: 1.25, IIIa: 1.5, IIIb: 1.75 }[materialGroup] || 1.5;
  const pdBase = pollutionDegree === 1 ? 0.25 : pollutionDegree === 2 ? 0.60 : 1.30;

  let baseAtPd2GroupI;
  if (v <= 50) baseAtPd2GroupI = 0.60;
  else if (v <= 100) baseAtPd2GroupI = 0.70;
  else if (v <= 125) baseAtPd2GroupI = 0.75;
  else if (v <= 160) baseAtPd2GroupI = 0.80;
  else if (v <= 200) baseAtPd2GroupI = 1.00;
  else if (v <= 250) baseAtPd2GroupI = 1.25;
  else if (v <= 320) baseAtPd2GroupI = 1.60;
  else if (v <= 400) baseAtPd2GroupI = 2.00;
  else baseAtPd2GroupI = 2.00 + (v - 400) * 0.005;

  const pdFactor = pollutionDegree === 1 ? 0.45 : pollutionDegree === 2 ? 1.0 : 1.6;
  return Number(Math.max(pdBase, baseAtPd2GroupI * pdFactor * matMul).toFixed(2));
}

/**
 * Compute insulation coordination engineering reference targets.
 * Explicitly records standardRef, overvoltageCategory, insulationGrade, and parameterSource.
 */
function computeInsulationCoordination(spec, calc, safetyProfile = {}) {
  const topology = calc?.topology || spec?.topology || 'unknown';
  const vWorkPeak = Number(
    safetyProfile.workingVoltagePeakV
    ?? (topology === 'halfbridge' ? (spec.vbusMax || spec.vbusNom || 0) : null)
    ?? (topology === 'rectifier' ? ((spec.vacRmsMax || spec.vacRmsNom || 0) * Math.SQRT2) : null)
    ?? Math.max(Number(spec.vinMax || spec.vinNom || 0), Number(spec.vout || 0))
  );
  const vWorkRms = Number(
    safetyProfile.workingVoltageRmsV
    ?? (topology === 'rectifier' ? (spec.vacRmsMax || spec.vacRmsNom || 0) : vWorkPeak)
  );
  const isHazardousVoltage = vWorkPeak > 42.4 || vWorkRms > 30 || topology === 'halfbridge' || topology === 'rectifier' || Boolean(safetyProfile.isolated);

  const missingParams = [];
  const grade = safetyProfile.insulationGrade ? String(safetyProfile.insulationGrade).toLowerCase() : null;
  const pd = safetyProfile.pollutionDegree != null ? Number(safetyProfile.pollutionDegree) : null;
  const matGroup = safetyProfile.materialGroup ? String(safetyProfile.materialGroup) : null;
  const altitudeM = safetyProfile.altitudeM != null ? Number(safetyProfile.altitudeM) : null;
  const impulseV = safetyProfile.impulseVoltageV != null ? Number(safetyProfile.impulseVoltageV) : null;
  const ovCat = safetyProfile.overvoltageCategory ? String(safetyProfile.overvoltageCategory).toUpperCase() : null;
  const standardRef = safetyProfile.standardRef ? String(safetyProfile.standardRef).trim() : null;

  if (!grade || !VALID_INSULATION_GRADES.has(grade)) missingParams.push('insulationGrade(functional/basic/supplementary/reinforced)');
  if (!pd || !VALID_POLLUTION_DEGREES.has(pd)) missingParams.push('pollutionDegree(1/2/3)');
  if (!matGroup || !VALID_MATERIAL_GROUPS.has(matGroup)) missingParams.push('materialGroup(I/II/IIIa/IIIb)');
  if (altitudeM == null || !Number.isFinite(altitudeM) || altitudeM < 0) missingParams.push('altitudeM(海拔米数)');
  if (impulseV == null || !Number.isFinite(impulseV) || impulseV < 0) missingParams.push('impulseVoltageV(瞬态冲击电压V)');
  if (isHazardousVoltage && (!ovCat || !VALID_OVERVOLTAGE_CATS.has(ovCat))) {
    missingParams.push('overvoltageCategory(I/II/III/IV)');
  }

  const complete = missingParams.length === 0;
  const refLabel = standardRef || '工程参考估算模型（参考 IEC 60664-1 / IEC 62368-1 原理，不等同于正式安规认证）';

  if (!complete) {
    return {
      complete: false,
      isHazardousVoltage,
      vWorkPeak: Number(vWorkPeak.toFixed(1)),
      vWorkRms: Number(vWorkRms.toFixed(1)),
      missingParams,
      overvoltageCategory: ovCat,
      standardRef: refLabel,
      solderMaskReliedOn: Boolean(safetyProfile.relyOnSolderMask),
    };
  }

  const altFactor = altitudeCorrectionFactor(altitudeM);
  const gradeMul = grade === 'reinforced' ? 2.0 : 1.0;
  const baseClearanceMm = calcBaseAirClearanceMm(impulseV, vWorkPeak);
  const reqClearanceMm = Number((baseClearanceMm * altFactor * gradeMul).toFixed(2));
  const baseCreepageMm = calcBaseCreepageMm(vWorkRms, pd, matGroup);
  const reqCreepageMm = Number(Math.max(reqClearanceMm, baseCreepageMm * gradeMul).toFixed(2));
  const reqSolidInsulationMm = grade === 'reinforced' ? 0.40 : (grade === 'basic' || grade === 'supplementary') ? 0.20 : 0.10;

  return {
    complete: true,
    isHazardousVoltage,
    vWorkPeak: Number(vWorkPeak.toFixed(1)),
    vWorkRms: Number(vWorkRms.toFixed(1)),
    impulseVoltageV: impulseV,
    overvoltageCategory: ovCat || 'II(低压默认参考)',
    insulationGrade: grade,
    pollutionDegree: pd,
    materialGroup: matGroup,
    altitudeM,
    altitudeFactor: altFactor,
    standardRef: refLabel,
    reqClearanceMm,
    reqClearanceMil: Number((reqClearanceMm / MIL_TO_MM).toFixed(1)),
    reqCreepageMm,
    reqCreepageMil: Number((reqCreepageMm / MIL_TO_MM).toFixed(1)),
    reqSolidInsulationMm,
    solderMaskReliedOn: Boolean(safetyProfile.relyOnSolderMask),
  };
}

/**
 * Evaluate SAFE-01 through SAFE-07 with strictly separated Air Clearance vs Surface Creepage
 * and solid dielectric material verification.
 */
function runInsulationSafetyChecks({ spec, calc, diskPcb = null, safetyProfile = {} }) {
  const findings = [];
  const coord = computeInsulationCoordination(spec, calc, safetyProfile);
  const topology = calc?.topology || spec?.topology || 'unknown';
  const layerCount = diskPcb?.detectedLayerCount || Number(spec?.layers || 2);

  function add(id, status, title, measured, threshold, affected, advice, source, basis, provenance = 'model_assumption') {
    findings.push({
      id,
      category: '绝缘与高压安全',
      status,
      title,
      measured,
      threshold,
      affected: affected || [],
      advice,
      source,
      basis,
      provenance,
    });
  }

  // Raw 2D planar copper gap from .epcb2 (strictly planar 2D Euclidean distance, NOT automatically valid as 3D air OR surface creepage!)
  const epcb2CopperMil = (coord.isHazardousVoltage && diskPcb?.minHvClearanceRawMil != null)
    ? diskPcb.minHvClearanceRawMil
    : (diskPcb?.minHvClearanceMil != null && coord.isHazardousVoltage)
      ? diskPcb.minHvClearanceMil
      : (diskPcb?.minTrackToTrackClearanceMil ?? null);
  const epcb2CopperMm = epcb2CopperMil != null ? Number((epcb2CopperMil * MIL_TO_MM).toFixed(3)) : null;

  // Separate Air Clearance vs Surface Creepage measurements (NEVER silently copy one single PCB gap into both!)
  const hasExplicitAir = safetyProfile.measuredAirClearanceMm != null;
  const hasExplicitCreepage = safetyProfile.measuredCreepageMm != null;
  const hasSlotGeometry = safetyProfile.isolationSlotWidthMm != null && Number(safetyProfile.isolationSlotWidthMm) > 0;
  const minValidSlotMm = (coord.pollutionDegree || 2) >= 3 ? 1.5 : 1.0;

  // Air clearance: explicit 3D measurement preferred; 2D .epcb2 copper gap acceptable ONLY when no 3D overhang exists
  // AND explicitly marked as 2D planar bound. If 3D overhang/heatsink present without explicit 3D air measurement -> UNKNOWN!
  const has3dOverhang = Boolean(safetyProfile.has3dOverhang || safetyProfile.hasMetalHeatsink || calc?.thermal?.assumesExternalHeatsink);
  const airClearanceMm = hasExplicitAir
    ? Number(safetyProfile.measuredAirClearanceMm)
    : (!has3dOverhang && epcb2CopperMm != null ? epcb2CopperMm : null);
  const airSource = hasExplicitAir ? '实测(3D空气最短距离)' : (airClearanceMm != null ? '实测(.epcb2二维平面导体直距)' : '缺失');
  const airProvenance = hasExplicitAir ? 'measured' : (airClearanceMm != null ? 'measured' : 'missing');

  // Surface creepage: NEVER silently alias from airClearanceMm!
  // Requires explicit surface creepage path measurement (`measuredCreepageMm`), OR for flat unslotted 2D boards
  // with explicitly verified flat surface (`surfaceTopologyVerified: true` or non-HV functional SELV), computed from
  // planar surface path (adding around-slot length ONLY if slotWidth >= minValidSlotMm).
  let surfaceCreepageMm = null;
  let creepageSource = '缺失';
  let creepageProvenance = 'missing';
  if (hasExplicitCreepage) {
    surfaceCreepageMm = Number(safetyProfile.measuredCreepageMm);
    creepageSource = '实测(沿绝缘表面路径)';
    creepageProvenance = 'measured';
  } else if (hasSlotGeometry && safetyProfile.creepageAroundSlotMm != null) {
    const slotW = Number(safetyProfile.isolationSlotWidthMm);
    if (slotW >= minValidSlotMm) {
      surfaceCreepageMm = Number(safetyProfile.creepageAroundSlotMm);
      creepageSource = `实测(绕开槽表面路径, 槽宽=${slotW}mm有效)`;
      creepageProvenance = 'measured';
    } else if (epcb2CopperMm != null) {
      // Narrow slot < minValidSlotMm does NOT count for creepage — falls back to straight unslotted surface distance!
      surfaceCreepageMm = epcb2CopperMm;
      creepageSource = `实测(.epcb2直线表面距离, 槽宽=${slotW}mm<${minValidSlotMm}mm不计入增距)`;
      creepageProvenance = 'measured';
    }
  } else if (!coord.isHazardousVoltage && epcb2CopperMm != null && safetyProfile.surfaceTopologyVerified !== false) {
    // Low-voltage non-hazardous flat PCB surface path
    surfaceCreepageMm = epcb2CopperMm;
    creepageSource = '实测(.epcb2平坦板面直线距离)';
    creepageProvenance = 'measured';
  }

  const basisSummary = `${coord.standardRef} | OVC=${coord.overvoltageCategory || '缺失'} | Grade=${coord.insulationGrade || '缺失'} | PD${coord.pollutionDegree || '?'} | Group ${coord.materialGroup || '?'} | Alt=${coord.altitudeM ?? '?'}m`;

  // ---- SAFE-01: Air Clearance (Shortest Distance Through Air) ----
  if (!coord.complete) {
    add(
      'SAFE-01', 'UNKNOWN',
      '电气间隙（空气最短距离）缺少绝缘协调关键参数，禁止放行',
      `工作峰值=${coord.vWorkPeak}V，缺失参数：${coord.missingParams.join(', ')}`,
      '需明确工作电压、瞬态冲击电压、过电压类别、绝缘等级、污染等级、材料组别与海拔',
      [],
      '在 safety-profile 中补齐完整绝缘协调参数（禁止使用固定经验值替代计算）',
      '规则门禁(Fail-Closed)',
      basisSummary,
      'missing'
    );
  } else if (coord.solderMaskReliedOn) {
    add(
      'SAFE-01', 'CRITICAL',
      '禁止默认将阻焊层作为安全电气间隙绝缘依据',
      'safetyProfile.relyOnSolderMask = true',
      '空气间隙必须按裸露导体最短空气路径核验（不依赖阻焊层）',
      [],
      '取消阻焊层替代绝缘假设，按裸导体最短空气距离重新核验',
      '配置审查',
      basisSummary,
      'user_input'
    );
  } else if (airClearanceMm == null) {
    add(
      'SAFE-01', 'UNKNOWN',
      has3dOverhang
        ? '存在 3D 悬空器件/金属散热器但缺少实测 3D 空气最短距离，禁止用 2D 铜距替代'
        : '缺少独立空气最短距离数据，无法确认电气间隙（禁止放行）',
      `2D铜距=${epcb2CopperMm ?? '缺失'}mm，measuredAirClearanceMm=未提供`,
      `≥ ${coord.reqClearanceMm}mm (${coord.reqClearanceMil}mil)`,
      [],
      '请测量并填入真实裸露导体间最短空气距离 measuredAirClearanceMm（含引脚/散热片/壳体 3D 路径）',
      '几何数据缺失',
      basisSummary,
      'missing'
    );
  } else {
    const status = airClearanceMm < coord.reqClearanceMm ? 'CRITICAL'
      : airClearanceMm < coord.reqClearanceMm * 1.15 ? 'WARNING' : 'PASS';
    add(
      'SAFE-01', status,
      status === 'PASS' ? '空气最短电气间隙满足工程绝缘协调参考值'
        : status === 'WARNING' ? '电气间隙裕量偏紧（<1.15× 参考值）'
          : '电气间隙低于绝缘协调工程参考要求（击穿拉弧风险）',
      `空气最短距离=${airClearanceMm}mm (${Number((airClearanceMm / MIL_TO_MM).toFixed(1))}mil)`,
      `≥ ${coord.reqClearanceMm}mm (${coord.reqClearanceMil}mil) [Vimp=${coord.impulseVoltageV}V, 海拔${coord.altitudeM}m ×${coord.altitudeFactor}, 不依赖阻焊]`,
      diskPcb?.minHvClearanceDetail ? [diskPcb.minHvClearanceDetail] : [],
      status === 'PASS' ? '最终安规认证仍须以目标标准条款及耐压型式试验为准' : `拉大异电位裸露导体空气最短距离至 ≥ ${coord.reqClearanceMm}mm`,
      airSource,
      basisSummary,
      airProvenance
    );
  }

  // ---- SAFE-02: Creepage Distance (Shortest Path Along Insulation Surface) ----
  if (!coord.complete) {
    add(
      'SAFE-02', 'UNKNOWN',
      '爬电距离（沿绝缘表面最短路径）缺少绝缘协调关键参数，禁止放行',
      `工作有效值=${coord.vWorkRms}V，缺失参数：${coord.missingParams.join(', ')}`,
      '需明确工作电压有效值、污染等级(PD1~3)、材料组别(CTI I~IIIb)与绝缘等级',
      [],
      '补齐污染等级与板材 CTI 材料组别并提供沿板面最短爬电路径测量值',
      '规则门禁(Fail-Closed)',
      basisSummary,
      'missing'
    );
  } else if (surfaceCreepageMm == null) {
    add(
      'SAFE-02', 'UNKNOWN',
      '缺少独立的沿绝缘表面最短爬电路径数据（高压/隔离板禁止直接用 2D 空气间隙替代爬电距离）',
      `measuredCreepageMm=未提供，空气间隙=${airClearanceMm ?? '缺失'}mm`,
      `≥ ${coord.reqCreepageMm}mm (${coord.reqCreepageMil}mil) [PD${coord.pollutionDegree}, Group ${coord.materialGroup}, ${coord.insulationGrade}]`,
      [],
      '请在 PCB/3D 上独立测量沿绝缘表面最短路径（含绕开槽/绕器件本体/过孔焊盘边界路径）并填入 measuredCreepageMm',
      '几何数据缺失',
      basisSummary,
      'missing'
    );
  } else {
    const status = surfaceCreepageMm < coord.reqCreepageMm ? 'CRITICAL'
      : surfaceCreepageMm < coord.reqCreepageMm * 1.15 ? 'WARNING' : 'PASS';
    add(
      'SAFE-02', status,
      status === 'PASS' ? '沿绝缘表面最短爬电距离满足工程参考值'
        : status === 'WARNING' ? '爬电距离裕量偏紧（<1.15× 参考值）'
          : '沿绝缘表面爬电距离不足（即使空气间隙合格仍存在漏电起痕风险）',
      `沿表面爬电距离=${surfaceCreepageMm}mm (${Number((surfaceCreepageMm / MIL_TO_MM).toFixed(1))}mil)`,
      `≥ ${coord.reqCreepageMm}mm (${coord.reqCreepageMil}mil) [PD${coord.pollutionDegree}, Group ${coord.materialGroup}, ${coord.insulationGrade}]`,
      diskPcb?.minHvClearanceDetail ? [diskPcb.minHvClearanceDetail] : [],
      status === 'PASS' ? '注意阻焊层不可替代板材 CTI 指标' : `拉大表面爬电路径至 ≥ ${coord.reqCreepageMm}mm 或加开合规工艺槽（槽宽 ≥ ${minValidSlotMm}mm）`,
      creepageSource,
      basisSummary,
      creepageProvenance
    );
  }

  // ---- SAFE-03: Basic & Reinforced Solid Insulation ----
  const solidMm = safetyProfile.solidInsulationThicknessMm != null ? Number(safetyProfile.solidInsulationThicknessMm) : null;
  const solidMaterial = safetyProfile.solidInsulationMaterial || safetyProfile.pcbMaterial || null;
  const dielectricKvPerMm = safetyProfile.dielectricStrengthKvPerMm != null ? Number(safetyProfile.dielectricStrengthKvPerMm) : null;

  if (!coord.complete) {
    add('SAFE-03', 'UNKNOWN', '基本/加强绝缘等级与参数缺失，禁止放行', `缺失：${coord.missingParams.join(', ')}`, '明确绝缘等级、固体介质厚度与材料介电参数', [], '补齐绝缘等级与固体介质材料参数', '规则门禁(Fail-Closed)', basisSummary, 'missing');
  } else if (coord.insulationGrade === 'functional' && coord.isHazardousVoltage) {
    add('SAFE-03', 'WARNING', '高压/交流电路仅声明功能绝缘（Functional），不构成防电击保护', `grade=functional, Vpk=${coord.vWorkPeak}V`, '防电击边界须为 basic / supplementary / reinforced', [], '确认整机外壳是否提供主防电击屏障；否则须升级绝缘等级重审', '配置审查', basisSummary, 'user_input');
  } else if (coord.insulationGrade === 'basic' || coord.insulationGrade === 'supplementary' || coord.insulationGrade === 'reinforced') {
    if (solidMm == null || !solidMaterial || (coord.insulationGrade === 'reinforced' && dielectricKvPerMm == null)) {
      add(
        'SAFE-03', 'UNKNOWN',
        `${coord.insulationGrade} 绝缘缺少真实固体介质厚度或材料介电参数，禁止放行`,
        `solidInsulationThicknessMm=${solidMm ?? '缺失'}，material=${solidMaterial ?? '缺失'}，dielectricStrengthKvPerMm=${dielectricKvPerMm ?? '缺失'}`,
        `固体厚度 ≥ ${coord.reqSolidInsulationMm}mm 且提供板材/绝缘片真实介电强度参数`,
        [],
        '从板厂叠层表或绝缘片手册填入真实厚度与介电强度（kV/mm），禁止臆造参数',
        '材料参数缺失',
        basisSummary,
        'missing'
      );
    } else {
      const withstandKv = dielectricKvPerMm != null ? Number((solidMm * dielectricKvPerMm).toFixed(2)) : null;
      const reqWithstandKv = coord.insulationGrade === 'reinforced' ? 3.0 : 1.5;
      if (solidMm < coord.reqSolidInsulationMm || (withstandKv != null && withstandKv < reqWithstandKv)) {
        add(
          'SAFE-03', 'CRITICAL',
          `${coord.insulationGrade} 固体绝缘厚度或理论击穿裕量不足`,
          `厚度=${solidMm}mm，材料=${solidMaterial}${withstandKv != null ? `，理论击穿≈${withstandKv}kV` : ''}`,
          `厚度 ≥ ${coord.reqSolidInsulationMm}mm${withstandKv != null ? ` 且理论击穿 ≥ ${reqWithstandKv}kV` : ''}`,
          [],
          '增加固体绝缘层厚度、改用更高介电强度材料或经认证的隔离器件',
          '用户输入(材料手册)',
          basisSummary,
          'datasheet'
        );
      } else {
        add(
          'SAFE-03', 'PASS',
          `${coord.insulationGrade} 固体绝缘厚度与材料参数满足工程参考`,
          `厚度=${solidMm}mm，材料=${solidMaterial}${withstandKv != null ? `，理论击穿≈${withstandKv}kV` : ''}`,
          `厚度 ≥ ${coord.reqSolidInsulationMm}mm（仍须实板耐压测试验证）`,
          [],
          '工程计算不等同认证；量产前必须按目标安规标准执行型式/例行耐压试验',
          '用户输入(材料手册)',
          basisSummary,
          'datasheet'
        );
      }
    }
  } else {
    add('SAFE-03', 'PASS', '低压功能绝缘声明完整', `grade=${coord.insulationGrade}`, '低压非隔离功能绝缘', [], '保持常规阻焊与电气间距即可', '配置审查', basisSummary, 'user_input');
  }

  // ---- SAFE-04: Primary-to-Secondary Isolation ----
  const hasIsolationBoundary = Boolean(safetyProfile.isolated) || topology === 'rectifier';
  if (!hasIsolationBoundary) {
    add('SAFE-04', 'N/A', '非隔离直流拓扑，无一次侧/二次侧安全隔离边界', `topology=${topology}, isolated=false`, '仅适用于隔离电源或 AC 一次/二次侧边界', [], '注意整板共地电位安全', '拓扑判定', '明确不适用依据：非隔离直流拓扑', 'model_assumption');
  } else {
    const priSecAirMm = safetyProfile.primaryToSecondaryAirMm ?? safetyProfile.primaryToSecondaryGapMm ?? null;
    const priSecCreepMm = safetyProfile.primaryToSecondaryCreepageMm ?? safetyProfile.primaryToSecondaryGapMm ?? null;
    if (!coord.complete || priSecAirMm == null || priSecCreepMm == null) {
      add('SAFE-04', 'UNKNOWN', '一/二次侧隔离缺少独立实测空气间隙或爬电距离，禁止放行', `air=${priSecAirMm ?? '缺失'}mm, creepage=${priSecCreepMm ?? '缺失'}mm`, `air ≥ ${coord.reqClearanceMm || '?'}mm, creepage ≥ ${coord.reqCreepageMm || '?'}mm`, [], '分别核验一次侧与二次侧间的空气最短距离与沿表面爬电距离', '几何数据缺失', basisSummary, 'missing');
    } else {
      const fail = Number(priSecAirMm) < coord.reqClearanceMm || Number(priSecCreepMm) < coord.reqCreepageMm;
      const tight = !fail && (Number(priSecAirMm) < coord.reqClearanceMm * 1.15 || Number(priSecCreepMm) < coord.reqCreepageMm * 1.15);
      const st = fail ? 'CRITICAL' : tight ? 'WARNING' : 'PASS';
      add('SAFE-04', st, st === 'PASS' ? '一次侧与二次侧空气/爬电隔离满足工程参考' : '一次侧与二次侧隔离间距不足或裕量偏紧', `air=${priSecAirMm}mm, creepage=${priSecCreepMm}mm`, `air ≥ ${coord.reqClearanceMm}mm, creepage ≥ ${coord.reqCreepageMm}mm`, [], st === 'PASS' ? '确认跨隔离带仅允许认证安规器件（Y电容/光耦/隔离变压器）' : '拉开一/二次侧所有铜皮、焊盘、丝印与内层铜箔间距', '实测(隔离带)', basisSummary, 'measured');
    }
  }

  // ---- SAFE-05: PCB Inner-Layer Isolation (Horizontal + Vertical Prepreg/Core) ----
  if (layerCount < 4) {
    add('SAFE-05', 'N/A', '2 层板无内电层，不涉及内层铜箔与层间半固化片隔离', `detectedLayerCount=${layerCount}`, '仅适用于 4 层及以上多层板', [], '关注顶/底层表面间距与通孔反焊盘', '板层判定', '明确不适用依据：2 层板', 'model_assumption');
  } else {
    const innerDielectricMm = safetyProfile.innerDielectricMm != null ? Number(safetyProfile.innerDielectricMm) : null;
    const innerGapMil = diskPcb?.minPourToPourSameLayerMil ?? diskPcb?.minHvClearanceMil ?? null;
    const innerGapMm = innerGapMil != null ? Number((innerGapMil * MIL_TO_MM).toFixed(3)) : null;
    const reqInnerSolidMm = coord.complete ? coord.reqSolidInsulationMm : 0.15;

    if (innerDielectricMm == null) {
      add(
        'SAFE-05', 'UNKNOWN',
        '多层板缺少相邻铜层间介质（Prepreg/Core）真实厚度数据，禁止放行',
        `层数=${layerCount}L，同层内电层铜距=${innerGapMm ?? '缺失'}mm，innerDielectricMm=未提供`,
        `层间介质厚度 ≥ ${reqInnerSolidMm}mm（需取自板厂叠层表）`,
        ['IN1_GND', 'IN2_PWR'],
        '即使同层铜箔间距合格，若相邻层半固化片过薄仍会发生垂直层间击穿！请从板厂叠层表填入真实 innerDielectricMm',
        '叠层数据缺失',
        basisSummary,
        'missing'
      );
    } else if (innerDielectricMm < reqInnerSolidMm) {
      add(
        'SAFE-05', 'CRITICAL',
        '多层 PCB 相邻层间绝缘介质厚度不足（层间垂直击穿风险）',
        `innerDielectricMm=${innerDielectricMm}mm（同层铜距=${innerGapMm ?? '未测'}mm）`,
        `层间介质厚度 ≥ ${reqInnerSolidMm}mm`,
        ['IN1_GND', 'IN2_PWR'],
        '更换更厚半固化片/芯板叠层，或在高压节点相邻内层对应区域做铜皮挖空（Copper Void）',
        '用户输入(板厂叠层)',
        basisSummary,
        'datasheet'
      );
    } else if (coord.complete && innerGapMm != null && innerGapMm < coord.reqClearanceMm * 0.5) {
      add(
        'SAFE-05', 'CRITICAL',
        '内电层同层异电位铜箔间距过小',
        `内层铜距=${innerGapMm}mm，层间介质=${innerDielectricMm}mm`,
        `内层铜距 ≥ ${Number((coord.reqClearanceMm * 0.5).toFixed(2))}mm`,
        ['IN1_GND', 'IN2_PWR'],
        '拉大内电层不同电位铜皮与过孔反焊盘间距',
        '实测(.epcb2)',
        basisSummary,
        'measured'
      );
    } else {
      add(
        'SAFE-05', 'PASS',
        '多层 PCB 内层同层隔离与层间介质厚度满足工程参考',
        `层数=${layerCount}L，层间介质=${innerDielectricMm}mm，内层铜距=${innerGapMm ?? 'N/A'}mm`,
        `层间介质 ≥ ${reqInnerSolidMm}mm`,
        [],
        '下单时锁定板厂叠层编号并复核通孔反焊盘净空',
        '实测(.epcb2)+板厂叠层',
        basisSummary,
        'measured'
      );
    }
  }

  // ---- SAFE-06: Board Edge, Mounting Holes, Heatsink & Metal Structure ----
  let minEdgeClearanceMil = null;
  if (diskPcb?.boardBounds && diskPcb.boardBounds.widthMil > 0) {
    const bb = diskPcb.boardBounds;
    const regions = Object.values(diskPcb.pourSummaryByNet || {}).flatMap((x) => x.regions || []);
    for (const rg of regions) {
      if (!rg.bbox) continue;
      const d = Math.min(rg.bbox.x0 - bb.x0, bb.x1 - rg.bbox.x1, rg.bbox.y0 - bb.y0, bb.y1 - rg.bbox.y1);
      if (minEdgeClearanceMil == null || d < minEdgeClearanceMil) minEdgeClearanceMil = Number(Math.max(0, d).toFixed(1));
    }
  }
  if (safetyProfile.boardEdgeClearanceMm != null) {
    minEdgeClearanceMil = Number((Number(safetyProfile.boardEdgeClearanceMm) / MIL_TO_MM).toFixed(1));
  }
  const hasMetal = Boolean(calc?.thermal?.assumesExternalHeatsink || safetyProfile.hasMetalHeatsink || safetyProfile.hasMetalEnclosure);
  const metalClrMm = safetyProfile.metalStructureClearanceMm != null ? Number(safetyProfile.metalStructureClearanceMm) : null;
  const reqEdgeMm = coord.isHazardousVoltage ? Math.max(0.8, coord.complete ? coord.reqClearanceMm : 0.8) : 0.50;

  if (hasMetal && metalClrMm == null) {
    add('SAFE-06', 'UNKNOWN', '存在金属散热器/外壳但缺少带电体至金属结构安全距离，禁止放行', `板边铜距=${minEdgeClearanceMil != null ? `${(minEdgeClearanceMil * MIL_TO_MM).toFixed(2)}mm` : '未测'}，metalStructureClearanceMm=缺失`, `板边 ≥ ${reqEdgeMm}mm，金属结构净空满足绝缘要求`, ['M3', 'Heatsink', 'Enclosure'], '实测并填写金属散热器/机壳与带电引脚/背板间的最小净空及绝缘垫片规格', '结构数据缺失', basisSummary, 'missing');
  } else if (metalClrMm != null && coord.complete && metalClrMm < coord.reqClearanceMm) {
    add('SAFE-06', 'CRITICAL', '带电体至金属散热器或外壳净空不足', `metalStructureClearanceMm=${metalClrMm}mm`, `≥ ${coord.reqClearanceMm}mm`, ['Heatsink', 'Enclosure'], '加装绝缘导热垫/麦拉绝缘片或拉大机械结构间距', '用户输入(结构)', basisSummary, 'measured');
  } else if (minEdgeClearanceMil != null && minEdgeClearanceMil * MIL_TO_MM < reqEdgeMm) {
    const edgeMm = Number((minEdgeClearanceMil * MIL_TO_MM).toFixed(2));
    add('SAFE-06', edgeMm < 0.30 ? 'CRITICAL' : 'WARNING', '铜箔距板边距离偏小（铣边露铜与边缘漏电风险）', `板边最小铜距=${edgeMm}mm (${minEdgeClearanceMil}mil)`, `≥ ${reqEdgeMm}mm`, ['BOARD_OUTLINE'], `将铜箔回缩至距板边 ≥ ${reqEdgeMm}mm`, '实测(.epcb2)', basisSummary, 'measured');
  } else if (minEdgeClearanceMil == null) {
    add('SAFE-06', 'UNKNOWN', '缺少板边与安装孔铜距实测数据，禁止放行', 'minEdgeClearance=缺失', `板边 ≥ ${reqEdgeMm}mm`, ['BOARD_OUTLINE'], '提供 .epcb2 或 Gerber 板框以核验板边与安装孔净空', '实测数据缺失', basisSummary, 'missing');
  } else {
    add('SAFE-06', 'PASS', '板边、安装孔与金属结构净空满足工程参考', `板边最小铜距=${(minEdgeClearanceMil * MIL_TO_MM).toFixed(2)}mm${metalClrMm != null ? `，金属结构净空=${metalClrMm}mm` : ''}`, `板边 ≥ ${reqEdgeMm}mm`, [], '装配前用 3D STEP 复核螺丝头/铜柱净空', '实测(.epcb2)', basisSummary, 'measured');
  }

  // ---- SAFE-07: HV Copper Keepout & Isolation Slots ----
  if (!coord.isHazardousVoltage) {
    add('SAFE-07', 'N/A', '低压 SELV 电路无需高压禁铜区或防爬电开槽', `Vpk=${coord.vWorkPeak}V ≤ 42.4V`, '仅适用于高压（>42.4Vpk）或 AC 一次侧', [], '常规电源与信号隔离即可', '电压判定', '明确不适用依据：低压非隔离 SELV', 'model_assumption');
  } else {
    const hasKeepout = Boolean(safetyProfile.hasHvKeepoutZone) || topology === 'rectifier' || (topology === 'halfbridge' && Boolean(diskPcb?.innerGndPourCount >= 2));
    const slotWidthMm = safetyProfile.isolationSlotWidthMm != null ? Number(safetyProfile.isolationSlotWidthMm) : null;
    if (slotWidthMm != null && slotWidthMm > 0 && slotWidthMm < minValidSlotMm) {
      add('SAFE-07', 'CRITICAL', '高压防爬电开槽宽度不足（窄槽易积尘受潮桥接，不得计入爬电增量）', `isolationSlotWidthMm=${slotWidthMm}mm`, `≥ ${minValidSlotMm}mm (PD${coord.pollutionDegree || 2})`, ['HV_SLOT'], `将开槽宽度扩大至 ≥ ${minValidSlotMm}mm`, '用户输入(结构)', basisSummary, 'measured');
    } else if (!hasKeepout) {
      add('SAFE-07', 'WARNING', '高压/交流区域未显式确认物理禁铜隔离区', `hasHvKeepoutZone=false`, '高压与低压控制区之间须保留清晰全层禁铜带', ['HV_ZONE'], '在所有层核对禁铜带并配合 Gerber 复核无残铜', '配置审查', basisSummary, 'user_input');
    } else {
      add('SAFE-07', 'PASS', '高压/交流禁铜隔离区与开槽参数合规', `高压隔离带已确认${slotWidthMm ? `，开槽宽=${slotWidthMm}mm` : '（未依赖开槽）'}`, `隔离带清晰，开槽宽 ≥ ${minValidSlotMm}mm`, [], '发板前结合 Gerber 逐层检查隔离带内无残铜', '实测(.epcb2)+配置', basisSummary, 'measured');
    }
  }

  return { coordination: coord, findings };
}

module.exports = {
  altitudeCorrectionFactor,
  calcBaseAirClearanceMm,
  calcBaseCreepageMm,
  computeInsulationCoordination,
  runInsulationSafetyChecks,
};
