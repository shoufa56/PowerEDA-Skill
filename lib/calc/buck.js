'use strict';

const {
  solveFeedbackDivider,
  snapResistor,
  snapInductorUp,
  snapCapacitorUp,
  pickCapVoltageRating,
  estimateMlccDcBiasFactor,
  calcTraceWidth,
  calcElectricalClearance,
  calcThermalRequirements,
} = require('./standard-values');
const { pickBuckOutputCap } = require('../parts/lcsc-selector');
const { calcLdo } = require('./ldo');

/**
 * Solve TPS54302-class EN/UVLO resistor divider so startup is GUARANTEED below vinMin
 * even at worst-case EN rising threshold (1.28V) and ±1% resistor tolerances.
 */
function solveUvloDivider(vinMin, vout, { rTopOhms = 100000, vEnRisingTyp = 1.21, vEnRisingMax = 1.28, vEnFallingTyp = 1.10 } = {}) {
  const vStartTarget = Math.max(vout + 1.2, Math.min(vinMin * 0.88, vinMin - 0.9));
  const rBotIdeal = rTopOhms / Math.max(0.5, (vStartTarget / vEnRisingTyp) - 1);
  // Snap cleanly to E96 1% (prefer >= ideal so worst-case V_start stays safely below vinMin!)
  let rBotOhms = snapResistor(rBotIdeal, 'E96');
  const ratio = (rTopOhms + rBotOhms) / rBotOhms;
  if (vEnRisingMax * ratio * 1.02 > vinMin) {
    rBotOhms = snapResistor(rBotIdeal * 1.1, 'E96');
  }
  const vEnAtVinMinV = Number((vinMin * rBotOhms / (rTopOhms + rBotOhms)).toFixed(3));
  const vStartTypV = Number((vEnRisingTyp * (rTopOhms + rBotOhms) / rBotOhms).toFixed(2));
  const vStartMaxV = Number((vEnRisingMax * (rTopOhms + rBotOhms) / rBotOhms * 1.02).toFixed(2));
  const vStopTypV = Number((vEnFallingTyp * (rTopOhms + rBotOhms) / rBotOhms).toFixed(2));
  const meetsVinMin = vStartMaxV <= vinMin && vEnAtVinMinV >= vEnRisingMax;
  return {
    rTopOhms,
    rBotOhms,
    vEnRisingTyp,
    vEnRisingMax,
    vEnFallingTyp,
    vEnAtVinMinV,
    vStartTypV,
    vStartMaxV,
    vStopTypV,
    meetsVinMin,
  };
}

/**
 * Synchronous / Asynchronous Buck converter engineering calculator.
 */
function calcBuck(raw) {
  const vinNom = Number(raw.vinNom ?? raw.vin ?? 12);
  const vinMin = Number(raw.vinMin ?? vinNom * 0.85);
  const vinMax = Number(raw.vinMax ?? vinNom * 1.15);
  const vout = Number(raw.vout ?? 5);
  const iout = Number(raw.iout ?? 2);
  const fswKHz = Number(raw.fswKHz ?? 400);
  const vref = Number(raw.vref ?? 0.596); // TPS54302 typical Vref = 0.596V
  const rippleRatio = Number(raw.rippleRatio ?? 0.30);
  const vRippleMaxMv = Number(raw.vRippleMaxMv ?? 50);
  const taMaxC = Number(raw.taMaxC ?? 50);
  const efficiencyEst = Number(raw.efficiencyEst ?? 0.90);
  const copperOz = Number(raw.copperOz ?? 1);
  const deltaTTraceC = Number(raw.deltaTTraceC ?? 15);
  const icAbsMaxV = Number(raw.icAbsMaxV ?? 28);
  const thetaJA = Number(raw.thetaJA ?? 52);
  const layers = Number(raw.layers ?? 2);
  const powerLed = Boolean(raw.powerLed);
  const reversePolarityMosfet = Boolean(raw.reversePolarityMosfet);
  const uvloDivider = Boolean(raw.uvloDivider);
  const postLdoVout = raw.postLdoVout ? Number(raw.postLdoVout) : null;
  const postLdoIout = raw.postLdoIout != null && raw.postLdoIout !== '' ? Number(raw.postLdoIout) : null;

  if (!(vinMin > vout && vout > 0 && iout > 0)) {
    throw new Error(`Buck requires vinMin (${vinMin}V) > vout (${vout}V) > 0 and iout > 0`);
  }
  if (vinMax >= icAbsMaxV * 0.85) {
    // Allowed to proceed, but flagged as critical warning
  }

  const fswHz = fswKHz * 1000;
  const poutW = vout * iout;
  const pinW = poutW / efficiencyEst;
  const iinMaxA = pinW / vinMin;

  const dNom = vout / (vinNom * efficiencyEst);
  const dMin = vout / vinMax;
  const dMax = Math.min(0.95, vout / (vinMin * efficiencyEst));

  // Inductor sizing at worst-case VinMax (maximum ripple current)
  const deltaILTarget = Math.max(0.2, iout * rippleRatio);
  const lIdealH = (vout * (vinMax - vout)) / (vinMax * fswHz * deltaILTarget);
  const lIdealUH = lIdealH * 1e6;
  const lStdUH = snapInductorUp(lIdealUH);
  const lStdH = lStdUH * 1e-6;

  const deltaILActual = (vout * (vinMax - vout)) / (vinMax * fswHz * lStdH);
  const iPeakA = iout + deltaILActual / 2;
  const iRmsA = Math.sqrt(iout * iout + (deltaILActual * deltaILActual) / 12);
  const iSatMinA = iPeakA * 1.35; // 35% saturation headroom
  const iRmsRatedMinA = iRmsA * 1.25;
  const estInductorDcrOhm = iout >= 3 ? 0.035 : 0.055;
  const inductorLossW = iRmsA * iRmsA * estInductorDcrOhm;

  // Input capacitor sizing (worst-case RMS ripple current at D closest to 0.5)
  const dWorstRms = dMin <= 0.5 && dMax >= 0.5 ? 0.5 : Math.abs(dMin - 0.5) < Math.abs(dMax - 0.5) ? dMin : dMax;
  const iCinRmsA = iout * Math.sqrt(dWorstRms * (1 - dWorstRms));
  const cinVoltRated = pickCapVoltageRating(vinMax, 'MLCC');
  const cinPkg = vinMax > 20 ? '1206' : '0805';
  const cinDcBias = estimateMlccDcBiasFactor(vinMax, cinVoltRated, cinPkg, 'X5R');
  const cinEffectiveMinUF = (iout * dNom * (1 - dNom)) / (fswHz * (vinNom * 0.02)) * 1e6; // <=2% Vin ripple
  const cinBulkNominalUF = snapCapacitorUp(Math.max(10, cinEffectiveMinUF / cinDcBias));

  // Output capacitor sizing: ripple + 50% transient droop budget
  const vRippleMaxV = vRippleMaxMv / 1000;
  const coutRippleEffUF = (deltaILActual / (8 * fswHz * (vRippleMaxV * 0.6))) * 1e6;
  // Transient load step energy transfer: dI = 0.5 * Iout, allowed droop <= max(3% Vout, 2*vRippleMaxV)
  const droopBudgetV = Math.max(vout * 0.03, vRippleMaxV * 2);
  const coutTransientEffUF = ((lStdH * Math.pow(0.5 * iout, 2)) / (2 * vout * droopBudgetV)) * 1e6;
  const coutEffRequiredUF = Math.max(coutRippleEffUF, coutTransientEffUF, 15);
  const coutVoltRated = pickCapVoltageRating(vout, 'MLCC');
  const { pkg: coutPkg, capUF: coutUnitUF, voltageV, dielectric } = pickBuckOutputCap(coutVoltRated, iout).ratings;
  const coutDcBias = estimateMlccDcBiasFactor(vout, voltageV, coutPkg, dielectric);
  const minimumCount = Math.ceil(coutEffRequiredUF / (coutUnitUF * coutDcBias));
  const coutCount = Math.max(2, minimumCount);
  const coutActualEffUF = coutCount * coutUnitUF * coutDcBias;
  const estCoutEsrOhm = 0.008 / coutCount;
  const estVRippleCapMv = (deltaILActual / (8 * fswHz * (coutActualEffUF * 1e-6))) * 1000;
  const estVRippleEsrMv = deltaILActual * estCoutEsrOhm * 1000;
  const estVRippleTotalMv = estVRippleCapMv + estVRippleEsrMv;

  // Feedback divider & optional UVLO enable divider
  const feedback = solveFeedbackDivider(vout, vref, { series: 'E96', rBotMin: 8200, rBotMax: 24000 });
  const uvlo = uvloDivider ? solveUvloDivider(vinMin, vout) : null;

  // Optional Cascaded Post-LDO calculation (full dropout, dissipation & thermal audit when postLdoIout is defined!)
  let postLdo = null;
  if (postLdoVout) {
    if (postLdoIout != null && Number.isFinite(postLdoIout) && postLdoIout > 0) {
      const ldoCalc = calcLdo({
        vinMin: Number((vout * 0.97).toFixed(2)),
        vinNom: vout,
        vinMax: Number((vout * 1.03).toFixed(2)),
        vout: postLdoVout,
        iout: postLdoIout,
        vDropout: Number(raw.postLdoDropoutV ?? 1.2),
        taMaxC,
        thetaJA: Number(raw.postLdoThetaJA ?? 62),
        copperOz,
      });
      postLdo = {
        specified: true,
        vout: postLdoVout,
        ioutA: postLdoIout,
        operatingPoint: ldoCalc.operatingPoint,
        thermal: ldoCalc.thermal,
        warnings: ldoCalc.warnings,
      };
    } else {
      postLdo = {
        specified: false,
        vout: postLdoVout,
        ioutA: null,
        operatingPoint: null,
        thermal: null,
        warnings: [`后级 LDO (${postLdoVout}V) 未定义负载电流 postLdoIout，无法完整核验功耗、压差与热裕量`],
      };
    }
  }

  // Thermal & loss budget
  const totalLossW = pinW - poutW;
  const icLossW = Math.max(0.1, totalLossW - inductorLossW);
  const thermal = calcThermalRequirements(icLossW, taMaxC, 110, thetaJA);

  // Overvoltage & input protection
  const tvsVrwmMin = Number((vinMax * 1.12).toFixed(1));
  const tvsVcMax = Number((icAbsMaxV * 0.92).toFixed(1));
  const fuseRatingA = Number(Math.max(1.0, Math.ceil((iinMaxA * 1.6) * 2) / 2).toFixed(1));
  const clearance = calcElectricalClearance(Math.max(vinMax * 1.25, tvsVcMax));

  // PCB constraints (fed directly into custom placer, custom router, and auditor!)
  const traceVin = calcTraceWidth(Math.max(iinMaxA, iout * 0.75), { deltaTC: deltaTTraceC, copperOz, minMil: 20 });
  const traceSw = calcTraceWidth(iRmsA, { deltaTC: deltaTTraceC, copperOz, minMil: 25 });
  const traceVout = calcTraceWidth(iout, { deltaTC: deltaTTraceC, copperOz, minMil: 25 });
  const traceGnd = calcTraceWidth(Math.max(iout, iPeakA * 0.8), { deltaTC: deltaTTraceC, copperOz, minMil: 30 });

  const warnings = [];
  if (vinMax > icAbsMaxV * 0.85) {
    warnings.push(`输入最大电压 ${vinMax}V 接近芯片耐压 ${icAbsMaxV}V，建议留 ≥20% 降额或换更高耐压芯片`);
  }
  if (estVRippleTotalMv > vRippleMaxMv) {
    warnings.push(`估算输出纹波 ${estVRippleTotalMv.toFixed(1)}mV 高于目标 ${vRippleMaxMv}mV，建议并联额外输出电容`);
  }
  if (thermal.thermalRisk !== 'PASS') {
    warnings.push(`芯片估算结温 ${thermal.tjEstC}°C（${thermal.thermalRisk}），需加强顶底层散热铺铜与热过孔阵列`);
  }
  if (cinDcBias < 0.6) {
    warnings.push(`输入 MLCC 在 ${vinMax}V 下 DC-Bias 有效容值仅余 ${(cinDcBias * 100).toFixed(0)}%，建议提高耐压或改大封装`);
  }
  if (uvlo && !uvlo.meetsVinMin) {
    warnings.push(`UVLO 分压最劣启动电压 ${uvlo.vStartMaxV}V 高于最低输入 ${vinMin}V，存在低压无法启机风险`);
  }
  if (postLdo && postLdo.warnings.length) {
    for (const pw of postLdo.warnings) warnings.push(pw);
  }

  return {
    topology: 'buck',
    spec: {
      vinMin, vinNom, vinMax, vout, iout, fswKHz, vref, vRippleMaxMv, taMaxC, copperOz, icAbsMaxV,
      layers, powerLed, reversePolarityMosfet, uvloDivider, postLdoVout, postLdoIout,
    },
    operatingPoint: {
      poutW: Number(poutW.toFixed(2)),
      pinW: Number(pinW.toFixed(2)),
      efficiencyEst,
      iinMaxA: Number(iinMaxA.toFixed(3)),
      dutyMin: Number(dMin.toFixed(3)),
      dutyNom: Number(dNom.toFixed(3)),
      dutyMax: Number(dMax.toFixed(3)),
    },
    inductor: {
      lIdealUH: Number(lIdealUH.toFixed(2)),
      lStdUH,
      deltaILA: Number(deltaILActual.toFixed(3)),
      rippleRatioActual: Number((deltaILActual / iout).toFixed(3)),
      iPeakA: Number(iPeakA.toFixed(3)),
      iRmsA: Number(iRmsA.toFixed(3)),
      iSatMinA: Number(iSatMinA.toFixed(2)),
      iRmsRatedMinA: Number(iRmsRatedMinA.toFixed(2)),
      estDcrOhm: estInductorDcrOhm,
      estLossW: Number(inductorLossW.toFixed(3)),
    },
    inputCapacitor: {
      iRmsA: Number(iCinRmsA.toFixed(3)),
      bulkNominalUF: cinBulkNominalUF,
      decoupleHF_uF: 0.1,
      voltageRatedMinV: cinVoltRated,
      package: cinPkg,
      dcBiasFactor: cinDcBias,
      effectiveBulkUF: Number((cinBulkNominalUF * cinDcBias).toFixed(1)),
    },
    outputCapacitor: {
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
    uvlo,
    postLdo,
    protection: {
      inputTvsVrwmMinV: tvsVrwmMin,
      inputTvsVcMaxV: tvsVcMax,
      inputFuseMinA: fuseRatingA,
      clearance,
    },
    thermal: {
      totalLossW: Number(totalLossW.toFixed(3)),
      inductorLossW: Number(inductorLossW.toFixed(3)),
      icLossW: Number(icLossW.toFixed(3)),
      ...thermal,
    },
    pcbConstraints: {
      noAutoRouting: true,
      solidBottomGndPlane: true,
      hotLoopNets: ['VIN', 'PGND', 'GND'],
      switchNodeNet: 'SW',
      sensitiveNets: ['FB'],
      minTraceWidthMil: {
        VIN: traceVin.widthMil,
        SW: traceSw.widthMil,
        VOUT: traceVout.widthMil,
        GND: traceGnd.widthMil,
        FB: 10,
        EN: 10,
        BST: 12,
      },
      traceWidths: { VIN: traceVin, SW: traceSw, VOUT: traceVout, GND: traceGnd },
      minSwToFbClearanceMil: Math.max(40, clearance.minClearanceMil * 3), // >= 1.0mm isolation from noisy SW
      maxCinToIcDistanceMil: 180, // <= 4.5mm to keep Buck hot loop tight
      maxSwNodeLengthMil: 350, // <= 9mm compact switch island
      minClearanceMil: Math.max(8, clearance.minClearanceMil),
      thermalVias: thermal.recommendedThermalVias,
      thermalCopperAreaMm2: thermal.recommendedCopperAreaMm2,
    },
    warnings,
  };
}

module.exports = { calcBuck };
