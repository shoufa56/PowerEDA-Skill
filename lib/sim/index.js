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
const { pathToFileURL } = require('url');
const crypto = require('crypto');
const pkg = require('../../package.json');
const { calculatePowerDesign } = require('../calc');
const { MODEL_LIBRARY_VERSION } = require('./model-library');
const { generateSpiceDeck, generateCornerSweepDecks } = require('./netlist-generator');
const { detectNgspice, selectEngine, runNgspiceBatch } = require('./ngspice-runner');
const { parseNgspiceWrdata, analyzeSimulationWaveforms } = require('./waveform-analyzer');

const { renderWaveformCsv, compareWaveformCsv } = require('./lceda-waveform');

const SIM_SCHEMA_VERSION = 'powereda-sim-report/v1.1';
const SIM_DISCLAIMER =
  '本报告仅评估预置初始条件的开环功率级。未模拟芯片闭环、冷启动、完整 PCB 寄生参数、热耦合或实板测试。';

function sha256Str(s) {
  return crypto.createHash('sha256').update(Buffer.from(String(s), 'utf8')).digest('hex');
}

function writeViewer(file, parsed, corner, engine, d) {
  const data = {
    topology: d.topology, id: d.cornerId, engine: engine.version, point: d.operatingPoint,
    limits: SIM_DISCLAIMER, analysis: corner.analysis, time: parsed.series.time,
    cir: path.basename(corner.lcedaCirPath), csv: path.basename(corner.csvPath),
    traces: d.signals.map((name, i) => ({ name, values: parsed.series[d.waveformColumns[i + 1]] })),
  };
  const template = fs.readFileSync(path.join(__dirname, 'waveform.html'), 'utf8');
  fs.writeFileSync(file, template.replace('__POWEREDA_DATA__', () => JSON.stringify(data).replace(/</g, '\\u003c')));
}

function runCircuitSimulation({
  spec,
  specPath = null,
  calc = null,
  outDir = null,
  sweep = false,
  netlistOnly = false,
  engine = null,
  ngspiceBin = null,
  manifest = null,
  compareCsv = null,
  waveformFixtureText = null,
} = {}) {
  if (manifest && (spec || specPath || calc || !manifest.calc?.spec || !manifest.parts?.length)) {
    throw new Error('Expected a PowerEDA manifest with calc.spec and parts, without a separate spec');
  }
  if (compareCsv && (sweep || netlistOnly || waveformFixtureText != null)) {
    throw new Error('--compare-csv requires a single nominal simulation');
  }
  const loadedSpec = manifest ? {
    ...manifest.calc.spec, topology: manifest.calc.topology,
    mosfetRdsOnOhm: manifest.calc.mosfet?.rdsOnOhm, mosfetQgNc: manifest.calc.mosfet?.qgNc,
  } : spec || (specPath && JSON.parse(fs.readFileSync(specPath, 'utf8')));
  if (!loadedSpec) throw new Error('runCircuitSimulation requires spec, specPath or manifest');
  const designCalc = calc || calculatePowerDesign(loadedSpec);
  // Older manifests omitted the DCR/ESR estimates and some sizing inputs.
  // Preserve their recorded component recommendations when supplementing these estimates.
  if (manifest && ['buck', 'boost'].includes(designCalc.topology)) {
    const saved = manifest.calc;
    const cout = designCalc.outputCapacitor;
    const perCapEsr = cout.estEsrOhm * cout.count;
    Object.assign(designCalc.inductor, saved.inductor);
    Object.assign(designCalc.inputCapacitor, saved.inputCapacitor);
    Object.assign(cout, saved.outputCapacitor);
    if (saved.outputCapacitor?.estEsrOhm == null) cout.estEsrOhm = perCapEsr / cout.count;
  }
  const inputs = { spec: loadedSpec, calc: designCalc, parts: manifest?.parts };
  const decks = sweep ? generateCornerSweepDecks(inputs) : [{ cornerId: 'nominal', ...generateSpiceDeck(inputs) }];
  const workDir = path.resolve(outDir || path.join('out/sim', `${designCalc.topology}_sim`));
  const csvText = compareCsv ? fs.readFileSync(compareCsv, 'utf8') : null;
  if (compareCsv && path.resolve(compareCsv).toLowerCase() === path.join(workDir, `${decks[0].topology}_nominal.csv`).toLowerCase()) {
    throw new Error('Use a different output directory for --compare-csv');
  }
  fs.mkdirSync(workDir, { recursive: true });
  const engineInfo = netlistOnly || waveformFixtureText != null
    ? { kind: 'none', ok: false, version: 'NOT_EXECUTED' } : selectEngine(engine, ngspiceBin);
  const cornerResults = [];

  for (const d of decks) {
    const prefix = `${d.topology}_${d.cornerId}`;
    const lcedaCirPath = path.join(workDir, `${prefix}_lceda.cir`);
    const batchPath = path.join(workDir, `${prefix}.cir`);
    const wasm = engineInfo.kind === 'wasm';
    // The runner writes the deck it executes. Also provide the other format for review.
    if (!wasm) fs.writeFileSync(lcedaCirPath, d.lcedaDeck);
    if (wasm || engineInfo.kind === 'none') fs.writeFileSync(batchPath, d.deck);
    const corner = {
      cornerId: d.cornerId, operatingPoint: d.operatingPoint, usedModels: d.usedModels,
      simWindow: d.simWindow, signals: d.signals, lcedaCirPath, lcedaSha256: d.lcedaSha256, batchPath,
      cirPath: wasm ? lcedaCirPath : batchPath, netlistSha256: wasm ? d.lcedaSha256 : d.netlistSha256,
    };
    cornerResults.push(corner);
    const incomplete = (status, detail) => {
      corner.executionStatus = status;
      corner.analysis = { status: 'SIM_INCOMPLETE', metrics: {}, findings: [{ id: 'SIM-EXEC-01', severity: 'UNKNOWN', detail }] };
    };
    if (netlistOnly) {
      incomplete('NETLIST_ONLY', '仅生成网表，未执行求解');
      continue;
    }
    if (waveformFixtureText != null) {
      const parsed = parseNgspiceWrdata(waveformFixtureText, d.waveformColumns);
      corner.fixtureAnalysis = analyzeSimulationWaveforms(parsed, { topology: d.topology, spec: loadedSpec, operatingPoint: d.operatingPoint });
      incomplete('FIXTURE_ONLY', '测试波形仅供解析验证，未执行求解');
      continue;
    }
    const run = runNgspiceBatch({
      engine: engineInfo, deck: wasm ? d.lcedaDeck : d.deck, signals: d.signals,
      workDir, deckName: path.basename(corner.cirPath), waveformFile: d.waveformFile,
    });
    corner.logPath = run.logPath;
    if (!run.ok) {
      corner.error = run.error;
      incomplete(run.executionStatus, run.error);
      continue;
    }
    const waveText = fs.readFileSync(run.wavePath, 'utf8');
    const parsed = parseNgspiceWrdata(waveText, d.waveformColumns);
    const analysis = analyzeSimulationWaveforms(parsed, { ...d, spec: designCalc.spec });
    if (analysis.status === 'UNKNOWN') {
      incomplete('INVALID_WAVEFORM', analysis.findings[0].detail);
      continue;
    }
    if (run.convergenceFallbackUsed) {
      corner.convergenceFallbackUsed = true;
      analysis.findings.push({ id: 'SIM-CONV-01', severity: 'WARNING', detail: '首次仿真出现收敛困难，已自动启用 Gear 放宽容差回退重试并完成求解，请人工复核波形稳定性' });
      if (analysis.status === 'SIM_PASS') analysis.status = 'SIM_WARNING';
    } else if (run.hasWarning) {
      analysis.findings.push({ id: 'SIM-LOG', severity: 'WARNING', detail: '求解器发出警告，请检查仿真日志' });
      if (analysis.status === 'SIM_PASS') analysis.status = 'SIM_WARNING';
    }
    corner.executionStatus = 'EXECUTED';
    corner.analysis = analysis;
    corner.wavePath = run.wavePath;
    corner.waveSha256 = sha256Str(waveText);
    corner.csvPath = path.join(workDir, `${prefix}.csv`);
    fs.writeFileSync(corner.csvPath, renderWaveformCsv(parsed, d));
    corner.htmlPath = path.join(workDir, `${prefix}.html`);
    writeViewer(corner.htmlPath, parsed, corner, engineInfo, d);
    if (csvText !== null) {
      corner.comparison = { csvSha256: sha256Str(csvText), ...compareWaveformCsv(csvText, d, designCalc.spec, analysis) };
    }
  }

  const statuses = cornerResults.map((c) => c.analysis.status);
  for (const c of cornerResults) if (c.comparison) statuses.push(c.comparison.imported.status);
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
      ...(manifest ? { partsSha256: sha256Str(JSON.stringify(manifest.parts)) } : {}),
      specSha256: sha256Str(JSON.stringify(loadedSpec)),
      netlistHashes: cornerResults.map((c) => ({ cornerId: c.cornerId, netlistSha256: c.netlistSha256 })),
      nodeVersion: process.version,
      ngspiceVersion: engineInfo.version || 'NOT_INSTALLED',
    },
    evidencePartition: {
      FACT_FROM_SIM: cornerResults.filter((c) => c.executionStatus === 'EXECUTED').map((c) => `工况 ${c.cornerId} 由 ${engineInfo.version} 实际求解并解析 ${c.analysis.metrics.sampleCount} 个波形采样点`),
      MODEL_ASSUMPTION: [
        manifest ? '主功率器件参数取自 PowerEDA 工程清单，未重新读取磁盘原理图。' : '器件参数来自规格计算书，已选型工程请使用 --manifest 复核。',
        designCalc.topology === 'halfbridge' ? '200 µH 等效负载，固定栅极驱动，未模拟自举和驱动器传播延时。'
          : designCalc.topology === 'boost'
            ? '输入和输出使用主滤波电容 DC 偏压估算值与标称 ESR；SS34 肖特基采用多数载流子模型 (TT=0)，低边开关为两态行为开关并串联 2 nH 源极/接地回路封装电感（工程估算参数，非器件实测值）；纹波为分析窗口内全带宽峰峰值。'
            : '输入和输出使用主滤波电容的 DC 偏压估算值，ESR 为估算值。未模拟辅助电源及保护电路。纹波为分析窗口内全带宽峰峰值。',
        ...allModels.map(m => `${m.modelId} (${m.partNumber}, ${m.source}) · ${m.note}`),
      ],
      UNVERIFIED_LIMITATION: [
        SIM_DISCLAIMER,
        ...(engineInfo.installHint ? [engineInfo.installHint] : []),
      ],
    },
    corners: cornerResults,
  };
}

function renderSimulationMarkdown(report, title = 'PowerEDA NGSpice 电路仿真与应力分析报告', reportDir = null) {
  const milliOhms = value => Number((value * 1000).toPrecision(6));
  const lines = [
    `# ${title}`,
    '',
    `> ${report.disclaimer}`,
    '',
    `**${report.verdict}**　${report.topology.toUpperCase()} · ${report.engine?.version || 'NOT_INSTALLED'} · ${report.modelLibraryVersion}`,
    `输入规格 SHA-256 前 16 位 \`${report.reproducibility?.specSha256?.slice(0, 16)}\``,
    '',
    '## 一、工况仿真与指标明细',
    '',
    '| 工况 | 执行状态 | 结论 | 网表 SHA-256 | 仿真指标 | 发现 |',
    '|---|---|---|---|---|---|',
  ];
  for (const c of report.corners || []) {
    const m = c.analysis?.metrics || {};
    const metricStr = !m.sampleCount ? '—' : report.topology === 'halfbridge'
      ? `高/低侧 Vds 峰值 ${m.vdsHighPeakV} / ${m.vdsLowPeakV} V，负载 RMS ${m.iLoadRmsA} A，重叠 ${m.shootThroughOverlapSamples} 点`
      : `输出 ${m.voutMeanV} V，纹波 ${m.voutRippleMv} mVpp，电感峰值 ${m.iInductorPeakA} A`;
    const findStr = c.analysis.findings.map(f => `[${f.severity}] ${f.detail}`.replace(/[\r\n|]/g, ' ')).join('，') || '—';
    lines.push(`| \`${c.cornerId}\` | \`${c.executionStatus}\` | \`${c.analysis?.status}\` | \`${c.netlistSha256.slice(0, 12)}\` | ${metricStr} | ${findStr} |`);
  }

  lines.push('', '## 二、网表参数和复核文件', '');
  for (const c of report.corners) {
    const p = c.operatingPoint;
    const link = (label, file) => {
      const relative = reportDir ? path.relative(reportDir, file) : path.basename(file);
      const href = path.isAbsolute(relative) ? pathToFileURL(file).href : relative.split(path.sep).map(encodeURIComponent).join('/');
      return `[${label}](${href})`;
    };
    lines.push(`### ${c.cornerId} · ${p.parameterSource === 'CALC' ? '规格计算' : '工程清单'} · ${p.vin ?? p.vbus} V / ${p.ioutNom} A · ${p.fswHz / 1000} kHz`, '',
      p.lUh != null
        ? `L1 为 ${p.lUh} µH，DCR 为 ${milliOhms(p.dcrOhm)} mΩ。输入有效电容 ${p.cInUf} µF。输出主电容标称 ${p.cOutNominalUf} µF，估算有效值 ${p.cOutUf} µF，估算 ESR 为 ${milliOhms(p.esrOhm)} mΩ。`
        : `死区 ${p.deadTimeNs} ns，分流电阻 ${milliOhms(p.rShuntOhm)} mΩ，MOS 导通电阻 ${milliOhms(p.rdsOnOhm)} mΩ，栅极电阻 ${p.rgOnOhm} Ω，母线电容 ${p.cBusUf} µF。`);
    if (p.calculated?.lUh) lines.push(`计算书按 ${p.calculated.fswHz / 1000} kHz 建议 ${p.calculated.lUh} µH 和 ${p.calculated.cOutNominalUf} µF 标称电容，估算有效值 ${p.calculated.cOutUf} µF。`);
    lines.push('', [c.htmlPath && link('查看波形', c.htmlPath), c.csvPath && link('采样 CSV', c.csvPath),
      link('嘉立创网表', c.lcedaCirPath), link('原生批处理网表', c.batchPath), c.logPath && link('求解日志', c.logPath)].filter(Boolean).join(' · '), '');
    if (c.comparison) {
      const { imported, delta } = c.comparison;
      lines.push(`导入 CSV 的独立判定为 ${imported.status}。差值按导入值减去本次仿真值计算，不能据此确认电路来源。`,
        ...imported.findings.map(f => `- ${f.detail}`), ...Object.entries(delta).map(([k, v]) => `- Δ ${k} = ${v}`), '');
    }
  }
  lines.push('## 三、SPICE 模型来源与假设 (`MODEL_ASSUMPTION`)', '');
  for (const item of report.evidencePartition?.MODEL_ASSUMPTION || []) {
    lines.push(`- ${item}`);
  }
  lines.push('', '## 四、未验证局限 (`UNVERIFIED_LIMITATION`)', '');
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
  selectEngine,
  parseNgspiceWrdata,
  analyzeSimulationWaveforms,
};
