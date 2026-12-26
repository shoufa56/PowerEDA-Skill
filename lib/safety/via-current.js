'use strict';

/**
 * Pre-Fabrication Safety Review — High-Current & Via Ampacity Safety (VIA-01 ~ VIA-04).
 *
 * Covers:
 *  - VIA-01: Single via current capacity (drill diameter, barrel copper wall thickness, ΔT)
 *  - VIA-02: Parallel via current sharing & power-net via bottleneck analysis
 *  - VIA-03: Via copper wall plating thickness & drill diameter manufacturability
 *  - VIA-04: Power copper current density (A/mm²) correlated with copper weight, ΔT & ambient temp
 */

const MIL_TO_MM = 0.0254;
const UM_TO_MIL = 1 / 25.4;

/**
 * Estimate single plated through-hole via ampacity (A) using copper barrel cross-sectional area
 * and IPC-2221/2152 thermal rise scaling: I = 0.048 * ΔT^0.44 * A_sqmil^0.725.
 */
function calcSingleViaAmpacityA(drillMil = 12, platingUm = 20, deltaTC = 20) {
  if (!(drillMil > 0) || !(platingUm > 0) || !(deltaTC > 0)) return 0;
  const wallMil = platingUm * UM_TO_MIL;
  const effDiaMil = Math.max(1, drillMil - wallMil);
  const areaSqMil = Math.PI * effDiaMil * wallMil;
  const iA = 0.048 * Math.pow(deltaTC, 0.44) * Math.pow(areaSqMil, 0.725);
  return {
    drillMil,
    drillMm: Number((drillMil * MIL_TO_MM).toFixed(3)),
    platingUm,
    areaSqMil: Number(areaSqMil.toFixed(2)),
    areaMm2: Number((areaSqMil * MIL_TO_MM * MIL_TO_MM).toFixed(5)),
    ampacityA: Number(iA.toFixed(2)),
  };
}

function runViaCurrentSafetyChecks({ spec, calc, diskPcb = null, safetyProfile = {} }) {
  const topology = calc?.topology || spec?.topology || 'unknown';
  const findings = [];
  const iout = Number(spec.iout || 1);
  const copperOz = Number(spec.copperOz || 1);
  const taMaxC = Number(spec.taMaxC ?? 50);
  const maxCopperTempC = 105;
  const allowedDeltaTC = Math.max(10, Math.min(25, maxCopperTempC - taMaxC - 25));

  const drillMil = Number(safetyProfile.viaDrillMil ?? 12);
  const platingUm = safetyProfile.viaPlatingUm != null ? Number(safetyProfile.viaPlatingUm) : null;
  const effPlatingUm = platingUm ?? 20; // standard JLCEDA/JLCPCB >=20um hole copper
  const singleVia = calcSingleViaAmpacityA(drillMil, effPlatingUm, allowedDeltaTC);

  function add(id, status, title, measured, threshold, affected, advice, source, basis) {
    findings.push({
      id,
      category: '大电流与过孔安全',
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

  // ---- VIA-01: Single Via Current Capacity ----
  if (iout >= 10 && platingUm == null) {
    add(
      'VIA-01', 'UNKNOWN',
      '大电流板未明确声明过孔孔壁镀铜厚度（viaPlatingUm），禁止放行',
      `按标准 20μm 估算单过孔(${singleVia.drillMm}mm)载流≈${singleVia.ampacityA}A (@ΔT=${allowedDeltaTC}°C)，但未提供板厂孔铜规格`,
      '大电流板（≥10A）须明确板厂孔壁铜厚（建议 ≥ 20~25μm）',
      ['VIAS'],
      '在 safety-profile 中填写板厂实际孔铜规格 viaPlatingUm（如 20 或 25）并在制版备注中注明',
      '规格缺失',
      '过孔孔壁截面积 A = π·(D-t)·t 与 IPC-2221 温升载流模型'
    );
  } else {
    const status = singleVia.ampacityA < 0.8 ? 'WARNING' : 'PASS';
    add(
      'VIA-01', status,
      status === 'PASS' ? '单过孔几何与载流能力基线已量化' : '单过孔载流能力偏低（孔径或孔铜偏小）',
      `孔径=${singleVia.drillMm}mm (${drillMil}mil)，孔铜=${effPlatingUm}μm${platingUm == null ? '(默认20μm)' : ''}，ΔT=${allowedDeltaTC}°C → 单孔≈${singleVia.ampacityA}A`,
      '单功率过孔建议 ≥ 0.30mm 孔径、≥ 20μm 孔铜（载流 ≥ 1.0A/孔）',
      [],
      '大电流换层严禁依赖单颗过孔，必须采用过孔阵列并考虑 0.85 并联不均流系数',
      platingUm != null ? '用户输入+物理计算' : '物理计算(20μm默认)',
      '单过孔截面积与 IPC 温升载流公式'
    );
  }

  // ---- VIA-02: Parallel Via Current Sharing & Bottleneck Check ----
  const viaMap = diskPcb?.viaCountByNet || null;
  if (!viaMap) {
    add(
      'VIA-02', iout >= 5 ? 'UNKNOWN' : 'WARNING',
      '缺少 .epcb2 各网络实际过孔统计，无法验证并联过孔分流裕量',
      'viaCountByNet=缺失',
      '主功率网络并联过孔总载流（含 0.85 均流系数）满足跨层分流需求',
      [],
      '提供真实 .eprj3/.epcb2 文件以统计各功率网络实际过孔数量',
      '实测数据缺失',
      '并联过孔 0.85 均流降额模型'
    );
  } else {
    const gndVias = (viaMap.GND || 0) + (viaMap.PGND || 0);
    const reqGndVias = Math.max(4, Math.ceil((iout / Math.max(0.5, singleVia.ampacityA * 0.85)) * 0.6));
    const bottlenecks = [];
    if (gndVias < reqGndVias) {
      bottlenecks.push(`GND/PGND 过孔=${gndVias} < 建议 ${reqGndVias} 个`);
    }
    if (topology === 'halfbridge') {
      for (const net of ['VBUS', 'SW', 'Q2_S']) {
        const cnt = viaMap[net] || 0;
        const viaShareA = Number((cnt * singleVia.ampacityA * 0.85).toFixed(1));
        if (cnt < 4) bottlenecks.push(`${net} 跨层过孔仅 ${cnt} 个 (≈${viaShareA}A，须与通孔引脚协同分流)`);
      }
    }
    const status = gndVias < Math.max(2, Math.floor(reqGndVias * 0.5)) ? 'CRITICAL'
      : bottlenecks.length ? 'WARNING' : 'PASS';
    add(
      'VIA-02', status,
      status === 'PASS' ? '并联过孔分流与跨层回流数量充足' : '存在大电流网络跨层过孔数量偏紧或瓶颈',
      `GND/PGND 过孔=${gndVias}（单孔≈${singleVia.ampacityA}A×0.85 均流）${topology === 'halfbridge' ? `；VBUS=${viaMap.VBUS || 0}, SW=${viaMap.SW || 0}, Q2_S=${viaMap.Q2_S || 0}` : ''}`,
      `GND/PGND ≥ ${reqGndVias} 孔；大电流多层功率网每网 ≥ 5 孔（配合通孔引脚分流）`,
      bottlenecks,
      bottlenecks.length ? bottlenecks.join('；') : '并联过孔分流裕量满足当前工况',
      '实测(.epcb2)+物理计算',
      '并联过孔 0.85 均流降额分析'
    );
  }

  // ---- VIA-03: Via Copper Wall Thickness & Drill Diameter Check ----
  const minDrillMm = 0.25;
  const minPlatingUm = 18;
  const drillMm = singleVia.drillMm;
  const via03Status = drillMm < 0.20 || (platingUm != null && platingUm < 15) ? 'CRITICAL'
    : drillMm < minDrillMm || (platingUm != null && platingUm < minPlatingUm) ? 'WARNING' : 'PASS';
  add(
    'VIA-03', via03Status,
    via03Status === 'PASS' ? '过孔孔径与孔壁镀铜厚度符合常规制造与载流要求' : '过孔孔径过小或孔壁镀铜厚度不足（孔壁裂纹/发热风险）',
    `孔径=${drillMm}mm，孔壁铜厚=${effPlatingUm}μm`,
    `功率/散热过孔孔径 ≥ ${minDrillMm}mm，孔壁铜厚 ≥ ${minPlatingUm}μm (推荐 20~25μm)`,
    [],
    via03Status === 'PASS' ? '下单时确认板厂按 IPC-A-600 Class 2（平均孔铜 ≥ 20μm）生产' : '增大功率过孔孔径至 ≥ 0.30mm 并要求板厂保证 ≥ 20μm 孔铜',
    platingUm != null ? '用户输入(工艺)' : '默认工艺基线',
    '过孔机械可靠性与孔铜工艺检查'
  );

  // ---- VIA-04: Power Copper Current Density (A/mm²) vs Copper Weight, ΔT & Ta ----
  const thicknessMm = copperOz * 0.035;
  const trunkWidths = diskPcb?.trunkMinWidthByNet || {};
  const mainNet = topology === 'halfbridge' ? 'VBUS' : (trunkWidths.VOUT ? 'VOUT' : (trunkWidths.VIN ? 'VIN' : null));
  const widthMil = mainNet ? trunkWidths[mainNet] : null;
  const pourInfo = mainNet ? diskPcb?.pourSummaryByNet?.[mainNet] : null;

  if (widthMil == null && !pourInfo) {
    add('VIA-04', 'WARNING', '缺少实测功率干线宽度/铺铜宽度，无法量化铜箔电流密度', '无 .epcb2 铜宽数据', '常规 1~2oz 铜箔电流密度建议 ≤ 35~50 A/mm²（结合环温降额）', [], '提供真实 .epcb2 复核主功率路径电流密度与瓶颈', '实测数据缺失', '电流密度 J = I / (W · t)');
  } else {
    // Effective parallel copper width (sum of pour short dimensions when multi-layer pour carries the bulk current)
    const pourSumMil = pourInfo?.regions?.length
      ? pourInfo.regions.reduce((s, r) => s + (r.shortDimMil || 0), 0)
      : 0;
    const effWidthMil = Math.max(Number(widthMil || 0), pourSumMil);
    const effAreaMm2 = effWidthMil * MIL_TO_MM * thicknessMm;
    const jApmm2 = effAreaMm2 > 0 ? Number((iout / effAreaMm2).toFixed(1)) : Infinity;
    const maxJ = taMaxC >= 70 ? 35 : 50;
    const status = jApmm2 > maxJ * 1.4 ? 'CRITICAL' : jApmm2 > maxJ ? 'WARNING' : 'PASS';
    add(
      'VIA-04', status,
      status === 'PASS' ? '主功率路径铜箔电流密度与环境温度降额匹配' : '主功率路径铜箔电流密度偏高（局部过热瓶颈风险）',
      `${mainNet} 等效铜宽=${effWidthMil.toFixed(0)}mil (${copperOz}oz, ${thicknessMm.toFixed(3)}mm) → 截面积=${effAreaMm2.toFixed(3)}mm²，电流密度 J=${jApmm2} A/mm² @ Ta=${taMaxC}°C`,
      `J ≤ ${maxJ} A/mm²（Ta=${taMaxC}°C, ΔT≤${allowedDeltaTC}°C）`,
      status === 'PASS' ? [] : [mainNet],
      status === 'PASS' ? '铜箔截面积充足，满载时注意排查焊盘颈缩处温升' : '加宽功率铜皮、升级 2oz 铜厚或在顶层开窗加锡降低电流密度',
      '实测(.epcb2)+物理计算',
      '铜厚 × 温升 × 环温关联电流密度模型'
    );
  }

  return { singleVia, findings };
}

module.exports = { calcSingleViaAmpacityA, runViaCurrentSafetyChecks };
