'use strict';

/**
 * Pre-Fabrication Safety Review — High-Current & Via Ampacity Safety (VIA-01 ~ VIA-04).
 *
 * v0.8.0 Hardening:
 *  - Documents theoretical basis & scope (IPC-2152 / IPC-2221A barrel cross-section approximation).
 *  - Distinguishes via structures (through_hole / blind / buried / microvia) & finishes.
 *  - Requires real drill diameter and hole copper plating thickness (no unconditional PASS on defaults).
 *  - Evaluates per-net current demand, parallel current imbalance + thermal coupling derating,
 *    AND local single-via bottleneck overload (catches abundant total vias with 1 overloaded local via!).
 *  - Forbids using copper pour bounding-box (`pour.shortDimMil`) as effective copper cross-sectional area.
 */

const MIL_TO_MM = 0.0254;
const UM_TO_MIL = 1 / 25.4;

const VIA_FORMULA_SCOPE =
  '理论依据：基于过孔孔壁圆环截面积 A = π·(D_drill − t_cu)·t_cu 与 IPC-2221A 外层经验温升拟合 I = 0.048·ΔT^0.44·A^0.725（工程下限参考）；' +
  '适用边界：适用于 FR-4 静止空气中孤立通孔，未计入相邻热源耦合与焊锡填孔增益，并联集群必须叠加不均流与热耦合降额系数。';

function isPos(v) {
  return v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;
}

/**
 * Estimate single plated through-hole via ampacity (A) using copper barrel cross-sectional area.
 */
function calcSingleViaAmpacityA(drillMil = 12, platingUm = 20, deltaTC = 20, structure = 'through_hole') {
  if (!(drillMil > 0) || !(platingUm > 0) || !(deltaTC > 0)) return 0;
  const wallMil = platingUm * UM_TO_MIL;
  const effDiaMil = Math.max(1, drillMil - wallMil);
  const areaSqMil = Math.PI * effDiaMil * wallMil;
  // Microvias / blind vias carry higher thermal resistance to internal copper planes
  const structureFactor = structure === 'microvia' ? 0.65 : (structure === 'blind' || structure === 'buried') ? 0.80 : 1.0;
  const iA = 0.048 * Math.pow(deltaTC, 0.44) * Math.pow(areaSqMil, 0.725) * structureFactor;
  return {
    structure,
    structureFactor,
    drillMil,
    drillMm: Number((drillMil * MIL_TO_MM).toFixed(3)),
    platingUm,
    areaSqMil: Number(areaSqMil.toFixed(2)),
    areaMm2: Number((areaSqMil * MIL_TO_MM * MIL_TO_MM).toFixed(5)),
    ampacityA: Number(iA.toFixed(2)),
    formulaScope: VIA_FORMULA_SCOPE,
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

  const viaStructure = safetyProfile.viaStructure || 'through_hole';
  const viaFinish = safetyProfile.viaFinish || 'open';
  const drillMil = isPos(safetyProfile.viaDrillMil)
    ? Number(safetyProfile.viaDrillMil)
    : (isPos(diskPcb?.viaDrillMinMil) ? Number(diskPcb.viaDrillMinMil) : null);
  const platingUm = isPos(safetyProfile.viaPlatingUm) ? Number(safetyProfile.viaPlatingUm) : null;

  const effDrillMil = drillMil ?? 12;
  const effPlatingUm = platingUm ?? 20;
  const singleVia = calcSingleViaAmpacityA(effDrillMil, effPlatingUm, allowedDeltaTC, viaStructure);
  // Parallel derating: 0.85 current imbalance × 0.85 thermal coupling = 0.7225 (dense clusters: 0.65)
  const thermalCouplingFactor = safetyProfile.viaClusterDense ? 0.65 : 0.72;
  const effParallelPerViaA = Number((singleVia.ampacityA * thermalCouplingFactor).toFixed(2));

  function add(id, status, title, measured, threshold, affected, advice, source, basis, provenance) {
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
      provenance,
    });
  }

  // ---- VIA-01: Single Via Current Capacity (no unconditional PASS if drill or plating missing) ----
  if (drillMil == null || platingUm == null) {
    add(
      'VIA-01', 'UNKNOWN',
      '缺少真实过孔孔径 (viaDrillMil) 或板厂孔壁铜厚 (viaPlatingUm)，禁止无条件放行',
      `viaDrillMil=${drillMil ?? '缺失'}，viaPlatingUm=${platingUm ?? '缺失'}，结构=${viaStructure}/${viaFinish}（按假设 ${effDrillMil}mil/${effPlatingUm}μm 仅参考≈${singleVia.ampacityA}A）`,
      '须提供真实过孔孔径与板厂孔壁镀铜厚度（建议 ≥ 0.30mm / ≥ 20μm）',
      ['VIAS'],
      '在 safety-profile 中显式提供 viaDrillMil 与板厂实测/承诺孔铜 viaPlatingUm（如 20 或 25μm）',
      '实测/工艺参数缺失',
      VIA_FORMULA_SCOPE,
      'missing'
    );
  } else {
    const status = singleVia.ampacityA < 0.8 ? 'WARNING' : 'PASS';
    add(
      'VIA-01', status,
      status === 'PASS' ? '单过孔真实几何、结构类型与载流能力基线已量化' : '单过孔载流能力偏低（孔径、孔铜或结构类型受限）',
      `结构=${viaStructure}(×${singleVia.structureFactor})/${viaFinish}，孔径=${singleVia.drillMm}mm (${drillMil}mil)，孔铜=${platingUm}μm，ΔT=${allowedDeltaTC}°C → 单孔≈${singleVia.ampacityA}A（并联有效≈${effParallelPerViaA}A/孔）`,
      '单功率过孔建议通孔 ≥ 0.30mm、孔铜 ≥ 20μm（单孔载流 ≥ 1.0A）',
      [],
      '大电流换层严禁依赖单颗过孔，必须采用过孔阵列并叠加不均流与热耦合降额系数',
      '用户输入(工艺)+物理计算',
      VIA_FORMULA_SCOPE,
      'user_input'
    );
  }

  // ---- VIA-02: Per-Net Parallel Via Sharing, Thermal Coupling & Local Single-Via Overload ----
  const viaMap = diskPcb?.viaCountByNet || null;
  const localGroups = Array.isArray(safetyProfile.localViaGroups)
    ? safetyProfile.localViaGroups
    : (Array.isArray(diskPcb?.localViaBottlenecks) ? diskPcb.localViaBottlenecks : []);

  if (!viaMap && !localGroups.length) {
    add(
      'VIA-02', 'UNKNOWN',
      '缺少 .epcb2 各网络实际过孔统计，无法验证并联分流与局部单孔过载',
      'viaCountByNet=缺失',
      '各功率网络并联过孔总载流（含不均流×热耦合降额）与局部单点过孔均满足载流需求',
      [],
      '提供真实 .eprj3/.epcb2 文件以统计各功率网络实际过孔数量与局部分布',
      '实测数据缺失',
      `并联过孔不均流×热耦合降额模型 (系数=${thermalCouplingFactor})`,
      'missing'
    );
  } else {
    const criticals = [];
    const warnings = [];

    // 1. Check local single-via / local-cluster overload FIRST (catches Defect #5: plenty of total vias, 1 local via overloaded!)
    for (const grp of localGroups) {
      const cnt = Math.max(1, Number(grp.viaCount || 1));
      const locI = Number(grp.localCurrentA || 0);
      if (!(locI > 0)) continue;
      const capA = cnt === 1 ? singleVia.ampacityA : cnt * effParallelPerViaA;
      const util = locI / Math.max(0.1, capA);
      if (util > 1.0) {
        criticals.push(`局部过孔过载 ${grp.net}@${grp.location || '局部'}: ${cnt}孔承载 ${locI}A > 有效容量 ${capA.toFixed(2)}A (${(util * 100).toFixed(0)}%)`);
      } else if (util > 0.8) {
        warnings.push(`局部过孔裕量偏紧 ${grp.net}@${grp.location || '局部'}: ${cnt}孔承载 ${locI}A / ${capA.toFixed(2)}A (${(util * 100).toFixed(0)}%)`);
      }
    }

    // 2. Per-net aggregate demand check
    const gndVias = viaMap ? ((viaMap.GND || 0) + (viaMap.PGND || 0)) : null;
    const reqGndVias = Math.max(4, Math.ceil((iout / Math.max(0.4, effParallelPerViaA)) * 0.6));
    if (gndVias != null) {
      if (gndVias < Math.max(2, Math.floor(reqGndVias * 0.5))) {
        criticals.push(`GND/PGND 过孔=${gndVias} 远低于需求 ${reqGndVias} 个`);
      } else if (gndVias < reqGndVias) {
        warnings.push(`GND/PGND 过孔=${gndVias} < 建议 ${reqGndVias} 个`);
      }
    }
    if (viaMap && topology === 'halfbridge') {
      for (const net of ['VBUS', 'SW', 'Q2_S']) {
        const cnt = viaMap[net] || 0;
        const viaShareA = Number((cnt * effParallelPerViaA).toFixed(1));
        if (cnt < 4) warnings.push(`${net} 跨层过孔仅 ${cnt} 个 (≈${viaShareA}A，须与通孔引脚协同分流)`);
      }
    }

    const status = criticals.length ? 'CRITICAL' : (warnings.length ? 'WARNING' : 'PASS');
    const allNotes = [...criticals, ...warnings];
    add(
      'VIA-02', status,
      status === 'PASS' ? '各功率网络并联过孔分流与局部单孔载流均满足安全裕量'
        : status === 'CRITICAL' ? '检出功率过孔局部单孔过载或总载流严重不足'
          : '存在大电流网络跨层过孔数量偏紧或热耦合裕量不足',
      `GND/PGND=${gndVias ?? 'N/A'}孔（有效≈${effParallelPerViaA}A/孔，降额=${thermalCouplingFactor}）${localGroups.length ? `；局部核验 ${localGroups.length} 组` : ''}${allNotes.length ? `；异常：${allNotes.join('；')}` : ''}`,
      `GND/PGND ≥ ${reqGndVias} 孔且任意局部过孔电流利用率 ≤ 80%（含不均流与热耦合降额）`,
      allNotes,
      allNotes.length ? allNotes.join('；') : '并联过孔分流与局部载流裕量满足当前工况',
      '实测(.epcb2)+物理计算',
      `并联过孔不均流×热耦合降额 (${thermalCouplingFactor}) + 局部单孔过载识别`,
      'measured'
    );
  }

  // ---- VIA-03: Via Copper Wall Thickness & Drill Diameter Manufacturability ----
  const minDrillMm = 0.25;
  const minPlatingUm = 18;
  const drillMm = singleVia.drillMm;
  if (drillMil == null || platingUm == null) {
    add(
      'VIA-03', 'UNKNOWN',
      '未声明过孔孔径或孔壁铜厚，无法验证孔壁机械与热循环可靠性',
      `viaDrillMil=${drillMil ?? '缺失'}，viaPlatingUm=${platingUm ?? '缺失'}`,
      `功率/散热过孔孔径 ≥ ${minDrillMm}mm，孔壁铜厚 ≥ ${minPlatingUm}μm (推荐 20~25μm)`,
      [],
      '补齐 viaDrillMil 与 viaPlatingUm 并在制版说明中锁定 IPC-A-600 Class 2/3 孔铜要求',
      '工艺参数缺失',
      '过孔机械可靠性与孔铜工艺检查',
      'missing'
    );
  } else {
    const via03Status = drillMm < 0.20 || platingUm < 15 ? 'CRITICAL'
      : drillMm < minDrillMm || platingUm < minPlatingUm ? 'WARNING' : 'PASS';
    add(
      'VIA-03', via03Status,
      via03Status === 'PASS' ? '过孔孔径与孔壁镀铜厚度符合制造与载流可靠性要求' : '过孔孔径过小或孔壁镀铜厚度不足（孔壁裂纹/发热风险）',
      `孔径=${drillMm}mm，孔壁铜厚=${platingUm}μm，结构=${viaStructure}`,
      `功率/散热过孔孔径 ≥ ${minDrillMm}mm，孔壁铜厚 ≥ ${minPlatingUm}μm (推荐 20~25μm)`,
      [],
      via03Status === 'PASS' ? '下单时确认板厂按 IPC-A-600 Class 2（平均孔铜 ≥ 20μm）生产' : '增大功率过孔孔径至 ≥ 0.30mm 并要求板厂保证 ≥ 20μm 孔铜',
      '用户输入(工艺)',
      '过孔机械可靠性与孔铜工艺检查',
      'user_input'
    );
  }

  // ---- VIA-04: Power Copper Current Density (Forbids using Pour BBox as Effective Area!) ----
  const thicknessMm = copperOz * 0.035;
  const trunkWidths = diskPcb?.trunkMinWidthByNet || {};
  const mainNet = topology === 'halfbridge' ? 'VBUS' : (trunkWidths.VOUT ? 'VOUT' : (trunkWidths.VIN ? 'VIN' : null));
  const traceWidthMil = mainNet && isPos(trunkWidths[mainNet]) ? Number(trunkWidths[mainNet]) : null;
  const verifiedNeckMil = mainNet && isPos(safetyProfile.verifiedCopperNeckWidthMil?.[mainNet])
    ? Number(safetyProfile.verifiedCopperNeckWidthMil[mainNet])
    : (mainNet && isPos(diskPcb?.pourMinNeckWidthMil?.[mainNet]) ? Number(diskPcb.pourMinNeckWidthMil[mainNet]) : null);
  const pourInfo = mainNet ? diskPcb?.pourSummaryByNet?.[mainNet] : null;

  if (traceWidthMil == null && verifiedNeckMil == null) {
    add(
      'VIA-04', 'UNKNOWN',
      pourInfo
        ? '仅检测到铺铜外包框 (BBox) 而无实测最小颈缩铜宽，禁止用 BBox 代表有效截面积'
        : '缺少实测功率干线宽度/有效颈缩铜宽，无法量化铜箔电流密度',
      pourInfo
        ? `${mainNet} 仅有铺铜 BBox（禁止直接折算截面积），缺少 verifiedCopperNeckWidthMil 或实测干线宽`
        : '无 .epcb2 铜宽数据',
      '须基于实测走线宽或已核验的铺铜最窄颈缩宽计算电流密度 J ≤ 35~50 A/mm²',
      mainNet ? [mainNet] : [],
      '提供实测干线宽度或在 safety-profile 中填写经量测确认的铺铜最窄颈缩宽 verifiedCopperNeckWidthMil',
      '有效截面积数据缺失',
      '电流密度 J = I / (W_eff · t)（禁止用铺铜 BBox 替代有效截面积）',
      'missing'
    );
  } else {
    // Use ONLY real trace width or explicitly verified copper neck width — NEVER pour BBox!
    const effWidthMil = Math.max(Number(traceWidthMil || 0), Number(verifiedNeckMil || 0));
    const effAreaMm2 = effWidthMil * MIL_TO_MM * thicknessMm;
    const jApmm2 = effAreaMm2 > 0 ? Number((iout / effAreaMm2).toFixed(1)) : Infinity;
    const maxJ = taMaxC >= 70 ? 35 : 50;
    const status = jApmm2 > maxJ * 1.4 ? 'CRITICAL' : jApmm2 > maxJ ? 'WARNING' : 'PASS';
    const srcLabel = verifiedNeckMil != null && verifiedNeckMil >= (traceWidthMil || 0)
      ? '实测最窄颈缩铜宽'
      : '实测(.epcb2)干线铜宽';
    add(
      'VIA-04', status,
      status === 'PASS' ? '主功率路径有效铜箔电流密度与环境温度降额匹配' : '主功率路径有效铜箔电流密度偏高（局部颈缩过热瓶颈风险）',
      `${mainNet} 有效铜宽=${effWidthMil.toFixed(0)}mil (${srcLabel}，${copperOz}oz/${thicknessMm.toFixed(3)}mm) → 截面积=${effAreaMm2.toFixed(3)}mm²，J=${jApmm2} A/mm² @ Ta=${taMaxC}°C`,
      `J ≤ ${maxJ} A/mm²（Ta=${taMaxC}°C, ΔT≤${allowedDeltaTC}°C）`,
      status === 'PASS' ? [] : [mainNet],
      status === 'PASS' ? '有效铜截面积充足，满载时注意排查焊盘颈缩处温升' : '加宽功率铜皮颈缩处、升级 2oz 铜厚或在顶层开窗加锡降低电流密度',
      srcLabel,
      '铜厚 × 温升 × 环温关联电流密度模型（禁用铺铜 BBox 替代有效截面积）',
      'measured'
    );
  }

  return { singleVia, effParallelPerViaA, findings };
}

module.exports = { calcSingleViaAmpacityA, runViaCurrentSafetyChecks, VIA_FORMULA_SCOPE };
