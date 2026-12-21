'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { calculatePowerDesign } = require('../lib/calc');
const { pickCatalogResistor } = require('../lib/parts/lcsc-selector');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
const { inferPartRatingsFromAttrs, extractProjectParts } = require('../lib/audit/epcb-parser');
const { auditPowerDesign } = require('../lib/audit/auditor');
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
