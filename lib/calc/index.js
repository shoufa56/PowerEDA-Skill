'use strict';

const { calcBuck } = require('./buck');
const { calcBoost } = require('./boost');
const { calcLdo } = require('./ldo');
const { calcRectifier } = require('./rectifier');
const { calcHalfBridge } = require('./halfbridge');
const { formatOhms } = require('./standard-values');
const { validatePowerSpec } = require('./validate-spec');
const { resolveCustomPartSpec } = require('../parts/lcsc-selector');

function hydrateSpecWithCustomParts(spec) {
  const hydrated = { ...spec };
  if (spec.ic) {
    const resolved = resolveCustomPartSpec(spec.ic, null);
    const r = resolved?.ratings || {};
    if (hydrated.vref == null && r.vrefV != null) hydrated.vref = r.vrefV;
    if (hydrated.fswKHz == null && r.fswKHz != null) hydrated.fswKHz = r.fswKHz;
    if (hydrated.icAbsMaxV == null && (r.vinMaxV != null || r.voutMaxV != null)) {
      hydrated.icAbsMaxV = r.vinMaxV ?? r.voutMaxV;
    }
    if (hydrated.thetaJA == null && r.thetaJA != null) hydrated.thetaJA = r.thetaJA;
    if (hydrated.vDropout == null && r.vDropoutV != null) hydrated.vDropout = r.vDropoutV;
  }
  if (spec.mosfet) {
    const resolved = resolveCustomPartSpec(spec.mosfet, null);
    const r = resolved?.ratings || {};
    if (hydrated.mosfetVdsMaxV == null && r.vdsMaxV != null) hydrated.mosfetVdsMaxV = r.vdsMaxV;
    if (hydrated.mosfetRdsOnOhm == null && r.rdsOnOhm != null) hydrated.mosfetRdsOnOhm = r.rdsOnOhm;
    if (hydrated.mosfetQgNc == null && r.qgNc != null) hydrated.mosfetQgNc = r.qgNc;
  }
  return hydrated;
}

function attachCustomPartSelections(result, rawSpec) {
  if (!result || !result.spec || !rawSpec) return result;
  for (const key of ['ic', 'postLdoIc', 'driverIc', 'mosfet', 'diode', 'bridge', 'boardOutlineMil', 'maxBoardSizeMm', 'maxBoardOutlineMil', 'minComponentGapMil']) {
    if (rawSpec[key] != null) {
      result.spec[key] = rawSpec[key];
    }
  }
  return result;
}

function calculatePowerDesign(spec) {
  validatePowerSpec(spec);
  const effectiveSpec = hydrateSpecWithCustomParts(spec);
  const topo = String(effectiveSpec.topology).toLowerCase();
  let result;
  switch (topo) {
    case 'buck':
      result = calcBuck(effectiveSpec);
      break;
    case 'boost':
      result = calcBoost(effectiveSpec);
      break;
    case 'ldo':
      result = calcLdo(effectiveSpec);
      break;
    case 'rectifier':
      result = calcRectifier(effectiveSpec);
      break;
    case 'halfbridge':
      result = calcHalfBridge(effectiveSpec);
      break;
    default:
      throw new Error(`Unsupported topology: ${spec.topology} (supported: buck, boost, ldo, rectifier, halfbridge)`);
  }
  return attachCustomPartSelections(result, spec);
}

function renderCalculationMarkdown(r) {
  const lines = [];
  lines.push(`# PowerEDA 工程计算书（${r.topology.toUpperCase()}）\n`);

  if (r.topology === 'buck') {
    lines.push(`## 1. 设计规格与工况`);
    lines.push(`- 输入电压：${r.spec.vinMin}V ~ ${r.spec.vinMax}V（标称 ${r.spec.vinNom}V）`);
    lines.push(`- 输出规格：${r.spec.vout}V / ${r.spec.iout}A（${r.operatingPoint.poutW}W），开关频率 ${r.spec.fswKHz}kHz`);
    lines.push(`- 占空比范围：${(r.operatingPoint.dutyMin * 100).toFixed(1)}% ~ ${(r.operatingPoint.dutyMax * 100).toFixed(1)}%，最大输入电流 ${r.operatingPoint.iinMaxA}A\n`);
    lines.push(`## 2. 核心器件参数计算`);
    lines.push(`- **功率电感**：理论 ${r.inductor.lIdealUH}µH → 推荐标准值 **${r.inductor.lStdUH}µH**，实际纹波电流 ${r.inductor.deltaILA}A，峰值 ${r.inductor.iPeakA}A，饱和电流选型 **≥ ${r.inductor.iSatMinA}A**`);
    lines.push(`- **输入电容**：${r.inputCapacitor.bulkNominalUF}µF / ≥${r.inputCapacitor.voltageRatedMinV}V（${r.inputCapacitor.package}，DC-Bias 保持率 ${(r.inputCapacitor.dcBiasFactor * 100).toFixed(0)}%），另紧贴 IC 放 ${r.inputCapacitor.decoupleHF_uF}µF 高频去耦`);
    lines.push(`- **输出电容**：${r.outputCapacitor.count} × ${r.outputCapacitor.unitNominalUF}µF / ≥${r.outputCapacitor.voltageRatedMinV}V（有效容值 ${r.outputCapacitor.actualEffectiveUF}µF），估算总纹波 **${r.outputCapacitor.estRippleTotalMv}mV**（目标 ≤${r.spec.vRippleMaxMv}mV）`);
    lines.push(`- **反馈分压（E96 1%）**：$R_{top}$ = **${formatOhms(r.feedback.rTopOhms)}**，$R_{bot}$ = **${formatOhms(r.feedback.rBotOhms)}**，理论输出 **${r.feedback.voutActual}V**（误差 ${r.feedback.errorPct}%）`);
    lines.push(`- **过压与输入保护**：推荐输入保险丝 ≥ ${r.protection.inputFuseMinA}A，TVS $V_{RWM}$ ≥ ${r.protection.inputTvsVrwmMinV}V、$V_C$ ≤ ${r.protection.inputTvsVcMaxV}V`);
    lines.push(`- **热耗散估算**：芯片损耗 ${r.thermal.icLossW}W，估算结温 **${r.thermal.tjEstC}°C**（风险等级：${r.thermal.thermalRisk}），推荐热过孔 ≥ ${r.thermal.recommendedThermalVias} 个\n`);
  } else if (r.topology === 'boost') {
    lines.push(`## 1. 设计规格与工况`);
    lines.push(`- 输入电压：${r.spec.vinMin}V ~ ${r.spec.vinMax}V（标称 ${r.spec.vinNom}V），最大输入电流 ${r.operatingPoint.iinMaxA}A`);
    lines.push(`- 输出规格：${r.spec.vout}V / ${r.spec.iout}A（${r.operatingPoint.poutW}W），开关频率 ${r.spec.fswKHz}kHz`);
    lines.push(`- 最大占空比：${(r.operatingPoint.dutyMax * 100).toFixed(1)}%，右半平面零点 $f_{RHPZ}$ = **${r.operatingPoint.fRhpzKHz}kHz**\n`);
    lines.push(`## 2. 核心器件参数计算`);
    lines.push(`- **升压电感**：理论 ${r.inductor.lIdealUH}µH → 标准值 **${r.inductor.lStdUH}µH**，峰值 ${r.inductor.iPeakA}A，饱和电流 **≥ ${r.inductor.iSatMinA}A**`);
    lines.push(`- **续流肖特基管**：耐压 **≥ ${r.diode.vReverseMinV}V**，平均电流 ≥ ${r.diode.iForwardAvgMinA}A，峰值 ≥ ${r.diode.iPeakMinA}A，损耗 ${r.diode.estLossW}W`);
    lines.push(`- **输出电容**：${r.outputCapacitor.count} × ${r.outputCapacitor.unitNominalUF}µF / ≥${r.outputCapacitor.voltageRatedMinV}V，纹波 RMS ${r.outputCapacitor.iRmsA}A，估算总纹波 **${r.outputCapacitor.estRippleTotalMv}mV**`);
    lines.push(`- **反馈分压（E96 1%）**：$R_{top}$ = **${formatOhms(r.feedback.rTopOhms)}**，$R_{bot}$ = **${formatOhms(r.feedback.rBotOhms)}**，理论输出 **${r.feedback.voutActual}V**（误差 ${r.feedback.errorPct}%）`);
    lines.push(`- **过压与热耗散**：输入 TVS ≥ ${r.protection.inputTvsVrwmMinV}V，芯片估算结温 **${r.thermal.tjEstC}°C**（${r.thermal.thermalRisk}）\n`);
  } else if (r.topology === 'ldo') {
    lines.push(`## 1. LDO 工况与热分析`);
    lines.push(`- 输入 ${r.spec.vinMin}V~${r.spec.vinMax}V → 输出 ${r.spec.vout}V / ${r.spec.iout}A，压差裕量 **${r.operatingPoint.dropoutMarginV}V**`);
    lines.push(`- 最劣功耗 **${r.operatingPoint.pLossMaxW}W**，估算结温 **${r.thermal.tjEstC}°C**（${r.thermal.thermalRisk}），推荐热过孔 ≥ ${r.thermal.recommendedThermalVias} 个\n`);
  } else if (r.topology === 'rectifier') {
    lines.push(`## 1. 交流桥式整流滤波工况`);
    lines.push(`- 交流输入：${r.spec.vacRmsMin}V~${r.spec.vacRmsMax}Vrms（${r.spec.lineFreqHz}Hz），峰值 ${r.acInput.vacPeakNom}V，直流母线峰值 ${r.dcBus.vdcPeakNom}V（谷底 ${r.dcBus.vdcValleyMin}V）`);
    lines.push(`- **整流桥**：耐压 $V_{RRM}$ ≥ **${r.bridge.vrrmMinV}V**，电流 ≥ ${r.bridge.ioMinA}A，导通损耗 ${r.bridge.estLossW}W`);
    lines.push(`- **主滤波电容**：理论 ${r.bulkCapacitor.idealUF}µF → 标准值 **${r.bulkCapacitor.stdUF}µF / ≥${r.bulkCapacitor.voltageRatedMinV}V**，实际纹波 ${r.dcBus.actualRippleVpp}Vpp`);
    if (r.postRegulator) {
      lines.push(`- **后级稳压（${r.spec.regulatedVout}V）**：压差裕量 ${r.postRegulator.operatingPoint.dropoutMarginV}V，最劣功耗 ${r.postRegulator.operatingPoint.pLossMaxW}W，估算结温 **${r.postRegulator.thermal.tjEstC}°C**（${r.postRegulator.thermal.thermalRisk}）\n`);
    }
  } else if (r.topology === 'halfbridge') {
    lines.push(`## 1. 工业级半桥功率级工况（${r.spec.layers} 层 / ${r.spec.copperOz}oz 铜厚）`);
    lines.push(`- 高压母线：${r.spec.vbusMin}V ~ ${r.spec.vbusMax}V（标称 **${r.spec.vbusNom}V**），相电流设计目标 **${r.spec.iout}A**（峰值功率 ${r.operatingPoint.poutMaxW}W），PWM 频率 ${r.spec.fswKHz}kHz`);
    lines.push(`- 驱动供电：${r.spec.vccDrive}V（EG2106 互锁驱动，要求 MCU 侧死区 **≥ ${r.operatingPoint.deadTimeMinNs}ns**）\n`);
    lines.push(`## 2. 功率器件与电应力裕量核算`);
    lines.push(`- **功率 MOSFET（Q1/Q2）**：耐压要求 **≥ ${r.mosfet.vdsMinReqV}V**（选用 ${r.mosfet.vdsRatedV}V 档，裕量 ${(r.mosfet.vdsRatedV / r.spec.vbusMax).toFixed(2)}×），单管损耗 **${r.mosfet.pTotalPerFetW}W**（导通 ${r.mosfet.pCondPerFetW}W + 开关 ${r.mosfet.pSwPerFetW}W）`);
    lines.push(`- **高压 TVS 保护**：$V_{RWM}$ ≥ ${r.protection.inputTvsVrwmMinV}V，最大钳位 $V_C$ ≤ **${r.protection.inputTvsVcMaxV}V**（严禁高于 MOS 耐压！）`);
    lines.push(`- **自举驱动网络**：自举电阻 **${r.bootstrap.rBootOhm}Ω**（时间常数 ${r.bootstrap.tauUs}µs），自举电容 ${r.bootstrap.cBootRecUF}µF + 100nF，超快二极管耐压 ≥ ${r.bootstrap.diodeVrMinV}V`);
    if (r.spec.externalSense) lines.push('- J7 和 J8 为外部电流测量串联接口，无板载采样。');
    else lines.push(`- **低端采样阵列**：${r.currentSense.shuntCount} × ${r.currentSense.shuntUnitMohm}mΩ = **${r.currentSense.rEffMohm}mΩ**（额定 ${r.currentSense.pRatedW}W，满载发热 ${r.currentSense.pMaxW}W，裕量 **${r.currentSense.powerMargin}×**，满载输出 ${r.currentSense.vSenseAtImaxMv}mV）`);
    lines.push(`- **母线滤波与 RC 吸收**：${r.busCapacitor.bulkCount} × ${r.busCapacitor.bulkUnitUF}µF / ≥${r.busCapacitor.voltageRatedMinV}V 电解 + 2×${r.busCapacitor.hfDecoupleNF}nF/${r.busCapacitor.hfVoltageV}V 1206 高频去耦；RC 吸收 ${r.snubber.rOhm}Ω/${r.snubber.cNf}nF（损耗 ${r.snubber.estLossW}W）`);
    lines.push(`- **大电流连接器**：要求额定电流 **≥ ${r.operatingPoint.connectorCurrentMinA}A**，需按额定电流核实并实测温升\n`);
  }

  lines.push(`## 3. PCB 布局与自定义布线硬约束（禁止自动布线）`);
  for (const [net, w] of Object.entries(r.pcbConstraints.minTraceWidthMil)) {
    lines.push(`- 网络 \`${net}\` 最小线宽：**${w} mil**（${(w * 0.0254).toFixed(2)} mm）`);
  }
  lines.push(`- 底层完整 GND 参考平面：${r.pcbConstraints.solidBottomGndPlane ? '强制开启' : '可选'}`);
  if (r.pcbConstraints.minSwToFbClearanceMil) {
    lines.push(`- SW 开关节点与 FB 敏感走线最小间距：**≥ ${r.pcbConstraints.minSwToFbClearanceMil} mil**（${(r.pcbConstraints.minSwToFbClearanceMil * 0.0254).toFixed(2)} mm）`);
  }
  lines.push(`- 最小安全电气间隙：**≥ ${r.pcbConstraints.minClearanceMil} mil**，推荐热过孔：**≥ ${r.pcbConstraints.thermalVias} 个**\n`);

  if (r.warnings.length) {
    lines.push(`## 4. 工程风险提示`);
    for (const w of r.warnings) lines.push(`- ⚠️ ${w}`);
  } else {
    lines.push(`## 4. 工程风险提示\n- ✅ 各项电应力、纹波与热裕量均满足设计目标`);
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  calculatePowerDesign,
  renderCalculationMarkdown,
  validatePowerSpec,
  calcBuck,
  calcBoost,
  calcLdo,
  calcRectifier,
  calcHalfBridge,
};
