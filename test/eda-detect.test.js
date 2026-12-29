'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EDA_OFFICIAL_URLS,
  parseEdaSemver,
  compareSemver,
  getCandidateExecutables,
  probeHostEda,
} = require('../lib/eda/client');

test('parseEdaSemver & compareSemver compare JLCEDA Pro versions accurately', () => {
  assert.deepEqual(parseEdaSemver('JLCEDA Pro 4.1.128.eafc08c8'), [4, 1, 128]);
  assert.deepEqual(parseEdaSemver('EasyEDA Pro 4.1.69'), [4, 1, 69]);
  assert.equal(compareSemver('JLCEDA Pro 4.1.69', '4.1.70'), -1);
  assert.equal(compareSemver('JLCEDA Pro 4.1.70', '4.1.70'), 0);
  assert.equal(compareSemver('JLCEDA Pro 4.1.128.eafc08c8', '4.1.120'), 1);
  assert.equal(getCandidateExecutables({ platform: 'win32', env: { LCEDA_CLI: 'E:/custom/lceda-pro.exe' } })[0], 'E:/custom/lceda-pro.exe');
});

test('probeHostEda returns NOT_INSTALLED with official download links and opens browser when requested', () => {
  const openedUrls = [];
  const res = probeHostEda({
    openDownload: true,
    candidates: ['lceda-pro', 'easyeda-pro'],
    execRunner: () => ({ status: 1, stdout: '', stderr: 'not found' }),
    openUrlFn: (url) => { openedUrls.push(url); return true; },
  });
  assert.equal(res.status, 'NOT_INSTALLED');
  assert.equal(res.installed, false);
  assert.equal(res.connected, false);
  assert.equal(res.offlineAvailable, true);
  assert.equal(res.downloadPage, EDA_OFFICIAL_URLS.downloadCn);
  assert.equal(res.downloadOpened, true);
  assert.deepEqual(openedUrls, [EDA_OFFICIAL_URLS.downloadCn]);
});

test('probeHostEda returns VERSION_TOO_OLD when installed client is below 4.1.70', () => {
  const res = probeHostEda({
    candidates: ['lceda-pro'],
    execRunner: (_bin, args) => {
      if (args[0] === '--help') return { status: 0, stdout: 'JLCEDA Pro 4.1.50 CLI', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(res.status, 'VERSION_TOO_OLD');
  assert.equal(res.installed, true);
  assert.equal(res.connected, false);
  assert.match(res.nextAction, /4\.1\.70/);
});

test('probeHostEda auto-connects when connect=true and upgrades INSTALLED_NOT_CONNECTED to READY', () => {
  let doctorCalls = 0;
  let closedSid = null;
  const res = probeHostEda({
    connect: true,
    candidates: ['lceda-pro'],
    execRunner: (_bin, args) => {
      if (args[0] === '--help') return { status: 0, stdout: 'JLCEDA Pro 4.1.128.eafc08c8', stderr: '' };
      if (args[0] === 'doctor') {
        doctorCalls++;
        return {
          status: 0,
          stdout: JSON.stringify({ ok: true, value: { connected: doctorCalls >= 2, bridgeVersion: doctorCalls >= 2 ? '4.1.128.eafc08c8' : null } }),
          stderr: '',
        };
      }
      if (args[0] === 'open') {
        return { status: 0, stdout: JSON.stringify({ ok: true, value: { sessionId: 'sess-probe-1' } }), stderr: '' };
      }
      if (args[0] === 'session' && args[1] === 'close') {
        closedSid = args[3];
        return { status: 0, stdout: JSON.stringify({ ok: true, value: {} }), stderr: '' };
      }
      if (args[0] === 'mode') {
        return { status: 0, stdout: JSON.stringify({ ok: true, value: { mode: 'HALF_OFFLINE' } }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(res.status, 'READY');
  assert.equal(res.installed, true);
  assert.equal(res.connected, true);
  assert.equal(res.connectAttempted, true);
  assert.equal(closedSid, 'sess-probe-1');
  assert.equal(res.mode.mode, 'HALF_OFFLINE');
});
