'use strict';

/**
 * PowerEDA Stage 2 Multi-Objective PCB Routing Optimizer — Orchestrator.
 *
 * Non-destructive, opt-in optimizer that improves routing quality under 7 hard safety guardrails:
 *   1. Evaluates baseline routing state via `evaluateRoutingCost` (exact `pcb-routing-review` engine).
 *   2. Iteratively executes deterministic local operators:
 *        - `via-eliminator`      (eliminates provably redundant L1->L2->L1 bounce-back vias)
 *        - `ripup-reroute`       (shortens high-detour non-ground chains with clean 45°/straight paths)
 *        - `return-via-stitcher` (places obstacle- & HV-clearance-verified companion return ground vias)
 *   3. Every candidate move MUST pass all 7 hard guardrails (`validateOptimizationGuardrails`) AND
 *      strictly lower the multi-objective cost `J`, or it is rejected and rolled back.
 *   4. Produces a full before-vs-after quantitative comparison report & Markdown summary.
 */

const { evaluateRoutingCost, DEFAULT_COST_WEIGHTS } = require('./cost-model');
const { validateOptimizationGuardrails } = require('./guardrails');
const { buildOptimizationComparison, renderOptimizationMarkdown } = require('./compare-report');
const { runViaEliminator } = require('./operators/via-eliminator');
const { runRipupReroute } = require('./operators/ripup-reroute');
const { runReturnViaStitcher } = require('./operators/return-via-stitcher');

function cloneRouteState(state) {
  return {
    ...state,
    pads: (state.pads || []).map((p) => ({ ...p })),
    segments: (state.segments || []).map((s) => ({ ...s })),
    vias: (state.vias || []).map((v) => ({ ...v })),
    pours: (state.pours || []).map((pr) => ({ ...pr })),
    failedConnections: [...(state.failedConnections || [])],
  };
}

/**
 * Run Multi-Objective PCB Routing Optimization on a routing state.
 */
function optimizePcbRouting(initialState, options = {}) {
  const maxIterations = Number(options.maxIterations ?? 2);
  const enableViaElim = options.enableViaEliminator !== false;
  const enableReroute = options.enableRipupReroute !== false;
  const enableReturnVia = options.enableReturnViaStitcher !== false;

  const evalOptions = {
    weights: options.weights || DEFAULT_COST_WEIGHTS,
    netWeights: options.netWeights || undefined,
    designRules: options.designRules || { minClearanceMil: 6 },
    spec: options.spec || null,
    topology: options.topology || options.spec?.topology || null,
    pinDefinitions: options.pinDefinitions || null,
    esch2Paths: options.esch2Paths || [],
    skipCongestion: options.skipCongestion !== false, // fast mode during inner search; full check at start/end
  };

  const guardrailCtx = {
    hvNets: options.hvNets || [],
    hvClearanceMil: options.hvClearanceMil ?? 23,
    strictNativeHvClass: Boolean(options.strictNativeHvClass),
    minWidthByNet: options.minWidthByNet || {},
    evalOptions,
  };

  const baselineState = cloneRouteState(initialState);
  const beforeEval = evaluateRoutingCost(baselineState, { ...evalOptions, skipCongestion: false });

  let curState = cloneRouteState(initialState);
  let curEval = evaluateRoutingCost(curState, evalOptions);
  const history = [];

  for (let iter = 1; iter <= maxIterations; iter++) {
    let iterAccepted = 0;

    if (enableViaElim) {
      const r1 = runViaEliminator(curState, curEval, guardrailCtx);
      curState = r1.state;
      curEval = r1.eval;
      for (const m of r1.moves) {
        history.push({ iter, ...m });
        if (m.accepted) iterAccepted++;
      }
    }

    if (enableReroute) {
      const r2 = runRipupReroute(curState, curEval, guardrailCtx, {
        maxMovesPerPass: options.maxRerouteMovesPerPass ?? 8,
      });
      curState = r2.state;
      curEval = r2.eval;
      for (const m of r2.moves) {
        history.push({ iter, ...m });
        if (m.accepted) iterAccepted++;
      }
    }

    if (enableReturnVia && iter === 1) {
      const r3 = runReturnViaStitcher(curState, curEval, guardrailCtx, {
        maxAddedVias: options.maxAddedReturnVias ?? 16,
      });
      curState = r3.state;
      curEval = r3.eval;
      for (const m of r3.moves) {
        history.push({ iter, ...m });
        if (m.accepted) iterAccepted++;
      }
    }

    if (iterAccepted === 0) break;
  }

  // Final full evaluation (including full congestion grid) & final global guardrail verification!
  const afterEval = evaluateRoutingCost(curState, { ...evalOptions, skipCongestion: false });
  const finalGuard = validateOptimizationGuardrails(baselineState, curState, {
    beforeEval,
    candidateEval: afterEval,
    hvNets: guardrailCtx.hvNets,
    hvClearanceMil: guardrailCtx.hvClearanceMil,
    minWidthByNet: guardrailCtx.minWidthByNet,
    requireCostImprovement: false,
    evalOptions: { ...evalOptions, skipCongestion: false },
  });

  // Fail-closed rollback if final full-grid guardrail ever flags anything!
  const finalState = finalGuard.ok ? curState : baselineState;
  const finalEval = finalGuard.ok ? afterEval : beforeEval;
  const comparison = buildOptimizationComparison(beforeEval, finalEval, history);
  const markdown = renderOptimizationMarkdown(comparison, options.title || 'PowerEDA 多目标 PCB 布线优化前后对比报告');

  return {
    ok: finalGuard.ok,
    rolledBack: !finalGuard.ok,
    guardrailCheck: { ok: finalGuard.ok, violations: finalGuard.violations },
    baselineState,
    optimizedState: finalState,
    beforeEval,
    afterEval: finalEval,
    comparison,
    markdown,
    history,
  };
}

module.exports = {
  optimizePcbRouting,
  evaluateRoutingCost,
  validateOptimizationGuardrails,
  buildOptimizationComparison,
  renderOptimizationMarkdown,
  DEFAULT_COST_WEIGHTS,
};
