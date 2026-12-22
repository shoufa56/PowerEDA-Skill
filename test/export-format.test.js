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
const { auditPowerDesign } = require('../lib/audit/auditor');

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

test('verifyExportedArtifact validates Gerber ZIP, UTF-16LE BOM/PnP CSV, XLSX, and 3D STEP', () => {
  withTempDir((dir) => {
    // 1. Valid Gerber ZIP
    const gerberPath = path.join(dir, 'board_Gerber.zip');
    const zipBuf = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(256, 0x41)]);
    fs.writeFileSync(gerberPath, zipBuf);
    const gRes = verifyExportedArtifact(gerberPath, 'gerber');
    assert.equal(gRes.valid, true);
    assert.equal(gRes.errors.length, 0);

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
