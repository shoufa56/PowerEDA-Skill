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
  analyzeGerberZip,
  verifyReleaseSignOff,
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

/**
 * Helper: generate realistic RS-274X/X2 Gerber + Excellon files (metric, mm).
 * Default board is 68.0mm x 34.0mm (~2677 x 1339 mil) with well-spaced copper tracks.
 */
function buildRealGerberFiles({
  widthMm = 68.0,
  heightMm = 34.0,
  trackGapMm = 2.0,
  injectBridgeAcrossX = null, // e.g. [15.0, 35.0] at y=17.0
  injectHvKeepoutPad = null, // e.g. [25.0, 17.0]
  extraInnerLayers = 0,
} = {}) {
  const fmt = (mm) => Math.round(mm * 10000);
  const topLines = [
    '%TF.FileFunction,Copper,L1,Top*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD10C,0.500*%',
    '%ADD11C,1.200*%',
    'D10*',
    // Track 1: x=5..20 at y=10
    `X${fmt(5)}Y${fmt(10)}D02*`,
    `X${fmt(20)}Y${fmt(10)}D01*`,
    // Track 2: separated by trackGapMm (center-to-center = trackGapMm + 0.5mm)
    `X${fmt(5)}Y${fmt(10 + 0.5 + trackGapMm)}D02*`,
    `X${fmt(20)}Y${fmt(10 + 0.5 + trackGapMm)}D01*`,
    // Pad on right side
    'D11*',
    `X${fmt(45)}Y${fmt(17)}D03*`,
  ];
  if (injectBridgeAcrossX) {
    topLines.push(
      'D10*',
      `X${fmt(injectBridgeAcrossX[0])}Y${fmt(17)}D02*`,
      `X${fmt(injectBridgeAcrossX[1])}Y${fmt(17)}D01*`
    );
  }
  if (injectHvKeepoutPad) {
    topLines.push('D11*', `X${fmt(injectHvKeepoutPad[0])}Y${fmt(injectHvKeepoutPad[1])}D03*`);
  }
  topLines.push('M02*');

  const botLines = [
    '%TF.FileFunction,Copper,L2,Bot*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD10C,0.500*%',
    'D10*',
    `X${fmt(6)}Y${fmt(6)}D02*`,
    `X${fmt(widthMm - 6)}Y${fmt(6)}D01*`,
    'M02*',
  ];

  const outlineLines = [
    '%TF.FileFunction,Profile,NP*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD10C,0.100*%',
    'D10*',
    `X0Y0D02*`,
    `X${fmt(widthMm)}Y0D01*`,
    `X${fmt(widthMm)}Y${fmt(heightMm)}D01*`,
    `X0Y${fmt(heightMm)}D01*`,
    `X0Y0D01*`,
    'M02*',
  ];

  const maskLines = [
    '%TF.FileFunction,Soldermask,Top*%',
    '%FSLAX44Y44*%',
    '%MOMM*%',
    '%ADD11C,1.300*%',
    'D11*',
    `X${fmt(45)}Y${fmt(17)}D03*`,
    'M02*',
  ];

  const drillLines = [
    'M48',
    'METRIC,TZ',
    'T1C0.300',
    '%',
    'T1',
    'X10.000Y10.000',
    'X15.000Y10.000',
    'X20.000Y10.000',
    'M30',
  ];

  const files = [
    { name: 'Gerber_TopLayer.GTL', content: topLines.join('\n') },
    { name: 'Gerber_BottomLayer.GBL', content: botLines.join('\n') },
    { name: 'Gerber_TopSolderMaskLayer.GTS', content: maskLines.join('\n') },
    { name: 'Gerber_BoardOutlineLayer.GKO', content: outlineLines.join('\n') },
    { name: 'Drill_PTH_Through.DRL', content: drillLines.join('\n') },
  ];
  for (let i = 1; i <= extraInnerLayers; i++) {
    files.push({
      name: `Gerber_InnerLayer${i}.G${i}`,
      content: [
        `%TF.FileFunction,Copper,L${i + 1},Inr*%`,
        '%FSLAX44Y44*%',
        '%MOMM*%',
        '%ADD10C,0.500*%',
        'D10*',
        `X${fmt(8)}Y${fmt(8)}D02*`,
        `X${fmt(widthMm - 8)}Y${fmt(8)}D01*`,
        'M02*',
      ].join('\n'),
    });
  }
  return files;
}

test('Insulation coordination scales with altitude, pollution degree, CTI group, OVC, and reinforced grade, and rejects solder-mask reliance', () => {
  assert.equal(altitudeCorrectionFactor(2000), 1.0);
  assert.ok(altitudeCorrectionFactor(3000) > 1.1);
  assert.ok(altitudeCorrectionFactor(5000) > 1.4);

  const spec = { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 30, layers: 4, copperOz: 2 };
  // Missing overvoltageCategory on HV board must be incomplete (fail-closed)
  const missingOvc = computeInsulationCoordination(spec, null, {
    insulationGrade: 'basic', pollutionDegree: 2, materialGroup: 'II', altitudeM: 2000, impulseVoltageV: 1500,
  });
  assert.equal(missingOvc.complete, false);

  const basic2000 = computeInsulationCoordination(spec, null, {
    insulationGrade: 'basic', overvoltageCategory: 'II', pollutionDegree: 2, materialGroup: 'II', altitudeM: 2000, impulseVoltageV: 1500,
  });
  const basic4000 = computeInsulationCoordination(spec, null, {
    insulationGrade: 'basic', overvoltageCategory: 'II', pollutionDegree: 2, materialGroup: 'II', altitudeM: 4000, impulseVoltageV: 1500,
  });
  const reinforced = computeInsulationCoordination(spec, null, {
    insulationGrade: 'reinforced', overvoltageCategory: 'II', pollutionDegree: 3, materialGroup: 'IIIb', altitudeM: 2000, impulseVoltageV: 1500,
  });
  assert.equal(basic2000.complete, true);
  assert.ok(basic2000.standardRef.includes('IEC 60664-1'));
  assert.ok(basic4000.reqClearanceMm > basic2000.reqClearanceMm, 'Higher altitude must increase air clearance');
  assert.ok(reinforced.reqClearanceMm >= basic2000.reqClearanceMm * 2 - 0.01, 'Reinforced must be >= 2x basic clearance');
  assert.ok(reinforced.reqCreepageMm > basic2000.reqCreepageMm, 'PD3 + Group IIIb + reinforced must increase creepage');

  // Solder mask reliance must be CRITICAL
  const smRep = runSafetyReview({
    spec,
    safetyProfile: {
      insulationGrade: 'basic', overvoltageCategory: 'II', pollutionDegree: 2, materialGroup: 'IIIa', altitudeM: 2000, impulseVoltageV: 800,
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
  assert.ok(rep.summary.unknown >= 8, `Expected >= 8 UNKNOWN findings, got ${rep.summary.unknown}`);
  const byId = Object.fromEntries(rep.findings.map((f) => [f.id, f]));
  assert.equal(byId['SAFE-01'].status, 'UNKNOWN');
  assert.equal(byId['SAFE-02'].status, 'UNKNOWN');
  assert.equal(byId['SAFE-03'].status, 'UNKNOWN');
  assert.equal(byId['SAFE-10'].status, 'UNKNOWN');
  assert.equal(byId['STRESS-04'].status, 'UNKNOWN');
  assert.equal(byId['STRESS-06'].status, 'UNKNOWN');
  assert.equal(byId['THM-S01'].status, 'UNKNOWN', 'Missing thetaJA must NOT fabricate default PASS');
  assert.equal(byId['VIA-01'].status, 'UNKNOWN', 'Missing viaPlatingUm must NOT fabricate default PASS');
  assert.equal(byId['MFG-01'].status, 'UNKNOWN');
  assert.equal(byId['EMI-S06'].status, 'WARNING', 'Unexecuted EMI lab test must NEVER be PASS');
});

test('Single via ampacity scales with drill/plating, stub Gerber is rejected as UNKNOWN, and real Gerber + complete params pass', () => {
  const vSmall = calcSingleViaAmpacityA(10, 18, 20);
  const vLarge = calcSingleViaAmpacityA(16, 25, 20);
  assert.ok(vLarge.ampacityA > vSmall.ampacityA);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-safety-zip-'));
  try {
    // 1. Stub Gerber ZIP with only comment lines (0 copper primitives) MUST be UNKNOWN, NOT PASS!
    const stubZip = path.join(tmpDir, 'Stub_Gerber.zip');
    createMinimalZip(stubZip, [
      { name: 'Gerber_TopLayer.GTL', content: 'G04 top copper*' },
      { name: 'Gerber_BottomLayer.GBL', content: 'G04 bot copper*' },
      { name: 'Gerber_TopSolderMaskLayer.GTS', content: 'G04 mask*' },
      { name: 'Gerber_BoardOutlineLayer.GKO', content: 'G04 outline*' },
      { name: 'Drill_PTH_Through.DRL', content: 'M48\n%' },
    ]);
    assert.equal(listZipEntries(stubZip).ok, true);

    const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 };
    const calc = calculatePowerDesign(spec);
    const parts = buildSchematicBlueprint(calc).parts;
    const baseDiskPcb = {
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
      boardBounds: { x0: 0, y0: 0, x1: 2677, y1: 1339, widthMil: 2677, heightMil: 1339 },
    };
    const completeProfile = {
      insulationGrade: 'functional',
      overvoltageCategory: 'II',
      pollutionDegree: 2,
      materialGroup: 'IIIa',
      altitudeM: 2000,
      impulseVoltageV: 330,
      measuredAirClearanceMm: 1.0,
      measuredCreepageMm: 1.0,
      thetaJA: 45,
      thetaSource: 'datasheet',
      enclosureType: 'open_bench',
      airflow: 'natural',
      pcbMaterial: 'FR4-TG150',
      boardThicknessMm: 1.6,
      viaDrillMil: 12,
      viaPlatingUm: 20,
    };

    const stubRep = runSafetyReview({ spec, calc, parts, gerberPath: stubZip, safetyProfile: completeProfile, diskPcb: baseDiskPcb });
    assert.equal(stubRep.findings.find((f) => f.id === 'MFG-01').status, 'UNKNOWN', 'Stub Gerber with 0 primitives must NOT PASS');

    // 2. Real Gerber RS-274X/X2 + Excellon ZIP with real geometry passes cleanly!
    const realZip = path.join(tmpDir, 'Real_Gerber.zip');
    createMinimalZip(realZip, buildRealGerberFiles({ widthMm: 68.0, heightMm: 34.0, trackGapMm: 2.0 }));
    const parsedGbr = analyzeGerberZip(realZip, { diskPcb: baseDiskPcb });
    assert.equal(parsedGbr.ok, true);
    assert.ok(parsedGbr.totalCopperPrimitives >= 4);
    assert.equal(parsedGbr.totalHoles, 3);
    assert.ok(Math.abs(parsedGbr.minClearanceMm - 2.0) < 0.05, `Expected ~2.0mm clearance, got ${parsedGbr.minClearanceMm}`);

    const rep = runSafetyReview({ spec, calc, parts, gerberPath: realZip, safetyProfile: completeProfile, diskPcb: baseDiskPcb });
    assert.equal(rep.summary.critical, 0, `Unexpected CRITICAL: ${JSON.stringify(rep.findings.filter((f) => f.status === 'CRITICAL'))}`);
    assert.equal(rep.summary.unknown, 0, `Unexpected UNKNOWN: ${JSON.stringify(rep.findings.filter((f) => f.status === 'UNKNOWN'))}`);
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

// ============================================================================
// P1 MANDATORY 7 INTENTIONAL DEFECT VERIFICATION CASES (v0.8.0)
// ============================================================================

test('P1 Defect #1: Air clearance PASS (2.5mm) but surface creepage FAIL (0.9mm) — strictly separated', () => {
  const spec = { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 10, layers: 2, copperOz: 1 };
  const rep = runSafetyReview({
    spec,
    safetyProfile: {
      insulationGrade: 'basic',
      overvoltageCategory: 'II',
      pollutionDegree: 3, // PD3 increases creepage significantly above air clearance
      materialGroup: 'IIIb',
      altitudeM: 2000,
      impulseVoltageV: 800,
      measuredAirClearanceMm: 2.5,
      measuredCreepageMm: 0.9, // Below PD3 Group IIIb creepage requirement!
    },
  });
  const byId = Object.fromEntries(rep.findings.map((f) => [f.id, f]));
  assert.equal(byId['SAFE-01'].status, 'PASS', 'Air clearance 2.5mm should PASS');
  assert.equal(byId['SAFE-02'].status, 'CRITICAL', 'Surface creepage 0.9mm MUST FAIL independently');
  assert.equal(rep.summary.releaseDecision, 'BLOCKED');
});

test('P1 Defect #2: Surface copper clearance & creepage PASS, but inner-layer solid dielectric insulation FAIL', () => {
  const spec = { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 15, layers: 4, copperOz: 2 };
  const rep = runSafetyReview({
    spec,
    safetyProfile: {
      insulationGrade: 'basic',
      overvoltageCategory: 'II',
      pollutionDegree: 2,
      materialGroup: 'IIIa',
      altitudeM: 2000,
      impulseVoltageV: 1500,
      measuredAirClearanceMm: 3.0,
      measuredCreepageMm: 3.5,
      innerDielectricMm: 0.07, // Thin prepreg < 0.15mm basic inner-layer requirement!
    },
  });
  const byId = Object.fromEntries(rep.findings.map((f) => [f.id, f]));
  assert.equal(byId['SAFE-01'].status, 'PASS');
  assert.equal(byId['SAFE-02'].status, 'PASS');
  assert.equal(byId['SAFE-05'].status, 'CRITICAL', 'Inner-layer dielectric 0.07mm MUST be intercepted as CRITICAL');
  assert.equal(rep.summary.releaseDecision, 'BLOCKED');
});

test('P1 Defect #3: MOSFET VDS rating PASS (200V on 80V bus), but SOA pulse/switching limit FAIL', () => {
  const spec = { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 20, fswKHz: 25, vccDrive: 12 };
  const rep = runSafetyReview({
    spec,
    parts: [
      {
        ref: 'Q1',
        category: 'mosfet_n',
        name: 'IRFB4227',
        supplierId: 'C12345',
        ratings: {
          vdsMaxV: 200, // 200V >> 84V*1.25 = 105V (VDS PASS!)
          idMaxA: 65,
          vgsMaxV: 20,
          rdsOnOhm: 0.02,
          rdsTempFactor: 1.6,
          qgdNc: 25,
          soaMaxCurrentAtVdsA: 12, // SOA limit at 105V pulse is only 12A < 30A pulse!
          soaTestCurrentA: 30,
        },
      },
    ],
  });
  const s1 = rep.findings.find((f) => f.id === 'STRESS-01');
  assert.equal(s1.status, 'CRITICAL', 'MOSFET with safe VDS but failing SOA MUST be CRITICAL');
  assert.match(s1.advice, /SOA/);
});

test('P1 Defect #4: Nominal PCB temp looks safe, but real thermal boundary is unverified/insufficient (NEVER PASS)', () => {
  const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400 };
  // Case 4A: Missing thetaJA / thetaSource -> MUST be UNKNOWN (no unverified default 52 C/W PASS!)
  const repMissingTheta = runSafetyReview({
    spec,
    safetyProfile: { enclosureType: 'open_bench', airflow: 'natural' },
  });
  assert.equal(repMissingTheta.findings.find((f) => f.id === 'THM-S01').status, 'UNKNOWN');

  // Case 4B: Datasheet thetaJA provided, but sealed enclosure with natural convection & high dissipation -> CRITICAL
  const specHighP = { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 25, fswKHz: 25, taMaxC: 50 };
  const repSealed = runSafetyReview({
    spec: specHighP,
    safetyProfile: {
      thetaJC: 1.0,
      thetaSource: 'datasheet',
      heatsinkRcsCPerW: 0.5,
      heatsinkRsaCPerW: 2.0,
      heatsinkSource: 'datasheet',
      enclosureType: 'sealed',
      airflow: 'natural', // sealed box cannot dump >20W via natural convection!
    },
  });
  assert.equal(repSealed.findings.find((f) => f.id === 'THM-S02').status, 'CRITICAL', 'Unverified sealed enclosure for high-power board MUST be CRITICAL');
});

test('P1 Defect #5: Total via count is abundant (40 vias), but a local single-via bottleneck is overloaded', () => {
  const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 5, fswKHz: 400 };
  const rep = runSafetyReview({
    spec,
    safetyProfile: {
      viaDrillMil: 12,
      viaPlatingUm: 20,
      localViaGroups: [
        { net: 'GND', location: 'U1_GND_PIN', viaCount: 1, localCurrentA: 4.5 }, // 1 via carrying 4.5A >> ~1.2A!
      ],
    },
    diskPcb: {
      viaCountByNet: { GND: 40, VOUT: 16, VIN: 16 }, // Abundant total board vias!
      trunkMinWidthByNet: { VOUT: 60 },
    },
  });
  const via02 = rep.findings.find((f) => f.id === 'VIA-02');
  assert.equal(via02.status, 'CRITICAL', 'Local single-via overload MUST be caught as CRITICAL even when total vias = 40');
  assert.match(via02.measured, /局部过孔过载/);
});

test('P1 Defect #6: EDA .epcb2 geometry passes, but actual Gerber manufacturing data has copper bridge / clearance violation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-defect6-'));
  try {
    const spec = { topology: 'halfbridge', vbusMin: 48, vbusNom: 80, vbusMax: 84, iout: 15, layers: 2, copperOz: 1 };
    const cleanEdaPcb = {
      detectedLayerCount: 2,
      hasSolidBottomGndPour: true,
      bottomNonGndTracks: 0,
      danglingPouredCount: 0,
      pourCount: 4,
      minHvClearanceRawMil: 100, // 2.54mm clean in .epcb2
      minHvClearanceMil: 100,
      minTrackToTrackClearanceMil: 80, // 2.03mm clean in .epcb2
      minTrackToCompPadMil: 15,
      viaCountByNet: { GND: 20, PGND: 20, VBUS: 10, SW: 10, Q2_S: 10 },
      trunkMinWidthByNet: { VBUS: 120 },
      boardBounds: { x0: 0, y0: 0, x1: 2677, y1: 1339, widthMil: 2677, heightMil: 1339 },
    };

    // Gerber has an accidental copper bridge spanning HV keepout [22..28, 0..34] AND tight 0.08mm track gap!
    const badGerberZip = path.join(tmpDir, 'Bad_Gerber.zip');
    createMinimalZip(
      badGerberZip,
      buildRealGerberFiles({
        widthMm: 68.0,
        heightMm: 34.0,
        trackGapMm: 0.08, // Severe clearance violation vs 2.03mm in .epcb2!
        injectBridgeAcrossX: [18.0, 32.0], // Accidental copper bridge across HV keepout [22..28]!
      })
    );

    const rep = runSafetyReview({
      spec,
      diskPcb: cleanEdaPcb,
      gerberPath: badGerberZip,
      safetyProfile: {
        insulationGrade: 'basic',
        overvoltageCategory: 'II',
        pollutionDegree: 2,
        materialGroup: 'IIIa',
        altitudeM: 2000,
        impulseVoltageV: 800,
        measuredAirClearanceMm: 2.5,
        measuredCreepageMm: 2.5,
        hvKeepoutRectMm: { minX: 22.0, minY: 0.0, maxX: 28.0, maxY: 34.0 },
      },
    });
    const mfg01 = rep.findings.find((f) => f.id === 'MFG-01');
    assert.equal(mfg01.status, 'CRITICAL', 'Actual Gerber defects MUST be caught as CRITICAL even when .epcb2 looks clean');
    assert.match(mfg01.measured, /意外铜桥/);
    assert.match(mfg01.measured, /最小导体间距/);
    assert.ok(rep.gerberAnalysis.accidentalBridgeCount >= 1, 'Must detect accidental copper bridge across HV keepout');
    assert.ok(rep.gerberAnalysis.edaDiffs.length >= 1, 'Must flag Gerber vs .epcb2 clearance discrepancy');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1 Defect #7: Safety report generated, then PCB modified -> formal `export --release` is BLOCKED (anti-tamper SHA-256 gate)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-defect7-'));
  try {
    const binPath = path.join(__dirname, '..', 'bin', 'powereda.js');
    const projDir = path.join(tmpDir, 'DemoBoard');
    fs.mkdirSync(path.join(projDir, 'PCB'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'SHEET'), { recursive: true });
    const eprjPath = path.join(projDir, 'DemoBoard.eprj3');
    const pcbPath = path.join(projDir, 'PCB', 'board.epcb2');
    const schPath = path.join(projDir, 'SHEET', 'main.esch2');
    fs.writeFileSync(eprjPath, JSON.stringify({ name: 'DemoBoard' }));
    fs.writeFileSync(pcbPath, '["DOCTYPE","PCB","1.0"]\n["LINE","e1",0,"VOUT",1,40,100,100,500,100]\n');
    fs.writeFileSync(schPath, '["DOCTYPE","SCH","1.0"]\n');

    const gerberZip = path.join(tmpDir, 'DemoBoard_Gerber.zip');
    createMinimalZip(gerberZip, buildRealGerberFiles({ widthMm: 68.0, heightMm: 34.0, trackGapMm: 2.0 }));

    const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 };
    const calc = calculatePowerDesign(spec);
    const parts = buildSchematicBlueprint(calc).parts;
    const report = runSafetyReview({
      spec,
      calc,
      parts,
      eprj3Path: eprjPath,
      gerberPath: gerberZip,
      projectVersion: '1.0.0',
      diskPcb: {
        detectedLayerCount: 2,
        hasSolidBottomGndPour: true,
        bottomNonGndTracks: 0,
        danglingPouredCount: 0,
        pourCount: 4,
        minTrackToTrackClearanceMil: 40,
        minTrackToCompPadMil: 12,
        minSwToFbMil: 84,
        fbTotalLenMil: 350,
        swTotalLenMil: 440,
        viaCountByNet: { GND: 30 },
        trunkMinWidthByNet: { VOUT: 40, VIN: 30 },
        components: [{ designator: 'C2', x: 945, y: 815 }, { designator: 'U1', x: 1110, y: 800 }],
        boardBounds: { x0: 0, y0: 0, x1: 2677, y1: 1339, widthMil: 2677, heightMil: 1339 },
      },
      safetyProfile: {
        insulationGrade: 'functional',
        overvoltageCategory: 'II',
        pollutionDegree: 2,
        materialGroup: 'IIIa',
        altitudeM: 2000,
        impulseVoltageV: 330,
        measuredAirClearanceMm: 1.0,
        measuredCreepageMm: 1.0,
        boardEdgeClearanceMm: 1.5,
        thetaJA: 45,
        thetaSource: 'datasheet',
        enclosureType: 'open_bench',
        airflow: 'natural',
        pcbMaterial: 'FR4-TG150',
        boardThicknessMm: 1.6,
        viaDrillMil: 12,
        viaPlatingUm: 20,
      },
    });
    assert.equal(report.summary.critical, 0);
    assert.equal(report.summary.unknown, 0);
    assert.ok(report.artifacts.pcbSha256);
    assert.ok(report.artifacts.gerberSha256);

    const safetyJsonPath = path.join(tmpDir, 'safety.json');
    fs.writeFileSync(safetyJsonPath, JSON.stringify(report, null, 2));

    // Step A: Without WARNING sign-off -> BLOCKED
    const rUnsigned = spawnSync(
      process.execPath,
      [binPath, 'export', '--eprj3', eprjPath, '--release', '--verify-only', '--safety-report', safetyJsonPath],
      { encoding: 'utf8' }
    );
    assert.equal(rUnsigned.status, 2, 'Unsigned WARNINGs must block formal release');
    assert.match(rUnsigned.stderr, /UNSIGNED_WARNINGS|SIGNOFF_MISSING_SIGNER/);

    // Step B: With explicit WARNING sign-off & unmodified PCB -> PASSES release verification!
    const warnings = report.findings.filter((f) => f.status === 'WARNING');
    const signOffPath = path.join(tmpDir, 'signoff.json');
    fs.writeFileSync(
      signOffPath,
      JSON.stringify({
        signer: 'Chief Power Engineer',
        acknowledgedWarnings: Object.fromEntries(warnings.map((w) => [w.id, 'Reviewed & scheduled for first-article lab test'])),
      })
    );
    const rSigned = spawnSync(
      process.execPath,
      [
        binPath, 'export', '--eprj3', eprjPath, '--release', '--verify-only',
        '--safety-report', safetyJsonPath, '--sign-off', signOffPath, '--project-version', '1.0.0',
      ],
      { encoding: 'utf8' }
    );
    assert.equal(rSigned.status, 0, `Signed unmodified board should pass release gate: ${rSigned.stderr}`);

    // Step C: NOW MODIFY THE PCB AFTER SAFETY AUDIT -> MUST BE BLOCKED!
    fs.appendFileSync(pcbPath, '["LINE","e_tamper",0,"SW",1,10,100,100,200,200]\n');
    const rTampered = spawnSync(
      process.execPath,
      [
        binPath, 'export', '--eprj3', eprjPath, '--release', '--verify-only',
        '--safety-report', safetyJsonPath, '--sign-off', signOffPath, '--project-version', '1.0.0',
      ],
      { encoding: 'utf8' }
    );
    assert.equal(rTampered.status, 2, 'Post-audit PCB modification MUST block formal release export');
    assert.match(rTampered.stderr, /PCB_MODIFIED_AFTER_AUDIT/);

    // Step D: Direct API check for version mismatch
    const vCheck = verifyReleaseSignOff({
      safetyReport: report,
      eprj3Path: eprjPath,
      gerberPath: gerberZip,
      signOff: JSON.parse(fs.readFileSync(signOffPath, 'utf8')),
      expectedProjectVersion: '2.0.0',
    });
    assert.equal(vCheck.ok, false);
    assert.ok(vCheck.failures.some((m) => m.includes('VERSION_MISMATCH')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI `powereda safety-audit` runs cleanly on fixture and exits 2 when blocking defects exist on non-fixture runs', () => {
  const binPath = path.join(__dirname, '..', 'bin', 'powereda.js');
  const fxPath = path.join(__dirname, '..', 'examples', 'case7-safety-flawed-boards', 'flawed_hv_insulation_and_protection.json');
  const r = spawnSync(process.execPath, [binPath, 'safety-audit', '--fixture', fxPath, '--quiet'], { encoding: 'utf8' });
  assert.equal(r.status, 0, `Fixture mode should exit 0 for inspection, got ${r.status}: ${r.stderr}`);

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
