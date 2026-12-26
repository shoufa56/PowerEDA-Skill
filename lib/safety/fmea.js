'use strict';

/**
 * Pre-Fabrication Safety Review — Single-Point Fault Analysis & Protection Coordination (SAFE-08 ~ SAFE-14).
 *
 * Generates a structured FMEA table covering:
 *  - SAFE-08: Overall Single-Point Fault Analysis summary
 *  - SAFE-09: Overcurrent & Short-Circuit Protection
 *  - SAFE-10: Overvoltage Protection (TVS/OVP) Failure Analysis
 *  - SAFE-11: Reverse-Polarity Protection Failure Analysis
 *  - SAFE-12: Feedback Loop Open & Short Analysis (output runaway voltage risk!)
 *  - SAFE-13: Over-Temperature Protection (OTP) Failure Analysis
 *  - SAFE-14: Fuse & Protection Device Coordination (voltage rating, breaking capacity, I²t)
 */

function isPos(v) {
  return v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;
}

function runFmeaSafetyChecks({ spec, calc, parts = [], safetyProfile = {} }) {
  const topology = calc?.topology || spec?.topology || 'unknown';
  const findings = [];
  const fmea = [];

  const hasCat = (cat) => parts.some((p) => p.category === cat);
  const findPart = (pred) => parts.find(pred);

  const fuse = findPart((p) => p.category === 'fuse' || /^F\d/i.test(p.ref || ''));
  const tvs = findPart((p) => p.category === 'tvs' || /SM[ABC]J|TVS/i.test(p.name || ''));
  const revMos = findPart((p) => p.category === 'mosfet_p' || (p.role && /防反接/.test(p.role)));
  const zener = findPart((p) => p.category === 'zener' || /^ZD\d/i.test(p.ref || ''));
  const shunts = parts.filter((p) => p.category === 'shunt' || /^RS\d/i.test(p.ref || ''));
  const fets = parts.filter((p) => p.category === 'mosfet_n' || /^Q\d/i.test(p.ref || ''));
  const rTop = findPart((p) => p.ref === 'R2' && (topology === 'buck' || topology === 'boost'));
  const rBot = findPart((p) => p.ref === 'R3' && (topology === 'buck' || topology === 'boost'));

  const vInMax = Number(
    topology === 'halfbridge' ? (spec.vbusMax || spec.vbusNom || 80)
      : topology === 'rectifier' ? ((spec.vacRmsMax || spec.vacRmsNom || 9) * Math.SQRT2)
        : (spec.vinMax || spec.vinNom || 12)
  );
  const poutW = Number(calc?.operatingPoint?.poutMaxW || (Number(spec.vout || spec.regulatedVout || spec.vbusNom || 5) * Number(spec.iout || 1)));

  function pushFmea(row) {
    fmea.push(row);
  }

  function add(id, status, title, measured, threshold, affected, advice, source, basis) {
    findings.push({
      id,
      category: '单点故障与保护',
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

  // ---- SAFE-09: Overcurrent & Short-Circuit Protection ----
  const hasIcOcp = topology === 'buck' || topology === 'boost' || topology === 'ldo' || topology === 'rectifier';
  const hasHardwareOcp = Boolean(fuse) || shunts.length > 0 || Boolean(safetyProfile.externalOcp);
  let safe09Status = 'PASS';
  if (!fuse && !safetyProfile.upstreamFuse && topology !== 'ldo') {
    safe09Status = poutW >= 50 ? 'CRITICAL' : 'WARNING';
  } else if (topology === 'halfbridge' && shunts.length > 0 && !safetyProfile.mcuOcpHardwareTripVerified) {
    safe09Status = 'WARNING';
  }

  pushFmea({
    id: 'FMEA-01',
    ruleId: 'SAFE-09',
    faultMode: '输出端硬短路 / 功率管直通',
    cause: '负载短路、焊锡桥接或驱动死区失效',
    effect: '母线大电流过流、铜箔烧毁、器件炸裂起火风险',
    existingMitigation: [
      fuse ? `输入保险丝 ${fuse.ref} (${fuse.name || fuse.supplierId})` : null,
      shunts.length ? `${shunts.length} 颗并联采样电阻 (${shunts.map((s) => s.ref).join('/')})` : null,
      hasIcOcp ? '主控芯片内部逐周期限流/打嗝保护' : null,
      safetyProfile.upstreamFuse ? '外部前级熔断器' : null,
    ].filter(Boolean).join(' + ') || '无显式硬件过流切断器件',
    severity: safe09Status === 'CRITICAL' ? 'HIGH' : safe09Status === 'WARNING' ? 'MEDIUM' : 'LOW',
    residualRisk: safe09Status === 'PASS' ? '需实测输出短路打嗝与恢复波形' : '缺少可靠硬件熔断或快速硬关断闭环',
  });

  add(
    'SAFE-09', safe09Status,
    safe09Status === 'PASS' ? '具备硬件过流与短路保护路径' : safe09Status === 'CRITICAL' ? '大功率回路缺少输入熔断/硬件过流切断保护' : '过流/短路保护存在未闭环风险（需确认快速切断机制）',
    `fuse=${fuse ? fuse.ref : '无'}，采样电阻=${shunts.length} 颗，IC限流=${hasIcOcp ? '有' : '无'}，功率=${poutW.toFixed(1)}W`,
    '大功率回路必须配置物理熔断器 + 快速过流保护',
    fuse ? [fuse.ref] : ['VIN', 'VBUS'],
    safe09Status === 'PASS' ? '首板须执行输出硬短路与限流恢复实测' : topology === 'halfbridge' ? '80V/30A 母线须在输入端串接直流高分断熔断器，并核实 ISENSE 硬件比较器/MCU 刹车响应时间（<2μs）' : '在输入端串联与负载匹配的保险丝/PPTC',
    'BOM+拓扑FMEA',
    '单点故障短路切断能力评估'
  );

  // ---- SAFE-10: Overvoltage Protection Failure Analysis ----
  let safe10Status = 'PASS';
  if (!tvs) {
    safe10Status = vInMax >= 15 || poutW >= 20 ? 'CRITICAL' : 'WARNING';
  } else if (!isPos(tvs.ratings?.vcMaxV)) {
    safe10Status = 'UNKNOWN';
  } else if (calc?.spec?.icAbsMaxV && Number(tvs.ratings.vcMaxV) >= Number(calc.spec.icAbsMaxV)) {
    safe10Status = 'CRITICAL';
  } else if (!fuse && !safetyProfile.upstreamFuse) {
    // TVS fails short under sustained overvoltage; without a fuse, shorted TVS can burn the PCB!
    safe10Status = 'WARNING';
  }

  pushFmea({
    id: 'FMEA-02',
    ruleId: 'SAFE-10',
    faultMode: '输入浪涌/持续过压或 TVS 击穿短路',
    cause: '热插拔尖峰、感性反电动势或误接高压电源',
    effect: tvs ? 'TVS 钳位失败或持续过压导致 TVS 短路发热起火' : '无钳位器件，主控芯片/MOSFET 直接过压雪崩击穿',
    existingMitigation: tvs
      ? `${tvs.ref} (${tvs.name || tvs.supplierId}, Vc=${tvs.ratings?.vcMaxV ?? '未知'}V)${fuse ? ` + 前级 ${fuse.ref} 熔断` : '（缺前级保险丝配合）'}`
      : '无输入 TVS 钳位保护',
    severity: safe10Status === 'CRITICAL' || safe10Status === 'UNKNOWN' ? 'HIGH' : safe10Status === 'WARNING' ? 'MEDIUM' : 'LOW',
    residualRisk: tvs && fuse ? '持续过压时依赖保险丝及时断开' : '持续过压下存在器件烧毁/起火风险',
  });

  add(
    'SAFE-10', safe10Status,
    safe10Status === 'PASS' ? '输入过压钳位与 TVS 短路失效后备熔断完整'
      : safe10Status === 'UNKNOWN' ? 'TVS 关键钳位参数缺失，无法验证过压保护有效性'
        : safe10Status === 'CRITICAL' ? '缺少输入过压保护或 TVS 钳位电压超出后级绝对耐压'
          : 'TVS 缺少前级保险丝配合（TVS 击穿短路时存在烧板风险）',
    tvs ? `TVS=${tvs.ref}(Vc=${tvs.ratings?.vcMaxV ?? '缺失'}V vs 耐压上限=${calc?.spec?.icAbsMaxV ?? 'N/A'}V)，前级熔断=${fuse ? fuse.ref : (safetyProfile.upstreamFuse ? '外部' : '无')}` : '无 TVS',
    'TVS Vc < 被保护器件绝对耐压，且上游串联保险丝防止 TVS 短路起火',
    tvs ? [tvs.ref] : ['VIN'],
    safe10Status === 'PASS' ? '确认 TVS 阴极方向正确且贴近输入端子' : '补齐匹配耐压的 TVS 并在其上游串联熔断器/PPTC',
    'BOM+拓扑FMEA',
    'TVS 开路/短路失效模式分析'
  );

  // ---- SAFE-11: Reverse-Polarity Protection Failure Analysis ----
  const isAcInput = topology === 'rectifier';
  let safe11Status = 'PASS';
  if (isAcInput) {
    safe11Status = 'N/A';
  } else if (revMos) {
    // Active P-MOSFET reverse polarity: check VGS clamp Zener when Vin > 16V
    if (vInMax > 16 && !zener) safe11Status = 'CRITICAL';
    else if (isPos(revMos.ratings?.vdsMaxV) && Number(revMos.ratings.vdsMaxV) < vInMax * 1.25) safe11Status = 'CRITICAL';
    else safe11Status = 'PASS';
  } else if (topology === 'halfbridge' && parts.some((p) => /XT60/i.test(p.name || ''))) {
    // XT60 keyed connector provides mechanical keying, but no electronic reverse protection if wired backwards
    safe11Status = 'WARNING';
  } else if (tvs && fuse) {
    // Shunt TVS + Fuse crowbar provides crude reverse protection (blows fuse)
    safe11Status = 'WARNING';
  } else {
    safe11Status = poutW >= 30 ? 'CRITICAL' : 'WARNING';
  }

  pushFmea({
    id: 'FMEA-03',
    ruleId: 'SAFE-11',
    faultMode: '直流输入电源反接',
    cause: '现场接线端子正负极接反',
    effect: revMos ? 'P-MOSFET 关断阻断反向电流（需防栅极过压与体二极管反装）' : '无主动防反接，反接电流经 TVS/电解电容/体二极管短路烧板',
    existingMitigation: isAcInput
      ? '交流输入经整流桥自然无关极性'
      : revMos
        ? `主动 P-MOSFET ${revMos.ref}${zener ? ` + 稳压管 ${zener.ref} Vgs 钳位` : '（缺 Vgs 钳位稳压管）'}`
        : tvs && fuse
          ? `并联 TVS(${tvs.ref}) + 保险丝(${fuse.ref}) 撬棒熔断`
          : '仅依赖机械防呆或无防反接保护',
    severity: safe11Status === 'CRITICAL' ? 'HIGH' : safe11Status === 'WARNING' ? 'MEDIUM' : 'LOW',
    residualRisk: safe11Status === 'PASS' || safe11Status === 'N/A' ? '低（须核对 MOS S/D 方向与丝印）' : '反接将导致熔断器动作或电解电容/IC 损坏',
  });

  add(
    'SAFE-11', safe11Status,
    safe11Status === 'N/A' ? '交流整流输入无直流反接失效模式'
      : safe11Status === 'PASS' ? '具备主动 P-MOSFET 防反接与栅极保护'
        : safe11Status === 'CRITICAL' ? '高功率直流输入缺少防反接保护或防反接 MOS 耐压/Vgs 保护不足'
          : '未配置主动防反接电路（依赖机械防呆或 TVS+保险丝撬棒）',
    isAcInput ? 'AC 输入' : `revMos=${revMos ? revMos.ref : '无'}，Zener=${zener ? zener.ref : '无'}，VinMax=${vInMax}V`,
    '直流输入建议主动 P-MOSFET（配 Vgs 钳位）或机械防呆+上游熔断',
    revMos ? [revMos.ref] : ['J1'],
    safe11Status === 'PASS' || safe11Status === 'N/A' ? '上电前复核端子丝印与 P-MOS 体二极管方向' : '工业/现场接线场景建议增加防反接 P-MOSFET 或明确标示不可反接警示',
    'BOM+拓扑FMEA',
    '反接故障模式与栅极击穿分析'
  );

  // ---- SAFE-12: Feedback Loop Open & Short Analysis ----
  const hasFeedbackDivider = topology === 'buck' || topology === 'boost';
  if (!hasFeedbackDivider) {
    add(
      'SAFE-12', 'N/A',
      '非外置电阻分压闭环拓扑，无 FB 分压开路飞压风险',
      `topology=${topology}`,
      '适用于带外置 FB 分压电阻的 Buck / Boost 开关电源',
      [],
      topology === 'halfbridge' ? '半桥为开环/外部 MCU 闭环驱动，须核对外部控制器过压/失控保护' : '固定输出 LDO 内部集成反馈分压',
      '拓扑判定',
      '明确不适用依据：无外置 FB 分压网络'
    );
  } else {
    const hasOutOvp = Boolean(safetyProfile.outputOvpClamp) || parts.some((p) => p.ref && /^D_OVP|ZD_OUT/i.test(p.ref));
    const hasFbParts = Boolean(rTop && rBot);
    // Single-point fault: if bottom FB resistor R3 opens, FB -> Vout? Wait: if R3 (to GND) opens, FB pulls to Vout -> IC shuts off (safe).
    // If TOP FB resistor R2 (Vout->FB) opens or FB shorts to GND, FB -> 0V -> IC drives max duty cycle -> Vout shoots up to Vin (Buck) or >Vout_max (Boost)!!
    const runawayDesc = topology === 'boost'
      ? 'R2 开路或 FB 对地短路时，Boost 占空比拉满，输出电压飙升至击穿电容/二极管/负载！'
      : `R2 开路或 FB 对地短路时，Buck 占空比拉满，输出电压飙升至接近 VinMax(${vInMax}V)，可能烧毁后级 ${spec.vout}V 负载！`;
    const safe12Status = !hasFbParts ? 'CRITICAL' : hasOutOvp ? 'PASS' : 'WARNING';

    pushFmea({
      id: 'FMEA-04',
      ruleId: 'SAFE-12',
      faultMode: '反馈上分压电阻 R2 开路 / FB 引脚对地短路',
      cause: '电阻虚焊、机械裂纹或锡渣短路',
      effect: runawayDesc,
      existingMitigation: hasOutOvp ? '输出端独立 OVP 钳位/保护电路' : '仅依赖 IC 内部过压保护（无独立输出侧钳位）',
      severity: topology === 'boost' && !hasOutOvp ? 'HIGH' : 'MEDIUM',
      residualRisk: hasOutOvp ? '低' : '单点开路可致输出过压损坏后级负载，高可靠负载建议加输出侧 TVS/Crowbar OVP',
    });

    add(
      'SAFE-12', safe12Status,
      safe12Status === 'PASS' ? '反馈开/短路故障具备独立输出过压后备保护'
        : safe12Status === 'CRITICAL' ? '缺少反馈分压电阻 R2/R3，闭环失效'
          : '反馈上分压 R2 开路或 FB 短路存在输出飞压风险（无独立输出侧 OVP 钳位）',
      `R2=${rTop ? rTop.ref : '缺失'}，R3=${rBot ? rBot.ref : '缺失'}，独立输出 OVP=${hasOutOvp ? '有' : '无'}`,
      '评估 R2/R3 开路与 FB 短路后果，高价值负载建议增加输出侧 OVP 钳位',
      ['R2', 'R3', 'U1'],
      runawayDesc + ' 确认 R2/R3 焊盘远离板边机械应力区；若后级接昂贵精密芯片，建议在 VOUT 增加 TVS/OVP 钳位。',
      'BOM+拓扑FMEA',
      '反馈分压单点开/短路失效分析'
    );
  }

  // ---- SAFE-13: Over-Temperature Protection (OTP) Failure Analysis ----
  const hasDiscretePowerFets = topology === 'halfbridge' && fets.length > 0;
  const hasTempSensor = Boolean(safetyProfile.hasNtcOtp) || parts.some((p) => /NTC|TMP|LM75/i.test(p.name || p.ref || ''));
  let safe13Status = 'PASS';
  if (hasDiscretePowerFets && !hasTempSensor) {
    // EG2106 has no thermal sensing of external TO-220 MOSFETs Q1/Q2!
    safe13Status = 'WARNING';
  }

  pushFmea({
    id: 'FMEA-05',
    ruleId: 'SAFE-13',
    faultMode: '散热失效 / 堵风 / 散热器松动导致过温热失控',
    cause: '环境高温、导热垫漏装或过载持续运行',
    effect: hasDiscretePowerFets ? '分立 MOSFET Q1/Q2 结温失控烧毁（驱动芯片 U1 无法感知 MOS 温度）' : '主控芯片触发内部 OTP 关断（若外部电感/二极管过热则无保护）',
    existingMitigation: hasTempSensor ? '独立 NTC/温度传感器过温关断' : (hasDiscretePowerFets ? '无分立功率管过温检测' : '主控芯片集成内部过温关断 (OTP)'),
    severity: hasDiscretePowerFets && !hasTempSensor ? 'HIGH' : 'LOW',
    residualRisk: hasDiscretePowerFets && !hasTempSensor ? '高功率散热异常时无法自动保护关断' : '需在满载高温工况实测壳温验证 OTP 裕量',
  });

  add(
    'SAFE-13', safe13Status,
    safe13Status === 'PASS' ? '主控具备内部 OTP 或板载独立过温保护' : '分立功率管缺少独立温度监测/过温关断（散热异常易热失控）',
    `分立大功率MOS=${hasDiscretePowerFets ? '是(Q1/Q2)' : '否'}，板载NTC/OTP=${hasTempSensor ? '有' : '无'}`,
    '大功率分立功率级建议配置贴近散热器的 NTC/温控开关接入使能/关断回路',
    hasDiscretePowerFets ? ['Q1', 'Q2'] : ['U1'],
    safe13Status === 'PASS' ? '满载温升实测须保留 ≥ 20°C 距 OTP 触发点的设计裕量' : '建议在散热器上安装 NTC 接入 MCU 过温保护，禁止在无温控与无散热器条件下长期满载运行',
    'BOM+拓扑FMEA',
    '过温保护单点失效分析'
  );

  // ---- SAFE-14: Fuse & Protection Device Coordination ----
  if (!fuse) {
    const st = poutW >= 50 ? 'CRITICAL' : 'WARNING';
    add(
      'SAFE-14', st,
      '无板载保险丝，无法验证保险丝与 TVS/前级保护器件配合',
      `fuse=无，功率=${poutW.toFixed(1)}W`,
      '保险丝额定电压 ≥ 1.25×VinMax，分断能力与 I²t 匹配电源与 TVS 承受能力',
      ['F1'],
      '在输入端配置合规额定电压与分断能力的保险丝，并与 TVS 脉冲承受能力核对 I²t 配合',
      'BOM审查',
      '保护器件级联配合分析'
    );
  } else {
    const fVmax = Number(fuse.ratings?.vMaxV || 0);
    const fBreakA = fuse.ratings?.breakingCapacityA != null ? Number(fuse.ratings.breakingCapacityA) : (safetyProfile.fuseBreakingCapacityA != null ? Number(safetyProfile.fuseBreakingCapacityA) : null);
    const fI2t = fuse.ratings?.i2t != null ? Number(fuse.ratings.i2t) : (safetyProfile.fuseI2t != null ? Number(safetyProfile.fuseI2t) : null);

    if (!isPos(fVmax)) {
      add(
        'SAFE-14', 'UNKNOWN',
        '保险丝额定电压缺失，无法验证分断拉弧安全与保护配合',
        `F1=${fuse.name || fuse.supplierId}, vMaxV=缺失`,
        `额定电压 ≥ ${(vInMax * 1.25).toFixed(1)}V 且核对分断能力`,
        [fuse.ref],
        '查立创手册补齐保险丝直流额定电压、分断能力与熔断 I²t 参数',
        '实测数据缺失',
        '保险丝耐压与保护器件配合'
      );
    } else if (fVmax < vInMax * 1.2) {
      add(
        'SAFE-14', 'CRITICAL',
        '保险丝额定电压不足（熔断时可能持续拉弧烧毁）',
        `F1 Vmax=${fVmax}V vs VinMax=${vInMax}V`,
        `≥ ${(vInMax * 1.25).toFixed(1)}V`,
        [fuse.ref],
        '更换更高直流额定电压的保险丝/PPTC',
        'BOM+规格',
        '保险丝直流分断耐压降额'
      );
    } else if (poutW >= 50 && (fBreakA == null || fI2t == null)) {
      add(
        'SAFE-14', 'UNKNOWN',
        '高能量回路保险丝缺少分断能力（Breaking Capacity）或 I²t 参数，禁止放行',
        `F1=${fuse.ref}(Vmax=${fVmax}V)，breakingCapacityA=${fBreakA ?? '缺失'}，I²t=${fI2t ?? '缺失'}`,
        '高能量母线（≥50W）必须核对直流分断能力 ≥ 最大预期短路电流且核对 I²t 配合',
        [fuse.ref],
        '查阅保险丝手册补齐直流分断能力与 I²t 曲线并核对前级电池/电源短路电流',
        '实测数据缺失',
        '高能量回路保险丝分断能力与 I²t 配合'
      );
    } else {
      const hasTvsCoord = Boolean(tvs);
      add(
        'SAFE-14', hasTvsCoord ? 'PASS' : 'WARNING',
        hasTvsCoord ? '保险丝额定电压与保护器件配合基础条件满足' : '保险丝缺少下游 TVS 配合过压撬棒',
        `F1=${fuse.ref}(Vmax=${fVmax}V, Ihold=${fuse.ratings?.iHoldA ?? '-'}A)${fBreakA ? `, 分断=${fBreakA}A` : ''}${fI2t ? `, I²t=${fI2t}` : ''}`,
        `Vmax ≥ ${(vInMax * 1.25).toFixed(1)}V 且与 TVS/导线载流协调`,
        [fuse.ref],
        '核对 PPTC 动作时间与 TVS 峰值脉冲功率曲线，确认短路/持续过压下保险丝先于铜箔断开',
        'BOM+规格',
        '保险丝与 TVS/导线保护配合'
      );
    }
  }

  // ---- SAFE-08: Single-Point Fault Analysis Overall Gate ----
  const critFaults = findings.filter((f) => f.status === 'CRITICAL');
  const unkFaults = findings.filter((f) => f.status === 'UNKNOWN');
  const warnFaults = findings.filter((f) => f.status === 'WARNING');
  const safe08Status = critFaults.length ? 'CRITICAL' : unkFaults.length ? 'UNKNOWN' : warnFaults.length ? 'WARNING' : 'PASS';
  findings.unshift({
    id: 'SAFE-08',
    category: '单点故障与保护',
    status: safe08Status,
    title: safe08Status === 'PASS' ? '单点故障分析（FMEA）无未缓解高危缺陷'
      : safe08Status === 'CRITICAL' ? `单点故障分析发现 ${critFaults.length} 项高危保护缺失（禁止放行）`
        : safe08Status === 'UNKNOWN' ? `单点故障分析存在 ${unkFaults.length} 项关键保护参数缺失（禁止放行）`
          : `单点故障分析存在 ${warnFaults.length} 项剩余风险，须人工确认`,
    measured: `FMEA 条目=${fmea.length}，CRITICAL=${critFaults.length}，UNKNOWN=${unkFaults.length}，WARNING=${warnFaults.length}`,
    threshold: '0 CRITICAL 且 0 UNKNOWN，剩余风险逐项签核',
    affected: [...critFaults, ...unkFaults].map((f) => f.id),
    advice: '逐项复核 FMEA 表格中的剩余风险并在首板测试计划中验证保护动作',
    source: 'FMEA汇总',
    basis: '单点故障安全分析（SAFE-09 ~ SAFE-14 汇总）',
  });

  return { fmea, findings };
}

module.exports = { runFmeaSafetyChecks };
