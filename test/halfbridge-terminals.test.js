'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculatePowerDesign } = require('../lib/calc');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
const { formatEngineeringDisplayValue } = require('../lib/schematic/builder');
const { buildPowerPlacementPlan } = require('../lib/pcb/placer');
const { auditPowerDesign } = require('../lib/audit/auditor');
const spec = require('../examples/case6-halfbridge-80v-30a-eg2106/spec-t44001.json');
const calc = calculatePowerDesign(spec);
const blueprint = buildSchematicBlueprint(calc);
const plan = buildPowerPlacementPlan(calc.topology, calc);
const posts = { J1: 'VBUS', J5: 'PGND', J2: 'SW', J6: 'PGND' };

test('gate diodes show the actual Schottky part on the schematic', () => {
  for (const ref of ['D2', 'D3']) {
    const part = blueprint.parts.find(p => p.ref === ref);
    assert.match(formatEngineeringDisplayValue(part), /^B5819W 40V 1A$/);
  }
});

test('T44001 uses one post per pole with all four pins connected', () => {
  const { parts, connections } = blueprint;
  assert.equal(parts.find(p => p.ref === 'J3').supplierId, 'C22397851');
  assert.deepEqual(connections.filter(c => c[0] === 'J3').map(c => c.slice(1, 3)),
    [['1', 'VCC_12V'], ['2', 'GND']]);
  for (const [ref, net] of Object.entries(posts)) {
    assert.equal(parts.find(p => p.ref === ref).supplierId, 'C481447');
    assert.deepEqual(connections.filter(c => c[0] === ref).map(c => c.slice(1, 3)),
      ['1', '2', '3', '4'].map(n => [n, net]));
  }
  assert.ok(parts.every(p => plan.placements[p.ref]));
  assert.equal(new Set(parts.map(p => p.ref)).size, parts.length);
});

test('wire pads match each M4 post on the compact four-layer board', () => {
  assert.equal(plan.layers, 4);
  for (const axis of ['width', 'height']) {
    assert.equal(blueprint.boardOutlineMil[axis], plan.board[axis]);
    assert.ok(plan.board[axis] * 0.0254 < 100);
  }
  const wirePads = plan.testPoints.filter(p => p.drillMil);
  assert.equal(wirePads.length, 4);
  for (const [ref, net] of Object.entries(posts)) {
    const p = wirePads.find(w => w.id === 'W' + ref.slice(1));
    const terminal = plan.placements[ref];
    assert.equal(p.net, net);
    assert.equal(p.y, terminal.y);
    assert.ok(Math.abs(p.drillMil * 0.0254 - 3.2) < 0.001);
    assert.ok(p.diaMil > p.drillMil && p.autoRoute);
    assert.ok(p.x - p.diaMil / 2 > terminal.x + 165);
    assert.ok(p.x + p.diaMil / 2 < plan.board.width - 35);
  }
});

test('30 A design target does not silently pass a 40 A post against the 45 A calculation', () => {
  const check = parts => auditPowerDesign({ calc, parts }).findings.find(f => f.id === 'HB-03');
  assert.equal(check(blueprint.parts).severity, 'WARNING');
  assert.equal(check(blueprint.parts.filter(p => p.ref !== 'J6')).severity, 'CRITICAL');
});
