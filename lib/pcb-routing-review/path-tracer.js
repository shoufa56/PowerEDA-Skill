'use strict';

/**
 * PCB Routing Review — Independent Network Path Tracer (traceNetPath) & COMPONENT_INTERNAL_EDGE (v4.1).
 *
 * Implements:
 *  - COMPONENT_INTERNAL_EDGE factory with strict invariants (never counts toward PCB copper area,
 *    PCB trace length, occupancy, or Gerber checks).
 *  - Exact endpoint/junction routing graph (eliminating spurious triangle loops at multi-branch pads
 *    and computing exact LINE/ARC traversal lengths!).
 *  - Non-negative deterministic edge cost function:
 *      edgeCost(e) = copperLength + viaPenalty + layerTransitionPenalty + componentHopPenalty + pourParticipationPenalty
 *    with strict non-overlapping via vs layer-transition accounting.
 *  - Exact Yen's K-Shortest Simple Paths with deterministic lexicographical tie-breaking.
 *  - Explicit static-geometry vs current-distribution/EM-simulation disclaimer.
 */

const clr = require('../audit/clearance');
const { evaluateSameNetContact } = require('./error-model');

const MIL_TO_MM = 0.0254;

const DEFAULT_EDGE_COST_WEIGHTS = Object.freeze({
  viaPenalty: 5.0,
  layerTransitionPenalty: 15.0,
  componentHopPenalty: 10.0,
  pourFactor: 1.05,
});

const STATIC_GEOMETRY_DISCLAIMER =
  '静态几何连通路径不等同于真实瞬时电流分布、SPICE 仿真或 EM/SI/PI 仿真';

/**
 * Create a standardized COMPONENT_INTERNAL_EDGE (v4.1 contract).
 */
function createComponentInternalEdge({
  ref,
  category,
  fromPin,
  fromPinFunction = null,
  toPin,
  toPinFunction = null,
  conductionModel,
  enabledOperatingStates = ['ALWAYS'],
  evidenceType = 'MODEL_ASSUMPTION',
  packageSpanMil = null,
  note = '器件内部导通模型边，不代表 PCB 铜箔，不计入走线长度与铜箔面积',
}) {
  return {
    edgeType: 'COMPONENT_INTERNAL_EDGE',
    ref: String(ref),
    category: String(category || 'unknown'),
    fromPin: String(fromPin),
    fromPinFunction,
    toPin: String(toPin),
    toPinFunction,
    conductionModel: String(conductionModel || 'PASSIVE_TWO_TERMINAL'),
    enabledOperatingStates: Array.isArray(enabledOperatingStates) ? [...enabledOperatingStates] : ['ALWAYS'],
    evidenceType,
    countsTowardPcbCopperArea: false,
    countsTowardPcbTraceLength: false,
    countsTowardOccupancy: false,
    countsTowardGerberAudit: false,
    packageSpanMil: packageSpanMil != null ? Number(packageSpanMil) : null,
    note,
  };
}

/**
 * Resolve a ref.pin query (e.g. "U1.HO" or "U1.7") strictly via pad numbers & explicit pinAliasMap.
 * Never guesses pin functions from component names or physical positions.
 */
function resolveRefPin(geometryModel, query, pinAliasMap = null) {
  const m = String(query || '').trim().match(/^([^.]+)\.(.+)$/);
  if (!m) return { ok: false, reason: 'INVALID_REF_PIN_SYNTAX', query };
  const ref = m[1].trim();
  const pinToken = m[2].trim();

  const exact = geometryModel.pads.find((p) => p.ref === ref && p.num === pinToken);
  if (exact) {
    let fnName = null;
    if (pinAliasMap && pinAliasMap[ref]) {
      for (const [k, v] of Object.entries(pinAliasMap[ref])) {
        if (String(v) === exact.num) { fnName = k; break; }
      }
    }
    return { ok: true, pad: exact, pinFunction: fnName };
  }

  const compMap = pinAliasMap && pinAliasMap[ref];
  if (compMap) {
    const mappedNum = compMap[pinToken] ?? compMap[pinToken.toUpperCase()];
    if (mappedNum != null) {
      const hit = geometryModel.pads.find((p) => p.ref === ref && p.num === String(mappedNum));
      if (hit) return { ok: true, pad: hit, pinFunction: pinToken };
    }
  }

  return { ok: false, reason: 'PIN_DEFINITION_MISSING', query, ref, pinToken };
}

function validateEdgeWeights(weights) {
  for (const [k, v] of Object.entries(weights)) {
    if (!Number.isFinite(Number(v)) || Number(v) < 0) {
      throw new Error(`Invalid negative or non-finite edge cost weight "${k}": ${v}`);
    }
  }
}

function pointKey(net, layer, x, y) {
  // Snap within 0.5 mil for exact geometric endpoint coincidence on same (net, layer)
  return `pt:${net}@L${layer}:${Math.round(x * 2)},${Math.round(y * 2)}`;
}

function pointOnLineParam(px, py, line) {
  const dx = line.x2 - line.x1, dy = line.y2 - line.y1;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return { t: 0, x: line.x1, y: line.y1, dist: Math.hypot(px - line.x1, py - line.y1) };
  const t = Math.max(0, Math.min(1, ((px - line.x1) * dx + (py - line.y1) * dy) / l2));
  const x = line.x1 + t * dx, y = line.y1 + t * dy;
  return { t, x, y, dist: Math.hypot(px - x, py - y) };
}

/**
 * Build deterministic non-negative endpoint/junction routing graph from geometryModel.
 * - Each LINE/ARC splits cleanly at any contacting pad/via/T-junction along its span so copper lengths are exact!
 * - Coincident endpoints on same (net, layer) share a junction node (eliminating spurious zero-cost triangles).
 */
function buildRoutingGraph(geometryModel, options = {}) {
  const weights = { ...DEFAULT_EDGE_COST_WEIGHTS, ...(options.edgeCostWeights || {}) };
  validateEdgeWeights(weights);

  const adj = new Map();
  const bestEdgeByPairKind = new Map();
  const addEdge = (u, v, edge) => {
    if (u === v) return;
    // Keep only the single lowest-cost edge per (u, v, kind) — prevents duplicate parallel micro-edges
    // on the same junction pair from drowning out genuinely distinct parallel component branches!
    const keyKind = edge.kind === 'component_hop' || edge.kind === 'internal_model_edge'
      ? `${edge.kind}:${edge.edgeId}`
      : edge.kind;
    const dk = `${u}->${v}:${keyKind}`;
    const prev = bestEdgeByPairKind.get(dk);
    if (prev) {
      if (edge.cost < prev.cost - 1e-6) {
        Object.assign(prev, { from: u, to: v, ...edge });
      }
      return;
    }
    const rec = { from: u, to: v, ...edge };
    bestEdgeByPairKind.set(dk, rec);
    if (!adj.has(u)) adj.set(u, []);
    adj.get(u).push(rec);
  };
  const addUndirected = (u, v, edge) => {
    addEdge(u, v, edge);
    addEdge(v, u, {
      ...edge,
      fromLayer: edge.toLayer,
      toLayer: edge.fromLayer,
      fromPin: edge.toPin,
      toPin: edge.fromPin,
    });
  };

  // Track contact nodes per LINE (so T-junctions & mid-segment pad/via contacts split the line accurately)
  const lineStops = new Map(); // line.uid -> [{ t, x, y, nodeId }]
  for (const l of geometryModel.lines) {
    if (!l.net || !l.connectedCopperLayers.length) continue;
    const n0 = pointKey(l.net, l.layer, l.x1, l.y1);
    const n1 = pointKey(l.net, l.layer, l.x2, l.y2);
    lineStops.set(l.uid, [
      { t: 0, x: l.x1, y: l.y1, nodeId: n0 },
      { t: 1, x: l.x2, y: l.y2, nodeId: n1 },
    ]);
  }

  // Add ARC endpoint edges directly
  for (const a of geometryModel.arcs) {
    if (!a.net || !a.arc?.ok) continue;
    const n0 = pointKey(a.net, a.layer, a.x1, a.y1);
    const n1 = pointKey(a.net, a.layer, a.x2, a.y2);
    addUndirected(n0, n1, {
      edgeId: `arc:${a.uid}`,
      kind: 'copper_contact',
      cost: a.lengthMil,
      copperLengthMil: a.lengthMil,
      viaCount: 0,
      layerTransition: false,
      fromLayer: a.layer,
      toLayer: a.layer,
      net: a.net,
      minWidthMil: a.width,
    });
  }

  // Register pads & vias at their copper layers and link them to touching lines/arcs/pads/vias/pours
  const pourContacts = new Map(); // pour.uid -> [{ nodeId, x, y, net, layer, pourId }]
  const addPourContact = (pour, nodeId, x, y, lid) => {
    if (!pourContacts.has(pour.uid)) pourContacts.set(pour.uid, []);
    pourContacts.get(pour.uid).push({ nodeId, x, y, net: pour.net, layer: lid, pourId: pour.id });
  };

  for (const pd of geometryModel.pads) {
    if (!pd.net || !pd.connectedCopperLayers.length) continue;
    for (const lid of pd.connectedCopperLayers) {
      const pLayerNode = `${pd.uid}@L${lid}`;
      addUndirected(pd.uid, pLayerNode, {
        edgeId: `pad_entry:${pd.uid}:L${lid}`,
        kind: 'pad_entry',
        cost: 0,
        copperLengthMil: 0,
        viaCount: 0,
        layerTransition: false,
        fromLayer: lid,
        toLayer: lid,
        net: pd.net,
        minWidthMil: Math.min(pd.w, pd.h),
      });
    }
  }

  for (const v of geometryModel.vias) {
    const layers = v.connectedCopperLayers;
    if (!v.net || layers.length < 2) continue;
    for (let i = 0; i < layers.length; i++) {
      for (let j = i + 1; j < layers.length; j++) {
        const la = layers[i], lb = layers[j];
        addUndirected(`${v.uid}@L${la}`, `${v.uid}@L${lb}`, {
          edgeId: `via_trans:${v.uid}:L${la}_L${lb}`,
          kind: 'via_transition',
          viaId: v.id,
          viaUid: v.uid,
          viaClass: v.verticalClass,
          cost: weights.viaPenalty + weights.layerTransitionPenalty,
          copperLengthMil: 0,
          viaCount: 1,
          layerTransition: true,
          fromLayer: la,
          toLayer: lb,
          net: v.net,
          minWidthMil: v.dia,
        });
      }
    }
  }

  // Wire all verified same-net physical contacts from geometryModel.contactEdges
  for (const ce of geometryModel.contactEdges) {
    const pa = geometryModel.primByUid.get(ce.a);
    const pb = geometryModel.primByUid.get(ce.b);
    if (!pa || !pb) continue;
    const lid = ce.layer;

    // 1. Contacts involving POURED copper
    if (pa.type === 'POURED' || pb.type === 'POURED') {
      const pour = pa.type === 'POURED' ? pa : pb;
      const other = pa.type === 'POURED' ? pb : pa;
      if (other.type === 'PAD' || other.type === 'VIA') {
        addPourContact(pour, `${other.uid}@L${lid}`, other.x, other.y, lid);
      } else if (other.type === 'LINE') {
        addPourContact(pour, pointKey(other.net, lid, other.x1, other.y1), other.x1, other.y1, lid);
        addPourContact(pour, pointKey(other.net, lid, other.x2, other.y2), other.x2, other.y2, lid);
      } else if (other.type === 'ARC' && other.arc?.ok) {
        addPourContact(pour, pointKey(other.net, lid, other.x1, other.y1), other.x1, other.y1, lid);
        addPourContact(pour, pointKey(other.net, lid, other.x2, other.y2), other.x2, other.y2, lid);
      }
      continue;
    }

    // 2. PAD/VIA contacting LINE -> project anchor onto line & add stop
    if ((pa.type === 'PAD' || pa.type === 'VIA') && pb.type === 'LINE') {
      const proj = pointOnLineParam(pa.x, pa.y, pb);
      const stopNode = pointKey(pb.net, lid, proj.x, proj.y);
      lineStops.get(pb.uid)?.push({ t: proj.t, x: proj.x, y: proj.y, nodeId: stopNode });
      addUndirected(`${pa.uid}@L${lid}`, stopNode, {
        edgeId: `touch:${pa.uid}_${pb.uid}:L${lid}`,
        kind: 'pad_entry',
        cost: 0,
        copperLengthMil: 0,
        viaCount: 0,
        layerTransition: false,
        fromLayer: lid,
        toLayer: lid,
        net: pa.net,
        minWidthMil: pb.width,
      });
      continue;
    }
    if ((pb.type === 'PAD' || pb.type === 'VIA') && pa.type === 'LINE') {
      const proj = pointOnLineParam(pb.x, pb.y, pa);
      const stopNode = pointKey(pa.net, lid, proj.x, proj.y);
      lineStops.get(pa.uid)?.push({ t: proj.t, x: proj.x, y: proj.y, nodeId: stopNode });
      addUndirected(`${pb.uid}@L${lid}`, stopNode, {
        edgeId: `touch:${pb.uid}_${pa.uid}:L${lid}`,
        kind: 'pad_entry',
        cost: 0,
        copperLengthMil: 0,
        viaCount: 0,
        layerTransition: false,
        fromLayer: lid,
        toLayer: lid,
        net: pb.net,
        minWidthMil: pa.width,
      });
      continue;
    }

    // 3. PAD/VIA contacting ARC -> link to nearer arc endpoint (or mid contact)
    if ((pa.type === 'PAD' || pa.type === 'VIA') && pb.type === 'ARC' && pb.arc?.ok) {
      const d1 = Math.hypot(pa.x - pb.x1, pa.y - pb.y1);
      const d2 = Math.hypot(pa.x - pb.x2, pa.y - pb.y2);
      const [tx, ty] = d1 <= d2 ? [pb.x1, pb.y1] : [pb.x2, pb.y2];
      addUndirected(`${pa.uid}@L${lid}`, pointKey(pb.net, lid, tx, ty), {
        edgeId: `touch:${pa.uid}_${pb.uid}:L${lid}`,
        kind: 'pad_entry',
        cost: 0,
        copperLengthMil: 0,
        viaCount: 0,
        layerTransition: false,
        fromLayer: lid,
        toLayer: lid,
        net: pa.net,
        minWidthMil: pb.width,
      });
      continue;
    }
    if ((pb.type === 'PAD' || pb.type === 'VIA') && pa.type === 'ARC' && pa.arc?.ok) {
      const d1 = Math.hypot(pb.x - pa.x1, pb.y - pa.y1);
      const d2 = Math.hypot(pb.x - pa.x2, pb.y - pa.y2);
      const [tx, ty] = d1 <= d2 ? [pa.x1, pa.y1] : [pa.x2, pa.y2];
      addUndirected(`${pb.uid}@L${lid}`, pointKey(pa.net, lid, tx, ty), {
        edgeId: `touch:${pb.uid}_${pa.uid}:L${lid}`,
        kind: 'pad_entry',
        cost: 0,
        copperLengthMil: 0,
        viaCount: 0,
        layerTransition: false,
        fromLayer: lid,
        toLayer: lid,
        net: pb.net,
        minWidthMil: pa.width,
      });
      continue;
    }

    // 4. PAD/VIA directly touching PAD/VIA
    if ((pa.type === 'PAD' || pa.type === 'VIA') && (pb.type === 'PAD' || pb.type === 'VIA')) {
      const d = Math.hypot(pa.x - pb.x, pa.y - pb.y);
      addUndirected(`${pa.uid}@L${lid}`, `${pb.uid}@L${lid}`, {
        edgeId: `direct:${pa.uid}_${pb.uid}:L${lid}`,
        kind: 'copper_contact',
        cost: d,
        copperLengthMil: d,
        viaCount: 0,
        layerTransition: false,
        fromLayer: lid,
        toLayer: lid,
        net: pa.net,
        minWidthMil: Math.min(pa.dia || pa.w || Infinity, pb.dia || pb.w || Infinity),
      });
      continue;
    }

    // 5. LINE contacting LINE (T-junction or mid-segment crossing) -> split at contact projection!
    if (pa.type === 'LINE' && pb.type === 'LINE') {
      const endPairs = [
        [pa.x1, pa.y1, pb], [pa.x2, pa.y2, pb],
        [pb.x1, pb.y1, pa], [pb.x2, pb.y2, pa],
      ];
      for (const [ex, ey, target] of endPairs) {
        const proj = pointOnLineParam(ex, ey, target);
        if (proj.dist <= (pa.width + pb.width) / 2 + 0.5) {
          const jNode = pointKey(target.net, lid, proj.x, proj.y);
          const eNode = pointKey(target.net, lid, ex, ey);
          lineStops.get(target.uid)?.push({ t: proj.t, x: proj.x, y: proj.y, nodeId: jNode });
          if (eNode !== jNode) {
            addUndirected(eNode, jNode, {
              edgeId: `tjunc:${pa.uid}_${pb.uid}:${eNode}_${jNode}`,
              kind: 'copper_contact',
              cost: proj.dist,
              copperLengthMil: proj.dist,
              viaCount: 0,
              layerTransition: false,
              fromLayer: lid,
              toLayer: lid,
              net: target.net,
              minWidthMil: Math.min(pa.width, pb.width),
            });
          }
        }
      }
    }
  }

  // Materialize split LINE segments into exact copper edges
  for (const l of geometryModel.lines) {
    const stops = lineStops.get(l.uid);
    if (!stops || stops.length < 2) continue;
    stops.sort((a, b) => a.t - b.t);
    // Deduplicate stops with identical nodeId
    const dedup = [];
    for (const s of stops) {
      if (!dedup.length || dedup[dedup.length - 1].nodeId !== s.nodeId) dedup.push(s);
    }
    for (let i = 0; i < dedup.length - 1; i++) {
      const a = dedup[i], b = dedup[i + 1];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      addUndirected(a.nodeId, b.nodeId, {
        edgeId: `line:${l.uid}#${i}`,
        kind: 'copper_contact',
        cost: segLen,
        copperLengthMil: segLen,
        viaCount: 0,
        layerTransition: false,
        fromLayer: l.layer,
        toLayer: l.layer,
        net: l.net,
        minWidthMil: l.width,
      });
    }
  }

  // Materialize POURED copper geometric chord estimation edges (explicitly flagged NOT EM simulation!)
  for (const [pourUid, pts] of pourContacts.entries()) {
    const unique = [];
    const seen = new Set();
    for (const p of pts) {
      if (seen.has(p.nodeId)) continue;
      seen.add(p.nodeId);
      unique.push(p);
    }
    // Cap hub fan-out cleanly: connect each pad/via to every other pad/via on same pour
    for (let i = 0; i < unique.length; i++) {
      for (let j = i + 1; j < unique.length; j++) {
        const a = unique[i], b = unique[j];
        const chord = Math.hypot(a.x - b.x, a.y - b.y);
        addUndirected(a.nodeId, b.nodeId, {
          edgeId: `pour:${pourUid}:${a.nodeId}_${b.nodeId}`,
          kind: 'pour_chord',
          pourId: a.pourId,
          cost: chord * weights.pourFactor,
          copperLengthMil: chord,
          viaCount: 0,
          layerTransition: false,
          fromLayer: a.layer,
          toLayer: a.layer,
          net: a.net,
          minWidthMil: null,
          isPourApprox: true,
        });
      }
    }
  }

  // Two-terminal passive component hops (e.g. R2, D2, RS1..RS4) — NEVER adds to pcbCopperLengthMil!
  const allowPassiveHops = (options.maxPassiveHops ?? 3) > 0;
  const passiveRefRe = options.passiveRefPattern || /^(R|RS|D|L|F|FB|C)\d+/i;
  if (allowPassiveHops) {
    const padsByRef = new Map();
    for (const pd of geometryModel.pads) {
      if (!pd.ref || pd.isStandalone || pd.verticalClass === 'NPTH_HOLE') continue;
      if (!padsByRef.has(pd.ref)) padsByRef.set(pd.ref, []);
      padsByRef.get(pd.ref).push(pd);
    }
    const excludeRefs = new Set(options.excludePassiveRefs || []);
    for (const [ref, refPads] of padsByRef.entries()) {
      if (refPads.length !== 2 || excludeRefs.has(ref) || !passiveRefRe.test(ref)) continue;
      const [p1, p2] = refPads;
      if (p1.net === p2.net) continue;
      const compMeta = (geometryModel.components || []).find((c) => c.ref === ref);
      const hopObj = {
        ref,
        fromPin: p1.num,
        toPin: p2.num,
        category: /^RS/i.test(ref) ? 'shunt' : /^R/i.test(ref) ? 'resistor' : /^D/i.test(ref) ? 'diode' : /^L/i.test(ref) ? 'inductor' : /^C/i.test(ref) ? 'capacitor' : 'passive',
        value: compMeta?.name || '',
      };
      addUndirected(p1.uid, p2.uid, {
        edgeId: `hop:${ref}:${p1.num}_${p2.num}`,
        kind: 'component_hop',
        cost: weights.componentHopPenalty,
        copperLengthMil: 0,
        viaCount: 0,
        layerTransition: false,
        fromLayer: null,
        toLayer: null,
        net: null,
        minWidthMil: null,
        componentHop: hopObj,
      });
    }
  }

  // Optional explicit COMPONENT_INTERNAL_EDGEs (filtered by operatingState; NEVER counts toward PCB copper!)
  if (options.allowInternalModelEdges && Array.isArray(options.internalModelEdges)) {
    const opState = options.operatingState || null;
    for (const ie of options.internalModelEdges) {
      if (opState && !ie.enabledOperatingStates.includes('ALWAYS') && !ie.enabledOperatingStates.includes(opState)) continue;
      const pFrom = geometryModel.pads.find((p) => p.ref === ie.ref && p.num === ie.fromPin);
      const pTo = geometryModel.pads.find((p) => p.ref === ie.ref && p.num === ie.toPin);
      if (!pFrom || !pTo) continue;
      addEdge(pFrom.uid, pTo.uid, {
        edgeId: `internal:${ie.ref}:${ie.fromPin}_${ie.toPin}:${ie.conductionModel}`,
        kind: 'internal_model_edge',
        cost: weights.componentHopPenalty,
        copperLengthMil: 0,
        viaCount: 0,
        layerTransition: false,
        fromLayer: null,
        toLayer: null,
        net: null,
        minWidthMil: null,
        internalEdge: ie,
      });
    }
  }

  return { adj, weights };
}

function comparePathTuples(a, b) {
  if (Math.abs(a.totalCost - b.totalCost) > 1e-6) return a.totalCost - b.totalCost;
  if (a.viaCount !== b.viaCount) return a.viaCount - b.viaCount;
  if (a.hopCount !== b.hopCount) return a.hopCount - b.hopCount;
  if (a.edgeKey !== b.edgeKey) return a.edgeKey < b.edgeKey ? -1 : 1;
  return 0;
}

function dijkstraShortestPath(adj, startNode, endNode, { blockedNodes = new Set(), blockedEdgeKeys = new Set(), maxPassiveHops = 3 } = {}) {
  const bestDist = new Map();
  const queue = [{
    node: startNode,
    hops: 0,
    totalCost: 0,
    viaCount: 0,
    hopCount: 0,
    nodes: [startNode],
    edges: [],
    edgeKey: '',
  }];
  bestDist.set(`${startNode}|0`, queue[0]);

  let bestFound = null;

  while (queue.length > 0) {
    queue.sort(comparePathTuples);
    const cur = queue.shift();
    if (bestFound && cur.totalCost > bestFound.totalCost + 1e-6) break;
    if (cur.node === endNode) {
      if (!bestFound || comparePathTuples(cur, bestFound) < 0) bestFound = cur;
      continue;
    }

    const outEdges = adj.get(cur.node) || [];
    for (const e of outEdges) {
      if (blockedNodes.has(e.to)) continue;
      if (blockedEdgeKeys.has(`${e.from}->${e.to}:${e.edgeId}`)) continue;
      if (cur.nodes.includes(e.to)) continue;
      const nextHops = cur.hops + (e.kind === 'component_hop' ? 1 : 0);
      if (nextHops > maxPassiveHops) continue;

      const cand = {
        node: e.to,
        hops: nextHops,
        totalCost: cur.totalCost + e.cost,
        viaCount: cur.viaCount + (e.viaCount || 0),
        hopCount: nextHops,
        nodes: [...cur.nodes, e.to],
        edges: [...cur.edges, e],
        edgeKey: cur.edgeKey ? `${cur.edgeKey}>${e.edgeId}` : e.edgeId,
      };
      const sk = `${e.to}|${nextHops}`;
      const prev = bestDist.get(sk);
      if (!prev || comparePathTuples(cand, prev) < 0) {
        bestDist.set(sk, cand);
        queue.push(cand);
      }
    }
  }
  return bestFound;
}

function pathTopologicalSignature(rawPath, geometryModel) {
  const pads = [];
  for (const n of rawPath.nodes) {
    if (!n.includes('@') && !n.startsWith('pt:')) {
      const p = geometryModel.primByUid.get(n);
      if (p?.type === 'PAD' && !pads.includes(p.refPin)) pads.push(p.refPin);
    }
  }
  const hops = rawPath.edges.filter((e) => e.kind === 'component_hop' && e.componentHop).map((e) => e.componentHop.ref);
  const internals = rawPath.edges.filter((e) => e.kind === 'internal_model_edge' && e.internalEdge).map((e) => `${e.internalEdge.ref}:${e.internalEdge.conductionModel}`);
  const vias = rawPath.edges.filter((e) => e.kind === 'via_transition').map((e) => `${e.viaId}:${e.fromLayer}->${e.toLayer}`);
  const pours = [...new Set(rawPath.edges.filter((e) => e.kind === 'pour_chord' && e.pourId).map((e) => e.pourId))];
  return `${pads.join('>')}||H:${hops.join(',')}||I:${internals.join(',')}||V:${vias.join(',')}||P:${pours.join(',')}`;
}

function yenKShortestPaths(adj, startNode, endNode, geometryModel, { maxCandidates = 3, maxPassiveHops = 3 } = {}) {
  const first = dijkstraShortestPath(adj, startNode, endNode, { maxPassiveHops });
  if (!first) return [];

  const yenExpanded = [first]; // all raw Yen paths used to block duplicate micro-edges on subsequent iterations
  const accepted = [first];    // topologically distinct paths returned to caller
  const acceptedTopoSigs = new Set([pathTopologicalSignature(first, geometryModel)]);
  const candidates = [];
  const seenEdgeSigs = new Set([first.edgeKey]);
  const maxIter = Math.max(maxCandidates * 8, 24);

  const enqueueCandidate = (p) => {
    if (!p || seenEdgeSigs.has(p.edgeKey)) return;
    seenEdgeSigs.add(p.edgeKey);
    candidates.push(p);
  };

  for (let iter = 0; iter < maxIter && accepted.length < maxCandidates && iter < yenExpanded.length; iter++) {
    const prevPath = yenExpanded[iter];

    // 1. Standard Yen edge-spur deviations
    for (let i = 0; i < prevPath.nodes.length - 1; i++) {
      const spurNode = prevPath.nodes[i];
      const rootNodes = prevPath.nodes.slice(0, i + 1);
      const rootEdges = prevPath.edges.slice(0, i);

      const blockedEdgeKeys = new Set();
      for (const p of yenExpanded) {
        if (p.nodes.length > i && p.nodes.slice(0, i + 1).every((n, idx) => n === rootNodes[idx])) {
          const re = p.edges[i];
          if (re) blockedEdgeKeys.add(`${re.from}->${re.to}:${re.edgeId}`);
        }
      }
      const blockedNodes = new Set(rootNodes.slice(0, -1));
      const rootHops = rootEdges.filter((e) => e.kind === 'component_hop').length;
      const spur = dijkstraShortestPath(adj, spurNode, endNode, {
        blockedNodes,
        blockedEdgeKeys,
        maxPassiveHops: Math.max(0, maxPassiveHops - rootHops),
      });
      if (!spur) continue;

      const totalNodes = [...rootNodes.slice(0, -1), ...spur.nodes];
      const totalEdges = [...rootEdges, ...spur.edges];
      const totalCost = totalEdges.reduce((s, e) => s + e.cost, 0);
      const viaCount = totalEdges.reduce((s, e) => s + (e.viaCount || 0), 0);
      const hopCount = totalEdges.filter((e) => e.kind === 'component_hop').length;
      const edgeKey = totalEdges.map((e) => e.edgeId).join('>');
      enqueueCandidate({ nodes: totalNodes, edges: totalEdges, totalCost, viaCount, hopCount, edgeKey });
    }

    // 2. Parallel branch discovery: explicitly exclude each component_hop / internal_model_edge used in prevPath
    for (const e of prevPath.edges) {
      if (e.kind !== 'component_hop' && e.kind !== 'internal_model_edge') continue;
      const blockedEdgeKeys = new Set([`${e.from}->${e.to}:${e.edgeId}`, `${e.to}->${e.from}:${e.edgeId}`]);
      const alt = dijkstraShortestPath(adj, startNode, endNode, { blockedEdgeKeys, maxPassiveHops });
      enqueueCandidate(alt);
    }

    candidates.sort(comparePathTuples);
    while (candidates.length > 0 && accepted.length < maxCandidates) {
      const next = candidates.shift();
      yenExpanded.push(next);
      const topoSig = pathTopologicalSignature(next, geometryModel);
      if (acceptedTopoSigs.has(topoSig)) continue;
      acceptedTopoSigs.add(topoSig);
      accepted.push(next);
      break;
    }
  }

  return accepted;
}

function formatCandidatePath(rawPath, rank, geometryModel, options = {}) {
  const traversedNets = [];
  const traversedPads = [];
  const componentHops = [];
  const internalModelEdges = [];
  const copperLayers = [];
  const layerTransitions = [];
  const pourIds = [];
  let pcbCopperLengthMil = 0;
  let minTraceWidthMil = Infinity;

  const pushUnique = (arr, v) => { if (v != null && v !== '' && !arr.includes(v)) arr.push(v); };

  for (const n of rawPath.nodes) {
    if (!n.includes('@') && !n.startsWith('pt:')) {
      const p = geometryModel.primByUid.get(n);
      if (p?.type === 'PAD') pushUnique(traversedPads, p.refPin);
    }
  }

  for (const e of rawPath.edges) {
    if (e.net) pushUnique(traversedNets, e.net);
    if (e.fromLayer != null) pushUnique(copperLayers, e.fromLayer);
    if (e.toLayer != null) pushUnique(copperLayers, e.toLayer);
    if (e.kind === 'copper_contact' || e.kind === 'pour_chord') {
      pcbCopperLengthMil += e.copperLengthMil;
    }
    if (e.kind === 'copper_contact' && e.minWidthMil != null && e.minWidthMil < minTraceWidthMil) {
      minTraceWidthMil = e.minWidthMil;
    }
    if (e.kind === 'via_transition') {
      layerTransitions.push({
        viaId: e.viaId,
        fromLayer: e.fromLayer,
        toLayer: e.toLayer,
        viaClass: e.viaClass,
      });
    }
    if (e.kind === 'component_hop' && e.componentHop) {
      componentHops.push({ ...e.componentHop });
    }
    if (e.kind === 'internal_model_edge' && e.internalEdge) {
      internalModelEdges.push(e.internalEdge);
    }
    if (e.kind === 'pour_chord' && e.pourId) {
      pushUnique(pourIds, e.pourId);
    }
  }

  const viaCount = layerTransitions.length;
  const hasPour = pourIds.length > 0;
  const hasInternal = internalModelEdges.length > 0;
  const hasHops = componentHops.length > 0;

  let pathType = 'direct_trace';
  if (hasInternal) pathType = 'hybrid_with_internal_model';
  else if (hasHops) pathType = 'component_hop_chain';
  else if (hasPour) pathType = 'pour_assisted';
  else if (viaCount > 0) pathType = 'via_bridged';

  const hasModelAssumption = internalModelEdges.some((ie) => ie.evidenceType === 'MODEL_ASSUMPTION');
  const pathEvidence = hasModelAssumption
    ? 'MODEL_ASSUMPTION'
    : (hasPour ? 'DERIVED_BY_ALGORITHM' : 'FACT_FROM_FILE');
  const evidenceCompleteness = hasPour ? 'PARTIAL_POUR_APPROX' : 'COMPLETE';
  const confidence = hasModelAssumption || hasPour ? 'MEDIUM' : 'HIGH';

  return {
    rank,
    totalCost: Number(rawPath.totalCost.toFixed(3)),
    pathType,
    operatingState: options.operatingState || null,
    currentDirection: options.currentDirection || null,
    traversedNets,
    traversedPads,
    pcbCopperLengthMil: Number(pcbCopperLengthMil.toFixed(2)),
    pcbCopperLengthMm: Number((pcbCopperLengthMil * MIL_TO_MM).toFixed(3)),
    componentHops,
    internalModelEdges,
    copperLayers,
    layerTransitions,
    viaCount,
    minTraceWidthMil: Number.isFinite(minTraceWidthMil) ? Number(minTraceWidthMil.toFixed(2)) : null,
    copperPourParticipation: {
      involved: hasPour,
      pourIds,
      estimationMethod: 'geometric_shortest_chord_not_em_sim',
    },
    detourRegions: [],
    pathEvidence,
    evidenceCompleteness,
    confidence,
  };
}

function traceNetPath(geometryModel, startRefPin, endRefPin, options = {}) {
  if (!geometryModel || !geometryModel.sameNetConnectivity?.hasNetlist) {
    return {
      status: 'UNKNOWN',
      reason: 'MISSING_NETLIST',
      start: { query: startRefPin },
      end: { query: endRefPin },
      candidatePathsCount: 0,
      hasMultipleCandidatePaths: false,
      staticGeometryDisclaimer: STATIC_GEOMETRY_DISCLAIMER,
      currentDistributionWarning: null,
      candidatePaths: [],
    };
  }

  const sRes = resolveRefPin(geometryModel, startRefPin, options.pinAliasMap);
  const eRes = resolveRefPin(geometryModel, endRefPin, options.pinAliasMap);
  if (!sRes.ok || !eRes.ok) {
    return {
      status: 'UNKNOWN',
      reason: !sRes.ok ? sRes.reason : eRes.reason,
      start: sRes.ok
        ? { query: startRefPin, resolvedRef: sRes.pad.ref, resolvedPin: sRes.pad.num, pinFunction: sRes.pinFunction, net: sRes.pad.net }
        : { query: startRefPin, error: sRes.reason },
      end: eRes.ok
        ? { query: endRefPin, resolvedRef: eRes.pad.ref, resolvedPin: eRes.pad.num, pinFunction: eRes.pinFunction, net: eRes.pad.net }
        : { query: endRefPin, error: eRes.reason },
      candidatePathsCount: 0,
      hasMultipleCandidatePaths: false,
      staticGeometryDisclaimer: STATIC_GEOMETRY_DISCLAIMER,
      currentDistributionWarning: null,
      candidatePaths: [],
    };
  }

  const { adj } = buildRoutingGraph(geometryModel, options);
  const rawPaths = yenKShortestPaths(adj, sRes.pad.uid, eRes.pad.uid, geometryModel, {
    maxCandidates: options.maxCandidates ?? 3,
    maxPassiveHops: options.maxPassiveHops ?? 3,
  });

  const candidatePaths = rawPaths.map((rp, idx) => formatCandidatePath(rp, idx + 1, geometryModel, options));
  const multi = candidatePaths.length > 1;

  return {
    status: candidatePaths.length > 0 ? 'TRACED' : 'NOT_CONNECTED',
    reason: candidatePaths.length > 0 ? null : 'NO_GEOMETRIC_PATH_FOUND',
    start: {
      query: startRefPin,
      resolvedRef: sRes.pad.ref,
      resolvedPin: sRes.pad.num,
      pinFunction: sRes.pinFunction,
      net: sRes.pad.net,
    },
    end: {
      query: endRefPin,
      resolvedRef: eRes.pad.ref,
      resolvedPin: eRes.pad.num,
      pinFunction: eRes.pinFunction,
      net: eRes.pad.net,
    },
    candidatePathsCount: candidatePaths.length,
    hasMultipleCandidatePaths: multi,
    staticGeometryDisclaimer: STATIC_GEOMETRY_DISCLAIMER,
    currentDistributionWarning: multi
      ? `检测到 ${candidatePaths.length} 条并联/多候选几何路径，严禁宣称单条路径为唯一实际电流路径`
      : null,
    candidatePaths,
  };
}

module.exports = {
  DEFAULT_EDGE_COST_WEIGHTS,
  STATIC_GEOMETRY_DISCLAIMER,
  createComponentInternalEdge,
  resolveRefPin,
  buildRoutingGraph,
  traceNetPath,
};
