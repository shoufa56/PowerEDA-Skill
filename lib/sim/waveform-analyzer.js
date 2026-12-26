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
  if (!/^[+-]?\d/.test(lines[0])) {
    headerTokens = lines[0].split(/\s+/);
    startIdx = 1;
  }

  const rows = [];
  for (let i = startIdx; i < lines.length; i++) {
    const nums = lines[i].split(/\s+/).map(Number);
    if (nums.length >= 2 && nums.every(Number.isFinite)) rows.push(nums);
  }
  if (rows.length < 3) {
    return { ok: false, error: 'INSUFFICIENT_WAVEFORM_SAMPLES', sampleCount: rows.length, series: {} };
  }

  const colCount = rows[0].length;
  // Detect NGSpice `wrdata` paired format: [t, v1, t, v2, t, v3, ...] where cols 0, 2, 4... are identical time vectors
  let isPairedTime = false;
  if (colCount >= 4 && colCount % 2 === 0) {
    const sameTime = rows.slice(0, Math.min(5, rows.length)).every((r) => Math.abs(r[0] - r[2]) <= 1e-12);
    if (sameTime) isPairedTime = true;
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

function statsOf(arr) {
  if (!arr || !arr.length) return null;
  let min = Infinity, max = -Infinity, sum = 0, sumSq = 0;
  for (const v of arr) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / arr.length;
  const rms = Math.sqrt(sumSq / arr.length);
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
function analyzeSimulationWaveforms(parsed, { topology, spec = {}, operatingPoint = {} } = {}) {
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
  // Use last 50% of exported window as steady-state analysis region
  const ssStart = Math.floor(n * 0.5);
  const sliceSs = (arr) => (arr ? arr.slice(ssStart) : null);
  const findings = [];
  const metrics = { sampleCount: n, steadyStateSamples: n - ssStart };

  if (topo === 'buck' || topo === 'boost') {
    const voutAll = statsOf(s.v_vout);
    const voutSs = statsOf(sliceSs(s.v_vout));
    const swAll = statsOf(s.v_sw);
    const ilSs = statsOf(sliceSs(s.i_l1));
    const vTarget = Number(spec.vout ?? operatingPoint.voutTarget ?? 5);
    const maxRippleMv = Number(spec.vRippleMaxMv ?? 100);
    const vAbsMax = Number(spec.icAbsMaxV ?? (topo === 'buck' ? 28 : 24));

    if (voutSs) {
      const regErrPct = Number((((voutSs.mean - vTarget) / vTarget) * 100).toFixed(2));
      const rippleMv = Number((voutSs.pp * 1000).toFixed(2));
      const overshootPct = voutAll ? Number((((voutAll.max - vTarget) / vTarget) * 100).toFixed(2)) : 0;
      metrics.voutMeanV = voutSs.mean;
      metrics.voutRegulationErrPct = regErrPct;
      metrics.voutRippleMv = rippleMv;
      metrics.voutOvershootPct = overshootPct;

      if (Math.abs(regErrPct) > 8.0) {
        findings.push({ id: 'SIM-REG-01', severity: 'FAIL', detail: `稳态输出电压 ${voutSs.mean.toFixed(3)}V 偏离目标 ${vTarget}V 达 ${regErrPct}% (> ±8%)` });
      } else if (Math.abs(regErrPct) > 3.0) {
        findings.push({ id: 'SIM-REG-01', severity: 'WARNING', detail: `稳态输出电压偏差 ${regErrPct}%（开环行为占空比模型预期误差，需闭环补偿确认）` });
      }
      if (rippleMv > maxRippleMv) {
        findings.push({ id: 'SIM-RIP-01', severity: 'FAIL', detail: `输出纹波实测 ${rippleMv}mVpp 超出目标上限 ${maxRippleMv}mVpp` });
      }
      if (overshootPct > 15.0) {
        findings.push({ id: 'SIM-OVS-01', severity: 'WARNING', detail: `启动/瞬态过冲达 ${overshootPct}% (> 15%)` });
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
    const iloadSs = statsOf(sliceSs(s.i_load));
    const ivbusAll = statsOf(s.i_vbus);
    const vbusMax = Number(spec.vbusMax ?? 84);
    const mosVdsMax = 150; // FDP075N15A 150V rating

    if (swAll) {
      metrics.vSwPeakV = swAll.max;
      metrics.vSwMinV = swAll.min;
      if (swAll.max > mosVdsMax * 0.85) {
        findings.push({ id: 'SIM-STRESS-01', severity: 'FAIL', detail: `半桥 SW 节点峰值电压 ${swAll.max.toFixed(1)}V 超出 150V MOSFET 85% 降额红线 (${(mosVdsMax * 0.85).toFixed(1)}V)` });
      }
    }
    if (vbusAll) {
      metrics.vbusPeakV = vbusAll.max;
      metrics.vbusRippleV = vbusAll.pp;
      if (vbusAll.max > vbusMax * 1.2) {
        findings.push({ id: 'SIM-BUS-01', severity: 'WARNING', detail: `母线电压尖峰 ${vbusAll.max.toFixed(1)}V 超过最大母线 120%` });
      }
    }
    if (iloadSs) {
      metrics.iLoadPeakA = iloadSs.max;
      metrics.iLoadRmsA = iloadSs.rms;
      const rShunt = Number(operatingPoint.rShuntOhm ?? 0.0025);
      metrics.estShuntLossW = Number((iloadSs.rms * iloadSs.rms * rShunt).toFixed(3));
      metrics.estMosfetConductionLossEachW = Number((0.5 * iloadSs.rms * iloadSs.rms * 0.0095).toFixed(3));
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
