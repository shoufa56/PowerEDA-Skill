'use strict';

/**
 * PCB Routing Review — Topology-Driven Power Loop, Gate Drive & Current-Sense Audit (v4.1).
 *
 * Implements Algorithm 5A:
 *  - `.esch2` real symbol/schematic pin definition extractor (`FACT_FROM_FILE`, zero guessing).
 *  - Separate loop taxonomy across Buck (Sync/Async x Integrated/External), Boost (dedicated
 *    `BOOST_OUTPUT_COMMUTATION_LOOP` + SW_ON/SW_OFF paths), and Half-Bridge (6 loop types + 5 states).
 *  - Strict `isClosedLoop` & `loopClosureEvidence` proof: unidirectional paths NEVER compute a
 *    fabricated 2D closed-loop Shoelace area (`pathDerivedApproxLoopAreaMm2 = null`).
 *  - Strict `COMPONENT_INTERNAL_EDGE` isolation: internal conduction edges NEVER contribute to
 *    `pcbCopperLengthMil` or `realCopperGeometryAreaByLayerMm2`.
 *  - `GATE_DRIVE_SEGMENTS` (HS 4 + LS 4 connection segments) + 4 complete drive sub-loops per side
 *    (charging, discharging incl. fast-off diode / split Ron/Roff, driver return incl. shunt-return
 *    contamination check, and local G-S loop incl. Rgs) + 6-category independent HS/LS symmetry.
 *  - Low-resistance current-sense parallel verification strictly from PAD_NET + branch symmetry +
 *    Kelvin 4-wire tap verification.
 */

const fs = require('fs');
const { createComponentInternalEdge, traceNetPath, STATIC_GEOMETRY_DISCLAIMER } = require('./path-tracer');
const { estimateCopperUnionAreaByLayerMm2 } = require('./congestion-model');
const { MIL_TO_MM } = require('./error-model');

const DEFAULT_POWER_LOOP_THRESHOLDS = Object.freeze({
  gateTotalWarnMil: 450,           // Configurable empirical heuristic (NOT a universal standard)
  gateAsymmetryWarnPct: 30,        // Configurable empirical heuristic (NOT a universal standard)
  senseSymmetryWarnPct: 25,        // Configurable empirical heuristic
  dcBusLengthWarnMil: 3000,        // Configurable empirical heuristic
});

const GROUND_NETS = new Set(['GND', 'PGND', 'AGND', 'DGND', 'SGND']);

/**
 * Parse one or more EasyEDA Pro V3 `.esch2` files (`headJson||bodyJson|`) to extract real
 * schematic symbol pin definitions (`Pin Number` <-> `Pin Name`) and component attributes.
 * Strictly FACT_FROM_FILE; never fabricates missing pin functions.
 */
function extractSchematicPinDefinitions(esch2Paths = []) {
  const paths = (Array.isArray(esch2Paths) ? esch2Paths : [esch2Paths]).filter((p) => p && fs.existsSync(p));
  const symByPartId = new Map();
  const componentsByRef = {};
  const pinAliasMap = {};
  let parsedFileCount = 0;
  let failedLineCount = 0;

  for (const filePath of paths) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let curDoc = null;
    const curSymPins = new Map();
    const pageComps = new Map();

    for (const line of lines) {
      if (!line) continue;
      const sep = line.indexOf('||');
      if (sep < 0) continue;
      let h, b;
      try {
        h = JSON.parse(line.slice(0, sep));
        const bStr = line.slice(sep + 2).replace(/\|$/, '');
        b = bStr ? JSON.parse(bStr) : {};
      } catch {
        failedLineCount++;
        continue;
      }

      if (h.type === 'DOCHEAD') {
        curDoc = b.docType || null;
        curSymPins.clear();
      } else if (curDoc === 'SYMBOL') {
        if (h.type === 'PIN' && b.partId) {
          const pObj = { id: h.id, partId: b.partId, attrs: {} };
          curSymPins.set(h.id, pObj);
          if (!symByPartId.has(b.partId)) symByPartId.set(b.partId, []);
          symByPartId.get(b.partId).push(pObj);
        } else if (h.type === 'ATTR' && b.parentId && curSymPins.has(b.parentId)) {
          curSymPins.get(b.parentId).attrs[b.key] = b.value;
        }
      } else if (curDoc === 'SCH_PAGE') {
        if (h.type === 'COMPONENT') {
          pageComps.set(h.id, { id: h.id, partId: b.partId || '', attrs: {} });
        } else if (h.type === 'ATTR' && b.parentId && pageComps.has(b.parentId)) {
          pageComps.get(b.parentId).attrs[b.key] = b.value;
        }
      }
    }

    for (const c of pageComps.values()) {
      const ref = String(c.attrs.Designator || '').trim();
      if (!ref || ref.includes('?')) continue;
      const symPins = symByPartId.get(c.partId) || [];
      const pins = [];
      const alias = {};
      for (const sp of symPins) {
        const num = String(sp.attrs['Pin Number'] ?? '').trim();
        const name = String(sp.attrs['Pin Name'] ?? '').trim();
        if (!num) continue;
        pins.push({ num, name: name || num, pinType: sp.attrs['Pin Type'] || 'Undefined' });
        if (name) {
          alias[name] = num;
          alias[name.toUpperCase()] = num;
        }
        alias[num] = num;
      }
      componentsByRef[ref] = {
        ref,
        partId: c.partId,
        value: c.attrs.Value || c.attrs.Name || '',
        manufacturerPart: c.attrs['Manufacturer Part'] || c.attrs.Device || '',
        footprint: c.attrs.Footprint || '',
        pins,
      };
      if (Object.keys(alias).length > 0) {
        pinAliasMap[ref] = { ...(pinAliasMap[ref] || {}), ...alias };
      }
    }
    parsedFileCount++;
  }

  return {
    parsedFileCount,
    failedLineCount,
    source: parsedFileCount > 0 ? 'ESCH2_SYMBOL_PIN_ATTR' : 'NONE',
    pinAliasMap,
    componentsByRef,
  };
}

/**
 * Merge schematic-extracted pin definitions with any explicit caller-supplied pinDefinitions.
 */
function buildMergedPinContext(esch2Paths = [], explicitPinDefs = null) {
  const fromEsch = extractSchematicPinDefinitions(esch2Paths);
  const pinAliasMap = {};
  const componentsByRef = { ...fromEsch.componentsByRef };

  for (const [ref, map] of Object.entries(fromEsch.pinAliasMap)) {
    pinAliasMap[ref] = { ...map };
  }
  if (explicitPinDefs && typeof explicitPinDefs === 'object') {
    for (const [ref, def] of Object.entries(explicitPinDefs)) {
      const alias = {};
      const pins = [];
      if (def && typeof def === 'object') {
        const rawPins = def.pins || def;
        if (Array.isArray(rawPins)) {
          for (const p of rawPins) {
            const num = String(p.num ?? p.number);
            const name = String(p.name ?? p.fn ?? num);
            pins.push({ num, name });
            alias[name] = num;
            alias[name.toUpperCase()] = num;
            alias[num] = num;
          }
        } else {
          for (const [k, v] of Object.entries(rawPins)) {
            if (['category', 'value', 'role'].includes(k)) continue;
            const num = String(v);
            const name = String(k);
            pins.push({ num, name });
            alias[name] = num;
            alias[name.toUpperCase()] = num;
            alias[num] = num;
          }
        }
      }
      pinAliasMap[ref] = { ...(pinAliasMap[ref] || {}), ...alias };
      componentsByRef[ref] = {
        ...(componentsByRef[ref] || { ref }),
        ...(def.category ? { category: def.category } : {}),
        ...(def.value ? { value: def.value } : {}),
        ...(def.role ? { role: def.role } : {}),
        pins: pins.length ? pins : (componentsByRef[ref]?.pins || []),
      };
    }
  }

  const hasExplicit = Boolean(explicitPinDefs && Object.keys(explicitPinDefs).length > 0);
  const source = fromEsch.parsedFileCount > 0 && hasExplicit
    ? 'ESCH2_AND_EXPLICIT_PIN_MAP'
    : fromEsch.parsedFileCount > 0
      ? 'ESCH2_SYMBOL_PIN_ATTR'
      : hasExplicit
        ? 'EXPLICIT_PIN_MAP'
        : 'MISSING';

  return { source, pinAliasMap, componentsByRef, esch2Stats: fromEsch };
}

function getPadsByRef(geometryModel) {
  const byRef = new Map();
  for (const p of geometryModel.pads) {
    if (!byRef.has(p.ref)) byRef.set(p.ref, []);
    byRef.get(p.ref).push(p);
  }
  return byRef;
}

function findPinByAliases(ref, aliases, pinCtx, padsByRef) {
  const aliasMap = pinCtx.pinAliasMap[ref];
  const pads = padsByRef.get(ref) || [];
  if (!aliasMap || !pads.length) return null;
  for (const a of aliases) {
    const num = aliasMap[a] ?? aliasMap[a.toUpperCase()];
    if (num != null) {
      const hit = pads.find((p) => p.num === String(num));
      if (hit) return { pad: hit, pinNum: hit.num, pinName: a };
    }
  }
  return null;
}

function shoelaceAreaMm2(pointsMil) {
  if (!pointsMil || pointsMil.length < 3) return null;
  let s = 0;
  for (let i = 0; i < pointsMil.length; i++) {
    const [x1, y1] = pointsMil[i];
    const [x2, y2] = pointsMil[(i + 1) % pointsMil.length];
    s += x1 * y2 - x2 * y1;
  }
  return Number((Math.abs(0.5 * s) * MIL_TO_MM * MIL_TO_MM).toFixed(2));
}

function collectLoopExternalCopperPrims(geometryModel, copperNets = []) {
  const netSet = new Set(copperNets.filter(Boolean));
  return [
    ...geometryModel.lines.filter((l) => netSet.has(l.net)),
    ...geometryModel.arcs.filter((a) => netSet.has(a.net)),
    ...geometryModel.pads.filter((p) => netSet.has(p.net)),
    ...geometryModel.vias.filter((v) => netSet.has(v.net)),
  ];
}

/**
 * Assemble and verify a single candidate loop/path from ordered hops.
 * Each hop is either:
 *  - { kind: 'COPPER', from: 'Ref.Pin', to: 'Ref.Pin', allowComponentHops?: string[] }
 *  - { kind: 'INTERNAL', edge: COMPONENT_INTERNAL_EDGE, fromPad, toPad }
 *
 * Enforces v4.1 strict closure proof:
 *  - `isClosedLoop` is true ONLY when startNode === endNode AND all hops are verified.
 *  - `pathDerivedApproxLoopAreaMm2` is strictly `null` when `!isClosedLoop`!
 *  - `pcbCopperLengthMil` & `realCopperGeometryAreaByLayerMm2` NEVER include internal edges!
 */
function evaluateCandidateLoop(geometryModel, pinCtx, {
  loopId,
  loopType,
  topologyVariant,
  operatingState,
  currentDirection,
  expectedClosed = true,
  hops = [],
  limitations = [],
}) {
  const externalCopperEdges = [];
  const internalModelEdges = [];
  const touchedNets = [];
  const polygonPts = [];
  let pcbCopperLengthMil = 0;
  let allHopsVerified = hops.length > 0;
  let unclosedReason = null;
  let hasModelAssumption = false;
  let firstNodeKey = null;
  let lastNodeKey = null;

  for (const hop of hops) {
    if (hop.kind === 'COPPER') {
      if (!firstNodeKey) firstNodeKey = hop.from;
      lastNodeKey = hop.to;
      const allowHops = Array.isArray(hop.allowComponentHops) && hop.allowComponentHops.length > 0;
      const tr = traceNetPath(geometryModel, hop.from, hop.to, {
        pinAliasMap: pinCtx.pinAliasMap,
        maxCandidates: 2,
        maxPassiveHops: allowHops ? Math.min(3, hop.allowComponentHops.length) : 0,
        ...(allowHops ? { passiveRefPattern: new RegExp(`^(${hop.allowComponentHops.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`) } : {}),
      });
      if (tr.status !== 'TRACED' || !tr.candidatePaths.length) {
        allHopsVerified = false;
        unclosedReason = unclosedReason || `铜箔路径未连通或引脚缺失: ${hop.from} -> ${hop.to} (${tr.status})`;
        externalCopperEdges.push({
          from: hop.from,
          to: hop.to,
          status: tr.status,
          pcbCopperLengthMil: null,
          netsTraversed: [],
          layersUsed: [],
          viaCount: 0,
          candidatePathCount: 0,
        });
      } else {
        const best = tr.candidatePaths[0];
        const nets = best.traversedNets || [];
        pcbCopperLengthMil += best.pcbCopperLengthMil;
        touchedNets.push(...nets);
        externalCopperEdges.push({
          from: hop.from,
          to: hop.to,
          status: 'TRACED',
          pcbCopperLengthMil: best.pcbCopperLengthMil,
          netsTraversed: nets,
          layersUsed: best.copperLayers || [],
          viaCount: best.viaCount || 0,
          layerTransitionCount: (best.layerTransitions || []).length,
          minWidthMil: best.minTraceWidthMil ?? null,
          pourParticipation: best.copperPourParticipation || null,
          candidatePathCount: tr.candidatePaths.length,
          pathEvidence: best.pathEvidence,
        });
        const sp = tr.start?.resolvedRef ? geometryModel.pads.find((p) => p.ref === tr.start.resolvedRef && p.num === tr.start.resolvedPin) : null;
        const ep = tr.end?.resolvedRef ? geometryModel.pads.find((p) => p.ref === tr.end.resolvedRef && p.num === tr.end.resolvedPin) : null;
        if (sp) polygonPts.push([sp.x, sp.y]);
        if (ep) polygonPts.push([ep.x, ep.y]);
      }
    } else if (hop.kind === 'INTERNAL') {
      const ie = hop.edge;
      if (!firstNodeKey) firstNodeKey = `${ie.ref}.${ie.fromPin}`;
      lastNodeKey = `${ie.ref}.${ie.toPin}`;
      internalModelEdges.push(ie);
      if (ie.evidenceType === 'MODEL_ASSUMPTION') hasModelAssumption = true;
      if (hop.fromPad) polygonPts.push([hop.fromPad.x, hop.fromPad.y]);
      if (hop.toPad) polygonPts.push([hop.toPad.x, hop.toPad.y]);
    }
  }

  // Strict closure verification: start node === end node AND all hops verified!
  const nodesClose = Boolean(firstNodeKey && lastNodeKey && firstNodeKey === lastNodeKey);
  const isClosedLoop = Boolean(expectedClosed && nodesClose && allHopsVerified);
  if (expectedClosed && !nodesClose && !unclosedReason) {
    unclosedReason = `首尾节点不一致 (${firstNodeKey} != ${lastNodeKey})，非闭合环路`;
  }
  if (!expectedClosed && !unclosedReason) {
    unclosedReason = '单向供电/输出路径（未建模外部负载回流闭合），禁止计算伪闭合面积';
  }

  // Per-layer real copper union area (ONLY external PCB copper; strictly excludes internalModelEdges!)
  const extPrims = collectLoopExternalCopperPrims(geometryModel, touchedNets);
  const copperAreaEst = estimateCopperUnionAreaByLayerMm2(extPrims, 5);

  // Deduplicate adjacent identical polygon vertices before Shoelace
  const dedupPts = [];
  for (const pt of polygonPts) {
    const prev = dedupPts[dedupPts.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-3) dedupPts.push(pt);
  }
  if (dedupPts.length > 1) {
    const first = dedupPts[0], last = dedupPts[dedupPts.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-3) dedupPts.pop();
  }

  const pathDerivedApproxLoopAreaMm2 = isClosedLoop && dedupPts.length >= 3
    ? shoelaceAreaMm2(dedupPts)
    : null;

  const pathEvidence = !allHopsVerified
    ? 'UNVERIFIED_LIMITATION'
    : hasModelAssumption
      ? 'MODEL_ASSUMPTION'
      : 'DERIVED_BY_ALGORITHM';

  const confidence = !allHopsVerified
    ? 'LOW'
    : hasModelAssumption
      ? 'MEDIUM'
      : 'HIGH';

  return {
    loopId,
    loopType,
    topologyVariant,
    operatingState,
    currentDirection,
    isClosedLoop,
    loopClosureEvidence: {
      startNode: firstNodeKey,
      endNode: lastNodeKey,
      nodesClose,
      allHopsVerified,
      usesInternalModelEdges: internalModelEdges.length > 0,
      internalEdgeCount: internalModelEdges.length,
      closureConfidence: isClosedLoop ? (hasModelAssumption ? 'MEDIUM' : 'HIGH') : 'NONE',
      unclosedReason: isClosedLoop ? null : unclosedReason,
    },
    externalCopperEdges,
    internalModelEdges,
    pcbCopperLengthMil: Number(pcbCopperLengthMil.toFixed(2)),
    realCopperGeometryAreaByLayerMm2: copperAreaEst.areaByLayerMm2,
    realCopperAreaNote: '各铜层独立统计真实铜箔并集投影面积，不跨层求和，且严格不含 COMPONENT_INTERNAL_EDGE',
    pathDerivedApproxLoopAreaMm2,
    pathEvidence,
    confidence,
    limitations: [
      STATIC_GEOMETRY_DISCLAIMER,
      '2D Shoelace 面积仅为闭环投影几何指标，不可直接折算为寄生电感或 EMI 合格结论',
      ...limitations,
    ],
  };
}

/**
 * Identify MOSFETs (confirmed G/D/S from pin definitions), Diodes (confirmed A/K),
 * Inductors, Capacitors, Resistors, and Drivers purely from pin definitions + PAD_NET.
 */
function discoverTopologyComponents(geometryModel, pinCtx) {
  const padsByRef = getPadsByRef(geometryModel);
  const mosfets = [];
  const diodes = [];
  const drivers = [];
  const powerIcs = [];
  const caps = [];
  const inductors = [];
  const resistors = [];

  for (const [ref, pads] of padsByRef.entries()) {
    const info = pinCtx.componentsByRef[ref] || {};
    const g = findPinByAliases(ref, ['G', 'GATE'], pinCtx, padsByRef);
    const d = findPinByAliases(ref, ['D', 'DRAIN'], pinCtx, padsByRef);
    const s = findPinByAliases(ref, ['S', 'SOURCE'], pinCtx, padsByRef);
    if (g && d && s) {
      mosfets.push({ ref, g: g.pad, d: d.pad, s: s.pad, info });
      continue;
    }

    const ho = findPinByAliases(ref, ['HO', 'HG', 'DRVH'], pinCtx, padsByRef);
    const lo = findPinByAliases(ref, ['LO', 'LG', 'DRVL'], pinCtx, padsByRef);
    if (ho || lo) {
      const vs = findPinByAliases(ref, ['VS', 'SW', 'HS'], pinCtx, padsByRef);
      const com = findPinByAliases(ref, ['COM', 'GND', 'VSS', 'PGND'], pinCtx, padsByRef);
      const vb = findPinByAliases(ref, ['VB', 'BST', 'BOOT'], pinCtx, padsByRef);
      const vcc = findPinByAliases(ref, ['VCC', 'VDD'], pinCtx, padsByRef);
      drivers.push({
        ref,
        ho: ho?.pad || null,
        lo: lo?.pad || null,
        vs: vs?.pad || null,
        com: com?.pad || null,
        vb: vb?.pad || null,
        vcc: vcc?.pad || null,
        info,
      });
      continue;
    }

    const swPin = findPinByAliases(ref, ['SW', 'LX', 'PH', 'PHASE'], pinCtx, padsByRef);
    const vinPin = findPinByAliases(ref, ['VIN', 'PVIN', 'IN', 'VCC'], pinCtx, padsByRef);
    const gndPin = findPinByAliases(ref, ['GND', 'PGND', 'AGND'], pinCtx, padsByRef);
    if (swPin && (vinPin || gndPin) && pads.length >= 3) {
      powerIcs.push({
        ref,
        sw: swPin.pad,
        vin: vinPin?.pad || null,
        gnd: gndPin?.pad || null,
        info,
      });
      continue;
    }

    const anode = findPinByAliases(ref, ['A', 'ANODE', '+'], pinCtx, padsByRef);
    const cathode = findPinByAliases(ref, ['K', 'CATHODE', '-'], pinCtx, padsByRef);
    if (anode && cathode && /^D/i.test(ref)) {
      diodes.push({ ref, a: anode.pad, k: cathode.pad, info });
      continue;
    }

    if (pads.length === 2) {
      const [p1, p2] = pads;
      if (/^C\d/i.test(ref) || info.category === 'capacitor') caps.push({ ref, p1, p2, info });
      else if (/^L\d/i.test(ref) || info.category === 'inductor') inductors.push({ ref, p1, p2, info });
      else if (/^(RS|R)\d/i.test(ref) || info.category === 'resistor' || info.category === 'shunt') resistors.push({ ref, p1, p2, info });
      else if (/^D\d/i.test(ref) && anode && cathode) diodes.push({ ref, a: anode.pad, k: cathode.pad, info });
    }
  }

  return { padsByRef, mosfets, diodes, drivers, powerIcs, caps, inductors, resistors };
}

function nearestCapBetweenNets(caps, netA, netB, targetPad) {
  const matches = caps.filter(
    (c) => (c.p1.net === netA && c.p2.net === netB) || (c.p1.net === netB && c.p2.net === netA)
  );
  if (!matches.length) return null;
  const sorted = [...matches].sort((a, b) => {
    const da = Math.hypot((a.p1.x + a.p2.x) / 2 - targetPad.x, (a.p1.y + a.p2.y) / 2 - targetPad.y);
    const db = Math.hypot((b.p1.x + b.p2.x) / 2 - targetPad.x, (b.p1.y + b.p2.y) / 2 - targetPad.y);
    return da - db || a.ref.localeCompare(b.ref);
  });
  const best = sorted[0];
  const posPad = best.p1.net === netA ? best.p1 : best.p2;
  const negPad = best.p1.net === netB ? best.p1 : best.p2;
  return { ref: best.ref, posPad, negPad, allMatches: sorted };
}

function padSpanMil(a, b) {
  return Number(Math.hypot(a.x - b.x, a.y - b.y).toFixed(2));
}

// ============================================================================
// Topology 1: BUCK (Sync/Async x External/Integrated)
// ============================================================================
function analyzeBuckLoops(geometryModel, pinCtx, comps) {
  const loops = [];
  const missing = [];

  // Identify switch node & switches strictly via confirmed pin functions + PAD_NET
  let swNet = null;
  let variant = null;
  let qHs = null, qLs = null, dFw = null, uIc = null, lOut = null;

  // Case A: External MOSFET Buck (Q_HS.S === Q_LS.D or Q_HS.S === D_FW.K, connected to L)
  for (const m1 of comps.mosfets) {
    const swCand = m1.s.net;
    if (!swCand) continue;
    const ind = comps.inductors.find((l) => l.p1.net === swCand || l.p2.net === swCand);
    if (!ind) continue;
    const m2 = comps.mosfets.find((m) => m !== m1 && m.d.net === swCand);
    const di = comps.diodes.find((d) => d.k.net === swCand && GROUND_NETS.has((d.a.net || '').toUpperCase()));
    if (m2) {
      qHs = m1; qLs = m2; lOut = ind; swNet = swCand; variant = 'SYNC_EXT_MOSFET'; break;
    }
    if (di) {
      qHs = m1; dFw = di; lOut = ind; swNet = swCand; variant = 'ASYNC_EXT_MOSFET'; break;
    }
  }

  // Case B: Integrated IC Buck (U.SW connected to L1; Async if external D_FW.K === SW, else Sync integrated)
  if (!variant) {
    for (const ic of comps.powerIcs) {
      const swCand = ic.sw.net;
      if (!swCand) continue;
      const ind = comps.inductors.find((l) => l.p1.net === swCand || l.p2.net === swCand);
      if (!ind) continue;
      const di = comps.diodes.find((d) => d.k.net === swCand && GROUND_NETS.has((d.a.net || '').toUpperCase()));
      uIc = ic; lOut = ind; swNet = swCand;
      variant = di ? 'ASYNC_INT_IC' : 'SYNC_INT_IC';
      dFw = di || null;
      break;
    }
  }

  if (!variant || !swNet || !lOut) {
    return {
      status: 'UNKNOWN',
      topology: 'buck',
      topologyVariant: 'UNIDENTIFIED',
      verifiedSwitchNet: null,
      loops: [],
      missingEvidence: ['未能通过器件引脚定义与 PAD_NET 确认 Buck 开关节点（SW）、高/低侧开关与输出电感连接关系'],
    };
  }

  const vinNet = qHs ? qHs.d.net : uIc.vin?.net;
  const pgndNet = qLs ? qLs.s.net : (dFw ? dFw.a.net : uIc?.gnd?.net);
  const voutNet = lOut.p1.net === swNet ? lOut.p2.net : lOut.p1.net;
  const lSwPad = lOut.p1.net === swNet ? lOut.p1 : lOut.p2;
  const lOutPad = lOut.p1.net === swNet ? lOut.p2 : lOut.p1;
  const swRefPad = qHs ? qHs.d : (uIc.vin || uIc.sw);
  const cinHf = vinNet && pgndNet ? nearestCapBetweenNets(comps.caps, vinNet, pgndNet, swRefPad) : null;
  const cout = voutNet && pgndNet ? nearestCapBetweenNets(comps.caps, voutNet, pgndNet, lOutPad) : null;

  if (!cinHf) missing.push(`未找到跨接 ${vinNet} 与 ${pgndNet} 的高频输入电容 Cin_hf`);
  if (!cout) missing.push(`未找到跨接 ${voutNet} 与 ${pgndNet} 的输出电容 Cout`);

  // 1. Input High-Frequency Commutation Loop (STRICTLY distinct from Inductor Output Path!)
  if (cinHf) {
    const cinEdge = createComponentInternalEdge({
      ref: cinHf.ref, category: 'capacitor',
      fromPin: cinHf.negPad.num, toPin: cinHf.posPad.num,
      conductionModel: 'PASSIVE_TWO_TERMINAL',
      enabledOperatingStates: ['HIGH_FREQ_COMMUTATION'],
      evidenceType: 'MODEL_ASSUMPTION',
      packageSpanMil: padSpanMil(cinHf.negPad, cinHf.posPad),
    });

    if (variant === 'SYNC_EXT_MOSFET') {
      const qHsEdge = createComponentInternalEdge({
        ref: qHs.ref, category: 'mosfet_n', fromPin: qHs.d.num, fromPinFunction: 'D', toPin: qHs.s.num, toPinFunction: 'S',
        conductionModel: 'MOSFET_CHANNEL_DS', enabledOperatingStates: ['HS_ON_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(qHs.d, qHs.s),
      });
      const qLsEdge = createComponentInternalEdge({
        ref: qLs.ref, category: 'mosfet_n', fromPin: qLs.d.num, fromPinFunction: 'D', toPin: qLs.s.num, toPinFunction: 'S',
        conductionModel: 'MOSFET_CHANNEL_DS', enabledOperatingStates: ['HS_TO_LS_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(qLs.d, qLs.s),
      });
      loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
        loopId: 'BUCK_INPUT_HF_COMMUTATION',
        loopType: 'HIGH_SIDE_COMMUTATION_LOOP',
        topologyVariant: variant,
        operatingState: 'BUCK_INPUT_HF_COMMUTATION',
        currentDirection: 'CIN_TO_QHS_SW_QLS_PGND',
        expectedClosed: true,
        hops: [
          { kind: 'COPPER', from: `${cinHf.ref}.${cinHf.posPad.num}`, to: `${qHs.ref}.${qHs.d.num}` },
          { kind: 'INTERNAL', edge: qHsEdge, fromPad: qHs.d, toPad: qHs.s },
          { kind: 'COPPER', from: `${qHs.ref}.${qHs.s.num}`, to: `${qLs.ref}.${qLs.d.num}` },
          { kind: 'INTERNAL', edge: qLsEdge, fromPad: qLs.d, toPad: qLs.s },
          { kind: 'COPPER', from: `${qLs.ref}.${qLs.s.num}`, to: `${cinHf.ref}.${cinHf.negPad.num}` },
          { kind: 'INTERNAL', edge: cinEdge, fromPad: cinHf.negPad, toPad: cinHf.posPad },
        ],
      }));
    } else if (variant === 'ASYNC_EXT_MOSFET') {
      const qHsEdge = createComponentInternalEdge({
        ref: qHs.ref, category: 'mosfet_n', fromPin: qHs.d.num, fromPinFunction: 'D', toPin: qHs.s.num, toPinFunction: 'S',
        conductionModel: 'MOSFET_CHANNEL_DS', enabledOperatingStates: ['HS_ON_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(qHs.d, qHs.s),
      });
      const dFwEdge = createComponentInternalEdge({
        ref: dFw.ref, category: 'diode', fromPin: dFw.k.num, fromPinFunction: 'K', toPin: dFw.a.num, toPinFunction: 'A',
        conductionModel: 'DIODE_AK_COMMUTATION', enabledOperatingStates: ['HS_TO_DIODE_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(dFw.k, dFw.a),
      });
      loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
        loopId: 'BUCK_INPUT_HF_COMMUTATION',
        loopType: 'HIGH_SIDE_COMMUTATION_LOOP',
        topologyVariant: variant,
        operatingState: 'BUCK_ASYNC_INPUT_HF_COMMUTATION',
        currentDirection: 'CIN_TO_QHS_SW_DFW_PGND',
        expectedClosed: true,
        hops: [
          { kind: 'COPPER', from: `${cinHf.ref}.${cinHf.posPad.num}`, to: `${qHs.ref}.${qHs.d.num}` },
          { kind: 'INTERNAL', edge: qHsEdge, fromPad: qHs.d, toPad: qHs.s },
          { kind: 'COPPER', from: `${qHs.ref}.${qHs.s.num}`, to: `${dFw.ref}.${dFw.k.num}` },
          { kind: 'INTERNAL', edge: dFwEdge, fromPad: dFw.k, toPad: dFw.a },
          { kind: 'COPPER', from: `${dFw.ref}.${dFw.a.num}`, to: `${cinHf.ref}.${cinHf.negPad.num}` },
          { kind: 'INTERNAL', edge: cinEdge, fromPad: cinHf.negPad, toPad: cinHf.posPad },
        ],
      }));
    } else if (variant === 'ASYNC_INT_IC' && uIc.vin && dFw) {
      const icHsEdge = createComponentInternalEdge({
        ref: uIc.ref, category: 'power_ic', fromPin: uIc.vin.num, fromPinFunction: 'VIN', toPin: uIc.sw.num, toPinFunction: 'SW',
        conductionModel: 'IC_INTERNAL_HS_SWITCH', enabledOperatingStates: ['HS_ON'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(uIc.vin, uIc.sw),
        note: '集成 Buck IC 内部高侧开关假设，非真实芯片内部绑定线模型',
      });
      const dFwEdge = createComponentInternalEdge({
        ref: dFw.ref, category: 'diode', fromPin: dFw.k.num, fromPinFunction: 'K', toPin: dFw.a.num, toPinFunction: 'A',
        conductionModel: 'DIODE_AK_COMMUTATION', enabledOperatingStates: ['HS_TO_DIODE_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(dFw.k, dFw.a),
      });
      loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
        loopId: 'BUCK_INPUT_HF_COMMUTATION',
        loopType: 'HIGH_SIDE_COMMUTATION_LOOP',
        topologyVariant: variant,
        operatingState: 'BUCK_ASYNC_INT_IC_COMMUTATION',
        currentDirection: 'CIN_TO_UIC_HS_SW_DFW_PGND',
        expectedClosed: true,
        hops: [
          { kind: 'COPPER', from: `${cinHf.ref}.${cinHf.posPad.num}`, to: `${uIc.ref}.${uIc.vin.num}` },
          { kind: 'INTERNAL', edge: icHsEdge, fromPad: uIc.vin, toPad: uIc.sw },
          { kind: 'COPPER', from: `${uIc.ref}.${uIc.sw.num}`, to: `${dFw.ref}.${dFw.k.num}` },
          { kind: 'INTERNAL', edge: dFwEdge, fromPad: dFw.k, toPad: dFw.a },
          { kind: 'COPPER', from: `${dFw.ref}.${dFw.a.num}`, to: `${cinHf.ref}.${cinHf.negPad.num}` },
          { kind: 'INTERNAL', edge: cinEdge, fromPad: cinHf.negPad, toPad: cinHf.posPad },
        ],
        limitations: ['集成 Buck IC 内部开关结构属于 MODEL_ASSUMPTION，外部铜箔仅反映 Cin_hf/SW/续流二极管 PCB 路径'],
      }));
    } else if (variant === 'SYNC_INT_IC' && uIc.vin && uIc.gnd) {
      // NEVER treat U1.VIN -> U1.GND as a verified internal commutation path! Explicitly model HS+LS internal assumption.
      const icSwEdge = createComponentInternalEdge({
        ref: uIc.ref, category: 'power_ic', fromPin: uIc.vin.num, fromPinFunction: 'VIN', toPin: uIc.gnd.num, toPinFunction: 'PGND',
        conductionModel: 'IC_INTERNAL_SYNC_HALF_BRIDGE_ASSUMPTION',
        enabledOperatingStates: ['IC_INTERNAL_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION',
        packageSpanMil: padSpanMil(uIc.vin, uIc.gnd),
        note: '集成同步 Buck 芯片内部上下管换流属 MODEL_ASSUMPTION，绝不视为已验证芯片内部几何路径',
      });
      loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
        loopId: 'BUCK_INPUT_HF_DECOUPLING',
        loopType: 'DC_BUS_LOOP',
        topologyVariant: variant,
        operatingState: 'BUCK_SYNC_INT_IC_DECOUPLING',
        currentDirection: 'CIN_TO_UIC_VIN_AND_PGND',
        expectedClosed: true,
        hops: [
          { kind: 'COPPER', from: `${cinHf.ref}.${cinHf.posPad.num}`, to: `${uIc.ref}.${uIc.vin.num}` },
          { kind: 'INTERNAL', edge: icSwEdge, fromPad: uIc.vin, toPad: uIc.gnd },
          { kind: 'COPPER', from: `${uIc.ref}.${uIc.gnd.num}`, to: `${cinHf.ref}.${cinHf.negPad.num}` },
          { kind: 'INTERNAL', edge: cinEdge, fromPad: cinHf.negPad, toPad: cinHf.posPad },
        ],
        limitations: ['集成同步 Buck 内部高/低侧 MOSFET 换流在硅片内部完成，PCB 仅评估 Cin_hf 到 VIN/PGND 引脚的外部退耦铜箔'],
      }));
    }
  }

  // 2. Freewheel Loop (Low-side / Diode freewheel path via L1 & Cout)
  if (cout) {
    const lEdge = createComponentInternalEdge({
      ref: lOut.ref, category: 'inductor', fromPin: lSwPad.num, toPin: lOutPad.num,
      conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['FREEWHEEL', 'OUTPUT_DELIVERY'],
      evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(lSwPad, lOutPad),
    });
    const coutEdge = createComponentInternalEdge({
      ref: cout.ref, category: 'capacitor', fromPin: cout.posPad.num, toPin: cout.negPad.num,
      conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['FREEWHEEL'],
      evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(cout.posPad, cout.negPad),
    });
    const fwSwitch = qLs
      ? {
          edge: createComponentInternalEdge({
            ref: qLs.ref, category: 'mosfet_n', fromPin: qLs.s.num, fromPinFunction: 'S', toPin: qLs.d.num, toPinFunction: 'D',
            conductionModel: 'MOSFET_CHANNEL_OR_BODY_DIODE_SD', enabledOperatingStates: ['LS_ON_OR_DEADTIME_FREEWHEEL'],
            evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(qLs.s, qLs.d),
          }),
          lowPad: qLs.s, swPad: qLs.d, state: 'SYNC_LS_OR_DEADTIME_FREEWHEEL',
        }
      : dFw
        ? {
            edge: createComponentInternalEdge({
              ref: dFw.ref, category: 'diode', fromPin: dFw.a.num, fromPinFunction: 'A', toPin: dFw.k.num, toPinFunction: 'K',
              conductionModel: 'DIODE_AK_FORWARD', enabledOperatingStates: ['ASYNC_DIODE_FREEWHEEL'],
              evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(dFw.a, dFw.k),
            }),
            lowPad: dFw.a, swPad: dFw.k, state: 'ASYNC_DIODE_FREEWHEEL',
          }
        : (uIc?.gnd ? {
            edge: createComponentInternalEdge({
              ref: uIc.ref, category: 'power_ic', fromPin: uIc.gnd.num, fromPinFunction: 'PGND', toPin: uIc.sw.num, toPinFunction: 'SW',
              conductionModel: 'IC_INTERNAL_LS_FREEWHEEL', enabledOperatingStates: ['SYNC_INT_IC_FREEWHEEL'],
              evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(uIc.gnd, uIc.sw),
            }),
            lowPad: uIc.gnd, swPad: uIc.sw, state: 'SYNC_INT_IC_FREEWHEEL',
          } : null);

    if (fwSwitch) {
      loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
        loopId: 'BUCK_FREEWHEEL_LOOP',
        loopType: 'FREEWHEEL_LOOP',
        topologyVariant: variant,
        operatingState: fwSwitch.state,
        currentDirection: 'SW_L1_COUT_PGND_FW_SW',
        expectedClosed: true,
        hops: [
          { kind: 'COPPER', from: `${fwSwitch.edge.ref}.${fwSwitch.swPad.num}`, to: `${lOut.ref}.${lSwPad.num}` },
          { kind: 'INTERNAL', edge: lEdge, fromPad: lSwPad, toPad: lOutPad },
          { kind: 'COPPER', from: `${lOut.ref}.${lOutPad.num}`, to: `${cout.ref}.${cout.posPad.num}` },
          { kind: 'INTERNAL', edge: coutEdge, fromPad: cout.posPad, toPad: cout.negPad },
          { kind: 'COPPER', from: `${cout.ref}.${cout.negPad.num}`, to: `${fwSwitch.edge.ref}.${fwSwitch.lowPad.num}` },
          { kind: 'INTERNAL', edge: fwSwitch.edge, fromPad: fwSwitch.lowPad, toPad: fwSwitch.swPad },
        ],
      }));
    }

    // 3. Separate Inductor Output Energy Path (unidirectional — NEVER masquerades as Input HF Commutation Loop!)
    const swOrigin = qHs ? `${qHs.ref}.${qHs.s.num}` : `${uIc.ref}.${uIc.sw.num}`;
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'BUCK_INDUCTOR_OUTPUT_PATH',
      loopType: 'INDUCTOR_OUTPUT_PATH',
      topologyVariant: variant,
      operatingState: 'INDUCTOR_OUTPUT_DELIVERY',
      currentDirection: 'SW_TO_L1_TO_COUT',
      expectedClosed: false,
      hops: [
        { kind: 'COPPER', from: swOrigin, to: `${lOut.ref}.${lSwPad.num}` },
        { kind: 'INTERNAL', edge: lEdge, fromPad: lSwPad, toPad: lOutPad },
        { kind: 'COPPER', from: `${lOut.ref}.${lOutPad.num}`, to: `${cout.ref}.${cout.posPad.num}` },
      ],
    }));
  }

  const anyBroken = loops.some((l) => !l.loopClosureEvidence.allHopsVerified);
  return {
    status: anyBroken ? 'CRITICAL' : (missing.length ? 'UNKNOWN' : 'PASS'),
    topology: 'buck',
    topologyVariant: variant,
    verifiedSwitchNet: swNet,
    loops,
    missingEvidence: missing,
  };
}

// ============================================================================
// Topology 2: BOOST (Discrete & Integrated IC: BOOST_OUTPUT_COMMUTATION_LOOP + SW_ON/SW_OFF)
// ============================================================================
function analyzeBoostLoops(geometryModel, pinCtx, comps) {
  const loops = [];
  const missing = [];

  let swNet = null, variant = null, qSw = null, uIc = null, dOut = null, qSync = null, lIn = null;
  // Case A: Discrete MOSFET Boost (Q_SW.D === SW, Q_SW.S in GND/PGND)
  for (const m of comps.mosfets) {
    const swCand = m.d.net;
    if (!swCand || !GROUND_NETS.has((m.s.net || '').toUpperCase())) continue;
    const ind = comps.inductors.find((l) => l.p1.net === swCand || l.p2.net === swCand);
    if (!ind) continue;
    const di = comps.diodes.find((d) => d.a.net === swCand);
    const ms = comps.mosfets.find((o) => o !== m && o.s.net === swCand);
    if (di) { qSw = m; dOut = di; lIn = ind; swNet = swCand; variant = 'ASYNC_BOOST'; break; }
    if (ms) { qSw = m; qSync = ms; lIn = ind; swNet = swCand; variant = 'SYNC_BOOST'; break; }
  }

  // Case B: Integrated Boost IC (e.g., MT3608: U.SW connected to L1 & D_out.A, U.GND in GND/PGND)
  if (!variant) {
    for (const ic of comps.powerIcs) {
      const swCand = ic.sw?.net;
      if (!swCand || !ic.gnd || !GROUND_NETS.has((ic.gnd.net || '').toUpperCase())) continue;
      const ind = comps.inductors.find((l) => l.p1.net === swCand || l.p2.net === swCand);
      if (!ind) continue;
      const di = comps.diodes.find((d) => d.a.net === swCand);
      if (di) {
        uIc = ic; dOut = di; lIn = ind; swNet = swCand; variant = 'ASYNC_INT_IC_BOOST'; break;
      }
    }
  }

  if (!variant || !swNet || !lIn) {
    return {
      status: 'UNKNOWN',
      topology: 'boost',
      topologyVariant: 'UNIDENTIFIED',
      verifiedSwitchNet: null,
      loops: [],
      missingEvidence: ['未能通过器件引脚定义与 PAD_NET 确认 Boost 开关节点（SW）、主开关（MOSFET 或集成 Boost IC）、输入电感及输出整流器件'],
    };
  }

  const swRef = qSw ? qSw.ref : uIc.ref;
  const swHighPad = qSw ? qSw.d : uIc.sw;
  const swLowPad = qSw ? qSw.s : uIc.gnd;
  const vinNet = lIn.p1.net === swNet ? lIn.p2.net : lIn.p1.net;
  const lVinPad = lIn.p1.net === swNet ? lIn.p2 : lIn.p1;
  const lSwPad = lIn.p1.net === swNet ? lIn.p1 : lIn.p2;
  const voutNet = dOut ? dOut.k.net : qSync.d.net;
  const pgndNet = swLowPad.net;
  const cin = vinNet && pgndNet ? nearestCapBetweenNets(comps.caps, vinNet, pgndNet, lVinPad) : null;
  const cout = voutNet && pgndNet ? nearestCapBetweenNets(comps.caps, voutNet, pgndNet, dOut ? dOut.k : qSync.d) : null;

  if (!cin) missing.push(`未找到跨接 ${vinNet} 与 ${pgndNet} 的输入电容 Cin`);
  if (!cout) missing.push(`未找到跨接 ${voutNet} 与 ${pgndNet} 的高频输出电容 Cout`);

  const qSwEdge = createComponentInternalEdge({
    ref: swRef,
    category: qSw ? 'mosfet_n' : 'power_ic',
    fromPin: swHighPad.num,
    fromPinFunction: qSw ? 'D' : 'SW',
    toPin: swLowPad.num,
    toPinFunction: qSw ? 'S' : 'GND',
    conductionModel: qSw ? 'MOSFET_CHANNEL_DS' : 'IC_INTERNAL_LOW_SIDE_SWITCH',
    enabledOperatingStates: ['MOSFET_ON_INDUCTOR_CHARGE', 'OUTPUT_COMMUTATION'],
    evidenceType: 'MODEL_ASSUMPTION',
    packageSpanMil: padSpanMil(swHighPad, swLowPad),
    note: qSw
      ? 'MOSFET 内部沟道导通模型边，不计入 PCB 铜箔长度与面积'
      : '集成 Boost IC 内部低侧开关假设（MODEL_ASSUMPTION），不计入 PCB 铜箔长度与面积',
  });
  const rectEdge = dOut
    ? createComponentInternalEdge({
        ref: dOut.ref, category: 'diode', fromPin: dOut.a.num, fromPinFunction: 'A', toPin: dOut.k.num, toPinFunction: 'K',
        conductionModel: 'DIODE_AK_FORWARD', enabledOperatingStates: ['MOSFET_OFF_ENERGY_RELEASE', 'OUTPUT_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(dOut.a, dOut.k),
      })
    : createComponentInternalEdge({
        ref: qSync.ref, category: 'mosfet_n', fromPin: qSync.s.num, fromPinFunction: 'S', toPin: qSync.d.num, toPinFunction: 'D',
        conductionModel: 'MOSFET_SYNC_RECT_SD', enabledOperatingStates: ['MOSFET_OFF_ENERGY_RELEASE', 'OUTPUT_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(qSync.s, qSync.d),
      });
  const rectSwPad = dOut ? dOut.a : qSync.s;
  const rectOutPad = dOut ? dOut.k : qSync.d;
  const lEdge = createComponentInternalEdge({
    ref: lIn.ref, category: 'inductor', fromPin: lVinPad.num, toPin: lSwPad.num,
    conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['MOSFET_ON_INDUCTOR_CHARGE', 'MOSFET_OFF_ENERGY_RELEASE'],
    evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(lVinPad, lSwPad),
  });

  // 1. Dedicated BOOST_OUTPUT_COMMUTATION_LOOP (NEVER mislabeled HIGH_SIDE_COMMUTATION_LOOP!)
  if (cout) {
    const coutEdge = createComponentInternalEdge({
      ref: cout.ref, category: 'capacitor', fromPin: cout.posPad.num, toPin: cout.negPad.num,
      conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['OUTPUT_COMMUTATION'],
      evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(cout.posPad, cout.negPad),
    });
    const rectRevEdge = createComponentInternalEdge({
      ...rectEdge,
      fromPin: rectSwPad.num,
      toPin: rectOutPad.num,
    });
    const qSwRevEdge = createComponentInternalEdge({
      ...qSwEdge,
      fromPin: swLowPad.num,
      fromPinFunction: qSw ? 'S' : 'GND',
      toPin: swHighPad.num,
      toPinFunction: qSw ? 'D' : 'SW',
    });
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'BOOST_OUTPUT_HF_COMMUTATION',
      loopType: 'BOOST_OUTPUT_COMMUTATION_LOOP',
      topologyVariant: variant,
      operatingState: 'BOOST_OUTPUT_HF_COMMUTATION',
      currentDirection: 'SW_RECT_COUT_PGND_QSW_SW',
      expectedClosed: true,
      hops: [
        { kind: 'COPPER', from: `${swRef}.${swHighPad.num}`, to: `${rectEdge.ref}.${rectSwPad.num}` },
        { kind: 'INTERNAL', edge: rectRevEdge, fromPad: rectSwPad, toPad: rectOutPad },
        { kind: 'COPPER', from: `${rectEdge.ref}.${rectOutPad.num}`, to: `${cout.ref}.${cout.posPad.num}` },
        { kind: 'INTERNAL', edge: coutEdge, fromPad: cout.posPad, toPad: cout.negPad },
        { kind: 'COPPER', from: `${cout.ref}.${cout.negPad.num}`, to: `${swRef}.${swLowPad.num}` },
        { kind: 'INTERNAL', edge: qSwRevEdge, fromPad: swLowPad, toPad: swHighPad },
      ],
    }));
  }

  // 2. MOSFET / IC Switch ON — Inductor Charging State
  if (cin) {
    const cinEdge = createComponentInternalEdge({
      ref: cin.ref, category: 'capacitor', fromPin: cin.negPad.num, toPin: cin.posPad.num,
      conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['MOSFET_ON_INDUCTOR_CHARGE'],
      evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(cin.negPad, cin.posPad),
    });
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'BOOST_SW_ON_CHARGE',
      loopType: 'LOW_SIDE_COMMUTATION_LOOP',
      topologyVariant: variant,
      operatingState: 'MOSFET_ON_INDUCTOR_CHARGE',
      currentDirection: 'CIN_L1_SW_QSW_PGND_CIN',
      expectedClosed: true,
      hops: [
        { kind: 'COPPER', from: `${cin.ref}.${cin.posPad.num}`, to: `${lIn.ref}.${lVinPad.num}` },
        { kind: 'INTERNAL', edge: lEdge, fromPad: lVinPad, toPad: lSwPad },
        { kind: 'COPPER', from: `${lIn.ref}.${lSwPad.num}`, to: `${swRef}.${swHighPad.num}` },
        { kind: 'INTERNAL', edge: qSwEdge, fromPad: swHighPad, toPad: swLowPad },
        { kind: 'COPPER', from: `${swRef}.${swLowPad.num}`, to: `${cin.ref}.${cin.negPad.num}` },
        { kind: 'INTERNAL', edge: cinEdge, fromPad: cin.negPad, toPad: cin.posPad },
      ],
    }));
  }

  // 3. MOSFET OFF — Inductor Energy Release to Output
  if (cin && cout) {
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'BOOST_SW_OFF_RELEASE',
      loopType: 'FREEWHEEL_LOOP',
      topologyVariant: variant,
      operatingState: 'MOSFET_OFF_ENERGY_RELEASE',
      currentDirection: 'CIN_L1_SW_RECT_COUT',
      expectedClosed: false,
      hops: [
        { kind: 'COPPER', from: `${cin.ref}.${cin.posPad.num}`, to: `${lIn.ref}.${lVinPad.num}` },
        { kind: 'INTERNAL', edge: lEdge, fromPad: lVinPad, toPad: lSwPad },
        { kind: 'COPPER', from: `${lIn.ref}.${lSwPad.num}`, to: `${rectEdge.ref}.${rectSwPad.num}` },
        { kind: 'INTERNAL', edge: rectEdge, fromPad: rectSwPad, toPad: rectOutPad },
        { kind: 'COPPER', from: `${rectEdge.ref}.${rectOutPad.num}`, to: `${cout.ref}.${cout.posPad.num}` },
      ],
    }));
  }

  const anyBroken = loops.some((l) => !l.loopClosureEvidence.allHopsVerified);
  return {
    status: anyBroken ? 'CRITICAL' : (missing.length ? 'UNKNOWN' : 'PASS'),
    topology: 'boost',
    topologyVariant: variant,
    verifiedSwitchNet: swNet,
    loops,
    missingEvidence: missing,
  };
}

// ============================================================================
// Topology 3: HALF-BRIDGE (6 Loop Types + 5 States + Gate Drive + RS1..RS4 Kelvin)
// ============================================================================
function findHalfBridgeMosfetPair(comps) {
  for (const q1 of comps.mosfets) {
    for (const q2 of comps.mosfets) {
      if (q1 === q2) continue;
      // High-side Q1.S === Low-side Q2.D === SW node, and Q1.D !== Q2.S
      if (q1.s.net && q1.s.net === q2.d.net && q1.d.net && q1.d.net !== q2.s.net) {
        return { q1, q2, swNet: q1.s.net, vbusNet: q1.d.net, q2SrcNet: q2.s.net };
      }
    }
  }
  return null;
}

function findParallelShunts(comps, netA, netB) {
  if (!netA || !netB || netA === netB) return [];
  return comps.resistors
    .filter((r) => (r.p1.net === netA && r.p2.net === netB) || (r.p1.net === netB && r.p2.net === netA))
    .sort((a, b) => a.ref.localeCompare(b.ref));
}

function analyzeHalfBridgeLoops(geometryModel, pinCtx, comps, options = {}) {
  const pair = findHalfBridgeMosfetPair(comps);
  if (!pair) {
    return {
      status: 'UNKNOWN',
      topology: 'halfbridge',
      topologyVariant: 'UNIDENTIFIED',
      verifiedSwitchNet: null,
      loops: [],
      gateDrive: { status: 'UNKNOWN', reason: 'HALF_BRIDGE_MOSFET_PAIR_UNIDENTIFIED', segments: {}, subLoops: {}, symmetry: {} },
      currentSense: { status: 'UNKNOWN', reason: 'HALF_BRIDGE_MOSFET_PAIR_UNIDENTIFIED' },
      missingEvidence: ['未能通过真实器件引脚定义（G/D/S）与 PAD_NET 确认半桥上下管（Q1.S == Q2.D）'],
    };
  }

  const { q1, q2, swNet, vbusNet, q2SrcNet } = pair;
  const missing = [];
  const loops = [];

  // Determine PGND & parallel shunts strictly from PAD_NET (never assume shunts exist without net evidence!)
  let pgndNet = GROUND_NETS.has((q2SrcNet || '').toUpperCase()) ? q2SrcNet : null;
  let shunts = [];
  if (!pgndNet) {
    // Check if resistors bridge q2SrcNet <-> a ground net (e.g. Q2_S <-> PGND via RS1..RS4)
    for (const gCand of ['PGND', 'GND']) {
      const found = findParallelShunts(comps, q2SrcNet, gCand);
      if (found.length > 0) {
        pgndNet = gCand;
        shunts = found;
        break;
      }
    }
  }
  if (!pgndNet) {
    missing.push(`无法确认低边源极 ${q2SrcNet} 到功率地（PGND/GND）的连接关系`);
  }

  const busCap = pgndNet ? nearestCapBetweenNets(comps.caps, vbusNet, pgndNet, q1.d) : null;
  if (!busCap) missing.push(`未找到跨接母线 ${vbusNet} 与 ${pgndNet || 'PGND'} 的直流母线去耦电容`);

  // Find external phase output connector pad on SW net (if any)
  const swLoadPad = geometryModel.pads.find(
    (p) => p.net === swNet && p.ref !== q1.ref && p.ref !== q2.ref && /^J\d/i.test(p.ref)
  ) || null;

  const q1ChanEdge = createComponentInternalEdge({
    ref: q1.ref, category: 'mosfet_n', fromPin: q1.d.num, fromPinFunction: 'D', toPin: q1.s.num, toPinFunction: 'S',
    conductionModel: 'MOSFET_CHANNEL_DS', enabledOperatingStates: ['Q1_ON_ILOAD_POS', 'DC_BUS_COMMUTATION'],
    evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(q1.d, q1.s),
  });
  const q1DiodeEdge = createComponentInternalEdge({
    ref: q1.ref, category: 'mosfet_n', fromPin: q1.s.num, fromPinFunction: 'S', toPin: q1.d.num, toPinFunction: 'D',
    conductionModel: 'MOSFET_BODY_DIODE_SD', enabledOperatingStates: ['DEADTIME_ILOAD_NEG_BODY_DIODE'],
    evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(q1.s, q1.d),
  });
  const q2ChanEdge = createComponentInternalEdge({
    ref: q2.ref, category: 'mosfet_n', fromPin: q2.d.num, fromPinFunction: 'D', toPin: q2.s.num, toPinFunction: 'S',
    conductionModel: 'MOSFET_CHANNEL_DS', enabledOperatingStates: ['Q2_ON_ILOAD_NEG', 'DC_BUS_COMMUTATION'],
    evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(q2.d, q2.s),
  });
  const q2DiodeEdge = createComponentInternalEdge({
    ref: q2.ref, category: 'mosfet_n', fromPin: q2.s.num, fromPinFunction: 'S', toPin: q2.d.num, toPinFunction: 'D',
    conductionModel: 'MOSFET_BODY_DIODE_SD', enabledOperatingStates: ['DEADTIME_ILOAD_POS_BODY_DIODE'],
    evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(q2.s, q2.d),
  });

  // 1. DC_BUS_LOOP — strictly verified closed loop (Cin(+) -> Q1.D -> [Q1] -> Q1.S -> Q2.D -> [Q2] -> Q2.S -> [RS_rep?] -> PGND -> Cin(-) -> [Cin])
  if (busCap) {
    const cinEdge = createComponentInternalEdge({
      ref: busCap.ref, category: 'capacitor', fromPin: busCap.negPad.num, toPin: busCap.posPad.num,
      conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['DC_BUS_COMMUTATION'],
      evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(busCap.negPad, busCap.posPad),
    });
    const dcHops = [
      { kind: 'COPPER', from: `${busCap.ref}.${busCap.posPad.num}`, to: `${q1.ref}.${q1.d.num}` },
      { kind: 'INTERNAL', edge: q1ChanEdge, fromPad: q1.d, toPad: q1.s },
      { kind: 'COPPER', from: `${q1.ref}.${q1.s.num}`, to: `${q2.ref}.${q2.d.num}` },
      { kind: 'INTERNAL', edge: q2ChanEdge, fromPad: q2.d, toPad: q2.s },
    ];
    if (shunts.length > 0) {
      // Pick closest shunt to Q2.S for representative DC bus return closure; record all parallel shunts in limitations
      const repShunt = [...shunts].sort((a, b) => {
        const da = Math.hypot((a.p1.x + a.p2.x) / 2 - q2.s.x, (a.p1.y + a.p2.y) / 2 - q2.s.y);
        const db = Math.hypot((b.p1.x + b.p2.x) / 2 - q2.s.x, (b.p1.y + b.p2.y) / 2 - q2.s.y);
        return da - db;
      })[0];
      const rsSrc = repShunt.p1.net === q2SrcNet ? repShunt.p1 : repShunt.p2;
      const rsGnd = repShunt.p1.net === pgndNet ? repShunt.p1 : repShunt.p2;
      const rsEdge = createComponentInternalEdge({
        ref: repShunt.ref, category: 'shunt', fromPin: rsSrc.num, toPin: rsGnd.num,
        conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['DC_BUS_COMMUTATION'],
        evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(rsSrc, rsGnd),
      });
      dcHops.push(
        { kind: 'COPPER', from: `${q2.ref}.${q2.s.num}`, to: `${repShunt.ref}.${rsSrc.num}` },
        { kind: 'INTERNAL', edge: rsEdge, fromPad: rsSrc, toPad: rsGnd },
        { kind: 'COPPER', from: `${repShunt.ref}.${rsGnd.num}`, to: `${busCap.ref}.${busCap.negPad.num}` },
        { kind: 'INTERNAL', edge: cinEdge, fromPad: busCap.negPad, toPad: busCap.posPad }
      );
    } else {
      dcHops.push(
        { kind: 'COPPER', from: `${q2.ref}.${q2.s.num}`, to: `${busCap.ref}.${busCap.negPad.num}` },
        { kind: 'INTERNAL', edge: cinEdge, fromPad: busCap.negPad, toPad: busCap.posPad }
      );
    }
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'HB_DC_BUS_COMMUTATION_LOOP',
      loopType: 'DC_BUS_LOOP',
      topologyVariant: 'HALF_BRIDGE_EXT_MOSFET',
      operatingState: 'DC_BUS_HF_DECOUPLING_COMMUTATION',
      currentDirection: 'CIN_VBUS_Q1_SW_Q2_SHUNT_PGND_CIN',
      expectedClosed: true,
      hops: dcHops,
      limitations: shunts.length > 1
        ? [`直流母线回流经 ${shunts.length} 颗并联采样电阻 (${shunts.map((s) => s.ref).join('/')}) 分流，此处以最近支路闭合估算几何轮廓`]
        : [],
    }));
  }

  // 2. HIGH_SIDE_COMMUTATION_LOOP — State: Q1_ON, I_load > 0 (unidirectional supply path -> isClosedLoop=false, area=null!)
  if (busCap) {
    const hsHops = [
      { kind: 'COPPER', from: `${busCap.ref}.${busCap.posPad.num}`, to: `${q1.ref}.${q1.d.num}` },
      { kind: 'INTERNAL', edge: q1ChanEdge, fromPad: q1.d, toPad: q1.s },
    ];
    if (swLoadPad) {
      hsHops.push({ kind: 'COPPER', from: `${q1.ref}.${q1.s.num}`, to: `${swLoadPad.ref}.${swLoadPad.num}` });
    }
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'HB_HS_Q1_ON_ILOAD_POS',
      loopType: 'HIGH_SIDE_COMMUTATION_LOOP',
      topologyVariant: 'HALF_BRIDGE_EXT_MOSFET',
      operatingState: 'Q1_ON_ILOAD_POS',
      currentDirection: 'POSITIVE_TO_LOAD',
      expectedClosed: false,
      hops: hsHops,
    }));
  }

  // 3. LOW_SIDE_COMMUTATION_LOOP — State: Q2_ON, I_load < 0 (unidirectional return path -> isClosedLoop=false, area=null!)
  {
    const lsHops = [];
    if (swLoadPad) {
      lsHops.push({ kind: 'COPPER', from: `${swLoadPad.ref}.${swLoadPad.num}`, to: `${q2.ref}.${q2.d.num}` });
    }
    lsHops.push({ kind: 'INTERNAL', edge: q2ChanEdge, fromPad: q2.d, toPad: q2.s });
    if (busCap) {
      if (shunts.length > 0) {
        const rep = shunts[0];
        const rsSrc = rep.p1.net === q2SrcNet ? rep.p1 : rep.p2;
        const rsGnd = rep.p1.net === pgndNet ? rep.p1 : rep.p2;
        const rsEdge = createComponentInternalEdge({
          ref: rep.ref, category: 'shunt', fromPin: rsSrc.num, toPin: rsGnd.num,
          conductionModel: 'PASSIVE_TWO_TERMINAL', enabledOperatingStates: ['Q2_ON_ILOAD_NEG'],
          evidenceType: 'MODEL_ASSUMPTION', packageSpanMil: padSpanMil(rsSrc, rsGnd),
        });
        lsHops.push(
          { kind: 'COPPER', from: `${q2.ref}.${q2.s.num}`, to: `${rep.ref}.${rsSrc.num}` },
          { kind: 'INTERNAL', edge: rsEdge, fromPad: rsSrc, toPad: rsGnd },
          { kind: 'COPPER', from: `${rep.ref}.${rsGnd.num}`, to: `${busCap.ref}.${busCap.negPad.num}` }
        );
      } else {
        lsHops.push({ kind: 'COPPER', from: `${q2.ref}.${q2.s.num}`, to: `${busCap.ref}.${busCap.negPad.num}` });
      }
    }
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'HB_LS_Q2_ON_ILOAD_NEG',
      loopType: 'LOW_SIDE_COMMUTATION_LOOP',
      topologyVariant: 'HALF_BRIDGE_EXT_MOSFET',
      operatingState: 'Q2_ON_ILOAD_NEG',
      currentDirection: 'NEGATIVE_FROM_LOAD',
      expectedClosed: false,
      hops: lsHops,
    }));
  }

  // 4. FREEWHEEL_LOOP — Dead-time Body Diode States (Positive I_load via Q2 body diode; Negative I_load via Q1 body diode)
  {
    const fwPosHops = [{ kind: 'INTERNAL', edge: q2DiodeEdge, fromPad: q2.s, toPad: q2.d }];
    if (swLoadPad) fwPosHops.push({ kind: 'COPPER', from: `${q2.ref}.${q2.d.num}`, to: `${swLoadPad.ref}.${swLoadPad.num}` });
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'HB_DEADTIME_FW_POS',
      loopType: 'FREEWHEEL_LOOP',
      topologyVariant: 'HALF_BRIDGE_EXT_MOSFET',
      operatingState: 'DEADTIME_ILOAD_POS_BODY_DIODE',
      currentDirection: 'POSITIVE_TO_LOAD_VIA_Q2_BODY_DIODE',
      expectedClosed: false,
      hops: fwPosHops,
    }));

    const fwNegHops = [];
    if (swLoadPad) fwNegHops.push({ kind: 'COPPER', from: `${swLoadPad.ref}.${swLoadPad.num}`, to: `${q1.ref}.${q1.s.num}` });
    fwNegHops.push({ kind: 'INTERNAL', edge: q1DiodeEdge, fromPad: q1.s, toPad: q1.d });
    if (busCap) fwNegHops.push({ kind: 'COPPER', from: `${q1.ref}.${q1.d.num}`, to: `${busCap.ref}.${busCap.posPad.num}` });
    loops.push(evaluateCandidateLoop(geometryModel, pinCtx, {
      loopId: 'HB_DEADTIME_FW_NEG',
      loopType: 'FREEWHEEL_LOOP',
      topologyVariant: 'HALF_BRIDGE_EXT_MOSFET',
      operatingState: 'DEADTIME_ILOAD_NEG_BODY_DIODE',
      currentDirection: 'NEGATIVE_FROM_LOAD_VIA_Q1_BODY_DIODE',
      expectedClosed: false,
      hops: fwNegHops,
    }));
  }

  // 5. GATE_DRIVE_SEGMENTS + 4 Complete Sub-Loops per Side + 6-Category Symmetry
  const gateDrive = analyzeHalfBridgeGateDrive(geometryModel, pinCtx, comps, { q1, q2, swNet, pgndNet, q2SrcNet, shunts }, options);

  // 6. CURRENT_SENSE_RETURN (Parallel Shunt Verification + Branch Symmetry + Kelvin 4-Wire Check)
  const currentSense = auditCurrentSense(geometryModel, pinCtx, comps, { q2, q2SrcNet, pgndNet, swNet, shunts, busCap }, options);

  const anyBrokenLoop = loops.some((l) => !l.loopClosureEvidence.allHopsVerified);
  const status = anyBrokenLoop ? 'CRITICAL' : (missing.length ? 'UNKNOWN' : 'PASS');

  return {
    status,
    topology: 'halfbridge',
    topologyVariant: 'HALF_BRIDGE_EXT_MOSFET',
    verifiedSwitchNet: swNet,
    busCapacitorRef: busCap?.ref || null,
    shuntRefs: shunts.map((s) => s.ref),
    loops,
    gateDrive,
    currentSense,
    missingEvidence: missing,
  };
}

/**
 * Audit a single side (HS or LS) of Half-Bridge Gate Drive:
 *  - 4 GATE_DRIVE_SEGMENTS (DRV_TO_RG, RG_TO_GATE, GS_LOCAL, REF_TO_SOURCE)
 *  - 4 complete sub-loops (gateChargingPath, gateDischargingPath, driverReturnPath, localGateSourceLoop)
 *  - Detects single Rg, split Ron/Roff, parallel fast-off diode, gate-source pull-down Rgs,
 *    and whether LS driver reference returns through high-current shunts!
 */
function auditOneGateSide(geometryModel, pinCtx, comps, {
  side, drv, drvOutPad, drvRefPad, mos, shunts = [], starBridgeRefs = [],
}) {
  const prefix = side === 'HS' ? 'HS' : 'LS';
  const drvNet = drvOutPad?.net || null;
  const gateNet = mos.g.net;
  const srcNet = mos.s.net;
  const refNet = drvRefPad?.net || null;

  // Discover series gate resistor(s) bridging drvNet <-> gateNet
  const gateResistors = drvNet && gateNet && drvNet !== gateNet
    ? comps.resistors.filter((r) => (r.p1.net === drvNet && r.p2.net === gateNet) || (r.p1.net === gateNet && r.p2.net === drvNet))
    : [];
  // Discover parallel fast-turn-off diode (K=drvNet, A=gateNet -> conducts Q.G -> DRV on turn-off)
  const fastOffDiodes = drvNet && gateNet && drvNet !== gateNet
    ? comps.diodes.filter((d) => d.k.net === drvNet && d.a.net === gateNet)
    : [];
  // Discover gate-source pull-down resistor R_gs bridging gateNet <-> srcNet
  const rgsResistors = gateNet && srcNet && gateNet !== srcNet
    ? comps.resistors.filter((r) => (r.p1.net === gateNet && r.p2.net === srcNet) || (r.p1.net === srcNet && r.p2.net === gateNet))
    : [];

  // Detect split R_on / R_off topology (a resistor in series with a diode between drvNet and gateNet)
  const splitOffDiodes = drvNet && gateNet
    ? comps.diodes.filter((d) => (d.k.net === drvNet && d.a.net !== gateNet) || (d.a.net === gateNet && d.k.net !== drvNet))
    : [];
  let driveNetworkTopology = 'DIRECT_OR_UNKNOWN';
  if (gateResistors.length >= 1 && fastOffDiodes.length >= 1) driveNetworkTopology = 'RG_WITH_PARALLEL_FAST_OFF_DIODE';
  else if (splitOffDiodes.length >= 1 && gateResistors.length >= 1) driveNetworkTopology = 'SPLIT_RON_ROFF';
  else if (gateResistors.length === 1) driveNetworkTopology = 'SINGLE_RG';
  else if (gateResistors.length > 1) driveNetworkTopology = 'MULTI_RG';
  else if (drvNet && drvNet === gateNet) driveNetworkTopology = 'DIRECT_NO_RG';

  const primaryRg = gateResistors[0] || null;
  const rgDrvPad = primaryRg ? (primaryRg.p1.net === drvNet ? primaryRg.p1 : primaryRg.p2) : null;
  const rgGatePad = primaryRg ? (primaryRg.p1.net === gateNet ? primaryRg.p1 : primaryRg.p2) : null;
  const primaryDoff = fastOffDiodes[0] || null;
  const primaryRgs = rgsResistors[0] || null;

  const traceSeg = (from, to, extraOpts = {}) => {
    if (!from || !to) return { status: 'UNKNOWN', lengthMil: null, viaCount: null, layerTransitionCount: null, path: null };
    const hopRefs = Array.isArray(extraOpts.allowComponentHops) && extraOpts.allowComponentHops.length > 0
      ? extraOpts.allowComponentHops
      : null;
    const tr = traceNetPath(geometryModel, from, to, {
      pinAliasMap: pinCtx.pinAliasMap,
      maxCandidates: 3,
      maxPassiveHops: hopRefs ? Math.min(3, hopRefs.length) : 0,
      ...(hopRefs ? { passiveRefPattern: new RegExp(`^(${hopRefs.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`) } : {}),
    });
    if (tr.status !== 'TRACED' || !tr.candidatePaths.length) {
      return { status: tr.status, lengthMil: null, viaCount: null, layerTransitionCount: null, path: null, candidateCount: 0 };
    }
    const p = tr.candidatePaths[0];
    return {
      status: 'TRACED',
      lengthMil: p.pcbCopperLengthMil,
      viaCount: p.viaCount || 0,
      layerTransitionCount: (p.layerTransitions || []).length,
      layersUsed: p.copperLayers || [],
      minWidthMil: p.minTraceWidthMil ?? null,
      netsTraversed: p.traversedNets || [],
      componentsHopped: (p.componentHops || []).map((h) => h.ref),
      candidateCount: tr.candidatePaths.length,
      path: p,
    };
  };

  // 4 GATE_DRIVE_SEGMENTS (connection audit segments, NOT called "complete loops"!)
  const segDrvToRg = primaryRg && drvOutPad
    ? traceSeg(`${drv.ref}.${drvOutPad.num}`, `${primaryRg.ref}.${rgDrvPad.num}`)
    : { status: primaryRg ? 'UNKNOWN' : 'N/A', lengthMil: null, viaCount: null, layerTransitionCount: null, reason: primaryRg ? 'MISSING_DRV_PIN' : 'NO_SERIES_RG' };

  const segRgToGate = primaryRg
    ? traceSeg(`${primaryRg.ref}.${rgGatePad.num}`, `${mos.ref}.${mos.g.num}`)
    : (drvOutPad ? traceSeg(`${drv.ref}.${drvOutPad.num}`, `${mos.ref}.${mos.g.num}`) : { status: 'UNKNOWN', lengthMil: null, viaCount: null, layerTransitionCount: null });

  // Local G-S path: via R_gs if present, else pad-to-pad geometric proximity (never pretends copper connection across G-S!)
  let segGsLocal;
  if (primaryRgs) {
    const rgsG = primaryRgs.p1.net === gateNet ? primaryRgs.p1 : primaryRgs.p2;
    const rgsS = primaryRgs.p1.net === srcNet ? primaryRgs.p1 : primaryRgs.p2;
    const trG = traceSeg(`${mos.ref}.${mos.g.num}`, `${primaryRgs.ref}.${rgsG.num}`);
    const trS = traceSeg(`${primaryRgs.ref}.${rgsS.num}`, `${mos.ref}.${mos.s.num}`);
    const ok = trG.status === 'TRACED' && trS.status === 'TRACED';
    segGsLocal = {
      status: ok ? 'TRACED' : 'UNKNOWN',
      viaRgsRef: primaryRgs.ref,
      lengthMil: ok ? Number((trG.lengthMil + trS.lengthMil).toFixed(2)) : null,
      viaCount: ok ? trG.viaCount + trS.viaCount : null,
      layerTransitionCount: ok ? trG.layerTransitionCount + trS.layerTransitionCount : null,
      evidenceType: 'DERIVED_BY_ALGORITHM',
    };
  } else {
    segGsLocal = {
      status: 'NO_RGS_POPULATED',
      viaRgsRef: null,
      lengthMil: null, // Never fabricate copper length when no Rgs copper path exists!
      packagePinSpanMil: padSpanMil(mos.g, mos.s),
      viaCount: 0,
      layerTransitionCount: 0,
      evidenceType: 'MODEL_ASSUMPTION',
    };
  }

  // Reference return segment: Driver VS/COM -> MOSFET Source (may traverse star bridge + shunts on LS!)
  let segRefToSource;
  let traversesHighCurrentShunt = false;
  let traversedShuntRefs = [];
  let traversedStarBridgeRefs = [];
  if (!drvRefPad) {
    segRefToSource = { status: 'UNKNOWN', lengthMil: null, viaCount: null, layerTransitionCount: null, reason: 'MISSING_DRV_REF_PIN' };
  } else if (refNet === srcNet) {
    segRefToSource = traceSeg(`${drv.ref}.${drvRefPad.num}`, `${mos.ref}.${mos.s.num}`);
  } else {
    // Allow hopping across star-ground bridge (e.g. R13) AND shunt resistors (RS1..RS4) to uncover real return detour!
    const hopRefs = [...new Set([...starBridgeRefs, ...shunts.map((s) => s.ref)])];
    segRefToSource = traceSeg(`${drv.ref}.${drvRefPad.num}`, `${mos.ref}.${mos.s.num}`, { allowComponentHops: hopRefs });
    if (segRefToSource.status === 'TRACED') {
      const hopped = segRefToSource.componentsHopped || [];
      traversedShuntRefs = hopped.filter((r) => shunts.some((s) => s.ref === r));
      traversedStarBridgeRefs = hopped.filter((r) => starBridgeRefs.includes(r));
      traversesHighCurrentShunt = traversedShuntRefs.length > 0;
    }
  }

  // 4 Complete Drive Sub-Loops per Side:
  // (a) Charging path: DRV -> Rg -> Q.G
  const chargingOk = segDrvToRg.status === 'TRACED' && segRgToGate.status === 'TRACED';
  const gateChargingPath = {
    pathRole: 'GATE_CHARGING_PATH',
    status: chargingOk ? 'TRACED' : (segRgToGate.status === 'TRACED' && !primaryRg ? 'TRACED' : 'UNKNOWN'),
    viaComponents: primaryRg ? [primaryRg.ref] : [],
    pcbCopperLengthMil: chargingOk
      ? Number((segDrvToRg.lengthMil + segRgToGate.lengthMil).toFixed(2))
      : (!primaryRg && segRgToGate.status === 'TRACED' ? segRgToGate.lengthMil : null),
    viaCount: chargingOk ? segDrvToRg.viaCount + segRgToGate.viaCount : (!primaryRg ? segRgToGate.viaCount : null),
    layerTransitionCount: chargingOk
      ? segDrvToRg.layerTransitionCount + segRgToGate.layerTransitionCount
      : (!primaryRg ? segRgToGate.layerTransitionCount : null),
  };

  // (b) Discharging path: Q.G -> D_off (if present) or R_off/R_g -> DRV
  let gateDischargingPath;
  if (primaryDoff && drvOutPad) {
    const trA = traceSeg(`${mos.ref}.${mos.g.num}`, `${primaryDoff.ref}.${primaryDoff.a.num}`);
    const trK = traceSeg(`${primaryDoff.ref}.${primaryDoff.k.num}`, `${drv.ref}.${drvOutPad.num}`);
    const ok = trA.status === 'TRACED' && trK.status === 'TRACED';
    gateDischargingPath = {
      pathRole: 'GATE_DISCHARGING_PATH',
      mechanism: 'FAST_OFF_DIODE_BYPASS',
      status: ok ? 'TRACED' : 'UNKNOWN',
      viaComponents: [primaryDoff.ref],
      pcbCopperLengthMil: ok ? Number((trA.lengthMil + trK.lengthMil).toFixed(2)) : null,
      viaCount: ok ? trA.viaCount + trK.viaCount : null,
      layerTransitionCount: ok ? trA.layerTransitionCount + trK.layerTransitionCount : null,
    };
  } else {
    gateDischargingPath = {
      pathRole: 'GATE_DISCHARGING_PATH',
      mechanism: primaryRg ? 'SHARED_SINGLE_RG' : 'DIRECT_NO_RG',
      status: gateChargingPath.status,
      viaComponents: gateChargingPath.viaComponents,
      pcbCopperLengthMil: gateChargingPath.pcbCopperLengthMil,
      viaCount: gateChargingPath.viaCount,
      layerTransitionCount: gateChargingPath.layerTransitionCount,
    };
  }

  // (c) Driver Return Path: Q.S -> DRV.REF
  const driverReturnPath = {
    pathRole: 'DRIVER_RETURN_PATH',
    status: segRefToSource.status,
    pcbCopperLengthMil: segRefToSource.lengthMil,
    viaCount: segRefToSource.viaCount,
    layerTransitionCount: segRefToSource.layerTransitionCount,
    traversesHighCurrentShunt,
    traversedShuntRefs,
    traversedStarBridgeRefs,
    shuntContaminationRisk: traversesHighCurrentShunt
      ? 'WARNING_LOW_SIDE_RETURN_THROUGH_HIGH_CURRENT_SHUNT'
      : 'NONE_DETECTED',
  };

  // (d) Complete Closed Drive Loop (Charging + Cgs internal assumption + Driver Return + Driver IC internal assumption)
  const fullClosedOk = gateChargingPath.status === 'TRACED' && driverReturnPath.status === 'TRACED';
  const localGateSourceLoop = {
    pathRole: 'LOCAL_GATE_SOURCE_LOOP',
    rgsRef: primaryRgs?.ref || null,
    rgsLoopLengthMil: segGsLocal.lengthMil,
    fullDriveLoopClosed: fullClosedOk,
    fullDriveLoopCopperLengthMil: fullClosedOk
      ? Number((gateChargingPath.pcbCopperLengthMil + driverReturnPath.pcbCopperLengthMil).toFixed(2))
      : null,
    usesDriverAndCgsModelAssumption: true,
    evidenceType: fullClosedOk ? 'MODEL_ASSUMPTION' : 'UNVERIFIED_LIMITATION',
  };

  return {
    side,
    driverRef: drv.ref,
    mosfetRef: mos.ref,
    driveNetworkTopology,
    gateResistorRefs: gateResistors.map((r) => r.ref),
    fastOffDiodeRefs: fastOffDiodes.map((d) => d.ref),
    rgsResistorRefs: rgsResistors.map((r) => r.ref),
    segments: {
      [`${prefix}_DRV_TO_RG`]: segDrvToRg,
      [`${prefix}_RG_TO_GATE`]: segRgToGate,
      [`${prefix}_GS_LOCAL`]: segGsLocal,
      [`${prefix}_REF_TO_SOURCE`]: segRefToSource,
    },
    subLoops: {
      gateChargingPath,
      gateDischargingPath,
      driverReturnPath,
      localGateSourceLoop,
    },
  };
}

function compareMetricSymmetry(hsVal, lsVal, warnPct) {
  if (hsVal == null || lsVal == null) {
    return { status: 'UNKNOWN', hs: hsVal, ls: lsVal, asymmetryPct: null, reason: 'MISSING_ONE_OR_BOTH_SIDES' };
  }
  const denom = Math.max(Math.abs(hsVal), Math.abs(lsVal));
  const diff = Math.abs(hsVal - lsVal);
  const pct = denom === 0 ? 0 : Number(((diff / denom) * 100).toFixed(1));
  return {
    status: pct > warnPct ? 'WARNING' : 'PASS',
    hs: hsVal,
    ls: lsVal,
    diff: Number(diff.toFixed(2)),
    asymmetryPct: pct,
  };
}

function analyzeHalfBridgeGateDrive(geometryModel, pinCtx, comps, { q1, q2, shunts = [] }, options = {}) {
  const th = { ...DEFAULT_POWER_LOOP_THRESHOLDS, ...(options.thresholds || {}) };
  if (!comps.drivers.length) {
    return {
      status: 'UNKNOWN',
      reason: 'GATE_DRIVER_PIN_DEFINITION_MISSING',
      gateDriveSegments: {},
      subLoops: {},
      symmetryByCategory: {},
      limitations: ['缺少栅极驱动芯片引脚定义（HO/LO/VS/COM），无法验证栅极驱动回路'],
    };
  }
  const drv = comps.drivers[0];
  // Identify star-ground bridge resistors connecting two distinct ground domains (e.g. R13 between GND & PGND)
  const starBridgeRefs = comps.resistors
    .filter((r) => r.p1.net && r.p2.net && r.p1.net !== r.p2.net &&
      GROUND_NETS.has(r.p1.net.toUpperCase()) && GROUND_NETS.has(r.p2.net.toUpperCase()))
    .map((r) => r.ref);

  const hs = auditOneGateSide(geometryModel, pinCtx, comps, {
    side: 'HS', drv, drvOutPad: drv.ho, drvRefPad: drv.vs, mos: q1, shunts, starBridgeRefs,
  });
  const ls = auditOneGateSide(geometryModel, pinCtx, comps, {
    side: 'LS', drv, drvOutPad: drv.lo, drvRefPad: drv.com, mos: q2, shunts, starBridgeRefs,
  });

  const gateDriveSegments = { ...hs.segments, ...ls.segments };

  // 6-category separate symmetry (NEVER sums all lengths together; missing side -> UNKNOWN, NEVER 0!)
  const hsViaTotal = [hs.segments.HS_DRV_TO_RG.viaCount, hs.segments.HS_RG_TO_GATE.viaCount, hs.segments.HS_REF_TO_SOURCE.viaCount]
    .every((v) => v != null)
    ? hs.segments.HS_DRV_TO_RG.viaCount + hs.segments.HS_RG_TO_GATE.viaCount + hs.segments.HS_REF_TO_SOURCE.viaCount
    : null;
  const lsViaTotal = [ls.segments.LS_DRV_TO_RG.viaCount, ls.segments.LS_RG_TO_GATE.viaCount, ls.segments.LS_REF_TO_SOURCE.viaCount]
    .every((v) => v != null)
    ? ls.segments.LS_DRV_TO_RG.viaCount + ls.segments.LS_RG_TO_GATE.viaCount + ls.segments.LS_REF_TO_SOURCE.viaCount
    : null;
  const hsTransTotal = [hs.segments.HS_DRV_TO_RG.layerTransitionCount, hs.segments.HS_RG_TO_GATE.layerTransitionCount, hs.segments.HS_REF_TO_SOURCE.layerTransitionCount]
    .every((v) => v != null)
    ? hs.segments.HS_DRV_TO_RG.layerTransitionCount + hs.segments.HS_RG_TO_GATE.layerTransitionCount + hs.segments.HS_REF_TO_SOURCE.layerTransitionCount
    : null;
  const lsTransTotal = [ls.segments.LS_DRV_TO_RG.layerTransitionCount, ls.segments.LS_RG_TO_GATE.layerTransitionCount, ls.segments.LS_REF_TO_SOURCE.layerTransitionCount]
    .every((v) => v != null)
    ? ls.segments.LS_DRV_TO_RG.layerTransitionCount + ls.segments.LS_RG_TO_GATE.layerTransitionCount + ls.segments.LS_REF_TO_SOURCE.layerTransitionCount
    : null;

  const symmetryByCategory = {
    drvToRgLengthMil: compareMetricSymmetry(hs.segments.HS_DRV_TO_RG.lengthMil, ls.segments.LS_DRV_TO_RG.lengthMil, th.gateAsymmetryWarnPct),
    rgToGateLengthMil: compareMetricSymmetry(hs.segments.HS_RG_TO_GATE.lengthMil, ls.segments.LS_RG_TO_GATE.lengthMil, th.gateAsymmetryWarnPct),
    gsLocalLengthMil: compareMetricSymmetry(hs.segments.HS_GS_LOCAL.lengthMil, ls.segments.LS_GS_LOCAL.lengthMil, th.gateAsymmetryWarnPct),
    refToSourceLengthMil: compareMetricSymmetry(hs.segments.HS_REF_TO_SOURCE.lengthMil, ls.segments.LS_REF_TO_SOURCE.lengthMil, th.gateAsymmetryWarnPct),
    viaCount: compareMetricSymmetry(hsViaTotal, lsViaTotal, 50),
    layerTransitionCount: compareMetricSymmetry(hsTransTotal, lsTransTotal, 50),
  };

  const warnings = [];
  if (ls.subLoops.driverReturnPath.traversesHighCurrentShunt) {
    warnings.push(`低边驱动参考回流 (${drv.ref}.${drv.com?.num} -> ${q2.ref}.S) 经由大电流采样电阻 (${ls.subLoops.driverReturnPath.traversedShuntRefs.join('/')})，存在共源电感与采样压降耦合风险`);
  }
  if (hs.subLoops.gateChargingPath.pcbCopperLengthMil != null && hs.subLoops.gateChargingPath.pcbCopperLengthMil > th.gateTotalWarnMil) {
    warnings.push(`高边栅极充电路径 (${hs.subLoops.gateChargingPath.pcbCopperLengthMil} mil) 超出经验预警值 ${th.gateTotalWarnMil} mil`);
  }
  if (ls.subLoops.gateChargingPath.pcbCopperLengthMil != null && ls.subLoops.gateChargingPath.pcbCopperLengthMil > th.gateTotalWarnMil) {
    warnings.push(`低边栅极充电路径 (${ls.subLoops.gateChargingPath.pcbCopperLengthMil} mil) 超出经验预警值 ${th.gateTotalWarnMil} mil`);
  }
  for (const [k, sym] of Object.entries(symmetryByCategory)) {
    if (sym.status === 'WARNING') {
      warnings.push(`上下桥臂分项对称性超预警 (${k}: HS=${sym.hs} vs LS=${sym.ls}, 偏差=${sym.asymmetryPct}% > ${th.gateAsymmetryWarnPct}%)`);
    }
  }

  const anyNotConnected = [hs.subLoops.gateChargingPath, ls.subLoops.gateChargingPath].some((p) => p.status === 'NOT_CONNECTED');
  const anyUnknown = !drv.ho || !drv.lo || !drv.vs || !drv.com ||
    [hs.subLoops.gateChargingPath, ls.subLoops.gateChargingPath, hs.subLoops.driverReturnPath, ls.subLoops.driverReturnPath]
      .some((p) => p.status === 'UNKNOWN');

  const status = anyNotConnected ? 'CRITICAL' : anyUnknown ? 'UNKNOWN' : (warnings.length ? 'WARNING' : 'PASS');

  return {
    status,
    driverRef: drv.ref,
    highSide: hs,
    lowSide: ls,
    gateDriveSegments,
    symmetryByCategory,
    warnings,
    thresholdNote: `gateTotalWarnMil=${th.gateTotalWarnMil}mil、gateAsymmetryWarnPct=${th.gateAsymmetryWarnPct}% 均为可配置经验初始预警值，非通用合格标准；缺少驱动/MOSFET 开关参数时仅作几何评价`,
    limitations: [
      STATIC_GEOMETRY_DISCLAIMER,
      '缺少器件开关参数（Qg/Rds_on/L_pkg/驱动拉灌电流）时，仅作 PCB 几何评价，不给出开关性能合格结论',
    ],
  };
}

/**
 * Current-Sense Shunt Parallel Verification, Branch Symmetry & Kelvin 4-Wire Check.
 */
function auditCurrentSense(geometryModel, pinCtx, comps, { q2, q2SrcNet, pgndNet, swNet, shunts = [], busCap = null }, options = {}) {
  const th = { ...DEFAULT_POWER_LOOP_THRESHOLDS, ...(options.thresholds || {}) };
  if (!shunts.length) {
    // Check if there are RS* resistors in BOM that are NOT actually wired in parallel!
    const rsAll = comps.resistors.filter((r) => /^RS\d/i.test(r.ref));
    if (rsAll.length > 0) {
      return {
        status: 'WARNING',
        parallelVerified: false,
        shuntRefs: rsAll.map((r) => r.ref),
        parallelCount: 0,
        reason: 'RS_RESISTORS_NOT_PARALLEL_ON_PAD_NET',
        detail: `检出 ${rsAll.length} 颗 RS* 电阻，但 PAD_NET 证实其并非跨接同一对 (${q2SrcNet}, ${pgndNet}) 网络（禁止仅凭 BOM 数量推断并联）`,
        kelvinCheck: { status: 'UNKNOWN', classification: 'UNVERIFIED' },
      };
    }
    return {
      status: 'N/A',
      parallelVerified: false,
      shuntRefs: [],
      parallelCount: 0,
      reason: 'NO_LOW_SIDE_SHUNT_PRESENT',
      kelvinCheck: { status: 'N/A', classification: 'NOT_APPLICABLE' },
    };
  }

  // Verify branch copper path symmetry from Q2.S to each parallel shunt & from each shunt to busCap PGND
  const branches = shunts.map((rs) => {
    const srcPad = rs.p1.net === q2SrcNet ? rs.p1 : rs.p2;
    const gndPad = rs.p1.net === pgndNet ? rs.p1 : rs.p2;
    const trIn = traceNetPath(geometryModel, `${q2.ref}.${q2.s.num}`, `${rs.ref}.${srcPad.num}`, { pinAliasMap: pinCtx.pinAliasMap, maxCandidates: 1, maxPassiveHops: 0 });
    const trOut = busCap
      ? traceNetPath(geometryModel, `${rs.ref}.${gndPad.num}`, `${busCap.ref}.${busCap.negPad.num}`, { pinAliasMap: pinCtx.pinAliasMap, maxCandidates: 1, maxPassiveHops: 0 })
      : null;
    const inLen = trIn.status === 'TRACED' ? trIn.candidatePaths[0].pcbCopperLengthMil : null;
    const outLen = trOut?.status === 'TRACED' ? trOut.candidatePaths[0].pcbCopperLengthMil : null;
    return {
      ref: rs.ref,
      nets: [srcPad.net, gndPad.net],
      q2ToShuntLengthMil: inLen,
      shuntToBusCapLengthMil: outLen,
      totalBranchLengthMil: inLen != null && outLen != null ? Number((inLen + outLen).toFixed(2)) : inLen,
    };
  });

  const validLens = branches.map((b) => b.totalBranchLengthMil).filter((v) => v != null);
  let branchSpreadPct = null;
  if (validLens.length >= 2) {
    const maxL = Math.max(...validLens), minL = Math.min(...validLens);
    branchSpreadPct = maxL > 0 ? Number((((maxL - minL) / maxL) * 100).toFixed(1)) : 0;
  }

  // Kelvin 4-Wire Tap Check:
  // Look for sense resistors/traces tapping q2SrcNet into an ISENSE/CS/SENSE net AND check whether a
  // dedicated Kelvin return net exists on the PGND side of the shunts (or 4-terminal shunt footprints).
  const isFourTerminalShunt = shunts.some((rs) => (comps.padsByRef.get(rs.ref) || []).length >= 4);
  const senseTapResistors = comps.resistors.filter(
    (r) => !shunts.includes(r) &&
      ((r.p1.net === q2SrcNet && /ISENSE|CS|SENSE/i.test(r.p2.net || '')) ||
       (r.p2.net === q2SrcNet && /ISENSE|CS|SENSE/i.test(r.p1.net || '')))
  );
  const senseReturnResistors = comps.resistors.filter(
    (r) => !shunts.includes(r) &&
      ((r.p1.net === pgndNet && /ISENSE_N|CS_N|SENSE_N|KELVIN/i.test(r.p2.net || '')) ||
       (r.p2.net === pgndNet && /ISENSE_N|CS_N|SENSE_N|KELVIN/i.test(r.p1.net || '')))
  );

  let kelvinClassification = 'NOT_FOUND';
  let kelvinStatus = 'WARNING';
  let kelvinDetail = '未发现独立 Kelvin 四线差分采样网络';
  if (isFourTerminalShunt) {
    kelvinClassification = 'KELVIN_4TERMINAL_SHUNT';
    kelvinStatus = 'PASS';
    kelvinDetail = '采用四端 Kelvin 封装采样电阻';
  } else if (senseTapResistors.length > 0 && senseReturnResistors.length > 0) {
    kelvinClassification = 'DIFFERENTIAL_KELVIN_TAP';
    kelvinStatus = 'PASS';
    kelvinDetail = `检出正负双端差分采样电阻 (${senseTapResistors[0].ref} / ${senseReturnResistors[0].ref})`;
  } else if (senseTapResistors.length > 0) {
    // Single-ended tap: check if tap resistor draws from shared power copper far from shunt pads
    const tapR = senseTapResistors[0];
    const tapPad = tapR.p1.net === q2SrcNet ? tapR.p1 : tapR.p2;
    const minDistToShuntPad = Math.min(
      ...shunts.map((rs) => {
        const sp = rs.p1.net === q2SrcNet ? rs.p1 : rs.p2;
        return Math.hypot(tapPad.x - sp.x, tapPad.y - sp.y);
      })
    );
    kelvinClassification = 'SINGLE_ENDED_SHARED_POWER_TAP';
    kelvinStatus = 'WARNING';
    kelvinDetail = `采样网络经 ${tapR.ref} 单端取自功率网络 ${q2SrcNet}（距最近采样电阻焊盘 ${minDistToShuntPad.toFixed(0)} mil），未采用差分 Kelvin 四线引出，大电流铜箔压降会引入采样误差`;
  }

  // Check proximity of sense net lines to switch node (SW)
  const senseLines = geometryModel.lines.filter((l) => /ISENSE|CS|SENSE/i.test(l.net || ''));
  const swLines = geometryModel.lines.filter((l) => l.net === swNet);
  let minSenseToSwMil = null;
  for (const sl of senseLines) {
    for (const swl of swLines) {
      const mx1 = (sl.x1 + sl.x2) / 2, my1 = (sl.y1 + sl.y2) / 2;
      const mx2 = (swl.x1 + swl.x2) / 2, my2 = (swl.y1 + swl.y2) / 2;
      const d = Math.hypot(mx1 - mx2, my1 - my2);
      if (minSenseToSwMil == null || d < minSenseToSwMil) minSenseToSwMil = d;
    }
  }

  const branchWarn = branchSpreadPct != null && branchSpreadPct > th.senseSymmetryWarnPct;
  const anyDisconnected = branches.some((b) => b.q2ToShuntLengthMil == null);
  const status = anyDisconnected ? 'CRITICAL' : (kelvinStatus === 'WARNING' || branchWarn ? 'WARNING' : 'PASS');

  return {
    status,
    parallelVerified: true,
    parallelCount: shunts.length,
    shuntRefs: shunts.map((s) => s.ref),
    sharedNetPair: [q2SrcNet, pgndNet],
    branches,
    branchSpreadPct,
    kelvinCheck: {
      status: kelvinStatus,
      classification: kelvinClassification,
      senseTapRefs: senseTapResistors.map((r) => r.ref),
      detail: kelvinDetail,
    },
    minSenseToSwCenterDistMil: minSenseToSwMil != null ? Number(minSenseToSwMil.toFixed(1)) : null,
  };
}

/**
 * Main Algorithm 5A Entry Point: Auto-dispatch Buck / Boost / Half-Bridge Power Loops, Gate Drive & Current Sense.
 */
function analyzePowerLoopsAndGateDrive(geometryModel, {
  topology = null,
  esch2Paths = [],
  pinDefinitions = null,
  thresholds = {},
} = {}) {
  const pinCtx = buildMergedPinContext(esch2Paths, pinDefinitions);
  const topo = String(topology || '').toLowerCase();

  if (pinCtx.source === 'MISSING') {
    return {
      status: 'UNKNOWN',
      topology: topo || 'unknown',
      pinDefinitionSource: 'MISSING',
      verifiedSwitchNet: null,
      loops: [],
      gateDrive: { status: 'UNKNOWN', reason: 'MISSING_SCHEMATIC_PIN_DEFINITIONS' },
      currentSense: { status: 'UNKNOWN', reason: 'MISSING_SCHEMATIC_PIN_DEFINITIONS' },
      missingEvidence: ['缺少 .esch2 原理图或显式器件引脚定义（pinDefinitions），严禁仅凭器件名/网名猜测功率回路'],
    };
  }

  const comps = discoverTopologyComponents(geometryModel, pinCtx);
  let res;
  if (topo === 'buck') {
    res = analyzeBuckLoops(geometryModel, pinCtx, comps);
  } else if (topo === 'boost') {
    res = analyzeBoostLoops(geometryModel, pinCtx, comps);
  } else if (topo === 'halfbridge' || topo === 'half-bridge' || topo === 'half_bridge') {
    res = analyzeHalfBridgeLoops(geometryModel, pinCtx, comps, { thresholds });
  } else {
    // Auto-detect only via confirmed schematic topology structure (Half-Bridge -> Buck -> Boost)
    const hbPair = findHalfBridgeMosfetPair(comps);
    if (hbPair) res = analyzeHalfBridgeLoops(geometryModel, pinCtx, comps, { thresholds });
    else {
      const bk = analyzeBuckLoops(geometryModel, pinCtx, comps);
      res = bk.status !== 'UNKNOWN' ? bk : analyzeBoostLoops(geometryModel, pinCtx, comps);
    }
  }

  return {
    ...res,
    pinDefinitionSource: pinCtx.source,
    pinContext: pinCtx,
    discoveredComponents: {
      mosfets: comps.mosfets.map((m) => m.ref),
      diodes: comps.diodes.map((d) => d.ref),
      drivers: comps.drivers.map((d) => d.ref),
      powerIcs: comps.powerIcs.map((p) => p.ref),
      inductors: comps.inductors.map((l) => l.ref),
      capacitorCount: comps.caps.length,
      resistorCount: comps.resistors.length,
    },
  };
}

module.exports = {
  DEFAULT_POWER_LOOP_THRESHOLDS,
  extractSchematicPinDefinitions,
  buildMergedPinContext,
  discoverTopologyComponents,
  analyzePowerLoopsAndGateDrive,
};
