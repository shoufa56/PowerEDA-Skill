# Changelog

All notable changes to **PowerEDA-Skill** are documented in this file.

## [Unreleased]

- `simulate` 默认离线运行嘉立创 NGspice 扩展同版本的 WASM 引擎，保留原生 NGspice 入口。新增交互波形页、CSV 对比、嘉立创可导入的纯网表和多工况报告。
- 修正 Buck、Boost 的电感、DCR、有效电容、ESR 及 PWM 脉宽。支持按工程清单复核改版和半桥器件参数。自适应步长波形按时间积分，求解异常和数据缺失不予放行。

## [0.9.0] - 2026-12-26

### Added — Stage 2 Read-Only PCB Routing Review & Quality Analysis (`lib/pcb-routing-review/`)
- **CLI Subcommand (`bin/powereda.js`)**: Added read-only `node bin/powereda.js routing-review` (`--eprj3` / `--epcb2` / `--manifest`, `--esch2`, `--spec`, `--topology`, `--gerber`, `--min-clearance-mil`, `--skip-mfg`, `--out`, `--md`, `--quiet`, `--allow-fail`), exiting `2` on `ANALYSIS_BLOCKED` / `ANALYSIS_INCOMPLETE`. Existing commands (`detect`, `lookup`, `calc`, `generate`, `route`, `audit`, `safety-audit`, `export`, `revise`) and `lib/pcb/*` routing/placement engines are completely unchanged.
- **Exact Copper Geometry & Error Propagation (`error-model.js`, `geometry-model.js`)**:
  - Conservative additive error bound (`δ_err = δ_quant + δ_transform + δ_numeric + δ_arcApprox`) with exact analytical `ARC–LINE`, `ARC–ARC`, and `ARC–PAD` distance verification (`arcApproximationError = 0` while preserving quantization, coordinate-transform, and floating-point magnitude bounds) plus ill-conditioned 3-point arc rejection (`UNKNOWN`).
  - Strict separation of same-net real copper connectivity (0.3 mil exact straight-line gap deterministically classified `DISCONNECTED`, never `CONNECTED` or `UNKNOWN`) vs inter-net physical conflicts (`SHORT_OVERLAP`, `CLEARANCE_VIOLATION`).
  - 5-class cross-layer connection model (`PTH_PAD`, `NPTH_HOLE`, `THROUGH_VIA`, `BLIND_VIA`, `BURIED_VIA`; missing span/plating → `UNKNOWN`).
- **Deterministic Multi-Path Network Tracer (`path-tracer.js`)**:
  - Added `traceNetPath(geometryModel, startRefPin, endRefPin)` using Yen's K-Shortest Simple Paths with non-negative deterministic costs and topological branch deduplication.
  - Added `COMPONENT_INTERNAL_EDGE` strictly excluded from PCB copper length, copper area, occupancy, and Gerber audits.
- **Dual Congestion, Routing Quality & 5-Class Ground Return (`congestion-model.js`, `routing-quality.js`, `ground-return-audit.js`)**:
  - 5 mil sub-grid copper union bitmap occupancy (`κ_occ`, `provenAreaErrorBound: null`, explicit `boundaryAreaUncertaintyEstimate`) + cutline 1D routing resource pressure heuristic (`ψ_res`) covering diagonal projection, meandering/U-arc crossings, obstacle interval merging, zero-channel blockage, and missing design rules (`UNKNOWN`).
  - 7 weighted net categories, 3-mode MST detour ratio (`euclidean` / `octilinear_45` / `orthogonal_90`; GND/pour `N/A`; length-matched exempt from detour penalty only), 5-class via taxonomy, `potentially_unnecessary_via_transition`, and copper thickness/width compliance (`UNKNOWN` on missing copper thickness).
  - 5-class ground copper classification (`GENUINELY_ISOLATED_DEAD_COPPER`, `INTENTIONAL_ISOLATED_DOMAIN`, `SINGLE_POINT_LINKED_GROUND`, `MULTI_LAYER_VIA_STITCHED_GROUND`, `CLEARANCE_CUTOUT_NARROW_CHANNEL`) and cross-layer return-via proximity checks.
- **Topology-Driven Power Loop, Gate Drive, Current Sense, Switch Node & Placement Audits (`power-loop-audit.js`, `switch-node-audit.js`, `component-placement-audit.js`)**:
  - Pure-Node `.esch2` symbol/schematic pin-definition extractor (`FACT_FROM_FILE`, zero name-based guessing).
  - Separate loop models for Buck (Sync/Async × External/Integrated, isolating Input HF Commutation Loop from Inductor Output Path), Boost (dedicated `BOOST_OUTPUT_COMMUTATION_LOOP` + `SW_ON`/`SW_OFF` states), and Half-Bridge (6 loop categories + 5 operating states + strict `isClosedLoop` closure proof where unidirectional paths strictly output `pathDerivedApproxLoopAreaMm2 = null`).
  - Half-Bridge `GATE_DRIVE_SEGMENTS` (HS 4 + LS 4), 4 complete drive sub-loops (charging, discharging incl. parallel fast-off diode / split `R_on`/`R_off`, driver return with high-current shunt contamination detection, and local G-S loop incl. `R_gs`), plus 6-category independent HS/LS symmetry (missing side → `UNKNOWN`, never `0`).
  - Low-resistance shunt parallel verification strictly from `PAD_NET`, branch symmetry, and Kelvin 4-wire vs shared power-tap detection.
  - Topology-verified switch-node audit (`UNKNOWN`/`LOW` if unverified by schematic pins) and read-only placement audit.
- **Independent Gerber Manufacturing Audit (`lib/safety/gerber-parser.js` backward-compatible extension + `manufacturing-audit.js`)**:
  - Per-file SHA-256 inventory, `%FS` precision/quantization extraction, `netProvenance` boundary (`unknown_from_gerber` when no `%TO.N`), unified-tolerance multi-contour board outline closure & self-intersection check, 5-level PTH/NPTH drill duplication/overlap severity (duplicate file defaults to `WARNING`, confirmed PTH/NPTH conflict `CRITICAL`, process-defined backdrill/step-drill `INFO`), and common-feature inter-layer registration alignment (anti-BBox false-positive).
- **Weight-Based Scoring, Independent 3-State Verdict & Reproducibility (`routing-report.js`)**:
  - 20 registered checks across 7 dimensions (100 total weight points), weight-based `coveragePct`, execution-order-independent intra/cross-dimension deduplication, independent 3-state verdict (`ANALYSIS_PASS` / `ANALYSIS_BLOCKED` / `ANALYSIS_INCOMPLETE`), 4-level evidence partition (`FACT_FROM_FILE`, `DERIVED_BY_ALGORITHM`, `MODEL_ASSUMPTION`, `UNVERIFIED_LIMITATION`), and full SHA-256/Git reproducibility fingerprint.
- **Verification & Real Baseline**:
  - Added 36 automated tests in `test/pcb-routing-review.test.js` (`102/102` total unit tests PASS; zero regressions on all 66 prior tests).
  - Saved real 80V/30A Half-Bridge REV4B read-only baseline report in `docs/routing-review/case6-halfbridge-rev4b-baseline.json` and `.md`.

## [0.8.0] - 2026-12-26
- Added independent Pre-Fabrication Safety Review (`lib/safety/`, `powereda safety-audit`), pure-Node Gerber RS-274X/X2 + Excellon geometric analyzer, formal `export --release` anti-tamper SHA-256 sign-off gate, and 7 P1 intentional-defect verification tests (`66/66` unit tests).

## [0.7.0] - 2026-12-22
- Unified 23 mil HV clearance across calc/DRC/router/audit, added 4-layer Dual-Rail Buck Pro and 80V/30A Half-Bridge REV4 cases, zero-acute routing, official `format validate` gate (`FMT-01/02`), and 34/34 live EDA verification.
