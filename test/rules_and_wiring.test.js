'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SchematicWireGraph } = require('../lib/schematic/wire-router');
const { buildPowerDrcRuleSpec, snapStandardPowerWidth, classifyNet } = require('../lib/pcb/rules');
const { buildDirectCandidates, isCleanAngle, routePowerBoard } = require('../lib/pcb/grid-router');
const { calculatePowerDesign } = require('../lib/calc');

test('SchematicWireGraph splits T-junctions cleanly and deduplicates overlapping segments', () => {
  const g = new SchematicWireGraph();
  // Horizontal power bus from x=100 to x=300 at y=600
  g.addPolyline([[100, 600], [300, 600]], 'VIN');
  // Branch dropping from x=200, y=600 down to y=450 -> must split horizontal bus into [100..200] & [200..300]!
  g.addPolyline([[200, 600], [200, 450]], 'VIN');
  // Duplicate segment should be ignored
  g.addPolyline([[200, 450], [200, 600]], 'VIN');

  const compiled = g.compile();
  assert.equal(compiled.segments.length, 3, 'Expected 2 split bus halves + 1 vertical branch');
  const flats = compiled.segments.map((s) => s.flat.join(',')).sort();
  assert.deepEqual(flats, ['100,600,200,600', '200,450,200,600', '200,600,300,600']);
});

test('PowerEDA DRC rule spec standardizes widths into clean IPC tiers and builds Net Classes', () => {
  assert.equal(snapStandardPowerWidth(22, 24), 24);
  assert.equal(snapStandardPowerWidth(34, 24), 40);
  assert.equal(snapStandardPowerWidth(58, 24), 60);
  assert.equal(classifyNet('AC_L'), 'PWR_AC');
  assert.equal(classifyNet('SW'), 'PWR_SW');
  assert.equal(classifyNet('FB'), 'SIG_FB');

  const calc2a = calculatePowerDesign({ topology: 'buck', vinNom: 12, vout: 5, iout: 2 });
  const spec2a = buildPowerDrcRuleSpec('buck', calc2a, ['VIN_RAW', 'VIN', 'SW', 'VOUT', 'FB', 'EN', 'BST', 'GND']);
  assert.equal(spec2a.standardizedWidthsMil.SW, 40);
  assert.equal(spec2a.standardizedWidthsMil.VOUT, 40);
  assert.equal(spec2a.standardizedWidthsMil.FB, 10);
  assert.equal(spec2a.standardizedWidthsMil.BST, 12);
  assert.ok(spec2a.clearancesMil.powerTrackToTrack >= 12);
  assert.ok(spec2a.clearancesMil.acTrackToTrack >= 20);
  assert.ok(spec2a.clearancesMil.swToFbMin >= 50);
  assert.ok(spec2a.netClasses.some((c) => c.name === 'PWR_MAIN'));
  assert.ok(spec2a.netClasses.some((c) => c.name === 'PWR_SW'));

  const calc3a = calculatePowerDesign({ topology: 'buck', vinNom: 12, vout: 5, iout: 3 });
  const spec3a = buildPowerDrcRuleSpec('buck', calc3a, ['VIN', 'SW', 'VOUT', 'GND']);
  assert.equal(spec3a.standardizedWidthsMil.SW, 60);
  assert.equal(spec3a.standardizedWidthsMil.VOUT, 60);
});

test('Direct geometric router produces clean 45-degree chamfered doglegs and respects mounting-hole keepouts', () => {
  const cands = buildDirectCandidates(100, 100, 300, 160);
  assert.ok(cands.length >= 3);
  for (const segs of cands) {
    for (let i = 0; i < segs.length - 1; i++) {
      assert.ok(isCleanAngle(segs[i][0], segs[i][1], segs[i + 1][0], segs[i + 1][1]));
    }
  }

  // Mounting hole placed directly between two VIN pads forces clean detour outside keepoutMil!
  const board = { x0: 0, y0: 0, width: 1000, height: 800 };
  const mh = [{ id: 'MH1', x: 500, y: 400, drillMil: 126, keepoutMil: 115 }];
  const pads = [
    { ref: 'J1', num: '1', net: 'VIN', x: 250, y: 400, layer: 12, pad: ['ELLIPSE', 80, 80] },
    { ref: 'C1', num: '2', net: 'VIN', x: 750, y: 400, layer: 1, pad: ['RECT', 60, 60, 0] },
  ];
  const res = routePowerBoard({
    board,
    pads,
    pcbConstraints: { minClearanceMil: 12, minTraceWidthMil: { VIN: 30 } },
    mountingHoles: mh,
  });
  assert.equal(res.failedConnections.length, 0);
  // Every routed segment must stay cleanly outside MH1 keepout (115 mil)
  for (const s of res.segments) {
    const midX = (s.x1 + s.x2) / 2, midY = (s.y1 + s.y2) / 2;
    assert.ok(Math.hypot(midX - 500, midY - 400) >= 100, 'Trace entered mounting hole keepout');
  }
});

test('Master V12 4-Layer Buck EVM plan generates inner planes, short FB cluster, test points, fiducials & power LED', () => {
  const { buildPowerPlacementPlan } = require('../lib/pcb/placer');
  const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
  const { auditPowerDesign } = require('../lib/audit/auditor');

  const calc = calculatePowerDesign({
    topology: 'buck', layers: 4, powerLed: true,
    vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 3.3, iout: 2.5, fswKHz: 400, vref: 0.596,
  });
  const bp = buildSchematicBlueprint(calc);
  assert.ok(bp.parts.some((p) => p.ref === 'LED1' && p.supplierId === 'C72043'));
  assert.ok(bp.parts.some((p) => p.ref === 'R4' && p.supplierId === 'C21190'));

  const plan = buildPowerPlacementPlan('buck', calc);
  assert.equal(plan.layers, 4);
  assert.equal(plan.fiducials.length, 3);
  assert.equal(plan.testPoints.length, 4);
  assert.ok(plan.innerPours.some((p) => p.layer === 15 && p.net === 'GND'));
  assert.ok(plan.innerPours.some((p) => p.layer === 16 && p.net === 'VIN'));
  assert.ok(plan.innerPours.some((p) => p.layer === 16 && p.net === 'VOUT'));
  // Verify R3 sits directly under U1.FB (< 320mil center distance) instead of far away on the right!
  const dU1R3 = Math.hypot(plan.placements.U1.x - plan.placements.R3.x, plan.placements.U1.y - plan.placements.R3.y);
  assert.ok(dU1R3 < 320, `R3 should sit tightly below U1.FB, got ${dU1R3.toFixed(1)}mil`);

  // Verify EMI-03 flags long high-Z FB trace and passes compact FB trace
  const repShort = auditPowerDesign({ spec: calc.spec, calc, pcbMetrics: { hasSolidBottomGndPour: true, bottomNonGndSegments: 0, fbTotalLenMil: 320 } });
  assert.equal(repShort.findings.find((f) => f.id === 'EMI-03').severity, 'PASS');
  const repLong = auditPowerDesign({ spec: calc.spec, calc, pcbMetrics: { hasSolidBottomGndPour: true, bottomNonGndSegments: 0, fbTotalLenMil: 950 } });
  assert.equal(repLong.findings.find((f) => f.id === 'EMI-03').severity, 'CRITICAL');
});
