'use strict';

/**
 * PCB Routing Review — Routing Quality Analysis (v4.1):
 *  - 7 weighted net categories (prioritizing NET.netType & explicit topology roles, never fabricating certainty).
 *  - Per-net real copper length (LINE + ARC) & 3-mode Detour Ratio (Euclidean MST default, Octilinear 45°,
 *    Manhattan 90° for explicit orthogonal nets; N/A for ground planes & pour-dominated nets; UNKNOWN on
 *    missing netlist/pads; length-matched nets exempt ONLY from detour penalty, never from clearance/width!).
 *  - 5-class Via classification (Signal / Power / Ground Stitching / Thermal / Unclassified) without
 *    penalizing high ground-stitching / thermal / parallel-power via counts.
 *  - Bounce-back via transition detection strictly labeled `potentially_unnecessary_via_transition`.
 *  - Trace width & copper thickness compliance (UNKNOWN when copper thickness or required current missing).
 *  - Integrates dual congestion metrics (geometric occupancy κ_occ + routing resource pressure ψ_res).
 */

const { analyzeGeometricOccupancy, analyzeRoutingResourcePressure } = require('./congestion-model');

const DEFAULT_NET_CATEGORY_WEIGHTS = Object.freeze({
  high_current_power: 2.5,
  switch_node: 2.5,
  gate_drive: 2.0,
  current_sense: 2.0,
  sensitive_analog: 2.0,
  differential: 1.8,
  general_signal: 1.0,
});

const DEFAULT_QUALITY_THRESHOLDS = Object.freeze({
  detourWarn: 1.50,              // Configurable empirical heuristic (NOT an industry standard)
  detourSevere: 1.80,            // Configurable empirical heuristic
  criticalDetourWarn: 1.35,      // Configurable empirical heuristic
  bounceBackMaxSpacingMil: 150,  // Configurable heuristic for potentially_unnecessary_via_transition
  thermalViaRadiusMil: 80,
});

const GROUND_NETS = new Set(['GND', 'PGND', 'AGND', 'DGND', 'SGND']);

function classifyNetCategory(net, netMeta = {}, explicitNetRoles = {}) {
  if (explicitNetRoles && explicitNetRoles[net]) {
    return { category: explicitNetRoles[net], source: 'EXPLICIT_TOPOLOGY_ROLE' };
  }
  const meta = netMeta[net] || {};
  if (meta.differentialName) {
    return { category: 'differential', source: 'NET_DIFFERENTIAL_ATTR' };
  }
  const nt = String(meta.netType || '').toUpperCase();
  const up = String(net || '').toUpperCase();

  if (nt === 'PWR_SW') return { category: 'switch_node', source: 'NET_CLASS' };
  if (nt === 'PWR_HV' || nt === 'PWR_MAIN' || nt === 'PWR_AC') return { category: 'high_current_power', source: 'NET_CLASS' };
  if (nt === 'SIG_FB') return { category: 'sensitive_analog', source: 'NET_CLASS' };

  // Conservative fallback hints tagged with lower source provenance
  if (/^(SW|PHASE|PH\d*)$/.test(up)) return { category: 'switch_node', source: 'NAME_HINT' };
  if (/^(HO_DRV|LO_DRV|Q\d+_G|GATE|DRV_H|DRV_L)$/.test(up)) return { category: 'gate_drive', source: 'NAME_HINT' };
  if (/^(ISENSE|CS|I_SNS|SHUNT|SENSE)/.test(up)) return { category: 'current_sense', source: 'NAME_HINT' };
  if (/^(FB|VFB|COMP|VREF)$/.test(up)) return { category: 'sensitive_analog', source: 'NAME_HINT' };
  if (/^(VBUS|VIN|VIN_RAW|VIN_PROT|VOUT|VRECT|Q2_S|PGND|GND)$/.test(up)) return { category: 'high_current_power', source: 'NAME_HINT' };
  return { category: 'general_signal', source: 'DEFAULT' };
}

function pairLowerBoundDist(a, b, mode = 'euclidean') {
  const dx = Math.abs(a.x - b.x);
  const dy = Math.abs(a.y - b.y);
  if (mode === 'orthogonal_90') return dx + dy;
  if (mode === 'octilinear_45') return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  return Math.hypot(dx, dy); // default euclidean
}

/**
 * Prim MST length over a set of pad coordinates under the specified distance metric.
 */
function computePadMstLowerBound(pads, mode = 'euclidean') {
  if (!pads || pads.length < 2) return 0;
  const n = pads.length;
  const used = new Array(n).fill(false);
  used[0] = true;
  let total = 0;
  for (let step = 1; step < n; step++) {
    let bestD = Infinity;
    let bestV = -1;
    for (let u = 0; u < n; u++) {
      if (!used[u]) continue;
      for (let v = 0; v < n; v++) {
        if (used[v]) continue;
        const d = pairLowerBoundDist(pads[u], pads[v], mode);
        if (d < bestD) { bestD = d; bestV = v; }
      }
    }
    if (bestV >= 0) {
      used[bestV] = true;
      total += bestD;
    }
  }
  return total;
}

/**
 * Infer board copper weight (oz) from explicit spec.copperOz or .epcb2 LAYER_PHYS copper thickness (1.378 mil ≈ 1 oz).
 */
function resolveCopperOz(geometryModel, spec = null) {
  if (spec?.copperOz != null && Number.isFinite(Number(spec.copperOz)) && Number(spec.copperOz) > 0) {
    return { ok: true, copperOz: Number(spec.copperOz), source: 'SPEC_INPUT' };
  }
  const physMap = geometryModel.layerPhysById;
  if (physMap && physMap.size > 0) {
    const topPhys = physMap.get(1) || physMap.get(2);
    if (topPhys?.thicknessMil != null && topPhys.thicknessMil > 0) {
      return { ok: true, copperOz: Number((topPhys.thicknessMil / 1.378).toFixed(2)), source: 'LAYER_PHYS_THICKNESS' };
    }
  }
  return { ok: false, copperOz: null, source: 'MISSING' };
}

/**
 * Classify every via into 5 deterministic categories (v4.1):
 *   Signal Via | Power Via | Ground Stitching Via | Thermal Via | Unclassified Via
 */
function classifyVias(geometryModel, netCategoryMap, options = {}) {
  const thermalR = Number(options.thermalViaRadiusMil ?? DEFAULT_QUALITY_THRESHOLDS.thermalViaRadiusMil);

  // Build power component BBoxes from pads belonging to IC/MOSFET/Shunt/LDO/Inductor parts
  const powerCompBoxes = [];
  const padsByComp = new Map();
  for (const pd of geometryModel.pads) {
    if (!pd.ref || pd.isStandalone) continue;
    if (!padsByComp.has(pd.ref)) padsByComp.set(pd.ref, []);
    padsByComp.get(pd.ref).push(pd);
  }
  for (const [ref, pds] of padsByComp.entries()) {
    if (!/^(U|Q|RS|D|L)\d+/i.test(ref)) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pds) {
      if (!p.bbox) continue;
      if (p.bbox.x0 < x0) x0 = p.bbox.x0; if (p.bbox.x1 > x1) x1 = p.bbox.x1;
      if (p.bbox.y0 < y0) y0 = p.bbox.y0; if (p.bbox.y1 > y1) y1 = p.bbox.y1;
    }
    if (Number.isFinite(x0)) powerCompBoxes.push({ ref, x0, y0, x1, y1 });
  }

  const counts = {
    'Signal Via': 0,
    'Power Via': 0,
    'Ground Stitching Via': 0,
    'Thermal Via': 0,
    'Unclassified Via': 0,
  };
  const classified = [];

  for (const v of geometryModel.vias) {
    if (!v.net || v.crossLayerStatus === 'UNKNOWN' || v.connectedCopperLayers.length < 2) {
      counts['Unclassified Via']++;
      classified.push({ uid: v.uid, id: v.id, net: v.net, viaClass: 'Unclassified Via', dualRole: [], reason: !v.net ? 'NO_NET' : (v.crossLayerReason || 'SINGLE_LAYER') });
      continue;
    }

    const upNet = v.net.toUpperCase();
    const isGnd = GROUND_NETS.has(upNet);
    const cat = netCategoryMap[v.net]?.category || 'general_signal';
    const nearPowerComp = powerCompBoxes.find(
      (b) => v.x >= b.x0 - thermalR && v.x <= b.x1 + thermalR && v.y >= b.y0 - thermalR && v.y <= b.y1 + thermalR
    );

    let viaClass;
    const dualRole = [];
    if (isGnd && nearPowerComp) {
      viaClass = 'Thermal Via';
      dualRole.push('Thermal Via', 'Ground Stitching Via');
    } else if (isGnd) {
      viaClass = 'Ground Stitching Via';
    } else if (cat === 'high_current_power' || cat === 'switch_node') {
      viaClass = 'Power Via';
      if (nearPowerComp) dualRole.push('Power Via', 'Thermal Via');
    } else {
      viaClass = 'Signal Via';
    }

    counts[viaClass]++;
    classified.push({ uid: v.uid, id: v.id, net: v.net, x: v.x, y: v.y, viaClass, dualRole, nearComp: nearPowerComp?.ref || null });
  }

  return { counts, classified };
}

/**
 * Detect bounce-back layer transitions (La -> Lb -> La with inter-via spacing < maxSpacingMil) on non-plane nets.
 * Strictly classified as `potentially_unnecessary_via_transition` (NEVER proven defect without a DRC-valid alt path!).
 */
function detectPotentiallyUnnecessaryTransitions(geometryModel, viaClassMap, maxSpacingMil = 150) {
  const findings = [];
  // Build per-via touching track layers from verified contactEdges
  const trackLayersByVia = new Map(); // via.uid -> Set(layerId)
  const tracksByVia = new Map();      // via.uid -> [trackUid]
  for (const ce of geometryModel.contactEdges) {
    const pa = geometryModel.primByUid.get(ce.a);
    const pb = geometryModel.primByUid.get(ce.b);
    if (!pa || !pb) continue;
    if (pa.type === 'VIA' && (pb.type === 'LINE' || pb.type === 'ARC')) {
      if (!trackLayersByVia.has(pa.uid)) trackLayersByVia.set(pa.uid, new Set());
      trackLayersByVia.get(pa.uid).add(ce.layer);
      if (!tracksByVia.has(pa.uid)) tracksByVia.set(pa.uid, []);
      tracksByVia.get(pa.uid).push(pb.uid);
    } else if (pb.type === 'VIA' && (pa.type === 'LINE' || pa.type === 'ARC')) {
      if (!trackLayersByVia.has(pb.uid)) trackLayersByVia.set(pb.uid, new Set());
      trackLayersByVia.get(pb.uid).add(ce.layer);
      if (!tracksByVia.has(pb.uid)) tracksByVia.set(pb.uid, []);
      tracksByVia.get(pb.uid).push(pa.uid);
    }
  }

  // Group signal/drive/sense vias by net
  const viasByNet = new Map();
  for (const v of geometryModel.vias) {
    if (!v.net || GROUND_NETS.has(v.net.toUpperCase())) continue;
    const vc = viaClassMap.get(v.uid);
    if (vc && (vc.viaClass === 'Ground Stitching Via' || vc.viaClass === 'Thermal Via')) continue;
    if (!viasByNet.has(v.net)) viasByNet.set(v.net, []);
    viasByNet.get(v.net).push(v);
  }

  for (const [net, netVias] of viasByNet.entries()) {
    if (netVias.length < 2) continue;
    for (let i = 0; i < netVias.length; i++) {
      for (let j = i + 1; j < netVias.length; j++) {
        const va = netVias[i], vb = netVias[j];
        const dist = Math.hypot(va.x - vb.x, va.y - vb.y);
        if (dist >= maxSpacingMil) continue;
        const laSet = trackLayersByVia.get(va.uid) || new Set();
        const lbSet = trackLayersByVia.get(vb.uid) || new Set();
        // Check if both vias bridge the EXACT same pair of layers (La <-> Lb) -> La -> Lb -> La bounce-back!
        const sharedLayers = [...laSet].filter((l) => lbSet.has(l));
        if (sharedLayers.length >= 2) {
          findings.push({
            classification: 'potentially_unnecessary_via_transition',
            net,
            viaA: va.id,
            viaB: vb.id,
            spacingMil: Number(dist.toFixed(1)),
            layers: sharedLayers.sort((a, b) => a - b),
            note: '检测到同网近距往返换层（仅标为潜在冗余换层；须在优化阶段证明存在满足全部 DRC 的更优同层替代路径后才可定性为可优化换层）',
          });
        }
      }
    }
  }

  return findings;
}

/**
 * Full Routing Quality Evaluation (v4.1).
 */
function analyzeRoutingQuality(geometryModel, options = {}) {
  const thresholds = { ...DEFAULT_QUALITY_THRESHOLDS, ...(options.thresholds || {}) };
  const weights = { ...DEFAULT_NET_CATEGORY_WEIGHTS, ...(options.netWeights || {}) };
  const defaultRoutingMode = options.routingMode || 'euclidean'; // 'euclidean' | 'octilinear_45' | 'orthogonal_90'
  const netRoutingModes = options.netRoutingModes || {};
  const explicitNetRoles = options.explicitNetRoles || {};
  const spec = options.spec || null;
  const requiredWidthByNet = options.requiredWidthByNet || {};

  // Index pads, tracks, pours by net
  const padsByNet = new Map();
  for (const pd of geometryModel.pads) {
    if (!pd.net || pd.verticalClass === 'NPTH_HOLE') continue;
    if (!padsByNet.has(pd.net)) padsByNet.set(pd.net, []);
    padsByNet.get(pd.net).push(pd);
  }
  const tracksByNet = new Map();
  for (const t of [...geometryModel.lines, ...geometryModel.arcs]) {
    if (!t.net) continue;
    if (!tracksByNet.has(t.net)) tracksByNet.set(t.net, []);
    tracksByNet.get(t.net).push(t);
  }
  const poursByNet = new Map();
  for (const pr of geometryModel.pours) {
    if (!pr.net) continue;
    if (!poursByNet.has(pr.net)) poursByNet.set(pr.net, []);
    poursByNet.get(pr.net).push(pr);
  }

  const allNets = [...new Set([...padsByNet.keys(), ...tracksByNet.keys(), ...poursByNet.keys()])].sort();
  const netCategoryMap = {};
  const perNetMetrics = [];
  let totalTrackLengthMil = 0;

  for (const net of allNets) {
    const cls = classifyNetCategory(net, geometryModel.netMeta, explicitNetRoles);
    const weight = weights[cls.category] ?? 1.0;
    netCategoryMap[net] = { ...cls, weight };

    const segs = tracksByNet.get(net) || [];
    const netPads = padsByNet.get(net) || [];
    const netPours = poursByNet.get(net) || [];
    const lengthMil = segs.reduce((s, t) => s + (t.lengthMil || 0), 0);
    totalTrackLengthMil += lengthMil;

    const meta = geometryModel.netMeta[net] || {};
    const isLengthMatched = Boolean(meta.equalLengthGroupName || (options.lengthMatchedNets || []).includes(net));
    const isGroundPlane = GROUND_NETS.has(net.toUpperCase());
    const mode = netRoutingModes[net] || defaultRoutingMode;

    // Detour ratio calculation with strict N/A & UNKNOWN semantics
    let mstLowerBoundMil = null;
    let detourRatio = null;
    let detourStatus = 'PASS';
    let detourReason = null;

    if (isGroundPlane) {
      detourStatus = 'N/A';
      detourReason = 'GROUND_PLANE_NET';
    } else if (!geometryModel.sameNetConnectivity.hasNetlist) {
      detourStatus = 'UNKNOWN';
      detourReason = 'MISSING_NETLIST';
    } else if (netPads.length < 2) {
      detourStatus = 'N/A';
      detourReason = 'FEWER_THAN_TWO_PADS';
    } else if (netPours.length > 0 && lengthMil < 1.0) {
      detourStatus = 'N/A';
      detourReason = 'POUR_DOMINATED_NET';
    } else {
      mstLowerBoundMil = computePadMstLowerBound(netPads, mode);
      if (netPours.length > 0 && lengthMil < mstLowerBoundMil * 0.5) {
        // Pour carries >50% of interconnection
        detourStatus = 'N/A';
        detourReason = 'POUR_DOMINATED_NET';
      } else {
        detourRatio = Number((lengthMil / Math.max(mstLowerBoundMil, 1.0)).toFixed(3));
        const warnThresh = weight >= 2.0 ? thresholds.criticalDetourWarn : thresholds.detourWarn;
        if (isLengthMatched) {
          detourStatus = 'PASS';
          detourReason = 'LENGTH_MATCHED_NET_EXEMPT_FROM_DETOUR_ONLY';
        } else if (detourRatio > thresholds.detourSevere) {
          detourStatus = 'WARNING';
          detourReason = `DETOUR_SEVERE(${detourRatio} > ${thresholds.detourSevere})`;
        } else if (detourRatio > warnThresh) {
          detourStatus = 'WARNING';
          detourReason = `DETOUR_ELEVATED(${detourRatio} > ${warnThresh})`;
        }
      }
    }

    const widths = segs.map((s) => s.width).filter((w) => w > 0);
    const minWidthMil = widths.length ? Math.min(...widths) : null;
    const maxWidthMil = widths.length ? Math.max(...widths) : null;
    const layersUsed = [...new Set(segs.map((s) => s.layer))].sort((a, b) => a - b);

    perNetMetrics.push({
      net,
      category: cls.category,
      categorySource: cls.source,
      weight,
      isLengthMatched,
      padCount: netPads.length,
      segmentCount: segs.length,
      pourCount: netPours.length,
      lengthMil: Number(lengthMil.toFixed(2)),
      mstLowerBoundMil: mstLowerBoundMil != null ? Number(mstLowerBoundMil.toFixed(2)) : null,
      lowerBoundMode: mode,
      detourRatio,
      detourStatus,
      detourReason,
      minWidthMil,
      maxWidthMil,
      layersUsed,
    });
  }

  // Via classification & potentially unnecessary bounce-back transitions
  const viaSummary = classifyVias(geometryModel, netCategoryMap, thresholds);
  const viaClassMap = new Map(viaSummary.classified.map((x) => [x.uid, x]));
  const potentiallyUnnecessaryTransitions = detectPotentiallyUnnecessaryTransitions(
    geometryModel,
    viaClassMap,
    thresholds.bounceBackMaxSpacingMil
  );

  // Trace width & copper thickness compliance (UNKNOWN when copperOz missing!)
  const copperInfo = resolveCopperOz(geometryModel, spec);
  const widthViolations = [];
  let widthStatus = 'PASS';
  let widthReason = null;

  if (!copperInfo.ok) {
    widthStatus = 'UNKNOWN';
    widthReason = 'MISSING_COPPER_THICKNESS';
  } else {
    for (const nm of perNetMetrics) {
      const reqW = requiredWidthByNet[nm.net];
      if (reqW == null || !(reqW > 0)) continue;
      if (nm.minWidthMil != null && nm.minWidthMil < reqW && nm.pourCount === 0) {
        widthViolations.push({
          net: nm.net,
          measuredMinWidthMil: nm.minWidthMil,
          requiredWidthMil: reqW,
          copperOz: copperInfo.copperOz,
        });
      }
    }
    if (widthViolations.length > 0) widthStatus = 'WARNING';
  }

  // Dual congestion analysis (geometric union occupancy + cutline routing pressure)
  const occupancy = analyzeGeometricOccupancy(geometryModel, options.congestionConfig || {});
  const routingPressure = analyzeRoutingResourcePressure(geometryModel, {
    ...(options.congestionConfig || {}),
    minClearanceMil: options.minClearanceMil ?? options.designRules?.minClearanceMil,
  });

  return {
    totalTrackLengthMil: Number(totalTrackLengthMil.toFixed(2)),
    netCount: allNets.length,
    perNetMetrics,
    detourThresholdNote: 'detourWarn / detourSevere / criticalDetourWarn 均为可配置经验初始预警值，非行业标准',
    viaSummary: {
      totalVias: geometryModel.vias.length,
      countsByClass: viaSummary.counts,
      potentiallyUnnecessaryTransitions,
      classifiedVias: viaSummary.classified,
    },
    widthCompliance: {
      status: widthStatus,
      reason: widthReason,
      copperOz: copperInfo.copperOz,
      copperOzSource: copperInfo.source,
      violations: widthViolations,
    },
    congestion: {
      occupancy,
      routingPressure,
    },
  };
}

module.exports = {
  DEFAULT_NET_CATEGORY_WEIGHTS,
  DEFAULT_QUALITY_THRESHOLDS,
  classifyNetCategory,
  computePadMstLowerBound,
  resolveCopperOz,
  classifyVias,
  detectPotentiallyUnnecessaryTransitions,
  analyzeRoutingQuality,
};
