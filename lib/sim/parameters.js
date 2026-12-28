'use strict';

const { estimateMlccDcBiasFactor } = require('../calc/standard-values');

// Two explicit sources: a calculation for pre-layout estimates, or the parts
// recorded in a PowerEDA manifest. Never silently substitute a template value
// when the requested board lacks a rating.
function positive(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Missing or invalid simulation parameter: ${label}`);
  }
  return value;
}

function rating(parts, ref, key) {
  const matches = parts.filter(p => p.ref === ref);
  if (matches.length !== 1) throw new Error(`Expected one ${ref} in the PowerEDA manifest`);
  return positive(matches[0].ratings?.[key], `${ref}.${key}`);
}

function mlcc(parts, ref, voltage) {
  const nominal = rating(parts, ref, 'capUF');
  const ratedV = rating(parts, ref, 'voltageV');
  const { pkg, dielectric } = parts.find(p => p.ref === ref).ratings;
  if (!pkg || !dielectric) throw new Error(`Missing MLCC package or dielectric: ${ref}`);
  return nominal * estimateMlccDcBiasFactor(voltage, ratedV, pkg, dielectric);
}

function converterParameters(calc, parts) {
  const { inductor, inputCapacitor: cin, outputCapacitor: cout } = calc;
  const calculated = {
    fswHz: positive(calc.spec.fswKHz, 'fswKHz') * 1000,
    lUh: positive(inductor.lStdUH, 'inductor.lStdUH'),
    cOutUf: positive(cout.actualEffectiveUF, 'outputCapacitor.actualEffectiveUF'),
    cOutNominalUf: positive(cout.totalNominalUF, 'outputCapacitor.totalNominalUF'),
    cInUf: positive(cin.effectiveBulkUF, 'inputCapacitor.effectiveBulkUF'),
    dcrOhm: positive(inductor.estDcrOhm, 'inductor.estDcrOhm'),
    esrOhm: positive(cout.estEsrOhm, 'outputCapacitor.estEsrOhm'),
  };
  if (!parts) return { parameterSource: 'CALC', ...calculated };

  // Only the main-rail reservoir capacitors. Exclude HF bypass and post-LDO capacitors.
  const refs = calc.topology === 'buck' ? ['C4', 'C5'] : ['C3', 'C4'];
  const cOutUf = refs.reduce((sum, ref) => sum + mlcc(parts, ref, calc.spec.vout), 0);
  return {
    parameterSource: 'MANIFEST', calculated,
    fswHz: rating(parts, 'U1', 'fswKHz') * 1000,
    lUh: rating(parts, 'L1', 'inductanceUH'),
    dcrOhm: rating(parts, 'L1', 'dcrOhm'),
    cInUf: Number(mlcc(parts, 'C1', calc.spec.vinMax).toFixed(5)),
    cOutNominalUf: refs.reduce((sum, ref) => sum + rating(parts, ref, 'capUF'), 0),
    cOutUf: Number(cOutUf.toFixed(5)),
    // ESR remains the calculator's per-device estimate, scaled to the populated count.
    esrOhm: calculated.esrOhm * positive(cout.count, 'outputCapacitor.count') / refs.length,
    outputCapRefs: refs,
  };
}

function bridgeParameters(calc, parts) {
  const { spec: s, mosfet, snubber, busCapacitor: bus } = calc;
  const external = s.externalSense === true && s.shuntCount === 0;
  if (!Number.isSafeInteger(s.shuntCount)) throw new Error('Invalid shuntCount');
  const calculated = {
    rShuntOhm: external ? 0 : positive(s.shuntUnitMohm, 'shuntUnitMohm') / positive(s.shuntCount, 'shuntCount') / 1000,
    rdsOnOhm: positive(mosfet.rdsOnOhm, 'mosfet.rdsOnOhm'),
    vdsRatedV: positive(mosfet.vdsRatedV, 'mosfet.vdsRatedV'),
    ...(external ? { c3Nf: positive(bus.hfDecoupleNF, 'C3'), c10Nf: positive(bus.hfDecoupleNF, 'C10') } : {}),
    cBusUf: positive(bus.bulkCount * bus.bulkUnitUF, 'busCapacitor'),
    rSnubOhm: positive(snubber.rOhm, 'snubber.rOhm'),
    cSnubNf: positive(snubber.cNf, 'snubber.cNf'),
    rgOnOhm: positive(s.rgOnOhm, 'rgOnOhm'),
  };
  if (!parts) return { parameterSource: 'CALC', ...calculated };
  const shunts = parts.filter(p => /^RS\d+$/.test(p.ref));
  if (external && (shunts.length || !['J7','J8'].every(ref => parts.some(p => p.ref === ref && p.supplierId === 'C475108')))) throw new Error('Invalid external sensor ports');
  if (!external && !shunts.length) throw new Error('Missing shunts in the PowerEDA manifest');
  const conductance = shunts.reduce((g, p) => g + 1 / rating(parts, p.ref, 'ohms'), 0);
  const rdsOnOhm = rating(parts, 'Q1', 'rdsOnOhm');
  const rgOnOhm = rating(parts, 'R2', 'ohms');
  if (rdsOnOhm !== rating(parts, 'Q2', 'rdsOnOhm') || rgOnOhm !== rating(parts, 'R3', 'ohms')) {
    throw new Error('The half-bridge model requires matched Q1/Q2 and R2/R3');
  }
  return {
    parameterSource: 'MANIFEST', calculated, rdsOnOhm, rgOnOhm,
    vdsRatedV: Math.min(rating(parts, 'Q1', 'vdsMaxV'), rating(parts, 'Q2', 'vdsMaxV')),
    rShuntOhm: external ? 0 : 1 / conductance,
    ...(external ? { c3Nf: rating(parts, 'C3', 'capUF') * 1000, c10Nf: rating(parts, 'C10', 'capUF') * 1000 } : {}),
    cBusUf: rating(parts, 'C1', 'capUF') + rating(parts, 'C2', 'capUF'),
    rSnubOhm: rating(parts, 'R7', 'ohms'),
    cSnubNf: rating(parts, 'C8', 'capUF') * 1000,
  };
}

module.exports = { converterParameters, bridgeParameters, positive };
