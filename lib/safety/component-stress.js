'use strict';

/**
 * Pre-Fabrication Safety Review — Real-Operating-Condition Component Stress Analysis (STRESS-01 ~ STRESS-07).
 *
 * v0.8.0 Hardening:
 *  - Eliminates unverified defaults (no default VGSmax=20V, no fixed 120ns switching time,
 *    no equal 1/N parallel capacitor ripple sharing, no fabricated 2000h@105°C electrolytic lifetime).
 *  - Enforces explicit MOSFET SOA, Qg/Qgd switching loss, and hot Rds(on) provenance.
 *  - Enforces diode surge (IFSM) & reverse recovery (trr) checks.
 *  - Enforces fuse breaking capacity & I²t coordination checks.
 *  - Tags every finding with explicit provenance:
 *      'datasheet' | 'user_input' | 'model_assumption' | 'simulation' | 'measured' | 'missing'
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

  function add(id, status, title, measured, threshold, affected, advice, source, basis, provenance, provenanceBreakdown = null) {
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
      provenance,
      provenanceBreakdown,
    });
  }

  // ---- STRESS-01: MOSFET (VDS, VGS, SOA, Qg/Qgd Switching Loss & Hot Rds(on)) ----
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
      '明确不适用依据：无分立 MOSFET',
      'user_input'
    );
  } else {
    const issues = [];
    const details = [];
    const provTags = new Set();

    for (const q of mosfets) {
      const r = q.ratings || {};
      const isHalfBridgeFet = topology === 'halfbridge' && q.category === 'mosfet_n';
      const isSwitchingFet = isHalfBridgeFet || Boolean(r.isSwitching);
      const vdsOvershootFactor = isPos(safetyProfile.vdsOvershootFactor) ? Number(safetyProfile.vdsOvershootFactor) : 1.25;
      const vdsWork = isSwitchingFet ? vInMax * vdsOvershootFactor : vInMax;
      const vgsDrive = isSwitchingFet ? Number(spec.vccDrive || 12) : Math.min(12, vInMax);

      // 1. VDS & ID ratings (no fabrication)
      if (!isPos(r.vdsMaxV) || !isPos(r.idMaxA)) {
        issues.push({ ref: q.ref, sev: 'UNKNOWN', msg: `${q.ref} 缺少手册 VDSmax 或 IDmax 额定值` });
        provTags.add('missing');
        continue;
      }
      provTags.add('datasheet');

      const vdsMargin = Number(r.vdsMaxV) / vdsWork;
      if (vdsMargin < 1.15) {
        issues.push({ ref: q.ref, sev: 'CRITICAL', msg: `${q.ref} VDS=${r.vdsMaxV}V 低于含尖峰工作电压 ${vdsWork.toFixed(0)}V×1.15` });
      } else if (vdsMargin < 1.30) {
        issues.push({ ref: q.ref, sev: 'WARNING', msg: `${q.ref} VDS 裕量偏紧 (${vdsMargin.toFixed(2)}×)` });
      }

      // 2. VGSmax — strictly forbidden to assume 20V when missing!
      if (!isPos(r.vgsMaxV)) {
        issues.push({ ref: q.ref, sev: 'UNKNOWN', msg: `${q.ref} 缺少手册 VGSmax 参数（禁止默认 20V）` });
        provTags.add('missing');
      } else {
        const vgsMax = Number(r.vgsMaxV);
        if (vgsDrive > vgsMax * 0.85) {
          issues.push({ ref: q.ref, sev: 'CRITICAL', msg: `${q.ref} VGS驱动=${vgsDrive}V 超过 0.85×VGSmax(${vgsMax}V)` });
        } else if (vgsDrive > vgsMax * 0.80) {
          issues.push({ ref: q.ref, sev: 'WARNING', msg: `${q.ref} VGS驱动=${vgsDrive}V 接近 0.80×VGSmax(${vgsMax}V)` });
        }
      }

      // 3. Hot Rds(on) conduction loss (require explicit Rds(on) & track temp-factor provenance)
      const iRms = isHalfBridgeFet ? iout / Math.SQRT2 : iout;
      let pCond = null;
      if (!isPos(r.rdsOnOhm)) {
        issues.push({ ref: q.ref, sev: 'UNKNOWN', msg: `${q.ref} 缺少手册 Rds(on) 参数，无法核算导通损耗` });
        provTags.add('missing');
      } else {
        let rdsHot;
        if (isPos(r.rdsHotOhm)) {
          rdsHot = Number(r.rdsHotOhm);
        } else if (isPos(r.rdsTempFactor)) {
          rdsHot = Number(r.rdsOnOhm) * Number(r.rdsTempFactor);
        } else {
          // Conservative hot factor 1.6x at Tj=125°C — explicitly flagged as model_assumption!
          rdsHot = Number(r.rdsOnOhm) * 1.6;
          provTags.add('model_assumption');
          issues.push({ ref: q.ref, sev: 'WARNING', msg: `${q.ref} 未提供手册高温 Rds(on) 系数，暂按模型假设 1.6×@125°C 估算（须核对手册归一化曲线）` });
        }
        pCond = iRms * iRms * rdsHot;
      }

      // 4. Switching loss — strictly forbidden to assume fixed 120ns!
      let pSw = 0;
      let tSwNs = null;
      if (isSwitchingFet) {
        if (isPos(r.trNs) && isPos(r.tfNs)) {
          tSwNs = Number(r.trNs) + Number(r.tfNs);
        } else if (isPos(r.qgdNc) || isPos(r.qgNc)) {
          const qSwitchNc = isPos(r.qgdNc) ? Number(r.qgdNc) : Number(r.qgNc) * 0.4;
          const rGateOhm = isPos(r.rGateOhm) ? Number(r.rGateOhm) : (isPos(safetyProfile.gateResistorOhm) ? Number(safetyProfile.gateResistorOhm) : 10);
          const vMiller = isPos(r.vMillerV) ? Number(r.vMillerV) : 4.5;
          const iGateOnA = Math.max(0.1, (vgsDrive - vMiller) / rGateOhm);
          const iGateOffA = Math.max(0.1, vMiller / rGateOhm);
          tSwNs = qSwitchNc * (1 / iGateOnA + 1 / iGateOffA);
          provTags.add('model_assumption');
        } else {
          issues.push({ ref: q.ref, sev: 'UNKNOWN', msg: `${q.ref} 缺少手册开关时间 (tr/tf) 或栅极电荷 (Qg/Qgd)，禁止默认 120ns 估算开关损耗` });
          provTags.add('missing');
        }
        if (tSwNs != null) {
          pSw = 0.5 * vInMax * iout * (tSwNs * 1e-9) * fswHz;
        }
      }

      // 5. MOSFET SOA (Safe Operating Area) — catches Defect #3 (VDS PASS but SOA FAIL!)
      const iPulseA = isPos(r.soaTestCurrentA) ? Number(r.soaTestCurrentA)
        : (isPos(safetyProfile.mosfetSoaPulseCurrentA) ? Number(safetyProfile.mosfetSoaPulseCurrentA) : iout * 1.5);
      const soaLimitA = isPos(r.soaMaxCurrentAtVdsA) ? Number(r.soaMaxCurrentAtVdsA)
        : (isPos(safetyProfile.mosfetSoaLimitA) ? Number(safetyProfile.mosfetSoaLimitA) : null);

      if (r.soaPass === false || safetyProfile.mosfetSoaPass === false) {
        issues.push({ ref: q.ref, sev: 'CRITICAL', msg: `${q.ref} SOA 校核不合格（脉冲/开关轨迹超出安全工作区，存在热二次击穿风险）` });
      } else if (soaLimitA != null) {
        if (iPulseA > soaLimitA) {
          issues.push({ ref: q.ref, sev: 'CRITICAL', msg: `${q.ref} 脉冲/开关电流 ${iPulseA.toFixed(1)}A 超出 @${vdsWork.toFixed(0)}V SOA 极限 ${soaLimitA}A（热失控击穿风险）` });
        } else if (iPulseA > soaLimitA * 0.8) {
          issues.push({ ref: q.ref, sev: 'WARNING', msg: `${q.ref} SOA 电流利用率 ${((iPulseA / soaLimitA) * 100).toFixed(0)}% > 80%（裕量偏紧）` });
        }
      } else if (isSwitchingFet && !safetyProfile.mosfetSoaVerified && r.soaPass !== true) {
        issues.push({ ref: q.ref, sev: 'UNKNOWN', msg: `${q.ref} 缺少手册 SOA 曲线限值 (soaMaxCurrentAtVdsA) 且未完成 SOA 人工核验，禁止放行` });
        provTags.add('missing');
      }

      const pTot = pCond != null && (!isSwitchingFet || tSwNs != null) ? Number((pCond + pSw).toFixed(2)) : null;
      details.push(
        `${q.ref}(VDS=${r.vdsMaxV}V/${vdsMargin.toFixed(2)}×, VGS=${vgsDrive}V/${r.vgsMaxV ?? '缺失'}V` +
        `${tSwNs != null ? `, tsw=${tSwNs.toFixed(0)}ns` : ''}` +
        `${soaLimitA != null ? `, SOA=${iPulseA.toFixed(1)}/${soaLimitA}A` : ''}` +
        `, Ptot=${pTot ?? '未知'}W)`
      );
    }

    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    const primaryProv = provTags.has('missing') ? 'missing' : (provTags.has('model_assumption') ? 'model_assumption' : 'datasheet');
    add(
      'STRESS-01', status,
      status === 'PASS' ? '分立 MOSFET VDS/VGS/SOA 与热态导通+开关损耗均满足工况'
        : status === 'CRITICAL' ? '分立 MOSFET 存在耐压/栅压/SOA 越限致命风险'
          : status === 'UNKNOWN' ? '分立 MOSFET 关键手册参数（VGSmax/Qg/SOA/Rds）缺失，禁止放行'
            : '分立 MOSFET 存在裕量偏紧或模型假设项须核验',
      details.join('；') || issues.map((x) => x.msg).join('；'),
      'VDS ≥ 1.30×含尖峰电压、VGS ≤ 0.80×手册VGSmax、SOA 脉冲电流 ≤ 0.80×极限、基于手册 Qg/tr/tf 与高温 Rds(on) 核算损耗',
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '实板须用示波器实测 VDS 关断尖峰、VGS 振铃与短路/启动脉冲确认 SOA 安全',
      primaryProv === 'datasheet' ? '器件手册+工况计算' : primaryProv === 'model_assumption' ? '手册+模型假设' : '手册参数缺失',
      'MOSFET VDS/VGS/SOA/Qg-Qgd 开关损耗与高温 Rds(on) 综合分析',
      primaryProv,
      { sources: [...provTags] }
    );
  }

  // ---- STRESS-02: Diode (Reverse Voltage, Surge IFSM & Reverse Recovery trr) ----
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
      '明确不适用依据：同步 Buck / LDO 无外置功率二极管',
      'user_input'
    );
  } else {
    const issues = [];
    const details = [];
    const provTags = new Set();
    const estSurgeA = isPos(safetyProfile.inrushCurrentA) ? Number(safetyProfile.inrushCurrentA) : iout * 5;

    for (const d of diodes) {
      const r = d.ratings || {};
      const vr = Number(r.vrV || r.vrrmV || 0);
      const isBoot = d.category === 'diode_fast' || (d.ref === 'D1' && topology === 'halfbridge');
      const isGateFastOff = topology === 'halfbridge' && (d.ref === 'D2' || d.ref === 'D3');
      const isPowerDiode = d.category === 'bridge_rectifier' || (d.category === 'schottky' && !isGateFastOff);
      const vWork = isGateFastOff ? Number(spec.vccDrive || 12) : isBoot ? vInMax : (topology === 'boost' ? Number(spec.vout || 12) : vInMax);

      if (!isPos(vr)) {
        issues.push({ ref: d.ref, sev: 'UNKNOWN', msg: `${d.ref} 反向耐压 (Vr/VRRM) 缺失` });
        provTags.add('missing');
        continue;
      }
      provTags.add('datasheet');

      if (vr < vWork * 1.25) issues.push({ ref: d.ref, sev: 'CRITICAL', msg: `${d.ref} 反向耐压 ${vr}V < 1.25×${vWork.toFixed(1)}V` });
      else if (vr < vWork * 1.5) issues.push({ ref: d.ref, sev: 'WARNING', msg: `${d.ref} 反向耐压裕量偏紧 (${(vr / vWork).toFixed(2)}×)` });

      // Reverse recovery trr check for bootstrap / fast-switching diodes
      if (isBoot) {
        if (!isPos(r.trrNs)) {
          issues.push({ ref: d.ref, sev: 'UNKNOWN', msg: `${d.ref} 高压自举/快恢复管缺少反向恢复时间 trrNs 参数` });
          provTags.add('missing');
        } else if (Number(r.trrNs) > 200) {
          issues.push({ ref: d.ref, sev: 'CRITICAL', msg: `${d.ref} trr=${r.trrNs}ns 过慢（>200ns，存在直通/反向恢复过热击穿风险）` });
        } else if (Number(r.trrNs) > 75) {
          issues.push({ ref: d.ref, sev: 'WARNING', msg: `${d.ref} trr=${r.trrNs}ns 偏慢（建议超快恢复 ≤ 75ns）` });
        }
      }

      // Surge current IFSM check for rectifiers & power freewheeling diodes
      if (isPowerDiode) {
        if (!isPos(r.ifsmA)) {
          issues.push({ ref: d.ref, sev: 'UNKNOWN', msg: `${d.ref} 功率/整流二极管缺少浪涌电流 IFSM 参数` });
          provTags.add('missing');
        } else if (Number(r.ifsmA) < estSurgeA * 1.2) {
          issues.push({ ref: d.ref, sev: 'CRITICAL', msg: `${d.ref} 浪涌电流 IFSM=${r.ifsmA}A < 1.2×预估冲击电流 ${estSurgeA.toFixed(1)}A` });
        }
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
    const primaryProv = provTags.has('missing') ? 'missing' : 'datasheet';
    add(
      'STRESS-02', status,
      status === 'PASS' ? '二极管反向耐压、浪涌 (IFSM) 与反向恢复 (trr) 均满足工况' : '二极管存在耐压/浪涌/反向恢复风险或手册参数缺失',
      details.join('；') || issues.map((x) => x.msg).join('；'),
      'Vr ≥ 1.5× 最大反压、自举管 trr ≤ 75ns、功率管 IFSM ≥ 1.2× 冲击电流',
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '实板测试上电浪涌与反向恢复振铃',
      primaryProv === 'missing' ? '手册参数缺失' : '器件手册+工况计算',
      '二极管反压/IFSM 浪涌/trr 反向恢复应力评估',
      primaryProv,
      { sources: [...provTags] }
    );
  }

  // ---- STRESS-03: Capacitor (Voltage, Non-Equal Ripple Sharing & Electrolytic Lifetime) ----
  const caps = parts.filter((p) => p.category === 'capacitor');
  if (!caps.length) {
    add('STRESS-03', 'UNKNOWN', '未检测到电容器件，无法评估电容纹波电流与寿命', '电容数量=0', '须提供完整电容 BOM 与额定参数', [], '补齐电容清单与额定耐压/纹波参数', 'BOM缺失', '电容多维应力分析', 'missing');
  } else {
    const issues = [];
    const details = [];
    const provTags = new Set(['datasheet']);
    const elecCaps = caps.filter((c) => c.ratings?.type === 'ELECTROLYTIC');
    const estBusRippleA = isPos(safetyProfile.busRippleCurrentA)
      ? Number(safetyProfile.busRippleCurrentA)
      : (topology === 'halfbridge' ? iout * 0.50 : topology === 'rectifier' ? iout * 1.6 : iout * 0.35);

    for (const cp of elecCaps) {
      const r = cp.ratings || {};
      // BXW datasheet: 120 Hz base, use the 10 kHz step for switching ripple.
      // Never apply the multiplier to a user-supplied RMS value of unknown spectrum.
      const switchingOnly = topology === 'halfbridge' && !isPos(safetyProfile.busRippleCurrentA)
        && Number(spec.fswKHz) >= 10 && isPos(r.rippleFactor10k);
      const ratedRipple = Number(r.rippleA || 0) * (switchingOnly ? r.rippleFactor10k : 1);
      if (switchingOnly) {
        provTags.add('model_assumption');
        details.push(`${cp.ref} switching only: ${r.rippleA}A @120Hz x ${r.rippleFactor10k} @10kHz`);
      }
      const parallelCnt = elecCaps.length;
      // Do NOT assume equal 1/N ripple sharing unless measured/matched! Apply 1.25x ESR/layout mismatch factor when N >= 2.
      const mismatchFactor = parallelCnt > 1 && !safetyProfile.capRippleSharingMeasured ? 1.25 : 1.0;
      if (mismatchFactor > 1.0) provTags.add('model_assumption');
      const shareRippleA = (estBusRippleA / Math.max(1, parallelCnt)) * mismatchFactor;

      if (!isPos(ratedRipple)) {
        issues.push({ ref: cp.ref, sev: 'UNKNOWN', msg: `${cp.ref} 电解电容缺少手册额定纹波电流 rippleA` });
        provTags.add('missing');
      } else if (shareRippleA > ratedRipple) {
        issues.push({ ref: cp.ref, sev: 'CRITICAL', msg: `${cp.ref} 含 ${mismatchFactor}× 不均流系数后纹波 ${shareRippleA.toFixed(2)}A > 额定 ${ratedRipple}A（电解鼓包失效风险）` });
      } else if (shareRippleA > ratedRipple * 0.8) {
        issues.push({ ref: cp.ref, sev: 'WARNING', msg: `${cp.ref} 含不均流系数后纹波利用率 ${((shareRippleA / ratedRipple) * 100).toFixed(0)}% > 80%` });
      }

      // Strictly forbidden to fabricate 2000h @ 105°C lifetime!
      if (!isPos(r.lifetimeH) || !isPos(r.maxTempC)) {
        issues.push({ ref: cp.ref, sev: 'UNKNOWN', msg: `${cp.ref} 缺少手册额定寿命 lifetimeH 或额定上限温度 maxTempC（禁止默认 2000h@105°C）` });
        provTags.add('missing');
        details.push(`${cp.ref}(Irip=${shareRippleA.toFixed(2)}/${ratedRipple || '?'}A, 寿命参数缺失)`);
      } else {
        const l0 = Number(r.lifetimeH);
        const tRated = Number(r.maxTempC);
        const selfHeat = isPos(ratedRipple) ? 10 * Math.pow(shareRippleA / ratedRipple, 2) : 10;
        const tCore = taMaxC + selfHeat;
        const estLifeH = Math.round(l0 * Math.pow(2, (tRated - tCore) / 10));
        if (estLifeH < 10000) {
          issues.push({ ref: cp.ref, sev: 'WARNING', msg: `${cp.ref} 在 Ta=${taMaxC}°C 下 Arrhenius 估算寿命仅 ${estLifeH}h (<10000h)` });
        }
        details.push(`${cp.ref}(Irip=${shareRippleA.toFixed(2)}/${ratedRipple || '?'}A [×${mismatchFactor}], 估算寿命≈${estLifeH}h@${taMaxC}°C)`);
      }
    }

    const unratedV = caps.filter((c) => !isPos(c.ratings?.voltageV));
    if (unratedV.length) {
      issues.push({ ref: unratedV[0].ref, sev: 'UNKNOWN', msg: `${unratedV.map((c) => c.ref).join('/')} 缺少耐压额定值` });
      provTags.add('missing');
    }

    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    const primaryProv = provTags.has('missing') ? 'missing' : (provTags.has('model_assumption') ? 'model_assumption' : 'datasheet');
    add(
      'STRESS-03', status,
      status === 'PASS' ? '电容耐压、非均流纹波与电解寿命评估处于安全区间' : '电容存在纹波超限、寿命不足或手册参数缺失风险',
      details.length ? details.join('；') : `全部 ${caps.length} 颗 MLCC 耐压参数完整（无电解寿命瓶颈）`,
      '单颗电解纹波（并联含 1.25× 不均流系数）≤ 0.8×额定纹波、手册寿命参数完整且估算 ≥ 10000h',
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '满载老化测试时复测电解电容顶部壳温与各支路纹波电流',
      primaryProv === 'missing' ? '手册参数缺失' : (elecCaps.length ? '手册+非均流Arrhenius估算' : '器件手册'),
      '电容非均流纹波分配与手册寿命 Arrhenius 降额模型',
      primaryProv,
      { sources: [...provTags] }
    );
  }

  // ---- STRESS-04: Inductor (Peak, Saturation & DCR Copper Loss Temperature Rise) ----
  const ind = parts.find((p) => p.category === 'inductor' || /^L\d/i.test(p.ref || ''));
  if (!ind && (topology === 'ldo' || topology === 'rectifier' || topology === 'halfbridge')) {
    add('STRESS-04', 'N/A', '本拓扑无板载功率电感', `topology=${topology}`, '仅适用于 Buck / Boost 等含功率电感拓扑', [], '半桥若驱动外置感性负载请核对母线吸收网络', '拓扑判定', '明确不适用依据：无板载功率电感', 'user_input');
  } else if (!ind) {
    add('STRESS-04', 'CRITICAL', '开关电源缺少功率电感 L1', 'L1=缺失', '须配置满足 Isat/Irms 裕量的屏蔽电感', ['L1'], '补齐功率电感并核算饱和与温升裕量', 'BOM审查', '电感饱和与温升应力', 'missing');
  } else {
    const r = ind.ratings || {};
    const iPeak = Number(calc?.inductor?.iPeakA || iout * 1.25);
    const iRms = Number(calc?.inductor?.iRmsA || iout * 1.05);
    if (!isPos(r.iSatA) || !isPos(r.iRmsA)) {
      add('STRESS-04', 'UNKNOWN', '功率电感缺少 Isat 或 Irms 额定值，禁止放行', `L1 Isat=${r.iSatA ?? '缺失'}A, Irms=${r.iRmsA ?? '缺失'}A`, `Isat ≥ ${(iPeak * 1.3).toFixed(2)}A, Irms ≥ ${(iRms * 1.2).toFixed(2)}A`, [ind.ref], '补齐电感饱和电流与温升电流规格参数', '手册参数缺失', '电感饱和与温升应力', 'missing');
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
        '器件手册+工况计算',
        '电感饱和裕量与铜损温升分析',
        'datasheet'
      );
    }
  }

  // ---- STRESS-05: Resistor (Continuous Power & Pulse Power) ----
  const resistors = parts.filter((p) => p.category === 'resistor' || p.category === 'shunt');
  if (!resistors.length) {
    add('STRESS-05', 'N/A', '未检测到功率/采样/分压电阻', '电阻数量=0', '适用于含电阻器件的电路', [], '无电阻应力项', 'BOM判定', '明确不适用依据', 'user_input');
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
    for (const res of resistors) {
      if (shunts.includes(res)) continue;
      const r = res.ratings || {};
      if (topology === 'halfbridge' && res.ref === 'R7' && isPos(r.powerW)) {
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
      status === 'UNKNOWN' ? '手册参数缺失' : '器件手册+工况计算',
      '电阻持续功率与开关脉冲功耗分析',
      status === 'UNKNOWN' ? 'missing' : 'datasheet'
    );
  }

  // ---- STRESS-06: Connector (Continuous Current & Contact Resistance Loss) ----
  const conns = parts.filter((p) => p.category === 'connector' || /^J\d/i.test(p.ref || ''));
  const pwrConns = conns.filter((j) => ['J1', 'J2'].includes(j.ref) || j.name === 'T44001');
  if (!pwrConns.length) {
    add('STRESS-06', 'UNKNOWN', '未检测到功率输入/输出连接器 J1/J2，无法核验接口载流', 'J1/J2=缺失', '功率端子额定电流 ≥ 1.3× 负载电流', [], '补齐功率端子额定电流与接触电阻参数', 'BOM缺失', '连接器载流与接触发热', 'missing');
  } else {
    const issues = [];
    const details = [];
    let anyAssumedR = false;
    for (const j of pwrConns) {
      const iMax = Number(j.ratings?.iMaxA || 0);
      if (!isPos(iMax)) {
        issues.push({ ref: j.ref, sev: 'UNKNOWN', msg: `${j.ref} 缺少额定电流 iMaxA` });
        continue;
      }
      if (iMax < iout) issues.push({ ref: j.ref, sev: 'CRITICAL', msg: `${j.ref} 额定 ${iMax}A < 负载 ${iout}A（端子熔毁风险）` });
      else if (iMax < iout * 1.3) issues.push({ ref: j.ref, sev: 'WARNING', msg: `${j.ref} 电流裕量偏紧 (${iMax}A vs ${iout}A)` });
      const hasDatasheetR = isPos(j.ratings?.contactResistanceMOhm);
      if (!hasDatasheetR) anyAssumedR = true;
      if (j.name === 'T44001' && !hasDatasheetR) {
        issues.push({ ref: j.ref, sev: 'UNKNOWN', msg: 'T44001 接触电阻待核实' });
        details.push(j.ref + ' 端子接触损耗或直焊线温升待验证');
        continue;
      }
      const rContactMOhm = hasDatasheetR ? Number(j.ratings.contactResistanceMOhm) : (/XT60/i.test(j.name || '') ? 0.8 : 15);
      const pContactW = Number(((iout * iout * rContactMOhm) / 1000).toFixed(3));
      details.push(`${j.ref}(${iMax}A vs ${iout}A, 接触损耗≈${pContactW}W @${rContactMOhm}mΩ${hasDatasheetR ? '手册' : '模型假设'})`);
    }
    const status = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL'
      : issues.some((x) => x.sev === 'UNKNOWN') ? 'UNKNOWN'
        : issues.some((x) => x.sev === 'WARNING') ? 'WARNING' : 'PASS';
    const prov = status === 'UNKNOWN' ? 'missing' : (anyAssumedR ? 'model_assumption' : 'datasheet');
    add(
      'STRESS-06', status,
      status === 'PASS' ? '功率连接器持续载流与接触损耗处于安全区间' : '功率连接器载流裕量不足或额定值缺失',
      details.join('；') || issues.map((x) => x.msg).join('；'),
      `额定电流 ≥ ${(iout * 1.3).toFixed(1)}A 且接触发热受控`,
      issues.map((x) => x.ref),
      issues.length ? issues.map((x) => x.msg).join('；') : '大电流插拔后检查端子温升与线规压接',
      prov === 'missing' ? '手册参数缺失' : (anyAssumedR ? '手册+接触电阻假设' : '器件手册'),
      '连接器持续载流与 I²Rcontact 发热分析',
      prov
    );
  }

  // ---- STRESS-07: Fuse (Rated Voltage, Breaking Capacity & I²t Coordination) ----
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
      '保险丝电应力与分断能力',
      'missing'
    );
  } else {
    const r = fuse.ratings || {};
    const vMax = Number(r.vMaxV || 0);
    const iHold = Number(r.iHoldA || 0);
    const iInMax = Number(calc?.operatingPoint?.iinMaxA || iout);
    const breakA = isPos(r.breakingCapacityA) ? Number(r.breakingCapacityA) : (isPos(safetyProfile.fuseBreakingCapacityA) ? Number(safetyProfile.fuseBreakingCapacityA) : null);
    const i2t = isPos(r.i2t) ? Number(r.i2t) : (isPos(safetyProfile.fuseI2t) ? Number(safetyProfile.fuseI2t) : null);
    const maxFaultA = isPos(safetyProfile.maxFaultCurrentA) ? Number(safetyProfile.maxFaultCurrentA) : null;
    const protectedI2t = isPos(safetyProfile.protectedDeviceI2t) ? Number(safetyProfile.protectedDeviceI2t) : null;

    if (!isPos(vMax)) {
      add('STRESS-07', 'UNKNOWN', '保险丝缺少额定电压参数', `${fuse.ref} vMaxV=缺失`, `≥ ${(vInMax * 1.25).toFixed(1)}V`, [fuse.ref], '补齐保险丝直流额定电压与分断能力', '手册参数缺失', '保险丝耐压与分断能力', 'missing');
    } else if (vMax < vInMax * 1.2) {
      add('STRESS-07', 'CRITICAL', '保险丝直流额定电压不足（存在分断拉弧风险）', `Vmax=${vMax}V vs VinMax=${vInMax}V`, `≥ ${(vInMax * 1.25).toFixed(1)}V`, [fuse.ref], '更换更高直流耐压等级的保险丝', '器件手册', '保险丝直流电压降额', 'datasheet');
    } else if (maxFaultA != null && breakA != null && breakA < maxFaultA) {
      add('STRESS-07', 'CRITICAL', '保险丝分断能力低于系统最大预期短路电流（存在爆裂拉弧风险）', `分断能力=${breakA}A < 最大短路电流=${maxFaultA}A`, `分断能力 ≥ ${maxFaultA}A`, [fuse.ref], '升级高分断陶瓷管熔断器（HRC）', '器件手册+故障计算', '保险丝分断能力校核', 'datasheet');
    } else if (protectedI2t != null && i2t != null && i2t > protectedI2t) {
      add('STRESS-07', 'CRITICAL', '保险丝熔断 I²t 大于被保护器件耐受 I²t（器件先于保险丝烧毁）', `保险丝 I²t=${i2t} A²s > 被保护器件 ${protectedI2t} A²s`, `保险丝 I²t ≤ ${protectedI2t} A²s`, [fuse.ref], '改用快断型熔断器或提升被保护器件浪涌耐受能力', '器件手册+配合校核', '保险丝 I²t 保护配合', 'datasheet');
    } else if (isPos(iHold) && iHold < iInMax * 1.05) {
      add('STRESS-07', 'WARNING', '保险丝保持电流在高温降额下可能误动作', `Ihold=${iHold}A vs IinMax=${iInMax.toFixed(2)}A @ Ta=${taMaxC}°C`, `Ihold ≥ ${(iInMax * 1.25).toFixed(2)}A (考虑高温降额)`, [fuse.ref], '查阅熔断器/PPTC 温度降额曲线，适当上调保持电流档位', '器件手册+工况计算', '保险丝高温保持电流降额', 'datasheet');
    } else {
      const needHighEnergySpecs = Number(calc?.operatingPoint?.poutMaxW || 0) >= 50 || vInMax >= 48;
      const st = needHighEnergySpecs && (breakA == null || i2t == null) ? 'UNKNOWN' : 'PASS';
      add(
        'STRESS-07', st,
        st === 'PASS' ? '保险丝额定电压、保持电流与分断/I²t 满足工况要求' : '高能量/高压回路保险丝缺少分断能力或 I²t 参数，禁止放行',
        `${fuse.ref}(Vmax=${vMax}V, Ihold=${iHold || '-'}A${breakA ? `, 分断=${breakA}A` : ', 分断=缺失'}${i2t ? `, I²t=${i2t}A²s` : ', I²t=缺失'})`,
        `Vmax ≥ ${(vInMax * 1.25).toFixed(1)}V，高能量/≥48V 回路须核对分断能力与 I²t 配合`,
        st === 'PASS' ? [] : [fuse.ref],
        st === 'PASS' ? '首板确认满载高温不误断且短路可靠动作' : '补齐保险丝分断能力 (breakingCapacityA) 与熔断 I²t (i2t) 参数并核对最大短路电流',
        st === 'UNKNOWN' ? '手册参数缺失' : '器件手册+工况计算',
        '保险丝电压/保持电流/分断能力/I²t 综合应力',
        st === 'UNKNOWN' ? 'missing' : 'datasheet'
      );
    }
  }

  return { findings };
}

module.exports = { runComponentStressChecks };
