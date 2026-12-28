'use strict';

const fs = require('fs');
const { calculatePowerDesign } = require('../calc');
const { estimateMlccDcBiasFactor } = require('../calc/standard-values');
const { locateProjectFiles, analyzeEpcb2Geometry, extractProjectParts } = require('./epcb-parser');
const { getClearancePolicy, withHalfBridgeHvNets } = require('../pcb/rules');

/**
 * Estimate IPC-2221 / IPC-2152 current capacity (A) of a copper strip of given width (mil),
 * copper weight (oz), temperature rise (deltaTC), and layer type (external vs internal).
 */
function estimateCopperStripCapacityA(widthMil, copperOz = 1, deltaTC = 25, isExternal = true) {
  if (!(widthMil > 0) || !(copperOz > 0) || !(deltaTC > 0)) return 0;
  const k = isExternal ? 0.048 : 0.024;
  const areaSqMil = widthMil * (copperOz * 1.378);
  return Number((k * Math.pow(deltaTC, 0.44) * Math.pow(areaSqMil, 0.725)).toFixed(1));
}

function isPositiveFinite(v) {
  return v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;
}

/**
 * Fail-closed gate for the official `lceda-pro format validate` result.
 * Returns { ok, failures: string[] }:
 *  - when format validation is required (default), the result MUST carry checked === true and
 *    zero errors and zero dangling refs; a missing / unchecked / errored result is a FAILURE.
 *  - when the caller explicitly opted out (--no-format-validate), an unchecked result is allowed,
 *    but a result that DID run and failed still fails the gate.
 */
function evaluateFormatGate(formatValidation, { required = true } = {}) {
  const failures = [];
  const fv = formatValidation || null;
  if (required) {
    if (!fv || fv.checked !== true) {
      failures.push(`formatValidate(not-checked${fv && fv.error ? `: ${fv.error}` : ''})`);
    } else if (!fv.ok || Number(fv.totalErrors || 0) > 0 || Number(fv.refDanglingCount || 0) > 0) {
      failures.push(`formatValidate(errors=${fv.totalErrors},refDangling=${fv.refDanglingCount})`);
    }
    return { ok: failures.length === 0, failures };
  }
  if (fv && fv.checked === true && (!fv.ok || Number(fv.totalErrors || 0) > 0 || Number(fv.refDanglingCount || 0) > 0)) {
    failures.push(`formatValidate(errors=${fv.totalErrors},refDangling=${fv.refDanglingCount})`);
  }
  return { ok: failures.length === 0, failures };
}

/**
 * PowerEDA Multi-Rule Power Electronics Margin, Overvoltage, Thermal, EMI, Format & DFM Auditor.
 * Fail-closed design: missing/unparseable ratings NEVER silently produce PASS!
 * Single-source-of-truth: when an .eprj3 exists on disk, real persisted .epcb2 geometry is primary.
 */
function auditPowerDesign({ spec, calc = null, parts = [], pcbMetrics = null, eprj3Path = null, edaVerification = null, formatValidation = null }) {
  const c = withHalfBridgeHvNets(calc || calculatePowerDesign(spec));
  const findings = [];

  function record(id, category, severity, title, measured, threshold, affected, advice, source = '计算推算') {
    findings.push({ id, category, severity, title, measured, threshold, affected, advice, source });
  }

  // If an .eprj3 exists on disk, parse REAL persisted .epcb2 copper geometry AND auto-extract BOM parts if none passed!
  let diskPcb = null;
  let effectiveParts = Array.isArray(parts) ? parts : [];
  if (eprj3Path && fs.existsSync(eprj3Path)) {
    const files = locateProjectFiles(eprj3Path);
    if (files.pcbs.length) {
      diskPcb = analyzeEpcb2Geometry(files.pcbs[0], { hvNets: c.pcbConstraints?.hvNets });
    }
    if (effectiveParts.length === 0) {
      effectiveParts = extractProjectParts(eprj3Path);
    }
  }

  const pcbSource = diskPcb ? '实测(.epcb2)' : '实测(PCB报告)';
  const hasPcbData = Boolean(diskPcb || pcbMetrics);

  // Merge disk-parsed geometry (GROUND TRUTH when present) with optional live pcbMetrics
  const pcb = {
    source: pcbSource,
    hasSolidBottomGndPour: diskPcb ? diskPcb.hasSolidBottomGndPour : Boolean(pcbMetrics?.hasSolidBottomGndPour),
    detectedLayerCount: diskPcb ? (diskPcb.detectedLayerCount || 2) : (pcbMetrics?.detectedLayerCount || pcbMetrics?.layerCount || Number(c.spec.layers || 2)),
    innerGndPourCount: diskPcb ? (diskPcb.innerGndPourCount || 0) : (pcbMetrics?.innerGndPourCount ?? 0),
    innerPowerPourCount: diskPcb ? (diskPcb.innerPowerPourCount || 0) : (pcbMetrics?.innerPowerPourCount ?? 0),
    topPowerPourCount: diskPcb ? diskPcb.topPowerPourCount : (pcbMetrics?.topPowerPourCount ?? 0),
    bottomNonGndTracks: diskPcb ? diskPcb.bottomNonGndTracks : (pcbMetrics?.bottomNonGndSegments ?? 0),
    // Single-source-of-truth via metrics: ALWAYS prefer real .epcb2 counts so manifest & standalone match 100%!
    gndViaCount: diskPcb ? diskPcb.gndViaCount : (pcbMetrics?.gndViaCount ?? ((pcbMetrics?.gndStitchVias ?? 0) + (pcbMetrics?.thermalViasPlaced ?? 0))),
    interiorGndViaCount: diskPcb ? diskPcb.interiorGndViaCount : (pcbMetrics?.interiorGndViaCount ?? pcbMetrics?.thermalViasPlaced ?? 0),
    thermalViasPlaced: diskPcb ? diskPcb.interiorGndViaCount : (pcbMetrics?.thermalViasPlaced ?? 0),
    viaCountByNet: diskPcb ? diskPcb.viaCountByNet : (pcbMetrics?.viaCountByNet || null),
    pourSummaryByNet: diskPcb ? diskPcb.pourSummaryByNet : (pcbMetrics?.pourSummaryByNet || null),
    danglingPouredCount: diskPcb ? diskPcb.danglingPouredCount : (pcbMetrics?.danglingPouredCount ?? null),
    danglingViaCount: diskPcb ? (diskPcb.danglingViaCount ?? 0) : (pcbMetrics?.danglingViaCount ?? null),
    danglingVias: diskPcb ? (diskPcb.danglingVias || []) : (pcbMetrics?.danglingVias || []),
    ambiguousViaCount: diskPcb ? (diskPcb.ambiguousViaCount ?? 0) : (pcbMetrics?.ambiguousViaCount ?? null),
    ambiguousVias: diskPcb ? (diskPcb.ambiguousVias || []) : (pcbMetrics?.ambiguousVias || []),
    swTotalLenMil: diskPcb ? diskPcb.swTotalLenMil : (pcbMetrics?.swTotalLenMil ?? null),
    fbTotalLenMil: diskPcb ? diskPcb.fbTotalLenMil : (pcbMetrics?.fbTotalLenMil ?? null),
    minSwToFbMil: diskPcb ? diskPcb.minSwToFbMil : (pcbMetrics?.minSwToFbMil ?? null),
    // Single-source-of-truth clearances (ALL segments, no silent len>=65 mismatch!)
    minTrackToTrackClearanceMil: diskPcb ? diskPcb.minTrackToTrackClearanceMil : (pcbMetrics?.minTrackToTrackClearanceMil ?? null),
    minTrackToTrackPair: diskPcb ? diskPcb.minTrackToTrackPair : null,
    minTrackToViaMil: diskPcb ? diskPcb.minTrackToViaMil : null,
    minViaToViaMil: diskPcb ? diskPcb.minViaToViaMil : null,
    componentPadCount: diskPcb ? (diskPcb.componentPadCount || 0) : 0,
    minTrackToCompPadMil: diskPcb ? diskPcb.minTrackToCompPadMil : null,
    minTrackToCompPadPair: diskPcb ? diskPcb.minTrackToCompPadPair : null,
    minTrackToSameCompPadMil: diskPcb ? diskPcb.minTrackToSameCompPadMil : null,
    minCompPadToCompPadMil: diskPcb ? diskPcb.minCompPadToCompPadMil : null,
    minCompPadToCompPadPair: diskPcb ? diskPcb.minCompPadToCompPadPair : null,
    minPourToPourSameLayerMil: diskPcb ? diskPcb.minPourToPourSameLayerMil : null,
    minPourToPourPair: diskPcb ? diskPcb.minPourToPourPair : null,
    minHvClearanceMil: diskPcb ? diskPcb.minHvClearanceMil : (pcbMetrics?.minHvClearanceMil ?? null),
    // Exact unrounded HV clearance — used for threshold decisions so 22.96mil can never PASS as 23.0mil.
    minHvClearanceRawMil: diskPcb ? diskPcb.minHvClearanceRawMil : (pcbMetrics?.minHvClearanceRawMil ?? null),
    minHvClearanceDetail: diskPcb ? diskPcb.minHvClearanceDetail : (pcbMetrics?.minHvClearanceDetail ?? null),
    trunkWidthByNet: diskPcb ? diskPcb.trunkMinWidthByNet : (pcbMetrics?.powerTrunkWidthByNet || pcbMetrics?.minWidthByNet || {}),
    allMinWidthByNet: diskPcb ? diskPcb.allMinWidthByNet : (pcbMetrics?.minWidthByNet || {}),
    hotLoopDistanceMil: pcbMetrics?.hotLoopDistanceMil ?? null,
    compPositions: pcbMetrics?.compPositions || null,
    routingQuality: diskPcb ? diskPcb.routingQuality : (pcbMetrics?.routingQuality || null),
  };

  // Compute hot-loop component distance directly from diskPcb when available (single source of truth!)
  if (diskPcb && diskPcb.components.length) {
    const byRef = Object.fromEntries(diskPcb.components.map((x) => [x.designator, x]));
    const pair = c.topology === 'boost' ? ['D1', 'C3'] : c.topology === 'halfbridge' ? ['C3', 'Q1'] : ['C2', 'U1'];
    if (byRef[pair[0]] && byRef[pair[1]]) {
      pcb.hotLoopDistanceMil = Number(Math.hypot(byRef[pair[0]].x - byRef[pair[1]].x, byRef[pair[0]].y - byRef[pair[1]].y).toFixed(1));
    }
  }

  // ---- RULE 0 (FMT-01): Persisted .epcb2 Format Integrity (Dangling POURED Check) ----
  if (diskPcb) {
    const dCnt = diskPcb.danglingPouredCount || 0;
    const fmtSev = dCnt > 0 ? 'WARNING' : 'PASS';
    record(
      'FMT-01', '板档格式一致性', fmtSev,
      fmtSev === 'PASS' ? 'PCB 板档铺铜记录完整（0 条悬空 POURED 残留）' : 'PCB 板档存在指向已删除 POUR 的悬空 POURED 铺铜记录',
      `有效 POUR=${diskPcb.pourCount}，悬空 POURED=${dCnt}`,
      '0 条悬空 POURED（lceda-pro format validate 零 REF_DANGLING）',
      dCnt > 0 ? diskPcb.danglingPouredIds.slice(0, 4) : [],
      fmtSev === 'PASS' ? '板档铺铜拓扑干净，可直接用于制造文件导出' : '在 EDA 中重建铺铜或执行悬空 POURED 清理并重新保存校验，清理前不宜作为最终发板依据',
      '实测(.epcb2)'
    );
  }

  // ---- RULE 0B (FMT-02): Official `lceda-pro format validate` across .esch2 & .epcb2 ----
  if (formatValidation && formatValidation.checked) {
    const errCnt = Number(formatValidation.totalErrors || 0);
    const refDangling = Number(formatValidation.refDanglingCount || 0);
    const fileCnt = Number(formatValidation.fileCount || 0);
    const fvSev = errCnt > 0 ? 'CRITICAL' : refDangling > 0 ? 'WARNING' : 'PASS';
    const badFiles = (formatValidation.files || []).filter((f) => !f.ok).map((f) => f.name);
    record(
      'FMT-02', '官方格式合规校验', fvSev,
      fvSev === 'PASS'
        ? `官方 format validate 校验全部通过（${fileCnt} 个 .esch2/.epcb2 文件零结构错误、零悬空引用）`
        : fvSev === 'CRITICAL'
          ? '官方 format validate 检出工程文件结构/解析错误'
          : '官方 format validate 检出悬空引用（REF_DANGLING）',
      `检查文件=${fileCnt}，ERROR=${errCnt}，REF_DANGLING=${refDangling}`,
      'ERROR=0 且 REF_DANGLING=0（--lenient 模式）',
      badFiles,
      fvSev === 'PASS'
        ? '工程源文件通过嘉立创官方格式校验器，可安全执行生产资料导出'
        : '请先修复报错的 .esch2/.epcb2 文件或重新在嘉立创 EDA 中保存后再导出制版文件',
      '实测(lceda-pro format validate)'
    );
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
        '替换为立创商城有库存且带实体封装的器件（禁止 C99 社区伪编号）',
        '实测(BOM/规格)'
      );
    } else {
      record(
        'BOM-01', '供应链与封装', 'PASS',
        '全部器件均为立创商城正规 C 编号并具备实体封装',
        `${effectiveParts.length}/${effectiveParts.length} 合规`,
        '100%', [], '满足直接打样与 SMT 贴片要求',
        '实测(BOM/规格)'
      );
    }
  }

  // ---- RULE 2: Inductor Saturation Current Margin (Buck / Boost, FAIL-CLOSED!) ----
  if (c.inductor && effectiveParts.length) {
    const indPart = effectiveParts.find((p) => p.ref === 'L1' || p.category === 'inductor');
    if (!indPart) {
      record(
        'MAG-01', '磁元件电应力', 'CRITICAL',
        '未检测到功率电感 L1',
        'BOM 缺失电感器件',
        `需配置饱和电流 ≥ ${c.inductor.iSatMinA}A 的屏蔽功率电感`,
        ['L1'],
        '补齐立创正规屏蔽功率电感',
        '实测(BOM/规格)'
      );
    } else if (!isPositiveFinite(indPart.ratings?.iSatA)) {
      record(
        'MAG-01', '磁元件电应力', 'WARNING',
        '功率电感饱和电流 Isat 额定值缺失/无法解析（待核验）',
        `${indPart.ref}(${indPart.name || '-'}) Isat=缺失`,
        `≥ ${c.inductor.iSatMinA}A (≥ 1.30× Ipeak=${c.inductor.iPeakA}A)`,
        [indPart.ref],
        '禁止在缺少 Isat 参数时判定通过；请核对电感规格书补齐 Isat/Irms 额定值',
        '实测(BOM/规格)'
      );
    } else {
      const iSatA = Number(indPart.ratings.iSatA);
      const ratio = iSatA / c.inductor.iPeakA;
      const sev = ratio < 1.15 ? 'CRITICAL' : ratio < 1.30 ? 'WARNING' : 'PASS';
      record(
        'MAG-01', '磁元件电应力', sev,
        sev === 'PASS' ? '功率电感饱和电流裕量充足' : '功率电感饱和电流裕量不足（过流饱和烧管风险）',
        `Isat=${iSatA}A / Ipeak=${c.inductor.iPeakA}A (${ratio.toFixed(2)}×)`,
        '≥ 1.30× Ipeak (CRITICAL < 1.15×)',
        [indPart.ref],
        sev === 'PASS' ? '保持屏蔽功率电感选型' : `升级 L1 为饱和电流 ≥ ${c.inductor.iSatMinA}A 的屏蔽功率电感（如 SWPA8040S100MT）`,
        '实测(BOM/规格)+计算推算'
      );
      if (isPositiveFinite(indPart.ratings?.iRmsA) && Number(indPart.ratings.iRmsA) < c.inductor.iRmsA * 1.1) {
        record(
          'MAG-02', '磁元件电应力', 'WARNING',
          '功率电感温升额定电流偏紧',
          `Irms_rated=${indPart.ratings.iRmsA}A vs Irms=${c.inductor.iRmsA}A`,
          `≥ ${c.inductor.iRmsRatedMinA}A`,
          [indPart.ref],
          '增大电感尺寸（如 6045 → 8040）以降低 DCR 铜损和温升',
          '实测(BOM/规格)+计算推算'
        );
      }
    }
  }

  // ---- RULE 3: Capacitor Voltage Derating & MLCC DC-Bias (FAIL-CLOSED on unrated C*!) ----
  const allCapParts = effectiveParts.filter((p) => /^C\d/i.test(p.ref || '') || p.category === 'capacitor');
  const unratedCaps = allCapParts.filter((p) => !isPositiveFinite(p.ratings?.voltageV));
  const ratedCaps = allCapParts.filter((p) => isPositiveFinite(p.ratings?.voltageV));
  const capIssues = [];
  for (const cp of ratedCaps) {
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
    const vRated = Number(cp.ratings.voltageV);
    const derate = vRated / Math.max(0.5, vWork);
    const isMlcc = (cp.ratings.type || 'MLCC') === 'MLCC';
    const dcBias = isMlcc ? estimateMlccDcBiasFactor(vWork, vRated, cp.ratings.pkg || '0805', cp.ratings.dielectric || 'X5R') : 1.0;
    if (derate < 1.35) {
      capIssues.push({ ref: cp.ref, sev: 'CRITICAL', msg: `${cp.ref}(耐压${vRated}V / 工作${vWork}V = ${derate.toFixed(2)}×)` });
    } else if (derate < 1.5 || (isMlcc && dcBias < 0.55)) {
      capIssues.push({ ref: cp.ref, sev: 'WARNING', msg: `${cp.ref}(耐压${vRated}V, DC-Bias保持率${(dcBias * 100).toFixed(0)}%)` });
    }
  }
  for (const uc of unratedCaps) {
    capIssues.push({ ref: uc.ref, sev: 'WARNING', msg: `${uc.ref}(耐压额定值缺失/待核验)` });
  }
  if (capIssues.length) {
    const worst = capIssues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL' : 'WARNING';
    record(
      'CAP-01', '电容降额与DC-Bias', worst,
      unratedCaps.length && !capIssues.some((x) => x.sev === 'CRITICAL')
        ? '存在耐压额定值缺失（待核验）或降额偏紧的电容'
        : '存在耐压降额不足或 MLCC 直流偏压容值折损过大的电容',
      capIssues.map((x) => x.msg).join('；'),
      '100% 可解析耐压且 ≥ 1.5× 工作电压，MLCC DC-Bias ≥ 55%',
      capIssues.map((x) => x.ref),
      '补齐缺失的电容耐压参数并核对规格书，提高降额不足电容的耐压等级或封装',
      '实测(BOM/规格)+计算推算'
    );
  } else if (ratedCaps.length) {
    record(
      'CAP-01', '电容降额与DC-Bias', 'PASS',
      '全部滤波/去耦电容耐压降额与 DC-Bias 保持率达标',
      `${ratedCaps.length} 颗电容全通过`,
      '耐压 ≥ 1.5×，DC-Bias ≥ 55%', [], '无须修改',
      '实测(BOM/规格)+计算推算'
    );
  }

  // ---- RULE 4: Overvoltage & Overcurrent Input Protection (FAIL-CLOSED on missing Vc!) ----
  const tvsPart = effectiveParts.find((p) => p.category === 'tvs' || String(p.role || '').includes('TVS') || /^SM[ABC]J/i.test(String(p.name || '')));
  const fusePart = effectiveParts.find((p) => p.category === 'fuse' || String(p.ref || '').startsWith('F'));
  const maxOpV = c.spec.vbusMax ?? c.spec.vinMax ?? c.dcBus?.vdcPeakMax ?? 0;
  if (!tvsPart) {
    record(
      'OVP-01', '过压与浪涌保护', 'CRITICAL',
      '缺少输入端过压保护器件（TVS）',
      '未检测到 TVS',
      `需配置 Vrwm ≥ ${c.protection?.inputTvsVrwmMinV ?? '1.15×Vin'}V 的 TVS`,
      ['VIN'],
      '在电源入口串联保险丝后增加单向/双向 TVS（如 SMBJ15A / SMCJ85A）防热插拔尖峰烧毁主控',
      '实测(BOM/规格)'
    );
  } else {
    const vcValid = isPositiveFinite(tvsPart.ratings?.vcMaxV);
    const vrwmValid = isPositiveFinite(tvsPart.ratings?.vrwmV);
    const vcMaxV = vcValid ? Number(tvsPart.ratings.vcMaxV) : null;
    const vrwmV = vrwmValid ? Number(tvsPart.ratings.vrwmV) : null;

    if (!vcValid) {
      record(
        'OVP-01', '过压与浪涌保护', 'WARNING',
        'TVS 钳位电压 Vc 额定值缺失/无法解析（待核验，禁止判 PASS）',
        `${tvsPart.ref}(${tvsPart.name || '-'}, Vc=缺失, Vrwm=${vrwmV ?? '缺失'}V)`,
        `需明确 Vc ≤ ${c.spec.icAbsMaxV || '-'}V 且 Vrwm ≥ ${maxOpV}V`,
        [tvsPart.ref],
        '核对 TVS 数据手册补齐 Vc/Vrwm 参数，确认钳位电压严格低于后级 IC/MOSFET 绝对耐压',
        '实测(BOM/规格)'
      );
    } else if (c.spec.icAbsMaxV && vcMaxV > c.spec.icAbsMaxV) {
      record(
        'OVP-01', '过压与浪涌保护', 'CRITICAL',
        'TVS 最大钳位电压高于主控/功率管绝对耐压上限',
        `Vc=${vcMaxV}V > AbsMax=${c.spec.icAbsMaxV}V`,
        `Vc ≤ ${(c.spec.icAbsMaxV * 0.95).toFixed(1)}V`,
        [tvsPart.ref, c.topology === 'halfbridge' ? 'Q1' : 'U1'],
        '选用更低钳位电压的 TVS 或更高耐压主控/MOSFET',
        '实测(BOM/规格)'
      );
    } else if (vrwmValid && maxOpV > 0 && vrwmV < maxOpV) {
      record(
        'OVP-01', '过压与浪涌保护', 'CRITICAL',
        'TVS 截止电压 Vrwm 低于最高工作电压（常态导通烧毁风险）',
        `Vrwm=${vrwmV}V < VopMax=${maxOpV}V`,
        `Vrwm ≥ ${maxOpV}V`,
        [tvsPart.ref],
        '提高 TVS Vrwm 档位使其高于最高工作电压',
        '实测(BOM/规格)'
      );
    } else {
      record(
        'OVP-01', '过压与浪涌保护', 'PASS',
        '输入过压保护 TVS 配置与钳位电压匹配',
        `${tvsPart.ref}(${tvsPart.name}, Vrwm=${vrwmV ?? '-'}V, Vc=${vcMaxV}V)`,
        `Vc ≤ ${c.spec.icAbsMaxV || '-'}V`,
        [tvsPart.ref],
        '浪涌过压防护有效',
        '实测(BOM/规格)'
      );
    }
  }
  if (c.topology !== 'halfbridge') {
    if (!fusePart) {
      record('OVP-02', '过压与浪涌保护', 'WARNING', '缺少输入过流保险丝 / PPTC', '未检测到保险丝', '入口配置自恢复保险丝或熔断器', ['J1'], '在入口增加 1812 PPTC 自恢复保险丝，防止后端短路起火', '实测(BOM/规格)');
    } else {
      record('OVP-02', '过压与浪涌保护', 'PASS', '输入过流保护 PPTC 已配置', `${fusePart.ref}(${fusePart.name})`, '入口具备过流保护', [fusePart.ref], '满足基础过流保护要求', '实测(BOM/规格)');
    }
  }

  // ---- BUCK UVLO & POST-LDO RULES (UVLO-01, LDO-01) ----
  if (c.topology === 'buck') {
    const r1 = effectiveParts.find((p) => p.ref === 'R1');
    const r5 = effectiveParts.find((p) => p.ref === 'R5');
    if (c.spec.uvloDivider || (r1 && r5)) {
      if (!r1 || !r5 || !isPositiveFinite(r1.ratings?.ohms) || !isPositiveFinite(r5.ratings?.ohms)) {
        record(
          'UVLO-01', '欠压锁定(UVLO)', 'WARNING',
          'UVLO 使能分压电阻缺失或阻值无法解析（待核验）',
          `R1=${r1?.ratings?.ohms ?? '缺失'}Ω, R5=${r5?.ratings?.ohms ?? '缺失'}Ω`,
          `在 VinMin=${c.spec.vinMin}V 下 EN ≥ 1.28V（最劣启动 ≤ ${c.spec.vinMin}V）`,
          ['R1', 'R5'],
          '核对 R1/R5 实装阻值，确认最低输入电压下 EN 电压高于芯片最劣上升阈值（TPS54302 为 1.28V）',
          '实测(BOM/规格)'
        );
      } else {
        const rTop = Number(r1.ratings.ohms);
        const rBot = Number(r5.ratings.ohms);
        const vEnMin = Number((c.spec.vinMin * rBot / (rTop + rBot)).toFixed(3));
        const vStartTyp = Number((1.21 * (rTop + rBot) / rBot).toFixed(2));
        const vStartMax = Number((1.28 * (rTop + rBot) / rBot * 1.02).toFixed(2));
        const vStopTyp = Number((1.10 * (rTop + rBot) / rBot).toFixed(2));
        const sev = (vEnMin < 1.21 || vStartTyp > c.spec.vinMin) ? 'CRITICAL'
          : (vEnMin < 1.28 || vStartMax > c.spec.vinMin || vStopTyp <= c.spec.vout) ? 'WARNING' : 'PASS';
        record(
          'UVLO-01', '欠压锁定(UVLO)', sev,
          sev === 'PASS' ? '硬件 UVLO 分压启机阈值与最低输入电压匹配' : 'UVLO 分压阈值与声明最低输入电压不匹配（存在无法启机风险）',
          `R1=${(rTop / 1000).toFixed(1)}kΩ / R5=${(rBot / 1000).toFixed(1)}kΩ → VinMin(${c.spec.vinMin}V) 时 V_EN=${vEnMin}V，Vstart=${vStartTyp}V(最劣 ${vStartMax}V)，Vstop=${vStopTyp}V`,
          `V_EN(VinMin) ≥ 1.28V 且 Vstart_max ≤ ${c.spec.vinMin}V`,
          ['R1', 'R5', 'U1'],
          sev === 'PASS' ? '低温与 ±1% 容差下均可可靠启机并具备欠压关断保护' : `增大下分压电阻 R5（推荐 ${c.uvlo ? `${(c.uvlo.rBotOhms / 1000).toFixed(1)}kΩ` : '15kΩ'}）确保在 ${c.spec.vinMin}V 可靠启机`,
          '实测(BOM/规格)+计算推算'
        );
      }
    }

    const u2 = effectiveParts.find((p) => p.ref === 'U2' || p.category === 'ic_ldo');
    if (c.spec.postLdoVout || u2) {
      if (!c.postLdo || !c.postLdo.specified) {
        record(
          'LDO-01', '后级LDO核验', 'WARNING',
          '后级 LDO 负载电流未定义（待核验，禁止给完整 PASS）',
          `postLdoVout=${c.spec.postLdoVout ?? '-'}V, postLdoIout=未指定`,
          '须在 spec.json 明确 postLdoIout 并完成压差与结温核验',
          ['U2'],
          '在规格书中补充 postLdoIout（如 0.3A），重跑计算与审查确认压差裕量 ≥ 0.3V 且结温安全',
          '实测(BOM/规格)'
        );
      } else {
        const dropMargin = c.postLdo.operatingPoint.dropoutMarginV;
        const pLoss = c.postLdo.operatingPoint.pLossMaxW;
        const baseLdoTj = c.postLdo.thermal.tjEstC;
        // Conservative SOT-223 copper adjustment (only when 4-layer solid ground + thermal vias verified)
        const ldoCoolFactor = (hasPcbData && pcb.hasSolidBottomGndPour && pcb.detectedLayerCount >= 4 && pcb.interiorGndViaCount >= 12) ? 0.80 : 1.0;
        const estLdoTj = Number((c.spec.taMaxC + (baseLdoTj - c.spec.taMaxC) * ldoCoolFactor).toFixed(1));
        const sev = (dropMargin < 0 || estLdoTj > 110) ? 'CRITICAL'
          : (dropMargin < 0.3 || estLdoTj > 90) ? 'WARNING' : 'PASS';
        record(
          'LDO-01', '后级LDO核验', sev,
          sev === 'PASS' ? '后级 LDO 压差裕量与热耗散满足工况要求' : '后级 LDO 压差或温升裕量不足',
          `${c.spec.vout}V→${c.postLdo.vout}V @ ${c.postLdo.ioutA}A：压差裕量 ${dropMargin}V，最劣功耗 ${pLoss}W，估算结温 ${estLdoTj}°C（裸片基准 ${baseLdoTj}°C，Ta=${c.spec.taMaxC}°C）`,
          '压差裕量 ≥ 0.3V 且估算结温 ≤ 90°C',
          ['U2', 'C7', 'C8'],
          sev === 'PASS' ? '保持 SOT-223 TAB 焊盘直连大面积 3.3V/散热铜皮并在实测中确认满载壳温' : '降低后级 LDO 负载电流、扩大 TAB 散热铜皮或改用同步降压',
          '有条件估算'
        );
      }
    }
  }

  // ---- HALF-BRIDGE INDUSTRIAL POWER STAGE RULES (HB-01 .. HB-04, ALL FAIL-CLOSED!) ----
  if (c.topology === 'halfbridge') {
    const fets = effectiveParts.filter((p) => p.category === 'mosfet_n' || p.ref === 'Q1' || p.ref === 'Q2');
    if (!fets.length) {
      record('HB-01', '半桥功率管耐压', 'CRITICAL', '未检测到半桥上下管 MOSFET（Q1/Q2）', '0 颗 MOSFET', `≥ ${c.mosfet?.vdsMinReqV ?? 126}V`, ['Q1', 'Q2'], '补齐 Q1/Q2 功率 MOSFET 器件', '实测(BOM/规格)');
    } else {
      const missingFets = fets.filter((f) => !isPositiveFinite(f.ratings?.vdsMaxV));
      const validVds = fets.map((f) => Number(f.ratings?.vdsMaxV)).filter((v) => Number.isFinite(v) && v > 0);
      const reqVds = c.mosfet?.vdsMinReqV ?? 126;
      const minKnown = validVds.length ? Math.min(...validVds) : null;
      if (minKnown != null && minKnown < c.spec.vbusMax * 1.25) {
        record(
          'HB-01', '半桥功率管耐压', 'CRITICAL',
          '半桥 MOSFET 耐压余量不足（高概率雪崩击穿）',
          `MOS Vdss=${minKnown}V vs VbusMax=${c.spec.vbusMax}V (${(minKnown / c.spec.vbusMax).toFixed(2)}×)${missingFets.length ? `；另有 ${missingFets.map((f) => f.ref).join('/')} 缺失耐压` : ''}`,
          `≥ ${reqVds}V (≥ 1.5× VbusMax)`,
          fets.map((f) => f.ref),
          '升级为 150V/200V 低 Rds(on) MOSFET 或降低母线电压',
          '实测(BOM/规格)'
        );
      } else if (missingFets.length > 0) {
        record(
          'HB-01', '半桥功率管耐压', 'WARNING',
          '半桥 MOSFET 耐压额定值缺失/无法解析（待核验，禁止判 PASS）',
          `缺失 Vdss：${missingFets.map((f) => `${f.ref}(${f.name || '-'})`).join(', ')}${minKnown != null ? `；已知最小=${minKnown}V` : ''}`,
          `全部 MOSFET 明确 Vdss ≥ ${reqVds}V`,
          missingFets.map((f) => f.ref),
          '补齐 MOSFET 器件的 Vdss 额定值后重新审查，禁止缺失参数下放行',
          '实测(BOM/规格)'
        );
      } else {
        const sev = minKnown < reqVds ? 'WARNING' : 'PASS';
        record(
          'HB-01', '半桥功率管耐压', sev,
          sev === 'PASS' ? '半桥上下管 MOSFET 耐压降额充足（含感性关断尖峰裕量）' : '半桥 MOSFET 耐压余量偏紧',
          `MOS Vdss=${minKnown}V vs VbusMax=${c.spec.vbusMax}V (${(minKnown / c.spec.vbusMax).toFixed(2)}×)`,
          `≥ ${reqVds}V (≥ 1.5× VbusMax)`,
          fets.map((f) => f.ref),
          sev === 'PASS' ? '保持 ≥ 150V 大电流 MOSFET 选型' : '建议升级为 ≥ 150V 耐压 MOSFET',
          '实测(BOM/规格)'
        );
      }
    }

    const shunts = effectiveParts.filter((p) => p.category === 'shunt' || String(p.ref || '').startsWith('RS'));
    if (c.spec.externalSense) {
      const ports = ['J7','J8'];
      const complete = ports.every(ref => effectiveParts.some(p => p.ref === ref && p.supplierId === 'C475108'));
      record('HB-02', '外接电流采样', complete && !shunts.length ? 'WARNING' : 'CRITICAL',
        '外接串联回路需要核对装配和额定值', '端子齐全=' + complete + '，板载分流器=' + shunts.length,
        'J7、J8 各自独立串接传感器或短接片', ports,
        '断电核验两路的连接，禁止跨接输出两极。', '实测(BOM/规格)');
    } else if (c.currentSense) {
      if (!shunts.length) {
        record('HB-02', '采样电阻热降额', 'WARNING', '未检测到低端电流采样电阻（RS*）', '0 颗采样电阻', '额定功率 ≥ 1.8× 满载发热', ['RS1'], '补齐低端采样电阻阵列并核验满载功耗', '实测(BOM/规格)');
      } else {
        const missingShunts = shunts.filter((s) => !isPositiveFinite(s.ratings?.powerW) || !isPositiveFinite(s.ratings?.ohms));
        if (missingShunts.length) {
          record(
            'HB-02', '采样电阻热降额', 'WARNING',
            '电流采样电阻阻值或额定功率缺失（待核验，禁止使用默认值推算）',
            `缺失参数：${missingShunts.map((s) => `${s.ref}(ohms=${s.ratings?.ohms ?? '缺失'}, powerW=${s.ratings?.powerW ?? '缺失'})`).join(', ')}`,
            '全部采样电阻明确阻值与额定功率，且额定 ≥ 1.8× 满载发热',
            missingShunts.map((s) => s.ref),
            '核对采样电阻手册补齐 ohms 与 powerW 参数后重新审查',
            '实测(BOM/规格)'
          );
        } else {
          const totalRatedW = shunts.reduce((acc, s) => acc + Number(s.ratings.powerW), 0);
          const rEff = 1 / shunts.reduce((acc, s) => acc + 1 / Number(s.ratings.ohms), 0);
          const pLoadW = Number((c.spec.iout * c.spec.iout * rEff).toFixed(2));
          const margin = totalRatedW / Math.max(0.01, pLoadW);
          const sev = margin < 1.1 ? 'CRITICAL' : margin < 1.8 ? 'WARNING' : 'PASS';
          record(
            'HB-02', '采样电阻热降额', sev,
            sev === 'PASS' ? '低端合金电流采样电阻阵列功耗降额充裕' : '低端电流采样电阻满载功耗超额（脱焊烧毁风险）',
            `${shunts.length}颗并联 Reff=${(rEff * 1000).toFixed(2)}mΩ，满载 ${pLoadW}W / 额定 ${totalRatedW}W (${margin.toFixed(2)}×)`,
            '额定功率 ≥ 1.8× 满载发热',
            shunts.map((s) => s.ref),
            sev === 'PASS' ? '4×10mΩ/2W 并联热裕量优良' : '增加 2512 合金电阻并联颗数或降低采样阻值',
            '实测(BOM/规格)+计算推算'
          );
        }
      }
    }

    const usingPosts = c.spec.terminalStyle === 'T44001';
    const targetA = usingPosts ? Math.max(c.operatingPoint?.connectorCurrentMinA || 0, c.spec.iout * 1.3) : c.spec.iout * 1.3;
    const portRefs = usingPosts ? ['J1', 'J5', 'J2', 'J6'] : ['J1', 'J2'];
    const pwrConns = effectiveParts.filter(p => portRefs.includes(p.ref));
    if (usingPosts && portRefs.some(ref => !pwrConns.some(p => p.ref === ref && p.supplierId === 'C481447'))) {
      record('HB-03', '大电流连接器', 'CRITICAL', 'T44001 单极端子缺失或料号不符', pwrConns.map(p => p.ref).join(', '), '四只 T44001', portRefs, '核对输入及输出的正端和回流端', 'BOM');
    } else if (!pwrConns.length) {
      record('HB-03', '大电流连接器', 'WARNING', '未检测到功率输入/输出端子（J1/J2）', '0 个功率端子', `≥ ${(c.spec.iout * 1.3).toFixed(0)}A`, ['J1', 'J2'], '补齐高电流端子并核验额定载流', '实测(BOM/规格)');
    } else {
      const missingConns = pwrConns.filter((j) => !isPositiveFinite(j.ratings?.iMaxA));
      const validI = pwrConns.map((j) => Number(j.ratings?.iMaxA)).filter((v) => Number.isFinite(v) && v > 0);
      const minKnownI = validI.length ? Math.min(...validI) : null;
      if (minKnownI != null && minKnownI < c.spec.iout) {
        record(
          'HB-03', '大电流连接器', 'CRITICAL',
          '功率接线端子额定电流低于负载电流（过热熔化风险）',
          `端子额定 ${minKnownI}A vs 负载 ${c.spec.iout}A (${(minKnownI / c.spec.iout).toFixed(2)}×)${missingConns.length ? `；另有 ${missingConns.map((j) => j.ref).join('/')} 缺失电流额定值` : ''}`,
          '≥ ' + targetA.toFixed(1) + 'A',
          pwrConns.map((j) => j.ref),
          '将低电流端子更换为 XT60 / 铜鼻子等 ≥ 45A 功率接口',
          '实测(BOM/规格)'
        );
      } else if (missingConns.length > 0) {
        record(
          'HB-03', '大电流连接器', 'WARNING',
          '功率端子额定电流缺失/无法解析（待核验，禁止判 PASS）',
          `缺失 iMaxA：${missingConns.map((j) => `${j.ref}(${j.name || '-'})`).join(', ')}${minKnownI != null ? `；已知最小=${minKnownI}A` : ''}`,
          `全部功率端子明确 iMaxA ≥ ${targetA.toFixed(1)}A`,
          missingConns.map((j) => j.ref),
          '补齐功率端子额定电流参数后重新审查',
          '实测(BOM/规格)'
        );
      } else {
        const sev = minKnownI < targetA ? 'WARNING' : 'PASS';
        record(
          'HB-03', '大电流连接器', sev,
          sev === 'PASS' ? '功率输入/输出端子额定载流满足大电流工况' : '功率接线端子电流裕量偏紧',
          `端子额定 ${minKnownI}A vs 负载 ${c.spec.iout}A (${(minKnownI / c.spec.iout).toFixed(2)}×)`,
          `≥ ${targetA.toFixed(1)}A`,
          pwrConns.map((j) => j.ref),
          sev === 'PASS' ? '另核实连接器与实际导线的接触温升' : '建议升级更高额定电流的功率接口',
          '实测(BOM/规格)'
        );
      }
    }

    const rBoot = effectiveParts.find((p) => p.ref === 'R1');
    if (!rBoot || !isPositiveFinite(rBoot.ratings?.ohms)) {
      record(
        'HB-04', '自举驱动网络', 'WARNING',
        '高边自举限流电阻 R1 缺失或阻值无法解析（待核验）',
        `R1=${rBoot?.ratings?.ohms ?? '缺失'}`,
        '2.2Ω ~ 22Ω (典型 4.7Ω)',
        ['R1', 'D1', 'C4'],
        '核对自举电阻 R1 实装阻值（严禁误贴 kΩ 级阻值导致高边欠压烧管）',
        '实测(BOM/规格)'
      );
    } else {
      const rOhms = Number(rBoot.ratings.ohms);
      const sev = rOhms > 47 ? 'CRITICAL' : rOhms > 22 ? 'WARNING' : 'PASS';
      record(
        'HB-04', '自举驱动网络', sev,
        sev === 'PASS' ? '高边自举限流电阻阻值正确（充电快速稳定）' : '自举限流电阻阻值严重过大（高边驱动欠压烧管风险）',
        `R1 = ${rOhms}Ω`,
        '2.2Ω ~ 22Ω (典型 4.7Ω)',
        ['R1', 'D1', 'C4'],
        sev === 'PASS' ? '配合 US1M 1000V 超快二极管与 10uF 电容自举可靠' : '立即将错贴的 kΩ 级电阻更正为 4.7Ω~10Ω',
        '实测(BOM/规格)'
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
      sev === 'PASS' ? '使用 1% 精度 0603 电阻即可' : '重新匹配 E96 1% 精密分压阻值对',
      '计算推算'
    );
  }

  // ---- RULE 6: Thermal Dissipation & Thermal Via Density (HONEST CONDITIONAL ESTIMATION!) ----
  const baseTj = c.postRegulator ? c.postRegulator.thermal.tjEstC : c.thermal?.tjEstC;
  const reqVias = c.pcbConstraints?.thermalVias || 4;
  if (baseTj != null) {
    if (c.thermal?.assumesExternalHeatsink) {
      // NEVER double-discount PCB vias on top of a vertical TO-220 bolted to an external heatsink!
      const hs = c.thermal.heatsinkAssumption || {};
      const bareTj = c.thermal.tjBareTo220C;
      const condTj = Number(baseTj);
      const hasHeatsinkBom = Boolean(c.thermal.heatsinkInBom);
      const tSev = condTj > 115 ? 'CRITICAL' : (!hasHeatsinkBom || condTj > 90) ? 'WARNING' : 'PASS';
      record(
        'THM-01', '散热与温升', tSev,
        tSev === 'CRITICAL'
          ? '半桥功率管估算结温过高（即使加装散热器仍超限）'
          : '半桥结温为有条件估算（依赖未入 BOM 的外置散热器，须满载实测确认）',
        `有条件估算 Tj=${condTj}°C（前提：外置铝散热器 Rsa≤${hs.rsaMaxCPerW ?? 2.2}°C/W + 绝缘导热垫 Rcs≤${hs.rcsCPerW ?? 0.5}°C/W，${hs.airflow || `Ta=${c.spec.taMaxC}°C`}；裸 TO-220 估算 ${bareTj ?? '>300'}°C，需实测）`,
        'Tj ≤ 90°C 且散热器落入结构/BOM 闭环（CRITICAL > 115°C）',
        ['Q1', 'Q2'],
        `按 ${c.spec.iout}A 目标核对散热器与绝缘垫片，实测管壳温度并据此估算结温`,
        '有条件估算'
      );
    } else {
      // SMD packages soldered flat to PCB copper genuinely benefit from verified solid GND planes + thermal vias
      const hasCopperCooling = Boolean(pcb.hasSolidBottomGndPour && pcb.interiorGndViaCount >= Math.max(4, reqVias));
      const is4LCooling = Boolean(hasCopperCooling && pcb.detectedLayerCount >= 4 && pcb.interiorGndViaCount >= 12);
      const coolFactor = is4LCooling ? 0.72 : (hasCopperCooling ? 0.80 : 1.0);
      const coolLabel = is4LCooling ? '四层铺铜+热过孔条件估算' : (hasCopperCooling ? '双层铺铜+热过孔条件估算' : '裸板基准估算');
      const deltaT = baseTj - c.spec.taMaxC;
      const effTj = Number((c.spec.taMaxC + deltaT * coolFactor).toFixed(1));
      const tSev = effTj > 110 ? 'CRITICAL' : effTj > 90 ? 'WARNING' : 'PASS';
      record(
        'THM-01', '散热与温升', tSev,
        tSev === 'PASS' ? '功率器件结温有条件估算处于安全区间' : '功率器件估算结温偏高，需加强散热设计',
        `条件估算 Tj=${effTj}°C（${coolLabel}，裸板基准 ${baseTj}°C，环温 ${c.spec.taMaxC}°C）`,
        'Tj ≤ 90°C (CRITICAL > 110°C)',
        ['U1'],
        tSev === 'PASS' ? '保持当前散热铜皮与热过孔阵列，首版样板建议做满载温升实测确认' : '扩大顶/底层散热铜皮面积、增加热过孔阵列，或在高压差场景改用开关电源 Buck',
        '有条件估算'
      );
    }
  }
  if (hasPcbData) {
    const viaCountMetric = pcb.interiorGndViaCount;
    const viaSev = viaCountMetric < Math.max(2, Math.floor(reqVias * 0.5)) ? 'CRITICAL'
      : viaCountMetric < reqVias ? 'WARNING' : 'PASS';
    record(
      'THM-02', '散热与温升', viaSev,
      viaSev === 'PASS' ? 'PCB 板内热区/回流 GND 过孔数量达标' : 'PCB 板内散热/回流过孔数量不足',
      `板内 GND/PGND 过孔=${viaCountMetric} 个（含板边屏蔽围栏 GND/PGND 总过孔=${pcb.gndViaCount} 个）`,
      `板内热区/回流过孔 ≥ ${reqVias} 个`,
      ['U1', 'GND'],
      viaSev === 'PASS' ? '热通道连接多层大面积 GND/PGND 散热铜皮' : `在功率器件附近补足至少 ${reqVias} 个 0.3/0.6mm 热过孔`,
      pcbSource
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
      sev === 'PASS' ? '纹波裕量充足' : '增加并联低 ESR 陶瓷输出电容或适当增大电感值',
      '计算推算'
    );
  } else if (c.postRegulator) {
    const m = c.postRegulator.operatingPoint.dropoutMarginV;
    const sev = m < 0 ? 'CRITICAL' : m < 0.3 ? 'WARNING' : 'PASS';
    record('RIP-01', '纹波与稳定性', sev, '整流滤波谷底电压与后级 LDO 压差裕量', `压差裕量 ${m}V（谷底 ${c.dcBus.vdcValleyMin}V）`, '≥ 0.3V', ['C1', 'U1'], sev === 'PASS' ? '全工况不掉压' : '增大 C1 滤波容值或提高输入交流电压', '计算推算');
  }

  // ---- RULE 8: PCB Power Trunk Trace Width & Multi-Layer Pour Current Sharing (PCB-01) ----
  if (hasPcbData) {
    const reqWidths = c.pcbConstraints?.minTraceWidthMil || {};
    const copperOz = Number(c.spec.copperOz || 1);
    const deltaTC = Number(c.currentSharing?.deltaTTraceC || 25);
    const highCurrentMode = Boolean(c.currentSharing?.requiresMultiLayerPour);

    if (highCurrentMode) {
      // High-current (e.g., 30A Half-Bridge): NEVER silently relax 100+ mil down to 60 mil!
      // Quantify TOP+IN2 parallel copper pour capacity, stitching vias, AND explicitly disclose narrow aux taps (e.g. 14mil).
      const hvPowerNets = ['VBUS', 'SW', 'Q2_S'];
      const details = [];
      const issues = [];
      for (const net of hvPowerNets) {
        const trunkW = pcb.trunkWidthByNet[net];
        const minAllW = pcb.allMinWidthByNet?.[net];
        const pourInfo = pcb.pourSummaryByNet?.[net];
        const viaCnt = pcb.viaCountByNet?.[net] ?? 0;

        if (!pourInfo || !pourInfo.regions?.length) {
          issues.push({ net, sev: 'WARNING', msg: `${net}(缺少.epcb2铺铜实测数据，单线${trunkW ?? '-'}mil无法支撑${c.spec.iout}A)` });
          continue;
        }
        let parallelPourCapA = 0;
        const layerTags = [];
        for (const rg of pourInfo.regions) {
          const isExt = rg.layerId === 1 || rg.layerId === 2;
          const capA = estimateCopperStripCapacityA(rg.shortDimMil, copperOz, deltaTC, isExt);
          parallelPourCapA += capA;
          layerTags.push(`L${rg.layerId}:${rg.shortDimMil}mil(≈${capA}A)`);
        }
        parallelPourCapA = Number(parallelPourCapA.toFixed(1));
        const auxNote = (minAllW != null && trunkW != null && minAllW < trunkW) ? `,辅助支路最小${minAllW}mil` : '';
        details.push(`${net}[干线${trunkW ?? '-'}mil${auxNote}; 铺铜${layerTags.join('+')}≈${parallelPourCapA}A; 过孔${viaCnt}个]`);

        if (trunkW != null && trunkW < 60) {
          issues.push({ net, sev: 'CRITICAL', msg: `${net} 功率干线仅 ${trunkW}mil < 60mil` });
        } else if (pourInfo.layers.length < 2 || parallelPourCapA < c.spec.iout) {
          issues.push({ net, sev: 'CRITICAL', msg: `${net} 多层铺铜并联估算载流 ${parallelPourCapA}A < ${c.spec.iout}A（层数=${pourInfo.layers.length}）` });
        } else if (viaCnt < 4) {
          issues.push({ net, sev: 'WARNING', msg: `${net} 层间缝合过孔仅 ${viaCnt} 个（建议 ≥ 5 个配合通孔引脚分流）` });
        }
      }
      // Also verify remaining non-30A drive/control nets against reqWidths
      for (const [net, minReq] of Object.entries(reqWidths)) {
        if (['FB', 'EN', 'BST', 'GND', 'PGND', 'HIN', 'LIN', 'ISENSE', ...hvPowerNets].includes(net)) continue;
        const actual = pcb.trunkWidthByNet[net];
        if (actual == null) continue;
        if (actual < minReq * 0.70) issues.push({ net, sev: 'CRITICAL', msg: `${net}: 实测 ${actual}mil < 要求 ${minReq}mil` });
        else if (actual < minReq * 0.95) issues.push({ net, sev: 'WARNING', msg: `${net}: 实测 ${actual}mil < 要求 ${minReq}mil` });
      }

      if (issues.length) {
        const worst = issues.some((x) => x.sev === 'CRITICAL') ? 'CRITICAL' : 'WARNING';
        record(
          'PCB-01', 'PCB载流线宽与铺铜分流', worst,
          '大电流网络存在铺铜/过孔载流证据不足或局部缩颈风险',
          issues.map((x) => x.msg).join('；'),
          `TOP+IN2 双层 ${copperOz}oz 铺铜并联 ≥ ${c.spec.iout}A、干线 ≥ 60mil、过孔 ≥ 5 个`,
          issues.map((x) => x.net),
          '补齐双层大面积功率铺铜与层间阵列过孔，并对满载 30A 做红外温升实测',
          `${pcbSource}+有条件估算`
        );
      } else {
        record(
          'PCB-01', 'PCB载流线宽与铺铜分流', 'PASS',
          `多层 ${copperOz}oz 铺铜+过孔并联载流满足 ${c.spec.iout}A 条件评估（单线60mil≈${c.currentSharing.single60milTrackCapA}A，由双层宽铺铜+通孔引脚分担）`,
          details.join('；'),
          `双层 ${copperOz}oz 铺铜并联 ≥ ${c.spec.iout}A (ΔT≤${deltaTC}°C)；低流辅助支路与主干明确区分`,
          [],
          '载流基于 TOP+IN2 2oz 铺铜并联与通孔/过孔分流假设（辅助 14mil 支路仅接 U1/LED/RCD 毫安级引脚）；持续 30A 满载建议对 TOP 功率区开窗加锡并做温升实测',
          `${pcbSource}+有条件估算`
        );
      }
    } else {
      const narrowNets = [];
      for (const [net, minReq] of Object.entries(reqWidths)) {
        if (['FB', 'EN', 'BST', 'GND', 'PGND', 'HIN', 'LIN', 'ISENSE'].includes(net)) continue;
        const actual = pcb.trunkWidthByNet[net];
        if (actual == null) continue;
        if (actual < minReq * 0.70) {
          narrowNets.push({ net, sev: 'CRITICAL', msg: `${net}: 实测 ${actual}mil < 要求 ${minReq}mil` });
        } else if (actual < minReq * 0.95) {
          narrowNets.push({ net, sev: 'WARNING', msg: `${net}: 实测 ${actual}mil < 要求 ${minReq}mil` });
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
          '加宽大电流走线或改用顶层局部功率铺铜，禁止使用细信号线承载功率电流',
          pcbSource
        );
      } else {
        const summaryStr = Object.entries(pcb.trunkWidthByNet)
          .filter(([n]) => !['FB', 'EN', 'BST', 'GND'].includes(n))
          .map(([n, w]) => {
            const mn = pcb.allMinWidthByNet?.[n];
            return (mn != null && mn < w) ? `${n}=${w}mil(局部颈缩${mn}mil)` : `${n}=${w}mil`;
          })
          .join(', ');
        record(
          'PCB-01', 'PCB载流线宽', 'PASS',
          '大电流功率网络干线宽度满足 IPC-2152 载流要求',
          summaryStr || '已核验',
          '满足 IPC-2152',
          [],
          '功率干线载流裕量充足',
          pcbSource
        );
      }
    }

    // ---- RULE 8b (PCB-02): Unified Voltage-Derived Clearance Check (Track/Via/Pad/Pour!) ----
    const isHvBoard = c.topology === 'halfbridge';
    // An HV half-bridge board ALWAYS gets a PCB-02 finding (fail-closed when cross-net measurements are missing).
    if (pcb.minTrackToTrackClearanceMil != null || pcb.minHvClearanceMil != null || pcb.minHvClearanceRawMil != null || isHvBoard) {
      const clrPolicy = getClearancePolicy(c.topology, c);
      const isHv = isHvBoard;
      const reqLowVClr = clrPolicy.reqLowVClrMil;
      const reqHvClr = isHv ? clrPolicy.reqHvClrMil : Math.max(reqLowVClr, Number(c.pcbConstraints?.minClearanceMil ?? 10));

      const allClr = pcb.minTrackToTrackClearanceMil;
      const t2pClr = pcb.minTrackToCompPadMil;
      const p2pClr = pcb.minCompPadToCompPadMil;
      const samePadClr = pcb.minTrackToSameCompPadMil;
      // On HV half-bridge boards every HV-involving clearance (track↔track, track↔pad, pad↔pad, via, pour) is
      // already aggregated into minHvClearanceMil by the .epcb2 parser, so pad edges only need the 12V floor.
      // Same-component pin pitch (samePadClr) keeps its own fixed fine-pitch floor.
      const padEdgeMin = [t2pClr, p2pClr].filter((v) => v != null).reduce((a, b) => Math.min(a, b), Infinity);
      // Fail-closed: on an HV half-bridge board the HV clearance MUST come from the HV-specific measurement
      // (computed by the .epcb2 parser). NEVER substitute the low-voltage minimum for it — a missing HV
      // measurement must not read as PASS.
      // Threshold decisions use the UNROUNDED value (minHvClearanceRawMil) — the rounded minHvClearanceMil
      // is presentation only (22.96mil must NOT read as 23.0mil PASS).
      const hvDisplayMil = pcb.minHvClearanceMil;
      const hvClr = isHv ? (pcb.minHvClearanceRawMil != null ? pcb.minHvClearanceRawMil : (pcb.minHvClearanceMil != null ? pcb.minHvClearanceMil : null)) : allClr;
      const hvMissing = isHv && hvClr == null;
      let clrSev = 'PASS';
      if (isHv) {
        if (hvMissing) clrSev = 'WARNING';
        else if (hvClr < reqHvClr * 0.75 || (allClr != null && allClr < 8) || (samePadClr != null && samePadClr < clrPolicy.sameComponentPadEdgeMin)) clrSev = 'CRITICAL';
        else if (hvClr < reqHvClr || (allClr != null && allClr < reqLowVClr) || padEdgeMin < reqLowVClr) clrSev = 'WARNING';
      } else {
        if ((allClr != null && allClr < 8) || padEdgeMin < 6 || (samePadClr != null && samePadClr < clrPolicy.sameComponentPadEdgeMin)) clrSev = 'CRITICAL';
        else if ((allClr != null && allClr < reqLowVClr) || padEdgeMin < reqLowVClr) clrSev = 'WARNING';
      }

      const partsDesc = [];
      if (allClr != null) partsDesc.push(`全网最小线距=${allClr}mil${pcb.minTrackToTrackPair ? `(${pcb.minTrackToTrackPair})` : ''}`);
      if (isHv && hvClr != null) {
        // Show the unambiguous value when the rounded presentation would hide a sub-threshold result (22.96 → 23.0).
        const rounded = hvDisplayMil != null ? hvDisplayMil : Number(hvClr.toFixed(1));
        const showMil = hvClr < reqHvClr && Number(hvClr.toFixed(1)) >= reqHvClr ? Number(hvClr.toFixed(2)) : rounded;
        partsDesc.push(`高压区最小间距=${showMil}mil${pcb.minHvClearanceDetail ? `(${pcb.minHvClearanceDetail})` : ''}`);
      }
      if (hvMissing) partsDesc.push('高压区实测间距缺失（无法确认 HV 间距，不得以低压最小线距替代）');
      if (pcb.minTrackToViaMil != null) partsDesc.push(`线↔过孔=${pcb.minTrackToViaMil}mil`);
      if (pcb.minViaToViaMil != null) partsDesc.push(`过孔↔过孔=${pcb.minViaToViaMil}mil`);
      if (t2pClr != null) partsDesc.push(`线↔器件焊盘=${t2pClr}mil${pcb.minTrackToCompPadPair ? `(${pcb.minTrackToCompPadPair})` : ''}`);
      if (p2pClr != null) partsDesc.push(`跨器件焊盘=${p2pClr}mil${pcb.minCompPadToCompPadPair ? `(${pcb.minCompPadToCompPadPair})` : ''}`);
      if (pcb.minPourToPourSameLayerMil != null) partsDesc.push(`同层铺铜间距=${pcb.minPourToPourSameLayerMil}mil${pcb.minPourToPourPair ? `(${pcb.minPourToPourPair})` : ''}`);

      record(
        'PCB-02', 'PCB安全线距规范', clrSev,
        clrSev === 'PASS' ? '跨网络走线/过孔/铺铜安全间距符合电压分级规范' : hvMissing ? '高压区实测间距缺失，无法确认 HV 间距（fail-closed）' : '跨网络或高压区域最小间距低于计算出的电气安全规范',
        partsDesc.join('；'),
        isHv
          ? `高压区(80V/140Vpk) ≥ ${reqHvClr}mil (${(reqHvClr * 0.0254).toFixed(2)}mm)，12V 控制区 ≥ ${reqLowVClr}mil`
          : `≥ ${reqLowVClr}mil (Power 12mil / AC 20mil)`,
        [],
        clrSev === 'PASS' ? '走线、过孔与同层铜岛间距均满足对应电压等级要求' : `拉大不同电位间距至 ≥ ${isHv ? reqHvClr : reqLowVClr}mil 并在 PCB_Drc 中与计算阈值保持一致`,
        pcbSource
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
        rqSev === 'PASS' ? '走线角度与抗酸蚀工艺优良' : '开启严格 ≥135° 钝角路由与轴向焊盘引出，消除所有 <90° 锐角弯与斜角短桩',
        pcbSource
      );
    }

    // ---- RULE 8c (DFM-01): True Component Physical Body Overlap & Hand-Soldering Clearance ----
    const bc = pcbMetrics?.bodyClearanceVerification || diskPcb?.padBodyClearanceVerification;
    if (bc && bc.checkedComponents > 1) {
      const dfmSev = bc.collisionCount > 0 ? 'CRITICAL'
        : (bc.minComponentGapMil != null && bc.minComponentGapMil < 35) ? 'WARNING' : 'PASS';
      const detail = bc.collisionCount > 0
        ? `存在 ${bc.collisionCount} 对器件实体叠压：${bc.bodyCollisions.map((col) => `${col.a}↔${col.b}(重叠${col.overlapMil}mil)`).join('；')}`
        : `0 叠压，实测器件实体最小间距 ${bc.minComponentGapMil}mil (${(bc.minComponentGapMil * 0.0254).toFixed(2)}mm)`;
      record(
        'DFM-01', '可制造性与焊接间距', dfmSev,
        dfmSev === 'PASS' ? '全部器件实体轮廓零叠压且满足手焊工艺间隙' : '存在器件实体轮廓叠压或过近（无法正常焊接/装配风险）',
        detail,
        '0 叠压且最小实体间距 ≥ 35mil (0.9mm)',
        bc.bodyCollisions.flatMap((col) => [col.a, col.b]),
        dfmSev === 'PASS' ? '器件间隙充裕，可直接手工焊接或 SMT 贴片' : '按真实封装 BBox 拉开相邻器件间距（端子/大电感/电解电容旁留 ≥ 60mil）',
        pcbMetrics?.bodyClearanceVerification ? '实测(EDA BBox)' : '实测(.epcb2)'
      );
    }
  }

  // ---- RULE 8d (PCB-04): Exact-Geometry Dangling (CRITICAL) vs Ambiguous Boundary (WARNING/UNKNOWN) Via Detection ----
  const danglingCnt = pcb.danglingViaCount ?? 0;
  const ambiguousCnt = pcb.ambiguousViaCount ?? 0;
  if (hasPcbData && (danglingCnt > 0 || ambiguousCnt > 0)) {
    const sev = danglingCnt > 0 ? 'CRITICAL' : 'WARNING';
    const sample = [
      ...(pcb.danglingVias || []).slice(0, 4).map((v) => `${v.net || 'NO_NET'}@(${v.x},${v.y})[DISCONNECTED gap=${v.minGapMil ?? 'inf'}mil]`),
      ...(pcb.ambiguousVias || []).slice(0, 4).map((v) => `${v.net || 'NO_NET'}@(${v.x},${v.y})[UNKNOWN gap=${v.minGapMil}mil]`),
    ].join(', ');
    record(
      'PCB-04', 'PCB连通与过孔完整性', sev,
      danglingCnt > 0
        ? '检测到已确认断开的悬空孤立过孔（未与同网铜箔/走线/焊盘接触）'
        : '检测到过孔处于临界间隙带（UNKNOWN，待人工核验，禁止直接认定导通）',
      `已确认悬空(CRITICAL)=${danglingCnt} 个，临界待核验(UNKNOWN)=${ambiguousCnt} 个（${sample}）`,
      '0 个悬空过孔且 0 个临界气隙过孔（真实几何接触间隙 ≤ 1e-4 mil）',
      Array.from(new Set([...(pcb.danglingVias || []), ...(pcb.ambiguousVias || [])].map((v) => v.net).filter(Boolean))),
      danglingCnt > 0
        ? '必须清理悬空废孔或将过孔中心真实压入同网铜箔/走线，重新铺铜并运行 DRC 复验'
        : '在嘉立创 2D 放大检查临界气隙过孔的实际铜箔搭接情况并消除边缘切触风险',
      pcbSource
    );
  }

  // ---- RULE 9: EMI — SW Switch Node to FB Sensitive Trace Isolation ----
  if (hasPcbData && c.pcbConstraints?.minSwToFbClearanceMil && pcb.minSwToFbMil != null) {
    const req = c.pcbConstraints.minSwToFbClearanceMil;
    const sev = pcb.minSwToFbMil < 20 ? 'CRITICAL' : pcb.minSwToFbMil < req ? 'WARNING' : 'PASS';
    record(
      'EMI-01', '电磁兼容(EMI)', sev,
      sev === 'PASS' ? 'SW 开关节点与 FB 敏感反馈走线隔离充足' : 'SW 高 dv/dt 节点距 FB 反馈走线过近（耦合振荡风险）',
      `实测最小间距 ${pcb.minSwToFbMil}mil (${(pcb.minSwToFbMil * 0.0254).toFixed(2)}mm)`,
      `≥ ${req}mil (${(req * 0.0254).toFixed(2)}mm)`,
      ['SW', 'FB'],
      sev === 'PASS' ? '反馈采样远离噪声源' : '将 FB 分压电阻移至远离 SW 和电感的安静区，重新绕线保持 ≥ 40mil 隔离',
      pcbSource
    );
  }

  // ---- RULE 10: EMI — High-Frequency Hot-Loop Compactness ----
  if (hasPcbData && pcb.hotLoopDistanceMil != null) {
    const maxD = c.pcbConstraints?.maxCinToIcDistanceMil || c.pcbConstraints?.maxCoutToDiodeDistanceMil || 220;
    const sev = pcb.hotLoopDistanceMil > maxD * 1.8 ? 'CRITICAL' : pcb.hotLoopDistanceMil > maxD * 1.25 ? 'WARNING' : 'PASS';
    record(
      'EMI-02', '电磁兼容(EMI)', sev,
      sev === 'PASS' ? '高频功率热环路布局紧凑' : '高频去耦/热环路器件距主控偏远（寄生电感与振铃风险）',
      `实测热环路核心间距 ${pcb.hotLoopDistanceMil}mil (${(pcb.hotLoopDistanceMil * 0.0254).toFixed(2)}mm)`,
      `≤ ${Math.round(maxD * 1.25)}mil`,
      c.topology === 'halfbridge' ? ['C3', 'Q1'] : ['C2', 'U1'],
      sev === 'PASS' ? '高频 di/dt 环路面积受控' : '将高频去耦电容（100nF/主滤波电容）紧贴主控 VIN/GND 或续流二极管引脚放置',
      pcbSource
    );
  }

  // ---- RULE 10b (EMI-03): High-Impedance FB Node Compactness ----
  if (hasPcbData && c.feedback && pcb.fbTotalLenMil != null) {
    const fbSev = pcb.fbTotalLenMil > 900 ? 'CRITICAL' : pcb.fbTotalLenMil > 520 ? 'WARNING' : 'PASS';
    record(
      'EMI-03', '电磁兼容(EMI)', fbSev,
      fbSev === 'PASS' ? '高阻 FB 反馈节点走线短小紧凑（抗噪能力强）' : '高阻 FB 节点走线偏长（易拾取开关噪声）',
      `实测 FB 走线总长 ${pcb.fbTotalLenMil}mil (${(pcb.fbTotalLenMil * 0.0254).toFixed(1)}mm)`,
      '≤ 520mil (13.2mm，分压电阻紧贴 U1.FB 引脚)',
      ['FB', 'R2', 'R3'],
      fbSev === 'PASS' ? 'R2/R3 紧贴主控 FB 引脚，由低阻 VOUT 开尔文采样远端输出电容' : '将 R2/R3 移至紧邻 U1.FB 处，缩短高阻 FB 走线并延长低阻 VOUT 采样线',
      pcbSource
    );
  }

  // ---- RULE 11: Solid Bottom (and 4-Layer Inner) GND Reference Plane Integrity ----
  if (hasPcbData) {
    if (!pcb.hasSolidBottomGndPour) {
      record(
        'GND-01', '地平面完整度', 'CRITICAL',
        '底层缺少完整的 GND 参考平面铺铜',
        '底层 GND 铺铜 = 无',
        '强制底层完整实心 GND 铺铜',
        ['GND'],
        '在 Bottom Layer 创建整板实心 GND 铺铜并重建覆铜区域，降低回流阻抗与 EMI 辐射',
        pcbSource
      );
    } else if (pcb.bottomNonGndTracks > 6) {
      record(
        'GND-01', '地平面完整度', 'WARNING',
        '底层非 GND 走线过多，存在切碎地回流平面风险',
        `底层非 GND 线段 ${pcb.bottomNonGndTracks} 条`,
        '≤ 6 条（尽量全顶层走线）',
        ['GND'],
        '优化器件摆放角度，将信号与功率走线集中在顶层，保持底层 GND 完整',
        pcbSource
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
        pcb.detectedLayerCount >= 4 ? '四层紧耦合参考地平面，高频开关回流阻抗极低' : '参考地回流路径优良',
        pcbSource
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
      sev === 'PASS' ? 'EDA 原生连通与 DRC 闭环通过（仍需结合下方人工必核清单终检）' : '修复未布通网络或 DRC 间距错误后重新复验',
      '实测(EDA DRC)'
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
      '优先核验/清零未闭环告警',
      blockers.slice(0, 6).map((b) => b.id).join(' / '),
      `本次审查存在 ${blockers.length} 项 CRITICAL/WARNING（含条件前提或待核验项），发板前务必逐项落实整改或条件确认。`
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
      spec.terminalStyle === 'T44001' ? 'J1/J5, J2/J6, Q1/Q2, C1/C2/C3' : 'J1 (XT60), Q1/Q2, C1/C2/C3',
      `核对输入输出端子极性和防误接措施；确认 Q1/Q2 VDS 耐压（≥ ${Math.ceil(vbusMax * 1.5)}V）、电解电容 C1/C2 负白边方向及 C3 高压去耦电容耐压。`
    );
    add(
      'P1',
      '半桥死区互锁与默认关断',
      'U1 (EG2106), R11/R12, J4',
      `核对驱动芯片 HIN/LIN 逻辑极性与手册一致，确认 R6/R10 上电默认下拉关断，MCU 侧强制设置 ≥ ${deadNs}ns 硬件死区防上下管直通。`
    );
    add(
      'P1',
      '自举回路与栅极驱动路径',
      'R1, D1, C4, R2/R3, D2/D3',
      '核对快恢复二极管 D1 阴极朝向 VB、自举电容 C4 紧贴 VB-VS 且耐压 ≥ 25V，以及栅极快关二极管 D2/D3 反向加速方向无反贴。'
    );
    add(
      'P1',
       `外置散热器装配与 ${iout}A 满载温升实测`,
      spec.externalSense ? 'Q1/Q2, J7/J8, J2' : 'Q1/Q2, RS1~RS4, J2',
      `按 ${layers} 层 ${copperOz}oz 工艺下单；按当前热模型，需为 Q1/Q2 加装 Rsa≤2.2°C/W 外置铝散热器与绝缘导热垫，并在 ${iout}A 满载下实测 MOS 管壳与铺铜温升（必要时表层开窗加锡）。`
    );
    add(
      'P1',
      'PGND/GND 星形隔离与 80V 内电层间距',
      'IN1_GND, IN2_PWR, R13',
      spec.externalSense ? '确认 R13 单点连接 GND 与 PGND，Q2 源极接 PGND。检查 J8 只串入输入正线，J7 只串入 SW 输出，J4.3 留空。' :
      '在嘉立创 2D 逐层视图复核功率地 PGND 与信号地 GND 仅经 R13 单点星形汇接，IN2 电源层 VBUS/SW/Q2_S/PGND 间距 ≥ 22mil。'
    );
    add(
      'P2',
      '封装方向、测试点与结构防呆',
      'BOM C编号, 端子, M3',
      '在嘉立创 3D 视图抽检所有贴片 IC/二极管 1 脚圆点与立创 SMT 坐标旋转角，确认端子/排针朝向及插拔无干涉、M3 安装孔周围铜皮净空。'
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
      '主控芯片 1 脚方向与 UVLO/自举配置',
      'U1, C3 (BST), R1/R5',
      `对照数据手册核对 U1 引脚 1 圆点与封装焊盘映射，确认 BST 电容连接在 SW-BST 之间、UVLO 分压 R1/R5 在最低输入 ${spec.vinMin ?? 10.5}V 下可靠启机。`
    );
    add(
      'P1',
      '高频开关热环路与凯尔文 FB 采样',
      'C2, L1, R2/R3, FB',
      '复核高频去耦电容 C2 紧贴 U1.VIN/GND、电感 L1 贴近 U1.SW；确认 R2/R3 靠近 U1.FB 引脚且采样线从末级输出电容引出，避开 L1 磁场下方。'
    );
    add(
      'P1',
      hasPostLdo ? `主轨 ${vout}V 与后级 ${spec.postLdoVout || 3.3}V LDO 输出校验` : `输出 ${vout}V/${iout}A 滤波电容与极性丝印`,
      hasPostLdo ? 'C4~C8, U2, J2, J3, LED1/LED2' : 'C4/C5/C6, J2',
      hasPostLdo
        ? `核对 J2(${vout}V) 与 J3(${spec.postLdoVout || 3.3}V) 丝印标注及 U2 (LDO) 1/2/3 引脚顺序（GND/VOUT/VIN 极易接反），确认双色上电 LED 阴极方向及满载壳温。`
        : '核对 J2 输出正负丝印、输出电容耐压与实测 DC-Bias 后有效容值，确认首次上电空载/轻载纹波测点易探针接触。'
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
    `- **审查结论**：\`${report.summary.verdict}\`（严重问题 **${report.summary.critical}** / 警告与待核验 **${report.summary.warning}** / 通过 **${report.summary.pass}**，共 ${report.summary.totalChecks} 项）`,
    `- **电源拓扑**：\`${report.topology.toUpperCase()}\``,
    report.eprj3Path ? `- **审查工程**：\`${report.eprj3Path}\`` : null,
    `- **口径说明**：\`实测(.epcb2)\` 与 \`实测(EDA DRC)\` 来自落盘工程文件/原生 DRC；\`计算推算\` 与 \`有条件估算\` 基于理论模型与显式边界条件，需结合首版实测确认。`,
    '',
    '| 规则 | 维度 | 等级 | 数据来源 | 检查项 | 实测值 / 评估值 | 工程标准 | 整改建议 |',
    '|---|---|---|---|---|---|---|---|',
  ].filter((x) => x !== null);

  for (const f of report.findings) {
    lines.push(`| ${f.id} | ${f.category} | ${icon[f.severity]} | ${f.source || '计算推算'} | ${f.title} | ${f.measured} | ${f.threshold} | ${f.advice} |`);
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

module.exports = { auditPowerDesign, buildPreFabHumanChecklist, estimateCopperStripCapacityA, renderAuditMarkdown, evaluateFormatGate };
