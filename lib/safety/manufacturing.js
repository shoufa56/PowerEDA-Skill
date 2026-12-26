'use strict';

/**
 * Pre-Fabrication Safety Review — Manufacturing & Real Gerber Geometry Checks (MFG-01 ~ MFG-06).
 *
 * v0.8.0 Hardening:
 *  - Replaces trivial ZIP existence/non-empty checks with real Gerber RS-274X/X2 & Excellon
 *    geometry reconstruction (`lib/safety/gerber-parser.js`).
 *  - Verifies actual per-layer minimum conductor clearance, accidental copper bridges across HV
 *    barriers, residual copper in HV keepout zones, board-edge/slot clearance, and Gerber vs .epcb2 diff.
 *  - Refuses PASS on stub/empty-geometry Gerber files that contain no real copper primitives.
 */

const path = require('path');
const { extractZipEntries, analyzeGerberZip } = require('./gerber-parser');

const MIL_TO_MM = 0.0254;

/**
 * Backward-compatible ZIP entry listing helper.
 */
function listZipEntries(zipPath) {
  const res = extractZipEntries(zipPath);
  return {
    ok: res.ok,
    error: res.error,
    sizeBytes: res.sizeBytes,
    sha256: res.sha256,
    entries: (res.entries || []).map((e) => ({
      name: e.name,
      compSize: e.compSize,
      uncompSize: e.uncompSize,
    })),
  };
}

function runManufacturingSafetyChecks({ spec, calc, diskPcb = null, insulationCoord = null, gerberPath = null, safetyProfile = {} }) {
  const findings = [];
  const layers = diskPcb?.detectedLayerCount || Number(spec.layers || 2);
  const copperOz = Number(spec.copperOz || 1);
  const hvKeepoutRect = safetyProfile.hvKeepoutRectMm || null;
  let gerberAnalysis = null;

  function add(id, status, title, measured, threshold, affected, advice, source, basis, provenance) {
    findings.push({
      id,
      category: '制造安全审查',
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

  // ---- MFG-01: Independent Gerber X2/RS-274X + Excellon Geometry Audit ----
  if (!gerberPath) {
    add(
      'MFG-01', 'UNKNOWN',
      '未提供 Gerber ZIP 制造包，无法执行独立 Gerber 几何重建与复核',
      'gerberPath=未提供',
      '须解析真实 Gerber X2/RS-274X 与 Excellon 钻孔几何，验证铜距、残铜、铜桥及与 .epcb2 一致性',
      [],
      '先运行 `node bin/powereda.js export` 导出 Gerber ZIP 并通过 `--gerber <path>` 传入复核',
      '产物缺失',
      '独立 Gerber X2/RS-274X + Excellon 几何重建审查',
      'missing'
    );
  } else {
    gerberAnalysis = analyzeGerberZip(gerberPath, { diskPcb, hvKeepoutRect });
    if (!gerberAnalysis.ok) {
      add(
        'MFG-01', 'CRITICAL',
        'Gerber ZIP 文件损坏或无法解析',
        gerberAnalysis.error,
        '合法非空 Gerber ZIP 归档',
        [path.basename(gerberPath)],
        '重新导出 Gerber 并校验 ZIP 完整性',
        '实测(Gerber ZIP)',
        'Gerber 归档完整性检查',
        'measured'
      );
    } else {
      const missing = [];
      if (!gerberAnalysis.hasTopCopper) missing.push('顶层铜皮(GTL)');
      if (!gerberAnalysis.hasBottomCopper) missing.push('底层铜皮(GBL)');
      if (!gerberAnalysis.hasOutline) missing.push('板框(GKO)');
      if (!gerberAnalysis.hasSolderMask) missing.push('阻焊(GTS/GBS)');
      if (!gerberAnalysis.hasDrill) missing.push('钻孔(DRL)');
      if (layers >= 4 && gerberAnalysis.copperLayerCount < layers) {
        missing.push(`内电层(期望${layers}铜层, 实测${gerberAnalysis.copperLayerCount}层)`);
      }

      const minFabClearanceMm = Number(safetyProfile.minFabClearanceMm ?? 0.12);
      const reqInsClearMm = insulationCoord?.complete ? insulationCoord.reqClearanceMm : minFabClearanceMm;
      const effectiveClearThresh = Math.max(minFabClearanceMm, insulationCoord?.isHazardousVoltage ? reqInsClearMm : minFabClearanceMm);

      const criticalIssues = [];
      if (missing.length) criticalIssues.push(`缺失关键层: ${missing.join('/')}`);
      if (gerberAnalysis.emptyFiles.length) criticalIssues.push(`存在空文件: ${gerberAnalysis.emptyFiles.join('/')}`);
      if (gerberAnalysis.accidentalBridges.length) {
        criticalIssues.push(`检出 ${gerberAnalysis.accidentalBridges.length} 处跨越高压隔离带的意外铜桥 (${gerberAnalysis.accidentalBridges.map((b) => b.layer).join('/')})`);
      }
      if (gerberAnalysis.hvKeepoutViolations.length) {
        criticalIssues.push(`高压禁铜区检出 ${gerberAnalysis.hvKeepoutViolations.length} 处残铜侵入`);
      }
      if (gerberAnalysis.minClearanceMm != null && gerberAnalysis.minClearanceMm < effectiveClearThresh) {
        criticalIssues.push(`Gerber 实测最小导体间距 ${gerberAnalysis.minClearanceMm}mm < 安全/工艺下限 ${effectiveClearThresh}mm`);
      }
      if (gerberAnalysis.minEdgeClearanceMm != null && gerberAnalysis.minEdgeClearanceMm < 0.25) {
        criticalIssues.push(`Gerber 铜皮距板边仅 ${gerberAnalysis.minEdgeClearanceMm}mm (< 0.25mm 铣边露铜风险)`);
      }
      if (gerberAnalysis.edaDiffs.length) {
        criticalIssues.push(`Gerber 与 .epcb2 存在几何差异: ${gerberAnalysis.edaDiffs.join('；')}`);
      }

      if (criticalIssues.length) {
        add(
          'MFG-01', 'CRITICAL',
          '独立 Gerber 几何复核检出严重制造/绝缘缺陷（禁止发板）',
          `铜层=${gerberAnalysis.copperLayerCount}，图元=${gerberAnalysis.totalCopperPrimitives}，钻孔=${gerberAnalysis.totalHoles}，槽=${gerberAnalysis.totalSlots}，最小铜距=${gerberAnalysis.minClearanceMm ?? 'N/A'}mm；缺陷：${criticalIssues.join('；')}`,
          `铜层完整、最小铜距 ≥ ${effectiveClearThresh}mm、板边 ≥ 0.25mm、0 铜桥、0 高压禁铜区残铜、与 .epcb2 一致`,
          criticalIssues,
          '在 EDA 中修复上述 Gerber 几何缺陷并重新导出完整制造包后再复核',
          '实测(Gerber几何重建)',
          '独立 Gerber RS-274X/X2 与 Excellon 几何重建审查',
          'measured'
        );
      } else if (gerberAnalysis.totalCopperPrimitives === 0) {
        add(
          'MFG-01', 'UNKNOWN',
          'Gerber 铜层中未解析到任何有效走线/焊盘/铺铜图元（禁止用空壳/注释文件放行）',
          `文件数=${gerberAnalysis.entryCount}，大小=${gerberAnalysis.sizeBytes}B，有效铜图元=0`,
          '铜层须包含可解析的真实 RS-274X/X2 走线(D01)、焊盘(D03)或覆铜(G36/G37)图元',
          [path.basename(gerberPath)],
          '检查 Gerber 导出格式是否为标准 RS-274X/X2 并确认非空壳占位包',
          '实测(Gerber几何重建)',
          '独立 Gerber 几何完整性验证（拒绝空壳文件误报 PASS）',
          'missing'
        );
      } else {
        add(
          'MFG-01', 'PASS',
          `独立 Gerber 几何重建复核通过（${gerberAnalysis.copperLayerCount} 铜层，${gerberAnalysis.totalCopperPrimitives} 图元，${gerberAnalysis.totalHoles} 钻孔）`,
          `最小导体间距=${gerberAnalysis.minClearanceMm != null ? `${gerberAnalysis.minClearanceMm}mm` : '单连通域'}，板边铜距=${gerberAnalysis.minEdgeClearanceMm != null ? `${gerberAnalysis.minEdgeClearanceMm}mm` : 'N/A'}，SHA-256=${gerberAnalysis.sha256.slice(0, 12)}…`,
          `铜层完整、最小铜距 ≥ ${effectiveClearThresh}mm、0 铜桥、0 高压禁铜区残铜、与 .epcb2 一致`,
          [],
          '发板前建议再用板厂 DFM 预览做最终视觉复核',
          '实测(Gerber几何重建)',
          '独立 Gerber RS-274X/X2 与 Excellon 几何重建审查',
          'measured'
        );
      }
    }
  }

  // ---- MFG-02: PCB Material, Board Thickness, Copper Weight & Hole-Copper Tolerance ----
  const material = safetyProfile.pcbMaterial || null;
  const thicknessMm = safetyProfile.boardThicknessMm != null ? Number(safetyProfile.boardThicknessMm) : null;
  if (!material || thicknessMm == null) {
    add(
      'MFG-02', insulationCoord?.isHazardousVoltage ? 'UNKNOWN' : 'WARNING',
      '制版工艺参数（板材 TG/CTI、板厚）未显式锁定',
      `material=${material ?? '未提供'}，boardThicknessMm=${thicknessMm ?? '未提供'}，layers=${layers}L，copper=${copperOz}oz`,
      '高压/大功率板须明确 FR4 TG/CTI 等级、板厚（常规 1.6mm）、铜厚与孔铜公差',
      [],
      '在 safety-profile 中锁定板材（如 FR4-TG150 CTI≥175）、板厚（1.6mm）与铜厚（1oz/2oz），并在板厂下单时一致勾选',
      '工艺参数缺失',
      'PCB 基材、板厚与铜厚制造规格核验',
      'missing'
    );
  } else {
    const st = thicknessMm < 0.8 && layers >= 4 ? 'WARNING' : 'PASS';
    add(
      'MFG-02', st,
      st === 'PASS' ? 'PCB 基材、板厚与铜厚工艺规格已锁定' : '四层板板厚偏薄，需确认介质厚度与机械强度',
      `material=${material}，板厚=${thicknessMm}mm，层数=${layers}L，铜厚=${copperOz}oz`,
      '标准电源板推荐 FR4-TG150+ / 1.6mm / 1~2oz Cu / 孔铜 ≥ 20μm',
      [],
      '下单时核对板厂叠层压合报告与成品铜厚公差',
      '用户输入(工艺)',
      'PCB 基材与制版工艺规格核验',
      'user_input'
    );
  }

  // ---- MFG-03: High-Voltage Area Residual / Dangling Copper Check ----
  const gerberHvCount = gerberAnalysis?.ok ? gerberAnalysis.hvKeepoutViolations.length : 0;
  if (!diskPcb && !gerberAnalysis?.ok) {
    add('MFG-03', 'UNKNOWN', '缺少 .epcb2 与 Gerber 数据，无法核验高压区残铜/孤岛铜皮', 'diskPcb=缺失, gerber=缺失', '0 条悬空 POURED 且高压隔离带无孤岛残铜', [], '提供真实 .epcb2 或 Gerber 复核高压隔离区残铜', '实测数据缺失', '高压区残铜检查', 'missing');
  } else {
    const dangling = Number(diskPcb?.danglingPouredCount || 0);
    const st = dangling > 0 || gerberHvCount > 0 ? 'CRITICAL' : 'PASS';
    add(
      'MFG-03', st,
      st === 'PASS' ? '板档铺铜拓扑与 Gerber 高压区干净（0 悬空 POURED，0 禁铜区残铜）' : '检出悬空 POURED 残铜或 Gerber 高压隔离带残铜侵入',
      `有效铺铜=${diskPcb?.pourCount ?? 'N/A'}，悬空 POURED=${dangling}，Gerber 禁铜区侵入=${gerberHvCount}`,
      '0 条悬空 POURED，高压区禁止残留未接地孤岛铜皮',
      dangling > 0 ? (diskPcb.danglingPouredIds || []).slice(0, 4) : (gerberHvCount > 0 ? ['HV_KEEPOUT'] : []),
      st === 'PASS' ? '发板前在 Gerber 视图复核高压区无碎铜尖角与孤岛铜皮' : '清理悬空 POURED 与高压隔离带残铜并重新导出 Gerber',
      gerberAnalysis?.ok ? '实测(.epcb2+Gerber)' : '实测(.epcb2)',
      '残铜与孤岛铺铜制造风险检查',
      'measured'
    );
  }

  // ---- MFG-04: Solder Mask Bridge & Pad Clearance Risk ----
  const minPadGapMil = diskPcb?.minTrackToSameCompPadMil ?? diskPcb?.minTrackToCompPadMil ?? null;
  if (minPadGapMil == null) {
    add('MFG-04', 'WARNING', '缺少焊盘级实测间距，须人工确认阻焊桥与焊盘连锡风险', 'minPadGapMil=缺失', '相邻异网焊盘/走线边到边 ≥ 6~8mil（满足最小阻焊桥 ≥ 4mil 工艺）', [], '使用板厂 DFM 工具复核细间距 IC 引脚间阻焊桥宽度', '实测数据缺失', '阻焊桥与焊接连锡风险检查', 'missing');
  } else {
    const st = minPadGapMil < 5.0 ? 'CRITICAL' : minPadGapMil < 8.0 ? 'WARNING' : 'PASS';
    add(
      'MFG-04', st,
      st === 'PASS' ? '焊盘与走线工艺间隙满足常规阻焊桥要求' : '局部焊盘/走线间距偏紧，存在阻焊开窗露铜或连锡风险',
      `最小焊盘边间距=${minPadGapMil}mil (${(minPadGapMil * MIL_TO_MM).toFixed(2)}mm)`,
      '≥ 8mil 常规安全（< 5mil 极易连锡/无阻焊桥）',
      [],
      '细间距封装打样时开启板厂阻焊桥优化并核对钢网开窗比例',
      '实测(.epcb2)',
      '阻焊桥与 SMT 焊接连锡制造规则',
      'measured'
    );
  }

  // ---- MFG-05: Board Edge, Mounting Hole & Metal Structure Manufacturability ----
  const hasOutline = Boolean(diskPcb?.boardBounds || gerberAnalysis?.outlineBoundsMm);
  const edgeMm = gerberAnalysis?.minEdgeClearanceMm;
  const st05 = !hasOutline ? 'WARNING' : (edgeMm != null && edgeMm < 0.25 ? 'CRITICAL' : 'PASS');
  add(
    'MFG-05', st05,
    st05 === 'PASS' ? '板框尺寸与板边铜距已落盘量化' : st05 === 'CRITICAL' ? 'Gerber 铜皮距板边不足 0.25mm（V-Cut/铣边露铜短路风险）' : '未检测到板框轮廓，须人工核对板框与安装孔',
    hasOutline
      ? `板框=${gerberAnalysis?.outlineBoundsMm ? `${gerberAnalysis.outlineBoundsMm.widthMm}×${gerberAnalysis.outlineBoundsMm.heightMm}mm` : `${(diskPcb.boardBounds.widthMil * MIL_TO_MM).toFixed(1)}×${(diskPcb.boardBounds.heightMil * MIL_TO_MM).toFixed(1)}mm`}${edgeMm != null ? `，最小板边铜距=${edgeMm}mm` : ''}`
      : 'boardBounds=缺失',
    '板框闭合、板边铜距 ≥ 0.25mm（高压边 ≥ 绝缘要求）、安装孔净空明确',
    [],
    '用导出的 3D STEP 核对 M3 螺丝头、接线端子插拔空间及外壳结构间隙',
    hasOutline ? '实测(.epcb2/Gerber)' : '实测数据缺失',
    '机械结构与板边制造性检查',
    hasOutline ? 'measured' : 'missing'
  );

  // ---- MFG-06: Insulation Distance After Deducting Manufacturing Tolerance ----
  const tolMm = Number(safetyProfile.mfgToleranceMm ?? (copperOz >= 2 ? 0.12 : 0.08));
  if (!insulationCoord || !insulationCoord.complete) {
    add(
      'MFG-06', 'UNKNOWN',
      '绝缘协调参数未完整，无法核验扣除制造公差后的绝缘净裕量（禁止放行）',
      `制造蚀刻/对位公差预扣=${tolMm}mm，绝缘目标=UNKNOWN`,
      '实测最小铜距 − 制造公差 ≥ 绝缘协调要求值',
      [],
      '先补齐 safety-profile 绝缘协调参数再复核制造公差净裕量',
      '前置参数缺失',
      '考虑铜箔蚀刻与层间对位公差后的净绝缘距离',
      'missing'
    );
  } else {
    const rawMil = insulationCoord.isHazardousVoltage
      ? (diskPcb?.minHvClearanceRawMil ?? diskPcb?.minHvClearanceMil ?? null)
      : (diskPcb?.minTrackToTrackClearanceMil ?? null);
    const candidates = [];
    if (safetyProfile.measuredAirClearanceMm != null) candidates.push(Number(safetyProfile.measuredAirClearanceMm));
    if (rawMil != null) candidates.push(Number((rawMil * MIL_TO_MM).toFixed(3)));
    if (gerberAnalysis?.ok && gerberAnalysis.minClearanceMm != null) candidates.push(gerberAnalysis.minClearanceMm);

    const rawMm = candidates.length ? Math.min(...candidates) : null;
    if (rawMm == null) {
      add('MFG-06', 'UNKNOWN', '缺少实测导体间距，无法扣除制造公差验证净绝缘裕量', `公差=${tolMm}mm`, `净间距 ≥ ${insulationCoord.reqClearanceMm}mm`, [], '提供 .epcb2 / Gerber 或实测间距后复核', '实测数据缺失', '制造公差净绝缘裕量', 'missing');
    } else {
      const netMm = Number(Math.max(0, rawMm - tolMm).toFixed(3));
      const reqMm = insulationCoord.reqClearanceMm;
      const st = netMm < reqMm ? 'CRITICAL' : netMm < reqMm * 1.1 ? 'WARNING' : 'PASS';
      add(
        'MFG-06', st,
        st === 'PASS' ? '扣除蚀刻/对位制造公差后，电气间隙仍满足工程参考值' : '扣除制造公差后，净绝缘距离跌破安全目标（加工偏差致失效风险）',
        `最严实测=${rawMm}mm − 公差 ${tolMm}mm(${copperOz}oz) = 净间距 ${netMm}mm`,
        `净间距 ≥ ${reqMm}mm`,
        [],
        st === 'PASS' ? '2oz 铜厚蚀刻侧蚀更大，已按更高公差预扣核验' : `设计铜距需至少预留 ${(reqMm + tolMm).toFixed(2)}mm（含 ${tolMm}mm 制版公差）`,
        '实测(.epcb2/Gerber)+公差扣减',
        '制造公差扣减模型（1oz≈0.08mm，2oz≈0.12mm 蚀刻+对位）',
        'measured'
      );
    }
  }

  return { findings, gerberAnalysis };
}

module.exports = { listZipEntries, runManufacturingSafetyChecks };
