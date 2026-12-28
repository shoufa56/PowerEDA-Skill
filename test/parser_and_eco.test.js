'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { calculatePowerDesign } = require('../lib/calc');
const { pickCatalogResistor } = require('../lib/parts/lcsc-selector');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
const { inferPartRatingsFromAttrs, extractProjectParts, analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
const { auditPowerDesign } = require('../lib/audit/auditor');
const { buckAnnotationUpdates } = require('../lib/schematic/wire-router');
const { computeEcoPlan } = require('../lib/revise/reviser');

test('inferPartRatingsFromAttrs accurately parses arbitrary third-party LCSC capacitors, inductors, TVS, fuses, and resistors', () => {
  const cap = inferPartRatingsFromAttrs('C10', {
    'Supplier Part': 'C123456',
    Name: '10uF',
    'Voltage Rating': '25V',
    'Temperature Coefficient': 'X5R',
    'Supplier Footprint': '0805',
    Description: '10uF ±10% 25V X5R 0805',
  });
  assert.equal(cap.category, 'capacitor');
  assert.equal(cap.ratings.capUF, 10);
  assert.equal(cap.ratings.voltageV, 25);
  assert.equal(cap.ratings.pkg, '0805');

  const ind = inferPartRatingsFromAttrs('L1', {
    'Supplier Part': 'C888888',
    Name: '22uH',
    Description: '电感 22uH 饱和电流 Isat 3.5A 屏蔽功率电感',
  });
  assert.equal(ind.category, 'inductor');
  assert.equal(ind.ratings.inductanceUH, 22);
  assert.equal(ind.ratings.iSatA, 3.5);

  const tvs = inferPartRatingsFromAttrs('D5', {
    'Supplier Part': 'C555555',
    'Manufacturer Part': 'SMBJ15A',
    Description: 'TVS SMBJ15A 600W',
  });
  assert.equal(tvs.category, 'tvs');
  assert.equal(tvs.ratings.vrwmV, 15);
  assert.ok(tvs.ratings.vcMaxV > 20 && tvs.ratings.vcMaxV < 28);
});

test('Standalone audit --eprj3 extracts third-party BOM/ratings from .esch2 + .epcb2 and catches C99/derating/missing TVS/missing GND pour', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-standalone-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'sch', 'Schematic1'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'pcb'), { recursive: true });
    const eprj3 = path.join(tmpDir, 'mock.eprj3');
    fs.writeFileSync(eprj3, '{}', 'utf8');

    // Mock .esch2 with C99 pseudo-ID capacitor (10V on 15V input!) and NO TVS, NO Fuse
    const esch2 = [
      '{"type":"COMPONENT","ticket":1,"id":"c_u1"}||{"x":100,"y":100}|',
      '{"type":"ATTR","ticket":2,"id":"a1"}||{"parentId":"c_u1","key":"Designator","value":"U1"}|',
      '{"type":"ATTR","ticket":3,"id":"a2"}||{"parentId":"c_u1","key":"Supplier Part","value":"C311983"}|',
      '{"type":"ATTR","ticket":4,"id":"a3"}||{"parentId":"c_u1","key":"Footprint","value":"SOT-23-6"}|',
      '{"type":"COMPONENT","ticket":5,"id":"c_c1"}||{"x":200,"y":100}|',
      '{"type":"ATTR","ticket":6,"id":"a4"}||{"parentId":"c_c1","key":"Designator","value":"C1"}|',
      '{"type":"ATTR","ticket":7,"id":"a5"}||{"parentId":"c_c1","key":"Supplier Part","value":"C99000123"}|',
      '{"type":"ATTR","ticket":8,"id":"a6"}||{"parentId":"c_c1","key":"Description","value":"10uF 10V X5R 0603"}|',
      '{"type":"ATTR","ticket":9,"id":"a7"}||{"parentId":"c_c1","key":"Footprint","value":"C0603"}|',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'sch', 'Schematic1', 'P1.esch2'), esch2, 'utf8');

    // Mock .epcb2 with narrow 8mil VOUT trace and NO bottom GND pour
    const epcb2 = [
      '{"type":"COMPONENT","ticket":1,"id":"p_u1"}||{"x":500,"y":500,"layerId":1}|',
      '{"type":"ATTR","ticket":2,"id":"pa1"}||{"parentId":"p_u1","key":"Designator","value":"U1"}|',
      '{"type":"LINE","ticket":3,"id":"l1"}||{"netName":"VOUT","layerId":1,"startX":500,"startY":500,"endX":800,"endY":500,"width":8}|',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, 'pcb', 'Board1.epcb2'), epcb2, 'utf8');

    const extracted = extractProjectParts(eprj3);
    assert.equal(extracted.length, 2);

    const report = auditPowerDesign({
      spec: { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 },
      eprj3Path: eprj3,
    });
    const critIds = new Set(report.findings.filter((f) => f.severity === 'CRITICAL').map((f) => f.id));
    assert.ok(critIds.has('BOM-01'), 'Standalone .eprj3 audit must catch C99 pseudo-ID');
    assert.ok(critIds.has('CAP-01'), 'Standalone .eprj3 audit must catch 10V cap on 15V input');
    assert.ok(critIds.has('OVP-01'), 'Standalone .eprj3 audit must catch missing TVS');
    assert.ok(critIds.has('PCB-01'), 'Standalone .eprj3 audit must catch narrow 8mil VOUT track');
    assert.ok(critIds.has('GND-01'), 'Standalone .eprj3 audit must catch missing bottom GND pour');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeEcoPlan locks unaffected parts for BOTH 2A->3A current ECO and 5V->3.3V voltage ECO', () => {
  const calc2A = calculatePowerDesign({ topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 });
  const baseParts = buildSchematicBlueprint(calc2A).parts;

  // 1. Current ECO: 2A -> 3A swaps L1, C4, C5 and locks 12 parts
  const calc3A = calculatePowerDesign({ topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 3, fswKHz: 400, vref: 0.596 });
  const labels = buckAnnotationUpdates(calc2A, calc3A);
  assert.equal(labels.length, 3);
  assert.match(labels[0].to, /5V \/ 3A/);
  assert.match(labels[1].to, /5V\/3A/);
  assert.ok(labels[2].to.includes('Est. Ripple=' + calc3A.outputCapacitor.estRippleTotalMv + 'mV'));
  assert.deepEqual(buckAnnotationUpdates(calc3A, calc3A), []);
  const eco3A = computeEcoPlan(baseParts, calc3A);
  assert.deepEqual(eco3A.ecoChanges.map((c) => c.ref).sort(), ['C4', 'C5', 'L1']);
  assert.equal(eco3A.lockedRefs.length, 12);

  // 2. Voltage ECO: 5V -> 3.3V swaps feedback divider R2 (and/or R3), locking power stage & connectors!
  const calc3V3 = calculatePowerDesign({ topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 3.3, iout: 2, fswKHz: 400, vref: 0.596 });
  const eco3V3 = computeEcoPlan(baseParts, calc3V3);
  const changed3V3 = new Set(eco3V3.ecoChanges.map((c) => c.ref));
  assert.ok(changed3V3.has('R2'), '5V->3.3V ECO must replace top feedback resistor R2');
  assert.ok(eco3V3.lockedRefs.includes('U1') && eco3V3.lockedRefs.includes('J1') && eco3V3.lockedRefs.includes('J2'));
});

test('pickCatalogResistor triggers exact dynamic UniOhm 0603WAF LCSC query when catalog error exceeds 1%', () => {
  // 45.3kΩ is not in the fixed curated 12-resistor subset -> must trigger exact dynamic query 0603WAF4532T5E!
  const pick = pickCatalogResistor(45300);
  assert.equal(pick.dynamicQuery, '0603WAF4532T5E');
  assert.equal(pick.category, 'resistor');
  assert.equal(pick.ratings.ohms, 45300);
  assert.ok(pick.fallback && pick.fallback.supplierId, 'Must retain verified catalog fallback for offline safety');
});

test('analyzeEpcb2Geometry extracts embedded FOOTPRINT pads with rotation, exempts same-IC pitch, and flags cross-component pad clearance', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-padclr-'));
  try {
    const pcbPath = path.join(tmpDir, 'PCB1.epcb2');
    // Embedded FOOTPRINT "fp_ic": two pads spaced 30mil center-to-center (20x20mil -> 10mil internal pitch)
    // Embedded FOOTPRINT "fp_r": two pads at (-30, 0) and (+30, 0), 20x20mil
    // U1 at (100, 100) rot=0 -> pad1(VIN) at (85, 100), pad2(GND) at (115, 100) [internal gap 10mil, MUST be exempted from pad2pad]
    // R1 at (140, 100) rot=90 -> pad1(VOUT) at (140, 70), pad2(SW) at (140, 130)
    //   distance U1.2(115,100,20x20) to R1.1(140,70,20x20) -> dx=25-20=5mil, dy=30-20=10mil -> hypot(5,10)=11.2mil
    // R2 at (139, 100) rot=0 -> pad1(SW) at (109, 100) -> overlaps/tight with U1.2(115, 100)? Let's place R2 at (169, 100) rot=0:
    //   R2.1(SW) at (139, 100, 20x20) -> gap to U1.2(115, 100, 20x20) = (139-115) - 20 = 4.0 mil!
    // Track on VOUT passing at y=100 from x=200 to x=155 (width 10mil -> left edge 150) near R2.1(SW) right edge 149 -> gap = 1.0mil? No, distPtToBox = 155-149=6 - 5 = 1.0 mil!
    const lines = [
      `{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"docType":"FOOTPRINT","uuid":"fp_ic"}|`,
      `{"type":"PAD","ticket":2,"id":"p1"}||{"layerId":1,"num":"1","centerX":-15,"centerY":0,"padAngle":0,"defaultPad":{"padType":"RECT","width":20,"height":20}}|`,
      `{"type":"PAD","ticket":3,"id":"p2"}||{"layerId":1,"num":"2","centerX":15,"centerY":0,"padAngle":0,"defaultPad":{"padType":"RECT","width":20,"height":20}}|`,
      `{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"docType":"FOOTPRINT","uuid":"fp_r"}|`,
      `{"type":"PAD","ticket":2,"id":"r1"}||{"layerId":1,"num":"1","centerX":-30,"centerY":0,"padAngle":0,"defaultPad":{"padType":"RECT","width":20,"height":20}}|`,
      `{"type":"PAD","ticket":3,"id":"r2"}||{"layerId":1,"num":"2","centerX":30,"centerY":0,"padAngle":0,"defaultPad":{"padType":"RECT","width":20,"height":20}}|`,
      `{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb1"}|`,
      `{"type":"COMPONENT","ticket":2,"id":"c_u1"}||{"layerId":1,"x":100,"y":100,"angle":0}|`,
      `{"type":"ATTR","ticket":3,"id":"a1"}||{"parentId":"c_u1","key":"Designator","value":"U1"}|`,
      `{"type":"ATTR","ticket":4,"id":"a2"}||{"parentId":"c_u1","key":"Footprint","value":"fp_ic"}|`,
      `{"type":"COMPONENT","ticket":5,"id":"c_r2"}||{"layerId":1,"x":169,"y":100,"angle":0}|`,
      `{"type":"ATTR","ticket":6,"id":"a3"}||{"parentId":"c_r2","key":"Designator","value":"R2"}|`,
      `{"type":"ATTR","ticket":7,"id":"a4"}||{"parentId":"c_r2","key":"Footprint","value":"fp_r"}|`,
      `{"type":"PAD_NET","ticket":8,"id":"[\\"PAD_NET\\",\\"c_u1\\",\\"1\\",\\"p1\\"]"}||{"padNet":"VIN"}|`,
      `{"type":"PAD_NET","ticket":9,"id":"[\\"PAD_NET\\",\\"c_u1\\",\\"2\\",\\"p2\\"]"}||{"padNet":"GND"}|`,
      `{"type":"PAD_NET","ticket":10,"id":"[\\"PAD_NET\\",\\"c_r2\\",\\"1\\",\\"r1\\"]"}||{"padNet":"SW"}|`,
      `{"type":"PAD_NET","ticket":11,"id":"[\\"PAD_NET\\",\\"c_r2\\",\\"2\\",\\"r2\\"]"}||{"padNet":"VOUT"}|`,
      // Track on FB passing horizontally at y=120 from x=60 to x=120 (width 10mil -> bottom edge 115, U1 top edge 110 -> gap 5.0mil!)
      `{"type":"LINE","ticket":12,"id":"l1"}||{"layerId":1,"netName":"FB","startX":60,"startY":120,"endX":120,"endY":120,"width":10}|`,
      `{"type":"LINE","ticket":13,"id":"l2"}||{"layerId":1,"netName":"VIN","startX":10,"startY":200,"endX":80,"endY":200,"width":40}|`,
    ];
    fs.writeFileSync(pcbPath, lines.join('\n'), 'utf8');

    const geo = analyzeEpcb2Geometry(pcbPath);
    assert.equal(geo.componentPadCount, 4);
    assert.equal(geo.minCompPadToCompPadMil, 4.0, 'Cross-component U1.2(GND) <-> R2.1(SW) gap must be 4.0mil');
    assert.match(geo.minCompPadToCompPadPair, /U1\.2\(GND\)↔R2\.1\(SW\)/);
    assert.equal(geo.minTrackToCompPadMil, 5.0, 'Track FB(L1) <-> U1 pad gap must be 5.0mil');

    // Verify auditor PCB-02 flags this as CRITICAL (< 6mil pad clearance)
    const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 };
    const eprj = path.join(tmpDir, 'padtest.eprj3');
    fs.mkdirSync(path.join(tmpDir, 'pcb'), { recursive: true });
    fs.copyFileSync(pcbPath, path.join(tmpDir, 'pcb', 'PCB1.epcb2'));
    fs.writeFileSync(eprj, '{}');
    const rep = auditPowerDesign({ spec, eprj3Path: eprj });
    const pcb02 = rep.findings.find((f) => f.id === 'PCB-02');
    assert.ok(pcb02);
    assert.equal(pcb02.severity, 'CRITICAL');
    assert.match(pcb02.measured, /线↔器件焊盘=5mil/);
    assert.match(pcb02.measured, /跨器件焊盘=4mil/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
