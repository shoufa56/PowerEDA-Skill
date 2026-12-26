'use strict';

/**
 * PowerEDA-Skill — PCB Routing Review & Quality Analysis Unified Entry Point (v4.1).
 *
 * Strictly read-only analysis engine: NEVER modifies .epcb2/.esch2, NEVER moves components,
 * NEVER invokes auto-routing or alters `lib/pcb/*`.
 */

const fs = require('fs');
const path = require('path');

const { GEOMETRY_ALGORITHM_VERSION } = require('./error-model');
const { buildPcbGeometryModel } = require('./geometry-model');
const { createComponentInternalEdge, traceNetPath, STATIC_GEOMETRY_DISCLAIMER } = require('./path-tracer');
const { analyzeRoutingQuality } = require('./routing-quality');
const { analyzeGroundAndReturnPaths } = require('./ground-return-audit');
const { extractSchematicPinDefinitions, analyzePowerLoopsAndGateDrive } = require('./power-loop-audit');
const { analyzeSwitchNode } = require('./switch-node-audit');
const { analyzeComponentPlacement } = require('./component-placement-audit');
const { runManufacturingRoutingAudit } = require('./manufacturing-audit');
const {
  REPORT_SCHEMA_VERSION,
  DEFAULT_CHECK_SPECS,
  STATIC_ANALYSIS_DISCLAIMER,
  evaluateScoreAndVerdict,
  buildReproducibilityFingerprint,
  renderRoutingReviewMarkdown,
} = require('./routing-report');

/**
 * Resolve `.epcb2` and `.esch2` paths automatically from an `.eprj3` project file or directory.
 */
function resolveProjectDesignFiles({ eprj3Path = null, epcb2Path = null, esch2Paths = null } = {}) {
  let resolvedEpcb2 = epcb2Path || null;
  const resolvedEsch2 = Array.isArray(esch2Paths) ? [...esch2Paths] : (esch2Paths ? [esch2Paths] : []);

  if (eprj3Path && fs.existsSync(eprj3Path)) {
    const projDir = fs.statSync(eprj3Path).isDirectory() ? eprj3Path : path.dirname(eprj3Path);
    if (!resolvedEpcb2) {
      const pcbDir = path.join(projDir, 'pcb');
      if (fs.existsSync(pcbDir)) {
        const epcbs = fs.readdirSync(pcbDir).filter((f) => f.endsWith('.epcb2')).sort();
        if (epcbs.length) resolvedEpcb2 = path.join(pcbDir, epcbs[0]);
      }
    }
    if (!resolvedEsch2.length) {
      const schRoot = path.join(projDir, 'sch');
      if (fs.existsSync(schRoot)) {
        const walk = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const fp = path.join(dir, ent.name);
            if (ent.isDirectory()) walk(fp);
            else if (ent.name.endsWith('.esch2')) resolvedEsch2.push(fp);
          }
        };
        walk(schRoot);
        resolvedEsch2.sort();
      }
    }
  }

  return { epcb2Path: resolvedEpcb2, esch2Paths: resolvedEsch2 };
}

/**
 * Run the complete 20-check Stage 2 PCB Routing Review & Quality Analysis.
 */
function runPcbRoutingReview(options = {}) {
  const {
    eprj3Path = null,
    epcb2Path = null,
    esch2Paths = null,
    geometryInput = null, // Optional in-memory raw geometry for unit tests
    spec = null,
    specPath = null,
    topology = null,
    pinDefinitions = null,
    gerberPath = null,
    skipManufacturing = false,
    designRules = {},
    config = {},
    crossDimensionDeductionPolicy = {},
    runtimeProbe = null,
  } = options;

  const files = resolveProjectDesignFiles({ eprj3Path, epcb2Path, esch2Paths });
  const loadedSpec = spec || (specPath && fs.existsSync(specPath) ? JSON.parse(fs.readFileSync(specPath, 'utf8')) : null);
  const effTopology = topology || loadedSpec?.topology || null;

  // 1. Build real PCB geometry model (Layer 1)
  const modelSource = geometryInput || files.epcb2Path;
  if (!modelSource) {
    throw new Error('runPcbRoutingReview requires --eprj3, --epcb2, or in-memory geometryInput');
  }
  const geometryModel = buildPcbGeometryModel(modelSource, { designRules });

  // 2. Routing quality, via transitions, width compliance & dual congestion (Layer 2)
  const routingQuality = analyzeRoutingQuality(geometryModel, {
    spec: loadedSpec,
    designRules,
    requiredWidthByNet: config.requiredWidthByNet || {},
    thresholds: config.qualityThresholds || {},
    congestionConfig: config.congestionConfig || {},
    minClearanceMil: designRules.minClearanceMil,
  });

  // 3. Ground plane 5-class & return-via proximity audit
  const groundAudit = analyzeGroundAndReturnPaths(geometryModel, config.groundConfig || {});

  // 4. Topology-driven power loops, gate drive & current sense (Algorithm 5A)
  const powerLoops = analyzePowerLoopsAndGateDrive(geometryModel, {
    topology: effTopology,
    esch2Paths: files.esch2Paths,
    pinDefinitions,
    thresholds: config.powerLoopThresholds || {},
  });

  // 5. Topology-verified switch-node audit
  const switchNode = analyzeSwitchNode(geometryModel, {
    verifiedSwitchNet: powerLoops.verifiedSwitchNet || null,
    thresholds: config.switchNodeThresholds || {},
  });

  // 6. Read-only component placement audit
  const placement = analyzeComponentPlacement(geometryModel, powerLoops, {
    thresholds: config.placementThresholds || {},
  });

  // 7. Independent Gerber & manufacturing audit (RT-MFG-01..04)
  const manufacturing = runManufacturingRoutingAudit({
    gerberPath,
    geometryModel,
    expectedLayerCount: geometryModel.copperStack.length || 2,
    skipManufacturing,
    clusterTolMm: config.outlineClusterTolMm ?? 0.05,
    drillOptions: config.drillOptions || {},
    hvKeepoutRectMm: config.hvKeepoutRectMm || null,
  });

  // ---- Assemble all 20 standardized checks cleanly ----
  const checks = [];

  // RT-CON-01: Same-net connectivity
  const con = geometryModel.sameNetConnectivity;
  checks.push({
    checkId: 'RT-CON-01',
    dimension: 'connectivity',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: con.status,
    weightPoints: 10,
    deductionPoints: con.status === 'CRITICAL' ? Math.min(10, con.brokenNets.length * 5) : 0,
    dedupKey: con.brokenNets.length ? `open_net:${con.brokenNets[0].net}` : 'same_net_connectivity',
    rootCauseKey: con.brokenNets.length ? `open_net:${con.brokenNets[0].net}` : 'same_net_connectivity',
    evidenceType: con.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
    confidence: con.status === 'UNKNOWN' ? 'LOW' : 'HIGH',
    measured: `开路网络=${con.brokenNets.length}，不确定接触=${con.ambiguousContacts.length}，已检验网络=${Object.keys(con.netConnectivity).length}`,
    threshold: '同网真实铜箔全连通 (K_n=1)，0 断网',
    affected: con.brokenNets.map((b) => b.net),
    reason: con.brokenNets.length ? `检出断网: ${con.brokenNets.map((b) => `${b.net}(K=${b.componentCount})`).join(', ')}` : (con.status === 'UNKNOWN' ? '存在几何误差区间跨边界或缺失 PAD_NET' : '同网连通性完整'),
  });

  // RT-CON-02: Inter-net physical shorts & clearance conflicts
  const ic = geometryModel.interNetConflicts;
  const shortConflicts = (ic.conflicts || []).filter((c) => c.conflictType === 'SHORT_OVERLAP');
  const unknownInterConflicts = (ic.conflicts || []).filter((c) => c.status === 'UNKNOWN');
  checks.push({
    checkId: 'RT-CON-02',
    dimension: 'connectivity',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: ic.status,
    weightPoints: 10,
    deductionPoints: ic.status === 'CRITICAL' ? 10 : (ic.status === 'WARNING' ? Math.min(6, ic.clearanceViolationCount * 2) : 0),
    dedupKey: shortConflicts.length ? `short:${shortConflicts[0].netA}_${shortConflicts[0].netB}` : 'inter_net_conflicts',
    rootCauseKey: shortConflicts.length ? `short:${shortConflicts[0].netA}_${shortConflicts[0].netB}` : 'inter_net_conflicts',
    evidenceType: ic.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
    confidence: ic.status === 'UNKNOWN' ? 'LOW' : 'HIGH',
    measured: `异网短路=${ic.shortCount}，间距违例=${ic.clearanceViolationCount}，不确定=${unknownInterConflicts.length}`,
    threshold: `0 异网铜箔短路，异网间距 >= ${designRules.minClearanceMil ?? 6} mil`,
    affected: shortConflicts.map((s) => `${s.netA}<->${s.netB}`),
    reason: ic.shortCount > 0 ? `检出 ${ic.shortCount} 处异网铜箔重叠/相交短路` : (ic.clearanceViolationCount > 0 ? `检出 ${ic.clearanceViolationCount} 处异网间距不足` : '无异网短路冲突'),
  });

  // RT-LOOP-01: Power loops
  const closedLoops = (powerLoops.loops || []).filter((l) => l.isClosedLoop);
  const brokenLoops = (powerLoops.loops || []).filter((l) => !l.loopClosureEvidence.allHopsVerified);
  checks.push({
    checkId: 'RT-LOOP-01',
    dimension: 'powerLoop',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: powerLoops.status,
    weightPoints: 10,
    deductionPoints: powerLoops.status === 'CRITICAL' ? 10 : (powerLoops.status === 'WARNING' ? 3 : 0),
    dedupKey: brokenLoops.length ? `loop_broken:${brokenLoops[0].loopId}` : 'power_loop_audit',
    rootCauseKey: brokenLoops.length ? `open_net:${brokenLoops[0].loopId}` : 'power_loop_audit',
    evidenceType: powerLoops.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : (closedLoops.some((l) => l.pathEvidence === 'MODEL_ASSUMPTION') ? 'MODEL_ASSUMPTION' : 'DERIVED_BY_ALGORITHM'),
    confidence: powerLoops.status === 'UNKNOWN' ? 'LOW' : 'MEDIUM',
    measured: `拓扑=${powerLoops.topology}(${powerLoops.topologyVariant || 'N/A'})，回路=${powerLoops.loops?.length || 0}（闭合=${closedLoops.length}），验证SW=${powerLoops.verifiedSwitchNet || 'UNKNOWN'}`,
    threshold: '拓扑功率换流回路引脚与铜箔连接完整、闭合证据充分',
    affected: brokenLoops.map((l) => l.loopId),
    reason: powerLoops.missingEvidence?.length ? powerLoops.missingEvidence.join('；') : (brokenLoops.length ? `回路断裂: ${brokenLoops.map((l) => l.loopId).join(', ')}` : '拓扑功率回路识别与外部铜箔验证完成'),
  });

  // RT-LOOP-02: Copper thickness & trace width compliance
  const wc = routingQuality.widthCompliance;
  checks.push({
    checkId: 'RT-LOOP-02',
    dimension: 'powerLoop',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: wc.status,
    weightPoints: 6,
    deductionPoints: wc.status === 'WARNING' ? Math.min(6, wc.violations.length * 2) : 0,
    dedupKey: 'trace_width_copper_compliance',
    rootCauseKey: 'trace_width_copper_compliance',
    evidenceType: wc.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'FACT_FROM_FILE',
    confidence: wc.status === 'UNKNOWN' ? 'LOW' : 'HIGH',
    measured: `铜厚=${wc.copperOz != null ? `${wc.copperOz}oz (${wc.copperOzSource})` : 'MISSING'}，线宽违例=${wc.violations.length}`,
    threshold: '具备铜厚参数且关键功率线宽满足载流规则',
    affected: wc.violations.map((v) => v.net),
    reason: wc.reason || (wc.violations.length ? `线宽不足网络: ${wc.violations.map((v) => v.net).join(', ')}` : '铜厚与线宽核验通过'),
  });

  // RT-LOOP-03: Read-only component placement audit
  checks.push({
    checkId: 'RT-LOOP-03',
    dimension: 'powerLoop',
    criticality: 'NON_CRITICAL',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: placement.status,
    weightPoints: 4,
    deductionPoints: placement.status === 'WARNING' ? Math.min(3, placement.warnings.length + placement.crowdingPairs.length) : 0,
    dedupKey: 'component_placement_audit',
    rootCauseKey: 'component_placement_audit',
    evidenceType: placement.evidenceType,
    confidence: placement.confidence,
    measured: `器件=${placement.componentCount}，关键邻近指标=${placement.proximityMetrics.length}，预警=${placement.warnings.length}，密集对=${placement.crowdingPairs.length}`,
    threshold: '关键功率器件邻近度与焊盘包络间隙在经验预警范围内',
    affected: placement.crowdingPairs.map((c) => c.refs.join('<->')),
    reason: placement.warnings[0] || '布局紧凑度与间距评估通过',
  });

  // RT-GND-01, RT-GND-02, RT-GND-03
  checks.push({
    checkId: 'RT-GND-01',
    dimension: 'groundReturn',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: !groundAudit.hasGroundPlane && groundAudit.groundNets.length > 0 ? 'CRITICAL' : (groundAudit.groundNets.length === 0 ? 'UNKNOWN' : 'PASS'),
    weightPoints: 6,
    deductionPoints: !groundAudit.hasGroundPlane && groundAudit.groundNets.length > 0 ? 6 : 0,
    dedupKey: 'ground_plane_presence',
    rootCauseKey: 'ground_plane_presence',
    evidenceType: 'DERIVED_BY_ALGORITHM',
    confidence: 'HIGH',
    measured: `地网=[${groundAudit.groundNets.join(',')}]，单点桥接=${groundAudit.singlePointLinkedGrounds.length}，跨层过孔缝合区=${groundAudit.multiLayerViaStitchedRegions.length}`,
    threshold: '存在有效参考地平面并明确区分隔离域/单点星形桥接',
    affected: groundAudit.groundNets,
    reason: groundAudit.hasGroundPlane ? '参考地平面与域隔离结构明确' : '未检出有效参考地平面',
  });

  const deadCnt = groundAudit.genuinelyIsolatedDeadCopper.length;
  const neckCnt = groundAudit.narrowReturnChannels.filter((n) => n.severity === 'WARNING').length;
  checks.push({
    checkId: 'RT-GND-02',
    dimension: 'groundReturn',
    criticality: 'NON_CRITICAL',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: (deadCnt > 0 || neckCnt > 0) ? 'WARNING' : 'PASS',
    weightPoints: 5,
    deductionPoints: Math.min(4, deadCnt * 1 + neckCnt * 2),
    dedupKey: 'ground_dead_copper_and_neck',
    rootCauseKey: 'ground_dead_copper_and_neck',
    evidenceType: 'DERIVED_BY_ALGORITHM',
    confidence: 'HIGH',
    measured: `真正孤立死铜岛=${deadCnt}，非板边狭窄回流瓶颈=${neckCnt}`,
    threshold: '0 真正孤立无效死铜岛，无明显狭窄回流瓶颈',
    affected: groundAudit.genuinelyIsolatedDeadCopper.map((d) => `${d.net}@L${d.layer}`),
    reason: deadCnt > 0 ? `检出 ${deadCnt} 块无焊盘/无过孔孤立死铜` : (neckCnt > 0 ? `检出 ${neckCnt} 处狭窄回流通道` : '无孤立死铜岛与狭窄瓶颈'),
  });

  const missRetCnt = groundAudit.returnViaCheck.missingReturnViaCount;
  checks.push({
    checkId: 'RT-GND-03',
    dimension: 'groundReturn',
    criticality: 'NON_CRITICAL',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: missRetCnt > 0 ? 'WARNING' : 'PASS',
    weightPoints: 4,
    deductionPoints: Math.min(3, missRetCnt),
    dedupKey: 'cross_layer_return_via',
    rootCauseKey: 'cross_layer_return_via',
    evidenceType: 'DERIVED_BY_ALGORITHM',
    confidence: 'HIGH',
    measured: `检验换层过孔=${groundAudit.returnViaCheck.checkedTransitionViaCount}，缺少邻近地回流过孔=${missRetCnt}`,
    threshold: `换层信号/功率过孔半径 ${groundAudit.returnViaCheck.returnViaRadiusMil} mil 内存在共层地回流过孔`,
    affected: groundAudit.returnViaCheck.missingReturnVias.map((v) => `${v.net}(${v.viaId})`),
    reason: missRetCnt > 0 ? `${missRetCnt} 处跨层过孔缺少邻近地回流过孔` : '跨层回流地过孔邻近性通过',
  });

  // RT-GATE-01: Half-Bridge Gate Drive (N/A for non-Half-Bridge topologies without gate driver!)
  const isHb = powerLoops.topology === 'halfbridge';
  const gd = powerLoops.gateDrive;
  if (!isHb && (!gd || gd.status === 'UNKNOWN' && !powerLoops.discoveredComponents?.drivers?.length)) {
    checks.push({
      checkId: 'RT-GATE-01',
      dimension: 'criticalRouting',
      criticality: 'CRITICAL_GATE',
      applicable: false,
      executionStatus: 'EXECUTED',
      resultStatus: 'N/A',
      weightPoints: 6,
      deductionPoints: 0,
      dedupKey: 'gate_drive_na',
      rootCauseKey: 'gate_drive_na',
      evidenceType: 'FACT_FROM_FILE',
      confidence: 'HIGH',
      measured: `当前拓扑 (${powerLoops.topology}) 无半桥双路独立栅极驱动回路`,
      threshold: 'N/A',
      affected: [],
      reason: 'TOPOLOGY_NOT_APPLICABLE',
    });
  } else {
    checks.push({
      checkId: 'RT-GATE-01',
      dimension: 'criticalRouting',
      criticality: 'CRITICAL_GATE',
      applicable: true,
      executionStatus: 'EXECUTED',
      resultStatus: gd?.status || 'UNKNOWN',
      weightPoints: 6,
      deductionPoints: gd?.status === 'CRITICAL' ? 6 : (gd?.status === 'WARNING' ? Math.min(4, (gd.warnings?.length || 1) * 2) : 0),
      dedupKey: 'halfbridge_gate_drive',
      rootCauseKey: 'halfbridge_gate_drive',
      evidenceType: gd?.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
      confidence: gd?.status === 'UNKNOWN' ? 'LOW' : 'MEDIUM',
      measured: gd?.highSide
        ? `HS充=${gd.highSide.subLoops.gateChargingPath.pcbCopperLengthMil ?? 'N/A'}mil / 放=${gd.highSide.subLoops.gateDischargingPath.pcbCopperLengthMil ?? 'N/A'}mil (${gd.highSide.driveNetworkTopology})；LS充=${gd.lowSide.subLoops.gateChargingPath.pcbCopperLengthMil ?? 'N/A'}mil / 回流=${gd.lowSide.subLoops.driverReturnPath.pcbCopperLengthMil ?? 'N/A'}mil${gd.lowSide.subLoops.driverReturnPath.traversesHighCurrentShunt ? ' [经大电流采样电阻!]' : ''}`
        : (gd?.reason || 'UNKNOWN'),
      threshold: '上下桥臂 4 审查段 + 4 完整驱动子回路连通，低边参考回流不经大电流采样路径，6 类分项对称',
      affected: gd?.lowSide?.subLoops?.driverReturnPath?.traversedShuntRefs || [],
      reason: gd?.warnings?.length ? gd.warnings.join('；') : (gd?.reason || '栅极驱动几何审查通过'),
    });
  }

  // RT-SENSE-01: Current Sense Parallel & Kelvin 4-Wire
  const cs = powerLoops.currentSense;
  const csApplicable = Boolean(cs && cs.status !== 'N/A');
  checks.push({
    checkId: 'RT-SENSE-01',
    dimension: 'criticalRouting',
    criticality: 'CRITICAL_GATE',
    applicable: csApplicable,
    executionStatus: 'EXECUTED',
    resultStatus: cs?.status || 'N/A',
    weightPoints: 5,
    deductionPoints: cs?.status === 'CRITICAL' ? 5 : (cs?.status === 'WARNING' ? 2 : 0),
    dedupKey: 'current_sense_kelvin',
    rootCauseKey: 'current_sense_kelvin',
    evidenceType: cs?.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
    confidence: cs?.status === 'UNKNOWN' ? 'LOW' : 'HIGH',
    measured: csApplicable
      ? `并联核验=${cs.parallelVerified} (${cs.parallelCount}颗: ${(cs.shuntRefs || []).join('/')})，支路偏差=${cs.branchSpreadPct ?? 'N/A'}%，Kelvin=${cs.kelvinCheck?.classification || 'N/A'}`
      : '无低边采样电阻',
    threshold: 'PAD_NET 证实并联关系、支路均衡、采用差分 Kelvin 四线采样',
    affected: cs?.shuntRefs || [],
    reason: cs?.kelvinCheck?.detail || cs?.detail || cs?.reason || '采样网络审查通过',
  });

  // RT-SW-01: Topology-verified Switch Node
  checks.push({
    checkId: 'RT-SW-01',
    dimension: 'criticalRouting',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: switchNode.status,
    weightPoints: 4,
    deductionPoints: switchNode.status === 'WARNING' ? Math.min(3, (switchNode.couplingRisks?.length || 0) + (switchNode.pourCountOnSw > 0 ? 1 : 0)) : 0,
    dedupKey: 'switch_node_audit',
    rootCauseKey: 'switch_node_audit',
    evidenceType: switchNode.evidenceType,
    confidence: switchNode.confidence,
    measured: switchNode.topologyVerified
      ? `SW=${switchNode.switchNet}，单层最大铜面积=${switchNode.maxSingleLayerAreaMm2}mm²，SW铺铜=${switchNode.pourCountOnSw}，近距耦合风险=${switchNode.couplingRisks.length}`
      : switchNode.reason,
    threshold: '拓扑交叉确认开关节点、控制 SW 净铜面积与敏感信号耦合距离',
    affected: switchNode.couplingRisks?.map((c) => c.victimNet) || [],
    reason: switchNode.warnings?.length ? switchNode.warnings.join('；') : (switchNode.reason || '开关节点审查通过'),
  });

  // RT-VIA-01: Cross-layer via integrity & 5-class classification
  const unkCross = con.unknownCrossLayerItems || [];
  const vs = routingQuality.viaSummary;
  checks.push({
    checkId: 'RT-VIA-01',
    dimension: 'viaTransitions',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: unkCross.length > 0 ? 'UNKNOWN' : 'PASS',
    weightPoints: 5,
    deductionPoints: 0,
    dedupKey: 'via_cross_layer_integrity',
    rootCauseKey: 'via_cross_layer_integrity',
    evidenceType: unkCross.length > 0 ? 'UNVERIFIED_LIMITATION' : 'FACT_FROM_FILE',
    confidence: unkCross.length > 0 ? 'LOW' : 'HIGH',
    measured: `总过孔=${vs.totalVias} (地缝合=${vs.countsByClass['Ground Stitching Via']}, 功率=${vs.countsByClass['Power Via']}, 散热=${vs.countsByClass['Thermal Via']}, 信号=${vs.countsByClass['Signal Via']}, 未分类=${vs.countsByClass['Unclassified Via']})，跨层未知=${unkCross.length}`,
    threshold: '所有过孔/焊盘具备完整起止层与镀层属性（不因高数量地/散热过孔扣分）',
    affected: unkCross.map((u) => u.id),
    reason: unkCross.length > 0 ? `${unkCross.length} 处过孔/焊盘缺少跨层起止层或镀层信息` : '过孔跨层属性与 5 类分类完整',
  });

  // RT-VIA-02: Potentially unnecessary bounce-back transitions
  const bounceCnt = vs.potentiallyUnnecessaryTransitions.length;
  checks.push({
    checkId: 'RT-VIA-02',
    dimension: 'viaTransitions',
    criticality: 'NON_CRITICAL',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: bounceCnt > 0 ? 'WARNING' : 'PASS',
    weightPoints: 5,
    deductionPoints: Math.min(3, bounceCnt),
    dedupKey: 'potentially_unnecessary_via_transition',
    rootCauseKey: 'potentially_unnecessary_via_transition',
    evidenceType: 'DERIVED_BY_ALGORITHM',
    confidence: 'MEDIUM',
    measured: `潜在冗余往返换层=${bounceCnt}`,
    threshold: '0 潜在冗余短距往返换层（须找到更优替代路径后方可认定可优化）',
    affected: vs.potentiallyUnnecessaryTransitions.map((t) => `${t.net}(${t.viaA}/${t.viaB})`),
    reason: bounceCnt > 0 ? `检出 ${bounceCnt} 处 potentially_unnecessary_via_transition` : '未检出潜在冗余往返换层',
  });

  // RT-DET-01: Weighted MST detour ratio
  const warnDetours = routingQuality.perNetMetrics.filter((m) => m.detourStatus === 'WARNING');
  checks.push({
    checkId: 'RT-DET-01',
    dimension: 'congestionDetour',
    criticality: 'NON_CRITICAL',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: warnDetours.length > 0 ? 'WARNING' : 'PASS',
    weightPoints: 4,
    deductionPoints: Math.min(4, warnDetours.length),
    dedupKey: 'net_detour_ratio',
    rootCauseKey: 'net_detour_ratio',
    evidenceType: 'DERIVED_BY_ALGORITHM',
    confidence: 'HIGH',
    measured: `总走线=${routingQuality.totalTrackLengthMil}mil，绕行超预警网络=${warnDetours.length}/${routingQuality.netCount}`,
    threshold: '关键网绕行系数 <= 1.35、普通网 <= 1.50（可配置经验预警值；地网 N/A、等长网仅豁免绕行扣分）',
    affected: warnDetours.map((m) => `${m.net}(${m.detourRatio})`),
    reason: warnDetours.length ? `绕行预警网络: ${warnDetours.slice(0, 5).map((m) => `${m.net}=${m.detourRatio}`).join(', ')}` : '各网络绕行系数正常',
  });

  // RT-OCC-01: Geometric copper union occupancy κ_occ
  const occ = routingQuality.congestion.occupancy;
  checks.push({
    checkId: 'RT-OCC-01',
    dimension: 'congestionDetour',
    criticality: 'NON_CRITICAL',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: occ.status,
    weightPoints: 3,
    deductionPoints: occ.status === 'WARNING' ? Math.min(2, occ.hotspots.length) : 0,
    dedupKey: 'geometric_copper_occupancy',
    rootCauseKey: 'geometric_copper_occupancy',
    evidenceType: occ.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
    confidence: occ.status === 'UNKNOWN' ? 'LOW' : 'MEDIUM',
    measured: `最大铜箔并集占用率 κ_occ=${occ.maxOccupancyRatio ?? 'N/A'}，热点网格=${occ.hotspots.length}（5mil 位图估算，provenAreaErrorBound=null）`,
    threshold: `κ_occ <= ${occ.occupancyWarnThreshold ?? 0.75}（可配置经验预警值，整板铺铜单独统计）`,
    affected: occ.hotspots.slice(0, 5).map((h) => h.cellId),
    reason: occ.hotspots.length ? `检出 ${occ.hotspots.length} 个高几何占用率网格` : '几何铜箔占用率正常',
  });

  // RT-PRS-01: Cutline routing resource pressure ψ_res
  const prs = routingQuality.congestion.routingPressure;
  checks.push({
    checkId: 'RT-PRS-01',
    dimension: 'congestionDetour',
    criticality: 'CRITICAL_GATE',
    applicable: true,
    executionStatus: 'EXECUTED',
    resultStatus: prs.status,
    weightPoints: 3,
    deductionPoints: prs.status === 'CRITICAL' ? 3 : (prs.status === 'WARNING' ? 1 : 0),
    dedupKey: 'cutline_routing_pressure',
    rootCauseKey: 'cutline_routing_pressure',
    evidenceType: prs.status === 'UNKNOWN' ? 'UNVERIFIED_LIMITATION' : 'DERIVED_BY_ALGORITHM',
    confidence: prs.status === 'UNKNOWN' ? 'LOW' : 'MEDIUM',
    measured: `最大资源压力 ψ_res=${prs.maxRoutingPressure === Infinity ? 'Infinity(完全堵塞)' : (prs.maxRoutingPressure ?? 'N/A')}，超压/堵塞网格=${(prs.hotspots || []).length}`,
    threshold: '切面可用通道 > 0 且 ψ_res <= 1.0（需明确最小线距规则，缺失返回 UNKNOWN）',
    affected: (prs.hotspots || []).slice(0, 5).map((c) => `${c.cellId}(${c.channelState})`),
    reason: prs.reason || ((prs.hotspots || []).length ? `检出 ${prs.hotspots.length} 处切面资源堵塞/过载` : '切面布线资源压力正常'),
  });

  // RT-MFG-01 .. RT-MFG-04: Manufacturing checks from manufacturing-audit.js
  checks.push(...manufacturing.checks);

  // ---- Score, Coverage & Independent 3-State Verdict ----
  const scored = evaluateScoreAndVerdict(DEFAULT_CHECK_SPECS, checks, crossDimensionDeductionPolicy);

  // ---- 4-Level Evidence Partition ----
  const evidencePartition = {
    FACT_FROM_FILE: [
      `.epcb2 铜层堆叠 [${geometryModel.copperStack.join(', ')}]，共读取 ${geometryModel.inputCounts.components} 器件、${geometryModel.inputCounts.pads} 焊盘（${geometryModel.inputCounts.padNetRecords} 条 PAD_NET）、${geometryModel.inputCounts.lines} 直线、${geometryModel.inputCounts.arcs} 弧线、${geometryModel.inputCounts.vias} 过孔、${geometryModel.inputCounts.pours} 铺铜`,
      ...(files.esch2Paths.length ? [`从 ${files.esch2Paths.length} 个 .esch2 原理图内嵌 SYMBOL/SCH_PAGE 抽取真实器件引脚定义`] : []),
      ...(manufacturing.fileHashes.length ? [`独立校验 Gerber ZIP 及内部 ${manufacturing.fileHashes.length} 个制造文件 SHA-256`] : []),
    ],
    DERIVED_BY_ALGORITHM: [
      '同网真实铜箔几何连通性与异网物理冲突分离计算（含误差传播上界 δ_err）',
      '加权网络 3 模式 MST 绕行系数、5 类过孔分类、5 类参考地铜箔识别与跨层回流过孔检查',
      '5 mil 子栅格位图铜箔并集占用率 (κ_occ) 与一维切面投影布线资源压力 (ψ_res)',
    ],
    MODEL_ASSUMPTION: [
      '功率回路中的 MOSFET D-S 沟道/体二极管、二极管 A-K、无源二端器件与集成 IC 内部导通均以 COMPONENT_INTERNAL_EDGE 建模，不计入 PCB 铜箔面积与走线长度',
      '2D 闭环投影面积 (pathDerivedApproxLoopAreaMm2) 仅为几何参考，不代表真实寄生电感或 EMI 幅值',
      '经验阈值（绕行 1.35/1.50/1.80、栅极 450mil/30%、κ_occ 0.75、SW 耦合 40mil）均为可配置初始预警值，非行业标准',
    ],
    UNVERIFIED_LIMITATION: [
      STATIC_ANALYSIS_DISCLAIMER,
      STATIC_GEOMETRY_DISCLAIMER,
      ...(manufacturing.status === 'UNKNOWN' ? ['未提供真实 Gerber ZIP 归档，独立制造文件审查（RT-MFG-01~04）未执行并导致最终结论为 ANALYSIS_INCOMPLETE'] : []),
      ...(routingQuality.widthCompliance.status === 'UNKNOWN' ? ['缺少 PCB 铜厚参数，载流线宽合规性（RT-LOOP-02）为 UNKNOWN'] : []),
      ...(powerLoops.pinDefinitionSource === 'MISSING' ? ['缺少原理图引脚定义，拓扑功率回路与开关节点审查受限为 UNKNOWN'] : []),
    ],
  };

  // ---- Reproducibility Fingerprint ----
  const reproducibility = buildReproducibilityFingerprint({
    epcb2Path: files.epcb2Path,
    esch2Paths: files.esch2Paths,
    specPath,
    spec: loadedSpec,
    gerberPath,
    gerberFileHashes: manufacturing.fileHashes,
    configSnapshot: {
      topology: effTopology,
      designRules,
      skipManufacturing,
      crossDimensionDeductionPolicy: scored.crossDimensionDeductionPolicy,
      config,
    },
    inputCounts: geometryModel.inputCounts,
    parseDiagnostics: {
      failedRecordCount: geometryModel.parseDiagnostics.failedRecordCount,
      degradedFallbackCount: geometryModel.parseDiagnostics.degradedFallbackCount,
      missingDataItems: [
        ...(powerLoops.missingEvidence || []),
        ...(manufacturing.status === 'UNKNOWN' ? ['MISSING_GERBER_ZIP'] : []),
        ...(routingQuality.widthCompliance.status === 'UNKNOWN' ? ['MISSING_COPPER_THICKNESS'] : []),
      ],
    },
    executedChecks: scored.executedChecks,
    unexecutedChecks: scored.unexecutedChecks,
    runtimeProbe,
  });

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    geometryAlgorithmVersion: GEOMETRY_ALGORITHM_VERSION,
    disclaimer: STATIC_ANALYSIS_DISCLAIMER,
    verdict: scored.verdict,
    partialCoverageWarning: scored.partialCoverageWarning,
    score: scored.score,
    checks: scored.checks,
    deductions: scored.deductions,
    evidencePartition,
    reproducibility,
    sections: {
      connectivity: geometryModel.sameNetConnectivity,
      interNetConflicts: geometryModel.interNetConflicts,
      routingQuality,
      groundAudit,
      powerLoops,
      switchNode,
      placement,
      manufacturing: {
        status: manufacturing.status,
        archiveSha256: manufacturing.archiveSha256,
        fileHashes: manufacturing.fileHashes,
        outlineAnalysis: manufacturing.gerberAnalysis?.outlineAnalysis || null,
        drillAudit: manufacturing.gerberAnalysis?.drillAudit || null,
        layerAlignment: manufacturing.gerberAnalysis?.layerAlignment || null,
        edaDiffs: manufacturing.gerberAnalysis?.edaDiffs || [],
      },
    },
  };
}

module.exports = {
  runPcbRoutingReview,
  resolveProjectDesignFiles,
  traceNetPath,
  buildPcbGeometryModel,
  extractSchematicPinDefinitions,
  createComponentInternalEdge,
  renderRoutingReviewMarkdown,
  DEFAULT_CHECK_SPECS,
};
