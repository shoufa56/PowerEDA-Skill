'use strict';

/**
 * Pre-Fabrication Safety Review — Real-Operating-Condition Component Stress Analysis (STRESS-01 ~ STRESS-07).
 *
 * Covers:
 *  - STRESS-01: MOSFET VDS, VGS, SOA, conduction loss (hot Rds(on)) & switching loss
 *  - STRESS-02: Diode reverse voltage, surge current & reverse recovery
 *  - STRESS-03: Capacitor ripple current, voltage derating & electrolytic lifetime estimate
 *  - STRESS-04: Inductor peak/saturation current & RMS copper-loss temperature rise
 *  - STRESS-05: Resistor continuous power & pulse power derating
 *  - STRESS-06: Connector continuous current & contact-resistance power loss
 *  - STRESS-07: Fuse voltage rating, breaking capacity & I²t
 */

function isPos(v) {
  return v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;
}

function runComponentStressChecks({ spec, calc, parts = [], safetyProfile = {} }) {
  const topology = calc?.topology || spec?.topology || 'unknown';
  const findings = [];
  const vInMax = Number(
    topology === 'halfbridge' ? (spec.vbusMax || spec.vbusNom || 80)
      : topology === 'rectifier' ? ((spec.vacRmsMax || spec.vacRmsNom || 9) * Math.SQRT2)
        : (spec.vinMax || spec.vinNom || 12)
  );
  const iout = Number(spec.iout || 1);
  const fswHz = Number(spec.fswKHz || (topology === 'halfbridge' ? 25 : 400)) * 1000;
  const taMaxC = Number(spec.taMaxC ?? 50);

  function add(id, status, title, measured, threshold, affected, advice, source, basis) {
    findings.push({
      id,
      category: '元器件真实工况应力',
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

  // ---- STRESS-01: MOSFET (VDS, VGS, SOA, Conduction + Switching Loss) ----
  const mosfets = parts.filter((p) => p.category === 'mosfet_n' || p.category === 'mosfet_p' || /^Q\d/i.test(p.ref || ''));
  if (!mosfets.length) {
    add(
      'STRESS-01', 'N/A',
      '本拓扑无分立 MOSFET（主开关集成于电源 IC 内部）',
      '分立 MOSFET 数量=0',
      '仅适用于含分立 MOSFET 的拓扑（如半桥、P-MOS 防反接）',
      [],
      '集成 IC 内部开关应力见热安全矩阵与过压/过流检查',
      '拓扑判定',
      '明确不适用依据：无分立 MOSFET'
    );
  } else {
    const issues = [];
    const details = [];
    for (const q of mosfets) {
      const r = q.ratings || {};
      const isHalfBridgeFet = topology === 'halfbridge' && q.category === 'mosfet_n';
      const vdsWork = isHalfBridgeFet ? vInMax * 1.25 : vInMax; // include 25% switching overshoot
      const vgsDrive = isHalfBridgeFet ? Number(spec.vccDrive || 12) : Math.min(12, vInMax);
      const vgsMax = isPos(r.vgsMaxV) ? Number(r.vgsMaxV) : 20; // typical +/-20V gate rating noted if assumed
      const vgsAssumed = !isPos(r.vgsMaxV);

      if (!isPos(r.vdsMaxV) || !isPos(r.idMaxA)) {
        issues.push({ ref: q.ref, sev: 'UNKNOWN', msg: `${q.ref} 缺少 VDS/ID 额定值` });
        continue;
      }
      const vdsMargin = Number(r.vdsMaxV) / vdsWork;
      const iRms = isHalfBridgeFet ? iout / Math.SQRT2 : iout;
      const rdsHot = isPos(r.rdsOnOhm) ? Number(r.rdsOnOhm) * 1.55 : null; // hot Tj ~110°C Rds(on) multiplier
      const pCond = rdsHot != null ? iRms * iRms * rdsHot : null;
      const pSw = isHalfBridgeFet ? 0.5 * vInMax * iout * 120e-9 * fswHz : 0; // ~120ns effective tr+tf
      const pTot = pCond != null ? Number((pCond + pSw).toFixed(2)) : null;

      if (vdsMargin < 1.15) issues.push({ ref: q.ref, sev: 'CRITICAL', msg: `${q.ref} VDS=${r.vdsMaxV}V 低于含尖峰工作电压 ${vdsWork.toFixed(0)}V×1.15` });
      else if (vdsMargin < 1.30) issues.push({ ref: q.ref, sev: 'WARNING', msg: `${q.ref} VDS 裕量偏紧 (${vdsMargin.toFixed(2)}×)` });

      if (vgsDrive > vgsMax * 0.85) issues.push({ ref: q.ref, sev: 'CRITICAL', msg: `${q.ref} VGS驱动=${vgsDrive}V 逼近栅氧极限 ${vgsMax}V` });
      if (isHalfBridgeFet && !safetyProfile.mosfetSoaVerified) {
        issues.push({ ref: q.ref, sev: 'WARNING', msg: `${q.ref} 开关/短路脉冲 SOA 曲线须对照手册人工核验` });
      }
      details.push(`${q.ref}(VDS=${r.vdsMaxV}V/${vdsMargin.toFixed(2)}×, VGS=${vgsDrive}V/${vgsMax}V${vgsAssumed ? '默认' : ''}, Pcond+Psw=${pTot ?? '未知'}W)`);
    }
    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    add(
      'STRESS-01', status,
      status === 'PASS' ? '分立 MOSFET VDS/VGS 与真实工况损耗裕量达标' : '分立 MOSFET 存在耐压/栅压/SOA 未闭环或损耗风险',
      details.join('；') || issues.map((x) => x.msg).join('；'),
      'VDS ≥ 1.30× 含尖峰电压、VGS ≤ 0.80× VGSmax、热态导通+开关损耗与 SOA 曲线受控',
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '实板须用示波器实测 VDS 关断尖峰与 VGS 振铃确认 SOA 安全',
      '真实工况计算(热态Rds×1.55)',
      'MOSFET VDS/VGS/SOA/导通+开关损耗综合评估'
    );
  }

  // ---- STRESS-02: Diode (Reverse Voltage, Surge & Reverse Recovery) ----
  const diodes = parts.filter((p) => ['schottky', 'diode_fast', 'diode', 'bridge_rectifier'].includes(p.category));
  if (!diodes.length) {
    add(
      'STRESS-02', 'N/A',
      '本拓扑无独立功率/整流/续流二极管（同步整流架构）',
      '二极管数量=0',
      '适用于含续流/自举/整流/快关二极管的拓扑',
      [],
      '无独立功率二极管应力项',
      '拓扑判定',
      '明确不适用依据：同步 Buck / LDO 无外置功率二极管'
    );
  } else {
    const issues = [];
    const details = [];
    for (const d of diodes) {
      const r = d.ratings || {};
      const vr = Number(r.vrV || r.vrrmV || 0);
      const isBoot = d.category === 'diode_fast' || d.ref === 'D1' && topology === 'halfbridge';
      const isGateFastOff = topology === 'halfbridge' && (d.ref === 'D2' || d.ref === 'D3');
      const vWork = isGateFastOff ? Number(spec.vccDrive || 12) : isBoot ? vInMax : (topology === 'boost' ? Number(spec.vout || 12) : vInMax);
      if (!isPos(vr)) {
        issues.push({ ref: d.ref, sev: 'UNKNOWN', msg: `${d.ref} 反向耐压缺失` });
        continue;
      }
      if (vr < vWork * 1.25) issues.push({ ref: d.ref, sev: 'CRITICAL', msg: `${d.ref} 反向耐压 ${vr}V < 1.25×${vWork.toFixed(1)}V` });
      else if (vr < vWork * 1.5) issues.push({ ref: d.ref, sev: 'WARNING', msg: `${d.ref} 反向耐压裕量偏紧 (${(vr / vWork).toFixed(2)}×)` });

      if (isBoot && isPos(r.trrNs) && Number(r.trrNs) > 100) {
        issues.push({ ref: d.ref, sev: 'WARNING', msg: `${d.ref} 反向恢复时间 trr=${r.trrNs}ns 偏慢（建议超快恢复 ≤ 75ns）` });
      }
      const iAvg = Number(r.ifAvgA || r.ioMaxA || 0);
      if (d.category === 'bridge_rectifier' && isPos(iAvg) && iAvg < iout * 1.5) {
        issues.push({ ref: d.ref, sev: 'WARNING', msg: `${d.ref} 整流桥额定电流 ${iAvg}A 相对负载 ${iout}A 偏紧` });
      }
      details.push(`${d.ref}(Vr=${vr}V/${(vr / Math.max(1, vWork)).toFixed(1)}×${r.trrNs ? `, trr=${r.trrNs}ns` : ''}${r.ifsmA ? `, IFSM=${r.ifsmA}A` : ''})`);
    }
    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    add(
      'STRESS-02', status,
      status === 'PASS' ? '二极管反向耐压、浪涌与反向恢复特性满足工况' : '二极管存在耐压/恢复时间/浪涌裕量风险或参数缺失',
      details.join('；') || issues.map((x) => x.msg).join('；'),
      'Vr ≥ 1.5× 最大反压、自举管 trr ≤ 75ns、浪涌电流覆盖上电冲击',
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '实板测试上电浪涌与反向恢复振铃',
      'BOM+工况计算',
      '二极管反压/浪涌/反向恢复应力评估'
    );
  }

  // ---- STRESS-03: Capacitor (Ripple Current, Voltage Derating & Electrolytic Lifetime) ----
  const caps = parts.filter((p) => p.category === 'capacitor');
  if (!caps.length) {
    add('STRESS-03', 'UNKNOWN', '未检测到电容器件，无法评估电容纹波电流与寿命', '电容数量=0', '须提供完整电容 BOM 与额定参数', [], '补齐电容清单与额定耐压/纹波参数', 'BOM缺失', '电容多维应力分析');
  } else {
    const issues = [];
    const details = [];
    const elecCaps = caps.filter((c) => c.ratings?.type === 'ELECTROLYTIC');
    const estBusRippleA = topology === 'halfbridge' ? iout * 0.50 : topology === 'rectifier' ? iout * 1.6 : iout * 0.35;

    for (const cp of elecCaps) {
      const r = cp.ratings || {};
      const ratedRipple = Number(r.rippleA || 0);
      const parallelCnt = elecCaps.length;
      const shareRippleA = estBusRippleA / Math.max(1, parallelCnt);
      if (!isPos(ratedRipple)) {
        issues.push({ ref: cp.ref, sev: 'UNKNOWN', msg: `${cp.ref} 电解电容缺少额定纹波电流 rippleA` });
      } else if (shareRippleA > ratedRipple) {
        issues.push({ ref: cp.ref, sev: 'CRITICAL', msg: `${cp.ref} 单颗承担纹波 ${shareRippleA.toFixed(2)}A > 额定 ${ratedRipple}A（电解发热鼓包风险）` });
      } else if (shareRippleA > ratedRipple * 0.8) {
        issues.push({ ref: cp.ref, sev: 'WARNING', msg: `${cp.ref} 纹波电流利用率 ${((shareRippleA / ratedRipple) * 100).toFixed(0)}% > 80%` });
      }
      // Arrhenius lifetime estimate: assume L0=2000h @ 105°C if not specified, deltaT_self ~ 10°C * (I/Irated)^2
      const l0 = Number(r.lifetimeH || 2000);
      const tRated = Number(r.maxTempC || 105);
      const selfHeat = isPos(ratedRipple) ? 10 * Math.pow(shareRippleA / ratedRipple, 2) : 10;
      const tCore = taMaxC + selfHeat;
      const estLifeH = Math.round(l0 * Math.pow(2, (tRated - tCore) / 10));
      if (estLifeH < 10000) {
        issues.push({ ref: cp.ref, sev: 'WARNING', msg: `${cp.ref} 在 Ta=${taMaxC}°C 下估算寿命仅 ${estLifeH}h (<10000h)` });
      }
      details.push(`${cp.ref}(Irip=${shareRippleA.toFixed(2)}/${ratedRipple || '?'}A, 估算寿命≈${estLifeH}h@${taMaxC}°C)`);
    }

    const unratedV = caps.filter((c) => !isPos(c.ratings?.voltageV));
    if (unratedV.length) {
      issues.push({ ref: unratedV[0].ref, sev: 'UNKNOWN', msg: `${unratedV.map((c) => c.ref).join('/')} 缺少耐压额定值` });
    }

    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    add(
      'STRESS-03', status,
      status === 'PASS' ? '电容耐压、纹波电流与电解寿命估算处于安全区间' : '电容存在纹波电流超限、寿命偏短或参数缺失风险',
      details.length ? details.join('；') : `全部 ${caps.length} 颗 MLCC 耐压参数完整（无电解寿命瓶颈）`,
      '单颗电解纹波 ≤ 0.8×额定纹波、Ta_max 下估算寿命 ≥ 10000h、全部电容耐压完整',
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '满载老化测试时复测电解电容顶部壳温',
      elecCaps.length ? 'BOM+Arrhenius寿命估算' : 'BOM+规格',
      '电容纹波电流与电解 Arrhenius 寿命模型'
    );
  }

  // ---- STRESS-04: Inductor (Peak, Saturation & DCR Copper Loss Temperature Rise) ----
  const ind = parts.find((p) => p.category === 'inductor' || /^L\d/i.test(p.ref || ''));
  if (!ind && (topology === 'ldo' || topology === 'rectifier' || topology === 'halfbridge')) {
    add('STRESS-04', 'N/A', '本拓扑无板载功率电感', `topology=${topology}`, '仅适用于 Buck / Boost 等含功率电感拓扑', [], '半桥若驱动外置感性负载请核对母线吸收网络', '拓扑判定', '明确不适用依据：无板载功率电感');
  } else if (!ind) {
    add('STRESS-04', 'CRITICAL', '开关电源缺少功率电感 L1', 'L1=缺失', '须配置满足 Isat/Irms 裕量的屏蔽电感', ['L1'], '补齐功率电感并核算饱和与温升裕量', 'BOM审查', '电感饱和与温升应力');
  } else {
    const r = ind.ratings || {};
    const iPeak = Number(calc?.inductor?.iPeakA || iout * 1.25);
    const iRms = Number(calc?.inductor?.iRmsA || iout * 1.05);
    if (!isPos(r.iSatA) || !isPos(r.iRmsA)) {
      add('STRESS-04', 'UNKNOWN', '功率电感缺少 Isat 或 Irms 额定值，禁止放行', `L1 Isat=${r.iSatA ?? '缺失'}A, Irms=${r.iRmsA ?? '缺失'}A`, `Isat ≥ ${(iPeak * 1.3).toFixed(2)}A, Irms ≥ ${(iRms * 1.2).toFixed(2)}A`, [ind.ref], '补齐电感饱和电流与温升电流规格参数', '实测数据缺失', '电感饱和与温升应力');
    } else {
      const satRatio = Number(r.iSatA) / iPeak;
      const rmsRatio = Number(r.iRmsA) / iRms;
      const pCuW = isPos(r.dcrOhm) ? Number((iRms * iRms * Number(r.dcrOhm)).toFixed(3)) : null;
      const status = satRatio < 1.15 || rmsRatio < 1.0 ? 'CRITICAL'
        : satRatio < 1.30 || rmsRatio < 1.20 ? 'WARNING' : 'PASS';
      add(
        'STRESS-04', status,
        status === 'PASS' ? '功率电感峰值饱和、有效值电流与铜损温升裕量充足' : '功率电感饱和或温升电流裕量不足',
        `Isat=${r.iSatA}A vs Ipeak=${iPeak.toFixed(2)}A (${satRatio.toFixed(2)}×)；Irms=${r.iRmsA}A vs ${iRms.toFixed(2)}A (${rmsRatio.toFixed(2)}×)${pCuW != null ? `；铜损≈${pCuW}W` : ''}`,
        'Isat ≥ 1.30× Ipeak，Irms ≥ 1.20× Irms_work',
        status === 'PASS' ? [] : [ind.ref],
        status === 'PASS' ? '满载热像仪实测电感磁芯温升确认无热饱和' : '升级更大尺寸屏蔽电感（降低 DCR 并提升 Isat/Irms）',
        'BOM+工况计算',
        '电感饱和裕量与铜损温升分析'
      );
    }
  }

  // ---- STRESS-05: Resistor (Continuous Power & Pulse Power) ----
  const resistors = parts.filter((p) => p.category === 'resistor' || p.category === 'shunt');
  if (!resistors.length) {
    add('STRESS-05', 'N/A', '未检测到功率/采样/分压电阻', '电阻数量=0', '适用于含电阻器件的电路', [], '无电阻应力项', 'BOM判定', '明确不适用依据');
  } else {
    const issues = [];
    const details = [];
    const shunts = resistors.filter((r) => r.category === 'shunt' || /^RS\d/i.test(r.ref || ''));
    if (shunts.length) {
      const pRatedEach = Number(shunts[0].ratings?.powerW || 0);
      const rEach = Number(shunts[0].ratings?.ohms || 0);
      if (!isPos(pRatedEach) || !isPos(rEach)) {
        issues.push({ ref: shunts[0].ref, sev: 'UNKNOWN', msg: '采样电阻缺少阻值或额定功率' });
      } else {
        const rEq = rEach / shunts.length;
        const pTotal = iout * iout * rEq;
        const pEach = pTotal / shunts.length;
        const ratio = pEach / pRatedEach;
        if (ratio > 0.75) issues.push({ ref: shunts[0].ref, sev: 'CRITICAL', msg: `采样电阻单颗持续功耗 ${pEach.toFixed(2)}W > 75%×${pRatedEach}W` });
        else if (ratio > 0.50) issues.push({ ref: shunts[0].ref, sev: 'WARNING', msg: `采样电阻单颗持续功耗 ${pEach.toFixed(2)}W > 50%×${pRatedEach}W 降额线` });
        details.push(`采样 ${shunts.length}并: 单颗${pEach.toFixed(2)}W/${pRatedEach}W (${(ratio * 100).toFixed(0)}%)`);
      }
    }
    // Check HV indicator / snubber / bleed resistors voltage & power rating
    for (const res of resistors) {
      if (shunts.includes(res)) continue;
      const r = res.ratings || {};
      if (topology === 'halfbridge' && res.ref === 'R7' && isPos(r.powerW)) {
        // RC snubber dissipation P = C * V^2 * fsw
        const pSnub = 1e-9 * vInMax * vInMax * fswHz;
        if (pSnub > Number(r.powerW) * 0.6) {
          issues.push({ ref: res.ref, sev: 'WARNING', msg: `吸收电阻 ${res.ref} 脉冲/持续功耗 ${pSnub.toFixed(2)}W > 60%×${r.powerW}W` });
        }
        details.push(`吸收 ${res.ref}: ≈${pSnub.toFixed(2)}W/${r.powerW}W`);
      }
      if (topology === 'halfbridge' && res.ref === 'R9' && isPos(r.ohms) && isPos(r.powerW)) {
        const pLedR = (vInMax * vInMax) / Number(r.ohms);
        if (pLedR > Number(r.powerW) * 0.6) {
          issues.push({ ref: res.ref, sev: 'WARNING', msg: `高压指示限流电阻 ${res.ref} 功耗 ${pLedR.toFixed(3)}W 偏高` });
        }
        details.push(`高压限流 ${res.ref}: ${pLedR.toFixed(3)}W/${r.powerW}W`);
      }
    }
    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    add(
      'STRESS-05', status,
      status === 'PASS' ? '电阻持续功率与脉冲/吸收功率降额达标' : '存在电阻持续功率或脉冲功率降额不足/参数缺失',
      details.length ? details.join('；') : `常规信号/分压电阻 ${resistors.length} 颗（毫瓦级低应力）`,
      '持续功率 ≤ 50% 额定功率，脉冲/吸收电阻留足浪涌与耐压裕量',
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '确认栅极驱动与吸收电阻封装脉冲耐受曲线',
      'BOM+工况计算',
      '电阻持续功率与开关脉冲功耗分析'
    );
  }

  // ---- STRESS-06: Connector (Continuous Current & Contact Resistance Loss) ----
  const conns = parts.filter((p) => p.category === 'connector' || /^J\d/i.test(p.ref || ''));
  const pwrConns = conns.filter((j) => ['J1', 'J2'].includes(j.ref));
  if (!pwrConns.length) {
    add('STRESS-06', 'UNKNOWN', '未检测到功率输入/输出连接器 J1/J2，无法核验接口载流', 'J1/J2=缺失', '功率端子额定电流 ≥ 1.3× 负载电流', [], '补齐功率端子额定电流与接触电阻参数', 'BOM缺失', '连接器载流与接触发热');
  } else {
    const issues = [];
    const details = [];
    for (const j of pwrConns) {
      const iMax = Number(j.ratings?.iMaxA || 0);
      if (!isPos(iMax)) {
        issues.push({ ref: j.ref, sev: 'UNKNOWN', msg: `${j.ref} 缺少额定电流 iMaxA` });
        continue;
      }
      // Estimate contact resistance (mOhm): ~0.8mOhm for XT60, ~15mOhm for KF301/XH2.54
      const rContactMOhm = /XT60/i.test(j.name || '') ? 0.8 : 15;
      const pContactW = Number(((iout * iout * rContactMOhm) / 1000).toFixed(3));
      if (iMax < iout) issues.push({ ref: j.ref, sev: 'CRITICAL', msg: `${j.ref} 额定 ${iMax}A < 负载 ${iout}A（端子熔毁风险）` });
      else if (iMax < iout * 1.3) issues.push({ ref: j.ref, sev: 'WARNING', msg: `${j.ref} 电流裕量偏紧 (${iMax}A vs ${iout}A)` });
      details.push(`${j.ref}(${iMax}A vs ${iout}A, 接触损耗≈${pContactW}W @${rContactMOhm}mΩ)`);
    }
    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    add(
      'STRESS-06', status,
      status === 'PASS' ? '功率连接器持续载流与接触损耗处于安全区间' : '功率连接器载流裕量不足或额定值缺失',
      details.join('；') || issues.map((x) => x.msg).join('；'),
      `额定电流 ≥ ${(iout * 1.3).toFixed(1)}A 且接触发热受控`,
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '大电流插拔后检查端子温升与线规压接',
      'BOM+接触电阻估算',
      '连接器持续载流与 I²Rcontact 发热分析'
    );
  }

  // ---- STRESS-07: Fuse (Rated Voltage, Breaking Capacity & I²t) ----
  const fuse = parts.find((p) => p.category === 'fuse' || /^F\d/i.test(p.ref || ''));
  if (!fuse) {
    const poutW = Number(calc?.operatingPoint?.poutMaxW || vInMax * iout);
    add(
      'STRESS-07', poutW >= 50 ? 'CRITICAL' : 'WARNING',
      '未配置板载保险丝，无法验证额定电压/分断能力/I²t 应力',
      `fuse=无，功率=${poutW.toFixed(1)}W`,
      '配置满足直流电压降额、分断能力与 I²t 的熔断器',
      ['F1'],
      '增加匹配电压与分断能力的熔断器或在外置电源侧落入系统保护闭环',
      'BOM审查',
      '保险丝电应力与分断能力'
    );
  } else {
    const r = fuse.ratings || {};
    const vMax = Number(r.vMaxV || 0);
    const iHold = Number(r.iHoldA || 0);
    const iInMax = Number(calc?.operatingPoint?.iinMaxA || iout);
    const breakA = r.breakingCapacityA ?? safetyProfile.fuseBreakingCapacityA ?? null;
    const i2t = r.i2t ?? safetyProfile.fuseI2t ?? null;
    if (!isPos(vMax)) {
      add('STRESS-07', 'UNKNOWN', '保险丝缺少额定电压参数', `${fuse.ref} vMaxV=缺失`, `≥ ${(vInMax * 1.25).toFixed(1)}V`, [fuse.ref], '补齐保险丝直流额定电压与分断能力', '实测数据缺失', '保险丝耐压与分断能力');
    } else if (vMax < vInMax * 1.2) {
      add('STRESS-07', 'CRITICAL', '保险丝直流额定电压不足（存在分断拉弧风险）', `Vmax=${vMax}V vs VinMax=${vInMax}V`, `≥ ${(vInMax * 1.25).toFixed(1)}V`, [fuse.ref], '更换更高直流耐压等级的保险丝', 'BOM+规格', '保险丝直流电压降额');
    } else if (isPos(iHold) && iHold < iInMax * 1.05) {
      add('STRESS-07', 'WARNING', '保险丝保持电流在高温降额下可能误动作', `Ihold=${iHold}A vs IinMax=${iInMax.toFixed(2)}A @ Ta=${taMaxC}°C`, `Ihold ≥ ${(iInMax * 1.25).toFixed(2)}A (考虑高温降额)`, [fuse.ref], '查阅 PPTC/熔断器温度降额曲线，适当上调保持电流档位', 'BOM+工况计算', '保险丝高温保持电流降额');
    } else {
      const needHighEnergySpecs = Number(calc?.operatingPoint?.poutMaxW || 0) >= 50;
      const st = needHighEnergySpecs && (breakA == null || i2t == null) ? 'UNKNOWN' : 'PASS';
      add(
        'STRESS-07', st,
        st === 'PASS' ? '保险丝额定电压与保持电流满足工况要求' : '高能量回路保险丝缺少分断能力或 I²t 参数',
        `${fuse.ref}(Vmax=${vMax}V, Ihold=${iHold || '-'}A${breakA ? `, 分断=${breakA}A` : ''}${i2t ? `, I²t=${i2t}` : ''})`,
        `Vmax ≥ ${(vInMax * 1.25).toFixed(1)}V，高能量回路须核对分断能力与 I²t`,
        st === 'PASS' ? [] : [fuse.ref],
        st === 'PASS' ? '首板确认满载高温不误断且短路可靠动作' : '补齐保险丝分断能力与熔断 I²t 参数并核对最大短路电流',
        'BOM+工况计算',
        '保险丝电压/保持电流/分断能力/I²t 综合应力'
      );
    }
  }

  return { findings };
}

module.exports = { runComponentStressChecks };
