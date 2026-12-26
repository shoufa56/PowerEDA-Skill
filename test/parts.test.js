'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isVerifiedLcscDevice, pickCatalogInductor, pickCatalogResistor, formatLookupCandidate, VERIFIED_CATALOG } = require('../lib/parts/lcsc-selector');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');
const { calculatePowerDesign } = require('../lib/calc');

test('isVerifiedLcscDevice rejects C99 pseudo-IDs, missing footprints, and deprecated parts', () => {
  assert.equal(isVerifiedLcscDevice({ supplierId: 'C9900023345', footprintUuid: 'a', symbolUuid: 'b', name: 'SS34' }), false);
  assert.equal(isVerifiedLcscDevice({ supplierId: 'C311983', footprintUuid: '', symbolUuid: 'b', name: 'TPS54302' }), false);
  assert.equal(isVerifiedLcscDevice({ supplierId: 'C2922481', footprintUuid: 'a', symbolUuid: 'b', name: 'CL21A226-(作废)' }), false);
  assert.equal(isVerifiedLcscDevice({ supplierId: 'C311983', footprintUuid: 'a', symbolUuid: 'b', name: 'TPS54302DDCR' }), true);
});

test('All curated catalog parts pass strict LCSC verification', () => {
  for (const [key, part] of Object.entries(VERIFIED_CATALOG)) {
    assert.ok(/^C\d{3,8}$/.test(part.supplierId) && !part.supplierId.startsWith('C99'), `${key} bad supplierId: ${part.supplierId}`);
    assert.ok(part.footprint && part.footprint.length > 2, `${key} missing footprint`);
  }
});

test('pickCatalogInductor selects higher Isat inductor when current rises to 3A', () => {
  const ind2A = pickCatalogInductor(15, 3.1);
  const ind3A = pickCatalogInductor(10, 4.0);
  assert.equal(ind2A.supplierId, 'C16853'); // SWPA8040S150MT 3.4A
  assert.equal(ind3A.supplierId, 'C37429'); // SWPA8040S100MT 4.1A
});

test('pickCatalogResistor matches E96 78.7k and 215k accurately', () => {
  assert.equal(pickCatalogResistor(78700).supplierId, 'C23109');
  assert.equal(pickCatalogResistor(215000).supplierId, 'C22954');
});

test('Schematic blueprints keep all components cleanly inside A4 sheet bounds', () => {
  const specs = [
    { topology: 'buck', vinNom: 12, vout: 5, iout: 2 },
    { topology: 'boost', vinNom: 5, vout: 12, iout: 0.5 },
    { topology: 'rectifier', vacRmsNom: 7.5, iout: 0.25, regulatedVout: 5 },
    { topology: 'ldo', vinNom: 5, vout: 3.3, iout: 0.3 },
  ];
  for (const s of specs) {
    const bp = buildSchematicBlueprint(calculatePowerDesign(s));
    for (const p of bp.parts) {
      assert.ok(p.x >= 100 && p.x <= 1100, `${s.topology} ${p.ref} x=${p.x} out of A4 bounds`);
      assert.ok(p.y >= 120 && p.y <= 720, `${s.topology} ${p.ref} y=${p.y} out of A4 bounds`);
    }
  }
});

test('formatLookupCandidate extracts LCSC C-ID, Datasheet URL, JLCPCB part class, and search fallback', () => {
  const cand = formatLookupCandidate(
    {
      supplierId: 'C311983',
      name: 'TPS54302DDCR',
      footprintName: 'SOT-23-6_L2.9-W1.6-P0.95-LS2.8-BL',
      symbolUuid: 'sym1',
      footprintUuid: 'fp1',
    },
    {
      otherProperty: {
        Manufacturer: 'Texas Instruments',
        'Manufacturer Part': 'TPS54302DDCR',
        'JLCPCB Part Class': 'Extended Part',
        Datasheet: 'https://item.szlcsc.com/datasheet/TPS54302DDCR/326699.html',
        Description: '4.5V~28V 3A Synchronous Buck',
      },
    }
  );
  assert.equal(cand.supplierId, 'C311983');
  assert.equal(cand.manufacturer, 'Texas Instruments');
  assert.equal(cand.jlcpcbPartClass, 'Extended Part');
  assert.equal(cand.datasheetUrl, 'https://item.szlcsc.com/datasheet/TPS54302DDCR/326699.html');
  assert.equal(cand.lcscSearchUrl, 'https://so.szlcsc.com/global.html?k=C311983');
});
