'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePowerDesign, renderCalculationMarkdown } = require('../lib/calc');
const { solveFeedbackDivider, calcTraceWidth, estimateMlccDcBiasFactor } = require('../lib/calc/standard-values');

test('E96 feedback divider solves 5.0V from 0.596V Vref within 0.5%', () => {
  const fb = solveFeedbackDivider(5.0, 0.596, { series: 'E96' });
  assert.ok(Math.abs(fb.errorPct) < 0.5, `errorPct too large: ${fb.errorPct}`);
  assert.ok(fb.rTopOhms > fb.rBotOhms);
});

test('MLCC DC-Bias factor decreases for smaller packages and higher voltage ratio', () => {
  const f0805 = estimateMlccDcBiasFactor(12, 25, '0805', 'X5R');
  const f0402 = estimateMlccDcBiasFactor(12, 25, '0402', 'X5R');
  assert.ok(f0805 > f0402);
  assert.ok(f0402 >= 0.2 && f0805 < 1.0);
});

test('IPC-2152 trace width scales up monotonically with current', () => {
  const w1 = calcTraceWidth(1.0);
  const w3 = calcTraceWidth(3.0);
  assert.ok(w3.widthMil > w1.widthMil);
  assert.equal(w3.recommendPour, true);
});

test('Case 1: 12V->5V/2A Buck calculates sane inductor, ripple, protection and PCB constraints', () => {
  const r = calculatePowerDesign({
    topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596,
  });
  assert.equal(r.topology, 'buck');
  assert.ok(r.inductor.lStdUH >= 10 && r.inductor.lStdUH <= 22);
  assert.ok(r.inductor.iSatMinA >= 3.0);
  assert.ok(r.outputCapacitor.estRippleTotalMv < 50);
  assert.equal(r.pcbConstraints.noAutoRouting, true);
  assert.equal(r.pcbConstraints.solidBottomGndPlane, true);
  assert.ok(r.pcbConstraints.minSwToFbClearanceMil >= 40);
  assert.ok(renderCalculationMarkdown(r).includes('PowerEDA 工程计算书'));
});

test('Case 2: 5V->12V/0.5A Boost computes RHPZ, Schottky ratings and Boost hot loop', () => {
  const r = calculatePowerDesign({
    topology: 'boost', vinMin: 4.5, vinNom: 5, vinMax: 5.5, vout: 12, iout: 0.5, fswKHz: 1200, vref: 0.6,
  });
  assert.equal(r.topology, 'boost');
  assert.ok(r.operatingPoint.dutyMax > 0.55 && r.operatingPoint.dutyMax < 0.8);
  assert.ok(r.operatingPoint.fRhpzKHz > 10);
  assert.ok(r.diode.vReverseMinV >= 18);
  assert.ok(r.inductor.iSatMinA >= 2.0);
  assert.deepEqual(r.pcbConstraints.hotLoopNets, ['SW', 'VOUT', 'GND']);
});

test('Case 3: AC 9V -> DC 5V/0.5A Rectifier + LDO validates bridge, bulk cap, ripple and LDO thermal', () => {
  const r = calculatePowerDesign({
    topology: 'rectifier', vacRmsMin: 8.2, vacRmsNom: 9, vacRmsMax: 9.9, lineFreqHz: 50, iout: 0.5, regulatedVout: 5.0,
  });
  assert.equal(r.topology, 'rectifier');
  assert.ok(r.dcBus.vdcPeakNom > 10 && r.dcBus.vdcPeakNom < 12);
  assert.ok(r.bulkCapacitor.stdUF >= 4700 || r.bulkCapacitor.stdUF >= 3300);
  assert.ok(r.bulkCapacitor.voltageRatedMinV >= 25);
  assert.ok(r.postRegulator && r.postRegulator.topology === 'ldo');
  assert.ok(r.postRegulator.operatingPoint.dropoutMarginV > 1.0);
});
