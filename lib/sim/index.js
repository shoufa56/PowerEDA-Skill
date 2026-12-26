'use strict';

/**
 * PowerEDA Stage 3–4 — Unified Circuit Simulation & Automated Waveform Analysis Orchestrator.
 *
 * Verdicts:
 *  - SIM_PASS       : NGSpice executed cleanly, waveforms parsed, 0 FAIL / 0 WARNING findings
 *  - SIM_WARNING    : NGSpice executed cleanly, 0 FAIL, >=1 WARNING (requires engineer review)
 *  - SIM_FAIL       : NGSpice executed and detected electrical limit violation (e.g. ripple/stress/shoot-through)
 *  - SIM_INCOMPLETE : NGSpice missing, netlist-only mode, or simulation failed to converge (NEVER false PASS!)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pkg = require('../../package.json');
const { calculatePowerDesign } = require('../calc');
const { MODEL_LIBRARY_VERSION } = require('./model-library');
const { generateSpiceDeck, generateCornerSweepDecks } = require('./netlist-generator');
const { detectNgspice, runNgspiceBatch } = require('./ngspice-runner');
const { parseNgspiceWrdata, analyzeSimulationWaveforms } = require('./waveform-analyzer');

const SIM_SCHEMA_VERSION = 'powereda-sim-report/v1.0';
const SIM_DISCLAIMER =
  '本仿真报告基于参数化/行为级 SPICE 模型与原理图级网表，不等同于包含完整 PCB 3D 寄生参数、封装热耦合或实板示波器测试结果。';

function sha256Str(s) {
  return crypto.createHash('sha256').update(Buffer.from(String(s), 'utf8')).digest('hex');
}

function runCircuitSimulation({
  spec,
  specPath = null,
  calc = null,
  outDir = null,
  sweep = false,
  netlistOnly = false,
  ngspiceBin = null,
  waveformFixtureText = null, // Optional pre-recorded NGSpice wrdata text for deterministic offline unit tests
} = {}) {
  const loadedSpec = spec || (specPath && fs.existsSync(specPath) ? JSON.parse(fs.readFileSync(specPath, 'utf8')) : null);
  if (!loadedSpec) throw new Error('runCircuitSimulation requires spec or specPath');

  const designCalc = calc || calculatePowerDesign(loadedSpec);
  const workDir = outDir ? path.resolve(outDir) : path.resolve('out/sim', `${loadedSpec.topology || 'power'}_sim`);
  fs.mkdirSync(workDir, { recursive: true });

  const decks = sweep
    ? generateCornerSweepDecks({ spec: loadedSpec, calc: designCalc })
    : [{ cornerId: 'nominal', ...generateSpiceDeck({ spec: loadedSpec, calc: designCalc }) }];

  const engineInfo = detectNgspice(ngspiceBin);
  const cornerResults = [];

  for (const d of decks) {
    const deckFileName = `${d.topology}_${d.cornerId}.cir`;
    const cirPath = path.join(workDir, deckFileName);
    fs.writeFileSync(cirPath, d.deck, 'utf8');

    if (waveformFixtureText != null && d.cornerId === decks[0].cornerId) {
      const parsed = parseNgspiceWrdata(waveformFixtureText, d.waveformColumns);
      const analysis = analyzeSimulationWaveforms(parsed, {
        topology: d.topology,
        spec: loadedSpec,
        operatingPoint: d.operatingPoint,
      });
      cornerResults.push({
        cornerId: d.cornerId,
        executionStatus: 'EXECUTED_FROM_FIXTURE',
        cirPath,
        netlistSha256: d.netlistSha256,
        operatingPoint: d.operatingPoint,
        usedModels: d.usedModels,
        analysis,
      });
      continue;
    }

    if (netlistOnly) {
      cornerResults.push({
        cornerId: d.cornerId,
        executionStatus: 'NETLIST_ONLY',
        cirPath,
        netlistSha256: d.netlistSha256,
        operatingPoint: d.operatingPoint,
        usedModels: d.usedModels,
        analysis: { status: 'SIM_INCOMPLETE', metrics: {}, findings: [{ id: 'SIM-NETLIST-ONLY', severity: 'UNKNOWN', detail: '仅生成 NGSpice 网表，未执行仿真求解' }] },
      });
      continue;
    }

    const run = runNgspiceBatch({
      deck: d.deck,
      workDir,
      deckName: deckFileName,
      waveformFile: d.waveformFile,
      ngspiceBin,
    });

    if (!run.ok) {
      cornerResults.push({
        cornerId: d.cornerId,
        executionStatus: run.executionStatus,
        cirPath: run.cirPath,
        logPath: run.logPath,
        netlistSha256: d.netlistSha256,
        operatingPoint: d.operatingPoint,
        usedModels: d.usedModels,
        error: run.error,
        analysis: { status: 'SIM_INCOMPLETE', metrics: {}, findings: [{ id: 'SIM-EXEC-01', severity: 'UNKNOWN', detail: run.error }] },
      });
      continue;
    }

    const waveText = fs.readFileSync(run.wavePath, 'utf8');
    const parsed = parseNgspiceWrdata(waveText, d.waveformColumns);
    const analysis = analyzeSimulationWaveforms(parsed, {
      topology: d.topology,
      spec: loadedSpec,
      operatingPoint: d.operatingPoint,
    });
    cornerResults.push({
      cornerId: d.cornerId,
      executionStatus: 'EXECUTED',
      cirPath: run.cirPath,
      logPath: run.logPath,
      wavePath: run.wavePath,
      netlistSha256: d.netlistSha256,
      operatingPoint: d.operatingPoint,
      usedModels: d.usedModels,
      analysis,
    });
  }

  const statuses = cornerResults.map((c) => c.analysis.status);
  const verdict = statuses.includes('SIM_FAIL')
    ? 'SIM_FAIL'
    : statuses.some((s) => s === 'SIM_INCOMPLETE' || s === 'UNKNOWN')
      ? 'SIM_INCOMPLETE'
      : statuses.includes('SIM_WARNING')
        ? 'SIM_WARNING'
        : 'SIM_PASS';

  const allModels = [];
  const seenMod = new Set();
  for (const c of cornerResults) {
    for (const m of c.usedModels || []) {
      if (!seenMod.has(m.modelId)) { seenMod.add(m.modelId); allModels.push(m); }
    }
  }

  return {
    schemaVersion: SIM_SCHEMA_VERSION,
    toolVersion: pkg.version,
    modelLibraryVersion: MODEL_LIBRARY_VERSION,
    disclaimer: SIM_DISCLAIMER,
    topology: designCalc.topology,
    verdict,
    engine: engineInfo,
    reproducibility: {
      specSha256: sha256Str(JSON.stringify(loadedSpec)),
      netlistHashes: cornerResults.map((c) => ({ cornerId: c.cornerId, netlistSha256: c.netlistSha256 })),
      nodeVersion: process.version,
      ngspiceVersion: engineInfo.version || 'NOT_INSTALLED',
    },
    evidencePartition: {
      FACT_FROM_SIM: cornerResults.filter((c) => c.executionStatus === 'EXECUTED').map((c) => `工况 ${c.cornerId} 由 ${engineInfo.version} 实际求解并解析 ${c.analysis.metrics.sampleCount} 个波形采样点`),
      MODEL_ASSUMPTION: allModels.map((m) => `${m.modelId} (${m.partNumber}, ${m.source}): ${m.note}`),
      UNVERIFIED_LIMITATION: [
        SIM_DISCLAIMER,
        ...(!engineInfo.ok && waveformFixtureText == null ? [`本机未安装 NGSpice，无法执行实机 SPICE 求解（${engineInfo.installHint}）`] : []),
      ],
    },
    corners: cornerResults,
  };
}

function renderSimulationMarkdown(report, title = 'PowerEDA NGSpice 电路仿真与应力分析报告') {
  const lines = [
    `# ${title}`,
    '',
    `> ⚠️ **仿真边界声明**：${report.disclaimer}`,
    '',
    `- **最终结论**：\`${report.verdict}\``,
    `- **拓扑**：\`${report.topology}\` · **模型库**：\`${report.modelLibraryVersion}\` · **引擎**：\`${report.engine?.version || 'NOT_INSTALLED'}\``,
    `- **Spec SHA-256**：\`${report.reproducibility?.specSha256?.slice(0, 16)}\``,
    '',
    '## 一、工况仿真与指标明细',
    '',
    '| 工况 | 执行状态 | 结论 | 网表 SHA-256 | 关键实测指标 | 异常 / 提示 |',
    '|---|---|---|---|---|---|',
  ];
  for (const c of report.corners || []) {
    const m = c.analysis?.metrics || {};
    const metricStr = Object.entries(m)
      .filter(([k]) => !['sampleCount', 'steadyStateSamples'].includes(k))
      .slice(0, 5)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ') || '-';
    const findStr = (c.analysis?.findings || []).map((f) => `[${f.severity}] ${f.detail}`).join('；') || 'PASS';
    lines.push(`| \`${c.cornerId}\` | \`${c.executionStatus}\` | \`${c.analysis?.status}\` | \`${c.netlistSha256.slice(0, 12)}\` | ${metricStr} | ${findStr} |`);
  }

  lines.push('', '## 二、SPICE 模型来源与假设声明 (`MODEL_ASSUMPTION`)', '');
  for (const item of report.evidencePartition?.MODEL_ASSUMPTION || []) {
    lines.push(`- ${item}`);
  }
  lines.push('', '## 三、未验证局限 (`UNVERIFIED_LIMITATION`)', '');
  for (const item of report.evidencePartition?.UNVERIFIED_LIMITATION || []) {
    lines.push(`- ${item}`);
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  SIM_SCHEMA_VERSION,
  MODEL_LIBRARY_VERSION,
  runCircuitSimulation,
  renderSimulationMarkdown,
  generateSpiceDeck,
  generateCornerSweepDecks,
  detectNgspice,
  parseNgspiceWrdata,
  analyzeSimulationWaveforms,
};
