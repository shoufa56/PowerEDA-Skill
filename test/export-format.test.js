'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  verifyExportedArtifact,
  parseFormatsList,
  decodeTabularBuffer,
} = require('../lib/eda/exporter');
const { EdaClient } = require('../lib/eda/client');
const { auditPowerDesign, evaluateFormatGate } = require('../lib/audit/auditor');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'powereda-export-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('parseFormatsList parses defaults, comma lists, and rejects unknown formats', () => {
  assert.deepEqual(parseFormatsList(), ['gerber', 'bom', 'pnp', 'step']);
  assert.deepEqual(parseFormatsList('gerber, bom , gerber'), ['gerber', 'bom']);
  assert.throws(() => parseFormatsList('gerber,dxf'), /Unsupported export format/);
});

function createStoredZip(outPath, files) {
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
    const dataBuf = Buffer.from(String(content), 'utf8');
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

test('verifyExportedArtifact validates Gerber ZIP, UTF-16LE BOM/PnP CSV, XLSX, and 3D STEP', () => {
  withTempDir((dir) => {
    // 1. Valid Gerber ZIP (parseable archive with real non-empty drawable GTL, GBL, GKO, and drilled DRL)
    const gerberPath = path.join(dir, 'board_Gerber.zip');
    createStoredZip(gerberPath, {
      'Gerber_TopLayer.GTL': '%FSLAX44Y44*%\n%MOMM*%\n%ADD10C,0.500*%\nD10*\nX50000Y100000D02*\nX200000Y100000D01*\nM02*\n',
      'Gerber_BottomLayer.GBL': '%FSLAX44Y44*%\n%MOMM*%\n%ADD10C,0.500*%\nD10*\nX60000Y60000D02*\nX200000Y60000D01*\nM02*\n',
      'Gerber_BoardOutlineLayer.GKO': '%FSLAX44Y44*%\n%MOMM*%\n%ADD10C,0.100*%\nD10*\nX0Y0D02*\nX500000Y0D01*\nX500000Y300000D01*\nX0Y300000D01*\nX0Y0D01*\nM02*\n',
      'Drill_PTH_Through.DRL': 'M48\nMETRIC,TZ\nT1C0.300\n%\nT1\nX015000Y015000\nM30\n',
    });
    const gRes = verifyExportedArtifact(gerberPath, 'gerber');
    assert.equal(gRes.valid, true, `Valid Gerber failed: ${gRes.errors.join('; ')}`);
    assert.equal(gRes.errors.length, 0);

    // Truncated ZIP header only (not a valid parseable archive) MUST fail
    const truncZip = path.join(dir, 'trunc_Gerber.zip');
    fs.writeFileSync(truncZip, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(256, 0x41)]));
    assert.equal(verifyExportedArtifact(truncZip, 'gerber').valid, false);

    // Invalid Gerber (not a ZIP)
    const badGerber = path.join(dir, 'bad_Gerber.zip');
    fs.writeFileSync(badGerber, 'not a zip file at all'.repeat(20));
    const bgRes = verifyExportedArtifact(badGerber, 'gerber');
    assert.equal(bgRes.valid, false);
    assert.match(bgRes.errors[0], /ZIP magic header/);

    // 2. Valid UTF-16LE BOM CSV (JLCEDA Pro format with FF FE BOM)
    const bomCsv = path.join(dir, 'board_BOM.csv');
    const bomText = 'Designator\tComment\tFootprint\nU1\tTPS54302\tSOT-23-6\nC1\t10uF\t0805\n';
    const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(bomText, 'utf16le')]);
    fs.writeFileSync(bomCsv, utf16Buf);
    assert.match(decodeTabularBuffer(utf16Buf), /TPS54302/);
    const bRes = verifyExportedArtifact(bomCsv, 'bom');
    assert.equal(bRes.valid, true);

    // Invalid BOM CSV (header only, no data rows)
    const emptyBom = path.join(dir, 'empty_BOM.csv');
    fs.writeFileSync(emptyBom, 'Designator\tComment\n');
    const ebRes = verifyExportedArtifact(emptyBom, 'bom');
    assert.equal(ebRes.valid, false);

    // 3. Valid PnP XLSX (OOXML ZIP >= 512B)
    const pnpXlsx = path.join(dir, 'board_PickAndPlace.xlsx');
    fs.writeFileSync(pnpXlsx, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(600, 0x42)]));
    const pRes = verifyExportedArtifact(pnpXlsx, 'pnp');
    assert.equal(pRes.valid, true);

    // 4. Valid 3D STEP
    const stepPath = path.join(dir, 'board_3D.step');
    fs.writeFileSync(stepPath, 'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n');
    const sRes = verifyExportedArtifact(stepPath, 'step');
    assert.equal(sRes.valid, true);

    // Truncated STEP (missing trailer)
    const badStep = path.join(dir, 'bad_3D.step');
    fs.writeFileSync(badStep, 'ISO-10303-21;\nHEADER;\n');
    const bsRes = verifyExportedArtifact(badStep, 'step');
    assert.equal(bsRes.valid, false);
    assert.match(bsRes.errors[0], /END-ISO-10303-21/);
  });
});

test('EdaClient.validateProjectFormat aggregates .esch2 and .epcb2 results and flags REF_DANGLING', () => {
  withTempDir((dir) => {
    const eprj = path.join(dir, 'Demo.eprj3');
    fs.mkdirSync(path.join(dir, 'sch', 'Schematic1'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'pcb'), { recursive: true });
    fs.writeFileSync(eprj, '{}');
    fs.writeFileSync(path.join(dir, 'sch', 'Schematic1', 'P1.esch2'), 'dummy');
    fs.writeFileSync(path.join(dir, 'pcb', 'PCB1.epcb2'), 'dummy');

    const mockClient = Object.create(EdaClient.prototype);
    mockClient.formatValidate = (filePath) => {
      if (filePath.endsWith('.esch2')) {
        return { ok: true, summary: { error: 0, warning: 1, info: 1, byCode: { SCHEMA_REQUIRED: 1 } }, problems: [] };
      }
      return {
        ok: true,
        summary: { error: 0, warning: 2, info: 0, byCode: { REF_DANGLING: 1, SCHEMA_REQUIRED: 1 } },
        problems: [{ severity: 'warning', code: 'REF_DANGLING', message: 'dangling pour' }],
      };
    };

    const res = mockClient.validateProjectFormat(eprj, { lenient: true });
    assert.equal(res.checked, true);
    assert.equal(res.fileCount, 2);
    assert.equal(res.totalErrors, 0);
    assert.equal(res.refDanglingCount, 1);
    assert.equal(res.ok, false);
    assert.equal(res.files.find((f) => f.type === 'sch').ok, true);
    assert.equal(res.files.find((f) => f.type === 'pcb').ok, false);
  });
});

test('PowerEDA Auditor FMT-02 emits PASS, WARNING (REF_DANGLING), and CRITICAL (errors) from formatValidation', () => {
  const spec = { topology: 'buck', vinMin: 10.5, vinNom: 12, vinMax: 15, vout: 5, iout: 2, fswKHz: 400, vref: 0.596 };

  const repPass = auditPowerDesign({
    spec,
    formatValidation: { checked: true, ok: true, fileCount: 2, totalErrors: 0, refDanglingCount: 0, files: [] },
  });
  const fPass = repPass.findings.find((f) => f.id === 'FMT-02');
  assert.ok(fPass);
  assert.equal(fPass.severity, 'PASS');
  assert.equal(fPass.source, '实测(lceda-pro format validate)');

  const repWarn = auditPowerDesign({
    spec,
    formatValidation: {
      checked: true, ok: false, fileCount: 2, totalErrors: 0, refDanglingCount: 2,
      files: [{ name: 'PCB1.epcb2', ok: false }],
    },
  });
  const fWarn = repWarn.findings.find((f) => f.id === 'FMT-02');
  assert.equal(fWarn.severity, 'WARNING');
  assert.deepEqual(fWarn.affected, ['PCB1.epcb2']);

  const repCrit = auditPowerDesign({
    spec,
    formatValidation: {
      checked: true, ok: false, fileCount: 2, totalErrors: 3, refDanglingCount: 0,
      files: [{ name: 'P1.esch2', ok: false }],
    },
  });
  const fCrit = repCrit.findings.find((f) => f.id === 'FMT-02');
  assert.equal(fCrit.severity, 'CRITICAL');
  assert.equal(repCrit.summary.verdict, 'FAIL');
});


test('Format-validate gate is fail-closed: unchecked/missing result fails when required, passes only with 0 errors', () => {
  // required (default): must be checked === true with ok + 0 errors / 0 dangling
  assert.equal(evaluateFormatGate({ checked: true, ok: true, totalErrors: 0, refDanglingCount: 0 }, { required: true }).ok, true);
  assert.equal(evaluateFormatGate({ checked: true, ok: false, totalErrors: 1, refDanglingCount: 0 }, { required: true }).ok, false);
  assert.equal(evaluateFormatGate({ checked: true, ok: false, totalErrors: 0, refDanglingCount: 2 }, { required: true }).ok, false);
  // fail-open traps: missing object, checked:false, error-only result
  for (const bad of [null, undefined, {}, { checked: false }, { checked: false, error: 'bridge down' }, { ok: true }]) {
    const g = evaluateFormatGate(bad, { required: true });
    assert.equal(g.ok, false, 'fail-closed gate must reject: ' + JSON.stringify(bad));
    assert.ok(g.failures[0].includes('not-checked'));
  }
  // explicit opt-out (--no-format-validate): missing/unchecked is allowed
  assert.equal(evaluateFormatGate(null, { required: false }).ok, true);
  assert.equal(evaluateFormatGate({ checked: false }, { required: false }).ok, true);
  // but an actually-run failing validation still fails even when not required
  assert.equal(evaluateFormatGate({ checked: true, ok: false, totalErrors: 2, refDanglingCount: 0 }, { required: false }).ok, false);
});

test('EdaClient format validation fails closed on an empty {} or malformed CLI response', () => {
  withTempDir((dir) => {
    const eprj = path.join(dir, 'Demo.eprj3');
    fs.mkdirSync(path.join(dir, 'sch'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'pcb'), { recursive: true });
    fs.writeFileSync(eprj, '{}');
    fs.writeFileSync(path.join(dir, 'pcb', 'PCB1.epcb2'), 'dummy');

    // Direct formatValidate must reject malformed responses instead of returning them.
    const raw = Object.create(EdaClient.prototype);
    raw.run = () => ({ ok: true, value: {} });
    assert.throws(() => raw.formatValidate('x.epcb2'), /malformed/);
    raw.run = () => ({ ok: true, value: { summary: { warning: 0 } } });
    assert.throws(() => raw.formatValidate('x.epcb2'), /malformed/);
    raw.run = () => ({ ok: true, value: { summary: { error: '0', warning: 0 } } });
    assert.throws(() => raw.formatValidate('x.epcb2'), /malformed/);
    raw.run = () => ({ ok: true, value: { summary: { error: 0, warning: 0, byCode: [] } } });
    assert.throws(() => raw.formatValidate('x.epcb2'), /malformed/);

    // validateProjectFormat must surface checked:false / ok:false (gate then fails closed).
    for (const bad of [{}, { ok: true }, { summary: null }, { summary: { warning: 0 } }, { summary: { error: '0' } }]) {
      const mock = Object.create(EdaClient.prototype);
      mock.formatValidate = () => bad;
      const res = mock.validateProjectFormat(eprj, { lenient: true });
      assert.equal(res.checked, false, `malformed response ${JSON.stringify(bad)} must not be treated as checked`);
      assert.equal(res.ok, false);
      assert.match(res.error, /malformed|failed/);
      assert.equal(evaluateFormatGate(res, { required: true }).ok, false, 'gate must reject unchecked/malformed format result');
    }
  });
});
