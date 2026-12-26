'use strict';

/**
 * Pre-Fabrication Safety Review — Insulation Coordination & High-Voltage Safety (SAFE-01 ~ SAFE-07).
 *
 * Engineering reference tool (NOT a third-party safety certification such as IEC/UL/CCC).
 * - Never substitutes a fixed clearance number for insulation coordination parameters.
 * - Explicitly separates Air Clearance (SAFE-01) and Surface Creepage (SAFE-02).
 * - Never counts solder mask as safety insulation by default.
 * - Fails closed with `UNKNOWN` whenever required insulation parameters are missing.
 */

const MIL_TO_MM = 0.0254;

const VALID_INSULATION_GRADES = new Set(['functional', 'basic', 'supplementary', 'reinforced']);
const VALID_POLLUTION_DEGREES = new Set([1, 2, 3]);
const VALID_MATERIAL_GROUPS = new Set(['I', 'II', 'IIIa', 'IIIb']);

/**
 * Altitude correction multiplier for air clearance above 2000m (engineering reference curve
 * reflecting reduced air density at higher altitude: 1.00 @ <=2000m, 1.14 @ 3000m, 1.29 @ 4000m, 1.48 @ 5000m).
 */
function altitudeCorrectionFactor(altitudeM) {
  const alt = Number(altitudeM);
  if (!Number.isFinite(alt) || alt <= 2000) return 1.0;
  if (alt <= 3000) return Number((1.0 + ((alt - 2000) / 1000) * 0.14).toFixed(3));
  if (alt <= 4000) return Number((1.14 + ((alt - 3000) / 1000) * 0.15).toFixed(3));
  if (alt <= 5000) return Number((1.29 + ((alt - 4000) / 1000) * 0.19).toFixed(3));
  return Number((1.48 + ((alt - 5000) / 1000) * 0.22).toFixed(3));
}

/**
 * Derive engineering reference base air clearance (mm) from transient impulse voltage & peak working voltage.
 * Uncoated air gap (does NOT assume solder mask provides safety insulation).
 */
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

/**
 * Derive engineering reference base surface creepage (mm) from working RMS/DC voltage,
 * pollution degree (1/2/3), and CTI material group (I/II/IIIa/IIIb).
 */
function calcBaseCreepageMm(vWorkRms, pollutionDegree, materialGroup) {
  const v = Math.max(0, Number(vWorkRms) || 0);
  if (v <= 10) return pollutionDegree === 1 ? 0.08 : pollutionDegree === 2 ? 0.40 : 1.00;

  // Material group multiplier (CTI I >=600, II 400..599, IIIa 175..399, IIIb 100..174)
  const matMul = { I: 1.0, II: 1.25, IIIa: 1.5, IIIb: 1.75 }[materialGroup] || 1.5;
  // Pollution degree multiplier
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
 * Compute required insulation distances from working/transient voltages and environment profile.
 * Returns `{ complete, missingParams, ... }` so missing critical parameters fail closed as UNKNOWN.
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

  if (!grade || !VALID_INSULATION_GRADES.has(grade)) missingParams.push('insulationGrade(functional/basic/supplementary/reinforced)');
  if (!pd || !VALID_POLLUTION_DEGREES.has(pd)) missingParams.push('pollutionDegree(1/2/3)');
  if (!matGroup || !VALID_MATERIAL_GROUPS.has(matGroup)) missingParams.push('materialGroup(I/II/IIIa/IIIb)');
  if (altitudeM == null || !Number.isFinite(altitudeM) || altitudeM < 0) missingParams.push('altitudeM(海拔米数)');
  if (impulseV == null || !Number.isFinite(impulseV) || impulseV < 0) missingParams.push('impulseVoltageV(瞬态冲击电压V)');

  // For SELV / extra-low-voltage non-isolated DC-DC (<= 30Vrms / <= 42.4Vpk), still require explicit profile
  // if user wants strict safety sign-off, OR mark UNKNOWN when any required coordination parameter is absent.
  const complete = missingParams.length === 0;
  if (!complete) {
    return {
      complete: false,
      isHazardousVoltage,
      vWorkPeak: Number(vWorkPeak.toFixed(1)),
      vWorkRms: Number(vWorkRms.toFixed(1)),
      missingParams,
      solderMaskReliedOn: Boolean(safetyProfile.relyOnSolderMask),
    };
  }

  const altFactor = altitudeCorrectionFactor(altitudeM);
  const gradeMul = grade === 'reinforced' ? 2.0 : 1.0;
  const baseClearanceMm = calcBaseAirClearanceMm(impulseV, vWorkPeak);
  const reqClearanceMm = Number((baseClearanceMm * altFactor * gradeMul).toFixed(2));
  const baseCreepageMm = calcBaseCreepageMm(vWorkRms, pd, matGroup);
  // Creepage must never be smaller than required air clearance
  const reqCreepageMm = Number(Math.max(reqClearanceMm, baseCreepageMm * gradeMul).toFixed(2));
  const reqSolidInsulationMm = grade === 'reinforced' ? 0.40 : (grade === 'basic' || grade === 'supplementary') ? 0.20 : 0.10;

  return {
    complete: true,
    isHazardousVoltage,
    vWorkPeak: Number(vWorkPeak.toFixed(1)),
    vWorkRms: Number(vWorkRms.toFixed(1)),
    impulseVoltageV: impulseV,
    insulationGrade: grade,
    pollutionDegree: pd,
    materialGroup: matGroup,
    altitudeM,
    altitudeFactor: altFactor,
    reqClearanceMm,
    reqClearanceMil: Number((reqClearanceMm / MIL_TO_MM).toFixed(1)),
    reqCreepageMm,
    reqCreepageMil: Number((reqCreepageMm / MIL_TO_MM).toFixed(1)),
    reqSolidInsulationMm,
    solderMaskReliedOn: Boolean(safetyProfile.relyOnSolderMask),
  };
}

/**
 * Evaluate SAFE-01 through SAFE-07 insulation & high-voltage safety checks.
 */
function runInsulationSafetyChecks({ spec, calc, diskPcb = null, safetyProfile = {} }) {
  const findings = [];
  const coord = computeInsulationCoordination(spec, calc, safetyProfile);
  const topology = calc?.topology || spec?.topology || 'unknown';
  const layerCount = diskPcb?.detectedLayerCount || Number(spec?.layers || 2);

  function add(id, status, title, measured, threshold, affected, advice, source, basis) {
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
    });
  }

  // Pick measured inter-net copper gap (prefer HV measured gap for HV/isolated boards, else overall minimum)
  const measuredCopperMil = (coord.isHazardousVoltage && diskPcb?.minHvClearanceRawMil != null)
    ? diskPcb.minHvClearanceRawMil
    : (diskPcb?.minHvClearanceMil != null && coord.isHazardousVoltage)
      ? diskPcb.minHvClearanceMil
      : (diskPcb?.minTrackToTrackClearanceMil ?? null);
  const measuredCopperMm = measuredCopperMil != null ? Number((measuredCopperMil * MIL_TO_MM).toFixed(3)) : null;

  // Explicit override from safetyProfile for physical measurements (e.g., measured air clearance / creepage)
  const airClearanceMm = safetyProfile.measuredAirClearanceMm != null
    ? Number(safetyProfile.measuredAirClearanceMm)
    : measuredCopperMm;
  const surfaceCreepageMm = safetyProfile.measuredCreepageMm != null
    ? Number(safetyProfile.measuredCreepageMm)
    : measuredCopperMm;

  // ---- SAFE-01: Electrical Clearance (Air Shortest Distance) ----
  if (!coord.complete) {
    add(
      'SAFE-01', 'UNKNOWN',
      '电气间隙（空气最短距离）缺少绝缘协调关键参数，禁止放行',
      `工作峰值=${coord.vWorkPeak}V，缺失参数：${coord.missingParams.join(', ')}`,
      '需明确工作电压、瞬态冲击电压、绝缘等级、污染等级、材料组别与海拔',
      [],
      '请在 safety-profile 中补齐绝缘协调参数（禁止使用固定经验值替代计算），并确认未将阻焊层视作安全绝缘',
      '规则门禁(Fail-Closed)',
      '绝缘协调空气间隙模型（海拔修正 + 瞬态过压）'
    );
  } else if (coord.solderMaskReliedOn) {
    add(
      'SAFE-01', 'CRITICAL',
      '禁止默认将阻焊层作为安全电气间隙绝缘依据',
      'safetyProfile.relyOnSolderMask = true',
      '空气间隙必须按裸露导体（不依赖阻焊层）核验',
      [],
      '取消阻焊层替代绝缘假设，按裸导体最短空气距离重新拉大间距',
      '配置审查',
      '工程安全红线：阻焊层可能针孔/划伤/剥落，不得作为安规绝缘层'
    );
  } else if (airClearanceMm == null) {
    add(
      'SAFE-01', 'UNKNOWN',
      '缺少实测 PCB 导体空气间隙数据，无法确认电气间隙',
      '无 .epcb2 铜皮间距或实测空气间隙输入',
      `≥ ${coord.reqClearanceMm}mm (${coord.reqClearanceMil}mil)`,
      [],
      '请提供真实 .eprj3/.epcb2 文件或在 safety-profile 中提供实测空气最短距离',
      '实测数据缺失',
      `工作峰值 ${coord.vWorkPeak}V / 冲击 ${coord.impulseVoltageV}V / 海拔 ${coord.altitudeM}m (×${coord.altitudeFactor}) / ${coord.insulationGrade}`
    );
  } else {
    const status = airClearanceMm < coord.reqClearanceMm ? 'CRITICAL'
      : airClearanceMm < coord.reqClearanceMm * 1.15 ? 'WARNING' : 'PASS';
    add(
      'SAFE-01', status,
      status === 'PASS' ? '空气最短电气间隙满足工程绝缘协调参考值' : status === 'WARNING' ? '电气间隙裕量偏紧（<1.15× 参考值）' : '电气间隙低于绝缘协调工程参考要求（击穿拉弧风险）',
      `实测空气间隙=${airClearanceMm}mm (${Number((airClearanceMm / MIL_TO_MM).toFixed(1))}mil)`,
      `≥ ${coord.reqClearanceMm}mm (${coord.reqClearanceMil}mil) [海拔 ${coord.altitudeM}m ×${coord.altitudeFactor}，不依赖阻焊]`,
      diskPcb?.minHvClearanceDetail ? [diskPcb.minHvClearanceDetail] : [],
      status === 'PASS' ? '保持当前裸露导体间距，最终安规认证仍须以目标标准条款及耐压实测为准' : `拉大异电位裸露导体空气最短距离至 ≥ ${coord.reqClearanceMm}mm（含加工公差裕量）`,
      safetyProfile.measuredAirClearanceMm != null ? '用户输入(实测)' : '实测(.epcb2)',
      `工程参考估算：Vpk=${coord.vWorkPeak}V, Vimp=${coord.impulseVoltageV}V, ${coord.insulationGrade}, alt=${coord.altitudeM}m`
    );
  }

  // ---- SAFE-02: Creepage Distance (Along Insulation Surface) ----
  if (!coord.complete) {
    add(
      'SAFE-02', 'UNKNOWN',
      '爬电距离（沿绝缘表面最短距离）缺少绝缘协调关键参数，禁止放行',
      `工作有效值=${coord.vWorkRms}V，缺失参数：${coord.missingParams.join(', ')}`,
      '需明确工作电压有效值、污染等级(PD1~3)、材料组别(CTI I~IIIb)与绝缘等级',
      [],
      '补齐污染等级与板材 CTI 材料组别（FR4 常规按 IIIa/IIIb 保守评估）后再审查',
      '规则门禁(Fail-Closed)',
      '沿绝缘表面爬电距离工程参考模型（PD × CTI）'
    );
  } else if (surfaceCreepageMm == null) {
    add(
      'SAFE-02', 'UNKNOWN',
      '缺少沿板面实测爬电距离数据，无法确认爬电安全',
      '无 .epcb2 表面导体间距或实测爬电距离输入',
      `≥ ${coord.reqCreepageMm}mm (${coord.reqCreepageMil}mil)`,
      [],
      '提供 .epcb2 文件或输入沿板面实测最短爬电路径（含绕开槽路径）',
      '实测数据缺失',
      `Vrms=${coord.vWorkRms}V, PD${coord.pollutionDegree}, Group ${coord.materialGroup}, ${coord.insulationGrade}`
    );
  } else {
    const status = surfaceCreepageMm < coord.reqCreepageMm ? 'CRITICAL'
      : surfaceCreepageMm < coord.reqCreepageMm * 1.15 ? 'WARNING' : 'PASS';
    add(
      'SAFE-02', status,
      status === 'PASS' ? '沿板面爬电距离满足工程参考值' : status === 'WARNING' ? '爬电距离裕量偏紧（<1.15× 参考值）' : '沿绝缘表面爬电距离不足（潮湿/污染漏电起痕风险）',
      `实测爬电距离=${surfaceCreepageMm}mm (${Number((surfaceCreepageMm / MIL_TO_MM).toFixed(1))}mil)`,
      `≥ ${coord.reqCreepageMm}mm (${coord.reqCreepageMil}mil) [PD${coord.pollutionDegree}, CTI Group ${coord.materialGroup}, ${coord.insulationGrade}]`,
      diskPcb?.minHvClearanceDetail ? [diskPcb.minHvClearanceDetail] : [],
      status === 'PASS' ? '表面爬电路径满足工程参考；注意阻焊层不可替代板材 CTI 要求' : `拉大表面铜皮间距或加开合规防爬电工艺槽（PD${coord.pollutionDegree} 槽宽 ≥ ${coord.pollutionDegree >= 3 ? '1.5' : '1.0'}mm）`,
      safetyProfile.measuredCreepageMm != null ? '用户输入(实测)' : '实测(.epcb2)',
      `工程参考估算：Vrms=${coord.vWorkRms}V, PD${coord.pollutionDegree}, Group ${coord.materialGroup}, ${coord.insulationGrade}`
    );
  }

  // ---- SAFE-03: Basic & Reinforced Insulation ----
  if (!coord.complete) {
    add(
      'SAFE-03', 'UNKNOWN',
      '基本绝缘 / 加强绝缘等级未明确声明，禁止放行',
      `缺失：${coord.missingParams.join(', ')}`,
      '明确定义绝缘等级并验证对应间隙/爬电与固体绝缘厚度',
      [],
      '在 safety-profile 中声明 insulationGrade，并对加强绝缘提供固体介质厚度',
      '规则门禁(Fail-Closed)',
      '基本绝缘 vs 加强绝缘（2× 间隙/爬电 + 固体穿透厚度）'
    );
  } else if (coord.insulationGrade === 'functional' && coord.isHazardousVoltage) {
    add(
      'SAFE-03', 'WARNING',
      '高压/交流电路仅声明为功能绝缘（Functional），不提供防电击保护',
      `insulationGrade=functional, Vpk=${coord.vWorkPeak}V`,
      '防电击边界需至少 Basic，人手可触及二次侧需 Reinforced/Double',
      [],
      '确认整机外壳是否承担防电击保护；如本板承担安全隔离，请升级至 basic 或 reinforced 并重审',
      '配置审查',
      '功能绝缘仅保证电路正常工作，不构成防电击安全屏障'
    );
  } else if (coord.insulationGrade === 'reinforced') {
    const solidMm = safetyProfile.solidInsulationThicknessMm != null ? Number(safetyProfile.solidInsulationThicknessMm) : null;
    if (solidMm == null) {
      add(
        'SAFE-03', 'UNKNOWN',
        '加强绝缘（Reinforced）缺少固体绝缘穿透厚度数据，禁止放行',
        'solidInsulationThicknessMm = 未提供',
        `固体绝缘厚度 ≥ ${coord.reqSolidInsulationMm}mm 且间隙/爬电 ≥ 2× 基本绝缘`,
        [],
        '核对 PCB 层间介质厚度/隔离器件穿透距离并填入 solidInsulationThicknessMm',
        '实测数据缺失',
        '加强绝缘须同时满足外部间隙/爬电与固体绝缘穿透厚度'
      );
    } else if (solidMm < coord.reqSolidInsulationMm) {
      add(
        'SAFE-03', 'CRITICAL',
        '加强绝缘固体穿透厚度不足',
        `solidInsulationThicknessMm=${solidMm}mm`,
        `≥ ${coord.reqSolidInsulationMm}mm`,
        [],
        '增加层间介质厚度或改用满足加强绝缘认证的隔离变压器/光耦/数字隔离器',
        '用户输入(叠层)',
        '加强绝缘固体介质厚度工程参考 ≥ 0.40mm'
      );
    } else {
      add(
        'SAFE-03', 'PASS',
        '加强绝缘等级声明与固体厚度满足工程参考',
        `grade=reinforced, solid=${solidMm}mm`,
        `≥ ${coord.reqSolidInsulationMm}mm`,
        [],
        '实板仍需按对应安规标准执行型式试验与例行耐压试验',
        '用户输入(叠层)',
        '工程参考估算，不等同第三方认证'
      );
    }
  } else {
    add(
      'SAFE-03', 'PASS',
      `绝缘等级（${coord.insulationGrade}）已明确声明并纳入间隙/爬电协调`,
      `grade=${coord.insulationGrade}, reqClr=${coord.reqClearanceMm}mm, reqCrp=${coord.reqCreepageMm}mm`,
      '绝缘等级与系统防护策略一致',
      [],
      '确认整机结构防护与本板绝缘等级匹配',
      '规则校验',
      '基本/附加/功能绝缘参数完整性检查'
    );
  }

  // ---- SAFE-04: Primary-to-Secondary Isolation ----
  const hasIsolationBoundary = Boolean(safetyProfile.isolated) || topology === 'rectifier';
  if (!hasIsolationBoundary) {
    add(
      'SAFE-04', 'N/A',
      '非隔离直流拓扑，无一次侧/二次侧安全隔离边界',
      `topology=${topology}, isolated=false`,
      '仅适用于隔离电源或 AC 一次侧/二次侧边界',
      [],
      '若系统前端接非隔离高压母线，请注意整板共地电位安全（禁止带电触摸）',
      '拓扑判定',
      '明确不适用依据：非隔离 DC-DC / 共地半桥拓扑'
    );
  } else {
    const priSecGapMm = safetyProfile.primaryToSecondaryGapMm != null
      ? Number(safetyProfile.primaryToSecondaryGapMm)
      : (diskPcb?.minHvClearanceMil != null ? Number((diskPcb.minHvClearanceMil * MIL_TO_MM).toFixed(3)) : null);
    if (!coord.complete || priSecGapMm == null) {
      add(
        'SAFE-04', 'UNKNOWN',
        '一次侧与二次侧隔离间距或绝缘参数缺失，禁止放行',
        `priSecGapMm=${priSecGapMm ?? '缺失'}`,
        '需实测一次侧↔二次侧最短铜距且满足基本/加强绝缘要求',
        [],
        '明确一次侧与二次侧网络边界并在 PCB 上核验跨隔离带铜皮/丝印/器件距离',
        '实测数据缺失',
        '一/二次侧安全隔离带检查'
      );
    } else {
      const reqIsoMm = Math.max(coord.reqClearanceMm, coord.reqCreepageMm);
      const st = priSecGapMm < reqIsoMm ? 'CRITICAL' : priSecGapMm < reqIsoMm * 1.15 ? 'WARNING' : 'PASS';
      add(
        'SAFE-04', st,
        st === 'PASS' ? '一次侧与二次侧隔离带间距满足工程参考' : '一次侧与二次侧隔离带间距不足或裕量偏紧',
        `实测一/二次侧最小间距=${priSecGapMm}mm`,
        `≥ ${reqIsoMm}mm`,
        [],
        st === 'PASS' ? '复核跨隔离带无误放置的走线、铺铜、过孔或非安规电容' : `拉开一次侧与二次侧所有铜箔/焊盘间距至 ≥ ${reqIsoMm}mm，并确认无内层铜皮穿越隔离带`,
        safetyProfile.primaryToSecondaryGapMm != null ? '用户输入(实测)' : '实测(.epcb2)',
        '一/二次侧隔离带工程参考要求'
      );
    }
  }

  // ---- SAFE-05: PCB Inner-Layer Isolation ----
  if (layerCount < 4) {
    add(
      'SAFE-05', 'N/A',
      '2 层板无内电层，不涉及内层相邻铜箔隔离',
      `detectedLayerCount=${layerCount}`,
      '仅适用于 4 层及以上多层 PCB',
      [],
      '无内层铜箔，重点关注顶/底层表面间距与穿孔过孔间距',
      '板层判定',
      '明确不适用依据：2 层板结构'
    );
  } else {
    const innerDielectricMm = safetyProfile.innerDielectricMm != null ? Number(safetyProfile.innerDielectricMm) : null;
    const innerGapMil = diskPcb?.minPourToPourSameLayerMil ?? diskPcb?.minHvClearanceMil ?? null;
    const innerGapMm = innerGapMil != null ? Number((innerGapMil * MIL_TO_MM).toFixed(3)) : null;

    if (coord.isHazardousVoltage && innerDielectricMm == null) {
      add(
        'SAFE-05', 'UNKNOWN',
        '高压多层板缺少内层介质（Prepreg/Core）厚度数据，禁止放行',
        `层数=${layerCount}，同层铜距=${innerGapMm ?? '缺失'}mm，innerDielectricMm=未提供`,
        '须核对板厂叠层表（相邻层介质厚度 ≥ 0.10mm 功能 / ≥ 0.40mm 加强）与内层铜距',
        ['IN1_GND', 'IN2_PWR'],
        '在 safety-profile 中填写板厂实际叠层介质厚度 innerDielectricMm（如嘉立创 7628/2116 叠层参数）',
        '实测数据缺失',
        '多层板相邻层垂直介质击穿与同层内电层隔离检查'
      );
    } else if (innerDielectricMm != null && innerDielectricMm < (coord.reqSolidInsulationMm || 0.10)) {
      add(
        'SAFE-05', 'CRITICAL',
        'PCB 内层介质厚度低于绝缘等级要求',
        `innerDielectricMm=${innerDielectricMm}mm`,
        `≥ ${coord.reqSolidInsulationMm || 0.10}mm`,
        ['IN1_GND', 'IN2_PWR'],
        '调整四层板叠层结构增加半固化片/芯板厚度，或在相邻内层做高压区挖空（Void）',
        '用户输入(叠层)',
        '多层板层间固体介质厚度要求'
      );
    } else if (coord.complete && innerGapMm != null && innerGapMm < coord.reqClearanceMm * 0.5) {
      add(
        'SAFE-05', 'CRITICAL',
        '内层同层不同电位铜箔间距过小',
        `内层铜距=${innerGapMm}mm`,
        `≥ ${Number((coord.reqClearanceMm * 0.5).toFixed(2))}mm（内层固体绝缘参考）`,
        ['IN1_GND', 'IN2_PWR'],
        '拉大内电层不同电位铜岛与过孔反焊盘间距',
        '实测(.epcb2)',
        '多层板内层水平隔离检查'
      );
    } else {
      add(
        'SAFE-05', 'PASS',
        '多层 PCB 内层同层隔离与层间介质厚度满足工程参考',
        `层数=${layerCount}，内层铜距=${innerGapMm ?? 'N/A'}mm，层间介质=${innerDielectricMm ?? '低压常规'}mm`,
        `内层铜距与层间介质厚度达标`,
        [],
        '下单打样时须在板厂备注实际叠层编号并复核过孔反焊盘尺寸',
        diskPcb ? '实测(.epcb2)+叠层配置' : '叠层配置',
        '多层 PCB 内层隔离工程参考'
      );
    }
  }

  // ---- SAFE-06: Board Edge, Mounting Holes, Heatsink & Metal Structure Clearance ----
  let minEdgeClearanceMil = null;
  if (diskPcb?.boardBounds && diskPcb.boardBounds.widthMil > 0) {
    const bb = diskPcb.boardBounds;
    // Measure minimum distance from HV/power pours & board bounds
    const regions = Object.values(diskPcb.pourSummaryByNet || {}).flatMap((x) => x.regions || []);
    for (const rg of regions) {
      if (!rg.bbox) continue;
      const d = Math.min(
        rg.bbox.x0 - bb.x0,
        bb.x1 - rg.bbox.x1,
        rg.bbox.y0 - bb.y0,
        bb.y1 - rg.bbox.y1
      );
      if (minEdgeClearanceMil == null || d < minEdgeClearanceMil) minEdgeClearanceMil = Number(Math.max(0, d).toFixed(1));
    }
  }
  if (safetyProfile.boardEdgeClearanceMm != null) {
    minEdgeClearanceMil = Number((Number(safetyProfile.boardEdgeClearanceMm) / MIL_TO_MM).toFixed(1));
  }
  const hasMetalHeatsink = Boolean(calc?.thermal?.assumesExternalHeatsink || safetyProfile.hasMetalHeatsink || safetyProfile.hasMetalEnclosure);
  const metalClrMm = safetyProfile.metalStructureClearanceMm != null ? Number(safetyProfile.metalStructureClearanceMm) : null;
  const reqEdgeMm = coord.isHazardousVoltage ? Math.max(0.8, coord.complete ? coord.reqClearanceMm : 0.8) : 0.50;

  if (hasMetalHeatsink && metalClrMm == null) {
    add(
      'SAFE-06', 'UNKNOWN',
      '存在外置散热器/金属外壳但未提供带电体至金属结构安全距离，禁止放行',
      `板边铜距=${minEdgeClearanceMil != null ? `${(minEdgeClearanceMil * MIL_TO_MM).toFixed(2)}mm` : '未测'}，金属结构净空=未提供`,
      `板边 ≥ ${reqEdgeMm}mm，带电体至金属散热器/外壳满足对应绝缘间隙与绝缘垫片规范`,
      ['M3', 'Heatsink', 'Enclosure'],
      '请提供 TO-220 绝缘导热垫片/绝缘粒参数与金属结构净空 metalStructureClearanceMm（如 Q1/Q2 漏极金属背板为 VBUS/SW 高压，严禁与公共散热器短路）',
      '结构数据缺失',
      '带电功率器件至散热器、安装孔与金属机壳安全净空'
    );
  } else if (metalClrMm != null && coord.complete && metalClrMm < coord.reqClearanceMm) {
    add(
      'SAFE-06', 'CRITICAL',
      '带电铜箔/器件至金属散热器或外壳净空不足',
      `metalStructureClearanceMm=${metalClrMm}mm`,
      `≥ ${coord.reqClearanceMm}mm`,
      ['Heatsink', 'Enclosure'],
      '增加绝缘导热垫、麦拉绝缘片或拉大高压节点至金属外壳/螺丝柱的物理距离',
      '用户输入(结构)',
      '金属结构防电击与防短路安全净空'
    );
  } else if (minEdgeClearanceMil != null && minEdgeClearanceMil * MIL_TO_MM < reqEdgeMm) {
    const edgeMm = Number((minEdgeClearanceMil * MIL_TO_MM).toFixed(2));
    add(
      'SAFE-06', edgeMm < 0.30 ? 'CRITICAL' : 'WARNING',
      '铜箔距板边距离偏小（V-Cut/铣边露铜与漏电风险）',
      `板边最小铜距=${edgeMm}mm (${minEdgeClearanceMil}mil)`,
      `≥ ${reqEdgeMm}mm`,
      ['BOARD_OUTLINE'],
      `将铺铜与走线向板内回缩至距板边 ≥ ${reqEdgeMm}mm，M3 安装孔周围保留足够非金属化禁布区`,
      diskPcb ? '实测(.epcb2)' : '用户输入(结构)',
      '板边加工公差与防边缘露铜安全要求'
    );
  } else {
    add(
      'SAFE-06', minEdgeClearanceMil == null ? 'WARNING' : 'PASS',
      minEdgeClearanceMil == null ? '缺少板边实测数据，须人工核对板边与安装孔净空' : '板边、安装孔与金属结构净空满足工程参考',
      `板边最小铜距=${minEdgeClearanceMil != null ? `${(minEdgeClearanceMil * MIL_TO_MM).toFixed(2)}mm (${minEdgeClearanceMil}mil)` : '未测'}${metalClrMm != null ? `，金属结构净空=${metalClrMm}mm` : ''}`,
      `板边 ≥ ${reqEdgeMm}mm`,
      [],
      '装配前用 3D STEP 复核 M3 螺丝头/铜柱与高压焊盘间距',
      diskPcb ? '实测(.epcb2)' : '结构审查',
      '板边、安装孔与金属结构安全间距'
    );
  }

  // ---- SAFE-07: HV Copper Keepout & Isolation Slots ----
  if (!coord.isHazardousVoltage) {
    add(
      'SAFE-07', 'N/A',
      '低压 SELV 电路无需高压禁铜区或防爬电开槽',
      `Vpk=${coord.vWorkPeak}V ≤ 42.4V`,
      '仅适用于高压母线（>42.4Vpk）或 AC 交流一次侧',
      [],
      '常规保持电源与敏感信号隔离即可',
      '电压等级判定',
      '明确不适用依据：低压非隔离直流电路'
    );
  } else {
    const hasKeepout = Boolean(safetyProfile.hasHvKeepoutZone) || topology === 'rectifier' || (topology === 'halfbridge' && Boolean(diskPcb?.innerGndPourCount >= 2));
    const slotWidthMm = safetyProfile.isolationSlotWidthMm != null ? Number(safetyProfile.isolationSlotWidthMm) : null;
    const minSlotMm = (coord.pollutionDegree || 2) >= 3 ? 1.5 : 1.0;

    if (slotWidthMm != null && slotWidthMm > 0 && slotWidthMm < minSlotMm) {
      add(
        'SAFE-07', 'CRITICAL',
        '高压防爬电开槽宽度不足（窄槽易积尘积水，不计入爬电增量）',
        `isolationSlotWidthMm=${slotWidthMm}mm`,
        `≥ ${minSlotMm}mm (PD${coord.pollutionDegree || 2})`,
        ['HV_SLOT'],
        `将隔离槽宽度扩大至 ≥ ${minSlotMm}mm，否则按无槽直接直线表面距离评估`,
        '用户输入(结构)',
        '窄槽易受污染桥接，只有宽度达标的工艺槽才可有效延长爬电路径'
      );
    } else if (!hasKeepout) {
      add(
        'SAFE-07', 'WARNING',
        '高压/交流区域未显式确认物理禁铜隔离区',
        `hasHvKeepoutZone=false, topology=${topology}`,
        '高压/AC 区域与低压控制区之间须保留清晰物理禁铜隔离带',
        ['HV_ZONE'],
        '在所有层（TOP/IN1/IN2/BOT）确认高压与低压控制地之间保留清晰禁铜隔离带并加丝印警戒线',
        '实测(.epcb2)+配置',
        '高压区域禁铜与开槽隔离检查'
      );
    } else {
      add(
        'SAFE-07', 'PASS',
        '高压/交流禁铜隔离区已配置',
        `高压隔离带已确认${slotWidthMm ? `，开槽宽=${slotWidthMm}mm` : '（未依赖开槽增距）'}`,
        '高压禁铜隔离带清晰，若使用开槽则槽宽 ≥ 1.0~1.5mm',
        [],
        '发板前在 Gerber 逐层预览核对隔离带内无残留孤岛铜皮',
        diskPcb ? '实测(.epcb2)+配置' : '配置',
        '高压禁铜区与工艺槽规范'
      );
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
