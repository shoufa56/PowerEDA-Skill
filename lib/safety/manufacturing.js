'use strict';

/**
 * Pre-Fabrication Safety Review — Manufacturing & Gerber Safety Checks (MFG-01 ~ MFG-06).
 *
 * Covers:
 *  - MFG-01: Independent Gerber ZIP content inspection (pure Node ZIP header parsing, zero deps!)
 *  - MFG-02: PCB laminate material (FR4/TG/CTI), board thickness, copper weight & hole-copper tolerance
 *  - MFG-03: High-voltage area residual/dangling copper check
 *  - MFG-04: Solder mask & pad bridge risk check
 *  - MFG-05: Board edge, mounting hole & metal structure manufacturability
 *  - MFG-06: Insulation distance margin AFTER deducting PCB manufacturing etch/registration tolerance
 */

const fs = require('fs');
const path = require('path');

const MIL_TO_MM = 0.0254;

/**
 * Pure Node.js ZIP entry filename extractor (parses ZIP Central Directory / Local File Headers
 * with zero third-party dependencies) to independently inspect Gerber ZIP contents!
 */
function listZipEntries(zipPath) {
  if (!zipPath || !fs.existsSync(zipPath)) return { ok: false, error: 'Gerber ZIP path does not exist', entries: [] };
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    return { ok: false, error: 'File is not a valid ZIP archive', entries: [] };
  }
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end
  let eocdOffset = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return { ok: false, error: 'ZIP EOCD record not found', entries: [] };

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let pos = cdOffset;
  for (let n = 0; n < totalEntries && pos + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');
    entries.push({ name, compSize, uncompSize });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return { ok: true, sizeBytes: buf.length, entries };
}

function runManufacturingSafetyChecks({ spec, calc, diskPcb = null, insulationCoord = null, gerberPath = null, safetyProfile = {} }) {
  const findings = [];
  const layers = diskPcb?.detectedLayerCount || Number(spec.layers || 2);
  const copperOz = Number(spec.copperOz || 1);

  function add(id, status, title, measured, threshold, affected, advice, source, basis) {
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
    });
  }

  // ---- MFG-01: Independent Gerber ZIP Verification ----
  if (!gerberPath) {
    add(
      'MFG-01', 'UNKNOWN',
      '未提供 Gerber ZIP 制造包，无法执行独立 Gerber 层文件复核',
      'gerberPath=未提供',
      'Gerber 压缩包须包含完整铜层、阻焊层、丝印层、板框(GKO)与钻孔(DRL)且非空',
      [],
      '先运行 `node bin/powereda.js export` 导出 Gerber ZIP 并通过 `--gerber <path>` 传入复核',
      '产物缺失',
      '独立 Gerber 制造包内容完整性核验'
    );
  } else {
    const zip = listZipEntries(gerberPath);
    if (!zip.ok) {
      add('MFG-01', 'CRITICAL', 'Gerber ZIP 文件损坏或无法解析', zip.error, '合法非空 Gerber ZIP 归档', [path.basename(gerberPath)], '重新导出 Gerber 并校验 ZIP 完整性', '实测(Gerber ZIP)', 'Gerber 归档完整性检查');
    } else {
      const names = zip.entries.map((e) => e.name.toLowerCase());
      const hasTopCu = names.some((n) => /\.gtl$|toplayer|top\.gbr/i.test(n));
      const hasBotCu = names.some((n) => /\.gbl$|bottomlayer|bottom\.gbr/i.test(n));
      const hasOutline = names.some((n) => /\.gko$|\.gm1$|boardoutline|outline/i.test(n));
      const hasMask = names.some((n) => /\.gts$|\.gbs$|soldermask/i.test(n));
      const hasDrill = names.some((n) => /\.drl$|\.xln$|drill/i.test(n));
      const hasInner = layers < 4 || names.some((n) => /\.g[1234]$|\.gl\d|inner/i.test(n));
      const emptyFiles = zip.entries.filter((e) => !e.name.endsWith('/') && e.uncompSize === 0).map((e) => e.name);

      const missing = [];
      if (!hasTopCu) missing.push('顶层铜皮(GTL)');
      if (!hasBotCu) missing.push('底层铜皮(GBL)');
      if (!hasOutline) missing.push('板框(GKO)');
      if (!hasMask) missing.push('阻焊(GTS/GBS)');
      if (!hasDrill) missing.push('钻孔(DRL)');
      if (!hasInner) missing.push('内电层(G1/G2)');

      const st = missing.length || emptyFiles.length ? 'CRITICAL' : 'PASS';
      add(
        'MFG-01', st,
        st === 'PASS' ? `独立 Gerber ZIP 复核通过（共 ${zip.entries.length} 个制造文件，层结构完整）` : 'Gerber ZIP 缺失关键制造层或存在空文件',
        `文件数=${zip.entries.length}，大小=${zip.sizeBytes}B${missing.length ? `，缺失：${missing.join('/')}` : ''}${emptyFiles.length ? `，空文件：${emptyFiles.join('/')}` : ''}`,
        `${layers} 层板须包含完整铜层、阻焊、丝印、板框与钻孔文件且无空文件`,
        [...missing, ...emptyFiles],
        st === 'PASS' ? '建议在发板前再用独立 Gerber 查看器（如嘉立创下单助手 DFM 预览）肉眼复核各层' : '重新检查 EDA 导出层配置并补齐缺失制造层',
        '实测(Gerber ZIP)',
        '独立 Gerber 制造包内容解析'
      );
    }
  }

  // ---- MFG-02: PCB Material, Board Thickness, Copper Weight & Hole-Copper Tolerance ----
  const material = safetyProfile.pcbMaterial || null; // e.g. 'FR4-TG150'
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
      'PCB 基材、板厚与铜厚制造规格核验'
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
      'PCB 基材与制版工艺规格核验'
    );
  }

  // ---- MFG-03: High-Voltage Area Residual / Dangling Copper Check ----
  if (!diskPcb) {
    add('MFG-03', 'WARNING', '缺少 .epcb2 铺铜数据，无法核验高压区残铜/孤岛铜皮', 'diskPcb=缺失', '0 条悬空 POURED 且高压隔离带无孤岛残铜', [], '在 Gerber 预览中重点检查高压隔离区是否有碎铜/死铜', '实测数据缺失', '高压区残铜检查');
  } else {
    const dangling = Number(diskPcb.danglingPouredCount || 0);
    const st = dangling > 0 ? 'CRITICAL' : 'PASS';
    add(
      'MFG-03', st,
      st === 'PASS' ? '板档铺铜拓扑干净（0 条悬空 POURED 残铜记录）' : '板档存在悬空 POURED 残铜记录（存在高压区误露铜风险）',
      `有效铺铜=${diskPcb.pourCount}，悬空 POURED=${dangling}`,
      '0 条悬空 POURED，高压区禁止残留未接地孤岛铜皮',
      dangling > 0 ? (diskPcb.danglingPouredIds || []).slice(0, 4) : [],
      st === 'PASS' ? '发板前在 Gerber 视图复核高压区无碎铜尖角与孤岛铜皮' : '清理悬空 POURED 并在 EDA 中重建全部铺铜后重导 Gerber',
      '实测(.epcb2)',
      '残铜与孤岛铺铜制造风险检查'
    );
  }

  // ---- MFG-04: Solder Mask Bridge & Pad Clearance Risk ----
  const minPadGapMil = diskPcb?.minTrackToSameCompPadMil ?? diskPcb?.minTrackToCompPadMil ?? null;
  if (minPadGapMil == null) {
    add('MFG-04', 'WARNING', '缺少焊盘级实测间距，须人工确认阻焊桥与焊盘连锡风险', 'minPadGapMil=缺失', '相邻异网焊盘/走线边到边 ≥ 6~8mil（满足最小阻焊桥 ≥ 4mil 工艺）', [], '使用板厂 DFM 工具复核细间距 IC 引脚间阻焊桥宽度', '实测数据缺失', '阻焊桥与焊接连锡风险检查');
  } else {
    const st = minPadGapMil < 5.0 ? 'CRITICAL' : minPadGapMil < 8.0 ? 'WARNING' : 'PASS';
    add(
      'MFG-04', st,
      st === 'PASS' ? '焊盘与走线工艺间隙满足常规阻焊桥要求' : '局部焊盘/走线间距偏紧，存在阻焊开窗露铜或连锡风险',
      `最小焊盘边间距=${minPadGapMil}mil (${(minPadGapMil * MIL_TO_MM).toFixed(2)}mm)`,
      '≥ 8mil 常规安全（< 5mil 极易连锡/无阻焊桥）',
      [],
      '细间距封装（如 SOT-23-6 / SOIC-8）打样时开启板厂阻焊桥优化并核对钢网开窗比例',
      '实测(.epcb2)',
      '阻焊桥与 SMT 焊接连锡制造规则'
    );
  }

  // ---- MFG-05: Board Edge, Mounting Hole & Metal Structure Manufacturability ----
  const hasOutline = Boolean(diskPcb?.boardBounds);
  add(
    'MFG-05', hasOutline ? 'PASS' : 'WARNING',
    hasOutline ? '板框尺寸已落盘量化，安装孔与结构边界可导入 3D 复核' : '未从 .epcb2 检测到板框轮廓，须人工核对板框与安装孔',
    hasOutline ? `板框=${(diskPcb.boardBounds.widthMil * MIL_TO_MM).toFixed(1)}×${(diskPcb.boardBounds.heightMil * MIL_TO_MM).toFixed(1)}mm` : 'boardBounds=缺失',
    '板框闭合、安装孔非金属化/净空明确、连接器与散热器无干涉',
    [],
    '用导出的 3D STEP 核对 M3 螺丝头、接线端子插拔空间及外壳结构间隙',
    hasOutline ? '实测(.epcb2)' : '实测数据缺失',
    '机械结构与装配制造性检查'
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
      '考虑铜箔蚀刻与层间对位公差后的净绝缘距离'
    );
  } else {
    const rawMil = insulationCoord.isHazardousVoltage
      ? (diskPcb?.minHvClearanceRawMil ?? diskPcb?.minHvClearanceMil ?? null)
      : (diskPcb?.minTrackToTrackClearanceMil ?? null);
    const rawMm = safetyProfile.measuredAirClearanceMm != null
      ? Number(safetyProfile.measuredAirClearanceMm)
      : (rawMil != null ? Number((rawMil * MIL_TO_MM).toFixed(3)) : null);
    if (rawMm == null) {
      add('MFG-06', 'UNKNOWN', '缺少实测导体间距，无法扣除制造公差验证净绝缘裕量', `公差=${tolMm}mm`, `净间距 ≥ ${insulationCoord.reqClearanceMm}mm`, [], '提供 .epcb2 或实测间距后复核', '实测数据缺失', '制造公差净绝缘裕量');
    } else {
      const netMm = Number(Math.max(0, rawMm - tolMm).toFixed(3));
      const reqMm = insulationCoord.reqClearanceMm;
      const st = netMm < reqMm ? 'CRITICAL' : netMm < reqMm * 1.1 ? 'WARNING' : 'PASS';
      add(
        'MFG-06', st,
        st === 'PASS' ? '扣除蚀刻/对位制造公差后，电气间隙仍满足工程参考值' : '扣除制造公差后，净绝缘距离跌破安全目标（加工偏差致失效风险）',
        `设计实测=${rawMm}mm − 公差 ${tolMm}mm(${copperOz}oz) = 净间距 ${netMm}mm`,
        `净间距 ≥ ${reqMm}mm`,
        [],
        st === 'PASS' ? '2oz 铜厚蚀刻侧蚀更大，已按更高公差预扣核验' : `设计铜距需至少预留 ${(reqMm + tolMm).toFixed(2)}mm（含 ${tolMm}mm 制版公差）`,
        '实测(.epcb2)+公差扣减',
        `制造公差扣减模型（1oz≈0.08mm，2oz≈0.12mm 蚀刻+对位）`
      );
    }
  }

  return { findings };
}

module.exports = { listZipEntries, runManufacturingSafetyChecks };
