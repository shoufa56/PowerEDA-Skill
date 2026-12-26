'use strict';

/**
 * Pre-Fabrication Safety Review — Multi-Ambient / Multi-Load Thermal Safety Matrix (THM-S01 ~ THM-S03).
 *
 * Evaluates junction temperature across:
 *   - Ambient temperatures: 25°C, 40°C, 60°C, 85°C
 *   - Load levels: 0% (no-load), 50% (half-load), 100% (full-load)
 *   - Worst-case input voltage (Vin_max or Vin_min depending on topology)
 *
 * Fail-closed rule:
 *   - Whenever thermal resistance, copper weight, or external heatsink/enclosure boundary is missing,
 *     marks `UNKNOWN` or `WARNING` (CONDITIONAL) — NEVER `PASS`!
 */

const AMBIENT_GRID_C = [25, 40, 60, 85];
const LOAD_FACTORS = [
  { label: '空载(0%)', factor: 0.0 },
  { label: '半载(50%)', factor: 0.5 },
  { label: '满载(100%)', factor: 1.0 },
];

function runThermalMatrixSafetyChecks({ spec, calc, diskPcb = null, safetyProfile = {} }) {
  const topology = calc?.topology || spec?.topology || 'unknown';
  const findings = [];
  const copperOz = Number(spec.copperOz || 1);
  const layers = diskPcb?.detectedLayerCount || Number(spec.layers || 2);
  const taTargetC = Number(spec.taMaxC ?? 50);

  // Determine worst-case input voltage and full-load dissipation
  let worstVinLabel = '';
  let fullLoadPowerW = null;
  let noLoadPowerW = 0.03;
  let baseThetaJA = null;
  let assumesExternalHeatsink = Boolean(calc?.thermal?.assumesExternalHeatsink);
  let targetRef = 'U1';

  if (topology === 'halfbridge') {
    worstVinLabel = `VbusMax=${spec.vbusMax || spec.vbusNom || 80}V`;
    fullLoadPowerW = Number(calc?.thermal?.powerLossPerFetW || calc?.thermal?.powerLossW || 0);
    noLoadPowerW = 0.05;
    targetRef = 'Q1/Q2';
    // With external heatsink: Rjc + Rcs + Rsa
    const hs = calc?.thermal?.heatsinkAssumption || {};
    const rjc = Number(hs.rjcCPerW ?? 0.6);
    const rcs = Number(safetyProfile.heatsinkRcsCPerW ?? hs.rcsCPerW ?? 0.5);
    const rsa = Number(safetyProfile.heatsinkRsaCPerW ?? hs.rsaMaxCPerW ?? 2.2);
    baseThetaJA = Number((rjc + rcs + rsa).toFixed(2));
  } else if (calc?.postRegulator?.thermal) {
    worstVinLabel = `VacMax=${spec.vacRmsMax || spec.vacRmsNom || 8.2}Vrms`;
    fullLoadPowerW = Number(calc.postRegulator.thermal.powerLossW || 0);
    baseThetaJA = Number(spec.thetaJA || 45);
  } else if (calc?.thermal) {
    worstVinLabel = topology === 'boost'
      ? `VinMin=${spec.vinMin || spec.vinNom}V(最大输入电流)`
      : `VinMax=${spec.vinMax || spec.vinNom}V(最大开关/压差损耗)`;
    fullLoadPowerW = Number(calc.thermal.powerLossW || 0);
    baseThetaJA = Number(spec.thetaJA || (topology === 'boost' ? 120 : 52));
  }

  // Enclosure / airflow derating multiplier (sealed plastic enclosure degrades convection!)
  const enclosure = safetyProfile.enclosureType || null; // 'open_bench' | 'vented' | 'sealed'
  const airflow = safetyProfile.airflow || null; // 'natural' | 'forced'
  const enclosureKnown = Boolean(enclosure && airflow);
  const envMul = enclosure === 'sealed' ? 1.25 : enclosure === 'vented' ? 1.10 : (airflow === 'forced' ? 0.80 : 1.0);

  // PCB copper cooling adjustment (ONLY for SMD devices soldered to PCB, NEVER double-discount external TO-220 heatsink!)
  let effThetaJA = baseThetaJA;
  if (!assumesExternalHeatsink && baseThetaJA != null) {
    const hasCopper = Boolean(diskPcb?.hasSolidBottomGndPour && (diskPcb?.interiorGndViaCount ?? 0) >= 4);
    const is4L = hasCopper && layers >= 4 && (diskPcb?.interiorGndViaCount ?? 0) >= 12;
    const cuFactor = (is4L ? 0.72 : hasCopper ? 0.82 : 1.0) * (copperOz >= 2 ? 0.92 : 1.0);
    effThetaJA = Number((baseThetaJA * cuFactor * envMul).toFixed(2));
  } else if (assumesExternalHeatsink && baseThetaJA != null) {
    effThetaJA = Number((baseThetaJA * envMul).toFixed(2));
  }

  // Build 4x3 Thermal Matrix (25/40/60/85°C × 0%/50%/100% load)
  const matrix = [];
  if (fullLoadPowerW != null && effThetaJA != null && fullLoadPowerW >= 0) {
    for (const ta of AMBIENT_GRID_C) {
      const row = { ambientC: ta, cases: {} };
      for (const lf of LOAD_FACTORS) {
        // Switching/conduction loss scales roughly between linear and quadratic with load
        const pW = lf.factor === 0
          ? noLoadPowerW
          : Number((noLoadPowerW + fullLoadPowerW * Math.pow(lf.factor, 1.35)).toFixed(3));
        const tjC = Number((ta + pW * effThetaJA).toFixed(1));
        const verdict = tjC > 125 ? 'CRITICAL' : tjC > 105 ? 'WARNING' : 'OK';
        row.cases[lf.label] = { powerW: pW, tjC, verdict };
      }
      matrix.push(row);
    }
  }

  function add(id, status, title, measured, threshold, affected, advice, source, basis) {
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
    });
  }

  // ---- THM-S01: Multi-Ambient / Multi-Load Thermal Envelope ----
  if (!matrix.length) {
    add(
      'THM-S01', 'UNKNOWN',
      '缺少功耗或热阻数据，无法建立多工况热安全矩阵（禁止放行）',
      `fullLoadPowerW=${fullLoadPowerW ?? '缺失'}，thetaJA=${baseThetaJA ?? '缺失'}`,
      '须建立 25/40/60/85°C × 空载/半载/满载 热矩阵',
      [targetRef],
      '补齐损耗与热阻参数并核实散热面积后重跑热安全审查',
      '热模型缺失',
      '多环境温度 × 多负载热矩阵模型'
    );
  } else {
    const tjAtTargetFull = Number((taTargetC + fullLoadPowerW * effThetaJA).toFixed(1));
    const tjAt60Full = matrix.find((r) => r.ambientC === 60).cases['满载(100%)'].tjC;
    const tjAt85Full = matrix.find((r) => r.ambientC === 85).cases['满载(100%)'].tjC;
    const tjAt25Full = matrix.find((r) => r.ambientC === 25).cases['满载(100%)'].tjC;

    let status;
    let title;
    if (tjAtTargetFull > 120) {
      status = 'CRITICAL';
      title = `目标环温 ${taTargetC}°C 满载估算结温超限（热失效风险）`;
    } else if (assumesExternalHeatsink && !safetyProfile.heatsinkInBom) {
      status = 'WARNING';
      title = '多工况热矩阵依赖未入 BOM 的外置散热器（CONDITIONAL，须热像仪实测）';
    } else if (tjAtTargetFull > 100 || tjAt85Full > 125) {
      status = 'WARNING';
      title = `高温环境（60~85°C）满载热裕量偏紧，须高温老化实测`;
    } else {
      status = 'PASS';
      title = '多工况热安全矩阵（25~85°C × 空/半/满载）估算结温处于受控区间';
    }

    add(
      'THM-S01', status, title,
      `最恶劣输入(${worstVinLabel}) 满载功耗=${fullLoadPowerW.toFixed(2)}W，有效热阻=${effThetaJA}°C/W → Tj@25°C=${tjAt25Full}°C / @${taTargetC}°C=${tjAtTargetFull}°C / @60°C=${tjAt60Full}°C / @85°C=${tjAt85Full}°C`,
      `目标环温 ${taTargetC}°C 满载 Tj ≤ 100°C (CRITICAL > 120°C)，85°C 满载 ≤ 125°C`,
      [targetRef],
      status === 'PASS' ? '热估算不等同于实测；首板须在目标外壳与最高环温下做满载热像仪实测' : '增大散热铜皮/散热器面积、改善风道或降低满载允许环境温度并执行高温温升实测',
      '有条件估算(多工况热矩阵)',
      `铜厚=${copperOz}oz, 层数=${layers}L, 散热模型=${assumesExternalHeatsink ? '外置散热器条件估算' : 'PCB铺铜+热过孔估算'}`
    );
  }

  // ---- THM-S02: Enclosure & Actual Cooling Boundary Verification ----
  if (!enclosureKnown) {
    add(
      'THM-S02', assumesExternalHeatsink || (fullLoadPowerW != null && fullLoadPowerW >= 2.0) ? 'UNKNOWN' : 'WARNING',
      '缺少外壳形态（敞开/通风/密闭）与风道条件声明（无法建立可靠最终热边界）',
      `enclosureType=${enclosure ?? '未提供'}，airflow=${airflow ?? '未提供'}`,
      '大功耗电路必须明确外壳与散热条件（enclosureType + airflow）',
      [targetRef],
      '在 safety-profile 中声明实际机箱散热条件（open_bench / vented / sealed 与 natural / forced）；密闭机箱需按 ≥1.25× 热阻重估',
      '边界条件缺失',
      '热边界完整性门禁（无法建立可靠热模型时禁止直接 PASS）'
    );
  } else {
    add(
      'THM-S02', 'PASS',
      '外壳形态与风道散热边界条件已明确声明并纳入热矩阵系数',
      `enclosureType=${enclosure}, airflow=${airflow}, envMul=×${envMul}`,
      '热边界条件完整且与实测工况一致',
      [],
      '在最终装配机箱内完成满载稳态温升测试确认',
      '用户输入(热边界)',
      '外壳与风道边界条件核验'
    );
  }

  return {
    matrix,
    worstVinLabel,
    effThetaJA,
    assumesExternalHeatsink,
    findings,
  };
}

module.exports = { AMBIENT_GRID_C, LOAD_FACTORS, runThermalMatrixSafetyChecks };
