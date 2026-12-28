'use strict';

const {
  solveFeedbackDivider,
  snapInductorUp,
  snapCapacitorUp,
  pickCapVoltageRating,
  estimateMlccDcBiasFactor,
  calcTraceWidth,
  calcElectricalClearance,
  calcThermalRequirements,
} = require('./standard-values');
const { VERIFIED_CATALOG } = require('../parts/lcsc-selector');

/**
 * Asynchronous Boost converter engineering calculator (e.g., MT3608 / SX1308 / XL6009).
 */
function calcBoost(raw) {
  const vinNom = Number(raw.vinNom ?? raw.vin ?? 5);
  const vinMin = Number(raw.vinMin ?? vinNom * 0.90);
  const vinMax = Number(raw.vinMax ?? vinNom * 1.10);
  const vout = Number(raw.vout ?? 12);
  const iout = Number(raw.iout ?? 0.5);
  const fswKHz = Number(raw.fswKHz ?? 1200); // MT3608 = 1.2MHz
  const vref = Number(raw.vref ?? 0.6);
  const vd = Number(raw.vd ?? 0.45); // Schottky Vf
  const rippleRatio = Number(raw.rippleRatio ?? 0.35);
  const vRippleMaxMv = Number(raw.vRippleMaxMv ?? 100);
  const taMaxC = Number(raw.taMaxC ?? 50);
  const efficiencyEst = Number(raw.efficiencyEst ?? 0.87);
  const copperOz = Number(raw.copperOz ?? 1);
  const deltaTTraceC = Number(raw.deltaTTraceC ?? 15);
  const icAbsMaxV = Number(raw.icAbsMaxV ?? 28);
  const thetaJA = Number(raw.thetaJA ?? 120); // SOT-23-6 typical

  if (!(vout > vinMax && vinMin > 0 && iout > 0)) {
    throw new Error(`Boost requires vout (${vout}V) > vinMax (${vinMax}V) > 0 and iout > 0`);
  }

  const fswHz = fswKHz * 1000;
  const poutW = vout * iout;
  const pinW = poutW / efficiencyEst;
  const iinMaxA = pinW / vinMin;

  const dNom = 1 - (vinNom * efficiencyEst) / (vout + vd);
  const dMin = Math.max(0.05, 1 - vinMax / (vout + vd));
  const dMax = Math.min(0.92, 1 - (vinMin * efficiencyEst) / (vout + vd));

  // Inductor sizing at VinMin / Dmax
  const deltaILTarget = Math.max(0.2, iinMaxA * rippleRatio);
  const lIdealH = (vinMin * dMax) / (fswHz * deltaILTarget);
  const lIdealUH = lIdealH * 1e6;
  const lStdUH = snapInductorUp(lIdealUH);
  const lStdH = lStdUH * 1e-6;

  const deltaILActual = (vinMin * dMax) / (fswHz * lStdH);
  const iPeakA = iinMaxA + deltaILActual / 2;
  const iRmsA = Math.sqrt(iinMaxA * iinMaxA + (deltaILActual * deltaILActual) / 12);
  const iSatMinA = iPeakA * 1.35;
  const iRmsRatedMinA = iRmsA * 1.25;
  const estInductorDcrOhm = 0.08;
  const inductorLossW = iRmsA * iRmsA * estInductorDcrOhm;

  // Right-Half-Plane Zero (RHPZ) - key Boost stability limit
  const rLoadOhm = vout / iout;
  const fRhpzHz = (rLoadOhm * Math.pow(1 - dMax, 2)) / (2 * Math.PI * lStdH);

  // Schottky diode sizing
  const diodeVRMinV = Math.ceil(vout * 1.5);
  const diodeIFMinA = Number((iout * 1.6).toFixed(2));
  const diodeLossW = vd * iout;

  // Input capacitor (continuous inductor current -> lower RMS than Buck, still needs low-ESR decoupling)
  const cinVoltRated = pickCapVoltageRating(vinMax, 'MLCC');
  const cinPkg = '0805';
  const cinDcBias = estimateMlccDcBiasFactor(vinMax, cinVoltRated, cinPkg, 'X5R');
  const cinBulkNominalUF = snapCapacitorUp(Math.max(10, (deltaILActual / (8 * fswHz * (vinMin * 0.015))) * 1e6 / cinDcBias));

  // Output capacitor (pulsating current during 1-D -> high RMS current and ripple!)
  const vRippleMaxV = vRippleMaxMv / 1000;
  const iCoutRmsA = iout * Math.sqrt(dMax / Math.max(0.08, 1 - dMax));
  const coutEffRequiredUF = Math.max(10, ((iout * dMax) / (fswHz * (vRippleMaxV * 0.65))) * 1e6);
  const coutVoltRated = pickCapVoltageRating(vout, 'MLCC');
  // Size the C3/C4 bank directly. Rounding the bank to a single standard value first overcounts parts.
  const { pkg: coutPkg, capUF: coutUnitUF, voltageV, dielectric } = VERIFIED_CATALOG.CAP_10UF_25V_0805.ratings;
  const coutDcBias = estimateMlccDcBiasFactor(vout, voltageV, coutPkg, dielectric);
  const minimumCount = Math.ceil(coutEffRequiredUF / (coutUnitUF * coutDcBias));
  const coutCount = Math.max(2, minimumCount);
  const coutActualEffUF = coutCount * coutUnitUF * coutDcBias;
  const estCoutEsrOhm = 0.01 / coutCount;
  const estVRippleCapMv = ((iout * dMax) / (fswHz * (coutActualEffUF * 1e-6))) * 1000;
  const estVRippleEsrMv = iPeakA * estCoutEsrOhm * 1000;
  const estVRippleTotalMv = estVRippleCapMv + estVRippleEsrMv;

  const feedback = solveFeedbackDivider(vout, vref, { series: 'E96', rBotMin: 4700, rBotMax: 22000 });

  // Loss & thermal
  const totalLossW = pinW - poutW;
  const icLossW = Math.max(0.08, totalLossW - inductorLossW - diodeLossW);
  const thermal = calcThermalRequirements(icLossW, taMaxC, 110, thetaJA);

  // Overvoltage protection: Boost has direct Vin->L->D->Vout DC path and open-load overshoot risk!
  const inputTvsVrwmMinV = Number((vinMax * 1.15).toFixed(1));
  const outputOvpClampV = Number((vout * 1.18).toFixed(1));
  const fuseRatingA = Number(Math.max(1.0, Math.ceil((iinMaxA * 1.6) * 2) / 2).toFixed(1));
  const clearance = calcElectricalClearance(Math.max(vout * 1.35, outputOvpClampV));

  const traceVin = calcTraceWidth(iinMaxA, { deltaTC: deltaTTraceC, copperOz, minMil: 20 });
  const traceSw = calcTraceWidth(iRmsA, { deltaTC: deltaTTraceC, copperOz, minMil: 25 });
  const traceVout = calcTraceWidth(Math.max(iout * 1.5, iCoutRmsA), { deltaTC: deltaTTraceC, copperOz, minMil: 20 });
  const traceGnd = calcTraceWidth(iPeakA, { deltaTC: deltaTTraceC, copperOz, minMil: 28 });

  const warnings = [];
  if (dMax > 0.82) {
    warnings.push(`最大占空比 ${(dMax * 100).toFixed(1)}% 偏高（>82%），效率和瞬态响应显著下降，建议检查升压比`);
  }
  if (vout > icAbsMaxV * 0.85) {
    warnings.push(`输出电压 ${vout}V 接近开关管耐压 ${icAbsMaxV}V，建议留 ≥20% 降额`);
  }
  if (fRhpzHz < fswHz / 10) {
    warnings.push(`右半平面零点 f_RHPZ = ${(fRhpzHz / 1000).toFixed(1)}kHz，闭环带宽需控制在 ${(fRhpzHz / 5000).toFixed(1)}kHz 以下以防振荡`);
  }
  if (estVRippleTotalMv > vRippleMaxMv) {
    warnings.push(`估算输出纹波 ${estVRippleTotalMv.toFixed(1)}mV（含高频峰值电流 ESR 压降）高于目标 ${vRippleMaxMv}mV，建议并联低 ESR 陶瓷电容`);
  }

  return {
    topology: 'boost',
    spec: { vinMin, vinNom, vinMax, vout, iout, fswKHz, vref, vd, vRippleMaxMv, taMaxC, copperOz, icAbsMaxV },
    operatingPoint: {
      poutW: Number(poutW.toFixed(2)),
      pinW: Number(pinW.toFixed(2)),
      efficiencyEst,
      iinMaxA: Number(iinMaxA.toFixed(3)),
      dutyMin: Number(dMin.toFixed(3)),
      dutyNom: Number(dNom.toFixed(3)),
      dutyMax: Number(dMax.toFixed(3)),
      fRhpzKHz: Number((fRhpzHz / 1000).toFixed(1)),
    },
    inductor: {
      lIdealUH: Number(lIdealUH.toFixed(2)),
      lStdUH,
      deltaILA: Number(deltaILActual.toFixed(3)),
      iPeakA: Number(iPeakA.toFixed(3)),
      iRmsA: Number(iRmsA.toFixed(3)),
      iSatMinA: Number(iSatMinA.toFixed(2)),
      iRmsRatedMinA: Number(iRmsRatedMinA.toFixed(2)),
      estDcrOhm: estInductorDcrOhm,
      estLossW: Number(inductorLossW.toFixed(3)),
    },
    diode: {
      type: 'Schottky',
      vReverseMinV: diodeVRMinV,
      iForwardAvgMinA: diodeIFMinA,
      iPeakMinA: Number((iPeakA * 1.35).toFixed(2)),
      vfAssumedV: vd,
      estLossW: Number(diodeLossW.toFixed(3)),
    },
    inputCapacitor: {
      bulkNominalUF: cinBulkNominalUF,
      decoupleHF_uF: 0.1,
      voltageRatedMinV: cinVoltRated,
      package: cinPkg,
      dcBiasFactor: cinDcBias,
      effectiveBulkUF: Number((cinBulkNominalUF * cinDcBias).toFixed(1)),
    },
    outputCapacitor: {
      iRmsA: Number(iCoutRmsA.toFixed(3)),
      requiredEffectiveUF: Number(coutEffRequiredUF.toFixed(1)),
      unitNominalUF: coutUnitUF,
      count: coutCount,
      minimumCount,
      ratedVoltageV: voltageV,
      totalNominalUF: coutCount * coutUnitUF,
      voltageRatedMinV: coutVoltRated,
      package: coutPkg,
      dcBiasFactor: coutDcBias,
      actualEffectiveUF: Number(coutActualEffUF.toFixed(5)),
      estEsrOhm: estCoutEsrOhm,
      estRippleCapMv: Number(estVRippleCapMv.toFixed(2)),
      estRippleEsrMv: Number(estVRippleEsrMv.toFixed(2)),
      estRippleTotalMv: Number(estVRippleTotalMv.toFixed(2)),
    },
    feedback,
    protection: {
      inputTvsVrwmMinV,
      outputOvpClampV,
      inputFuseMinA: fuseRatingA,
      clearance,
      note: 'Boost 关断时存在 Vin→L→D→Vout 直通路径，建议输出端加过压 TVS 或防短路保险丝',
    },
    thermal: {
      totalLossW: Number(totalLossW.toFixed(3)),
      inductorLossW: Number(inductorLossW.toFixed(3)),
      diodeLossW: Number(diodeLossW.toFixed(3)),
      icLossW: Number(icLossW.toFixed(3)),
      ...thermal,
    },
    pcbConstraints: {
      noAutoRouting: true,
      solidBottomGndPlane: true,
      // In Boost, the high di/dt hot loop is SW -> Schottky Diode -> COUT -> IC GND!
      hotLoopNets: ['SW', 'VOUT', 'GND'],
      switchNodeNet: 'SW',
      sensitiveNets: ['FB'],
      minTraceWidthMil: {
        VIN: traceVin.widthMil,
        SW: traceSw.widthMil,
        VOUT: traceVout.widthMil,
        GND: traceGnd.widthMil,
        FB: 10,
        EN: 10,
      },
      traceWidths: { VIN: traceVin, SW: traceSw, VOUT: traceVout, GND: traceGnd },
      minSwToFbClearanceMil: Math.max(40, clearance.minClearanceMil * 3),
      maxCoutToDiodeDistanceMil: 180, // <= 4.5mm tight Boost output hot loop
      maxSwNodeLengthMil: 300,
      minClearanceMil: Math.max(8, clearance.minClearanceMil),
      thermalVias: Math.max(4, thermal.recommendedThermalVias),
      thermalCopperAreaMm2: thermal.recommendedCopperAreaMm2,
    },
    warnings,
  };
}

module.exports = { calcBoost };
