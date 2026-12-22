'use strict';

const fs = require('fs');
const path = require('path');
const { calculatePowerDesign } = require('../calc');
const { estimateMlccDcBiasFactor } = require('../calc/standard-values');
const { locateProjectFiles, analyzeEpcb2Geometry, extractProjectParts } = require('./epcb-parser');

/**
 * PowerEDA 12-Rule Power Electronics Margin, Overvoltage, Thermal & EMI Auditor.
 * Works on:
 *  - PowerEDA generated manifest + .eprj3 + PCB report, OR
 *  - Any standalone .eprj3 + spec + optional parts list / synthetic flawed-board fixture!
 */
function auditPowerDesign({ spec, calc = null, parts = [], pcbMetrics = null, eprj3Path = null, edaVerification = null }) {
  const c = calc || calculatePowerDesign(spec);
  const findings = [];

  function record(id, category, severity, title, measured, threshold, affected, advice) {
    findings.push({ id, category, severity, title, measured, threshold, affected, advice });
  }

  // If an .eprj3 exists on disk, parse REAL persisted .epcb2 copper geometry AND auto-extract BOM parts if none passed!
  let diskPcb = null;
  let effectiveParts = Array.isArray(parts) ? parts : [];
  if (eprj3Path && fs.existsSync(eprj3Path)) {
    const files = locateProjectFiles(eprj3Path);
    if (files.pcbs.length) {
      diskPcb = analyzeEpcb2Geometry(files.pcbs[0]);
    }
    if (effectiveParts.length === 0) {
      effectiveParts = extractProjectParts(eprj3Path);
    }
  }

  // Merge live pcbMetrics with disk-parsed geometry (disk-parsed copper is ground truth!)
  const pcb = {
    hasSolidBottomGndPour: diskPcb ? diskPcb.hasSolidBottomGndPour : Boolean(pcbMetrics?.hasSolidBottomGndPour),
    detectedLayerCount: diskPcb ? (diskPcb.detectedLayerCount || 2) : (pcbMetrics?.layerCount || Number(c.spec.layers || 2)),
    innerGndPourCount: diskPcb ? (diskPcb.innerGndPourCount || 0) : (pcbMetrics?.innerGndPourCount ?? 0),
    innerPowerPourCount: diskPcb ? (diskPcb.innerPowerPourCount || 0) : (pcbMetrics?.innerPowerPourCount ?? 0),
    topPowerPourCount: diskPcb ? diskPcb.topPowerPourCount : (pcbMetrics?.topPowerPourCount ?? 0),
    bottomNonGndTracks: diskPcb ? diskPcb.bottomNonGndTracks : (pcbMetrics?.bottomNonGndSegments ?? 0),
    gndViaCount: diskPcb ? diskPcb.gndViaCount : ((pcbMetrics?.gndStitchVias ?? 0) + (pcbMetrics?.thermalViasPlaced ?? 0)),
    thermalViasPlaced: pcbMetrics?.thermalViasPlaced ?? (diskPcb ? Math.max(0, diskPcb.gndViaCount - 4) : 0),
    swTotalLenMil: diskPcb ? diskPcb.swTotalLenMil : (pcbMetrics?.swTotalLenMil ?? null),
    fbTotalLenMil: diskPcb?.fbTotalLenMil ?? pcbMetrics?.fbTotalLenMil ?? null,
    minSwToFbMil: diskPcb ? diskPcb.minSwToFbMil : (pcbMetrics?.minSwToFbMil ?? null),
    minTrackToTrackClearanceMil: diskPcb?.minTrackToTrackClearanceMil ?? pcbMetrics?.minTrackToTrackClearanceMil ?? null,
    trunkWidthByNet: diskPcb?.trunkMinWidthByNet || pcbMetrics?.powerTrunkWidthByNet || pcbMetrics?.minWidthByNet || {},
    hotLoopDistanceMil: pcbMetrics?.hotLoopDistanceMil ?? null,
    compPositions: pcbMetrics?.compPositions || null,
    routingQuality: diskPcb?.routingQuality || pcbMetrics?.routingQuality || null,
  };

  // If hotLoopDistanceMil not provided, compute directly from diskPcb component positions!
  if (pcb.hotLoopDistanceMil == null && diskPcb && diskPcb.components.length) {
    const byRef = Object.fromEntries(diskPcb.components.map((x) => [x.designator, x]));
    const pair = c.topology === 'boost' ? ['D1', 'C3'] : c.topology === 'halfbridge' ? ['C3', 'Q1'] : ['C2', 'U1'];
    if (byRef[pair[0]] && byRef[pair[1]]) {
      pcb.hotLoopDistanceMil = Number(Math.hypot(byRef[pair[0]].x - byRef[pair[1]].x, byRef[pair[0]].y - byRef[pair[1]].y).toFixed(1));
    }
  }

  // ---- RULE 1: LCSC Genuine C-ID & Footprint Completeness ----
  if (effectiveParts.length) {
    const badParts = effectiveParts.filter((p) => {
      const sid = String(p.supplierId || '');
      const badId = !/^C\d{3,8}$/.test(sid) || sid.startsWith('C99');
      const noFp = !p.footprint && !p.footprintUuid;
      return badId || noFp;
    });
    if (badParts.length) {
      record(
        'BOM-01', '供应链与封装', 'CRITICAL',
        '存在非立创商城正规料号或缺失实体封装的器件',
        `${badParts.length}/${effectiveParts.length} 个不合规`,
        '100% 正规立创 C 编号 + 实体封装',
        badParts.map((p) => `${p.ref}(${p.supplierId || '无C号'}/${p.footprint || '无封装'})`),
        '替换为立创商城有库存且带实体封装的器件（禁止 C99 社区伪编号）'
      );
    } else {
      record('BOM-01', '供应链与封装', 'PASS', '全部器件均为立创商城正规 C 编号并具备实体封装', `${effectiveParts.length}/${effectiveParts.length} 合规`, '100%', [], '满足直接打样与 SMT 贴片要求');
    }
  }

  // ---- RULE 2: Inductor Saturation Current Margin (Buck / Boost) ----
  if (c.inductor) {
    const indPart = effectiveParts.find((p) => p.ref === 'L1' || p.category === 'inductor');
    if (indPart && indPart.ratings && indPart.ratings.iSatA != null) {
      const ratio = indPart.ratings.iSatA / c.inductor.iPeakA;
      const sev = ratio < 1.15 ? 'CRITICAL' : ratio < 1.30 ? 'WARNING' : 'PASS';
      record(
        'MAG-01', '磁元件电应力', sev,
        sev === 'PASS' ? '功率电感饱和电流裕量充足' : '功率电感饱和电流裕量不足（过流饱和烧管风险）',
        `Isat=${indPart.ratings.iSatA}A / Ipeak=${c.inductor.iPeakA}A (${ratio.toFixed(2)}×)`,
        '≥ 1.30× Ipeak (CRITICAL < 1.15×)',
        [indPart.ref],
        sev === 'PASS' ? '保持屏蔽功率电感选型' : `升级 L1 为饱和电流 ≥ ${c.inductor.iSatMinA}A 的屏蔽功率电感（如 SWPA8040S100MT）`
      );
      if (indPart.ratings.iRmsA != null && indPart.ratings.iRmsA < c.inductor.iRmsA * 1.1) {
        record(
          'MAG-02', '磁元件电应力', 'WARNING',
          '功率电感温升额定电流偏紧',
          `Irms_rated=${indPart.ratings.iRmsA}A vs Irms=${c.inductor.iRmsA}A`,
          `≥ ${c.inductor.iRmsRatedMinA}A`,
          [indPart.ref],
          '增大电感尺寸（如 6045 → 8040）以降低 DCR 铜损和温升'
        );
      }
    }
  }

  // ---- RULE 3: Capacitor Voltage Derating & MLCC DC-Bias ----
  const capParts = effectiveParts.filter((p) => (p.ref || '').startsWith('C') && p.ratings && p.ratings.voltageV != null);
  const capIssues = [];
  for (const cp of capParts) {
    const role = String(cp.role || '').toLowerCase();
    let vWork = c.spec.vout ?? c.dcBus?.vdcPeakMax ?? 5;
    if (c.topology === 'halfbridge') {
      if (['C1', 'C2', 'C3', 'C10', 'C8'].includes(cp.ref) || role.includes('母线') || role.includes('吸收')) {
        vWork = c.spec.vbusMax ?? 84;
      } else {
        vWork = c.spec.vccDrive ?? 12;
      }
    } else if (role.includes('输入') || cp.ref === 'C1' || cp.ref === 'C2') {
      vWork = c.spec.vinMax ?? c.dcBus?.vdcPeakMax ?? vWork;
    } else if (role.includes('3.3v') || cp.ref === 'C7' || cp.ref === 'C8') {
      vWork = c.spec.postLdoVout ?? vWork;
    }
    const derate = cp.ratings.voltageV / Math.max(0.5, vWork);
    const isMlcc = (cp.ratings.type || 'MLCC') === 'MLCC';
    const dcBias = isMlcc ? estimateMlccDcBiasFactor(vWork, cp.ratings.voltageV, cp.ratings.pkg || '0805', cp.ratings.dielectric || 'X5R') : 1.0;
    if (derate < 1.35) {
      capIssues.push({ ref: cp.ref, sev: 'CRITICAL', msg: `${cp.ref}(耐压${cp.ratings.voltageV}V / 工作${vWork}V = ${derate.toFixed(2)}×)` });
    } else if (derate < 1.5 || (isMlcc && dcBias < 0.55)) {
      capIssues.push({ ref: cp.ref, sev: 'WARNING', msg: `${cp.ref}(耐压${cp.ratings.voltageV}V, DC-Bias保持率${(dcBias * 100).toFixed(0)}%)` });
    }
  }
  if (capIssues.length) {
    const worst = capIssues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL' : 'WARNING';
    record(
      'CAP-01', '电容降额与DC-Bias', worst,
      '存在耐压降额不足或 MLCC 直流偏压容值折损过大的电容',
      capIssues.map((x) => x.msg).join('；'),
      '耐压 ≥ 1.5× 工作电压，MLCC DC-Bias 保持率 ≥ 55%',
      capIssues.map((x) => x.ref),
      '提高电容耐压等级（如 16V→25V/50V）或增大封装（0603→0805/1206）'
    );
  } else if (capParts.length) {
    record('CAP-01', '电容降额与DC-Bias', 'PASS', '全部滤波/去耦电容耐压降额与 DC-Bias 保持率达标', `${capParts.length} 颗电容全通过`, '耐压 ≥ 1.5×，DC-Bias ≥ 55%', [], '无须修改');
  }

  // ---- RULE 4: Overvoltage & Overcurrent Input Protection ----
  const tvsPart = effectiveParts.find((p) => p.category === 'tvs' || String(p.role || '').includes('TVS') || String(p.name || '').startsWith('SMBJ'));
  const fusePart = effectiveParts.find((p) => p.category === 'fuse' || String(p.ref || '').startsWith('F'));
  if (!tvsPart) {
    record(
      'OVP-01', '过压与浪涌保护', 'CRITICAL',
      '缺少输入端过压保护器件（TVS）',
      '未检测到 TVS',
      `需配置 Vrwm ≥ ${c.protection?.inputTvsVrwmMinV ?? '1.15×Vin'}V 的 TVS`,
      ['VIN'],
      '在电源入口串联保险丝后增加单向/双向 TVS（如 SMBJ15A / SMBJ6.0A）防热插拔尖峰烧毁主控'
    );
  } else if (c.spec.icAbsMaxV && tvsPart.ratings?.vcMaxV > c.spec.icAbsMaxV) {
    record(
      'OVP-01', '过压与浪涌保护', 'CRITICAL',
      'TVS 最大钳位电压高于主控芯片绝对耐压上限',
      `Vc=${tvsPart.ratings.vcMaxV}V > IC_absMax=${c.spec.icAbsMaxV}V`,
      `Vc ≤ ${(c.spec.icAbsMaxV * 0.95).toFixed(1)}V`,
      [tvsPart.ref, 'U1'],
      '选用更低钳位电压的 TVS 或更高耐压主控 IC'
    );
  } else {
    record('OVP-01', '过压与浪涌保护', 'PASS', '输入过压保护 TVS 配置与钳位电压匹配', `${tvsPart.ref}(${tvsPart.name}, Vc=${tvsPart.ratings?.vcMaxV ?? '-'}V)`, `Vc ≤ ${c.spec.icAbsMaxV || '-'}V`, [tvsPart.ref], '浪涌过压防护有效');
  }
  if (c.topology !== 'halfbridge') {
    if (!fusePart) {
      record('OVP-02', '过压与浪涌保护', 'WARNING', '缺少输入过流保险丝 / PPTC', '未检测到保险丝', '入口配置自恢复保险丝或熔断器', ['J1'], '在入口增加 1812 PPTC 自恢复保险丝，防止后端短路起火');
    } else {
      record('OVP-02', '过压与浪涌保护', 'PASS', '输入过流保护 PPTC 已配置', `${fusePart.ref}(${fusePart.name})`, '入口具备过流保护', [fusePart.ref], '满足基础过流保护要求');
    }
  }

  // ---- HALF-BRIDGE INDUSTRIAL POWER STAGE RULES (HB-01 .. HB-04) ----
  if (c.topology === 'halfbridge') {
    const fets = effectiveParts.filter((p) => p.category === 'mosfet_n' || p.ref === 'Q1' || p.ref === 'Q2');
    if (fets.length) {
      const minVds = Math.min(...fets.map((f) => f.ratings?.vdsMaxV ?? 0).filter((v) => v > 0));
      const reqVds = c.mosfet?.vdsMinReqV ?? 126;
      const sev = minVds < c.spec.vbusMax * 1.25 ? 'CRITICAL' : minVds < reqVds ? 'WARNING' : 'PASS';
      record(
        'HB-01', '半桥功率管耐压', sev,
        sev === 'PASS' ? '半桥上下管 MOSFET 耐压降额充足（含感性关断尖峰裕量）' : '半桥 MOSFET 耐压余量不足（高概率雪崩击穿）',
        `MOS Vdss=${minVds}V vs VbusMax=${c.spec.vbusMax}V (${(minVds / c.spec.vbusMax).toFixed(2)}×)`,
        `≥ ${reqVds}V (≥ 1.5× VbusMax)`,
        fets.map((f) => f.ref),
        sev === 'PASS' ? '保持 ≥ 150V 大电流 MOSFET 选型' : '升级为 150V/200V 低 Rds(on) MOSFET 或降低母线电压'
      );
    }
    const shunts = effectiveParts.filter((p) => p.category === 'shunt' || String(p.ref || '').startsWith('RS'));
    if (shunts.length && c.currentSense) {
      const totalRatedW = shunts.reduce((acc, s) => acc + (s.ratings?.powerW || 2), 0);
      const rEff = 1 / shunts.reduce((acc, s) => acc + 1 / Math.max(0.001, s.ratings?.ohms || 0.01), 0);
      const pLoadW = Number((c.spec.iout * c.spec.iout * rEff).toFixed(2));
      const margin = totalRatedW / Math.max(0.01, pLoadW);
      const sev = margin < 1.1 ? 'CRITICAL' : margin < 1.8 ? 'WARNING' : 'PASS';
      record(
        'HB-02', '采样电阻热降额', sev,
        sev === 'PASS' ? '低端合金电流采样电阻阵列功耗降额充裕' : '低端电流采样电阻满载功耗超额（脱焊烧毁风险）',
        `${shunts.length}颗并联 Reff=${(rEff * 1000).toFixed(2)}mΩ，满载 ${pLoadW}W / 额定 ${totalRatedW}W (${margin.toFixed(2)}×)`,
        '额定功率 ≥ 1.8× 满载发热',
        shunts.map((s) => s.ref),
        sev === 'PASS' ? '4×10mΩ/2W 并联热裕量优良' : '增加 2512 合金电阻并联颗数或降低采样阻值'
      );
    }
    const pwrConns = effectiveParts.filter((p) => p.ref === 'J1' || p.ref === 'J2');
    if (pwrConns.length) {
      const minI = Math.min(...pwrConns.map((j) => j.ratings?.iMaxA ?? 0).filter((v) => v > 0));
      const sev = minI < c.spec.iout ? 'CRITICAL' : minI < c.spec.iout * 1.3 ? 'WARNING' : 'PASS';
      record(
        'HB-03', '大电流连接器', sev,
        sev === 'PASS' ? '功率输入/输出端子额定载流满足大电流工况' : '功率接线端子额定电流低于负载电流（过热熔化风险）',
        `端子额定 ${minI}A vs 负载 ${c.spec.iout}A (${(minI / c.spec.iout).toFixed(2)}×)`,
        `≥ ${(c.spec.iout * 1.3).toFixed(0)}A (推荐 XT60 60A)`,
        pwrConns.map((j) => j.ref),
        sev === 'PASS' ? 'XT60 60A 端子载流裕量充足' : '将 18A 5.08mm 端子更换为 XT60 / 铜鼻子等 ≥ 45A 功率接口'
      );
    }
    const rBoot = effectiveParts.find((p) => p.ref === 'R1');
    if (rBoot && rBoot.ratings?.ohms != null) {
      const sev = rBoot.ratings.ohms > 47 ? 'CRITICAL' : rBoot.ratings.ohms > 22 ? 'WARNING' : 'PASS';
      record(
        'HB-04', '自举驱动网络', sev,
        sev === 'PASS' ? '高边自举限流电阻阻值正确（充电快速稳定）' : '自举限流电阻阻值严重过大（高边驱动欠压烧管风险）',
        `R1 = ${rBoot.ratings.ohms}Ω`,
        '2.2Ω ~ 22Ω (典型 4.7Ω)',
        ['R1', 'D1', 'C4'],
        sev === 'PASS' ? '配合 US1M 1000V 超快二极管与 10uF 电容自举可靠' : '立即将错贴的 kΩ 级电阻更正为 4.7Ω~10Ω'
      );
    }
  }

  // ---- RULE 5: Feedback Voltage Accuracy (Buck / Boost) ----
  if (c.feedback) {
    const errAbs = Math.abs(c.feedback.errorPct);
    const sev = errAbs > 2.0 ? 'CRITICAL' : errAbs > 1.0 ? 'WARNING' : 'PASS';
    record(
      'FB-01', '反馈精度', sev,
      sev === 'PASS' ? 'E96 反馈分压理论误差达标' : '反馈分压输出误差偏大',
      `理论输出 ${c.feedback.voutActual}V（误差 ${c.feedback.errorPct}%）`,
      '|误差| ≤ 1.0%',
      ['R2', 'R3'],
      sev === 'PASS' ? '使用 1% 精度 0603 电阻即可' : '重新匹配 E96 1% 精密分压阻值对'
    );
  }

  // ---- RULE 6: Thermal Dissipation & Thermal Via Density ----
  const baseTj = c.postRegulator ? c.postRegulator.thermal.tjEstC : c.thermal?.tjEstC;
  const reqVias = c.pcbConstraints?.thermalVias || 4;
  if (baseTj != null) {
    // Account for real PCB cooling relief when solid GND plane(s) + sufficient thermal vias are present
    // (2-layer: ~22% thetaJA reduction; 4-layer solid IN1_GND + IN2_PWR + BOT_GND: ~32% reduction)
    const hasCopperCooling = Boolean(pcb.hasSolidBottomGndPour && pcb.thermalViasPlaced >= Math.max(4, reqVias));
    const is4LCooling = Boolean(hasCopperCooling && pcb.detectedLayerCount >= 4 && pcb.thermalViasPlaced >= 12);
    const coolFactor = is4LCooling ? 0.68 : (hasCopperCooling ? 0.78 : 1.0);
    const coolLabel = is4LCooling ? '含四层全铺铜+热过孔降温' : (hasCopperCooling ? '含双层铺铜+热过孔降温' : '裸板/无热过孔');
    const deltaT = baseTj - c.spec.taMaxC;
    const effTj = Number((c.spec.taMaxC + deltaT * coolFactor).toFixed(1));
    const tSev = effTj > 110 ? 'CRITICAL' : effTj > 90 ? 'WARNING' : 'PASS';
    record(
      'THM-01', '散热与温升', tSev,
      tSev === 'PASS' ? '功率器件结温裕量安全' : '功率器件估算结温偏高，需加强散热设计',
      `估算结温 Tj = ${effTj}°C（${coolLabel}，环温 ${c.spec.taMaxC}°C）`,
      'Tj ≤ 90°C (CRITICAL > 110°C)',
      c.topology === 'halfbridge' ? ['Q1', 'Q2'] : ['U1'],
      tSev === 'PASS' ? '保持当前散热铜皮与散热器设计' : '扩大顶/底层散热铜皮面积、增加热过孔阵列，或在高压差场景改用开关电源 Buck'
    );
  }
  if (diskPcb || pcbMetrics) {
    const viaSev = pcb.thermalViasPlaced < Math.max(2, Math.floor(reqVias * 0.5)) ? 'CRITICAL'
      : pcb.thermalViasPlaced < reqVias ? 'WARNING' : 'PASS';
    record(
      'THM-02', '散热与温升', viaSev,
      viaSev === 'PASS' ? 'PCB 散热过孔阵列数量达标' : 'PCB 散热过孔数量不足',
      `实测散热过孔 ${pcb.thermalViasPlaced} 个（GND 总过孔 ${pcb.gndViaCount} 个）`,
      `≥ ${reqVias} 个散热过孔`,
      ['U1', 'GND'],
      viaSev === 'PASS' ? '热通道连接底层大面积 GND 散热铜皮' : `在功率器件附近补足至少 ${reqVias} 个 0.3/0.6mm 热过孔`
    );
  }

  // ---- RULE 7: Output Ripple / Stability / Dropout ----
  if (c.outputCapacitor && c.spec.vRippleMaxMv) {
    const rip = c.outputCapacitor.estRippleTotalMv;
    const sev = rip > c.spec.vRippleMaxMv * 1.2 ? 'CRITICAL' : rip > c.spec.vRippleMaxMv ? 'WARNING' : 'PASS';
    record(
      'RIP-01', '纹波与稳定性', sev,
      sev === 'PASS' ? '估算输出纹波满足设计指标' : '估算输出纹波超过目标上限',
      `估算纹波 ${rip}mV`,
      `≤ ${c.spec.vRippleMaxMv}mV`,
      ['C4', 'C5'],
      sev === 'PASS' ? '纹波裕量充足' : '增加并联低 ESR 陶瓷输出电容或适当增大电感值'
    );
  } else if (c.postRegulator) {
    const m = c.postRegulator.operatingPoint.dropoutMarginV;
    const sev = m < 0 ? 'CRITICAL' : m < 0.3 ? 'WARNING' : 'PASS';
    record('RIP-01', '纹波与稳定性', sev, '整流滤波谷底电压与后级 LDO 压差裕量', `压差裕量 ${m}V（谷底 ${c.dcBus.vdcValleyMin}V）`, '≥ 0.3V', ['C1', 'U1'], sev === 'PASS' ? '全工况不掉压' : '增大 C1 滤波容值或提高输入交流电压');
  }

  // ---- RULE 8: PCB Power Trunk Trace Width vs IPC-2152 ----
  if (diskPcb || pcbMetrics) {
    const reqWidths = c.pcbConstraints?.minTraceWidthMil || {};
    const narrowNets = [];
    for (const [net, minReq] of Object.entries(reqWidths)) {
      if (['FB', 'EN', 'BST', 'GND', 'PGND', 'HIN', 'LIN', 'ISENSE'].includes(net)) continue; // GND/PGND use solid multi-layer pours
      const actual = pcb.trunkWidthByNet[net];
      if (actual == null) continue;
      // On 4-layer high-current boards with dual 2oz TOP + IN2 copper pours on the power net, allow 60mil+ TO-220 trunk necking
      const effReq = (c.topology === 'halfbridge' && pcb.detectedLayerCount >= 4 && ['VBUS', 'SW', 'Q2_S'].includes(net)) ? Math.min(minReq, 60) : minReq;
      if (actual < effReq * 0.70) {
        narrowNets.push({ net, sev: 'CRITICAL', msg: `${net}: 实测 ${actual}mil < 要求 ${effReq}mil` });
      } else if (actual < effReq * 0.95) {
        narrowNets.push({ net, sev: 'WARNING', msg: `${net}: 实测 ${actual}mil < 要求 ${effReq}mil` });
      }
    }
    if (narrowNets.length) {
      const worst = narrowNets.some((n) => n.sev === 'CRITICAL') ? 'CRITICAL' : 'WARNING';
      record(
        'PCB-01', 'PCB载流线宽', worst,
        '存在大电流功率网络干线宽度低于 IPC-2152 载流要求',
        narrowNets.map((n) => n.msg).join('；'),
        '满足 IPC-2152（ΔT ≤ 15°C）',
        narrowNets.map((n) => n.net),
        '加宽大电流走线或改用顶层局部功率铺铜，禁止使用细信号线承载功率电流'
      );
    } else {
      record(
        'PCB-01', 'PCB载流线宽', 'PASS',
        '大电流功率网络干线宽度满足 IPC-2152 载流要求',
        Object.entries(pcb.trunkWidthByNet).filter(([n]) => !['FB', 'EN', 'BST', 'GND'].includes(n)).map(([n, w]) => `${n}=${w}mil`).join(', ') || '已核验',
        '满足 IPC-2152',
        [],
        '功率干线载流裕量充足'
      );
    }

    // ---- RULE 8b (PCB-02): Standardized Inter-Net Track Clearance & Native DRC Rules ----
    if (pcb.minTrackToTrackClearanceMil != null) {
      const reqClr = c.topology === 'rectifier' ? 12 : 10;
      const clrSev = pcb.minTrackToTrackClearanceMil < 8 ? 'CRITICAL'
        : pcb.minTrackToTrackClearanceMil < reqClr ? 'WARNING' : 'PASS';
      record(
        'PCB-02', 'PCB安全线距规范', clrSev,
        clrSev === 'PASS' ? '跨网络干线安全间距符合分级电气规范' : '跨网络干线最小间距低于电源分级安全规范',
        `实测干线最小间距 ${pcb.minTrackToTrackClearanceMil}mil (${(pcb.minTrackToTrackClearanceMil * 0.0254).toFixed(2)}mm)，顶层功率铺铜=${pcb.topPowerPourCount}区`,
        `≥ ${reqClr}mil (Power 12mil / AC 20mil)`,
        [],
        clrSev === 'PASS' ? '线距裕量与制造良率优良' : '拉大不同电位干线间距并在 PCB_Drc 中固化网络类安全间距规则'
      );
    }

    // ---- RULE 8b-2 (PCB-03): Trace Routing Geometry — ZERO Acute Angles & Clean 45°/Orthogonal Routing ----
    if (pcb.routingQuality && pcb.routingQuality.totalSegments > 0) {
      const rq = pcb.routingQuality;
      const rqSev = rq.totalAcuteCount >= 3 ? 'CRITICAL'
        : (rq.totalAcuteCount > 0 || rq.oddAngleCount > 0) ? 'WARNING' : 'PASS';
      record(
        'PCB-03', '走线防锐角与45°工艺', rqSev,
        rqSev === 'PASS' ? '全部走线零锐角、零非标斜线且转角符合 135°/90° 工业规范' : '存在锐角走线或非标斜角短线（酸蚀陷阱与高频反射风险）',
        `锐角节点=${rq.acuteJointCount}，锐角T接=${rq.midAcuteCount}，非45°斜线=${rq.oddAngleCount}，90°直角弯=${rq.rightAngleBendCount}`,
        '0 锐角走线，0 非45°斜线（135° 钝角倒角优先）',
        (rq.acuteSamples || []).slice(0, 5).map((s) => `${s.net}@${s.deg}°`),
        rqSev === 'PASS' ? '走线角度与抗酸蚀工艺优良' : '开启严格 ≥135° 钝角路由与轴向焊盘引出，消除所有 <90° 锐角弯与斜角短桩'
      );
    }

    // ---- RULE 8c (DFM-01): True Component Physical Body Overlap & Hand-Soldering Clearance ----
    const bc = pcbMetrics?.bodyClearanceVerification || diskPcb?.padBodyClearanceVerification;
    if (bc && bc.checkedComponents > 1) {
      const dfmSev = bc.collisionCount > 0 ? 'CRITICAL'
        : (bc.minComponentGapMil != null && bc.minComponentGapMil < 35) ? 'WARNING' : 'PASS';
      const detail = bc.collisionCount > 0
        ? `存在 ${bc.collisionCount} 对器件实体叠压：${bc.bodyCollisions.map((c) => `${c.a}↔${c.b}(重叠${c.overlapMil}mil)`).join('；')}`
        : `0 叠压，实测器件实体最小间距 ${bc.minComponentGapMil}mil (${(bc.minComponentGapMil * 0.0254).toFixed(2)}mm)`;
      record(
        'DFM-01', '可制造性与焊接间距', dfmSev,
        dfmSev === 'PASS' ? '全部器件实体轮廓零叠压且满足手焊工艺间隙' : '存在器件实体轮廓叠压或过近（无法正常焊接/装配风险）',
        detail,
        '0 叠压且最小实体间距 ≥ 35mil (0.9mm)',
        bc.bodyCollisions.flatMap((c) => [c.a, c.b]),
        dfmSev === 'PASS' ? '器件间隙充裕，可直接手工焊接或 SMT 贴片' : '按真实封装 BBox 拉开相邻器件间距（端子/大电感/电解电容旁留 ≥ 60mil）'
      );
    }
  }

  // ---- RULE 9: EMI — SW Switch Node to FB Sensitive Trace Isolation ----
  if ((diskPcb || pcbMetrics) && c.pcbConstraints?.minSwToFbClearanceMil && pcb.minSwToFbMil != null) {
    const req = c.pcbConstraints.minSwToFbClearanceMil;
    const sev = pcb.minSwToFbMil < 20 ? 'CRITICAL' : pcb.minSwToFbMil < req ? 'WARNING' : 'PASS';
    record(
      'EMI-01', '电磁兼容(EMI)', sev,
      sev === 'PASS' ? 'SW 开关节点与 FB 敏感反馈走线隔离充足' : 'SW 高 dv/dt 节点距 FB 反馈走线过近（耦合振荡风险）',
      `实测最小间距 ${pcb.minSwToFbMil}mil (${(pcb.minSwToFbMil * 0.0254).toFixed(2)}mm)`,
      `≥ ${req}mil (${(req * 0.0254).toFixed(2)}mm)`,
      ['SW', 'FB'],
      sev === 'PASS' ? '反馈采样远离噪声源' : '将 FB 分压电阻移至远离 SW 和电感的安静区，重新绕线保持 ≥ 40mil 隔离'
    );
  }

  // ---- RULE 10: EMI — High-Frequency Hot-Loop Compactness ----
  if ((diskPcb || pcbMetrics) && pcb.hotLoopDistanceMil != null) {
    const maxD = c.pcbConstraints?.maxCinToIcDistanceMil || c.pcbConstraints?.maxCoutToDiodeDistanceMil || 220;
    const sev = pcb.hotLoopDistanceMil > maxD * 1.8 ? 'CRITICAL' : pcb.hotLoopDistanceMil > maxD * 1.25 ? 'WARNING' : 'PASS';
    record(
      'EMI-02', '电磁兼容(EMI)', sev,
      sev === 'PASS' ? '高频功率热环路布局紧凑' : '高频去耦/热环路器件距主控偏远（寄生电感与振铃风险）',
      `实测热环路核心间距 ${pcb.hotLoopDistanceMil}mil (${(pcb.hotLoopDistanceMil * 0.0254).toFixed(2)}mm)`,
      `≤ ${Math.round(maxD * 1.25)}mil`,
      ['C2', 'U1'],
      sev === 'PASS' ? '高频 di/dt 环路面积受控' : '将高频去耦电容（100nF/主滤波电容）紧贴主控 VIN/GND 或续流二极管引脚放置'
    );
  }

  // ---- RULE 10b (EMI-03): High-Impedance FB Node Compactness (TI-EVM Rule: R2/R3 right beside U1.FB!) ----
  if ((diskPcb || pcbMetrics) && c.feedback && pcb.fbTotalLenMil != null) {
    const fbSev = pcb.fbTotalLenMil > 900 ? 'CRITICAL' : pcb.fbTotalLenMil > 520 ? 'WARNING' : 'PASS';
    record(
      'EMI-03', '电磁兼容(EMI)', fbSev,
      fbSev === 'PASS' ? '高阻 FB 反馈节点走线短小紧凑（抗噪能力强）' : '高阻 FB 节点走线偏长（易拾取开关噪声）',
      `实测 FB 走线总长 ${pcb.fbTotalLenMil}mil (${(pcb.fbTotalLenMil * 0.0254).toFixed(1)}mm)`,
      '≤ 520mil (13.2mm，分压电阻紧贴 U1.FB 引脚)',
      ['FB', 'R2', 'R3'],
      fbSev === 'PASS' ? 'R2/R3 紧贴主控 FB 引脚，由低阻 VOUT 开尔文采样远端输出电容' : '将 R2/R3 移至紧邻 U1.FB 处，缩短高阻 FB 走线并延长低阻 VOUT 采样线'
    );
  }

  // ---- RULE 11: Solid Bottom (and 4-Layer Inner) GND Reference Plane Integrity ----
  if (diskPcb || pcbMetrics) {
    if (!pcb.hasSolidBottomGndPour) {
      record(
        'GND-01', '地平面完整度', 'CRITICAL',
        '底层缺少完整的 GND 参考平面铺铜',
        '底层 GND 铺铜 = 无',
        '强制底层完整实心 GND 铺铜',
        ['GND'],
        '在 Bottom Layer 创建整板实心 GND 铺铜并重建覆铜区域，降低回流阻抗与 EMI 辐射'
      );
    } else if (pcb.bottomNonGndTracks > 6) {
      record(
        'GND-01', '地平面完整度', 'WARNING',
        '底层非 GND 走线过多，存在切碎地回流平面风险',
        `底层非 GND 线段 ${pcb.bottomNonGndTracks} 条`,
        '≤ 6 条（尽量全顶层走线）',
        ['GND'],
        '优化器件摆放角度，将信号与功率走线集中在顶层，保持底层 GND 完整'
      );
    } else {
      const layerDetail = pcb.detectedLayerCount >= 4
        ? `4层板(IN1实心GND=${pcb.innerGndPourCount}区 + IN2电源层=${pcb.innerPowerPourCount}区 + 底层实心GND)，底层非GND线段=${pcb.bottomNonGndTracks}条`
        : `实心铺铜=已建，底层非 GND 线段仅 ${pcb.bottomNonGndTracks} 条`;
      record(
        'GND-01', '地平面完整度', 'PASS',
        pcb.detectedLayerCount >= 4 ? '四层板内电层+底层完整实心 GND 参考平面已就绪' : '底层完整实心 GND 参考平面已就绪且回流未受损',
        layerDetail,
        '实心铺铜且非 GND ≤ 6 条',
        ['GND'],
        pcb.detectedLayerCount >= 4 ? '四层紧耦合参考地平面，高频开关回流阻抗极低' : '参考地回流路径优良'
      );
    }
  }

  // ---- RULE 12: Live EDA DRC & Ratlines Closure ----
  if (edaVerification) {
    const rats = edaVerification.ratlinesTotal ?? 0;
    const drcCnt = edaVerification.drcCount ?? 0;
    const sev = rats > 0 || drcCnt > 0 ? 'CRITICAL' : 'PASS';
    record(
      'EDA-01', 'EDA原生闭环校验', sev,
      sev === 'PASS' ? '嘉立创 EDA 实测 0 飞线、0 DRC 错误' : '嘉立创 EDA 存在未连飞线或 DRC 违规',
      `飞线=${rats}，DRC错误组=${drcCnt}`,
      '0 飞线 & 0 DRC',
      [],
      sev === 'PASS' ? '可直接导出 Gerber/BOM 打样' : '修复未布通网络或 DRC 间距错误后重新复验'
    );
  }

  const summary = {
    totalChecks: findings.length,
    critical: findings.filter((f) => f.severity === 'CRITICAL').length,
    warning: findings.filter((f) => f.severity === 'WARNING').length,
    pass: findings.filter((f) => f.severity === 'PASS').length,
    verdict: findings.some((f) => f.severity === 'CRITICAL') ? 'FAIL' : findings.some((f) => f.severity === 'WARNING') ? 'PASS_WITH_WARNINGS' : 'PASS',
  };

  const preFabChecklist = buildPreFabHumanChecklist({ c, effectiveParts, pcb, findings });

  return {
    auditedAt: new Date().toISOString(),
    topology: c.topology,
    eprj3Path: eprj3Path || null,
    summary,
    pcbSnapshot: pcb,
    findings,
    preFabChecklist,
  };
}

/**
 * Dynamically builds a concise, high-signal Pre-Fab Human Sign-Off Checklist
 * ("ERC/DRC 0 errors != safe to fabricate blindly") tailored to the actual
 * power topology, voltage/current stress, and any active audit warnings.
 */
function buildPreFabHumanChecklist({ c, effectiveParts = [], pcb = {}, findings = [] }) {
  const items = [];
  const add = (priority, area, targets, checkMethod) => {
    items.push({ priority, area, targets, checkMethod });
  };

  const blockers = findings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'WARNING');
  if (blockers.length) {
    add(
      'P0',
      '优先清零未闭环告警',
      blockers.slice(0, 6).map((b) => b.id).join(' / '),
      `本次审查存在 ${blockers.length} 项 CRITICAL/WARNING，发板前务必逐项整改并重跑 audit 复验清零。`
    );
  }

  const spec = c.spec || {};
  const layers = pcb.detectedLayerCount || Number(spec.layers || 2);
  const copperOz = Number(spec.copperOz || 1);
  const hasPart = (ref) => effectiveParts.some((p) => p.ref === ref);

  if (c.topology === 'halfbridge') {
    const vbusMax = spec.vbusMax ?? spec.vbusNom ?? 80;
    const iout = spec.iout ?? 30;
    const deadNs = spec.deadTimeMinNs ?? 600;
    add(
      'P1',
      '高压母线极性与器件耐压',
      'J1 (XT60), Q1/Q2, C1/C2/C3',
      `核对 XT60 正负极丝印与极性防呆；确认 Q1/Q2 VDS 耐压（≥ ${Math.ceil(vbusMax * 1.5)}V）、电解电容 C1/C2 负白边方向及 C3 薄膜吸收电容耐压。`
    );
    add(
      'P1',
      '半桥死区互锁与默认关断',
      'U1 (EG2106), R11/R12, J4',
      `核对驱动芯片 HIN/LIN/SD 逻辑极性与手册一致，确认 R11/R12 上电默认下拉关断，MCU 侧强制设置 ≥ ${deadNs}ns 硬件死区防上下管直通。`
    );
    add(
      'P1',
      '自举回路与栅极驱动路径',
      'D1, C4, R1/R2, D2/D3',
      '核对快恢复二极管 D1 阴极朝向 VB、自举电容 C4 紧贴 VB-VS 且耐压 ≥ 25V，以及栅极快关二极管 D2/D3 反向加速方向无反贴。'
    );
    add(
      'P1',
      '大电流路径、2oz 叠层与采样均流',
      'Q1/Q2, R5~R8, J2',
      `按 ${layers} 层 ${copperOz}oz 工艺下单；对照封装核对 Q1/Q2 1 脚 G-D-S 顺序及散热片绝缘，确认 4 颗 2512 合金电阻并联均流与 ${iout}A 铜箔开窗加锡需求。`
    );
    add(
      'P1',
      'PGND/GND 星形隔离与内电层间距',
      'IN1_GND, IN2_PWR, R9',
      '在嘉立创 2D 逐层视图复核功率地 PGND 与信号地 GND 仅单点星形汇接，IN2 电源层 VBUS/SW/PGND 三块铜岛间距满足 80V+ 高压安全要求。'
    );
    add(
      'P2',
      '封装方向、测试点与结构防呆',
      'BOM C编号, XT60/XH2.54, M3',
      '在嘉立创 3D 视图抽检所有贴片 IC/二极管 1 脚圆点与立创 SMT 坐标旋转角，确认 XT60/排针朝向板边无干涉、M3 安装孔周围铜皮净空。'
    );
  } else if (c.topology === 'buck') {
    const vinMax = spec.vinMax ?? spec.vinNom ?? 12;
    const vout = spec.vout ?? 5;
    const iout = spec.iout ?? 2;
    const hasPmos = Boolean(spec.reversePolarityMosfet) || hasPart('Q1');
    const hasPostLdo = Boolean(spec.postLdoVout) || hasPart('U2');
    add(
      'P1',
      hasPmos ? '输入极性、P-MOS 防反接与过压钳位' : '输入极性、保险丝与 TVS 钳位',
      hasPmos ? 'J1, F1, D1, Q1, ZD1' : 'J1, F1, D1',
      hasPmos
        ? `核对 J1 正负丝印与 D1 阴极方向；重点核对 P-MOSFET Q1 的 S/D 引脚方向（体二极管须顺向导通至 VIN）及稳压管 ZD1 阴极朝向 VIN、耐压覆盖 ${vinMax}V。`
        : `核对 J1 正负丝印、F1 额定电流与 D1 (TVS) 阴极丝印方向，确保输入反接/浪涌钳位电压低于主控芯片绝对耐压上限。`
    );
    add(
      'P1',
      '主控芯片 1 脚方向与使能/自举配置',
      'U1, C3 (BST), R1/R5',
      '对照数据手册核对 U1 引脚 1 圆点与封装焊盘映射，确认 BST 电容连接在 SW-BST 之间、EN（或 UVLO 分压 R1/R5）阈值覆盖最小输入电压。'
    );
    add(
      'P1',
      '高频开关热环路与凯尔文 FB 采样',
      'C2, L1, R2/R3, FB',
      `复核高频去耦电容 C2 紧贴 U1.VIN/GND、电感 L1 贴近 U1.SW；确认 R2/R3 靠近 U1.FB 引脚且采样线从末级输出电容引出，避开 L1 磁场下方。`
    );
    add(
      'P1',
      hasPostLdo ? `主轨 ${vout}V 与后级 ${spec.postLdoVout || 3.3}V LDO 输出校验` : `输出 ${vout}V/${iout}A 滤波电容与极性丝印`,
      hasPostLdo ? 'C4~C8, U2, J2, J3, LED1/LED2' : 'C4/C5/C6, J2',
      hasPostLdo
        ? `核对 J2(${vout}V) 与 J3(${spec.postLdoVout || 3.3}V) 丝印标注及 U2 (LDO) 1/2/3 引脚顺序（GND/VOUT/VIN 极易接反），确认双色上电 LED 阴极方向。`
        : `核对 J2 输出正负丝印、输出电容耐压与实测 DC-Bias 后有效容值，确认首次上电空载/轻载纹波测点（TP_VOUT/TP_GND）易探针接触。`
    );
    add(
      'P1',
      `${layers} 层载流铜皮、热过孔与零锐角核验`,
      layers >= 4 ? 'TOP, IN1_GND, IN2_PWR, BOT' : 'TOP 铜岛, BOT GND, Vias',
      `在 2D 逐层视图核对 VIN/SW/VOUT 铜皮与焊盘满连无颈缩，确认 ${iout}A 级路径换层过孔充足、0 锐角走线（PCB-03）及 U1 底部散热过孔回流顺畅。`
    );
    add(
      'P2',
      '3D 实体干涉、手焊间隙与打样工艺',
      'BOM C编号, J1/J2, L1, M3',
      '打开嘉立创 3D 预览核对电感/端子高度与插拔净空、M3 螺丝头禁布区，核对导出的 BOM C 编号与贴片坐标文件 1 脚朝向后再下单。'
    );
  } else if (c.topology === 'boost') {
    const vout = spec.vout ?? 12;
    const iout = spec.iout ?? 0.5;
    add('P1', '续流肖特基极性与耐压', 'D1, SW, VOUT', `核对 D1 阴极（白杠）朝向 VOUT，反向耐压与正向电流覆盖 ${vout}V 输出及峰值电感电流。`);
    add('P1', '升压输出热环路与滤波电容', 'D1, C3/C4, GND', '确认输出高频滤波电容紧贴 D1 阴极与 U1.GND 形成最小面积热环路，电容耐压 ≥ 1.5×VOUT。');
    add('P1', '主控 1 脚方向与 FB 分压精度', 'U1, R2/R3, FB', `对照手册核对 U1 1 脚圆点、FB 基准电压与 R2/R3 1% 精度阻值，确保输出电压精确收敛至 ${vout}V。`);
    add('P1', '输入大电流路径与电感饱和裕量', 'J1, F1, L1, VIN/SW', `升压拓扑输入电流高于输出（${iout}A 输出对应更高输入峰值电流），复核 L1 饱和电流、VIN/SW 线宽及热过孔充足。`);
    add('P1', 'SW 与高阻 FB 隔离及底层地完整度', 'SW, FB, BOT GND', '在 2D 视图核对 FB 走线远离 SW 节点与电感底部，底层实心 GND 无大面积割裂。');
    add('P2', '3D 实体封装与端子丝印防呆', 'BOM C编号, J1/J2, M3', '在嘉立创 3D 视图检查二极管/IC 1 脚朝向、输入输出正负丝印及安装孔周围净空。');
  } else if (c.topology === 'rectifier') {
    const vacMax = spec.vacRmsMax ?? spec.vacRmsNom ?? 7.5;
    const vout = spec.regulatedVout ?? 5;
    add('P1', 'AC 初级与 DC 次级物理隔离禁铜', 'J1, F1, BR1, Keepout', `核对交流初级侧（${vacMax}Vrms）顶底层物理禁铜区与丝印警戒线，确保 AC_L/AC_N 间及初级对次级 GND 爬电间隙充足。`);
    add('P1', '整流桥 AC/+/− 引脚极性', 'BR1, AC_L/AC_N, VRECT', '逐脚对照封装手册确认整流桥 ~ / ~ / + / - 四个焊盘与丝印一一对应，严禁正负反接导致电容爆裂。');
    add('P1', '高压大滤波电解电容耐压与极性', 'C1/C2, VRECT', '核对母线滤波电解电容长脚/白边负极与 PCB 丝印一致，额定耐压留足工频峰值波动裕量。');
    add('P1', '后级 LDO 引脚序与散热铜皮', 'U1, VRECT, VOUT', `核对 LDO (输出 ${vout}V) 的 VIN/GND/VOUT 引脚顺序与大散热铜皮面积，评估满载温升必要时预留散热片空间。`);
    add('P1', '交流保险丝与浪涌保护', 'F1, D1/RV1', '确认交流入口串联保险丝额定分断能力，初次通电务必先经隔离变压器或限流电源上电测试。');
    add('P2', '3D 实体干涉与手焊间隙', 'BOM C编号, J1/J2, M3', '在 3D 视图复核接线端子、电解电容高度与手焊间距，核对 BOM 立创 C 编号后再下单。');
  } else {
    const vinMax = spec.vinMax ?? 5.5;
    const vout = spec.vout ?? 3.3;
    const iout = spec.iout ?? 0.5;
    add('P1', 'LDO 引脚序核验（极易接错）', 'U1, VIN/GND/VOUT', '逐脚对照具体型号规格书核对 SOT-223 / SOT-23 引脚 1/2/3/Tab 归属（不同厂家 LDO 引脚序差异极大）。');
    add('P1', '压差功耗与散热铜皮面积', 'U1, Copper Pour, Vias', `复核最高压差 (${vinMax}V → ${vout}V @ ${iout}A) 下芯片结温，确保 Tab 焊盘直连大面积铜皮与阵列散热过孔。`);
    add('P1', '输入/输出电容 ESR 与稳定度', 'C1/C2, C3/C4', '确认输出电容贴近 U1 引脚放置且容值/ESR 落在 LDO 规格书稳定区（避免震荡）。');
    add('P1', '输入极性与过压保护', 'J1, F1, D1', '核对输入接口正负丝印与保护器件方向，确保最高输入电压不超过 LDO 绝对耐压。');
    add('P1', '地平面回流与线宽', 'VIN, VOUT, GND', '复核大电流主干线宽及 0 锐角走线，底层保持完整实心 GND 参考平面。');
    add('P2', '3D 实体与贴片方向复核', 'BOM C编号, J1/J2, M3', '在嘉立创 3D 预览核对极性丝印、端子朝向及 BOM 现货 C 编号后再打样。');
  }

  return items;
}

function renderAuditMarkdown(report, title = 'PowerEDA 电源专项审查报告') {
  const icon = { CRITICAL: '🔴 CRITICAL', WARNING: '🟡 WARNING', PASS: '🟢 PASS' };
  const lines = [
    `# ${title}`,
    '',
    `- **审查结论**：\`${report.summary.verdict}\`（严重问题 **${report.summary.critical}** / 警告 **${report.summary.warning}** / 通过 **${report.summary.pass}**，共 ${report.summary.totalChecks} 项）`,
    `- **电源拓扑**：\`${report.topology.toUpperCase()}\``,
    report.eprj3Path ? `- **审查工程**：\`${report.eprj3Path}\`` : null,
    '',
    '| 规则 | 维度 | 等级 | 检查项 | 实测值 | 工程标准 | 整改建议 |',
    '|---|---|---|---|---|---|---|',
  ].filter((x) => x !== null);

  for (const f of report.findings) {
    lines.push(`| ${f.id} | ${f.category} | ${icon[f.severity]} | ${f.title} | ${f.measured} | ${f.threshold} | ${f.advice} |`);
  }

  if (Array.isArray(report.preFabChecklist) && report.preFabChecklist.length) {
    lines.push(
      '',
      '## 发板前人工必核重点清单（ERC/DRC 0 报错 ≠ 可直接打板）',
      '',
      '> 即使自动审查与嘉立创原生 DRC 全部清零，下单打样 / SMT 贴片前仍建议结合原理图、器件手册与嘉立创 2D/3D 视图人工复核以下重点位置：',
      ''
    );
    for (const item of report.preFabChecklist) {
      lines.push(`- [ ] **[${item.priority}] ${item.area}**（重点位号/区域：\`${item.targets}\`）— ${item.checkMethod}`);
    }
  }

  return lines.join('\n') + '\n';
}

module.exports = { auditPowerDesign, buildPreFabHumanChecklist, renderAuditMarkdown };
