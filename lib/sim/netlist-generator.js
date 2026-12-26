'use strict';

/**
 * PowerEDA Stage 3–4 — Deterministic NGSpice Netlist Generator (Buck / Boost / Half-Bridge).
 *
 * Generates runnable NGSpice `.cir` decks with:
 *  - Explicit `.op` + `.tran` transient analysis (startup + steady-state window)
 *  - `wrdata` tabular waveform export for automated Node.js post-processing
 *  - Full model provenance metadata & SHA-256 netlist fingerprint
 *  - Optional corner parameter sweeps (Vin min/nom/max, Load 10%/50%/100%)
 */

const crypto = require('crypto');
const { calculatePowerDesign } = require('../calc');
const { MODEL_LIBRARY_VERSION, SPICE_MODELS } = require('./model-library');

function sha256Text(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
}

function generateBuckNetlist(calc, {
  waveformFile = 'buck_wave.dat',
  vinOverride = null,
  loadFrac = 1.0,
  simCycles = 120,
} = {}) {
  const s = calc.spec;
  const vin = Number(vinOverride ?? s.vinNom ?? 12);
  const voutTarget = Number(s.vout ?? 5);
  const ioutNom = Number(s.iout ?? 2) * loadFrac;
  const rLoad = Number((voutTarget / Math.max(0.02, ioutNom)).toFixed(4));
  const fswHz = Number(s.fswKHz ?? 400) * 1000;
  const periodS = 1 / fswHz;
  const duty = Math.max(0.05, Math.min(0.92, voutTarget / Math.max(vin, voutTarget + 0.2)));
  const tOnS = periodS * duty;
  const lUh = Number(calc.inductor?.recommendedUh ?? 15);
  const dcrOhm = Number(calc.inductor?.dcrOhm ?? 0.045);
  const cOutUf = Number(calc.outputCap?.recommendedTotalUf ?? 44);
  const esrOhm = Number(calc.outputCap?.esrOhm ?? 0.015);
  const tStopS = Math.max(periodS * simCycles, 0.0004);
  const tStepS = periodS / 40;
  const tStartSaveS = tStopS * 0.65;

  const usedModels = [SPICE_MODELS.SW_POWER_IDEAL, SPICE_MODELS.DIODE_SS34];
  const lines = [
    `* PowerEDA NGSpice Deck — Buck (${vin}V -> ${voutTarget}V / ${ioutNom.toFixed(2)}A, fsw=${(fswHz / 1e3).toFixed(0)}kHz)`,
    `* ModelLibrary: ${MODEL_LIBRARY_VERSION} (Open-loop duty-cycle behavioral power stage)`,
    '',
    `V_IN vin 0 DC ${vin}`,
    'R_IN_SRC vin vin_bus 0.02',
    'C_IN vin_bus 0 20u IC=' + vin,
    '',
    `* High-side & complementary synchronous low-side PWM drive (D=${duty.toFixed(4)}, T=${(periodS * 1e6).toFixed(3)}us)`,
    `V_PWM_HS g_hs 0 PULSE(0 5 0 15n 15n ${(tOnS * 1e6).toFixed(4)}u ${(periodS * 1e6).toFixed(4)}u)`,
    `V_PWM_LS g_ls 0 PULSE(5 0 0 15n 15n ${(tOnS * 1e6).toFixed(4)}u ${(periodS * 1e6).toFixed(4)}u)`,
    'S_HS vin_bus sw g_hs 0 SW_PWR',
    'S_LS sw 0 g_ls 0 SW_PWR',
    'D_FW 0 sw D_SS34',
    '',
    `* Output LC filter & load`,
    `L1 sw l_mid ${lUh}u IC=${ioutNom.toFixed(3)}`,
    `R_DCR l_mid vout ${dcrOhm}`,
    `C_OUT vout c_esr ${cOutUf}u IC=${voutTarget}`,
    `R_ESR c_esr 0 ${esrOhm}`,
    `R_LOAD vout 0 ${rLoad}`,
    '',
    SPICE_MODELS.SW_POWER_IDEAL.buildDeck({ ronOhm: 0.055 }),
    SPICE_MODELS.DIODE_SS34.buildDeck(),
    '',
    '.options reltol=1e-3 abstol=1e-9 vntol=1e-5 method=gear',
    `.tran ${(tStepS * 1e9).toFixed(2)}n ${(tStopS * 1e6).toFixed(2)}u ${(tStartSaveS * 1e6).toFixed(2)}u ${(tStepS * 1e9).toFixed(2)}n uic`,
    '.control',
    'run',
    'set wr_vecnames',
    `wrdata ${waveformFile} v(vout) v(sw) i(L1) v(vin_bus)`,
    'quit',
    '.endc',
    '.end',
  ];
  const deck = lines.join('\n') + '\n';

  return {
    topology: 'buck',
    operatingPoint: { vin, voutTarget, ioutNom, rLoad, fswHz, duty: Number(duty.toFixed(4)), lUh, cOutUf, dcrOhm, esrOhm },
    simWindow: { tStartSaveS, tStopS, tStepS },
    waveformFile,
    waveformColumns: ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin'],
    usedModels: usedModels.map((m) => ({ modelId: m.modelId, partNumber: m.partNumber, source: m.source, version: m.version, evidenceType: m.evidenceType, note: m.note })),
    deck,
    netlistSha256: sha256Text(deck),
  };
}

function generateBoostNetlist(calc, {
  waveformFile = 'boost_wave.dat',
  vinOverride = null,
  loadFrac = 1.0,
  simCycles = 180,
} = {}) {
  const s = calc.spec;
  const vin = Number(vinOverride ?? s.vinNom ?? 5);
  const voutTarget = Number(s.vout ?? 12);
  const ioutNom = Number(s.iout ?? 0.5) * loadFrac;
  const rLoad = Number((voutTarget / Math.max(0.01, ioutNom)).toFixed(4));
  const fswHz = Number(s.fswKHz ?? 1200) * 1000;
  const periodS = 1 / fswHz;
  const duty = Math.max(0.1, Math.min(0.85, 1 - (vin / Math.max(voutTarget + 0.4, vin + 0.5))));
  const tOnS = periodS * duty;
  const lUh = Number(calc.inductor?.recommendedUh ?? 4.7);
  const dcrOhm = Number(calc.inductor?.dcrOhm ?? 0.06);
  const cOutUf = Number(calc.outputCap?.recommendedTotalUf ?? 22);
  const esrOhm = Number(calc.outputCap?.esrOhm ?? 0.02);
  const tStopS = Math.max(periodS * simCycles, 0.00025);
  const tStepS = periodS / 40;
  const tStartSaveS = tStopS * 0.65;

  const usedModels = [SPICE_MODELS.SW_POWER_IDEAL, SPICE_MODELS.DIODE_SS34];
  const lines = [
    `* PowerEDA NGSpice Deck — Boost (${vin}V -> ${voutTarget}V / ${ioutNom.toFixed(2)}A, fsw=${(fswHz / 1e3).toFixed(0)}kHz)`,
    `* ModelLibrary: ${MODEL_LIBRARY_VERSION}`,
    '',
    `V_IN vin 0 DC ${vin}`,
    `C_IN vin 0 10u IC=${vin}`,
    `L1 vin l_mid ${lUh}u IC=${(ioutNom / Math.max(0.15, 1 - duty)).toFixed(3)}`,
    `R_DCR l_mid sw ${dcrOhm}`,
    `V_PWM g_sw 0 PULSE(0 5 0 8n 8n ${(tOnS * 1e9).toFixed(2)}n ${(periodS * 1e9).toFixed(2)}n)`,
    'S_SW sw 0 g_sw 0 SW_PWR',
    'D_OUT sw vout D_SS34',
    `C_OUT vout c_esr ${cOutUf}u IC=${voutTarget}`,
    `R_ESR c_esr 0 ${esrOhm}`,
    `R_LOAD vout 0 ${rLoad}`,
    '',
    SPICE_MODELS.SW_POWER_IDEAL.buildDeck({ ronOhm: 0.08 }),
    SPICE_MODELS.DIODE_SS34.buildDeck(),
    '',
    '.options reltol=1e-3 abstol=1e-9 vntol=1e-5 method=gear',
    `.tran ${(tStepS * 1e9).toFixed(2)}n ${(tStopS * 1e6).toFixed(2)}u ${(tStartSaveS * 1e6).toFixed(2)}u ${(tStepS * 1e9).toFixed(2)}n uic`,
    '.control',
    'run',
    'set wr_vecnames',
    `wrdata ${waveformFile} v(vout) v(sw) i(L1) v(vin)`,
    'quit',
    '.endc',
    '.end',
  ];
  const deck = lines.join('\n') + '\n';

  return {
    topology: 'boost',
    operatingPoint: { vin, voutTarget, ioutNom, rLoad, fswHz, duty: Number(duty.toFixed(4)), lUh, cOutUf, dcrOhm, esrOhm },
    simWindow: { tStartSaveS, tStopS, tStepS },
    waveformFile,
    waveformColumns: ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin'],
    usedModels: usedModels.map((m) => ({ modelId: m.modelId, partNumber: m.partNumber, source: m.source, version: m.version, evidenceType: m.evidenceType, note: m.note })),
    deck,
    netlistSha256: sha256Text(deck),
  };
}

function generateHalfBridgeNetlist(calc, {
  waveformFile = 'halfbridge_wave.dat',
  vinOverride = null,
  loadFrac = 1.0,
  simCycles = 15,
} = {}) {
  const s = calc.spec;
  const vbus = Number(vinOverride ?? s.vbusNom ?? 80);
  const ioutNom = Number(s.iout ?? 30) * loadFrac;
  const vcc = Number(s.vccDrive ?? 12);
  const fswHz = Number(s.fswKHz ?? 25) * 1000;
  const periodS = 1 / fswHz;
  const deadTimeS = Number(s.deadTimeMinNs ?? 600) * 1e-9;
  const halfT = periodS / 2;
  const pulseW = Math.max(1e-6, halfT - deadTimeS);
  const lsDelay = halfT;
  const rShuntOhm = 0.0025; // 4x 10mOhm parallel (RS1..RS4)
  const rLoad = Number(((vbus * 0.5) / Math.max(1, ioutNom)).toFixed(4));
  const lLoadUh = 200; // Representative inductive motor/phase load
  const tStopS = periodS * simCycles;
  const tStepS = periodS / 200;
  const tStartSaveS = tStopS * 0.6;

  const usedModels = [SPICE_MODELS.MOSFET_SW_150V_100A, SPICE_MODELS.DIODE_MOS_BODY_150V];
  const lines = [
    `* PowerEDA NGSpice Deck — Half-Bridge 80V/30A (Vbus=${vbus}V, Iout=${ioutNom.toFixed(1)}A, fsw=${(fswHz / 1e3).toFixed(1)}kHz, deadtime=${(deadTimeS * 1e9).toFixed(0)}ns)`,
    `* ModelLibrary: ${MODEL_LIBRARY_VERSION}`,
    '',
    `V_BUS vbus_src 0 DC ${vbus}`,
    'R_BUS_WIRE vbus_src vbus 0.01',
    'L_BUS_PAR vbus vbus_node 15n',
    `C_BUS vbus_node cbus_esr 660u IC=${vbus}`,
    'R_CBUS_ESR cbus_esr 0 0.025',
    '',
    `* Complementary non-overlapping Gate Drives (explicit dead-time = ${(deadTimeS * 1e9).toFixed(0)}ns)`,
    `V_HO ho_drv sw PULSE(0 ${vcc} 0 30n 30n ${(pulseW * 1e6).toFixed(3)}u ${(periodS * 1e6).toFixed(3)}u)`,
    `V_LO lo_drv q2_s PULSE(0 ${vcc} ${(lsDelay * 1e6).toFixed(3)}u 30n 30n ${(pulseW * 1e6).toFixed(3)}u ${(periodS * 1e6).toFixed(3)}u)`,
    'R_G1 ho_drv q1_g 10',
    'R_G2 lo_drv q2_g 10',
    '',
    '* Half-Bridge Power MOSFETs Q1/Q2 + 4x10mOhm Shunt (2.5mOhm) + RC Snubber',
    'X_Q1 vbus_node q1_g sw MOS_150V',
    'X_Q2 sw q2_g q2_s MOS_150V',
    `R_SHUNT q2_s 0 ${rShuntOhm}`,
    'R_SNUB sw snub_mid 4.7',
    'C_SNUB snub_mid 0 2.2n',
    '',
    '* Inductive phase load',
    `L_LOAD sw load_mid ${lLoadUh}u`,
    `R_LOAD load_mid 0 ${rLoad}`,
    '',
    SPICE_MODELS.DIODE_MOS_BODY_150V.buildDeck(),
    SPICE_MODELS.MOSFET_SW_150V_100A.buildDeck({ rdsOnOhm: 0.0095 }),
    '',
    '.options reltol=1e-3 abstol=1e-8 vntol=1e-4 method=gear',
    `.tran ${(tStepS * 1e9).toFixed(1)}n ${(tStopS * 1e6).toFixed(1)}u ${(tStartSaveS * 1e6).toFixed(1)}u ${(tStepS * 1e9).toFixed(1)}n uic`,
    '.control',
    'run',
    'set wr_vecnames',
    `wrdata ${waveformFile} v(sw) v(vbus_node) v(q1_g) v(q2_g) v(q2_s) i(L_LOAD) i(V_BUS)`,
    'quit',
    '.endc',
    '.end',
  ];
  const deck = lines.join('\n') + '\n';

  return {
    topology: 'halfbridge',
    operatingPoint: { vbus, ioutNom, vcc, fswHz, deadTimeNs: Number((deadTimeS * 1e9).toFixed(0)), rShuntOhm, rLoad, lLoadUh },
    simWindow: { tStartSaveS, tStopS, tStepS },
    waveformFile,
    waveformColumns: ['time', 'v_sw', 'v_vbus', 'v_q1g', 'v_q2g', 'v_q2s', 'i_load', 'i_vbus'],
    usedModels: usedModels.map((m) => ({ modelId: m.modelId, partNumber: m.partNumber, source: m.source, version: m.version, evidenceType: m.evidenceType, note: m.note })),
    deck,
    netlistSha256: sha256Text(deck),
  };
}

/**
 * Generate a primary NGSpice deck (plus optional Vin/Load corner sweep decks) from a PowerEDA spec/calc.
 */
function generateSpiceDeck({ spec, calc = null, waveformFile = null, vinOverride = null, loadFrac = 1.0 } = {}) {
  const c = calc || calculatePowerDesign(spec);
  const topo = String(c.topology || spec?.topology || '').toLowerCase();
  if (topo === 'buck') return generateBuckNetlist(c, { waveformFile: waveformFile || 'buck_wave.dat', vinOverride, loadFrac });
  if (topo === 'boost') return generateBoostNetlist(c, { waveformFile: waveformFile || 'boost_wave.dat', vinOverride, loadFrac });
  if (topo === 'halfbridge' || topo === 'half-bridge') return generateHalfBridgeNetlist(c, { waveformFile: waveformFile || 'halfbridge_wave.dat', vinOverride, loadFrac });
  throw new Error(`Unsupported topology for NGSpice netlist generation: "${topo}" (supported: buck, boost, halfbridge)`);
}

function generateCornerSweepDecks({ spec, calc = null } = {}) {
  const c = calc || calculatePowerDesign(spec);
  const s = c.spec;
  const topo = String(c.topology || s.topology).toLowerCase();
  const vMin = topo === 'halfbridge' ? s.vbusMin : s.vinMin;
  const vNom = topo === 'halfbridge' ? s.vbusNom : s.vinNom;
  const vMax = topo === 'halfbridge' ? s.vbusMax : s.vinMax;

  const corners = [
    { cornerId: 'nom_full', vinOverride: vNom, loadFrac: 1.0 },
    { cornerId: 'min_full', vinOverride: vMin, loadFrac: 1.0 },
    { cornerId: 'max_full', vinOverride: vMax, loadFrac: 1.0 },
    { cornerId: 'nom_half', vinOverride: vNom, loadFrac: 0.5 },
  ];
  return corners.map((cn) => ({
    cornerId: cn.cornerId,
    ...generateSpiceDeck({
      spec: s,
      calc: c,
      waveformFile: `${topo}_${cn.cornerId}.dat`,
      vinOverride: cn.vinOverride,
      loadFrac: cn.loadFrac,
    }),
  }));
}

module.exports = {
  generateSpiceDeck,
  generateCornerSweepDecks,
};
