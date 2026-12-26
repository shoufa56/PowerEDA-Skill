'use strict';

/**
 * Pre-Fabrication Safety Review — Multi-Ambient / Multi-Load Thermal Safety Matrix (THM-S01 ~ THM-S02) [v0.8.0].
 *
 * Strictly enforces:
 *  - NO unverified default thermal resistances (thetaJA / thetaJC / thetaJB / thetaSA / Rcs must have explicit sources!).
 *  - Explicitly distinguishes θJA, θJC, θJB, θSA (heatsink-to-ambient), and Rcs (case-to-sink).
 *  - NEVER converts PCB copper area or thermal via counts into an unvalidated fixed thetaJA discount (e.g. ×0.72).
 *  - Missing thermal model or enclosure/cooling boundary ALWAYS outputs `UNKNOWN` or `WARNING` (CONDITIONAL) — NEVER `PASS`!
 *  - Evaluates 25°C / 40°C / 60°C / 85°C × 0% / 50% / 100% load at worst-case Vin.
 */

const AMBIENT_GRID_C = [25, 40, 60, 85];
const LOAD_FACTORS = [
  { label: '空载(0%)', factor: 0.0 },
  { label: '半载(50%)', factor: 0.5 },
  { label: '满载(100%)', factor: 1.0 },
];

function isPos(v) {
  return v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;
}

function runThermalMatrixSafetyChecks({ spec, calc, parts = [], diskPcb = null, safetyProfile = {} }) {
  const topology = calc?.topology || spec?.topology || 'unknown';
  const findings = [];
  const copperOz = Number(spec.copperOz || 1);
  const layers = diskPcb?.detectedLayerCount || Number(spec.layers || 2);
  const taTargetC = Number(spec.taMaxC ?? 50);

  // Extract thermal resistances ONLY from verified datasheet/user/measured sources (NO silent hardcoded defaults!)
  const thermalModel = safetyProfile.thermalModel || {};
  const icPart = parts.find((p) => ['ic_buck', 'ic_boost', 'ic_ldo'].includes(p.category));
  const fetPart = parts.find((p) => p.category === 'mosfet_n');

  const assumesExternalHeatsink = Boolean(calc?.thermal?.assumesExternalHeatsink || thermalModel.usesExternalHeatsink);
  let targetRef = topology === 'halfbridge' ? 'Q1/Q2' : 'U1';
  let worstVinLabel = '';
  let fullLoadPowerW = null;
  let lossBreakdown = null;

  if (topology === 'halfbridge') {
    worstVinLabel = `VbusMax=${spec.vbusMax || spec.vbusNom || 80}V`;
    const pCond = Number(calc?.mosfet?.pCondPerFetW ?? calc?.thermal?.conductionLossPerFetW ?? 0);
    const pSw = Number(calc?.mosfet?.pSwPerFetW ?? calc?.thermal?.switchingLossPerFetW ?? 0);
    fullLoadPowerW = Number((calc?.thermal?.powerLossW ?? calc?.thermal?.powerLossPerFetW ?? (pCond + pSw)) || 0);
    lossBreakdown = { conductionW: pCond, switchingW: pSw, quiescentW: 0.05 };
  } else if (calc?.postRegulator?.thermal) {
    worstVinLabel = `VacMax=${spec.vacRmsMax || spec.vacRmsNom || 8.2}Vrms`;
    fullLoadPowerW = Number(calc.postRegulator.thermal.powerLossW || 0);
    lossBreakdown = { dropoutLinearW: fullLoadPowerW, quiescentW: 0.03 };
  } else if (calc?.thermal) {
    worstVinLabel = topology === 'boost'
      ? `VinMin=${spec.vinMin || spec.vinNom}V(最大输入电流)`
      : `VinMax=${spec.vinMax || spec.vinNom}V(最恶劣开关/压差损耗)`;
    fullLoadPowerW = Number(calc.thermal.powerLossW || 0);
    lossBreakdown = { totalSwitchingAndConductionW: fullLoadPowerW, quiescentW: 0.03 };
  }

  // Distinct thermal resistance parameters & explicit provenance
  const thetaJC = isPos(thermalModel.thetaJC) ? Number(thermalModel.thetaJC)
    : isPos(safetyProfile.thetaJC) ? Number(safetyProfile.thetaJC)
      : isPos(fetPart?.ratings?.thetaJC) ? Number(fetPart.ratings.thetaJC) : null;
  const thetaJB = isPos(thermalModel.thetaJB) ? Number(thermalModel.thetaJB)
    : isPos(safetyProfile.thetaJB) ? Number(safetyProfile.thetaJB) : null;
  const thetaJA = isPos(thermalModel.thetaJA) ? Number(thermalModel.thetaJA)
    : isPos(safetyProfile.thetaJA) ? Number(safetyProfile.thetaJA)
      : isPos(spec.thetaJA) ? Number(spec.thetaJA)
        : isPos(icPart?.ratings?.thetaJA) ? Number(icPart.ratings.thetaJA) : null;
  const rcs = isPos(thermalModel.rcsCPerW) ? Number(thermalModel.rcsCPerW)
    : isPos(safetyProfile.heatsinkRcsCPerW) ? Number(safetyProfile.heatsinkRcsCPerW) : null;
  const thetaSA = isPos(thermalModel.thetaSA) ? Number(thermalModel.thetaSA)
    : isPos(safetyProfile.heatsinkRsaCPerW) ? Number(safetyProfile.heatsinkRsaCPerW) : null;
  const heatsinkSource = thermalModel.heatsinkSource || safetyProfile.heatsinkSource || null;
  const thetaSource = thermalModel.source || safetyProfile.thetaSource
    || (isPos(icPart?.ratings?.thetaJA) ? 'datasheet' : (isPos(spec.thetaJA) ? 'user_input' : 'missing'));

  // Enclosure & airflow boundary (NEVER default to benign open_bench!)
  const enclosure = safetyProfile.enclosureType || thermalModel.enclosureType || null; // 'open_bench' | 'vented' | 'sealed'
  const airflow = safetyProfile.airflow || thermalModel.airflow || null; // 'natural' | 'forced'
  const enclosureKnown = Boolean(enclosure && airflow);
  // Sealed enclosure raises effective ambient / degrades convection; forced airflow only credited if explicitly measured/declared
  const enclosureDeltaC = enclosure === 'sealed' ? 15 : enclosure === 'vented' ? 7 : 0;

  let effThetaJA = null;
  let missingThermalParams = [];
  if (assumesExternalHeatsink) {
    if (thetaJC == null) missingThermalParams.push('thetaJC(器件手册结壳热阻)');
    if (rcs == null) missingThermalParams.push('rcsCPerW(导热垫接触热阻)');
    if (thetaSA == null) missingThermalParams.push('thetaSA(散热器热阻)');
    if (!heatsinkSource) missingThermalParams.push('heatsinkSource(散热器型号/手册或实测来源)');
    if (thetaJC != null && rcs != null && thetaSA != null) {
      effThetaJA = Number((thetaJC + rcs + thetaSA).toFixed(2));
    }
  } else {
    if (thetaJA == null) {
      missingThermalParams.push('thetaJA(器件手册结-环境热阻，禁止使用未验证默认值)');
    } else {
      // STRICT v0.8.0: Do NOT apply an unvalidated fixed PCB copper discount (e.g. ×0.72)!
      // Use datasheet thetaJA directly unless a validated thermal simulation / lab measured thetaJA is supplied.
      effThetaJA = Number(thetaJA.toFixed(2));
    }
  }

  // Build 4×3 thermal matrix (25/40/60/85°C × 0%/50%/100% load) when thermal resistance is available
  const matrix = [];
  const noLoadW = lossBreakdown?.quiescentW ?? 0.03;
  if (fullLoadPowerW != null && effThetaJA != null && fullLoadPowerW >= 0) {
    for (const ta of AMBIENT_GRID_C) {
      const effTa = ta + enclosureDeltaC;
      const row = { ambientC: ta, effectiveLocalAmbientC: effTa, cases: {} };
      for (const lf of LOAD_FACTORS) {
        const pW = lf.factor === 0
          ? noLoadW
          : Number((noLoadW + fullLoadPowerW * Math.pow(lf.factor, 1.35)).toFixed(3));
        const tjC = Number((effTa + pW * effThetaJA).toFixed(1));
        const verdict = tjC > 125 ? 'CRITICAL' : tjC > 105 ? 'WARNING' : 'OK';
        row.cases[lf.label] = { powerW: pW, tjC, verdict };
      }
      matrix.push(row);
    }
  }

  function add(id, status, title, measured, threshold, affected, advice, source, basis, provenance) {
    findings.push({
      id,
      category: '多工况热安全矩阵',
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

  // ---- THM-S01: Multi-Ambient / Multi-Load Thermal Matrix ----
  if (!matrix.length || missingThermalParams.length > 0) {
    // Check if we can STILL detect catastrophic thermal failure even when heatsinkSource is missing
    const tjAtTarget = (effThetaJA != null && fullLoadPowerW != null)
      ? Number((taTargetC + enclosureDeltaC + fullLoadPowerW * effThetaJA).toFixed(1))
      : null;
    if (tjAtTarget != null && tjAtTarget > 120) {
      add(
        'THM-S01', 'CRITICAL',
        `目标环温 ${taTargetC}°C 满载估算结温 ${tjAtTarget}°C 严重超限（且缺失热模型来源：${missingThermalParams.join(', ')}）`,
        `功耗=${fullLoadPowerW.toFixed(2)}W，热阻=${effThetaJA}°C/W，机箱温升=+${enclosureDeltaC}°C → Tj=${tjAtTarget}°C`,
        `目标环温 ${taTargetC}°C 满载 Tj ≤ 100°C (CRITICAL > 120°C)`,
        [targetRef],
        '立即升级散热方案、降低功耗损耗并补齐经手册/实测验证的热阻参数',
        '热计算(最恶劣边界)',
        `θJA=${thetaJA ?? 'N/A'}, θJC=${thetaJC ?? 'N/A'}, θJB=${thetaJB ?? 'N/A'}, Rcs=${rcs ?? 'N/A'}, θSA=${thetaSA ?? 'N/A'}`,
        'model_assumption'
      );
    } else {
      add(
        'THM-S01', 'UNKNOWN',
        '热阻模型或外置散热器数据来源不完整，无法建立可靠热安全矩阵（禁止放行）',
        `缺失：${missingThermalParams.join('；')}（不使用未经验证的默认热阻或固定铜皮折扣）`,
        '须提供器件手册 θJA 或完整 θJC+Rcs+θSA 及散热器来源',
        [targetRef],
        '从器件与散热器手册补齐真实热阻参数（禁止依赖固定经验折扣）后再重审',
        '热参数缺失',
        `θJA=${thetaJA ?? '缺失'}, θJC=${thetaJC ?? '缺失'}, θJB=${thetaJB ?? '缺失'}, Rcs=${rcs ?? '缺失'}, θSA=${thetaSA ?? '缺失'}`,
        'missing'
      );
    }
  } else {
    const tjAtTargetFull = Number((taTargetC + enclosureDeltaC + fullLoadPowerW * effThetaJA).toFixed(1));
    const tjAt60Full = matrix.find((r) => r.ambientC === 60).cases['满载(100%)'].tjC;
    const tjAt85Full = matrix.find((r) => r.ambientC === 85).cases['满载(100%)'].tjC;
    const tjAt25Full = matrix.find((r) => r.ambientC === 25).cases['满载(100%)'].tjC;

    let status;
    let title;
    if (tjAtTargetFull > 120) {
      status = 'CRITICAL';
      title = `目标环温 ${taTargetC}°C 满载估算结温超限（含机箱温升 +${enclosureDeltaC}°C，热失效风险）`;
    } else if (assumesExternalHeatsink && !safetyProfile.heatsinkInBom) {
      status = 'WARNING';
      title = '热矩阵依赖未入 BOM 的外置散热器（CONDITIONAL，须装机热像仪实测）';
    } else if (tjAtTargetFull > 100 || tjAt85Full > 125) {
      status = 'WARNING';
      title = '高温/密闭工况满载热裕量偏紧（CONDITIONAL，须高温满载实测确认）';
    } else if (!enclosureKnown) {
      status = 'WARNING';
      title = '缺少外壳与风道边界条件，热矩阵仅为敞开基准条件估算（CONDITIONAL）';
    } else {
      status = 'PASS';
      title = '多工况热安全矩阵（未施加未经验证的铜皮折扣）结温受控';
    }

    add(
      'THM-S01', status, title,
      `最恶劣输入(${worstVinLabel}) 满载功耗=${fullLoadPowerW.toFixed(2)}W，热阻=${effThetaJA}°C/W（机箱温升+${enclosureDeltaC}°C）→ Tj@25°C=${tjAt25Full}°C / @${taTargetC}°C=${tjAtTargetFull}°C / @60°C=${tjAt60Full}°C / @85°C=${tjAt85Full}°C`,
      `目标环温 ${taTargetC}°C 满载 Tj ≤ 100°C (CRITICAL > 120°C)，85°C 满载 ≤ 125°C`,
      [targetRef],
      status === 'PASS' ? '热矩阵基于器件手册热阻（未施加固定铜皮折扣）；最终仍须首板装机热像仪实测确认' : '优化散热路径/散热器或改善机箱风道，并执行稳态温升实测',
      assumesExternalHeatsink ? `手册热阻(${heatsinkSource})` : `手册热阻(${thetaSource})`,
      `θJA=${thetaJA ?? 'N/A'}, θJC=${thetaJC ?? 'N/A'}, θJB=${thetaJB ?? 'N/A'}, Rcs=${rcs ?? 'N/A'}, θSA=${thetaSA ?? 'N/A'}, 铜厚=${copperOz}oz/${layers}L(仅作参考不打折)`,
      thetaSource === 'measured' ? 'measured' : 'datasheet'
    );
  }

  // ---- THM-S02: Enclosure & Actual Cooling Boundary Gate ----
  if (!enclosureKnown) {
    add(
      'THM-S02', 'UNKNOWN',
      '缺少外壳形态（enclosureType）或风道（airflow）真实散热边界，禁止放行',
      `enclosureType=${enclosure ?? '缺失'}，airflow=${airflow ?? '缺失'}`,
      '必须明确外壳类型（open_bench / vented / sealed）与风道（natural / forced）',
      [targetRef],
      '补充实际整机外壳与散热条件（密闭外壳须计入箱内温升，禁止按理想敞开桌面假设放行）',
      '热边界缺失',
      '外壳与风道边界条件核验',
      'missing'
    );
  } else if (enclosure === 'sealed' && airflow === 'natural' && fullLoadPowerW != null && fullLoadPowerW >= 5.0 && !safetyProfile.sealedThermalVerified) {
    add(
      'THM-S02', 'CRITICAL',
      '密闭自然对流外壳承载高功耗发热（≥5W）且无热仿真/实测验证，存在箱内热积聚失控风险',
      `enclosure=sealed, airflow=natural, 单管/单IC功耗=${fullLoadPowerW.toFixed(2)}W`,
      '密闭自然对流高功耗设计必须提供热仿真或温升实测验证',
      [targetRef],
      '改用导热外壳贴壁散热、增加通风孔/强制风冷，或补齐密闭温升实测数据',
      '热边界审查',
      '高功耗密闭机箱热积聚拦截规则',
      'user_input'
    );
  } else {
    add(
      'THM-S02', 'PASS',
      '外壳形态与风道散热边界条件已明确声明并纳入热矩阵',
      `enclosureType=${enclosure}, airflow=${airflow}, 箱内温升修正=+${enclosureDeltaC}°C`,
      '热边界条件完整',
      [],
      '在最终装配机箱内完成满载稳态温升测试确认',
      '用户输入(热边界)',
      '外壳与风道边界条件核验',
      'user_input'
    );
  }

  return {
    matrix,
    worstVinLabel,
    lossBreakdown,
    thermalResistances: { thetaJA, thetaJC, thetaJB, rcs, thetaSA, source: thetaSource, heatsinkSource },
    effThetaJA,
    assumesExternalHeatsink,
    findings,
  };
}

module.exports = { AMBIENT_GRID_C, LOAD_FACTORS, runThermalMatrixSafetyChecks };
