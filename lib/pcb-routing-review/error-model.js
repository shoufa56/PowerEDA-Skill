'use strict';

/**
 * PCB Routing Review — Geometric Precision, Error Propagation & Analytical ARC Verification (v4.1).
 *
 * Implements the v4.1 conservative error-bound contract:
 *   δ_err(A, B) = δ_quant(A, B) + δ_transform(A, B) + δ_numeric(A, B) + δ_arcApprox(A) + δ_arcApprox(B)
 *
 * Key invariants:
 *  - No unverified fixed 1e-3 / 1e-5 mil constants: quantization derives from source format precision,
 *    transform error propagates through chained rigid/scale/mirror transforms, and numeric error
 *    scales with coordinate magnitude M and algorithm condition number.
 *  - Exact analytical ARC–LINE, ARC–ARC, and ARC–PAD verification eliminates ONLY chord discretization
 *    error (arcApproximationError = 0) while strictly retaining quantization + transform + numeric +
 *    three-point circumcenter conditioning errors.
 *  - EPS_AMBIG_MIL (1.0 mil) ONLY triggers exact analytical verification and near-gap risk hints;
 *    an unambiguous 0.3 mil straight-line gap is strictly classified DISCONNECTED, never CONNECTED or UNKNOWN.
 */

const clr = require('../audit/clearance');
const { distSegToSeg } = require('../pcb/grid-router');

const GEOMETRY_ALGORITHM_VERSION = 'geom-v4.1.0';
const MACHINE_U = Number.EPSILON / 2; // 2^-53 ≈ 1.1102230246251565e-16
const EPS_FP_MIL = 1e-4;
const EPS_AMBIG_MIL = 1.0;
const MIL_TO_MM = 0.0254;
const MM_TO_MIL = 1 / MIL_TO_MM;

function ulpBound(x) {
  const ax = Math.abs(Number(x) || 0);
  if (ax === 0) return Number.MIN_VALUE;
  return ax * Number.EPSILON;
}

/**
 * Compute coordinate quantization error in mil from explicit source format metadata.
 */
function computeCoordinateQuantization({
  source = 'epcb2',
  coordMagMil = 1,
  decimalPlaces = null,
  gerberUnit = null,
  scaleFactor = 1,
} = {}) {
  if (source === 'gerber') {
    if (decimalPlaces == null || !Number.isInteger(decimalPlaces) || decimalPlaces < 0 || !gerberUnit) {
      return {
        ok: false,
        coordinatePrecision: 'MISSING_GERBER_FS',
        quantizationErrorMil: null,
        confidence: 'UNRELIABLE',
        reason: 'MISSING_GERBER_FORMAT_SPEC',
      };
    }
    const halfLsbNative = 0.5 * Math.pow(10, -decimalPlaces);
    const errMil = gerberUnit === 'mm'
      ? (halfLsbNative * MM_TO_MIL) + 2 * Math.max(1, coordMagMil) * MACHINE_U
      : (halfLsbNative * 1000);
    return {
      ok: true,
      coordinatePrecision: `gerber_${gerberUnit}_1e-${decimalPlaces}`,
      quantizationErrorMil: errMil,
      confidence: 'HIGH',
      reason: null,
    };
  }

  if (source === 'epcb2_poured_10mil') {
    const rawMag = Math.max(1, coordMagMil / 10);
    const rawQuant = decimalPlaces != null
      ? 0.5 * Math.pow(10, -decimalPlaces)
      : 0.5 * ulpBound(rawMag);
    const errMil = 10 * rawQuant + 10 * rawMag * MACHINE_U;
    return {
      ok: true,
      coordinatePrecision: decimalPlaces != null ? `epcb2_10mil_1e-${decimalPlaces}` : 'epcb2_10mil_ieee754',
      quantizationErrorMil: errMil,
      confidence: 'HIGH',
      reason: null,
    };
  }

  if (source === 'unknown') {
    return {
      ok: false,
      coordinatePrecision: 'UNKNOWN_SOURCE_PRECISION',
      quantizationErrorMil: null,
      confidence: 'UNRELIABLE',
      reason: 'MISSING_COORDINATE_PRECISION',
    };
  }

  // Native .epcb2 mil (JSON IEEE-754 float or explicit fixed decimal places)
  const rawQuant = decimalPlaces != null
    ? 0.5 * Math.pow(10, -decimalPlaces)
    : 0.5 * ulpBound(Math.max(1, coordMagMil));
  const scaledErr = Math.abs(scaleFactor) * rawQuant + (scaleFactor !== 1 ? 2 * Math.max(1, Math.abs(scaleFactor) * coordMagMil) * MACHINE_U : 0);
  return {
    ok: true,
    coordinatePrecision: decimalPlaces != null ? `epcb2_mil_1e-${decimalPlaces}` : 'epcb2_mil_ieee754',
    quantizationErrorMil: scaledErr,
    confidence: 'HIGH',
    reason: null,
  };
}

function isOrthogonalAngleDeg(angleDeg) {
  const norm = ((Number(angleDeg) || 0) % 90 + 90) % 90;
  return norm < 1e-9 || Math.abs(norm - 90) < 1e-9;
}

/**
 * Propagate coordinate transform error across chained rigid/scale/mirror transforms.
 * Each step:
 *  - { type: 'mirror' } -> exact sign flip (0 added error)
 *  - { type: 'scale', factor, rawQuantMil?, rawMagMil? }
 *  - { type: 'rigid', localRadiusMil, localQuantMil?, compQuantMil?, angleDeg, angleQuantDeg?, coordMagMil? }
 */
function computeTransformErrorBound(steps = []) {
  let acc = 0;
  for (const st of steps || []) {
    if (!st || st.type === 'mirror') continue;
    if (st.type === 'scale') {
      const f = Math.abs(Number(st.factor ?? 1));
      const rq = Number(st.rawQuantMil ?? 0);
      const rm = Math.max(1, Math.abs(Number(st.rawMagMil ?? 1)));
      acc = acc * f + f * rq + 2 * (f * rm) * MACHINE_U;
      continue;
    }
    if (st.type === 'rigid') {
      const r = Math.max(0, Number(st.localRadiusMil ?? 0));
      const lq = Number(st.localQuantMil ?? 0);
      const cq = Number(st.compQuantMil ?? 0);
      const mag = Math.max(1, Number(st.coordMagMil ?? 1), r);
      const ortho = isOrthogonalAngleDeg(st.angleDeg);
      const angleQuantRad = ortho ? 0 : ((Number(st.angleQuantDeg ?? 0.01) * Math.PI) / 180);
      const uTrig = ortho ? 0 : 4 * MACHINE_U;
      const stepErr = Math.SQRT2 * lq + r * angleQuantRad + 4 * r * uTrig + cq + 2 * mag * MACHINE_U;
      acc += stepErr;
    }
  }
  return acc;
}

/**
 * Magnitude-dependent IEEE-754 floating-point distance/geometry numeric error bound.
 */
function computeNumericErrorBound(maxCoordMagMil = 1, conditionFactor = 1) {
  const M = Math.max(1, Math.abs(Number(maxCoordMagMil) || 1));
  return 64 * M * MACHINE_U * Math.max(1, Number(conditionFactor) || 1);
}

function normAngleRad(a) {
  let r = a % (2 * Math.PI);
  if (r < 0) r += 2 * Math.PI;
  return r;
}

function angleInSweep(theta, startRad, sweepRad, ccw, tolRad = 1e-9) {
  const t = normAngleRad(theta);
  const s = normAngleRad(startRad);
  const diff = ccw ? normAngleRad(t - s) : normAngleRad(s - t);
  return diff <= sweepRad + tolRad || diff >= 2 * Math.PI - tolRad;
}

/**
 * Reconstruct exact circular arc from three points (start, refer, end) using shifted-origin
 * circumcenter solver (minimizes cancellation at large PCB coordinates) with explicit condition number.
 */
function reconstructThreePointArc({
  x1, y1, xr, yr, x2, y2,
  width = 0,
  sourceQuantMil = 0,
  transformErrMil = 0,
  maxSagittaMil = 0.05,
}) {
  const ax = x1 - xr, ay = y1 - yr;
  const bx = x2 - xr, by = y2 - yr;
  const l1 = Math.hypot(ax, ay);
  const l2 = Math.hypot(bx, by);
  const maxMag = Math.max(1, Math.abs(x1), Math.abs(y1), Math.abs(xr), Math.abs(yr), Math.abs(x2), Math.abs(y2));

  if (!(l1 > 1e-9) || !(l2 > 1e-9)) {
    return {
      ok: false,
      illConditioned: true,
      reason: 'DEGENERATE_ARC_COINCIDENT_POINTS',
      sinBeta: 0,
    };
  }

  const cross = ax * by - ay * bx;
  const sinBeta = Math.abs(cross) / (l1 * l2);
  if (sinBeta < 1e-4) {
    return {
      ok: false,
      illConditioned: true,
      reason: 'ILL_CONDITIONED_ARC',
      sinBeta,
      maxMag,
    };
  }

  const det = 2 * cross;
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const ux = (by * a2 - ay * b2) / det;
  const uy = (ax * b2 - bx * a2) / det;
  const cx = xr + ux;
  const cy = yr + uy;
  const radius = Math.hypot(ux, uy);

  const th1 = normAngleRad(Math.atan2(y1 - cy, x1 - cx));
  const thr = normAngleRad(Math.atan2(yr - cy, xr - cx));
  const th2 = normAngleRad(Math.atan2(y2 - cy, x2 - cx));

  const ccw12 = normAngleRad(th2 - th1);
  const ccw1r = normAngleRad(thr - th1);
  const ccw = ccw1r <= ccw12 + 1e-9;
  const sweepRad = ccw ? ccw12 : normAngleRad(th1 - th2);
  const arcLengthMil = radius * sweepRad;

  // Center reconstruction conditioning error bound
  const centerCondErr = (16 * (Math.max(maxMag, radius) * MACHINE_U + sourceQuantMil)) / Math.max(sinBeta * sinBeta, 1e-12);

  // Adaptive chord discretization keeping sagitta <= maxSagittaMil
  const ratio = Math.min(1, Math.max(0, maxSagittaMil / Math.max(radius, 1e-9)));
  const maxStepAngle = ratio >= 1 ? Math.PI / 2 : Math.max(1e-4, 2 * Math.acos(1 - ratio));
  const segCount = Math.max(4, Math.min(256, Math.ceil(sweepRad / maxStepAngle)));
  const stepAngle = sweepRad / segCount;
  const sagittaMil = radius * (1 - Math.cos(stepAngle / 2));

  const chords = [];
  let px = x1, py = y1;
  for (let i = 1; i <= segCount; i++) {
    const ang = ccw ? th1 + i * stepAngle : th1 - i * stepAngle;
    const nx = i === segCount ? x2 : cx + radius * Math.cos(ang);
    const ny = i === segCount ? y2 : cy + radius * Math.sin(ang);
    chords.push({ x1: px, y1: py, x2: nx, y2: ny, width });
    px = nx;
    py = ny;
  }

  return {
    ok: true,
    illConditioned: false,
    cx,
    cy,
    radius,
    startRad: th1,
    endRad: th2,
    ccw,
    sweepRad,
    arcLengthMil,
    x1,
    y1,
    xr,
    yr,
    x2,
    y2,
    width,
    sinBeta,
    sagittaMil,
    centerCondErr,
    sourceQuantMil,
    transformErrMil,
    chords,
  };
}

/**
 * Exact centerline distance from point (px, py) to circular arc.
 */
function exactPointToArcCenterline(px, py, arc) {
  const dx = px - arc.cx;
  const dy = py - arc.cy;
  const distC = Math.hypot(dx, dy);
  if (distC > 1e-12) {
    const ang = Math.atan2(dy, dx);
    if (angleInSweep(ang, arc.startRad, arc.sweepRad, arc.ccw)) {
      return Math.abs(distC - arc.radius);
    }
  }
  return Math.min(Math.hypot(px - arc.x1, py - arc.y1), Math.hypot(px - arc.x2, py - arc.y2));
}

/**
 * Exact analytical edge-to-edge distance between an ARC and a LINE segment.
 */
function exactArcToLineDistance(arc, line) {
  const dx = line.x2 - line.x1;
  const dy = line.y2 - line.y1;
  const a = dx * dx + dy * dy;
  let clDist = Infinity;

  if (a < 1e-12) {
    clDist = exactPointToArcCenterline(line.x1, line.y1, arc);
  } else {
    // 1. Check exact intersection between segment and full circle
    const fx = line.x1 - arc.cx;
    const fy = line.y1 - arc.cy;
    const b = 2 * (fx * dx + fy * dy);
    const c = fx * fx + fy * fy - arc.radius * arc.radius;
    const disc = b * b - 4 * a * c;
    if (disc >= -1e-12) {
      const sd = Math.sqrt(Math.max(0, disc));
      for (const t of [(-b - sd) / (2 * a), (-b + sd) / (2 * a)]) {
        if (t >= -1e-9 && t <= 1 + 1e-9) {
          const tc = Math.max(0, Math.min(1, t));
          const ix = line.x1 + tc * dx;
          const iy = line.y1 + tc * dy;
          if (angleInSweep(Math.atan2(iy - arc.cy, ix - arc.cx), arc.startRad, arc.sweepRad, arc.ccw)) {
            clDist = 0;
            break;
          }
        }
      }
    }

    if (clDist > 0) {
      // 2. Closest point on segment to circle center
      const tStar = Math.max(0, Math.min(1, -((fx * dx + fy * dy) / a)));
      const qx = line.x1 + tStar * dx;
      const qy = line.y1 + tStar * dy;
      const qDistC = Math.hypot(qx - arc.cx, qy - arc.cy);
      if (qDistC > 1e-12 && angleInSweep(Math.atan2(qy - arc.cy, qx - arc.cx), arc.startRad, arc.sweepRad, arc.ccw)) {
        clDist = Math.min(clDist, Math.abs(qDistC - arc.radius));
      }
      // 3. Arc endpoints to segment & segment endpoints to arc
      clDist = Math.min(
        clDist,
        clr.pointToSeg(arc.x1, arc.y1, line.x1, line.y1, line.x2, line.y2),
        clr.pointToSeg(arc.x2, arc.y2, line.x1, line.y1, line.x2, line.y2),
        exactPointToArcCenterline(line.x1, line.y1, arc),
        exactPointToArcCenterline(line.x2, line.y2, arc)
      );
    }
  }
  return Math.max(0, clDist - ((arc.width || 0) + (line.width || 0)) / 2);
}

/**
 * Exact analytical edge-to-edge distance between two circular ARCs.
 */
function exactArcToArcDistance(arcA, arcB) {
  const dx = arcB.cx - arcA.cx;
  const dy = arcB.cy - arcA.cy;
  const dc = Math.hypot(dx, dy);
  let clDist = Infinity;

  if (dc <= 1e-9) {
    // Concentric arcs: check if angular sweeps overlap
    const testAngles = [arcA.startRad, arcA.endRad, arcB.startRad, arcB.endRad];
    const overlap = testAngles.some(
      (th) => angleInSweep(th, arcA.startRad, arcA.sweepRad, arcA.ccw) && angleInSweep(th, arcB.startRad, arcB.sweepRad, arcB.ccw)
    );
    if (overlap) {
      clDist = Math.abs(arcA.radius - arcB.radius);
    }
  } else {
    // 1. Circle-circle intersections checked against both angular sweeps
    if (dc <= arcA.radius + arcB.radius + 1e-9 && dc >= Math.abs(arcA.radius - arcB.radius) - 1e-9) {
      const a = (arcA.radius * arcA.radius - arcB.radius * arcB.radius + dc * dc) / (2 * dc);
      const h2 = Math.max(0, arcA.radius * arcA.radius - a * a);
      const h = Math.sqrt(h2);
      const xm = arcA.cx + (a * dx) / dc;
      const ym = arcA.cy + (a * dy) / dc;
      const rx = (-dy * h) / dc;
      const ry = (dx * h) / dc;
      for (const [ix, iy] of [[xm + rx, ym + ry], [xm - rx, ym - ry]]) {
        const inA = angleInSweep(Math.atan2(iy - arcA.cy, ix - arcA.cx), arcA.startRad, arcA.sweepRad, arcA.ccw);
        const inB = angleInSweep(Math.atan2(iy - arcB.cy, ix - arcB.cx), arcB.startRad, arcB.sweepRad, arcB.ccw);
        if (inA && inB) {
          clDist = 0;
          break;
        }
      }
    }

    if (clDist > 0) {
      // 2. Radial line-of-centers candidates (external, A-inside-B, B-inside-A)
      const angAB = Math.atan2(dy, dx);
      const angBA = angAB + Math.PI;
      // External facing points: angAB on A, angBA on B
      if (angleInSweep(angAB, arcA.startRad, arcA.sweepRad, arcA.ccw) && angleInSweep(angBA, arcB.startRad, arcB.sweepRad, arcB.ccw)) {
        clDist = Math.min(clDist, Math.abs(dc - (arcA.radius + arcB.radius)));
      }
      // Same-side radial points (concentric/nested closest pair): angAB on both, or angBA on both
      if (angleInSweep(angAB, arcA.startRad, arcA.sweepRad, arcA.ccw) && angleInSweep(angAB, arcB.startRad, arcB.sweepRad, arcB.ccw)) {
        const pAx = arcA.cx + arcA.radius * Math.cos(angAB), pAy = arcA.cy + arcA.radius * Math.sin(angAB);
        const pBx = arcB.cx + arcB.radius * Math.cos(angAB), pBy = arcB.cy + arcB.radius * Math.sin(angAB);
        clDist = Math.min(clDist, Math.hypot(pAx - pBx, pAy - pBy));
      }
      if (angleInSweep(angBA, arcA.startRad, arcA.sweepRad, arcA.ccw) && angleInSweep(angBA, arcB.startRad, arcB.sweepRad, arcB.ccw)) {
        const pAx = arcA.cx + arcA.radius * Math.cos(angBA), pAy = arcA.cy + arcA.radius * Math.sin(angBA);
        const pBx = arcB.cx + arcB.radius * Math.cos(angBA), pBy = arcB.cy + arcB.radius * Math.sin(angBA);
        clDist = Math.min(clDist, Math.hypot(pAx - pBx, pAy - pBy));
      }
    }
  }

  if (clDist > 0) {
    // 3. All 4 endpoint-to-other-arc distances
    clDist = Math.min(
      clDist,
      exactPointToArcCenterline(arcA.x1, arcA.y1, arcB),
      exactPointToArcCenterline(arcA.x2, arcA.y2, arcB),
      exactPointToArcCenterline(arcB.x1, arcB.y1, arcA),
      exactPointToArcCenterline(arcB.x2, arcB.y2, arcA)
    );
  }
  return Math.max(0, clDist - ((arcA.width || 0) + (arcB.width || 0)) / 2);
}

/**
 * Transform an arc into a pad's local coordinate frame (pad centered at 0,0 with rotation 0).
 */
function transformArcToPadLocal(arc, pad) {
  const rad = -((Number(pad.angle) || 0) * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const xf = (x, y) => {
    const dx = x - pad.x;
    const dy = y - pad.y;
    return [dx * c - dy * s, dx * s + dy * c];
  };
  const [cx, cy] = xf(arc.cx, arc.cy);
  const [x1, y1] = xf(arc.x1, arc.y1);
  const [x2, y2] = xf(arc.x2, arc.y2);
  return {
    ...arc,
    cx,
    cy,
    x1,
    y1,
    x2,
    y2,
    startRad: normAngleRad(arc.startRad + rad),
    endRad: normAngleRad(arc.endRad + rad),
  };
}

/**
 * Exact analytical edge-to-edge distance between an ARC and a PAD (circular or rotated rectangular).
 */
function exactArcToPadDistance(arc, pad) {
  const localArc = transformArcToPadLocal(arc, pad);
  const hw = pad.w / 2;
  const hh = pad.h / 2;

  if (pad.shape === 'ELLIPSE' && Math.abs(pad.w - pad.h) < 1.0) {
    const cl = exactPointToArcCenterline(0, 0, localArc);
    return Math.max(0, cl - hw - (arc.width || 0) / 2);
  }

  // Check if either arc endpoint or any cardinal extreme on the arc lies inside the pad rectangle
  const inside = (x, y) => Math.abs(x) <= hw && Math.abs(y) <= hh;
  if (inside(localArc.x1, localArc.y1) || inside(localArc.x2, localArc.y2)) return 0;
  for (const ang of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
    if (angleInSweep(ang, localArc.startRad, localArc.sweepRad, localArc.ccw)) {
      const px = localArc.cx + localArc.radius * Math.cos(ang);
      const py = localArc.cy + localArc.radius * Math.sin(ang);
      if (inside(px, py)) return 0;
    }
  }

  const edges = [
    { x1: -hw, y1: -hh, x2: hw, y2: -hh, width: 0 },
    { x1: hw, y1: -hh, x2: hw, y2: hh, width: 0 },
    { x1: hw, y1: hh, x2: -hw, y2: hh, width: 0 },
    { x1: -hw, y1: hh, x2: -hw, y2: -hh, width: 0 },
  ];
  let best = Infinity;
  for (const e of edges) {
    const d = exactArcToLineDistance(localArc, e);
    if (d < best) best = d;
    if (best <= 0) return 0;
  }
  return best;
}

function primitiveCoordMagnitude(p) {
  if (!p) return 1;
  if (p.type === 'LINE') return Math.max(1, Math.abs(p.x1), Math.abs(p.y1), Math.abs(p.x2), Math.abs(p.y2));
  if (p.type === 'ARC') return Math.max(1, Math.abs(p.x1), Math.abs(p.y1), Math.abs(p.x2), Math.abs(p.y2), Math.abs(p.arc?.radius || 0));
  if (p.type === 'PAD' || p.type === 'VIA') return Math.max(1, Math.abs(p.x), Math.abs(p.y), Math.abs(p.w || p.dia || 0));
  if (p.type === 'POURED' && p.bbox) return Math.max(1, Math.abs(p.bbox.x0), Math.abs(p.bbox.y0), Math.abs(p.bbox.x1), Math.abs(p.bbox.y1));
  return 1;
}

/**
 * Compute raw edge-to-edge distance between two normalized copper primitives.
 */
function rawPrimitiveDistance(primA, primB, { useExactArc = false } = {}) {
  const a = primA.type;
  const b = primB.type;

  // Ensure canonical order for symmetric pairs
  if (a === 'LINE' && b === 'LINE') {
    return Math.max(0, distSegToSeg(primA.x1, primA.y1, primA.x2, primA.y2, primB.x1, primB.y1, primB.x2, primB.y2) - (primA.width + primB.width) / 2);
  }
  if (a === 'LINE' && b === 'PAD') return clr.distSegToPad(primA.x1, primA.y1, primA.x2, primA.y2, primA.width, primB);
  if (a === 'PAD' && b === 'LINE') return clr.distSegToPad(primB.x1, primB.y1, primB.x2, primB.y2, primB.width, primA);
  if (a === 'LINE' && b === 'VIA') return Math.max(0, clr.pointToSeg(primB.x, primB.y, primA.x1, primA.y1, primA.x2, primA.y2) - primA.width / 2 - primB.dia / 2);
  if (a === 'VIA' && b === 'LINE') return Math.max(0, clr.pointToSeg(primA.x, primA.y, primB.x1, primB.y1, primB.x2, primB.y2) - primB.width / 2 - primA.dia / 2);
  if (a === 'PAD' && b === 'PAD') return clr.distPadToPad(primA, primB);
  if (a === 'PAD' && b === 'VIA') return clr.distPointToPad(primB.x, primB.y, primB.dia / 2, primA);
  if (a === 'VIA' && b === 'PAD') return clr.distPointToPad(primA.x, primA.y, primA.dia / 2, primB);
  if (a === 'VIA' && b === 'VIA') return Math.max(0, Math.hypot(primA.x - primB.x, primA.y - primB.y) - (primA.dia + primB.dia) / 2);

  // POURED polygon distances (with holes via even-odd rings)
  if (a === 'POURED' || b === 'POURED') {
    const pour = a === 'POURED' ? primA : primB;
    const other = a === 'POURED' ? primB : primA;
    const fills = pour.fills;
    if (!fills || !fills.length) return null;
    if (other.type === 'LINE') return clr.distSegToPour(other.x1, other.y1, other.x2, other.y2, other.width / 2, fills);
    if (other.type === 'VIA') return clr.distPointToPour(other.x, other.y, other.dia / 2, fills);
    if (other.type === 'PAD') {
      // Exact pad-to-pour distance via pad center containment + pad boundary edges to pour
      const corners = clr.padCorners ? null : null;
      if (other.shape === 'ELLIPSE' && Math.abs(other.w - other.h) < 1.0) {
        return clr.distPointToPour(other.x, other.y, other.w / 2, fills);
      }
      // Build 4 rotated edges of rectangular pad
      const hw = other.w / 2, hh = other.h / 2;
      const rad = ((Number(other.angle) || 0) * Math.PI) / 180;
      const cs = Math.cos(rad), sn = Math.sin(rad);
      const pts = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([lx, ly]) => [other.x + lx * cs - ly * sn, other.y + lx * sn + ly * cs]);
      let best = clr.distPointToPour(other.x, other.y, 0, fills);
      if (best === 0) return 0;
      for (let i = 0; i < 4; i++) {
        const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % 4];
        const d = clr.distSegToPour(x1, y1, x2, y2, 0, fills);
        if (d != null && d < best) best = d;
        if (best === 0) return 0;
      }
      return best;
    }
    if (other.type === 'ARC') {
      if (!other.arc || !other.arc.ok) return null;
      let best = Infinity;
      for (const ch of other.arc.chords) {
        const d = clr.distSegToPour(ch.x1, ch.y1, ch.x2, ch.y2, other.width / 2, fills);
        if (d != null && d < best) best = d;
        if (best === 0) return 0;
      }
      return Number.isFinite(best) ? best : null;
    }
    if (other.type === 'POURED') {
      const fillsB = other.fills;
      if (!fillsB || !fillsB.length) return null;
      let best = Infinity;
      for (const fa of fills) {
        for (const ra of fa.rings) {
          for (let i = 0; i < ra.length; i++) {
            const [x1, y1] = ra[i], [x2, y2] = ra[(i + 1) % ra.length];
            const d = clr.distSegToPour(x1, y1, x2, y2, 0, fillsB);
            if (d != null && d < best) best = d;
            if (best === 0) return 0;
          }
        }
      }
      return Number.isFinite(best) ? best : null;
    }
  }

  // ARC pairs (chord approximation OR exact analytical verification)
  if (a === 'ARC' || b === 'ARC') {
    if ((a === 'ARC' && !primA.arc?.ok) || (b === 'ARC' && !primB.arc?.ok)) return null;
    if (useExactArc) {
      if (a === 'ARC' && b === 'ARC') return exactArcToArcDistance(primA.arc, primB.arc);
      if (a === 'ARC' && b === 'LINE') return exactArcToLineDistance(primA.arc, primB);
      if (a === 'LINE' && b === 'ARC') return exactArcToLineDistance(primB.arc, primA);
      if (a === 'ARC' && b === 'PAD') return exactArcToPadDistance(primA.arc, primB);
      if (a === 'PAD' && b === 'ARC') return exactArcToPadDistance(primB.arc, primA);
      if (a === 'ARC' && b === 'VIA') return Math.max(0, exactPointToArcCenterline(primB.x, primB.y, primA.arc) - primA.width / 2 - primB.dia / 2);
      if (a === 'VIA' && b === 'ARC') return Math.max(0, exactPointToArcCenterline(primA.x, primA.y, primB.arc) - primB.width / 2 - primA.dia / 2);
    }
    // Chord approximation path
    const chordsA = a === 'ARC' ? primA.arc.chords : null;
    const chordsB = b === 'ARC' ? primB.arc.chords : null;
    let best = Infinity;
    if (chordsA && chordsB) {
      for (const ca of chordsA) {
        for (const cb of chordsB) {
          const d = Math.max(0, distSegToSeg(ca.x1, ca.y1, ca.x2, ca.y2, cb.x1, cb.y1, cb.x2, cb.y2) - (primA.width + primB.width) / 2);
          if (d < best) best = d;
          if (best === 0) return 0;
        }
      }
    } else if (chordsA) {
      for (const ca of chordsA) {
        const d = rawPrimitiveDistance({ type: 'LINE', ...ca }, primB, { useExactArc: false });
        if (d != null && d < best) best = d;
        if (best === 0) return 0;
      }
    } else if (chordsB) {
      for (const cb of chordsB) {
        const d = rawPrimitiveDistance(primA, { type: 'LINE', ...cb }, { useExactArc: false });
        if (d != null && d < best) best = d;
        if (best === 0) return 0;
      }
    }
    return Number.isFinite(best) ? best : null;
  }

  return null;
}

/**
 * Compute distance plus full v4.1 8-field conservative error-propagation report.
 */
function computeDistanceWithErrorBound(primA, primB, { useExactArc = false } = {}) {
  const maxMag = Math.max(primitiveCoordMagnitude(primA), primitiveCoordMagnitude(primB));
  const qA = primA.quantErrorMil;
  const qB = primB.quantErrorMil;
  if (qA == null || qB == null || !Number.isFinite(qA) || !Number.isFinite(qB)) {
    return {
      ok: false,
      dEdge: null,
      coordinatePrecision: `${primA.coordinatePrecision || 'UNKNOWN'}|${primB.coordinatePrecision || 'UNKNOWN'}`,
      coordinateQuantizationError: null,
      transformErrorBound: null,
      numericErrorBound: null,
      arcApproximationError: null,
      totalErrorBound: null,
      errorBoundMethod: 'missing_precision',
      errorBoundConfidence: 'UNRELIABLE',
      reason: 'MISSING_COORDINATE_PRECISION',
    };
  }

  if ((primA.type === 'ARC' && primA.arc?.illConditioned) || (primB.type === 'ARC' && primB.arc?.illConditioned)) {
    return {
      ok: false,
      dEdge: null,
      coordinatePrecision: `${primA.coordinatePrecision || 'epcb2'}|${primB.coordinatePrecision || 'epcb2'}`,
      coordinateQuantizationError: qA + qB,
      transformErrorBound: (primA.transformErrMil || 0) + (primB.transformErrMil || 0),
      numericErrorBound: null,
      arcApproximationError: null,
      totalErrorBound: null,
      errorBoundMethod: 'ill_conditioned_arc_rejected',
      errorBoundConfidence: 'UNRELIABLE',
      reason: 'ILL_CONDITIONED_ARC',
    };
  }

  const dEdge = rawPrimitiveDistance(primA, primB, { useExactArc });
  if (dEdge == null || !Number.isFinite(dEdge)) {
    return {
      ok: false,
      dEdge: null,
      coordinatePrecision: `${primA.coordinatePrecision || 'epcb2'}|${primB.coordinatePrecision || 'epcb2'}`,
      coordinateQuantizationError: qA + qB,
      transformErrorBound: (primA.transformErrMil || 0) + (primB.transformErrMil || 0),
      numericErrorBound: null,
      arcApproximationError: null,
      totalErrorBound: null,
      errorBoundMethod: 'unsupported_or_missing_geometry',
      errorBoundConfidence: 'UNRELIABLE',
      reason: 'MISSING_GEOMETRY',
    };
  }

  const quantErr = qA + qB;
  const transformErr = (primA.transformErrMil || 0) + (primB.transformErrMil || 0);
  const arcCenterCond = (primA.type === 'ARC' ? (primA.arc?.centerCondErr || 0) : 0) +
    (primB.type === 'ARC' ? (primB.arc?.centerCondErr || 0) : 0);
  const numericErr = computeNumericErrorBound(maxMag, 1) + arcCenterCond;

  // Exact analytical ARC verification removes ONLY arc chord discretization error when both primitives allow exact arc resolution
  const canResolveExact = useExactArc && primA.type !== 'POURED' && primB.type !== 'POURED';
  const arcApproxA = primA.type === 'ARC' ? (canResolveExact ? 0 : (primA.arc?.sagittaMil || 0))
    : (primA.type === 'POURED' ? (primA.boundarySagittaMil || 0) : 0);
  const arcApproxB = primB.type === 'ARC' ? (canResolveExact ? 0 : (primB.arc?.sagittaMil || 0))
    : (primB.type === 'POURED' ? (primB.boundarySagittaMil || 0) : 0);
  const arcApproximationError = arcApproxA + arcApproxB;

  const totalErrorBound = quantErr + transformErr + numericErr + arcApproximationError;
  const lowConf = primA.precisionConfidence === 'LOW' || primB.precisionConfidence === 'LOW' ||
    primA.degradedOutlineFallback || primB.degradedOutlineFallback;

  return {
    ok: true,
    dEdge,
    coordinatePrecision: `${primA.coordinatePrecision || 'epcb2_mil_ieee754'}|${primB.coordinatePrecision || 'epcb2_mil_ieee754'}`,
    coordinateQuantizationError: quantErr,
    transformErrorBound: transformErr,
    numericErrorBound: numericErr,
    arcApproximationError,
    totalErrorBound,
    errorBoundMethod: canResolveExact && (primA.type === 'ARC' || primB.type === 'ARC')
      ? 'analytical_arc_with_propagated_bounds'
      : 'conservative_additive_propagation_v4_1',
    errorBoundConfidence: lowConf ? 'LOW' : 'HIGH',
    reason: null,
  };
}

/**
 * Evaluate same-net physical contact between two copper primitives (v4.1 contract).
 * - Exact positive gap (e.g. 0.3 mil straight lines) -> DISCONNECTED + NEAR_CONTACT_GAP_DETECTED.
 * - Only unresolvable error-interval boundary straddling or missing geometry -> UNKNOWN.
 */
function evaluateSameNetContact(primA, primB, { epsFpMil = EPS_FP_MIL, epsAmbigMil = EPS_AMBIG_MIL } = {}) {
  if (!primA || !primB || primA.hasValidGeometry === false || primB.hasValidGeometry === false) {
    return { status: 'UNKNOWN', reason: 'MISSING_GEOMETRY', nearGapHint: null, confidence: 'LOW', errorReport: null };
  }

  let res = computeDistanceWithErrorBound(primA, primB, { useExactArc: false });
  if (!res.ok) {
    return { status: 'UNKNOWN', reason: res.reason, nearGapHint: null, confidence: 'LOW', errorReport: res };
  }

  const involvesArc = primA.type === 'ARC' || primB.type === 'ARC';
  const crossesBoundary = (res.dEdge - res.totalErrorBound <= epsFpMil) && (res.dEdge + res.totalErrorBound > epsFpMil);
  if (involvesArc && (res.dEdge <= epsAmbigMil || crossesBoundary)) {
    const exact = computeDistanceWithErrorBound(primA, primB, { useExactArc: true });
    if (!exact.ok) {
      return { status: 'UNKNOWN', reason: exact.reason, nearGapHint: null, confidence: 'LOW', errorReport: exact };
    }
    res = exact;
  }

  if (!Number.isFinite(res.totalErrorBound) || res.errorBoundConfidence === 'UNRELIABLE') {
    return { status: 'UNKNOWN', reason: 'UNRELIABLE_ERROR_BOUND', nearGapHint: null, confidence: 'LOW', errorReport: res };
  }

  if (res.dEdge + res.totalErrorBound <= epsFpMil) {
    return { status: 'CONNECTED', reason: null, nearGapHint: null, confidence: res.errorBoundConfidence, errorReport: res };
  }
  if (res.dEdge - res.totalErrorBound > epsFpMil) {
    const nearGapHint = res.dEdge <= epsAmbigMil ? 'NEAR_CONTACT_GAP_DETECTED' : null;
    return { status: 'DISCONNECTED', reason: null, nearGapHint, confidence: res.errorBoundConfidence, errorReport: res };
  }

  return {
    status: 'UNKNOWN',
    reason: 'ERROR_INTERVAL_CROSSES_CONTACT_BOUNDARY',
    nearGapHint: null,
    confidence: 'LOW',
    errorReport: res,
  };
}

/**
 * Evaluate inter-net short / clearance conflict between two distinct-net primitives (conservative anti-FN).
 */
function evaluateInterNetShort(primA, primB, minClearanceReqMil = 6.0, { epsFpMil = EPS_FP_MIL } = {}) {
  if (!primA || !primB || primA.hasValidGeometry === false || primB.hasValidGeometry === false) {
    return { status: 'UNKNOWN', conflictType: 'MISSING_GEOMETRY', confidence: 'LOW', errorReport: null };
  }

  let res = computeDistanceWithErrorBound(primA, primB, { useExactArc: false });
  if (!res.ok) {
    return { status: 'UNKNOWN', conflictType: res.reason, confidence: 'LOW', errorReport: res };
  }

  if ((primA.type === 'ARC' || primB.type === 'ARC') && (res.dEdge - res.totalErrorBound <= minClearanceReqMil)) {
    const exact = computeDistanceWithErrorBound(primA, primB, { useExactArc: true });
    if (exact.ok) res = exact;
  }

  if (res.dEdge + res.totalErrorBound <= epsFpMil) {
    return { status: 'CRITICAL', conflictType: 'SHORT_OVERLAP', confidence: res.errorBoundConfidence, errorReport: res };
  }
  if (res.dEdge - res.totalErrorBound <= epsFpMil) {
    return { status: 'UNKNOWN', conflictType: 'POSSIBLE_SHORT_WITHIN_ERROR_BOUND', confidence: 'LOW', errorReport: res };
  }
  if (res.dEdge + res.totalErrorBound < minClearanceReqMil) {
    return { status: 'CRITICAL', conflictType: 'CLEARANCE_VIOLATION', confidence: res.errorBoundConfidence, errorReport: res };
  }
  if (res.dEdge - res.totalErrorBound < minClearanceReqMil) {
    return { status: 'UNKNOWN', conflictType: 'CLEARANCE_WITHIN_ERROR_BOUND', confidence: 'LOW', errorReport: res };
  }
  return { status: 'PASS', conflictType: null, confidence: res.errorBoundConfidence, errorReport: res };
}

module.exports = {
  GEOMETRY_ALGORITHM_VERSION,
  MACHINE_U,
  EPS_FP_MIL,
  EPS_AMBIG_MIL,
  MIL_TO_MM,
  MM_TO_MIL,
  ulpBound,
  computeCoordinateQuantization,
  computeTransformErrorBound,
  computeNumericErrorBound,
  reconstructThreePointArc,
  exactPointToArcCenterline,
  exactArcToLineDistance,
  exactArcToArcDistance,
  exactArcToPadDistance,
  computeDistanceWithErrorBound,
  evaluateSameNetContact,
  evaluateInterNetShort,
};
