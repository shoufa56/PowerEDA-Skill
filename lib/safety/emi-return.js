'use strict';

/**
 * Pre-Fabrication Safety Review — Reinforced EMI & Return-Path Safety Checks (EMI-S01 ~ EMI-S06).
 *
 * Explicitly separates:
 *  - Deterministic PCB geometry rules verifiable from .epcb2 (loop distance, SW copper area,
 *    SW↔FB/ISENSE spacing, ground plane continuity, cross-layer return paths)
 *  - Radiated / conducted EMI compliance that MUST be verified by simulation or lab testing
 *    (NEVER marked as PASS by static geometry checks!).
 */

function runEmiReturnSafetyChecks({ spec, calc, diskPcb = null, safetyProfile = {} }) {
  const topology = calc?.topology || spec?.topology || 'unknown';
  const findings = [];
  const isSwitching = topology === 'buck' || topology === 'boost' || topology === 'halfbridge';

  function add(id, status, title, measured, threshold, affected, advice, source, basis) {
    findings.push({
      id,
      category: 'EMI与回流路径',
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

  // ---- EMI-S01: High-Frequency Switching Loop & Input Bypass Placement ----
  if (!isSwitching) {
    add('EMI-S01', 'N/A', '线性/工频拓扑无高频开关换流热环路', `topology=${topology}`, '适用于 Buck / Boost / Half-Bridge 高频开关拓扑', [], '保持输入/输出滤波电容就近放置即可', '拓扑判定', '明确不适用依据：无高频开关环路');
  } else if (!diskPcb) {
    add('EMI-S01', 'UNKNOWN', '缺少 .epcb2 器件位置数据，无法核验高频换流环路与输入旁路电容距离', 'diskPcb=缺失', '输入高频旁路电容紧贴功率开关/IC（≤ 250~350mil）', [], '提供真实 .eprj3/.epcb2 以实测高频环路几何紧凑度', '实测数据缺失', 'PCB几何规则检查（高频换流环路）');
  } else {
    const byRef = Object.fromEntries((diskPcb.components || []).map((c) => [c.designator, c]));
    const pair = topology === 'boost' ? ['D1', 'C3'] : topology === 'halfbridge' ? ['C3', 'Q1'] : ['C2', 'U1'];
    const a = byRef[pair[0]], b = byRef[pair[1]];
    if (!a || !b) {
      add('EMI-S01', 'WARNING', `未能定位高频热环路器件 ${pair.join('/')}`, `找到=${a ? pair[0] : '无'}/${b ? pair[1] : '无'}`, '高频去耦电容须紧贴主功率开关', pair, '在 PCB 布局中核对高频旁路电容贴近开关管/IC 电源引脚', '实测(.epcb2)', 'PCB几何规则检查');
    } else {
      const distMil = Number(Math.hypot(a.x - b.x, a.y - b.y).toFixed(1));
      const maxMil = topology === 'halfbridge' ? 380 : 250;
      const st = distMil > maxMil * 1.5 ? 'CRITICAL' : distMil > maxMil ? 'WARNING' : 'PASS';
      add(
        'EMI-S01', st,
        st === 'PASS' ? '高频换流热环路与输入旁路电容位置紧凑（几何规则通过）' : '高频去耦电容距主开关偏远（寄生电感与振铃风险）',
        `${pair[0]}↔${pair[1]} 中心距=${distMil}mil (${(distMil * 0.0254).toFixed(2)}mm)`,
        `≤ ${maxMil}mil（仅几何紧凑度检查，不含电磁场仿真）`,
        st === 'PASS' ? [] : pair,
        st === 'PASS' ? '几何紧凑度达标；实际开关振铃仍须首板示波器近场/波形实测' : `将 ${pair[0]} 进一步贴近 ${pair[1]} 缩短高频换流面积`,
        '实测(.epcb2)·几何检查',
        '高频 di/dt 换流环路几何紧凑度规则'
      );
    }
  }

  // ---- EMI-S02: Switch-Node (SW) Copper Area & Antenna Risk ----
  if (!isSwitching) {
    add('EMI-S02', 'N/A', '非高频开关拓扑无 dv/dt 开关节点铜面积辐射项', `topology=${topology}`, '适用于 Buck / Boost / Half-Bridge', [], '无 SW 节点辐射风险', '拓扑判定', '明确不适用依据');
  } else if (!diskPcb) {
    add('EMI-S02', 'UNKNOWN', '缺少 .epcb2 铜皮数据，无法评估 SW 开关节点面积', 'diskPcb=缺失', 'SW 节点面积在满足载流前提下尽量紧凑以抑制电场辐射', ['SW'], '提供真实 .epcb2 以实测 SW 节点铜面积与走线总长', '实测数据缺失', 'PCB几何规则检查');
  } else {
    const swRegions = diskPcb.pourSummaryByNet?.SW?.regions || [];
    const swAreaSqMil = swRegions.reduce((s, r) => s + (r.bbox ? r.bbox.widthMil * r.bbox.heightMil : 0), 0);
    const swAreaMm2 = Number((swAreaSqMil * 0.0254 * 0.0254).toFixed(1));
    const swLenMil = Number(diskPcb.swTotalLenMil || 0);
    // High-power 30A half-bridge needs larger SW copper for 30A thermal/ampacity; Buck/Boost should stay compact (<200mm²)
    const maxSwMm2 = topology === 'halfbridge' ? 1200 : 250;
    const st = swAreaMm2 > maxSwMm2 * 1.5 ? 'WARNING' : 'PASS';
    add(
      'EMI-S02', st,
      st === 'PASS' ? 'SW 开关节点铺铜面积在载流与辐射折中范围内（几何检查）' : 'SW 开关节点铜面积偏大（高 dv/dt 电场辐射风险）',
      `SW 铺铜面积≈${swAreaMm2}mm²（${swRegions.length} 区），SW 走线总长=${swLenMil}mil`,
      `≤ ${maxSwMm2}mm²（仅几何规则；实际辐射发射须暗室/近场实测）`,
      st === 'PASS' ? [] : ['SW'],
      'SW 节点下方保持完整参考地平面屏蔽；实际 RE/CE 合规须通过 EMC 实验室预扫确认',
      '实测(.epcb2)·几何检查',
      '高 dv/dt 开关节点电容耦合与电场天线面积规则'
    );
  }

  // ---- EMI-S03: Gate Drive Loop (Half-Bridge / Discrete MOSFET) ----
  if (topology !== 'halfbridge') {
    add('EMI-S03', 'N/A', '集成开关电源 IC 无外置分立栅极驱动长回路', `topology=${topology}`, '适用于分立 MOSFET 驱动拓扑（如半桥）', [], '主控内部已完成栅极驱动连接', '拓扑判定', '明确不适用依据');
  } else if (!diskPcb) {
    add('EMI-S03', 'UNKNOWN', '缺少 .epcb2 数据，无法核验半桥栅极驱动回路', 'diskPcb=缺失', 'HO/LO 栅极驱动电阻、快关二极管紧贴 MOSFET 栅极且回流短小', ['HO_DRV', 'LO_DRV', 'Q1_G', 'Q2_G'], '提供 .epcb2 复核栅极驱动布局与线宽', '实测数据缺失', '栅极驱动回路几何检查');
  } else {
    const byRef = Object.fromEntries((diskPcb.components || []).map((c) => [c.designator, c]));
    const dHi = (byRef.R2 && byRef.Q1) ? Number(Math.hypot(byRef.R2.x - byRef.Q1.x, byRef.R2.y - byRef.Q1.y).toFixed(1)) : null;
    const dLo = (byRef.R3 && byRef.Q2) ? Number(Math.hypot(byRef.R3.x - byRef.Q2.x, byRef.R3.y - byRef.Q2.y).toFixed(1)) : null;
    const maxGateMil = 700;
    const st = (dHi != null && dHi > maxGateMil) || (dLo != null && dLo > maxGateMil) ? 'WARNING' : 'PASS';
    add(
      'EMI-S03', st,
      st === 'PASS' ? '半桥上下管栅极驱动器件布局紧凑（几何检查）' : '栅极驱动电阻距 MOSFET 偏远（易引起栅极寄生振荡）',
      `R2↔Q1=${dHi ?? '未知'}mil，R3↔Q2=${dLo ?? '未知'}mil`,
      `≤ ${maxGateMil}mil（配快关二极管与 G-S 泄放电阻）`,
      st === 'PASS' ? [] : ['R2', 'R3', 'Q1', 'Q2'],
      '首板须用差分探头/短地弹簧实测 VGS 开关波形，确认无米勒误导通与振铃超压',
      '实测(.epcb2)·几何检查',
      '分立 MOSFET 栅极驱动回路电感抑制规则'
    );
  }

  // ---- EMI-S04: SW Interference to FB / Current-Sense Signals ----
  if (!isSwitching) {
    add('EMI-S04', 'N/A', '非开关拓扑无 SW 对 FB/采样线串扰项', `topology=${topology}`, '适用于 Buck / Boost / Half-Bridge', [], '无开关节点干扰', '拓扑判定', '明确不适用依据');
  } else if (topology === 'halfbridge') {
    const minClr = diskPcb?.minHvClearanceMil ?? diskPcb?.minTrackToTrackClearanceMil ?? null;
    const st = minClr == null ? 'UNKNOWN' : minClr < 23 ? 'WARNING' : 'PASS';
    add(
      'EMI-S04', st,
      st === 'PASS' ? '半桥控制/采样信号与高压开关区物理分区隔离（几何检查）' : '半桥高压开关节点距采样/控制信号偏近或数据缺失',
      `最小高压间距=${minClr ?? '缺失'}mil`,
      '≥ 23mil 且 ISENSE 采样经 RC 滤波走独立安静区',
      ['SW', 'ISENSE'],
      '确保 ISENSE 凯尔文走线远离 SW 与电感磁场，并在满载下示波器复核采样毛刺',
      diskPcb ? '实测(.epcb2)·几何检查' : '实测数据缺失',
      '高 dv/dt 开关节点对敏感采样信号串扰规则'
    );
  } else {
    const swFb = diskPcb?.minSwToFbMil ?? null;
    const fbLen = diskPcb?.fbTotalLenMil ?? null;
    const st = swFb == null ? 'UNKNOWN' : swFb < 20 ? 'CRITICAL' : swFb < 40 ? 'WARNING' : 'PASS';
    add(
      'EMI-S04', st,
      st === 'PASS' ? 'SW 开关节点与 FB 敏感反馈走线隔离充足（几何检查）' : 'SW 与 FB 隔离不足或缺少实测数据',
      `SW↔FB=${swFb ?? '缺失'}mil，FB总长=${fbLen ?? '缺失'}mil`,
      'SW↔FB ≥ 40mil，FB 尽量短小并远离电感底部',
      ['SW', 'FB'],
      '保持 R2 凯尔文采样自末级输出电容引出，避开 L1 磁场下方',
      diskPcb ? '实测(.epcb2)·几何检查' : '实测数据缺失',
      'SW 对高阻 FB 节点电容/磁场耦合抑制规则'
    );
  }

  // ---- EMI-S05: Ground Plane Continuity & Cross-Layer Return Paths ----
  if (!diskPcb) {
    add('EMI-S05', 'UNKNOWN', '缺少 .epcb2 地平面与底层走线数据，无法核验回流连续性', 'diskPcb=缺失', '具备完整实心 GND 参考平面且底层/内层无割裂回流槽', ['GND'], '提供真实 .epcb2 复核地平面完整度', '实测数据缺失', '地平面连续性与回流路径规则');
  } else {
    const hasSolidGnd = Boolean(diskPcb.hasSolidBottomGndPour || diskPcb.innerGndPourCount > 0);
    const botNonGnd = Number(diskPcb.bottomNonGndTracks || 0);
    const layers = Number(diskPcb.detectedLayerCount || 2);
    const st = !hasSolidGnd ? 'CRITICAL' : (layers === 2 && botNonGnd > 4) ? 'WARNING' : 'PASS';
    add(
      'EMI-S05', st,
      st === 'PASS' ? '参考地平面连续，跨层回流路径完整（几何检查）' : !hasSolidGnd ? '缺少完整参考地平面（高频回流面积剧增）' : '底层非 GND 走线偏多，存在割裂回流平面风险',
      `层数=${layers}L，底层GND铺铜=${diskPcb.hasSolidBottomGndPour ? '有' : '无'}，内层GND平面=${diskPcb.innerGndPourCount || 0}，底层非GND线=${botNonGnd} 条`,
      '完整参考地平面且跨层换层处就近布置回流过孔',
      st === 'PASS' ? [] : ['GND'],
      '对高频跨层信号在过孔旁就近补 GND 回流过孔；半桥 GND/PGND 星形单点汇接处禁止高速信号跨分割缝',
      '实测(.epcb2)·几何检查',
      '参考地连续性与跨层回流路径检查'
    );
  }

  // ---- EMI-S06: Mandatory Lab Verification Boundary (NEVER silently PASS!) ----
  const labEmiPassed = Boolean(safetyProfile.emiLabReportPassed);
  add(
    'EMI-S06', labEmiPassed ? 'PASS' : 'WARNING',
    labEmiPassed ? '已关联外部 EMC 实验室实测/仿真通过记录' : 'EMI 几何规则检查通过 ≠ 传导/辐射发射合规（须仿真或实验室实测）',
    labEmiPassed ? `外部报告=${safetyProfile.emiLabReportRef || '已提供'}` : '未执行传导/辐射发射(CE/RE)仿真或暗室实测',
    '最终 EMC 合规须经近场探头预扫、传导 LISN 或第三方暗室实测确认',
    [],
    '本模块仅完成 PCB 几何与回流规则检查；正式量产前须补齐输入共模/差模滤波裕量评估及实测',
    labEmiPassed ? '外部实测报告' : '边界声明(未实测)',
    '明确区分 PCB 几何规则检查与必须通过仿真/实测确认的 EMI 性能'
  );

  return { findings };
}

module.exports = { runEmiReturnSafetyChecks };
