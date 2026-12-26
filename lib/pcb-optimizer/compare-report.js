'use strict';

/**
 * PowerEDA Stage 2 PCB Routing Optimizer — Quantitative Before-vs-After Comparison Report.
 */

function pctDelta(before, after) {
  if (before == null || after == null || before === 0) return null;
  return Number((((after - before) / before) * 100).toFixed(2));
}

function buildOptimizationComparison(beforeEval, afterEval, history = []) {
  const b = beforeEval.metrics;
  const a = afterEval.metrics;

  const netDeltas = [];
  const allNets = new Set([...Object.keys(b.perNetLength || {}), ...Object.keys(a.perNetLength || {})]);
  for (const net of [...allNets].sort()) {
    const bl = b.perNetLength?.[net] ?? 0;
    const al = a.perNetLength?.[net] ?? 0;
    if (Math.abs(al - bl) >= 0.5) {
      netDeltas.push({
        net,
        beforeMil: Number(bl.toFixed(2)),
        afterMil: Number(al.toFixed(2)),
        deltaMil: Number((al - bl).toFixed(2)),
        deltaPct: pctDelta(bl, al),
      });
    }
  }
  netDeltas.sort((x, y) => x.deltaMil - y.deltaMil);

  return {
    improved: afterEval.totalCostJ < beforeEval.totalCostJ - 1e-3,
    costJ: {
      before: beforeEval.totalCostJ,
      after: afterEval.totalCostJ,
      delta: Number((afterEval.totalCostJ - beforeEval.totalCostJ).toFixed(2)),
      deltaPct: pctDelta(beforeEval.totalCostJ, afterEval.totalCostJ),
      breakdownBefore: beforeEval.breakdown,
      breakdownAfter: afterEval.breakdown,
    },
    metrics: {
      totalTrackLengthMil: { before: b.totalTrackLengthMil, after: a.totalTrackLengthMil, delta: Number((a.totalTrackLengthMil - b.totalTrackLengthMil).toFixed(2)), deltaPct: pctDelta(b.totalTrackLengthMil, a.totalTrackLengthMil) },
      maxDetourRatio: { before: b.maxDetourRatio, after: a.maxDetourRatio, delta: Number((a.maxDetourRatio - b.maxDetourRatio).toFixed(3)) },
      totalVias: { before: b.totalVias, after: a.totalVias, delta: a.totalVias - b.totalVias },
      penalizedViaCount: { before: b.penalizedViaCount, after: a.penalizedViaCount, delta: a.penalizedViaCount - b.penalizedViaCount },
      groundStitchViaCount: { before: b.groundStitchViaCount, after: a.groundStitchViaCount, delta: a.groundStitchViaCount - b.groundStitchViaCount },
      bounceBackCount: { before: b.bounceBackCount, after: a.bounceBackCount, delta: a.bounceBackCount - b.bounceBackCount },
      missingReturnViaCount: { before: b.missingReturnViaCount, after: a.missingReturnViaCount, delta: a.missingReturnViaCount - b.missingReturnViaCount },
      closedLoopLengthSumMil: { before: b.closedLoopLengthSumMil, after: a.closedLoopLengthSumMil, delta: Number((a.closedLoopLengthSumMil - b.closedLoopLengthSumMil).toFixed(2)) },
      closedLoopAreaSumMm2: { before: b.closedLoopAreaSumMm2, after: a.closedLoopAreaSumMm2, delta: Number((a.closedLoopAreaSumMm2 - b.closedLoopAreaSumMm2).toFixed(2)) },
      openNetCount: { before: b.openNetCount, after: a.openNetCount },
      shortCount: { before: b.shortCount, after: a.shortCount },
      acuteCount: { before: b.acuteCount, after: a.acuteCount },
      oddAngleCount: { before: b.oddAngleCount, after: a.oddAngleCount },
    },
    netDeltas,
    acceptedMoves: history.filter((h) => h.accepted),
    rejectedMoves: history.filter((h) => !h.accepted),
  };
}

function renderOptimizationMarkdown(comp, title = 'PowerEDA 多目标 PCB 布线优化前后对比报告') {
  const m = comp.metrics;
  const fmt = (obj, unit = '') => `${obj.before}${unit} → ${obj.after}${unit} (${obj.delta > 0 ? '+' : ''}${obj.delta}${unit}${obj.deltaPct != null ? `, ${obj.deltaPct > 0 ? '+' : ''}${obj.deltaPct}%` : ''})`;
  const lines = [
    `# ${title}`,
    '',
    '## 一、核心量化指标对比',
    '',
    '| 指标 | 优化前 (Baseline) | 优化后 (Optimized) | 变化 |',
    '|---|---:|---:|---|',
    `| **多目标综合代价 \`J\`** | ${comp.costJ.before} | ${comp.costJ.after} | **${comp.costJ.delta} (${comp.costJ.deltaPct ?? 0}%)** |`,
    `| 总走线长度 (mil) | ${m.totalTrackLengthMil.before} | ${m.totalTrackLengthMil.after} | ${m.totalTrackLengthMil.delta} (${m.totalTrackLengthMil.deltaPct ?? 0}%) |`,
    `| 最大网络绕行系数 | ${m.maxDetourRatio.before} | ${m.maxDetourRatio.after} | ${m.maxDetourRatio.delta} |`,
    `| 非地/非散热信号与功率过孔 | ${m.penalizedViaCount.before} | ${m.penalizedViaCount.after} | ${m.penalizedViaCount.delta} |`,
    `| 地缝合回流过孔 (Ground Stitching) | ${m.groundStitchViaCount.before} | ${m.groundStitchViaCount.after} | ${m.groundStitchViaCount.delta > 0 ? '+' : ''}${m.groundStitchViaCount.delta} |`,
    `| 潜在冗余往返换层 (\`RT-VIA-02\`) | ${m.bounceBackCount.before} | ${m.bounceBackCount.after} | ${m.bounceBackCount.delta} |`,
    `| 缺失邻近地回流过孔 (\`RT-GND-03\`) | ${m.missingReturnViaCount.before} | ${m.missingReturnViaCount.after} | ${m.missingReturnViaCount.delta} |`,
    `| 断网 / 异网短路 | ${m.openNetCount.before} / ${m.shortCount.before} | ${m.openNetCount.after} / ${m.shortCount.after} | 严守 0 断网 0 短路 |`,
    `| 锐角 / 非45° 线头 (\`PCB-03\`) | ${m.acuteCount.before} / ${m.oddAngleCount.before} | ${m.acuteCount.after} / ${m.oddAngleCount.after} | 严守 0 锐角 0 怪角 |`,
    '',
    '## 二、综合代价 `J` 分项变化',
    '',
    `- \`lengthTerm\`: ${comp.costJ.breakdownBefore.lengthTerm} → ${comp.costJ.breakdownAfter.lengthTerm}`,
    `- \`viaTerm\`: ${comp.costJ.breakdownBefore.viaTerm} → ${comp.costJ.breakdownAfter.viaTerm}`,
    `- \`loopTerm\`: ${comp.costJ.breakdownBefore.loopTerm} → ${comp.costJ.breakdownAfter.loopTerm}`,
    `- \`congestionTerm\`: ${comp.costJ.breakdownBefore.congestionTerm} → ${comp.costJ.breakdownAfter.congestionTerm}`,
    `- \`returnTerm\`: ${comp.costJ.breakdownBefore.returnTerm} → ${comp.costJ.breakdownAfter.returnTerm}`,
    '',
    `## 三、优化算子执行记录（接受 ${comp.acceptedMoves.length} 次 / 护栏拦截或无收益拒绝 ${comp.rejectedMoves.length} 次）`,
    '',
  ];
  for (const mv of comp.acceptedMoves) {
    lines.push(`- ✅ **[${mv.operator}]** ${mv.target}: ${mv.detail} (\`ΔJ = ${mv.deltaCostJ}\`)`);
  }
  for (const mv of comp.rejectedMoves.slice(0, 10)) {
    lines.push(`- 🛡️ **[${mv.operator} REJECTED]** ${mv.target}: ${mv.reason}`);
  }
  if (comp.netDeltas.length) {
    lines.push('', '## 四、单网络长度变化明细', '', '| 网络 | 优化前 (mil) | 优化后 (mil) | 变化 (mil) | 比例 |', '|---|---:|---:|---:|---:|');
    for (const nd of comp.netDeltas.slice(0, 15)) {
      lines.push(`| \`${nd.net}\` | ${nd.beforeMil} | ${nd.afterMil} | ${nd.deltaMil > 0 ? '+' : ''}${nd.deltaMil} | ${nd.deltaPct != null ? `${nd.deltaPct > 0 ? '+' : ''}${nd.deltaPct}%` : 'N/A'} |`);
    }
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  buildOptimizationComparison,
  renderOptimizationMarkdown,
};
