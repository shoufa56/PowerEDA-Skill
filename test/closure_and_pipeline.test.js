'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { calculatePowerDesign } = require('../lib/calc');
const { resolveCustomPartSpec } = require('../lib/parts/lcsc-selector');
const { buildSchematicBlueprint, checkPolarityAndBusShorts, autoFixPolarityOrientation } = require('../lib/schematic/topologies');
const { verifyMatchedPinPolarity } = require('../lib/schematic/builder');
const { buildPowerPlacementPlan, estimateFootprintSizeMil, adaptPlacementPlan } = require('../lib/pcb/placer');
const { verifyExportedArtifact, packageFabDelivery, validateFabUploadDirectory } = require('../lib/eda/exporter');
const { analyzeEpcb2Geometry } = require('../lib/audit/epcb-parser');
const { auditPowerDesign } = require('../lib/audit/auditor');
const { evaluateEcoGate } = require('../lib/revise/reviser');
const { runSafetyReview, verifyReleaseSignOff } = require('../lib/safety');
const { runCircuitSimulation } = require('../lib/sim');
const { injectRelaxedConvergenceOptions } = require('../lib/sim/ngspice-runner');
const { buildAutoRemediationSpec, detectDanglingVias, runAutopilotPipeline } = require('../lib/pipeline/autopilot');

// Minimal ZIP writer for Gerber release-gate tests (stored, zero third-party deps)
function createMinimalZip(outPath, files) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.writeFileSync(outPath, Buffer.concat([...locals, centralBuf, eocd]));
}

function buildMinimalGerberFiles() {
  const fmt = (mm) => Math.round(mm * 10000);
  return {
    'Gerber_BoardOutlineLayer.GKO': [
      '%FSLAX44Y44*%', '%MOMM*%', '%ADD10C,0.100*%', 'D10*',
      `X0Y0D02*`, `X${fmt(68)}Y0D01*`, `X${fmt(68)}Y${fmt(34)}D01*`,
      `X0Y${fmt(34)}D01*`, `X0Y0D01*`, 'M02*',
    ].join('\n'),
    'Gerber_TopLayer.GTL': [
      '%TF.FileFunction,Copper,L1,Top*%', '%FSLAX44Y44*%', '%MOMM*%', '%ADD10C,0.500*%', 'D10*',
      `X${fmt(5)}Y${fmt(10)}D02*`, `X${fmt(20)}Y${fmt(10)}D01*`,
      `X${fmt(5)}Y${fmt(12.5)}D02*`, `X${fmt(20)}Y${fmt(12.5)}D01*`, 'M02*',
    ].join('\n'),
    'Gerber_BottomLayer.GBL': [
      '%TF.FileFunction,Copper,L2,Bot*%', '%FSLAX44Y44*%', '%MOMM*%', '%ADD10C,0.500*%', 'D10*',
      `X${fmt(6)}Y${fmt(6)}D02*`, `X${fmt(60)}Y${fmt(6)}D01*`, 'M02*',
    ].join('\n'),
    'Gerber_TopSolderMaskLayer.GTS': '%FSLAX44Y44*%\n%MOMM*%\nM02*\n',
    'Gerber_BottomSolderMaskLayer.GBS': '%FSLAX44Y44*%\n%MOMM*%\nM02*\n',
    'Gerber_TopSilkscreenLayer.GTO': '%FSLAX44Y44*%\n%MOMM*%\nM02*\n',
    'Gerber_BottomSilkscreenLayer.GBO': '%FSLAX44Y44*%\n%MOMM*%\nM02*\n',
    'Drill_PTH_Through.DRL': 'M48\nMETRIC,TZ\nT1C0.300\n%\nT1\nX015000Y015000\nM30\n',
  };
}

// =========================================================================
// P0-1: ECO exit-code gate alignment with real ecoReport fields
// =========================================================================
test('P0-1: evaluateEcoGate fails closed on actual ecoReport fields (auditAfterUnderNewSpec, pcbEcoVerification, schematicEcoVerification)', () => {
  // 1. Real ecoReport with CRITICAL audit finding -> MUST FAIL
  const critEco = {
    auditAfterUnderNewSpec: { critical: 2, warning: 0, pass: 10, verdict: 'CRITICAL_FAIL' },
    pcbEcoVerification: { ratlinesTotal: 0, drcCount: 0, collisionCount: 0 },
  };
  const r1 = evaluateEcoGate(critEco);
  assert.equal(r1.ok, false);
  assert.ok(r1.failures.some((f) => f.includes('afterAudit.critical=2')));

  // 2. Real ecoReport with PCB ratlines, DRC errors, and body collisions -> MUST FAIL
  const pcbBadEco = {
    auditAfterUnderNewSpec: { critical: 0, warning: 0, pass: 12 },
    schematicEcoVerification: { errors: [], disconnectedAfterEco: [{ ref: 'L1', connectedPins: 1 }], drcErrorCount: 1, overlapCount: 0 },
    pcbEcoVerification: { ratlinesTotal: 3, drcCount: 4, collisionCount: 1, failedConnections: 2 },
  };
  const r2 = evaluateEcoGate(pcbBadEco);
  assert.equal(r2.ok, false);
  assert.ok(r2.failures.includes('schEco.disconnected=1'));
  assert.ok(r2.failures.includes('schEco.drcErrors=1'));
  assert.ok(r2.failures.includes('ratlines=3'));
  assert.ok(r2.failures.includes('drc=4'));
  assert.ok(r2.failures.includes('collisions=1'));
  assert.ok(r2.failures.includes('failedConnections=2'));

  // 3. Missing audit/PCB sections -> fail-closed (NEVER silently ok)
  const missingEco = {};
  const r3 = evaluateEcoGate(missingEco);
  assert.equal(r3.ok, false);
  assert.ok(r3.failures.includes('afterAudit.missing'));
  assert.ok(r3.failures.includes('pcbEcoVerification.missing'));

  // 4. Clean ECO report -> PASS
  const cleanEco = {
    auditAfterUnderNewSpec: { critical: 0, warning: 0, pass: 14 },
    schematicEcoVerification: { errors: [], disconnectedAfterEco: [], drcErrorCount: 0, overlapCount: 0 },
    pcbEcoVerification: { ratlinesTotal: 0, drcCount: 0, collisionCount: 0, failedConnections: 0, acuteAngles: 0, oddAngles: 0, remainingDangling: 0 },
  };
  const r4 = evaluateEcoGate(cleanEco);
  assert.equal(r4.ok, true);
  assert.deepEqual(r4.failures, []);
});

// =========================================================================
// P0-2: NGSpice simulation wired into safety review & formal release gate
// =========================================================================
test('P0-2: Safety review & formal release gate enforce NGSpice simulation verdict, anti-tamper SHA-256, and CLI --require-sim', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-p02-sim-gate-'));
  try {
    const binPath = path.join(__dirname, '..', 'bin', 'powereda.js');
    const projDir = path.join(tmpDir, 'SimGateBoard');
    fs.mkdirSync(path.join(projDir, 'pcb'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'sch'), { recursive: true });
    const eprjPath = path.join(projDir, 'SimGateBoard.eprj3');
    fs.writeFileSync(eprjPath, JSON.stringify({ name: 'SimGateBoard' }));
    fs.writeFileSync(path.join(projDir, 'pcb', 'board.epcb2'), '["DOCTYPE","PCB","1.0"]\n');
    fs.writeFileSync(path.join(projDir, 'sch', 'main.esch2'), '["DOCTYPE","SCH","1.0"]\n');

    const gerberZip = path.join(tmpDir, 'SimGateBoard_Gerber.zip');
    createMinimalZip(gerberZip, buildMinimalGerberFiles());

    const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 };
    const calc = calculatePowerDesign(spec);
    const parts = buildSchematicBlueprint(calc).parts;

    // Run real bundled WASM NGSpice simulation
    const simDir = path.join(tmpDir, 'sim');
    const simReport = runCircuitSimulation({ spec, calc, outDir: simDir });
    const simPath = path.join(simDir, 'simulation.json');
    fs.writeFileSync(simPath, JSON.stringify(simReport, null, 2));
    assert.ok(['SIM_PASS', 'SIM_WARNING'].includes(simReport.verdict), `Expected executed WASM sim, got ${simReport.verdict}`);

    const baseReviewArgs = {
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
    };

    // 1. SIM_FAIL -> SIM-01 CRITICAL & safety BLOCKED
    const failSim = { ...simReport, verdict: 'SIM_FAIL' };
    const repFail = runSafetyReview({ ...baseReviewArgs, simReport: failSim });
    const sim01Fail = repFail.findings.find((f) => f.id === 'SIM-01');
    assert.equal(sim01Fail.status, 'CRITICAL');
    assert.equal(repFail.summary.releaseDecision, 'BLOCKED');

    // 2. SIM_INCOMPLETE -> SIM-01 UNKNOWN & safety BLOCKED
    const incSim = { ...simReport, verdict: 'SIM_INCOMPLETE' };
    const repInc = runSafetyReview({ ...baseReviewArgs, simReport: incSim });
    const sim01Inc = repInc.findings.find((f) => f.id === 'SIM-01');
    assert.equal(sim01Inc.status, 'UNKNOWN');
    assert.equal(repInc.summary.releaseDecision, 'BLOCKED');

    // 3. Topology mismatch (boost sim applied to buck board) -> SIM-01 CRITICAL
    const wrongTopoSim = { ...simReport, topology: 'boost' };
    const repMismatch = runSafetyReview({ ...baseReviewArgs, simReport: wrongTopoSim });
    assert.equal(repMismatch.findings.find((f) => f.id === 'SIM-01').status, 'CRITICAL');

    // 4. Real executed sim -> bound SHA-256 & passes formal release gate when WARNINGs signed off
    const repOk = runSafetyReview({ ...baseReviewArgs, simReportPath: simPath });
    assert.ok(repOk.artifacts.simReportSha256);
    assert.equal(repOk.summary.critical, 0);
    assert.equal(repOk.summary.unknown, 0);

    const safetyJsonPath = path.join(tmpDir, 'safety.json');
    fs.writeFileSync(safetyJsonPath, JSON.stringify(repOk, null, 2));
    const warnings = repOk.findings.filter((f) => f.status === 'WARNING');
    const signOffPath = path.join(tmpDir, 'signoff.json');
    fs.writeFileSync(
      signOffPath,
      JSON.stringify({
        signer: 'Lead Power Engineer',
        acknowledgedWarnings: Object.fromEntries(warnings.map((w) => [w.id, 'Reviewed & approved for proto fab'])),
      })
    );

    const rPass = spawnSync(
      process.execPath,
      [
        binPath, 'export', '--eprj3', eprjPath, '--release', '--verify-only', '--require-sim',
        '--safety-report', safetyJsonPath, '--sim-report', simPath, '--sign-off', signOffPath, '--project-version', '1.0.0',
      ],
      { encoding: 'utf8' }
    );
    assert.equal(rPass.status, 0, `Signed release with valid sim should pass: ${rPass.stderr}`);

    // 5. Tamper with simulation.json after safety audit -> BLOCKED (SIM_REPORT_MODIFIED_AFTER_AUDIT)
    fs.appendFileSync(simPath, '\n');
    const rTamper = spawnSync(
      process.execPath,
      [
        binPath, 'export', '--eprj3', eprjPath, '--release', '--verify-only', '--require-sim',
        '--safety-report', safetyJsonPath, '--sim-report', simPath, '--sign-off', signOffPath, '--project-version', '1.0.0',
      ],
      { encoding: 'utf8' }
    );
    assert.equal(rTamper.status, 2);
    assert.match(rTamper.stderr, /SIM_REPORT_MODIFIED_AFTER_AUDIT/);

    // 6. requireSimulation=true with no sim report -> BLOCKED (SIM_REPORT_MISSING)
    const repNoSim = runSafetyReview(baseReviewArgs);
    const gateNoSim = verifyReleaseSignOff({
      safetyReport: repNoSim,
      eprj3Path: eprjPath,
      gerberPath: gerberZip,
      requireSimulation: true,
      signOff: JSON.parse(fs.readFileSync(signOffPath, 'utf8')),
      expectedProjectVersion: '1.0.0',
    });
    assert.equal(gateNoSim.ok, false);
    assert.ok(gateNoSim.failures.some((f) => f.includes('SIM_REPORT_MISSING')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// P1-1: Free IC selection wired through calc -> schematic blueprint
// =========================================================================
test('P1-1: Free IC selection hydrates calc parameters, dynamically maps pins, and rejects C99 pseudo-IDs', () => {
  // 1. Custom Buck IC (MP2359-style) with different Vref, Fsw, and custom pinMap
  const customBuckSpec = {
    topology: 'buck',
    vinMin: 10,
    vinNom: 12,
    vinMax: 18,
    vout: 5,
    iout: 1.0,
    ic: {
      supplierId: 'C14259',
      name: 'MP2359DJ-LF-Z',
      footprint: 'SOT-23-6',
      ratings: { vinMaxV: 24, ioutMaxA: 1.2, fswKHz: 1400, vrefV: 0.81, thetaJA: 110 },
      pinMap: { BST: '1', GND: '2', FB: '3', EN: '4', VIN: '5', SW: '6' },
    },
  };
  const calc = calculatePowerDesign(customBuckSpec);
  assert.equal(calc.spec.vref, 0.81, 'calc must inherit custom IC vrefV');
  assert.equal(calc.spec.fswKHz, 1400, 'calc must inherit custom IC fswKHz');
  assert.equal(calc.spec.icAbsMaxV, 24, 'calc must inherit custom IC vinMaxV');

  const bp = buildSchematicBlueprint(calc);
  const u1 = bp.parts.find((p) => p.ref === 'U1');
  assert.equal(u1.supplierId, 'C14259');
  assert.equal(u1.name, 'MP2359DJ-LF-Z');

  // Verify U1 pin matchers reflect the custom IC's pinMap, NOT TPS54302's hardcoded pins!
  const u1Conns = bp.connections.filter((c) => c[0] === 'U1');
  assert.equal(u1Conns.find((c) => c[2] === 'BST')[1], 'BST|BOOT|CB|1');
  assert.equal(u1Conns.find((c) => c[2] === 'GND')[1], 'GND|PGND|AGND|2');
  assert.equal(u1Conns.find((c) => c[2] === 'FB')[1], 'FB|VFB|3');
  assert.equal(u1Conns.find((c) => c[2] === 'EN')[1], 'EN|SHDN|CE|4');
  assert.equal(u1Conns.find((c) => c[2] === 'VIN')[1], 'VIN|IN|PVIN|5');
  assert.equal(u1Conns.find((c) => c[2] === 'SW')[1], 'SW|LX|PH|6');

  // 2. Custom Buck IC without bootstrap capacitor & without pinMap -> omits C3 and uses name-only matchers (no stale TPS54302 numbers)
  const noBstCalc = calculatePowerDesign({
    topology: 'buck',
    vinMin: 10,
    vinNom: 12,
    vinMax: 16,
    vout: 5,
    iout: 1.5,
    ic: { supplierId: 'C77889', name: 'CUSTOM-PMOS-BUCK', hasBootstrap: false, ratings: { vrefV: 0.8, fswKHz: 500 } },
  });
  const noBstBp = buildSchematicBlueprint(noBstCalc);
  assert.equal(noBstBp.parts.find((p) => p.ref === 'C3'), undefined, 'hasBootstrap:false must omit C3');
  assert.equal(noBstBp.connections.find((c) => c[0] === 'U1' && c[2] === 'SW')[1], 'SW|LX|PH');

  // 3. C99 pseudo-ID MUST be rejected in both validatePowerSpec and resolveCustomPartSpec
  assert.throws(() => calculatePowerDesign({ topology: 'buck', vinNom: 12, vout: 5, iout: 1, ic: { supplierId: 'C9912345' } }), /C99/);
  assert.throws(() => resolveCustomPartSpec('C9900001', null), /C99/);
});

// =========================================================================
// P1-2: Unified end-to-end autopilot pipeline (Design -> Sim -> Audit -> Remediate -> Re-Verify)
// =========================================================================
test('P1-2: Unified autopilot pipeline runs offline closed-loop (Design -> Sim -> Audit -> Auto-Remediate -> Re-Verify) and CLI exits cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-p12-pipeline-'));
  try {
    // 1. Unit check on auto-remediation planner (shoot-through -> increases dead-time; ripple -> tightens rippleRatio)
    const hbRem = buildAutoRemediationSpec({
      spec: { topology: 'halfbridge', vbusNom: 80, iout: 30, fswKHz: 25, deadTimeMinNs: 400 },
      calc: { topology: 'halfbridge' },
      simReport: { corners: [{ analysis: { findings: [{ id: 'SIM-HB-SHOOT', severity: 'FAIL', detail: '检测到直通重叠' }] } }] },
    });
    assert.equal(hbRem.changed, true);
    assert.equal(hbRem.nextSpec.deadTimeMinNs, 600);

    // 2. Full offline autopilot pipeline on Buck 12V->5V/2A
    const spec = {
      name: 'AutoBuckDemo',
      topology: 'buck',
      vinMin: 10.5,
      vinNom: 12,
      vinMax: 15,
      vout: 5,
      iout: 2,
      fswKHz: 400,
    };
    const outDir = path.join(tmpDir, 'run_api');
    const report = await runAutopilotPipeline({ spec, outDir, offline: true });

    assert.equal(report.schemaVersion, 'powereda-pipeline/v1');
    assert.equal(report.mode, 'offline');
    assert.equal(report.gatePassed, true, `Expected offline pipeline gatePassed, got failures: ${report.gateFailures.join(', ')}`);
    assert.ok(['PIPELINE_PASS', 'PIPELINE_CONDITIONAL_HOLD'].includes(report.verdict));
    assert.ok(['SIM_PASS', 'SIM_WARNING'].includes(report.final.simVerdict));
    assert.ok(fs.existsSync(report.reportJsonPath));
    assert.ok(fs.existsSync(report.reportMdPath));
    assert.ok(fs.existsSync(report.artifacts.simReportPath));
    assert.ok(fs.existsSync(report.artifacts.auditReportPath));
    assert.ok(fs.existsSync(report.artifacts.safetyReportPath));

    // 3. CLI `powereda pipeline --spec ... --offline --quiet` end-to-end execution
    const binPath = path.join(__dirname, '..', 'bin', 'powereda.js');
    const specPath = path.join(tmpDir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));
    const cliOutDir = path.join(tmpDir, 'run_cli');
    const rCli = spawnSync(
      process.execPath,
      [binPath, 'pipeline', '--spec', specPath, '--out-dir', cliOutDir, '--offline', '--quiet'],
      { encoding: 'utf8' }
    );
    assert.equal(rCli.status, 0, `CLI pipeline should exit 0, got ${rCli.status}: ${rCli.stderr}`);
    assert.ok(fs.existsSync(path.join(cliOutDir, 'pipeline_report.json')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// Adaptability: custom board size, swapped large packages & extra custom refs
// =========================================================================
test('Placer adaptability: custom boardOutlineMil, large footprint swaps & added custom parts resolve with 0 collisions', () => {
  // 1. Dimensional parser from JLCEDA footprint names
  const indSz = estimateFootprintSizeMil('IND-SMD_L8.0-W8.0');
  assert.ok(indSz.widthMil >= 330 && indSz.heightMil >= 330);
  const capThSz = estimateFootprintSizeMil('CAP-TH_BD16.0-P7.50');
  assert.ok(capThSz.widthMil >= 650);

  // 2. Buck with custom enlarged board, oversized C4/C5 packages, and an added custom component R_COMP
  const spec = {
    topology: 'buck',
    vinMin: 10.5,
    vinNom: 12,
    vinMax: 15,
    vout: 5,
    iout: 2,
    boardOutlineMil: { width: 3200, height: 1700 },
  };
  const calc = calculatePowerDesign(spec);
  const bp = buildSchematicBlueprint(calc);
  const mutatedParts = bp.parts.map((p) => {
    if (p.ref === 'C4' || p.ref === 'C5') return { ...p, footprint: 'CAP-TH_BD10.0-P5.0' };
    return p;
  });
  mutatedParts.push({ ref: 'R_COMP', role: '自定义补偿电阻', category: 'resistor', footprint: 'R0805', pcbZone: 'feedback' });

  const plan = buildPowerPlacementPlan('buck', calc, mutatedParts);
  assert.equal(plan.board.width, 3200);
  assert.equal(plan.board.height, 1700);
  assert.ok(plan.placements.R_COMP, 'Newly added custom ref R_COMP must be auto-placed');
  assert.equal(plan.adaptabilitySummary.scaledFromDefault, true);
  assert.deepEqual(plan.adaptabilitySummary.addedCustomRefs, ['R_COMP']);
  assert.equal(plan.adaptabilitySummary.remainingCollisions, 0, 'Must resolve all package collisions after swap');
  assert.ok(plan.adaptabilitySummary.minEstimatedGapMil >= 35, `Expected gap >= 35mil, got ${plan.adaptabilitySummary.minEstimatedGapMil}`);
});

// =========================================================================
// Auto-checks & bounded auto-repair: polarity reversal, dangling vias, convergence & remediation
// =========================================================================
test('Auto-checks & bounded auto-repair: catches & fixes reversed cap/TVS polarity, detects dangling vias & triggers board/copper remediation', () => {
  // 1. Reversed electrolytic cap & TVS + same-net short
  const badBlueprint = {
    parts: [
      { ref: 'C1', name: 'EL-CAP', category: 'capacitor', ratings: { type: 'ELECTROLYTIC' } },
      { ref: 'D4', name: 'SMCJ85A', category: 'tvs', ratings: {} },
      { ref: 'R9', name: 'RES', category: 'resistor', ratings: {} },
    ],
    connections: [
      ['C1', '+|1', 'PGND', 'GND'],
      ['C1', '-|2', 'VBUS', 'PWR'],
      ['D4', 'A|2', 'VBUS', 'PWR'],
      ['D4', 'K|1', 'PGND', 'GND'],
      ['R9', '1', 'VBUS', 'PWR'],
      ['R9', '2', 'VBUS', 'PWR'],
    ],
  };
  const polCheck = checkPolarityAndBusShorts(badBlueprint);
  assert.equal(polCheck.ok, false);
  assert.ok(polCheck.issues.some((i) => i.id === 'POL-CAP-01' && i.ref === 'C1'));
  assert.ok(polCheck.issues.some((i) => i.id === 'POL-TVS-01' && i.ref === 'D4'));
  assert.ok(polCheck.issues.some((i) => i.id === 'POL-SHORT-01' && i.ref === 'R9' && i.autoFixable === false));

  const fixed = autoFixPolarityOrientation(badBlueprint);
  assert.equal(fixed.fixed.length, 2, 'Should auto-swap C1 and D4 polarized pins');
  assert.equal(fixed.remainingIssues.length, 1, 'Non-fixable same-net short on R9 must remain flagged');
  assert.equal(fixed.remainingIssues[0].id, 'POL-SHORT-01');

  // 2. Exact-geometry dangling via detection: diagonal track AABB corner MUST NOT false-connect!
  const dv = detectDanglingVias(
    [
      { x: 500, y: 500, net: 'GND', outerDiaMil: 24 },   // inside pour -> OK
      { x: 200, y: 200, net: 'VBUS', outerDiaMil: 24 },  // truly on diagonal (0,0)->(400,400) -> OK
      { x: 380, y: 20, net: 'VBUS', outerDiaMil: 24 },   // inside diagonal AABB but ~254mil off track -> DANGLING!
    ],
    [{ net: 'VBUS', x1: 0, y1: 0, x2: 400, y2: 400, widthMil: 20 }],
    [{ net: 'GND', x0: 400, y0: 400, x1: 800, y1: 800 }]
  );
  assert.equal(dv.count, 1, 'Via at diagonal track AABB corner must be flagged as dangling');
  assert.equal(dv.dangling[0].x, 380);
  assert.equal(dv.dangling[0].y, 20);

  // 3. Convergence fallback options injection
  const relaxed = injectRelaxedConvergenceOptions('* test\nR1 1 0 1k\n.end\n');
  assert.match(relaxed, /\.options method=gear/);

  // 4. Real `auditPowerDesign` finding schema uses `severity` (NOT `status`) -> MUST trigger auto-remediation!
  const flawedFx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'examples', 'case4-flawed-board-audit', 'flawed_buck.json'), 'utf8'));
  const realAudit = auditPowerDesign(flawedFx);
  assert.ok(realAudit.findings.some((f) => f.severity === 'CRITICAL' && !f.status), 'Real auditor emits severity, not status');
  const remFromRealAudit = buildAutoRemediationSpec({
    spec: { topology: 'buck', vinNom: 12, vout: 5, iout: 2, copperOz: 1 },
    calc: { topology: 'buck' },
    auditReport: realAudit,
  });
  assert.equal(remFromRealAudit.changed, true, 'Auto-remediation must react to real auditor severity:CRITICAL');
  assert.equal(remFromRealAudit.nextSpec.copperOz, 2);

  // 5. Explicit `severity: CRITICAL` for PCB-02 / DFM-01 triggers board expansion, strictly capped by maxBoardSizeMm (100mm = 3937mil)
  const remCapped = buildAutoRemediationSpec({
    spec: {
      topology: 'halfbridge', vbusNom: 80, iout: 5, fswKHz: 25, copperOz: 2,
      boardOutlineMil: { width: 3860, height: 3540 },
      maxBoardSizeMm: { width: 100, height: 100 },
    },
    calc: { topology: 'halfbridge' },
    auditReport: {
      findings: [{ id: 'PCB-02', severity: 'CRITICAL', title: '高压间距不足' }],
    },
  });
  assert.equal(remCapped.changed, true);
  assert.ok(remCapped.nextSpec.boardOutlineMil.width <= 3937, `Width must respect 100mm (3937mil) cap, got ${remCapped.nextSpec.boardOutlineMil.width}`);
  assert.ok(remCapped.nextSpec.boardOutlineMil.height <= 3937, `Height must respect 100mm (3937mil) cap, got ${remCapped.nextSpec.boardOutlineMil.height}`);

  // When already at 100mm cap, MUST NOT expand beyond cap
  const remAtCap = buildAutoRemediationSpec({
    spec: {
      topology: 'halfbridge', vbusNom: 80, iout: 5, fswKHz: 25, copperOz: 2,
      boardOutlineMil: { width: 3937, height: 3937 },
      maxBoardSizeMm: 100,
    },
    calc: { topology: 'halfbridge' },
    auditReport: {
      findings: [{ id: 'DFM-01', severity: 'CRITICAL', title: '器件实体碰撞' }],
    },
  });
  assert.equal(remAtCap.changed, false);
  assert.ok(remAtCap.blockedActions.some((b) => b.rule === 'AUTO-BOARD-01'));
});

// =========================================================================
// v0.10.1 Real-data regressions: bottomPours scaling, strict Gerber, live symbol polarity, main-flow PCB-04
// =========================================================================
test('v0.10.1 regressions: external-sense bottomPours stay inside custom board, README.txt+epcb2 fails Gerber, live symbol polarity & main-flow PCB-04 dangling via', () => {
  // 1. External-sense half-bridge with custom board 3600x3400mil -> ALL pours (top, inner, bottom) & via fence stay within [0..W, 0..H]
  const extSpec = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'examples', 'case6-halfbridge-80v-30a-eg2106', 'spec-external.json'), 'utf8')
  );
  extSpec.boardOutlineMil = { width: 3600, height: 3400 };
  const extCalc = calculatePowerDesign(extSpec);
  const extPlan = buildPowerPlacementPlan('halfbridge', extCalc, buildSchematicBlueprint(extCalc).parts);
  assert.equal(extPlan.board.width, 3600);
  assert.equal(extPlan.board.height, 3400);
  for (const layerName of ['topPours', 'innerPours', 'bottomPours']) {
    for (const p of extPlan[layerName] || []) {
      assert.ok(p.x0 >= 0 && p.x1 <= 3600, `${layerName}.${p.label} X=[${p.x0},${p.x1}] exceeded 3600mil`);
      assert.ok(p.y0 >= 0 && p.y1 <= 3400, `${layerName}.${p.label} Y=[${p.y0},${p.y1}] exceeded 3400mil`);
    }
  }
  assert.ok((extPlan.bottomPours || []).length > 0, 'Half-bridge must have bottomPours verified');
  assert.ok(extPlan.perimeterViaFence.splitNetAtX <= 3600);

  // 2. Live symbol pin polarity check catches swapped symbol pin names
  const livePol = verifyMatchedPinPolarity(
    {
      parts: [
        { ref: 'C1', category: 'capacitor', ratings: { type: 'ELECTROLYTIC' } },
        { ref: 'D4', category: 'tvs', ratings: {} },
      ],
    },
    [
      { ref: 'C1', net: 'PGND', kind: 'GND', pin: { pinName: '+', pinNumber: '1' } },
      { ref: 'C1', net: 'VBUS', kind: 'PWR', pin: { pinName: '-', pinNumber: '2' } },
      { ref: 'D4', net: 'VBUS', kind: 'PWR', pin: { pinName: 'A', pinNumber: '2' } },
      { ref: 'D4', net: 'PGND', kind: 'GND', pin: { pinName: 'K', pinNumber: '1' } },
    ]
  );
  assert.equal(livePol.ok, false);
  assert.ok(livePol.issues.some((i) => i.id === 'LIVE-POL-CAP-01'));
  assert.ok(livePol.issues.some((i) => i.id === 'LIVE-POL-TVS-01'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-v0101-reg-'));
  try {
    // 3. Exact reproduced bug: check.zip containing ONLY board.epcb2 + README.txt MUST fail Gerber validation!
    const badCheckZip = path.join(tmpDir, 'check.zip');
    createMinimalZip(badCheckZip, {
      'board.epcb2': '["DOCTYPE","PCB","1.0"]\n',
      'README.txt': 'This is NOT a Gerber drill file!\n',
    });
    const badRes = verifyExportedArtifact(badCheckZip, 'gerber');
    assert.equal(badRes.valid, false, 'check.zip with board.epcb2 + README.txt MUST fail Gerber validation');
    assert.ok(badRes.errors.some((e) => /EDA project source files/i.test(e)));
    assert.ok(badRes.errors.some((e) => /missing mandatory manufacturing layer/i.test(e)));

    // 4. 4-layer Gerber check requires G1 & G2 inner copper layers
    const twoLayerZip = path.join(tmpDir, 'two_layer_Gerber.zip');
    createMinimalZip(twoLayerZip, buildMinimalGerberFiles());
    assert.equal(verifyExportedArtifact(twoLayerZip, 'gerber', { expectedLayers: 2 }).valid, true);
    const missingInner = verifyExportedArtifact(twoLayerZip, 'gerber', { expectedLayers: 4 });
    assert.equal(missingInner.valid, false, '4-layer board Gerber missing G1/G2 must fail');
    assert.ok(missingInner.errors.some((e) => /G1.*G2/.test(e)));

    const fourLayerZip = path.join(tmpDir, 'four_layer_Gerber.zip');
    createMinimalZip(fourLayerZip, {
      ...buildMinimalGerberFiles(),
      'Gerber_InnerLayer1.G1': '%FSLAX44Y44*%\n%MOMM*%\n%ADD10C,0.500*%\nD10*\nX60000Y60000D02*\nX200000Y60000D01*\nM02*\n',
      'Gerber_InnerLayer2.G2': '%FSLAX44Y44*%\n%MOMM*%\n%ADD10C,0.500*%\nD10*\nX60000Y80000D02*\nX200000Y80000D01*\nM02*\n',
    });
    assert.equal(verifyExportedArtifact(fourLayerZip, 'gerber', { expectedLayers: 4 }).valid, true);

    // 4b. v0.10.2 P0 regression: 0-byte blank Gerber files MUST fail content validation!
    const blankZip = path.join(tmpDir, 'blank_Gerber.zip');
    createMinimalZip(blankZip, {
      'blank.GTL': '',
      'blank.GBL': '',
      'blank.G1': '',
      'blank.G2': '',
      'blank.GKO': '',
      'blank.DRL': '',
    });
    const blankRes = verifyExportedArtifact(blankZip, 'gerber', { expectedLayers: 4 });
    assert.equal(blankRes.valid, false, '0-byte blank Gerber archive MUST be rejected');
    assert.ok(blankRes.errors.some((e) => /empty \(0 bytes\)/i.test(e)));

    // 4c. Header-only Gerber files with 0 drawable primitives / 0 drill holes MUST fail!
    const shellZip = path.join(tmpDir, 'shell_Gerber.zip');
    createMinimalZip(shellZip, {
      'shell.GTL': '%FSLAX44Y44*%\n%MOMM*%\nM02*\n',
      'shell.GBL': '%FSLAX44Y44*%\n%MOMM*%\nM02*\n',
      'shell.GKO': '%FSLAX44Y44*%\n%MOMM*%\nM02*\n',
      'shell.DRL': 'M48\nMETRIC,TZ\n%\nM30\n',
    });
    const shellRes = verifyExportedArtifact(shellZip, 'gerber', { expectedLayers: 2 });
    assert.equal(shellRes.valid, false, 'Header-only Gerber with 0 primitives/holes MUST be rejected');
    assert.ok(shellRes.errors.some((e) => /0 drawable copper\/outline primitives/i.test(e)));
    assert.ok(shellRes.errors.some((e) => /0 drill holes\/slots/i.test(e)));

    // 4d. v0.10.2 P0 regression: auto-expand on external-sense half-bridge without explicit boardOutlineMil
    //     MUST read actual default board (3860x3540mil) and NEVER shrink it to Buck's 2948x1474!
    const rawExtSpec = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'examples', 'case6-halfbridge-80v-30a-eg2106', 'spec-external.json'), 'utf8')
    );
    delete rawExtSpec.boardOutlineMil;
    const remExt = buildAutoRemediationSpec({
      spec: rawExtSpec,
      auditReport: { findings: [{ id: 'PCB-02', severity: 'CRITICAL', title: '高压间距不足' }] },
    });
    assert.equal(remExt.changed, true);
    const boardAct = remExt.actions.find((a) => a.rule === 'AUTO-BOARD-01');
    assert.deepEqual(boardAct.before, { width: 3860, height: 3540 });
    assert.ok(boardAct.after.width > 3860 && boardAct.after.height > 3540, `Board must EXPAND, got ${JSON.stringify(boardAct.after)}`);

    const remExt100mm = buildAutoRemediationSpec({
      spec: { ...rawExtSpec, maxBoardSizeMm: 100 },
      auditReport: { findings: [{ id: 'PCB-02', severity: 'CRITICAL', title: '高压间距不足' }] },
    });
    const boardAct100 = remExt100mm.actions.find((a) => a.rule === 'AUTO-BOARD-01');
    assert.ok(boardAct100.after.width > 3860 && boardAct100.after.width <= 3937);
    assert.ok(boardAct100.after.height > 3540 && boardAct100.after.height <= 3937);

    // 5. Real .eprj3/.epcb2 main-flow dangling & ambiguous via detection (0 / 0.15 / 0.5 / 1.5 mil gaps!)
    //    Horizontal track y=0, width=20 (halfW=10), via dia=24 (r=12) -> exact contact at y=22.0
    const gapCheck = detectDanglingVias(
      [
        { x: 100, y: 22.0, net: 'VOUT', outerDiaMil: 24 },  // gap = 0.0 mil -> CONNECTED
        { x: 150, y: 22.15, net: 'VOUT', outerDiaMil: 24 }, // gap = 0.15 mil -> UNKNOWN
        { x: 200, y: 22.5, net: 'VOUT', outerDiaMil: 24 },  // gap = 0.5 mil -> DANGLING (no 1mil tolerance escape!)
        { x: 250, y: 23.5, net: 'VOUT', outerDiaMil: 24 },  // gap = 1.5 mil -> DANGLING
      ],
      [{ net: 'VOUT', x1: 0, y1: 0, x2: 400, y2: 0, widthMil: 20 }],
      []
    );
    assert.equal(gapCheck.unknownCount, 1, '0.15mil boundary gap must be flagged UNKNOWN');
    assert.equal(gapCheck.count, 2, '0.5mil and 1.5mil gaps must both be flagged DANGLING');
    assert.deepEqual(gapCheck.dangling.map((v) => v.x), [200, 250]);

    const projDir = path.join(tmpDir, 'DanglingViaBoard');
    fs.mkdirSync(path.join(projDir, 'pcb'), { recursive: true });
    const eprjPath = path.join(projDir, 'DanglingViaBoard.eprj3');
    const epcbPath = path.join(projDir, 'pcb', 'board.epcb2');
    fs.writeFileSync(eprjPath, '{}');
    const epcbLines = [
      '{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"p1"}|',
      '{"type":"LINE","ticket":2,"id":"l1"}||{"layerId":1,"netName":"VOUT","startX":0,"startY":0,"endX":400,"endY":0,"width":20}|',
      // Via 1: 0 mil gap -> CONNECTED
      '{"type":"VIA","ticket":3,"id":"v1"}||{"netName":"VOUT","centerX":100,"centerY":22,"viaDiameter":24,"holeDiameter":12}|',
      // Via 2: 0.15 mil boundary gap -> UNKNOWN
      '{"type":"VIA","ticket":4,"id":"v2"}||{"netName":"VOUT","centerX":150,"centerY":22.15,"viaDiameter":24,"holeDiameter":12}|',
      // Via 3: 0.5 mil air gap -> DANGLING (previously missed by +1.0mil tolerance!)
      '{"type":"VIA","ticket":5,"id":"v3"}||{"netName":"VOUT","centerX":200,"centerY":22.5,"viaDiameter":24,"holeDiameter":12}|',
      // Via 4: 1.5 mil air gap -> DANGLING
      '{"type":"VIA","ticket":6,"id":"v4"}||{"netName":"VOUT","centerX":250,"centerY":23.5,"viaDiameter":24,"holeDiameter":12}|',
    ];
    fs.writeFileSync(epcbPath, epcbLines.join('\n') + '\n');

    const geom = analyzeEpcb2Geometry(epcbPath);
    assert.equal(geom.viaCount, 4);
    assert.equal(geom.ambiguousViaCount, 1, '0.15mil gap on .epcb2 must be classified UNKNOWN');
    assert.equal(geom.danglingViaCount, 2, '0.5mil and 1.5mil gaps on .epcb2 must both be DANGLING');

    const auditRep = auditPowerDesign({
      spec: { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400 },
      eprj3Path: eprjPath,
    });
    const pcb04 = auditRep.findings.find((f) => f.id === 'PCB-04');
    assert.ok(pcb04, 'Main-flow auditPowerDesign must report PCB-04 for dangling/ambiguous vias on disk .epcb2');
    assert.equal(pcb04.severity, 'CRITICAL', 'Confirmed disconnected dangling vias MUST be elevated to CRITICAL');
    assert.match(pcb04.measured, /已确认悬空\(CRITICAL\)=2/);
    assert.match(pcb04.measured, /UNKNOWN\)=1/);

    // 5b. Boundary-only (0.15mil UNKNOWN, 0 confirmed dangling) -> PCB-04 stays WARNING (distinct from CRITICAL)
    const epcbUnknownOnly = path.join(projDir, 'pcb', 'board.epcb2');
    fs.writeFileSync(epcbUnknownOnly, [
      '{"type":"DOCHEAD","ticket":1,"id":"DOCHEAD"}||{"docType":"PCB","uuid":"p1"}|',
      '{"type":"LINE","ticket":2,"id":"l1"}||{"layerId":1,"netName":"VOUT","startX":0,"startY":0,"endX":400,"endY":0,"width":20}|',
      '{"type":"VIA","ticket":3,"id":"v1"}||{"netName":"VOUT","centerX":150,"centerY":22.15,"viaDiameter":24,"holeDiameter":12}|',
    ].join('\n') + '\n');
    const auditUnknownOnly = auditPowerDesign({
      spec: { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400 },
      eprj3Path: eprjPath,
    });
    const pcb04Warn = auditUnknownOnly.findings.find((f) => f.id === 'PCB-04');
    assert.ok(pcb04Warn);
    assert.equal(pcb04Warn.severity, 'WARNING', 'Boundary-only ambiguous via MUST be WARNING/UNKNOWN, not CRITICAL');
    assert.match(pcb04Warn.measured, /已确认悬空\(CRITICAL\)=0/);
    assert.match(pcb04Warn.measured, /UNKNOWN\)=1/);

    // 6. PTH drill completeness: NPTH-only archive (4 mounting holes, all PTH deleted) MUST fail!
    const baseFilesNoDrl = { ...buildMinimalGerberFiles() };
    delete baseFilesNoDrl['Drill_PTH_Through.DRL'];
    const npthOnlyZip = path.join(tmpDir, 'npth_only_Gerber.zip');
    createMinimalZip(npthOnlyZip, {
      ...baseFilesNoDrl,
      'Drill_NPTH_Through.DRL': 'M48\nMETRIC,TZ\nT1C3.200\n%\nT1\nX005000Y005000\nX063000Y005000\nX005000Y029000\nX063000Y029000\nM30\n',
    });
    const npthRes = verifyExportedArtifact(npthOnlyZip, 'gerber', { expectedLayers: 2 });
    assert.equal(npthRes.valid, false, 'Gerber ZIP with only NPTH mounting holes (missing PTH drill) MUST fail');
    assert.ok(npthRes.errors.some((e) => /missing plated through-hole drill/i.test(e)));

    // 7. Split PTH files with overlapping via coordinates MUST deduplicate (never double-count to cheat expectedMinPthCount!)
    const dupPthZip = path.join(tmpDir, 'dup_pth_Gerber.zip');
    createMinimalZip(dupPthZip, {
      ...baseFilesNoDrl,
      'Drill_PTH_Through.DRL': 'M48\nMETRIC,TZ\nT1C0.300\n%\nT1\nX015000Y015000\nM30\n',
      'Drill_PTH_Through_Via.DRL': 'M48\nMETRIC,TZ\nT1C0.300\n%\nT1\nX015000Y015000\nM30\n',
    });
    // Both files have the same single hole (15mm, 15mm) -> deduplicated uniquePthCount = 1, so expectedMinPthCount=2 MUST fail!
    const dupCheckFail = verifyExportedArtifact(dupPthZip, 'gerber', { expectedLayers: 2, expectedMinPthCount: 2 });
    assert.equal(dupCheckFail.valid, false, 'Overlapping split PTH files must be deduplicated and fail when uniquePth < expected');
    assert.ok(dupCheckFail.errors.some((e) => /unique plated hole count \(1\) < PCB expected PTH vias\+pads \(2\)/i.test(e)));
    const dupCheckPass = verifyExportedArtifact(dupPthZip, 'gerber', { expectedLayers: 2, expectedMinPthCount: 1 });
    assert.equal(dupCheckPass.valid, true);

    // 8. Combined single drill file (compatible with non-split Gerber exporters)
    const combinedZip = path.join(tmpDir, 'combined_drill_Gerber.zip');
    createMinimalZip(combinedZip, {
      ...baseFilesNoDrl,
      'board_drill.DRL': 'M48\nMETRIC,TZ\nT1C0.300\n%\nT1\nX010000Y010000\nX020000Y010000\nX030000Y010000\nM30\n',
    });
    assert.equal(verifyExportedArtifact(combinedZip, 'gerber', { expectedLayers: 2, expectedMinPthCount: 3 }).valid, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// Segregated fab delivery (`fab_upload/` vs `review_pack/`) & anti-confusion guards
// =========================================================================
test('Manufacturing delivery segregation: isolates fab_upload/ from review_pack/ and blocks *-design.zip disguised as Gerber', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-fab-delivery-'));
  try {
    const gerberZip = path.join(tmpDir, 'Demo_Gerber.zip');
    createMinimalZip(gerberZip, buildMinimalGerberFiles());
    const bomCsv = path.join(tmpDir, 'Demo_BOM.csv');
    fs.writeFileSync(bomCsv, 'Designator,Value\nR1,10k\n');
    const pnpCsv = path.join(tmpDir, 'Demo_PickAndPlace.csv');
    fs.writeFileSync(pnpCsv, 'Designator,Mid X,Mid Y\nR1,10mm,10mm\n');
    const stepFile = path.join(tmpDir, 'Demo_3D.step');
    fs.writeFileSync(stepFile, 'ISO-10303-21;\nHEADER;\nEND-ISO-10303-21;\n');
    const safetyJson = path.join(tmpDir, 'safety.json');
    fs.writeFileSync(safetyJson, '{"ok":true}\n');

    const pkg = packageFabDelivery({
      outDir: path.join(tmpDir, 'mfg'),
      projectName: 'Demo',
      artifacts: {
        gerber: { filePath: gerberZip, valid: true, passed: true },
        bom: { filePath: bomCsv, valid: true, passed: true },
        pnp: { filePath: pnpCsv, valid: true, passed: true },
        step: { filePath: stepFile, valid: true, passed: true },
      },
      extraReviewFiles: [safetyJson],
      releaseMode: true,
      releaseVerification: { ok: true },
    });

    assert.equal(pkg.fabUploadValidation.ok, true);
    assert.equal(pkg.fabFiles.length, 3, 'fab_upload must hold only Gerber, BOM, and PnP');
    assert.equal(pkg.reviewFiles.length, 2, 'review_pack must hold STEP and safety.json');
    assert.ok(fs.existsSync(path.join(pkg.fabUploadDir, 'Demo_Gerber.zip')));
    assert.ok(!fs.existsSync(path.join(pkg.fabUploadDir, 'Demo_3D.step')));
    assert.ok(fs.existsSync(path.join(pkg.reviewPackDir, 'Demo_3D.step')));
    assert.ok(fs.existsSync(path.join(pkg.reviewPackDir, 'safety.json')));

    // Disguised project archive (*-design.zip containing .eprj3/.epcb2) MUST fail Gerber verification!
    const fakeGerberZip = path.join(tmpDir, 'Demo-design.zip');
    createMinimalZip(fakeGerberZip, {
      'Demo.eprj3': '{}',
      'pcb/board.epcb2': '["DOCTYPE","PCB","1.0"]\n',
      'sch/main.esch2': '["DOCTYPE","SCH","1.0"]\n',
    });
    const fakeCheck = verifyExportedArtifact(fakeGerberZip, 'gerber');
    assert.equal(fakeCheck.valid, false, 'Project archive disguised as Gerber MUST be rejected');
    assert.ok(fakeCheck.errors.some((e) => /EDA project source files/i.test(e)));

    // Contaminating fab_upload/ with a *-design.zip or .step MUST fail validateFabUploadDirectory
    fs.copyFileSync(fakeGerberZip, path.join(pkg.fabUploadDir, 'Demo-design.zip'));
    const badDirCheck = validateFabUploadDirectory(pkg.fabUploadDir);
    assert.equal(badDirCheck.ok, false);
    assert.ok(badDirCheck.violations.some((v) => v.includes('PROJECT_ARCHIVE_IN_FAB_UPLOAD')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
