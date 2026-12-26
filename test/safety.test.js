'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  runSafetyReview,
  renderSafetyMarkdown,
  VALID_STATUSES,
  computeInsulationCoordination,
  listZipEntries,
} = require('../lib/safety');
const { altitudeCorrectionFactor } = require('../lib/safety/insulation');
const { calcSingleViaAmpacityA } = require('../lib/safety/via-current');
const { calculatePowerDesign } = require('../lib/calc');
const { buildSchematicBlueprint } = require('../lib/schematic/topologies');

/**
 * Build a minimal valid uncompressed ZIP archive containing the specified filenames & contents
 * (pure Node.js, zero third-party deps) for testing independent Gerber ZIP inspection.
 */
function createMinimalZip(zipPath, files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.from(content, 'utf8');

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(0, 8);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    localParts.push(localHdr, nameBuf, dataBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt32LE(dataBuf.length, 20);
    centralHdr.writeUInt32LE(dataBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt32LE(offset, 42);
    centralParts.push(centralHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  fs.writeFileSync(zipPath, Buffer.concat([...localParts, cdBuf, eocd]));
}

test('Insulation coordination scales with altitude, pollution degree, CTI group, and reinforced grade, and rejects solder-mask reliance', () => {
  assert.equal(altitudeCorrectionFactor(2000), 1.0);
  assert.ok(altitudeCorrectionFactor(3000) > 1.1);
  assert.ok(altitudeCorrectionFactor(5000) > 1.4);

  const spec = { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 30, layers: 4, copperOz: 2 };
  const basic2000 = computeInsulationCoordination(spec, null, {
    insulationGrade: 'basic', pollutionDegree: 2, materialGroup: 'II', altitudeM: 2000, impulseVoltageV: 1500,
  });
  const basic4000 = computeInsulationCoordination(spec, null, {
    insulationGrade: 'basic', pollutionDegree: 2, materialGroup: 'II', altitudeM: 4000, impulseVoltageV: 1500,
  });
  const reinforced = computeInsulationCoordination(spec, null, {
    insulationGrade: 'reinforced', pollutionDegree: 3, materialGroup: 'IIIb', altitudeM: 2000, impulseVoltageV: 1500,
  });
  assert.equal(basic2000.complete, true);
  assert.ok(basic4000.reqClearanceMm > basic2000.reqClearanceMm, 'Higher altitude must increase air clearance');
  assert.ok(reinforced.reqClearanceMm >= basic2000.reqClearanceMm * 2 - 0.01, 'Reinforced must be >= 2x basic clearance');
  assert.ok(reinforced.reqCreepageMm > basic2000.reqCreepageMm, 'PD3 + Group IIIb + reinforced must increase creepage');

  // Solder mask reliance must be CRITICAL
  const smRep = runSafetyReview({
    spec,
    safetyProfile: {
      insulationGrade: 'basic', pollutionDegree: 2, materialGroup: 'IIIa', altitudeM: 2000, impulseVoltageV: 800,
      relyOnSolderMask: true, measuredAirClearanceMm: 2.0, measuredCreepageMm: 2.0,
    },
  });
  assert.equal(smRep.findings.find((f) => f.id === 'SAFE-01').status, 'CRITICAL');
});

test('Flawed Case 7A (80V/30A Half-Bridge) intercepts insulation, FMEA, MOSFET/cap/connector overstress, thermal, via, and mfg defects', () => {
  const fxPath = path.join(__dirname, '..', 'examples', 'case7-safety-flawed-boards', 'flawed_hv_insulation_and_protection.json');
  const fx = JSON.parse(fs.readFileSync(fxPath, 'utf8'));
  const rep = runSafetyReview(fx);

  assert.equal(rep.summary.releaseDecision, 'BLOCKED');
  assert.equal(rep.summary.canRelease, false);
  for (const f of rep.findings) {
    assert.ok(VALID_STATUSES.has(f.status), `Unexpected status ${f.status} on ${f.id}`);
  }

  const byId = Object.fromEntries(rep.findings.map((f) => [f.id, f]));
  assert.equal(byId['SAFE-01'].status, 'CRITICAL', 'Must catch 0.35mm air clearance at 3000m / 1500V impulse');
  assert.equal(byId['SAFE-02'].status, 'CRITICAL', 'Must catch 0.35mm creepage');
  assert.equal(byId['SAFE-05'].status, 'CRITICAL', 'Must catch 0.08mm inner dielectric');
  assert.equal(byId['SAFE-06'].status, 'CRITICAL', 'Must catch 0.30mm heatsink clearance');
  assert.equal(byId['SAFE-07'].status, 'CRITICAL', 'Must catch 0.5mm narrow isolation slot');
  assert.equal(byId['SAFE-08'].status, 'CRITICAL', 'Must flag FMEA summary CRITICAL');
  assert.equal(byId['SAFE-09'].status, 'CRITICAL', 'Must catch missing fuse on 2.4kW bus');
  assert.equal(byId['SAFE-10'].status, 'CRITICAL', 'Must catch missing TVS on 80V bus');
  assert.equal(byId['STRESS-01'].status, 'CRITICAL', 'Must catch 100V MOSFET VDS under-rating');
  assert.equal(byId['STRESS-03'].status, 'CRITICAL', 'Must catch overloaded 1.0A electrolytic ripple');
  assert.equal(byId['STRESS-06'].status, 'CRITICAL', 'Must catch 18A connector on 30A load');
  assert.equal(byId['THM-S01'].status, 'CRITICAL', 'Must catch thermal runaway with Rsa=10 C/W');
  assert.equal(byId['VIA-02'].status, 'CRITICAL', 'Must catch insufficient parallel vias');
  assert.equal(byId['VIA-03'].status, 'CRITICAL', 'Must catch 12um via plating / 8mil drill');
  assert.equal(byId['EMI-S05'].status, 'CRITICAL', 'Must catch missing ground plane');
  assert.equal(byId['MFG-03'].status, 'CRITICAL', 'Must catch dangling POURED records');
  assert.equal(byId['MFG-06'].status, 'CRITICAL', 'Must catch insulation failure after mfg tolerance');
  assert.ok(rep.fmea.length >= 4, 'Must populate structured FMEA table');
  assert.equal(rep.thermalMatrix.rows.length, 4, 'Must compute 25/40/60/85C thermal matrix');
  assert.equal(rep.bringUpPlan.steps.length, 9, 'Must generate 9-stage bring-up plan');
  assert.ok(rep.bringUpPlan.steps[8].safetyWarning, 'HV board must include Hi-Pot safety warning');
});

test('Flawed Case 7B (missing critical safety parameters) fails closed with UNKNOWN and BLOCKED — NEVER false PASS', () => {
  const fxPath = path.join(__dirname, '..', 'examples', 'case7-safety-flawed-boards', 'flawed_missing_params_unknown.json');
  const fx = JSON.parse(fs.readFileSync(fxPath, 'utf8'));
  const rep = runSafetyReview(fx);

  assert.equal(rep.summary.releaseDecision, 'BLOCKED');
  assert.ok(rep.summary.unknown >= 6, `Expected >= 6 UNKNOWN findings, got ${rep.summary.unknown}`);
  const byId = Object.fromEntries(rep.findings.map((f) => [f.id, f]));
  assert.equal(byId['SAFE-01'].status, 'UNKNOWN');
  assert.equal(byId['SAFE-02'].status, 'UNKNOWN');
  assert.equal(byId['SAFE-03'].status, 'UNKNOWN');
  assert.equal(byId['SAFE-10'].status, 'UNKNOWN');
  assert.equal(byId['STRESS-04'].status, 'UNKNOWN');
  assert.equal(byId['STRESS-06'].status, 'UNKNOWN');
  assert.equal(byId['MFG-01'].status, 'UNKNOWN');
  assert.equal(byId['EMI-S06'].status, 'WARNING', 'Unexecuted EMI lab test must NEVER be PASS');
});

test('Single via ampacity scales with drill diameter and copper wall thickness, and Gerber ZIP parser validates required layers', () => {
  const vSmall = calcSingleViaAmpacityA(10, 18, 20);
  const vLarge = calcSingleViaAmpacityA(16, 25, 20);
  assert.ok(vLarge.ampacityA > vSmall.ampacityA);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-safety-zip-'));
  try {
    const zipPath = path.join(tmpDir, 'Board_Gerber.zip');
    createMinimalZip(zipPath, [
      { name: 'Gerber_TopLayer.GTL', content: 'G04 top copper*' },
      { name: 'Gerber_BottomLayer.GBL', content: 'G04 bot copper*' },
      { name: 'Gerber_TopSolderMaskLayer.GTS', content: 'G04 mask*' },
      { name: 'Gerber_BoardOutlineLayer.GKO', content: 'G04 outline*' },
      { name: 'Drill_PTH_Through.DRL', content: 'M48\n%' },
    ]);
    const parsed = listZipEntries(zipPath);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.entries.length, 5);

    const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 };
    const calc = calculatePowerDesign(spec);
    const parts = buildSchematicBlueprint(calc).parts;
    const rep = runSafetyReview({
      spec,
      calc,
      parts,
      gerberPath: zipPath,
      safetyProfile: {
        insulationGrade: 'functional',
        pollutionDegree: 2,
        materialGroup: 'IIIa',
        altitudeM: 2000,
        impulseVoltageV: 330,
        enclosureType: 'open_bench',
        airflow: 'natural',
        pcbMaterial: 'FR4-TG150',
        boardThicknessMm: 1.6,
        viaDrillMil: 12,
        viaPlatingUm: 20,
      },
      diskPcb: {
        detectedLayerCount: 2,
        hasSolidBottomGndPour: true,
        bottomNonGndTracks: 0,
        danglingPouredCount: 0,
        pourCount: 5,
        minTrackToTrackClearanceMil: 40,
        minTrackToCompPadMil: 12,
        minSwToFbMil: 84,
        fbTotalLenMil: 350,
        swTotalLenMil: 440,
        viaCountByNet: { GND: 30 },
        trunkMinWidthByNet: { VOUT: 40, VIN: 30 },
        pourSummaryByNet: { VOUT: { regions: [{ shortDimMil: 120, bbox: { x0: 100, y0: 100, x1: 500, y1: 300 } }] } },
        components: [{ designator: 'C2', x: 945, y: 815 }, { designator: 'U1', x: 1110, y: 800 }],
        boardBounds: { x0: 0, y0: 0, x1: 2680, y1: 1340, widthMil: 2680, heightMil: 1340 },
      },
    });
    assert.equal(rep.summary.critical, 0);
    assert.equal(rep.summary.unknown, 0);
    assert.equal(rep.findings.find((f) => f.id === 'MFG-01').status, 'PASS');
    assert.equal(rep.findings.find((f) => f.id === 'SAFE-04').status, 'N/A');
    assert.equal(rep.findings.find((f) => f.id === 'SAFE-05').status, 'N/A');
    assert.equal(rep.findings.find((f) => f.id === 'EMI-S06').status, 'WARNING', 'EMI lab boundary must remain WARNING');

    const md = renderSafetyMarkdown(rep);
    assert.match(md, /不等同于第三方安规认证/);
    assert.match(md, /单点故障分析表（FMEA）/);
    assert.match(md, /多工况热安全矩阵/);
    assert.match(md, /首板测试计划/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI `powereda safety-audit` runs cleanly on fixture and exits 2 when blocking defects exist on non-fixture runs', () => {
  const binPath = path.join(__dirname, '..', 'bin', 'powereda.js');
  const fxPath = path.join(__dirname, '..', 'examples', 'case7-safety-flawed-boards', 'flawed_hv_insulation_and_protection.json');
  const r = spawnSync(process.execPath, [binPath, 'safety-audit', '--fixture', fxPath, '--quiet'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `Fixture mode should exit 0 for inspection, got ${r.status}: ${r.stderr}`);

  // Real --eprj3 without --safety-profile must BLOCK (exit code 2) due to UNKNOWN safety parameters!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-cli-safe-'));
  try {
    const eprj = path.join(tmpDir, 'demo.eprj3');
    fs.writeFileSync(eprj, '{}');
    const specPath = path.join(__dirname, '..', 'examples', 'case1-buck-12v-5v-2a', 'spec.json');
    const rBlock = spawnSync(process.execPath, [binPath, 'safety-audit', '--eprj3', eprj, '--spec', specPath, '--quiet'], { encoding: 'utf8' });
    assert.equal(rBlock.status, 2, `Missing safetyProfile must exit 2 (BLOCKED), got ${rBlock.status}`);
    assert.match(rBlock.stderr, /SAFETY GATE BLOCKED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
