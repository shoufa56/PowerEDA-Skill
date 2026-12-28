'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePowerDesign } = require('../lib/calc');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
const { buildPowerPlacementPlan } = require('../lib/pcb/placer');
const { classifyNet } = require('../lib/pcb/rules');
const spec = require('../examples/case6-halfbridge-80v-30a-eg2106/spec-external.json');
const calc = calculatePowerDesign(spec);
const { parts, connections } = buildSchematicBlueprint(calc);
const plan = buildPowerPlacementPlan('halfbridge', calc);
test('external sense breaks input positive and output SW without disrupting gate references', () => {
  assert.equal(calc.spec.iout, 5);
  assert.equal(calc.currentSense.shuntCount, 0);
  assert.ok(!parts.some(p => /^RS|^R14$|^C9$/.test(p.ref)));
  assert.equal(connections.find(c => c[0] === 'J4' && c[1] === '3')[3], 'NC');
  assert.equal(connections.find(c => c[0] === 'Q2' && c[1] === 'S|SOURCE|3')[2], 'PGND');
  assert.equal(connections.find(c => c[0] === 'U1' && c[1] === 'VS|HS|6')[2], 'SW');
  for (const [port,post,wire,from,to] of [['J7','J2','W2','SW','OUT_SW'],['J8','J1','W1','VBUS','IN_RAW']]) {
    assert.equal(parts.find(p => p.ref === port).supplierId, 'C475108');
    assert.deepEqual(connections.filter(c => c[0] === port).map(c => c[2]), [from,to]);
    assert.deepEqual(connections.filter(c => c[2] === to).map(c => c[0]), [post,post,post,post,port]);
    assert.equal(plan.testPoints.find(t => t.id === wire).net, to);
    assert.ok(!plan.planeNets.includes(to));
    assert.equal(classifyNet(to,'halfbridge'),'PWR_HV');
  }
});

test('external links are independent zero-volt current probes, Q2 returns directly', () => {
  const { lcedaDeck } = require('../lib/sim/netlist-generator').generateSpiceDeck({ spec, calc, parts });
  for (const line of ['C3 vbus_node 0 100n', 'C10 vbus_node 0 100n', 'C_BUS vbus_node cbus_esr 940u',
    'V_J8 vbus_src after_j8 0', 'R_BUS_WIRE after_j8 vbus 0.01',
    'V_J7 sw out_sw 0', 'L_LOAD out_sw load_mid', 'V_SOURCE_RETURN q2_s 0 0']) {
    assert.ok(lcedaDeck.includes(line), line);
  }
  assert.doesNotMatch(lcedaDeck, /^R_SHUNT/m);
  const row = plan.thermalViaZones.find(z => z.net === 'VBUS');
  const limit = Math.max(...plan.innerPours.filter(p => p.net === 'VBUS').map(p => p.x1));
  assert.ok(row.cx + (row.cols - 1) * row.pitch / 2 + row.dia / 2 < limit);
});

test('BXW pair uses the 10 kHz ripple coefficient only for modeled switching ripple', () => {
  const { runComponentStressChecks } = require('../lib/safety/component-stress');
  const bulk = parts.filter(p => p.pcbZone === 'bus_bulk');
  assert.deepEqual(bulk.map(p => p.supplierId), ['C5113108', 'C5113108']);
  assert.equal(calc.busCapacitor.bulkUnitUF * calc.busCapacitor.bulkCount, 940);
  const check = (fswKHz, safetyProfile = {}) => runComponentStressChecks({
    calc, spec: { ...calc.spec, fswKHz }, parts, safetyProfile,
  }).findings.find(f => f.id === 'STRESS-03');
  assert.equal(check(25).status, 'PASS');
  assert.equal(check(1).status, 'CRITICAL');
  assert.equal(check(25, { busRippleCurrentA: 2.5 }).status, 'CRITICAL');
});
