'use strict';

const {
  pickCapVoltageRating,
  estimateMlccDcBiasFactor,
  calcTraceWidth,
  calcElectricalClearance,
  calcThermalRequirements,
} = require('./standard-values');

/**
 * LDO linear regulator engineering calculator (e.g., AMS1117-3.3 / AMS1117-5.0 / ME6211).
 */
function calcLdo(raw) {
  const vinNom = Number(raw.vinNom ?? raw.vin ?? 5);
  const vinMin = Number(raw.vinMin ?? vinNom * 0.92);
  const vinMax = Number(raw.vinMax ?? vinNom * 1.08);
  const vout = Number(raw.vout ?? 3.3);
  const iout = Number(raw.iout ?? 0.5);
  const vDropout = Number(raw.vDropout ?? 1.15); // AMS1117 worst-case ~1.15-1.3V
  const icAbsMaxV = Number(raw.icAbsMaxV ?? 15);
  const taMaxC = Number(raw.taMaxC ?? 50);
  const thetaJA = Number(raw.thetaJA ?? 62); // SOT-223 with modest copper
  const copperOz = Number(raw.copperOz ?? 1);
  const deltaTTraceC = Number(raw.deltaTTraceC ?? 15);

  if (!(vout > 0 && iout > 0 && vinMin > 0)) {
    throw new Error(`Invalid LDO inputs: vinMin=${vinMin}, vout=${vout}, iout=${iout}`);
  }

  const headroomMinV = vinMin - vout;
  const dropoutMarginV = headroomMinV - vDropout;
  const pLossNomW = (vinNom - vout) * iout;
  const pLossMaxW = (vinMax - vout) * iout;
  const efficiencyNom = vout / vinNom;
  const thermal = calcThermalRequirements(pLossMaxW, taMaxC, 110, thetaJA);

  const cinVoltRated = pickCapVoltageRating(vinMax, 'MLCC');
  const coutVoltRated = pickCapVoltageRating(vout, 'MLCC');
  const cinDcBias = estimateMlccDcBiasFactor(vinMax, cinVoltRated, '0805', 'X5R');
  const coutDcBias = estimateMlccDcBiasFactor(vout, coutVoltRated, '0805', 'X5R');

  const clearance = calcElectricalClearance(vinMax * 1.25);
  const traceVin = calcTraceWidth(iout, { deltaTC: deltaTTraceC, copperOz, minMil: 16 });
  const traceVout = calcTraceWidth(iout, { deltaTC: deltaTTraceC, copperOz, minMil: 16 });
  const traceGnd = calcTraceWidth(iout, { deltaTC: deltaTTraceC, copperOz, minMil: 20 });

  const warnings = [];
  if (dropoutMarginV < 0) {
    warnings.push(`压差不足！VinMin(${vinMin}V) - Vout(${vout}V) = ${headroomMinV.toFixed(2)}V < 最小压差 ${vDropout}V`);
  } else if (dropoutMarginV < 0.2) {
    warnings.push(`压差裕量偏紧（仅 ${dropoutMarginV.toFixed(2)}V），满载或低温时可能失调`);
  }
  if (vinMax > icAbsMaxV * 0.85) {
    warnings.push(`最大输入电压 ${vinMax}V 接近 LDO 耐压上限 ${icAbsMaxV}V，建议加输入 TVS 或降压前置`);
  }
  if (thermal.thermalRisk !== 'PASS') {
    warnings.push(`LDO 最劣功耗 ${pLossMaxW.toFixed(2)}W，估算结温 ${thermal.tjEstC}°C（${thermal.thermalRisk}），建议扩大 TAB 散热铜皮或改用 Buck 拓扑`);
  }

  return {
    topology: 'ldo',
    spec: { vinMin, vinNom, vinMax, vout, iout, vDropout, icAbsMaxV, taMaxC, thetaJA, copperOz },
    operatingPoint: {
      poutW: Number((vout * iout).toFixed(2)),
      pLossNomW: Number(pLossNomW.toFixed(3)),
      pLossMaxW: Number(pLossMaxW.toFixed(3)),
      efficiencyNom: Number(efficiencyNom.toFixed(3)),
      headroomMinV: Number(headroomMinV.toFixed(2)),
      dropoutMarginV: Number(dropoutMarginV.toFixed(2)),
    },
    inputCapacitor: {
      nominalUF: 10,
      decoupleHF_uF: 0.1,
      voltageRatedMinV: cinVoltRated,
      package: '0805',
      dcBiasFactor: cinDcBias,
    },
    outputCapacitor: {
      nominalUF: 22,
      decoupleHF_uF: 0.1,
      voltageRatedMinV: coutVoltRated,
      package: '0805',
      dcBiasFactor: coutDcBias,
      note: 'AMS1117 等老式 LDO 对输出电容 ESR 有一定范围要求，建议 10uF~22uF 电容搭配 0.1uF 高频旁路',
    },
    protection: {
      inputTvsVrwmMinV: Number((vinMax * 1.12).toFixed(1)),
      inputTvsVcMaxV: Number((icAbsMaxV * 0.90).toFixed(1)),
      clearance,
    },
    thermal,
    pcbConstraints: {
      noAutoRouting: true,
      solidBottomGndPlane: true,
      hotLoopNets: ['VIN', 'VOUT', 'GND'],
      minTraceWidthMil: {
        VIN: traceVin.widthMil,
        VOUT: traceVout.widthMil,
        GND: traceGnd.widthMil,
      },
      traceWidths: { VIN: traceVin, VOUT: traceVout, GND: traceGnd },
      maxCinToIcDistanceMil: 200,
      minClearanceMil: Math.max(8, clearance.minClearanceMil),
      thermalVias: thermal.recommendedThermalVias,
      thermalCopperAreaMm2: thermal.recommendedCopperAreaMm2,
    },
    warnings,
  };
}

module.exports = { calcLdo };
