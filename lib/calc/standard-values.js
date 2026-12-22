'use strict';

// E24 standard resistor mantissas (1.0 - 9.1)
const E24 = [
  1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0,
  3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1,
];

// E96 1% standard resistor mantissas
const E96 = [
  1.00, 1.02, 1.05, 1.07, 1.10, 1.13, 1.15, 1.18, 1.21, 1.24, 1.27, 1.30,
  1.33, 1.37, 1.40, 1.43, 1.47, 1.50, 1.54, 1.58, 1.62, 1.65, 1.69, 1.74,
  1.78, 1.82, 1.87, 1.91, 1.96, 2.00, 2.05, 2.10, 2.15, 2.21, 2.26, 2.32,
  2.37, 2.43, 2.49, 2.55, 2.61, 2.67, 2.74, 2.80, 2.87, 2.94, 3.01, 3.09,
  3.16, 3.24, 3.32, 3.40, 3.48, 3.57, 3.65, 3.74, 3.83, 3.92, 4.02, 4.12,
  4.22, 4.32, 4.42, 4.53, 4.64, 4.75, 4.87, 4.99, 5.11, 5.23, 5.36, 5.49,
  5.62, 5.76, 5.90, 6.04, 6.19, 6.34, 6.49, 6.65, 6.81, 6.98, 7.15, 7.32,
  7.50, 7.68, 7.87, 8.06, 8.25, 8.45, 8.66, 8.87, 9.09, 9.31, 9.53, 9.76,
];

const STD_INDUCTORS_UH = [
  1.0, 1.5, 2.2, 3.3, 4.7, 6.8, 10, 15, 22, 33, 47, 68, 100, 150, 220, 330, 470,
];

const STD_CAPACITORS_UF = [
  0.1, 0.22, 0.47, 1, 2.2, 4.7, 10, 22, 47, 100, 220, 330, 470, 680, 1000, 1500, 2200, 3300, 4700,
];

const STD_CAP_VOLTAGES = [6.3, 10, 16, 25, 35, 50, 63, 100, 160, 250, 400, 450];

/**
 * Snap a positive resistance in ohms to the closest E24 or E96 standard value.
 */
function snapResistor(ohms, series = 'E96') {
  if (!(ohms > 0)) throw new Error(`Invalid resistance: ${ohms}`);
  const table = series === 'E24' ? E24 : E96;
  const exp = Math.floor(Math.log10(ohms));
  let best = null;
  let bestErr = Infinity;
  for (let d = exp - 1; d <= exp + 1; d++) {
    const scale = Math.pow(10, d);
    for (const m of table) {
      const val = Number((m * scale).toPrecision(4));
      const err = Math.abs(val - ohms) / ohms;
      if (err < bestErr) {
        bestErr = err;
        best = val;
      }
    }
  }
  return best;
}

/**
 * Solve optimal E24/E96 resistor divider pair (rTop, rBot) for Vout = Vref * (1 + rTop / rBot).
 * Keeps divider current reasonable (default R_bot around 10k-33k) to minimize noise pickup and standby loss.
 */
function solveFeedbackDivider(vout, vref, options = {}) {
  const { series = 'E96', rBotMin = 4700, rBotMax = 47000 } = options;
  if (!(vout > vref && vref > 0)) {
    throw new Error(`Invalid divider targets: vout=${vout}, vref=${vref}`);
  }
  const table = series === 'E24' ? E24 : E96;
  const targetRatio = vout / vref - 1;
  const candidatesBot = [];
  for (let d = 3; d <= 5; d++) {
    const scale = Math.pow(10, d);
    for (const m of table) {
      const val = Number((m * scale).toPrecision(4));
      if (val >= rBotMin && val <= rBotMax) candidatesBot.push(val);
    }
  }

  let best = null;
  for (const rBot of candidatesBot) {
    const rTopIdeal = rBot * targetRatio;
    const rTop = snapResistor(rTopIdeal, series);
    const voutActual = vref * (1 + rTop / rBot);
    const errorPct = ((voutActual - vout) / vout) * 100;
    const score = Math.abs(errorPct);
    // Slight preference for R_bot near 10k when accuracy ties
    const tieBreaker = Math.abs(Math.log10(rBot / 10000)) * 0.01;
    if (!best || score + tieBreaker < best.score + best.tieBreaker) {
      best = {
        rTopOhms: rTop,
        rBotOhms: rBot,
        voutActual: Number(voutActual.toFixed(4)),
        errorPct: Number(errorPct.toFixed(3)),
        dividerCurrentUa: Number(((voutActual / (rTop + rBot)) * 1e6).toFixed(1)),
        series,
        score,
        tieBreaker,
      };
    }
  }
  delete best.score;
  delete best.tieBreaker;
  return best;
}

function snapInductorUp(uH) {
  for (const v of STD_INDUCTORS_UH) {
    if (v >= uH * 0.92) return v;
  }
  return STD_INDUCTORS_UH[STD_INDUCTORS_UH.length - 1];
}

function snapCapacitorUp(uF) {
  for (const v of STD_CAPACITORS_UF) {
    if (v >= uF) return v;
  }
  return Math.ceil(uF / 1000) * 1000;
}

function pickCapVoltageRating(vWorkMax, type = 'MLCC') {
  // MLCC requires higher voltage rating (>= 2x) to mitigate X5R/X7R DC-Bias loss;
  // Electrolytic recommends >= 1.5x for long lifetime.
  const factor = type === 'MLCC' ? 2.0 : 1.5;
  const minReq = vWorkMax * factor;
  for (const v of STD_CAP_VOLTAGES) {
    if (v >= minReq) return v;
  }
  return STD_CAP_VOLTAGES[STD_CAP_VOLTAGES.length - 1];
}

/**
 * Estimate X5R/X7R MLCC DC-Bias effective capacitance retention factor (0.20 - 1.0).
 * Smaller packages (0402/0603) lose capacitance much faster under DC bias than 0805/1206.
 */
function estimateMlccDcBiasFactor(vWork, vRated, pkg = '0805', dielectric = 'X5R') {
  if (!(vRated > 0)) return 0.5;
  const ratio = Math.max(0, Math.min(1.2, vWork / vRated));
  const pkgSeverity = {
    '0402': 0.78,
    '0603': 0.65,
    '0805': 0.50,
    '1206': 0.35,
    '1210': 0.28,
  }[pkg] ?? 0.55;
  const dielMul = dielectric === 'X7R' ? 0.85 : dielectric === 'C0G' ? 0.0 : 1.0;
  // Smooth nonlinear drop typical of Class-II BaTiO3 ceramics
  const loss = pkgSeverity * dielMul * Math.pow(ratio, 1.35);
  return Number(Math.max(0.2, Math.min(1.0, 1 - loss)).toFixed(3));
}

/**
 * IPC-2152 / IPC-2221 conservative trace width calculation.
 * Returns recommended minimum width in mil and mm.
 */
function calcTraceWidth(currentA, options = {}) {
  const {
    deltaTC = 15,
    copperOz = 1,
    external = true,
    safetyFactor = 1.25,
    minMil = 10,
  } = options;
  const iEff = Math.max(0.05, currentA * safetyFactor);
  const k = external ? 0.048 : 0.024;
  const b = 0.44;
  const c = 0.725;
  // Cross-sectional area in mil^2
  const areaMil2 = Math.pow(iEff / (k * Math.pow(deltaTC, b)), 1 / c);
  const thicknessMil = copperOz * 1.378;
  const widthMilRaw = areaMil2 / thicknessMil;
  const widthMil = Math.max(minMil, Math.ceil(widthMilRaw / 2) * 2); // round up to even mil
  return {
    currentA: Number(currentA.toFixed(2)),
    designCurrentA: Number(iEff.toFixed(2)),
    deltaTC,
    copperOz,
    widthMil,
    widthMm: Number((widthMil * 0.0254).toFixed(3)),
    recommendPour: currentA >= 2.5,
  };
}

/**
 * IPC-2221B Table 6-1 electrical clearance & creepage guidance:
 *  - B4 (External Conductors, Permanent Polymer Solder Mask Coating) with 1.4× engineering margin -> PCB DRC & audit target
 *  - B2 (External Uncoated Conductors / exposed unmasked leads) reported alongside for exposed pad verification
 */
function calcElectricalClearance(peakVoltageV, pollutionDegree = 2) {
  let ipcB4Mm;
  let uncoatedB2Mm;
  if (peakVoltageV <= 15)       { ipcB4Mm = 0.05; uncoatedB2Mm = 0.10; }
  else if (peakVoltageV <= 30)  { ipcB4Mm = 0.10; uncoatedB2Mm = 0.15; }
  else if (peakVoltageV <= 50)  { ipcB4Mm = 0.13; uncoatedB2Mm = 0.25; }
  else if (peakVoltageV <= 100) { ipcB4Mm = 0.13; uncoatedB2Mm = 0.50; }
  else if (peakVoltageV <= 170) { ipcB4Mm = 0.40; uncoatedB2Mm = 0.80; }
  else if (peakVoltageV <= 300) { ipcB4Mm = 0.40; uncoatedB2Mm = 1.25; }
  else {
    ipcB4Mm = 0.80 + (peakVoltageV - 300) * 0.003;
    uncoatedB2Mm = 2.00 + (peakVoltageV - 300) * 0.005;
  }

  // Coated PCB design clearance target = max(0.20mm / 8mil manufacturing floor, 1.4× IPC-2221B B4)
  const clearanceMm = Math.max(peakVoltageV <= 30 ? 0.20 : 0.30, Number((ipcB4Mm * 1.4).toFixed(2)));
  // Creepage for pollution degree 2 CTI >= 400 (FR4)
  const creepageMm = Math.max(clearanceMm * (pollutionDegree >= 2 ? 1.5 : 1.2), peakVoltageV > 50 ? peakVoltageV / 100 : clearanceMm);
  return {
    peakVoltageV: Number(peakVoltageV.toFixed(1)),
    ipcB4BaseMm: Number(ipcB4Mm.toFixed(2)),
    minClearanceMm: Number(clearanceMm.toFixed(2)),
    minClearanceMil: Math.ceil(clearanceMm / 0.0254),
    uncoatedB2Mm: Number(uncoatedB2Mm.toFixed(2)),
    uncoatedB2Mil: Math.ceil(uncoatedB2Mm / 0.0254),
    minCreepageMm: Number(creepageMm.toFixed(2)),
    minCreepageMil: Math.ceil(creepageMm / 0.0254),
  };
}

/**
 * Estimate required thermal vias and copper pour area for a dissipating power device.
 */
function calcThermalRequirements(powerLossW, taMaxC = 50, tjMaxC = 110, thetaJAPkg = 55) {
  const maxAllowedDeltaT = Math.max(15, tjMaxC - taMaxC);
  const tjEstC = taMaxC + powerLossW * thetaJAPkg;
  // Rule of thumb: each 0.3mm drill / 0.6mm pad thermal via reduces thermal resistance significantly;
  // allocate at least 4 vias for >=0.5W, scaling ~5 vias/W up to 16 vias.
  const viaCount = powerLossW < 0.25 ? 0 : Math.min(16, Math.max(4, Math.ceil(powerLossW * 5)));
  // Approximate copper pour area on 1oz FR4 (~50-80 mm^2 per watt for moderate deltaT)
  const copperAreaMm2 = powerLossW < 0.2 ? 0 : Math.ceil(powerLossW * 120);
  return {
    powerLossW: Number(powerLossW.toFixed(3)),
    taMaxC,
    tjEstC: Number(tjEstC.toFixed(1)),
    tjMarginC: Number((125 - tjEstC).toFixed(1)),
    needsThermalRelief: powerLossW >= 0.4 || tjEstC >= 85,
    recommendedThermalVias: viaCount,
    viaDrillMm: 0.3,
    viaPadMm: 0.6,
    recommendedCopperAreaMm2: copperAreaMm2,
    thermalRisk: tjEstC > 110 ? 'CRITICAL' : tjEstC > 90 ? 'WARNING' : 'PASS',
  };
}

function formatOhms(ohms) {
  if (ohms >= 1e6) return `${Number((ohms / 1e6).toPrecision(3))}MΩ`;
  if (ohms >= 1e3) return `${Number((ohms / 1e3).toPrecision(3))}kΩ`;
  return `${Number(ohms.toPrecision(3))}Ω`;
}

module.exports = {
  E24,
  E96,
  STD_INDUCTORS_UH,
  STD_CAPACITORS_UF,
  STD_CAP_VOLTAGES,
  snapResistor,
  solveFeedbackDivider,
  snapInductorUp,
  snapCapacitorUp,
  pickCapVoltageRating,
  estimateMlccDcBiasFactor,
  calcTraceWidth,
  calcElectricalClearance,
  calcThermalRequirements,
  formatOhms,
};
