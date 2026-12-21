'use strict';

const {
  snapCapacitorUp,
  pickCapVoltageRating,
  calcTraceWidth,
  calcElectricalClearance,
  calcThermalRequirements,
} = require('./standard-values');
const { calcLdo } = require('./ldo');

/**
 * Single-phase full-wave bridge rectifier + bulk filter (+ optional LDO post-regulator).
 * Tailored for AC low-voltage transformer inputs (e.g., AC 9V / 12V / 24V -> DC regulated).
 */
function calcRectifier(raw) {
  const vacRmsNom = Number(raw.vacRmsNom ?? raw.vacRms ?? 9);
  const vacRmsMin = Number(raw.vacRmsMin ?? vacRmsNom * 0.90);
  const vacRmsMax = Number(raw.vacRmsMax ?? vacRmsNom * 1.10);
  const lineFreqHz = Number(raw.lineFreqHz ?? 50);
  const iout = Number(raw.iout ?? 0.5);
  const vBridgeDrop = Number(raw.vBridgeDrop ?? 1.8); // 2 * Vf (~0.9V per diode)
  const vRippleMaxV = Number(raw.vRippleMaxV ?? 1.0); // bulk DC ripple Vpp
  const taMaxC = Number(raw.taMaxC ?? 50);
  const copperOz = Number(raw.copperOz ?? 1);
  const deltaTTraceC = Number(raw.deltaTTraceC ?? 15);
  const regulatedVout = raw.regulatedVout != null ? Number(raw.regulatedVout) : null;

  if (!(vacRmsMin > 0 && iout > 0 && lineFreqHz > 0)) {
    throw new Error(`Invalid rectifier inputs: vacRmsMin=${vacRmsMin}, iout=${iout}`);
  }

  const vacPeakNom = Math.SQRT2 * vacRmsNom;
  const vacPeakMin = Math.SQRT2 * vacRmsMin;
  const vacPeakMax = Math.SQRT2 * vacRmsMax;

  const vdcPeakNom = Math.max(0.5, vacPeakNom - vBridgeDrop);
  const vdcPeakMin = Math.max(0.5, vacPeakMin - vBridgeDrop);
  const vdcPeakMax = Math.max(0.5, vacPeakMax - vBridgeDrop);

  // Full-wave bridge: ripple frequency = 2 * f_line; C_bulk >= I / (2 * f_line * dVpp)
  const rippleFreqHz = 2 * lineFreqHz;
  const cBulkIdealUF = (iout / (rippleFreqHz * vRippleMaxV)) * 1e6;
  const cBulkStdUF = snapCapacitorUp(cBulkIdealUF);
  const actualRippleVpp = iout / (rippleFreqHz * (cBulkStdUF * 1e-6));
  const vdcValleyMin = vdcPeakMin - actualRippleVpp;
  const vdcAvgNom = vdcPeakNom - actualRippleVpp / 2;

  // Bridge rectifier stress
  const bridgeVrrmMinV = Math.ceil(vacPeakMax * 2.5); // >= 2.5x peak AC for mains surge immunity
  const bridgeIoMinA = Number(Math.max(1.0, iout * 2.2).toFixed(2));
  const bridgeLossW = vBridgeDrop * iout;
  const bridgeThermal = calcThermalRequirements(bridgeLossW, taMaxC, 110, 75);

  // Bulk electrolytic capacitor stress
  const cBulkVoltRated = pickCapVoltageRating(vdcPeakMax, 'ELECTROLYTIC');
  // Peak charging current factor (~3x average DC current in capacitive-input rectifier)
  const iPeakChargeA = iout * 3.0;
  const iCapRippleRmsA = iout * 1.6;

  // AC input protection & safety clearance
  const fuseRatingA = Number(Math.max(1.0, Math.ceil((iout * 2.5) * 2) / 2).toFixed(1));
  const tvsOrMovClampV = Number((vacPeakMax * 1.25).toFixed(1));
  const acClearance = calcElectricalClearance(Math.max(vacPeakMax * 1.5, 30));

  const traceAc = calcTraceWidth(iout * 1.8, { deltaTC: deltaTTraceC, copperOz, minMil: 24 });
  const traceDcBus = calcTraceWidth(iout * 1.5, { deltaTC: deltaTTraceC, copperOz, minMil: 24 });
  const traceGnd = calcTraceWidth(iout * 1.8, { deltaTC: deltaTTraceC, copperOz, minMil: 28 });

  const warnings = [];
  if (vdcValleyMin <= 0) {
    warnings.push(`整流滤波谷底电压 <= 0V，请增大滤波电容或提高交流输入电压`);
  }

  // Optional downstream LDO stage (e.g. AC 9V -> DC bus -> 5V/0.5A regulated)
  let postRegulator = null;
  if (regulatedVout != null) {
    postRegulator = calcLdo({
      vinMin: vdcValleyMin,
      vinNom: vdcAvgNom,
      vinMax: vdcPeakMax,
      vout: regulatedVout,
      iout,
      vDropout: raw.ldoDropout ?? 1.2,
      icAbsMaxV: raw.ldoAbsMaxV ?? 18,
      taMaxC,
      thetaJA: raw.ldoThetaJA ?? 55,
      copperOz,
    });
    for (const w of postRegulator.warnings) warnings.push(`[后级稳压] ${w}`);
  }

  return {
    topology: 'rectifier',
    spec: { vacRmsMin, vacRmsNom, vacRmsMax, lineFreqHz, iout, vBridgeDrop, vRippleMaxV, regulatedVout, taMaxC, copperOz },
    acInput: {
      vacPeakMin: Number(vacPeakMin.toFixed(2)),
      vacPeakNom: Number(vacPeakNom.toFixed(2)),
      vacPeakMax: Number(vacPeakMax.toFixed(2)),
      rippleFreqHz,
    },
    dcBus: {
      vdcPeakMin: Number(vdcPeakMin.toFixed(2)),
      vdcPeakNom: Number(vdcPeakNom.toFixed(2)),
      vdcPeakMax: Number(vdcPeakMax.toFixed(2)),
      vdcValleyMin: Number(vdcValleyMin.toFixed(2)),
      vdcAvgNom: Number(vdcAvgNom.toFixed(2)),
      actualRippleVpp: Number(actualRippleVpp.toFixed(3)),
    },
    bridge: {
      vrrmMinV: bridgeVrrmMinV,
      ioMinA: bridgeIoMinA,
      iPeakChargeEstA: Number(iPeakChargeA.toFixed(2)),
      estLossW: Number(bridgeLossW.toFixed(3)),
      thermal: bridgeThermal,
    },
    bulkCapacitor: {
      idealUF: Number(cBulkIdealUF.toFixed(1)),
      stdUF: cBulkStdUF,
      voltageRatedMinV: cBulkVoltRated,
      iRippleRmsEstA: Number(iCapRippleRmsA.toFixed(2)),
      hfDecoupleUF: 0.1,
    },
    protection: {
      acFuseMinA: fuseRatingA,
      surgeClampV: tvsOrMovClampV,
      acClearance,
    },
    postRegulator,
    thermal: {
      bridgeLossW: Number(bridgeLossW.toFixed(3)),
      postRegLossW: postRegulator ? postRegulator.operatingPoint.pLossMaxW : 0,
      totalLossW: Number((bridgeLossW + (postRegulator ? postRegulator.operatingPoint.pLossMaxW : 0)).toFixed(3)),
      recommendedThermalVias: Math.max(bridgeThermal.recommendedThermalVias, postRegulator ? postRegulator.thermal.recommendedThermalVias : 0),
    },
    pcbConstraints: {
      noAutoRouting: true,
      solidBottomGndPlane: true,
      hotLoopNets: ['AC_L', 'AC_N', 'VRECT', 'GND'],
      minTraceWidthMil: {
        AC_L: traceAc.widthMil,
        AC_N: traceAc.widthMil,
        VRECT: traceDcBus.widthMil,
        VOUT: postRegulator ? postRegulator.pcbConstraints.minTraceWidthMil.VOUT : traceDcBus.widthMil,
        GND: traceGnd.widthMil,
      },
      traceWidths: { AC_L: traceAc, AC_N: traceAc, VRECT: traceDcBus, GND: traceGnd },
      minAcClearanceMil: Math.max(20, acClearance.minClearanceMil),
      minClearanceMil: Math.max(10, acClearance.minClearanceMil),
      thermalVias: Math.max(4, bridgeThermal.recommendedThermalVias, postRegulator ? postRegulator.thermal.recommendedThermalVias : 0),
      thermalCopperAreaMm2: Math.max(bridgeThermal.recommendedCopperAreaMm2, postRegulator ? postRegulator.thermal.recommendedCopperAreaMm2 : 0),
    },
    warnings,
  };
}

module.exports = { calcRectifier };
