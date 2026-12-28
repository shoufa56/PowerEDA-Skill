'use strict';

// One self-contained circuit for both the LCEDA extension and the bundled solver.
// The native executable additionally needs a .control block for file I/O.

const { positive, converterParameters, bridgeParameters } = require('./parameters');
const crypto = require('crypto');
const { calculatePowerDesign } = require('../calc');
const { MODEL_LIBRARY_VERSION, SPICE_MODELS } = require('./model-library');

function sha256Text(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
}

function compileDeck(lines, signals, waveformFile) {
  const tranIdx = lines.findIndex((l) => /^\.tran\b/i.test(l.trim()));
  const lcedaLines = tranIdx >= 0
    ? [...lines.slice(0, tranIdx), `.save ${signals.join(' ')}`, ...lines.slice(tranIdx)]
    : [...lines, `.save ${signals.join(' ')}`];
  const lcedaDeck = [...lcedaLines, '.end', ''].join('\n');
  const deck = [...lines, '.control', 'run', 'set wr_vecnames', 'set wr_singlescale', 'set numdgt=15',
    `wrdata ${waveformFile} ${signals.join(' ')}`, 'quit', '.endc', '.end', ''].join('\n');
  return { deck, netlistSha256: sha256Text(deck), signals, lcedaDeck, lcedaSha256: sha256Text(lcedaDeck) };
}

function generateBuckNetlist(calc, {
  waveformFile = 'buck_wave.dat',
  parts,
  vinOverride = null,
  loadFrac = 1.0,
  simCycles = 120,
} = {}) {
  const s = calc.spec;
  const vin = positive(vinOverride ?? s.vinNom, 'vin');
  const voutTarget = positive(s.vout, 'vout');
  const ioutNom = s.iout * loadFrac;
  const rLoad = Number((voutTarget / ioutNom).toPrecision(9));
  const params = converterParameters(calc, parts);
  const { fswHz, lUh, dcrOhm, cOutUf, esrOhm, cInUf } = params;
  const periodS = 1 / fswHz;
  const duty = voutTarget / vin;
  // PULSE specifies the flat top. The two half-edges also contribute to on time.
  const tOnS = positive(periodS * duty - 15e-9, 'Buck PWM high time');
  positive(periodS * (1 - duty) - 15e-9, 'Buck PWM low time');
  // Allow the precharged LC filter to settle, then export the last 32 cycles.
  const cycles = Math.max(simCycles, Math.ceil(1.5e-3 * fswHz));
  const tStopS = cycles * periodS;
  const tStepS = periodS / 40;
  const tStartSaveS = (cycles - 32) * periodS;

  const usedModels = [SPICE_MODELS.SW_POWER_IDEAL, SPICE_MODELS.DIODE_SS34];
  const lines = [
    `* PowerEDA NGSpice Deck — Buck (${vin}V -> ${voutTarget}V / ${ioutNom.toFixed(2)}A, fsw=${(fswHz / 1e3).toFixed(0)}kHz)`,
    `* ModelLibrary: ${MODEL_LIBRARY_VERSION} (Open-loop duty-cycle behavioral power stage)`,
    '',
    `V_IN vin 0 DC ${vin}`,
    'R_IN_SRC vin vin_bus 0.02',
    `C_IN vin_bus 0 ${cInUf}u IC=${vin}`,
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
  ];
  const signals = 'v(vout) v(sw) i(L1) v(vin_bus)'.split(' ');
  return {
    topology: 'buck',
    operatingPoint: { vin, voutTarget, ioutNom, rLoad, duty: Number(duty.toFixed(6)), ...params },
    simWindow: { tStartSaveS, tStopS, tStepS },
    waveformFile,
    waveformColumns: ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin'],
    usedModels: usedModels.map((m) => ({ modelId: m.modelId, partNumber: m.partNumber, source: m.source, version: m.version, evidenceType: m.evidenceType, note: m.note })),
    ...compileDeck(lines, signals, waveformFile),
  };
}

function generateBoostNetlist(calc, {
  waveformFile = 'boost_wave.dat',
  parts,
  vinOverride = null,
  loadFrac = 1.0,
  simCycles = 180,
} = {}) {
  const s = calc.spec;
  const vin = positive(vinOverride ?? s.vinNom, 'vin');
  const voutTarget = positive(s.vout, 'vout');
  const ioutNom = s.iout * loadFrac;
  const rLoad = Number((voutTarget / ioutNom).toPrecision(9));
  const params = converterParameters(calc, parts);
  const { fswHz, lUh, dcrOhm, cOutUf, esrOhm, cInUf } = params;
  const periodS = 1 / fswHz;
  const duty = 1 - vin / (voutTarget + positive(s.vd, 'vd'));
  const tOnS = positive(periodS * duty - 8e-9, 'Boost PWM high time');
  positive(periodS * (1 - duty) - 8e-9, 'Boost PWM low time');
  // Allow the precharged LC filter to settle, then export the last 32 cycles.
  const cycles = Math.max(simCycles, Math.ceil(1.5e-3 * fswHz));
  const tStopS = cycles * periodS;
  const tStepS = periodS / 40;
  const tStartSaveS = (cycles - 32) * periodS;

  const usedModels = [SPICE_MODELS.SW_POWER_IDEAL, SPICE_MODELS.DIODE_SS34];
  const lines = [
    `* PowerEDA NGSpice Deck — Boost (${vin}V -> ${voutTarget}V / ${ioutNom.toFixed(2)}A, fsw=${(fswHz / 1e3).toFixed(0)}kHz)`,
    `* ModelLibrary: ${MODEL_LIBRARY_VERSION}`,
    '',
    `V_IN vin 0 DC ${vin}`,
    'R_IN_SRC vin vin_bus 0.02',
    `C_IN vin_bus 0 ${cInUf}u IC=${vin}`,
    `L1 vin_bus l_mid ${lUh}u IC=${(ioutNom / (1 - duty)).toFixed(3)}`,
    `R_DCR l_mid sw ${dcrOhm}`,
    `V_PWM g_sw 0 PULSE(0 5 0 8n 8n ${(tOnS * 1e9).toFixed(2)}n ${(periodS * 1e9).toFixed(2)}n)`,
    '* Two-state behavioral low-side switch + 2nH engineering estimate for SOT-23-6 source/GND loop inductance',
    'S_SW sw sw_s g_sw 0 SW_PWR',
    'L_SW_PKG sw_s 0 2n',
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
  ];
  const signals = 'v(vout) v(sw) i(L1) v(vin_bus)'.split(' ');
  return {
    topology: 'boost',
    operatingPoint: { vin, voutTarget, ioutNom, rLoad, duty: Number(duty.toFixed(6)), ...params },
    simWindow: { tStartSaveS, tStopS, tStepS },
    waveformFile,
    waveformColumns: ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin'],
    usedModels: usedModels.map((m) => ({ modelId: m.modelId, partNumber: m.partNumber, source: m.source, version: m.version, evidenceType: m.evidenceType, note: m.note })),
    ...compileDeck(lines, signals, waveformFile),
  };
}

function generateHalfBridgeNetlist(calc, {
  waveformFile = 'halfbridge_wave.dat',
  parts,
  vinOverride = null,
  loadFrac = 1.0,
  simCycles = 15,
} = {}) {
  const s = calc.spec;
  const vbus = positive(vinOverride ?? s.vbusNom, 'vbus');
  const ioutNom = s.iout * loadFrac;
  const vcc = positive(s.vccDrive, 'vccDrive');
  const fswHz = s.fswKHz * 1000;
  const periodS = 1 / fswHz;
  const deadTimeS = positive(s.deadTimeMinNs, 'deadTimeMinNs') * 1e-9;
  const halfT = periodS / 2;
  const pulseW = positive(halfT - deadTimeS - 30e-9, 'half-bridge pulse width after dead time');
  const lsDelay = halfT;
  const params = bridgeParameters(calc, parts);
  const { rShuntOhm, rgOnOhm, cBusUf, rSnubOhm, cSnubNf, rdsOnOhm } = params;
  const rLoad = Number(((vbus * 0.5) / ioutNom).toFixed(4));
  const lLoadUh = 200; // Representative inductive motor/phase load
  const tStopS = periodS * simCycles;
  const tStepS = periodS / 200;
  const tStartSaveS = tStopS * 0.6;

  const usedModels = [SPICE_MODELS.MOSFET_SW_150V_100A, SPICE_MODELS.DIODE_MOS_BODY_150V];
  const lines = [
    `* PowerEDA NGSpice Deck — Half-Bridge (Vbus=${vbus}V, Iout=${ioutNom.toFixed(1)}A, fsw=${(fswHz / 1e3).toFixed(1)}kHz, deadtime=${(deadTimeS * 1e9).toFixed(0)}ns)`,
    `* ModelLibrary: ${MODEL_LIBRARY_VERSION}`,
    '',
    `V_BUS vbus_src 0 DC ${vbus}`,
    ...(s.externalSense ? ['V_J8 vbus_src after_j8 0', 'R_BUS_WIRE after_j8 vbus 0.01'] : ['R_BUS_WIRE vbus_src vbus 0.01']),
    'L_BUS_PAR vbus vbus_node 15n',
    ...(s.externalSense ? [
      '* Ideal nominal local bypass; no MLCC bias derating or package ESL',
      `C3 vbus_node 0 ${params.c3Nf}n IC=${vbus}`,
      `C10 vbus_node 0 ${params.c10Nf}n IC=${vbus}`,
    ] : []),
    `C_BUS vbus_node cbus_esr ${cBusUf}u IC=${vbus}`,
    'R_CBUS_ESR cbus_esr 0 0.025',
    '',
    `* Complementary non-overlapping Gate Drives (explicit dead-time = ${(deadTimeS * 1e9).toFixed(0)}ns)`,
    `V_HO ho_drv sw PULSE(0 ${vcc} 0 30n 30n ${(pulseW * 1e6).toFixed(3)}u ${(periodS * 1e6).toFixed(3)}u)`,
    `V_LO lo_drv q2_s PULSE(0 ${vcc} ${(lsDelay * 1e6).toFixed(3)}u 30n 30n ${(pulseW * 1e6).toFixed(3)}u ${(periodS * 1e6).toFixed(3)}u)`,
    `R_G1 ho_drv q1_g ${rgOnOhm}`,
    `R_G2 lo_drv q2_g ${rgOnOhm}`,
    '',
    '* Half-Bridge Power MOSFETs Q1/Q2 + Equivalent Shunt + RC Snubber',
    'X_Q1 vbus_node q1_g sw MOS_150V',
    'X_Q2 sw q2_g q2_s MOS_150V',
    rShuntOhm === 0 ? 'V_SOURCE_RETURN q2_s 0 0 ; J7 and J8 individually linked, no shunt' : `R_SHUNT q2_s 0 ${rShuntOhm}`,
    `R_SNUB sw snub_mid ${rSnubOhm}`,
    `C_SNUB snub_mid 0 ${cSnubNf}n`,
    '',
    '* Inductive phase load',
    ...(s.externalSense ? ['V_J7 sw out_sw 0'] : []),
    `L_LOAD ${s.externalSense ? 'out_sw' : 'sw'} load_mid ${lLoadUh}u IC=${ioutNom}`,
    `R_LOAD load_mid 0 ${rLoad}`,
    '',
    SPICE_MODELS.DIODE_MOS_BODY_150V.buildDeck(),
    SPICE_MODELS.MOSFET_SW_150V_100A.buildDeck({ rdsOnOhm }),
    '',
    // A 1 Tohm numerical DC reference stabilizes the ideal external current probes.
    '.options reltol=1e-3 abstol=1e-8 vntol=1e-4 method=gear' + (s.externalSense ? ' rshunt=1e12' : ''),
    `.tran ${(tStepS * 1e9).toFixed(1)}n ${(tStopS * 1e6).toFixed(1)}u ${(tStartSaveS * 1e6).toFixed(1)}u ${(tStepS * 1e9).toFixed(1)}n uic`,
  ];
  const signals = 'v(sw) v(vbus_node) v(q1_g) v(q2_g) v(q2_s) i(L_LOAD) i(V_BUS)'.split(' ');
  return {
    topology: 'halfbridge',
    operatingPoint: { vbus, ioutNom, vcc, fswHz, deadTimeNs: Number((deadTimeS * 1e9).toFixed(0)), ...params, rLoad, lLoadUh },
    simWindow: { tStartSaveS, tStopS, tStepS },
    waveformFile,
    waveformColumns: ['time', 'v_sw', 'v_vbus', 'v_q1g', 'v_q2g', 'v_q2s', 'i_load', 'i_vbus'],
    usedModels: usedModels.map((m) => ({ modelId: m.modelId, partNumber: m.partNumber, source: m.source, version: m.version, evidenceType: m.evidenceType, note: m.note })),
    ...compileDeck(lines, signals, waveformFile),
  };
}

/**
 * Generate a primary NGSpice deck (plus optional Vin/Load corner sweep decks) from a PowerEDA spec/calc.
 */
function generateSpiceDeck({ spec, calc = null, waveformFile = null, vinOverride = null, loadFrac = 1.0, parts = null } = {}) {
  const c = calc || calculatePowerDesign(spec);
  const topo = String(c.topology || spec?.topology || '').toLowerCase();
  if (!['buck', 'boost', 'halfbridge', 'half-bridge'].includes(topo)) {
    throw new Error(`Unsupported topology for NGSpice netlist generation: "${topo}" (supported: buck, boost, halfbridge)`);
  }
  if (waveformFile != null && !/^[\w-]+\.dat$/i.test(waveformFile)) throw new Error('Invalid waveform filename');
  positive(loadFrac, 'loadFrac');
  if (vinOverride != null) positive(vinOverride, 'vinOverride');
  positive(c.spec.fswKHz, 'fswKHz');
  positive(c.spec.iout, 'iout');
  if (topo === 'buck' || topo === 'boost') {
    positive(c.spec.vRippleMaxMv, 'vRippleMaxMv');
    positive(c.spec.icAbsMaxV, 'icAbsMaxV');
  } else {
    positive(c.spec.vbusMax, 'vbusMax');
    positive(c.spec.vbusMin, 'vbusMin');
  }
  if (topo === 'buck') return generateBuckNetlist(c, { waveformFile: waveformFile || 'buck_wave.dat', vinOverride, loadFrac, parts });
  if (topo === 'boost') return generateBoostNetlist(c, { waveformFile: waveformFile || 'boost_wave.dat', vinOverride, loadFrac, parts });
  return generateHalfBridgeNetlist(c, { waveformFile: waveformFile || 'halfbridge_wave.dat', vinOverride, loadFrac, parts });
}

function generateCornerSweepDecks({ spec, calc = null, parts = null } = {}) {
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
      parts,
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
