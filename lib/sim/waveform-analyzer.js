'use strict';

/**
 * PowerEDA Stage 3–4 — NGSpice Waveform Parser & Automated Power-Electronics Stress/Loss Analyzer.
 *
 * Parses NGSpice `wrdata` tabular waveform text (handling both single-time-column and paired
 * `t val1 t val2 ...` formats emitted by `wrdata`) and extracts:
 *  - Steady-state DC output voltage, regulation error %, peak-to-peak ripple (mV), RMS ripple
 *  - Inductor average / peak / valley current and ripple (A & %)
 *  - Device voltage/current stresses (V_SW_max, V_DS_peak, I_peak, I_rms)
 *  - Half-Bridge shoot-through overlap check (detects simultaneous Q1 & Q2 gate conduction!)
 *  - Conduction loss & simulated efficiency estimates (explicitly tagged MODEL_ASSUMPTION)
 */

/**
 * Parse NGSpice `wrdata` text into named numeric series `{ time: [], ... }`.
 */
function parseNgspiceWrdata(text, expectedColumns = []) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { ok: false, error: 'EMPTY_WAVEFORM_DATA', sampleCount: 0, series: {} };

  let startIdx = 0;
  let headerTokens = null;
  if (/^time\s/i.test(lines[0])) {
    headerTokens = lines[0].split(/\s+/);
    startIdx = 1;
  }

  const rows = [];
  const invalid = error => ({ ok: false, error, sampleCount: rows.length, series: {} });
  const expectedCount = expectedColumns.length;
  for (let i = startIdx; i < lines.length; i++) {
    const nums = lines[i].split(/\s+/).map(Number);
    if (nums.length < 2 || !nums.every(Number.isFinite) || (rows.length && nums.length !== rows[0].length)) {
      return invalid('INVALID_WAVEFORM_ROW');
    }
    if (rows.length && nums[0] <= rows[rows.length - 1][0]) return invalid('NON_INCREASING_TIME');
    rows.push(nums);
  }
  if (rows.length < 3) return invalid('INSUFFICIENT_WAVEFORM_SAMPLES');
  const colCount = rows[0].length;
  const isPairedTime = colCount >= 4 && colCount % 2 === 0 && colCount !== expectedCount &&
    rows.every(row => row.every((v, i) => i % 2 || v === row[0]));
  if (expectedCount && (isPairedTime ? colCount / 2 + 1 : colCount) !== expectedCount) {
    return invalid('MISSING_OR_EXTRA_SIGNALS');
  }
  const series = { time: rows.map((r) => r[0]) };
  const valueNames = expectedColumns.filter((c) => c !== 'time');

  if (isPairedTime) {
    const numSignals = colCount / 2;
    for (let k = 0; k < numSignals; k++) {
      const name = valueNames[k] || (headerTokens && headerTokens[k * 2 + 1]) || `sig_${k}`;
      series[name] = rows.map((r) => r[k * 2 + 1]);
    }
  } else {
    for (let k = 1; k < colCount; k++) {
      const name = valueNames[k - 1] || (headerTokens && headerTokens[k]) || `sig_${k - 1}`;
      series[name] = rows.map((r) => r[k]);
    }
  }

  return { ok: true, sampleCount: rows.length, isPairedTime, series };
}

// NGspice uses adaptive time steps. Integrate the piecewise linear waveform
// so dense samples around switching edges do not bias DC or RMS measurements.
function statsOf(arr, time = null) {
  if (!arr || !arr.length) return null;
  let min = Infinity, max = -Infinity, sum = 0, sumSq = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v < min) min = v;
    if (v > max) max = v;
    if (!time) {
      sum += v;
      sumSq += v * v;
    } else if (i > 0) {
      const prev = arr[i - 1], dt = time[i] - time[i - 1];
      sum += dt * (v + prev) / 2;
      sumSq += dt * (v * v + v * prev + prev * prev) / 3;
    }
  }
  const weight = time ? time.at(-1) - time[0] : arr.length;
  const mean = sum / weight;
  const rms = Math.sqrt(sumSq / weight);
  const pp = max - min;
  return {
    min: Number(min.toFixed(5)),
    max: Number(max.toFixed(5)),
    mean: Number(mean.toFixed(5)),
    rms: Number(rms.toFixed(5)),
    pp: Number(pp.toFixed(5)),
  };
}

/**
 * Analyze parsed waveform series against topology spec & limits.
 */
function analyzeSimulationWaveforms(parsed, { topology, spec = {}, operatingPoint = {}, simWindow = null } = {}) {
  if (!parsed || !parsed.ok) {
    return {
      status: 'UNKNOWN',
      error: parsed?.error || 'INVALID_WAVEFORM',
      metrics: {},
      findings: [{ id: 'SIM-ERR-01', severity: 'UNKNOWN', detail: `波形数据解析失败: ${parsed?.error || 'UNKNOWN'}` }],
    };
  }

  const topo = String(topology || spec.topology || '').toLowerCase();
  const s = parsed.series;
  const n = parsed.sampleCount;
  const required = topo === 'buck' || topo === 'boost' ? ['time', 'v_vout', 'v_sw', 'i_l1', 'v_vin']
    : ['halfbridge', 'half-bridge'].includes(topo) ? ['time', 'v_sw', 'v_vbus', 'v_q1g', 'v_q2g', 'v_q2s', 'i_load', 'i_vbus'] : null;
  const unknown = detail => ({ status: 'UNKNOWN', metrics: {}, findings: [{ id: 'SIM-DATA', severity: 'UNKNOWN', detail }] });
  if (!required || !(n >= 3) || required.some(k => !s[k] || s[k].length !== n || !s[k].every(Number.isFinite))) {
    return unknown('缺少有效的拓扑波形数据');
  }
  const t = s.time;
  if (simWindow) {
    const { tStartSaveS, tStopS, tStepS } = simWindow;
    if (Math.abs(t[0] - tStartSaveS) > 1.1 * tStepS || Math.abs(t.at(-1) - tStopS) > 1.1 * tStepS ||
        t.some((v, i) => i && v - t[i - 1] > 1.1 * tStepS)) {
      return unknown('瞬态结果时间窗不完整或采样间隔超限');
    }
  }
  const ssStart = t.findIndex(v => v >= (t[0] + t.at(-1)) / 2);
  if (ssStart >= n - 1) return unknown('分析窗口内采样不足');
  const ssTime = t.slice(ssStart);
  const steady = arr => statsOf(arr.slice(ssStart), ssTime);
  const findings = [];
  const metrics = { sampleCount: n, steadyStateSamples: n - ssStart };

  if (topo === 'buck' || topo === 'boost') {
    if (operatingPoint.calculated?.fswHz && operatingPoint.fswHz !== operatingPoint.calculated.fswHz) {
      findings.push({ id: 'SIM-FREQ-01', severity: 'WARNING', detail: `按 U1 标称频率 ${operatingPoint.fswHz / 1000} kHz 仿真，与计算书 ${operatingPoint.calculated.fswHz / 1000} kHz 不一致` });
    }
    const voutAll = statsOf(s.v_vout);
    const voutSs = steady(s.v_vout);
    const swAll = statsOf(s.v_sw);
    const ilSs = steady(s.i_l1);
    const vTarget = Number(spec.vout ?? operatingPoint.voutTarget ?? 5);
    const maxRippleMv = Number(spec.vRippleMaxMv ?? 100);
    const vAbsMax = Number(spec.icAbsMaxV ?? 28);

    if (voutSs) {
      const regErrPct = Number((((voutSs.mean - vTarget) / vTarget) * 100).toFixed(2));
      const rippleMv = Number((voutSs.pp * 1000).toFixed(2));
      const overshootPct = Math.max(0, Number((((voutAll.max - vTarget) / vTarget) * 100).toFixed(2)));
      metrics.voutMeanV = voutSs.mean;
      metrics.voutRegulationErrPct = regErrPct;
      metrics.voutRippleMv = rippleMv;
      metrics.voutOvershootPct = overshootPct;

      if (Math.abs(regErrPct) > 8.0) {
        findings.push({ id: 'SIM-REG-01', severity: 'FAIL', detail: `稳态输出电压 ${voutSs.mean.toFixed(3)}V 偏离目标 ${vTarget}V 达 ${regErrPct}% (> ±8%)` });
      } else if (Math.abs(regErrPct) > 3.0) {
        findings.push({ id: 'SIM-REG-01', severity: 'WARNING', detail: `开环输出均值偏差 ${regErrPct}%，需复核导通压降及闭环调节能力` });
      }
      if (rippleMv > maxRippleMv) {
        findings.push({ id: 'SIM-RIP-01', severity: 'FAIL', detail: `输出全带宽纹波 ${rippleMv} mVpp 超出目标上限 ${maxRippleMv} mVpp，请复核开关尖峰及模型参数` });
      }
      if (overshootPct > 15.0) {
        findings.push({ id: 'SIM-OVS-01', severity: 'WARNING', detail: `采样窗口内过冲达 ${overshootPct}% (> 15%)` });
      }
    }

    if (swAll) {
      metrics.vSwPeakV = swAll.max;
      metrics.vSwMinV = swAll.min;
      if (swAll.max > vAbsMax * 0.9) {
        findings.push({ id: 'SIM-STRESS-01', severity: 'FAIL', detail: `开关节点峰值电压 ${swAll.max.toFixed(2)}V 逼近或超过器件耐压上限 ${vAbsMax}V` });
      }
    }

    if (ilSs) {
      metrics.iInductorAvgA = ilSs.mean;
      metrics.iInductorPeakA = ilSs.max;
      metrics.iInductorRippleA = ilSs.pp;
      metrics.iInductorRmsA = ilSs.rms;
      const dcr = Number(operatingPoint.dcrOhm ?? 0.05);
      metrics.estInductorConductionLossW = Number((ilSs.rms * ilSs.rms * dcr).toFixed(3));
    }
  } else if (topo === 'halfbridge' || topo === 'half-bridge') {
    const swAll = statsOf(s.v_sw);
    const vbusAll = statsOf(s.v_vbus);
    const iloadSs = steady(s.i_load);
    const ivbusAll = statsOf(s.i_vbus);
    const vbusMax = Number(spec.vbusMax ?? 84);
    const mosVdsMax = Number(operatingPoint.vdsRatedV ?? spec.mosfetVdsMaxV ?? 150);

    if (swAll) {
      metrics.vSwPeakV = swAll.max;
      metrics.vSwMinV = swAll.min;
      metrics.vdsHighPeakV = statsOf(s.v_vbus.map((v, i) => v - s.v_sw[i])).max;
      metrics.vdsLowPeakV = statsOf(s.v_sw.map((v, i) => v - s.v_q2s[i])).max;
      const maxVds = Math.max(metrics.vdsHighPeakV, metrics.vdsLowPeakV);
      if (maxVds > mosVdsMax * 0.85) {
        findings.push({ id: 'SIM-STRESS-01', severity: 'FAIL', detail: `半桥 Vds 峰值 ${maxVds.toFixed(1)}V 超出 ${mosVdsMax}V 的 85% 降额阈值` });
      }
    }
    if (vbusAll) {
      metrics.vbusPeakV = vbusAll.max;
      metrics.vbusMinV = vbusAll.min;
      metrics.vbusRippleV = vbusAll.pp;
      if (vbusAll.min < spec.vbusMin) {
        findings.push({ id: 'SIM-BUS-02', severity: 'WARNING', detail: `桥臂母线瞬时谷值 ${vbusAll.min.toFixed(2)} V 低于输入下限 ${spec.vbusMin} V，请复核母线寄生与开关瞬态模型` });
      }
      if (vbusAll.max > vbusMax * 1.2) {
        findings.push({ id: 'SIM-BUS-01', severity: 'WARNING', detail: `母线电压尖峰 ${vbusAll.max.toFixed(1)}V 超过最大母线 120%` });
      }
    }
    if (iloadSs) {
      metrics.iLoadPeakA = iloadSs.max;
      metrics.iLoadRmsA = iloadSs.rms;
      const rShunt = Number(operatingPoint.rShuntOhm ?? 0.0025);
      metrics.estShuntLossW = Number((steady(s.v_q2s).rms ** 2 / rShunt).toFixed(3));
      metrics.estMosfetConductionLossEachW = Number((0.5 * iloadSs.rms * iloadSs.rms * (operatingPoint.rdsOnOhm ?? 0.0098)).toFixed(3));
    }
    if (ivbusAll) {
      metrics.iBusPeakA = Number(Math.max(Math.abs(ivbusAll.min), Math.abs(ivbusAll.max)).toFixed(2));
    }

    // Shoot-through overlap check: detect simultaneous Vgs_Q1 > 4.5V AND Vgs_Q2 > 4.5V!
    if (s.v_q1g && s.v_sw && s.v_q2g && s.v_q2s) {
      let overlapSamples = 0;
      for (let i = 0; i < n; i++) {
        const vgs1 = s.v_q1g[i] - s.v_sw[i];
        const vgs2 = s.v_q2g[i] - s.v_q2s[i];
        if (vgs1 > 4.5 && vgs2 > 4.5) overlapSamples++;
      }
      metrics.shootThroughOverlapSamples = overlapSamples;
      if (overlapSamples > 0) {
        findings.push({
          id: 'SIM-DEADTIME-01',
          severity: 'FAIL',
          detail: `检测到上下桥臂直通风险：共 ${overlapSamples} 个采样点同时满足 Vgs_Q1 > 4.5V 且 Vgs_Q2 > 4.5V！`,
        });
      }
    }
  }

  const status = findings.some((f) => f.severity === 'FAIL')
    ? 'SIM_FAIL'
    : findings.some((f) => f.severity === 'WARNING')
      ? 'SIM_WARNING'
      : 'SIM_PASS';

  return { status, metrics, findings };
}

module.exports = {
  parseNgspiceWrdata,
  statsOf,
  analyzeSimulationWaveforms,
};
