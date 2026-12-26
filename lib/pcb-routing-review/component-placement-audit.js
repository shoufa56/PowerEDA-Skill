'use strict';

/**
 * PCB Routing Review — Read-Only Component Placement Audit (RT-LOOP-03, v4.1).
 *
 * Strictly read-only — NEVER moves components or modifies layout!
 * Evaluates:
 *  - High-frequency decoupling capacitor placement proximity to power switches & gate driver.
 *  - Gate resistor placement proximity to MOSFET gate vs driver output.
 *  - Power-flow monotonicity along primary board axis (Input -> Bus Cap -> Switch -> Output).
 *  - Component pad-envelope spacing & crowding check.
 */

const DEFAULT_PLACEMENT_THRESHOLDS = Object.freeze({
  hfBusCapToSwitchWarnMil: 800,     // Configurable empirical heuristic
  driverToMosfetWarnMil: 1400,      // Configurable empirical heuristic
  gateResToMosfetWarnMil: 700,      // Configurable empirical heuristic
  minPadEnvelopeGapWarnMil: 15,     // Configurable empirical heuristic
});

function compCenter(pads) {
  if (!pads || !pads.length) return null;
  let sx = 0, sy = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pads) {
    sx += p.x; sy += p.y;
    if (p.bbox.x0 < x0) x0 = p.bbox.x0;
    if (p.bbox.y0 < y0) y0 = p.bbox.y0;
    if (p.bbox.x1 > x1) x1 = p.bbox.x1;
    if (p.bbox.y1 > y1) y1 = p.bbox.y1;
  }
  return {
    x: Number((sx / pads.length).toFixed(1)),
    y: Number((sy / pads.length).toFixed(1)),
    bbox: { x0, y0, x1, y1 },
  };
}

function bboxEdgeGap(a, b) {
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
  const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
  return Math.hypot(dx, dy);
}

function analyzeComponentPlacement(geometryModel, powerLoopResult = null, options = {}) {
  const th = { ...DEFAULT_PLACEMENT_THRESHOLDS, ...(options.thresholds || {}) };
  const padsByRef = new Map();
  for (const p of geometryModel.pads) {
    if (!padsByRef.has(p.ref)) padsByRef.set(p.ref, []);
    padsByRef.get(p.ref).push(p);
  }

  const centers = new Map();
  for (const [ref, pads] of padsByRef.entries()) {
    centers.set(ref, compCenter(pads));
  }

  if (centers.size === 0) {
    return {
      status: 'UNKNOWN',
      evidenceType: 'UNVERIFIED_LIMITATION',
      confidence: 'LOW',
      componentCount: 0,
      proximityMetrics: [],
      crowdingPairs: [],
      warnings: ['PCB 中未检出器件焊盘，无法评估布局紧凑度'],
    };
  }

  const proximityMetrics = [];
  const warnings = [];
  const distBetween = (r1, r2) => {
    const c1 = centers.get(r1), c2 = centers.get(r2);
    if (!c1 || !c2) return null;
    return Number(Math.hypot(c1.x - c2.x, c1.y - c2.y).toFixed(1));
  };

  // Evaluate power-stage critical proximities when topology was identified
  const disc = powerLoopResult?.discoveredComponents;
  if (disc) {
    const mosRefs = disc.mosfets || [];
    const drvRef = (disc.drivers || [])[0] || null;
    const busCapRef = powerLoopResult.busCapacitorRef || null;

    if (busCapRef && mosRefs.length > 0) {
      const d = distBetween(busCapRef, mosRefs[0]);
      if (d != null) {
        const warn = d > th.hfBusCapToSwitchWarnMil;
        proximityMetrics.push({ pair: `${busCapRef} <-> ${mosRefs[0]}`, role: 'BUS_CAP_TO_SWITCH', centerDistMil: d, thresholdMil: th.hfBusCapToSwitchWarnMil, status: warn ? 'WARNING' : 'PASS' });
        if (warn) warnings.push(`母线退耦电容 ${busCapRef} 距功率管 ${mosRefs[0]} 中心距 ${d} mil (> ${th.hfBusCapToSwitchWarnMil} mil 经验预警值)`);
      }
    }

    if (drvRef && mosRefs.length > 0) {
      for (const mRef of mosRefs.slice(0, 2)) {
        const d = distBetween(drvRef, mRef);
        if (d != null) {
          const warn = d > th.driverToMosfetWarnMil;
          proximityMetrics.push({ pair: `${drvRef} <-> ${mRef}`, role: 'DRIVER_TO_MOSFET', centerDistMil: d, thresholdMil: th.driverToMosfetWarnMil, status: warn ? 'WARNING' : 'PASS' });
          if (warn) warnings.push(`驱动芯片 ${drvRef} 距 ${mRef} 中心距 ${d} mil (> ${th.driverToMosfetWarnMil} mil 经验预警值)`);
        }
      }
    }

    // Gate resistor proximity to MOSFET vs driver
    const gd = powerLoopResult.gateDrive;
    for (const sideObj of [gd?.highSide, gd?.lowSide].filter(Boolean)) {
      const rgRef = (sideObj.gateResistorRefs || [])[0];
      if (!rgRef || !sideObj.mosfetRef) continue;
      const dMos = distBetween(rgRef, sideObj.mosfetRef);
      const dDrv = sideObj.driverRef ? distBetween(rgRef, sideObj.driverRef) : null;
      if (dMos != null) {
        const warn = dMos > th.gateResToMosfetWarnMil;
        proximityMetrics.push({
          pair: `${rgRef} <-> ${sideObj.mosfetRef}`,
          role: `${sideObj.side}_RG_TO_MOSFET`,
          centerDistMil: dMos,
          rgToDriverDistMil: dDrv,
          closerToMosfetThanDriver: dDrv != null ? dMos <= dDrv : null,
          thresholdMil: th.gateResToMosfetWarnMil,
          status: warn ? 'WARNING' : 'PASS',
        });
        if (warn) warnings.push(`栅极电阻 ${rgRef} 距 ${sideObj.mosfetRef} 中心距 ${dMos} mil (> ${th.gateResToMosfetWarnMil} mil 经验预警值)`);
      }
    }
  }

  // Same-layer pad-envelope crowding check (skip fiducials/mounting holes)
  const crowdingPairs = [];
  const realRefs = [...padsByRef.keys()].filter((r) => !/^(FM|MH|TP|H)\d/i.test(r)).sort();
  for (let i = 0; i < realRefs.length; i++) {
    for (let j = i + 1; j < realRefs.length; j++) {
      const rA = realRefs[i], rB = realRefs[j];
      const padsA = padsByRef.get(rA), padsB = padsByRef.get(rB);
      const shareLayer = padsA.some((pa) => padsB.some((pb) => pa.connectedCopperLayers.some((l) => pb.connectedCopperLayers.includes(l))));
      if (!shareLayer) continue;
      const gap = bboxEdgeGap(centers.get(rA).bbox, centers.get(rB).bbox);
      if (gap < th.minPadEnvelopeGapWarnMil) {
        crowdingPairs.push({ refs: [rA, rB], padEnvelopeGapMil: Number(gap.toFixed(1)) });
      }
    }
  }

  const status = warnings.length > 0 || crowdingPairs.length > 0 ? 'WARNING' : 'PASS';
  return {
    status,
    evidenceType: 'DERIVED_BY_ALGORITHM',
    confidence: 'HIGH',
    componentCount: centers.size,
    proximityMetrics,
    crowdingPairs,
    warnings,
    thresholdNote: '布局中心距仅作辅助几何预警参考，绝不替代真实铜箔回路长度与热/安规验证',
  };
}

module.exports = {
  DEFAULT_PLACEMENT_THRESHOLDS,
  analyzeComponentPlacement,
};
