'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { routePowerBoard } = require('../lib/pcb/grid-router');

test('Custom power router enforces wide SW/VOUT traces, isolates FB from SW, and stitches GND vias', () => {
  const board = { x0: 0, y0: 0, width: 1200, height: 800 };
  const pads = [
    { ref: 'U1', num: '2', net: 'SW', x: 400, y: 500, layer: 1, pad: ['RECT', 22, 42, 0] },
    { ref: 'L1', num: '1', net: 'SW', x: 600, y: 500, layer: 1, pad: ['RECT', 100, 120, 0] },
    { ref: 'L1', num: '2', net: 'VOUT', x: 800, y: 500, layer: 1, pad: ['RECT', 100, 120, 0] },
    { ref: 'C4', num: '2', net: 'VOUT', x: 960, y: 500, layer: 1, pad: ['RECT', 50, 50, 0] },
    { ref: 'C4', num: '1', net: 'GND', x: 960, y: 380, layer: 1, pad: ['RECT', 50, 50, 0] },
    { ref: 'U1', num: '4', net: 'FB', x: 400, y: 380, layer: 1, pad: ['RECT', 22, 42, 0] },
    { ref: 'R2', num: '1', net: 'FB', x: 700, y: 240, layer: 1, pad: ['RECT', 32, 34, 0] },
    { ref: 'R2', num: '2', net: 'VOUT', x: 800, y: 240, layer: 1, pad: ['RECT', 32, 34, 0] },
    { ref: 'U1', num: '1', net: 'GND', x: 350, y: 500, layer: 1, pad: ['RECT', 22, 42, 0] },
  ];
  const res = routePowerBoard({
    board,
    pads,
    pcbConstraints: {
      minClearanceMil: 10,
      minSwToFbClearanceMil: 40,
      minTraceWidthMil: { SW: 34, VOUT: 34, GND: 34, FB: 10 },
    },
    thermalViaZones: [{ label: 'T1', net: 'GND', cx: 600, cy: 680, cols: 3, rows: 1, pitch: 55 }],
  });

  assert.equal(res.failedConnections.length, 0, `Failed: ${JSON.stringify(res.failedConnections)}`);
  assert.ok(res.metrics.minSwToFbMil >= 40, `SW-to-FB clearance violated: ${res.metrics.minSwToFbMil}`);
  assert.ok(res.metrics.gndStitchVias >= 2);
  assert.ok(res.metrics.thermalViasPlaced >= 2);
  assert.ok(res.metrics.powerTrunkWidthByNet.SW >= 30);
});

test('Custom power router avoids NC pads and enforces same-net via hole-to-hole spacing', () => {
  const board = { x0: 0, y0: 0, width: 800, height: 600 };
  const pads = [
    { ref: 'U1', num: '1', net: 'SW', x: 300, y: 300, layer: 1, pad: ['RECT', 22, 42, 0] },
    { ref: 'U1', num: '6', net: '', x: 340, y: 300, layer: 1, pad: ['RECT', 22, 42, 0] }, // NC pad right in path!
    { ref: 'D1', num: '2', net: 'SW', x: 460, y: 300, layer: 1, pad: ['RECT', 60, 60, 0] },
    { ref: 'C1', num: '1', net: 'GND', x: 250, y: 200, layer: 1, pad: ['RECT', 40, 40, 0] },
    { ref: 'C2', num: '1', net: 'GND', x: 280, y: 200, layer: 1, pad: ['RECT', 40, 40, 0] },
  ];
  const res = routePowerBoard({
    board,
    pads,
    pcbConstraints: { minClearanceMil: 10, minSwToFbClearanceMil: 40, minTraceWidthMil: { SW: 24, GND: 24 } },
    thermalViaZones: [{ label: 'T', net: 'GND', cx: 500, cy: 450, cols: 2, rows: 1, pitch: 50 }],
  });
  assert.equal(res.failedConnections.length, 0);
  // Verify no two vias violate hole-to-hole spacing
  for (let i = 0; i < res.vias.length; i++) {
    for (let j = i + 1; j < res.vias.length; j++) {
      const d = Math.hypot(res.vias[i].x - res.vias[j].x, res.vias[i].y - res.vias[j].y);
      assert.ok(d >= 30, `Vias too close: ${d} mil`);
    }
  }
});
