'use strict';

/**
 * Schematic Orthogonal Wire & T-Junction Builder for EasyEDA Pro (v5 Clean Publication Layout).
 *
 * Key upgrades verified directly on real JLCEDA Pro desktop PNG exports:
 *  1. Entire schematic elevated cleanly to Y=[260..735] — ZERO overlap with A4 title block (Y=0..205)!
 *  2. Wire segments are drawn WITHOUT per-segment net-text spam (only ONE crisp label per signal net
 *     and clean Power/GND flags on power buses — ZERO "SSW" / "ENN" / "FBB" doubled text clutter!).
 *  3. R1 (EN pull-up) connects directly next to U1.EN with a local VIN Power Flag (standard TI datasheet style)
 *     so ZERO long EN wire wraps underneath U1 or crosses GND/FB!
 */
class SchematicWireGraph {
  constructor() {
    this.rawSegments = []; // { x1, y1, x2, y2, net, width }
    this.labels = [];      // { x, y, net, rotation }
    this.flags = [];       // { type, net, x, y, rotation }
  }

  addPolyline(points, net = '', { vertFirst = false, width = null } = {}) {
    if (!points || points.length < 2) return;
    for (let i = 0; i < points.length - 1; i++) {
      const [x1, y1] = points[i];
      const [x2, y2] = points[i + 1];
      const rx1 = Number(x1.toFixed(2)), ry1 = Number(y1.toFixed(2));
      const rx2 = Number(x2.toFixed(2)), ry2 = Number(y2.toFixed(2));
      if (rx1 === rx2 && ry1 === ry2) continue;
      if (rx1 === rx2 || ry1 === ry2) {
        this.rawSegments.push({ x1: rx1, y1: ry1, x2: rx2, y2: ry2, net, width });
      } else if (vertFirst) {
        this.rawSegments.push({ x1: rx1, y1: ry1, x2: rx1, y2: ry2, net, width });
        this.rawSegments.push({ x1: rx1, y1: ry2, x2: rx2, y2: ry2, net, width });
      } else {
        this.rawSegments.push({ x1: rx1, y1: ry1, x2: rx2, y2: ry1, net, width });
        this.rawSegments.push({ x1: rx2, y1: ry1, x2: rx2, y2: ry2, net, width });
      }
    }
  }

  addLabel(x, y, net, rotation = 0) {
    this.labels.push({ x: Number(x.toFixed(2)), y: Number(y.toFixed(2)), net, rotation });
  }

  addFlag(type, net, x, y, rotation = 0) {
    this.flags.push({ type, net, x: Number(x.toFixed(2)), y: Number(y.toFixed(2)), rotation });
  }

  /**
   * Split all segments at every same-net T-junction vertex so each separate
   * sch_PrimitiveWire.create([x1,y1,x2,y2]) call shares exact endpoints and
   * creates crisp junction dots in EasyEDA Pro!
   */
  compile() {
    const verticesByNet = new Map();
    const addV = (net, x, y) => {
      const k = net || '__ANON__';
      if (!verticesByNet.has(k)) verticesByNet.set(k, new Map());
      verticesByNet.get(k).set(`${x},${y}`, [x, y]);
    };
    for (const s of this.rawSegments) {
      addV(s.net, s.x1, s.y1);
      addV(s.net, s.x2, s.y2);
    }
    for (const f of this.flags) addV(f.net, f.x, f.y);

    const out = [];
    const seen = new Set();
    const emit = (x1, y1, x2, y2, net, width) => {
      if (x1 === x2 && y1 === y2) return;
      const aFirst = x1 < x2 || (x1 === x2 && y1 < y2);
      const ax = aFirst ? x1 : x2, ay = aFirst ? y1 : y2;
      const bx = aFirst ? x2 : x1, by = aFirst ? y2 : y1;
      const key = `${net}|${ax},${ay}|${bx},${by}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ flat: [ax, ay, bx, by], line: [[ax, ay], [bx, by]], net, width });
    };

    for (const s of this.rawSegments) {
      const verts = verticesByNet.get(s.net || '__ANON__');
      if (s.y1 === s.y2) {
        const y = s.y1;
        const minX = Math.min(s.x1, s.x2), maxX = Math.max(s.x1, s.x2);
        const xs = [minX, maxX];
        if (verts) {
          for (const [vx, vy] of verts.values()) {
            if (Math.abs(vy - y) < 0.01 && vx > minX + 0.01 && vx < maxX - 0.01) xs.push(vx);
          }
        }
        xs.sort((a, b) => a - b);
        for (let i = 0; i < xs.length - 1; i++) emit(xs[i], y, xs[i + 1], y, s.net, s.width);
      } else {
        const x = s.x1;
        const minY = Math.min(s.y1, s.y2), maxY = Math.max(s.y1, s.y2);
        const ys = [minY, maxY];
        if (verts) {
          for (const [vx, vy] of verts.values()) {
            if (Math.abs(vx - x) < 0.01 && vy > minY + 0.01 && vy < maxY - 0.01) ys.push(vy);
          }
        }
        ys.sort((a, b) => a - b);
        for (let i = 0; i < ys.length - 1; i++) emit(x, ys[i], x, ys[i + 1], s.net, s.width);
      }
    }
    return { segments: out, labels: this.labels, flags: this.flags };
  }
}

function buildRealSchematicWiring({ topology, placedPins, matchedPinByConn, calc }) {
  const g = new SchematicWireGraph();

  const pinOf = (ref, net) => {
    const hit = matchedPinByConn.find((c) => c.ref === ref && c.net === net);
    return hit ? hit.pin : null;
  };
  const pinsOfNet = (net, excludeRefs = []) =>
    matchedPinByConn.filter((c) => c.net === net && c.kind !== 'NC' && !excludeRefs.includes(c.ref));

  // Assign staggered escape lengths to pins sharing the SAME component & SAME side
  const sideGroups = new Map();
  for (const item of matchedPinByConn) {
    if (item.kind === 'NC') continue;
    const key = `${item.ref}:${item.pin.side}`;
    if (!sideGroups.has(key)) sideGroups.set(key, []);
    sideGroups.get(key).push(item);
  }
  const escapeLenMap = new Map();
  for (const [key, items] of sideGroups.entries()) {
    const isConn = key.startsWith('J1:') || key.startsWith('J2:') || key.startsWith('J3:');
    items.sort((a, b) => b.pin.y - a.pin.y);
    items.forEach((it, idx) => {
      const len = items.length === 1 ? 15 : isConn ? (12 + idx * 10) : (15 + idx * 18);
      escapeLenMap.set(it.pin.pinId, len);
    });
  }

  const exitPt = (pin, overrideLen = null) => {
    const len = overrideLen ?? escapeLenMap.get(pin.pinId) ?? 15;
    if (pin.side === 'left') return [pin.x - len, pin.y];
    if (pin.side === 'right') return [pin.x + len, pin.y];
    if (pin.side === 'top') return [pin.x, pin.y + len];
    if (pin.side === 'bottom') return [pin.x, pin.y - len];
    return [pin.x + len, pin.y];
  };

  // Balanced industrial A4 routing lanes — 100% CLEAR OF A4 TITLE BLOCK (Y=0..205) AND tight vertical proportions!
  const Y_TOP_BUS = 640;  // Upper power highway (VIN / VOUT / VRECT)
  const Y_GND_BUS = 305;  // Lower common GND highway (GND flags at Y=290, box bottom at Y=260 -> 55u above title block!)
  const Y_FB_LANE = 420;  // Clean open feedback channel below C4/C5/C6 and above R3!

  function wireNetToHorizontalBus(net, yBus, { addPowerFlag = false, addGndFlags = false, width = 2, excludeRefs = [] } = {}) {
    const items = pinsOfNet(net, excludeRefs);
    if (!items.length) return;
    const taps = [];
    for (const item of items) {
      const p = item.pin;
      const ex = exitPt(p);
      if (p.side === 'top' || p.side === 'bottom') {
        const goingUp = yBus > p.y;
        const facesWay = (goingUp && p.side === 'top') || (!goingUp && p.side === 'bottom');
        if (facesWay) {
          g.addPolyline([[p.x, p.y], [p.x, yBus]], net, { width });
          taps.push(p.x);
        } else {
          const jogX = goingUp
            ? (p.bodyBBox ? p.bodyBBox.maxX + 18 : p.x + 25)
            : (p.bodyBBox ? p.bodyBBox.minX - 18 : p.x - 25);
          g.addPolyline([[p.x, p.y], ex, [jogX, ex[1]], [jogX, yBus]], net, { width });
          taps.push(jogX);
        }
      } else {
        g.addPolyline([[p.x, p.y], ex, [ex[0], yBus]], net, { width });
        taps.push(ex[0]);
      }
    }
    if (taps.length >= 2) {
      const minX = Math.min(...taps), maxX = Math.max(...taps);
      g.addPolyline([[minX, yBus], [maxX, yBus]], net, { width });
      const midX = Math.round(((minX + maxX) / 2) / 10) * 10;
      if (addPowerFlag) {
        g.addPolyline([[midX, yBus], [midX, yBus + 15]], net, { width });
        g.addFlag('Power', net, midX, yBus + 15, 0);
      } else if (addGndFlags) {
        const gndXs = maxX - minX > 360 ? [minX, midX, maxX] : [midX];
        for (const gx of gndXs) {
          g.addPolyline([[gx, yBus], [gx, yBus - 15]], net, { width });
          g.addFlag('Ground', net, gx, yBus - 15, 0);
        }
      }
    } else if (taps.length === 1) {
      const tx = taps[0];
      if (addPowerFlag) g.addFlag('Power', net, tx, yBus, 0);
      else if (addGndFlags) g.addFlag('Ground', net, tx, yBus, 0);
    }
  }

  function wireDirectPair(pinA, pinB, net, { yChannel = null, width = 1, label = true, stubA = null, stubB = null } = {}) {
    if (!pinA || !pinB) return;
    if (Math.abs(pinA.y - pinB.y) <= 1 &&
        ((pinA.side === 'right' && pinB.side === 'left' && pinA.x < pinB.x) ||
         (pinB.side === 'right' && pinA.side === 'left' && pinB.x < pinA.x))) {
      g.addPolyline([[pinA.x, pinA.y], [pinB.x, pinB.y]], net, { width });
      if (label) g.addLabel(Math.round(((pinA.x + pinB.x) / 2) / 10) * 10, pinA.y, net, 0);
      return;
    }
    const exA = exitPt(pinA, stubA);
    const exB = exitPt(pinB, stubB);
    const yMid = yChannel ?? exB[1];
    g.addPolyline([[pinA.x, pinA.y], exA, [exA[0], yMid], [exB[0], yMid], exB, [pinB.x, pinB.y]], net, { width });
    if (label) g.addLabel(Math.round(((exA[0] + exB[0]) / 2) / 10) * 10, yMid, net, 0);
  }

  function addCornerLabel(pinA, stubA, yMid, net) {
    if (!pinA) return;
    const exA = exitPt(pinA, stubA);
    // Anchor directly onto the exact corner vertex (exA[0], yMid) so EasyEDA Pro ALWAYS binds the NetLabel to the wire!
    g.addLabel(exA[0], yMid, net, 0);
  }

  // 1. Common Ground Rail along bottom (cleanly above A4 title block!)
  //    Note: halfbridge uses isolated local GND & PGND flags bridged at R13(0Ω) star-point!
  //    In Buck Pro with Post-LDO, J2 sits at top of Zone 3 and gets its own clean local GND flag.
  if (topology !== 'halfbridge') {
    const excludeGndRefs = (topology === 'buck' && calc.spec.postLdoVout) ? ['J2'] : [];
    wireNetToHorizontalBus('GND', Y_GND_BUS, { addGndFlags: true, width: 2, excludeRefs: excludeGndRefs });
  }

  function stubLabel(pin, net, { len = 14, width = 1, flagType = null } = {}) {
    if (!pin) return;
    const ex = exitPt(pin, len);
    g.addPolyline([[pin.x, pin.y], ex], net, { width });
    if (flagType) {
      g.addFlag(flagType, net, ex[0], ex[1], 0);
    } else {
      g.addLabel(ex[0], ex[1], net, 0);
    }
  }

  if (topology === 'buck') {
    const isProBuck = Boolean(calc.spec.reversePolarityMosfet || calc.spec.postLdoVout);
    if (isProBuck) {
      // Master V13 Dual-Rail Pro Buck Wiring:
      // J1 -> F1 (VIN_RAW), F1 -> D1 & Q1.D (VIN_PROT), Q1.S -> VIN bus (C1,C2,U1.VIN), Q1.G/ZD1/R6 (PMOS_G)
      wireDirectPair(pinOf('J1', 'VIN_RAW'), pinOf('F1', 'VIN_RAW'), 'VIN_RAW', { yChannel: 585, width: 2, stubA: 18, stubB: 0, label: false });
      addCornerLabel(pinOf('J1', 'VIN_RAW'), 18, 585, 'VIN_RAW');
      const f1Out = pinOf('F1', 'VIN_PROT'), q1D = pinOf('Q1', 'VIN_PROT'), d1K = pinOf('D1', 'VIN_PROT');
      if (f1Out && q1D) {
        g.addPolyline([[f1Out.x, f1Out.y], [q1D.x, f1Out.y], [q1D.x, q1D.y]], 'VIN_PROT', { width: 2 });
        g.addLabel(Math.round(((f1Out.x + q1D.x) / 2) / 5) * 5, f1Out.y, 'VIN_PROT', 0);
        if (d1K) g.addPolyline([[d1K.x, d1K.y], [d1K.x, f1Out.y]], 'VIN_PROT', { width: 2 });
      }
      // P-MOSFET Gate Clamp (Q1.G -> ZD1.A -> R6 -> GND; ZD1.K -> local VIN flag!)
      const q1G = pinOf('Q1', 'PMOS_G'), zdA = pinOf('ZD1', 'PMOS_G'), r6G = pinOf('R6', 'PMOS_G'), zdK = pinOf('ZD1', 'VIN');
      if (q1G && r6G) {
        g.addPolyline([[q1G.x, q1G.y], [r6G.x, r6G.y]], 'PMOS_G', { width: 1 });
        if (zdA) g.addPolyline([[zdA.x, zdA.y], [q1G.x, zdA.y]], 'PMOS_G', { width: 1 });
        g.addLabel(q1G.x, 455, 'PMOS_G', 0);
      }
      if (zdK) stubLabel(zdK, 'VIN', { len: 10, width: 1, flagType: 'Power' });

      // Main VIN & VOUT buses (exclude local Power-flagged pins: R1, ZD1, U2, J2 when postLdo)
      wireNetToHorizontalBus('VIN', Y_TOP_BUS, { addPowerFlag: true, width: 2, excludeRefs: ['R1', 'ZD1'] });
      const hasPostLdo = Boolean(calc.spec.postLdoVout);
      wireNetToHorizontalBus('VOUT', Y_TOP_BUS, { addPowerFlag: true, width: 2, excludeRefs: hasPostLdo ? ['U2', 'J2'] : [] });
      if (hasPostLdo) {
        const j2V = pinOf('J2', 'VOUT');
        if (j2V) stubLabel(j2V, 'VOUT', { len: 12, width: 2, flagType: 'Power' });
        const j2G = pinOf('J2', 'GND');
        if (j2G) stubLabel(j2G, 'GND', { len: 12, width: 2, flagType: 'Ground' });
        const u2In = pinOf('U2', 'VOUT');
        if (u2In) stubLabel(u2In, 'VOUT', { len: 12, width: 2, flagType: 'Power' });
        wireNetToHorizontalBus('V3V3', 550, { addPowerFlag: true, width: 2 });
        const r7L = pinOf('R7', 'LED2_A'), led2A = pinOf('LED2', 'LED2_A');
        if (r7L && led2A) {
          g.addPolyline([[r7L.x, r7L.y], [led2A.x, led2A.y]], 'LED2_A', { width: 1 });
          g.addLabel(r7L.x, Math.round(((r7L.y + led2A.y) / 2) / 5) * 5, 'LED2_A', 0);
        }
      }
      // Hardware UVLO EN Divider (R1 -> U1.EN -> R5 -> GND)
      const r1En = pinOf('R1', 'EN'), r1Vin = pinOf('R1', 'VIN'), u1En = pinOf('U1', 'EN'), r5En = pinOf('R5', 'EN');
      if (r1En && u1En) {
        g.addPolyline([[u1En.x, u1En.y], [r1En.x, u1En.y], [r1En.x, r1En.y]], 'EN', { width: 1 });
        if (r5En) g.addPolyline([[r1En.x, u1En.y], [r5En.x, r5En.y]], 'EN', { width: 1 });
        g.addLabel(Math.round(((u1En.x + r1En.x) / 2) / 5) * 5, u1En.y, 'EN', 0);
      }
      if (r1Vin) {
        g.addPolyline([[r1Vin.x, r1Vin.y], [r1Vin.x, r1Vin.y + 12]], 'VIN', { width: 1 });
        g.addFlag('Power', 'VIN', r1Vin.x, r1Vin.y + 12, 0);
      }
      // SW, BST, FB, LED1
      const u1Sw = pinOf('U1', 'SW'), l1Sw = pinOf('L1', 'SW'), c3Sw = pinOf('C3', 'SW');
      if (u1Sw && l1Sw) {
        const ySw = l1Sw.y;
        const exSw = exitPt(u1Sw);
        g.addPolyline([[u1Sw.x, u1Sw.y], exSw, [exSw[0], ySw], [l1Sw.x, ySw], [l1Sw.x, l1Sw.y]], 'SW', { width: 2 });
        g.addLabel(Math.round((u1Sw.x + 25) / 5) * 5, ySw, 'SW', 0);
        if (c3Sw) {
          const c3Ex = exitPt(c3Sw, 10);
          g.addPolyline([[c3Sw.x, c3Sw.y], c3Ex, [c3Ex[0], ySw]], 'SW', { width: 1 });
        }
      }
      const u1Bst = pinOf('U1', 'BST'), c3Bst = pinOf('C3', 'BST');
      if (u1Bst && c3Bst) {
        const exU = exitPt(u1Bst);
        g.addPolyline([[u1Bst.x, u1Bst.y], exU, [exU[0], c3Bst.y], [c3Bst.x, c3Bst.y]], 'BST', { width: 1 });
        g.addLabel(exU[0], c3Bst.y, 'BST', 0);
      }
      const r2Fb = pinOf('R2', 'FB'), r3Fb = pinOf('R3', 'FB'), u1Fb = pinOf('U1', 'FB');
      if (r2Fb && r3Fb && u1Fb) {
        g.addPolyline([[r2Fb.x, r2Fb.y], [r3Fb.x, r3Fb.y]], 'FB', { width: 1 });
        const u1Exit = [u1Fb.x + 22, u1Fb.y];
        g.addPolyline([[r2Fb.x, Y_FB_LANE], [u1Exit[0], Y_FB_LANE], u1Exit, [u1Fb.x, u1Fb.y]], 'FB', { width: 1 });
        g.addLabel(715, Y_FB_LANE, 'FB', 0);
      }
      const r4Led = pinOf('R4', 'LED1_A'), ledA = pinOf('LED1', 'LED1_A');
      if (r4Led && ledA) {
        g.addPolyline([[r4Led.x, r4Led.y], [ledA.x, ledA.y]], 'LED1_A', { width: 1 });
        g.addLabel(r4Led.x, Math.round(((r4Led.y + ledA.y) / 2) / 5) * 5, 'LED1_A', 0);
      }
    } else {
      wireDirectPair(pinOf('J1', 'VIN_RAW'), pinOf('F1', 'VIN_RAW'), 'VIN_RAW', { yChannel: 575, width: 2, stubA: 24, stubB: 0, label: false });
      addCornerLabel(pinOf('J1', 'VIN_RAW'), 24, 575, 'VIN_RAW');
      // Upper VIN bus (excluding R1, which gets its own clean local VIN flag right beside U1.EN!)
      wireNetToHorizontalBus('VIN', Y_TOP_BUS, { addPowerFlag: true, width: 2, excludeRefs: ['R1'] });
      wireNetToHorizontalBus('VOUT', Y_TOP_BUS, { addPowerFlag: true, width: 2 });

      // Local R1 EN pull-up right beside U1.EN (ZERO wrap under U1, ZERO crossing!)
      const r1En = pinOf('R1', 'EN'), r1Vin = pinOf('R1', 'VIN'), u1En = pinOf('U1', 'EN');
      if (r1En && u1En) {
        g.addPolyline([[u1En.x, u1En.y], [r1En.x, u1En.y], [r1En.x, r1En.y]], 'EN', { width: 1 });
        g.addLabel(Math.round(((u1En.x + r1En.x) / 2) / 5) * 5, u1En.y, 'EN', 0);
      }
      if (r1Vin) {
        g.addPolyline([[r1Vin.x, r1Vin.y], [r1Vin.x, r1Vin.y + 12]], 'VIN', { width: 1 });
        g.addFlag('Power', 'VIN', r1Vin.x, r1Vin.y + 12, 0);
      }

      // U1.SW -> staggered left escape -> UP to L1.y (565) -> straight RIGHT to L1.1 + C3.2 drop!
      const u1Sw = pinOf('U1', 'SW'), l1Sw = pinOf('L1', 'SW'), c3Sw = pinOf('C3', 'SW');
      if (u1Sw && l1Sw) {
        const ySw = l1Sw.y;
        const exSw = exitPt(u1Sw);
        g.addPolyline([[u1Sw.x, u1Sw.y], exSw, [exSw[0], ySw], [l1Sw.x, ySw], [l1Sw.x, l1Sw.y]], 'SW', { width: 2 });
        g.addLabel(Math.round((u1Sw.x + 35) / 5) * 5, ySw, 'SW', 0);
        if (c3Sw) {
          const c3Ex = exitPt(c3Sw, 10);
          g.addPolyline([[c3Sw.x, c3Sw.y], c3Ex, [c3Ex[0], ySw]], 'SW', { width: 1 });
        }
      }

      // U1.BST -> staggered right escape (15) -> straight UP into C3.1!
      const u1Bst = pinOf('U1', 'BST'), c3Bst = pinOf('C3', 'BST');
      if (u1Bst && c3Bst) {
        const exU = exitPt(u1Bst);
        g.addPolyline([[u1Bst.x, u1Bst.y], exU, [exU[0], c3Bst.y], [c3Bst.x, c3Bst.y]], 'BST', { width: 1 });
        g.addLabel(exU[0], c3Bst.y, 'BST', 0);
      }

      // R2 <-> R3 vertical divider + clean FB return along Y_FB_LANE (420) -> U1.FB!
      const r2Fb = pinOf('R2', 'FB'), r3Fb = pinOf('R3', 'FB'), u1Fb = pinOf('U1', 'FB');
      if (r2Fb && r3Fb && u1Fb) {
        g.addPolyline([[r2Fb.x, r2Fb.y], [r3Fb.x, r3Fb.y]], 'FB', { width: 1 });
        const u1Exit = [u1Fb.x + 25, u1Fb.y];
        g.addPolyline([[r2Fb.x, Y_FB_LANE], [u1Exit[0], Y_FB_LANE], u1Exit, [u1Fb.x, u1Fb.y]], 'FB', { width: 1 });
        g.addLabel(755, Y_FB_LANE, 'FB', 0);
      }

      // Optional Output Power-Good LED (R4 -> LED1 vertical indicator branch!)
      const r4Led = pinOf('R4', 'LED_A'), ledA = pinOf('LED1', 'LED_A');
      if (r4Led && ledA) {
        g.addPolyline([[r4Led.x, r4Led.y], [ledA.x, ledA.y]], 'LED_A', { width: 1 });
        g.addLabel(r4Led.x, Math.round(((r4Led.y + ledA.y) / 2) / 5) * 5, 'LED_A', 0);
      }
    }
  } else if (topology === 'boost') {
    wireDirectPair(pinOf('J1', 'VIN_RAW'), pinOf('F1', 'VIN_RAW'), 'VIN_RAW', { yChannel: 575, width: 2, stubA: 24, stubB: 0, label: false });
    addCornerLabel(pinOf('J1', 'VIN_RAW'), 24, 575, 'VIN_RAW');
    wireNetToHorizontalBus('VIN', Y_TOP_BUS, { addPowerFlag: true, width: 2, excludeRefs: ['R1'] });
    wireNetToHorizontalBus('VOUT', Y_TOP_BUS, { addPowerFlag: true, width: 2 });

    // Local R1 EN pull-up right beside U1.EN (ZERO wrap under U1!)
    const r1En = pinOf('R1', 'EN'), r1Vin = pinOf('R1', 'VIN'), u1En = pinOf('U1', 'EN');
    if (r1En && u1En) {
      g.addPolyline([[u1En.x, u1En.y], [r1En.x, u1En.y], [r1En.x, r1En.y]], 'EN', { width: 1 });
      g.addLabel(Math.round(((u1En.x + r1En.x) / 2) / 5) * 5, u1En.y, 'EN', 0);
    }
    if (r1Vin) {
      g.addPolyline([[r1Vin.x, r1Vin.y], [r1Vin.x, r1Vin.y + 12]], 'VIN', { width: 1 });
      g.addFlag('Power', 'VIN', r1Vin.x, r1Vin.y + 12, 0);
    }

    // SW connects L1.2 -> D1.A straight across Y=580, with U1.SW tapping cleanly UP at l1Sw.x + 25!
    const l1Sw = pinOf('L1', 'SW'), d1Sw = pinOf('D1', 'SW'), u1Sw = pinOf('U1', 'SW');
    if (l1Sw && d1Sw) {
      const ySw = l1Sw.y;
      g.addPolyline([[l1Sw.x, l1Sw.y], [d1Sw.x, ySw], [d1Sw.x, d1Sw.y]], 'SW', { width: 2 });
      const tapX = Math.round((l1Sw.x + 25) / 5) * 5;
      g.addLabel(tapX + 15, ySw, 'SW', 0);
      if (u1Sw) {
        const ex = exitPt(u1Sw);
        const yTurn = Math.min(ySw, u1Sw.y + 52);
        g.addPolyline([[u1Sw.x, u1Sw.y], ex, [ex[0], yTurn], [tapX, yTurn], [tapX, ySw]], 'SW', { width: 2 });
      }
    }

    const r2Fb = pinOf('R2', 'FB'), r3Fb = pinOf('R3', 'FB'), u1Fb = pinOf('U1', 'FB');
    if (r2Fb && r3Fb && u1Fb) {
      g.addPolyline([[r2Fb.x, r2Fb.y], [r3Fb.x, r3Fb.y]], 'FB', { width: 1 });
      const u1Exit = exitPt(u1Fb);
      g.addPolyline([[r2Fb.x, Y_FB_LANE], [u1Exit[0], Y_FB_LANE], u1Exit, [u1Fb.x, u1Fb.y]], 'FB', { width: 1 });
      g.addLabel(755, Y_FB_LANE, 'FB', 0);
    }
  } else if (topology === 'rectifier') {
    wireDirectPair(pinOf('J1', 'AC_IN'), pinOf('F1', 'AC_IN'), 'AC_IN', { yChannel: 575, width: 2, stubA: 24, stubB: 0, label: false });
    addCornerLabel(pinOf('J1', 'AC_IN'), 24, 575, 'AC_IN');
    wireDirectPair(pinOf('F1', 'AC_L'), pinOf('BR1', 'AC_L'), 'AC_L', { yChannel: 575, width: 2, stubA: 15, stubB: 20, label: false });
    g.addLabel(315, 575, 'AC_L', 0);
    wireDirectPair(pinOf('J1', 'AC_N'), pinOf('BR1', 'AC_N'), 'AC_N', { yChannel: 405, width: 2, stubA: 14, stubB: 32 });
    wireNetToHorizontalBus('VRECT', Y_TOP_BUS, { addPowerFlag: true, width: 2 });
    wireNetToHorizontalBus('VOUT', Y_TOP_BUS, { addPowerFlag: true, width: 2 });
  } else if (topology === 'halfbridge') {
    // Clean modular TI-Industrial Half-Bridge Schematic Wiring (41 components, ZERO tangled cross-zone spiderwebs!)
    const terminalBoard = calc.spec.terminalStyle === 'T44001';
    if (calc.spec.externalSense) {
      for (const item of matchedPinByConn.filter(c => ['J7', 'J8'].includes(c.ref))) {
        stubLabel(item.pin, item.net, {len: 10, width: 1});
      }
    }
    // Zone 1: J4 Header stubs + HIN/LIN input conditioning + J3 12V LED branch
    for (const item of matchedPinByConn.filter((c) => c.ref === 'J4' && c.kind !== 'NC')) {
      if (terminalBoard) {
        stubLabel(item.pin, item.net, {len: 10});
        continue;
      }
      stubLabel(item.pin, item.net, { len: 14, width: 1, flagType: item.net === 'GND' ? 'Ground' : (item.net === 'VCC_12V' ? 'Power' : null) });
    }
    stubLabel(pinOf('R11', 'HIN'), 'HIN', { len: 12 });
    const r11Out = pinOf('R11', 'HIN_IC'), r6Top = pinOf('R6', 'HIN_IC');
    if (r11Out && r6Top) {
      g.addPolyline([[r11Out.x, r11Out.y], [r6Top.x, r11Out.y], [r6Top.x, r6Top.y]], 'HIN_IC', { width: 1 });
      g.addLabel(r6Top.x, r11Out.y, 'HIN_IC', 0);
    }
    stubLabel(pinOf('R12', 'LIN'), 'LIN', { len: 12 });
    const r12Out = pinOf('R12', 'LIN_IC'), r10Top = pinOf('R10', 'LIN_IC');
    if (r12Out && r10Top) {
      g.addPolyline([[r12Out.x, r12Out.y], [r10Top.x, r12Out.y], [r10Top.x, r10Top.y]], 'LIN_IC', { width: 1 });
      g.addLabel(r10Top.x, r12Out.y, 'LIN_IC', 0);
    }
    // J3 -> R8 -> LED1 -> GND
    const j3V = pinOf('J3', 'VCC_12V'), r8V = pinOf('R8', 'VCC_12V'), r8L = pinOf('R8', 'LED1_A'), led1A = pinOf('LED1', 'LED1_A');
    if (terminalBoard && j3V && r8V) {
      g.addPolyline([[j3V.x, j3V.y], [r8V.x, j3V.y], [r8V.x, r8V.y]], 'VCC_12V', {width: 1});
      g.addLabel(j3V.x + 2, j3V.y, 'VCC_12V', 0);
      stubLabel(pinOf('J3', 'GND'), 'GND', {len: 9});
    } else if (j3V && r8V) {
      g.addPolyline([[j3V.x, j3V.y], [r8V.x, j3V.y], [r8V.x, r8V.y]], 'VCC_12V', { width: 1 });
      g.addFlag('Power', 'VCC_12V', Math.round(((j3V.x + r8V.x) / 2) / 5) * 5, j3V.y, 0);
    }
    if (r8L && led1A) {
      g.addPolyline([[r8L.x, r8L.y], [led1A.x, led1A.y]], 'LED1_A', { width: 1 });
      const mid = Math.round(((r8L.x + led1A.x) / 2) / 5) * 5;
      if (terminalBoard) g.addPolyline([[mid, r8L.y], [mid, r8L.y + 27]], 'LED1_A', {width: 1});
      g.addLabel(mid, r8L.y + (terminalBoard ? 27 : 0), 'LED1_A', 0);
    }

    // Zone 2: VCC_12V Decoupling (C6, C7) -> R1 -> D1 -> VB -> C4, C5
    const c6V = pinOf('C6', 'VCC_12V'), c7V = pinOf('C7', 'VCC_12V'), r1V = pinOf('R1', 'VCC_12V');
    if (c6V && c7V && r1V) {
      const yVcc = r1V.y;
      g.addPolyline([[c6V.x, c6V.y], [c6V.x, yVcc], [r1V.x, yVcc]], 'VCC_12V', { width: 2 });
      g.addPolyline([[c7V.x, c7V.y], [c7V.x, yVcc]], 'VCC_12V', { width: 2 });
      g.addFlag('Power', 'VCC_12V', c7V.x, yVcc + 10, 0);
      g.addPolyline([[c7V.x, yVcc], [c7V.x, yVcc + 10]], 'VCC_12V', { width: 2 });
    }
    const r1B = pinOf('R1', 'BOOT_A'), d1A = pinOf('D1', 'BOOT_A');
    if (r1B && d1A) {
      g.addPolyline([[r1B.x, r1B.y], [d1A.x, d1A.y]], 'BOOT_A', { width: 2 });
      g.addLabel(terminalBoard ? r1B.x : Math.round(((r1B.x + d1A.x) / 2) / 5) * 5, r1B.y, 'BOOT_A', 0);
    }
    const d1K = pinOf('D1', 'VB'), c4V = pinOf('C4', 'VB'), c5V = pinOf('C5', 'VB');
    if (d1K && c4V && c5V) {
      const yVb = d1K.y;
      g.addPolyline([[d1K.x, yVb], [c5V.x, yVb], [c5V.x, c5V.y]], 'VB', { width: 2 });
      g.addPolyline([[c4V.x, c4V.y], [c4V.x, yVb]], 'VB', { width: 2 });
      g.addLabel(c4V.x + 15, yVb, 'VB', 0);
    }
    // Bootstrap cap bottom pins (C4, C5) -> local SW label
    const c4S = pinOf('C4', 'SW'), c5S = pinOf('C5', 'SW');
    if (c4S && c5S) {
      g.addPolyline([[c4S.x, c4S.y], [c4S.x, c4S.y - 12], [c5S.x, c4S.y - 12], [c5S.x, c5S.y]], 'SW', { width: 1 });
      g.addLabel(c4S.x + 10, c4S.y - 12, 'SW', 0);
    }
    // EG2106 clean labeled stubs (zero spaghetti!)
    stubLabel(pinOf('U1', 'VCC_12V'), 'VCC_12V', { len: 14, width: 2, flagType: 'Power' });
    stubLabel(pinOf('U1', 'HIN_IC'), 'HIN_IC', { len: terminalBoard ? 36 : 18, width: 1 });
    stubLabel(pinOf('U1', 'LIN_IC'), 'LIN_IC', { len: terminalBoard ? 36 : 18, width: 1 });
    stubLabel(pinOf('U1', 'GND'), 'GND', { len: 14, width: 2, flagType: 'Ground' });
    stubLabel(pinOf('U1', 'VB'), 'VB', { len: 18, width: 2 });
    stubLabel(pinOf('U1', 'HO_DRV'), 'HO_DRV', { len: 18, width: 1 });
    stubLabel(pinOf('U1', 'SW'), 'SW', { len: 18, width: 2 });
    stubLabel(pinOf('U1', 'LO_DRV'), 'LO_DRV', { len: 18, width: 1 });

    // Gate Drive Blocks: (D2 || R2) -> Q1_G -> Q1.G + R4(to SW); (D3 || R3) -> Q2_G -> Q2.G + R5(to Q2_S)
    for (const [dRef, rRef, rpRef, qRef, drvNet, gNet, sNet] of [
      ['D2', 'R2', 'R4', 'Q1', 'HO_DRV', 'Q1_G', 'SW'],
      ['D3', 'R3', 'R5', 'Q2', 'LO_DRV', 'Q2_G', 'Q2_S'],
    ]) {
      const dL = pinOf(dRef, drvNet), rL = pinOf(rRef, drvNet);
      const dR = pinOf(dRef, gNet), rR = pinOf(rRef, gNet);
      const rpT = pinOf(rpRef, gNet), rpB = pinOf(rpRef, sNet), qG = pinOf(qRef, gNet);
      if (dL && rL) {
        const xL = Math.min(dL.x, rL.x) - 10;
        g.addPolyline([[dL.x, dL.y], [xL, dL.y], [xL, rL.y], [rL.x, rL.y]], drvNet, { width: 1 });
        g.addLabel(xL - (terminalBoard ? 37 : 8), Math.round(((dL.y + rL.y) / 2) / 5) * 5, drvNet, 0);
        g.addPolyline([[xL - (terminalBoard ? 37 : 8), Math.round(((dL.y + rL.y) / 2) / 5) * 5], [xL, Math.round(((dL.y + rL.y) / 2) / 5) * 5]], drvNet, { width: 1 });
      }
      if (dR && rR && qG) {
        const xR = Math.max(dR.x, rR.x) + 10;
        g.addPolyline([[dR.x, dR.y], [xR, dR.y], [xR, rR.y], [rR.x, rR.y]], gNet, { width: 1 });
        g.addPolyline([[xR, qG.y], [qG.x, qG.y]], gNet, { width: 1 });
        g.addLabel(xR + 4, qG.y, gNet, 0);
        if (rpT) g.addPolyline([[rpT.x, rpT.y], [rpT.x, qG.y]], gNet, { width: 1 });
      }
      if (rpB) stubLabel(rpB, sNet, { len: 10, width: 1 });
    }

    // Star-Point R13 (GND <-> PGND) & Kelvin ISENSE Filter (Q2_S -> R14 -> C9 -> GND)
    stubLabel(pinOf('R13', 'GND'), 'GND', { len: 12, width: 2, flagType: 'Ground' });
    stubLabel(pinOf('R13', 'PGND'), 'PGND', { len: 12, width: 2, flagType: 'Ground' });
    stubLabel(pinOf('R14', 'Q2_S'), 'Q2_S', { len: 12, width: 1 });
    const r14I = pinOf('R14', 'ISENSE'), c9I = pinOf('C9', 'ISENSE');
    if (r14I && c9I) {
      g.addPolyline([[r14I.x, r14I.y], [c9I.x, r14I.y], [c9I.x, c9I.y]], 'ISENSE', { width: 1 });
      g.addLabel(c9I.x, r14I.y, 'ISENSE', 0);
    }

    // Zone 3 Power Stage: VBUS top rail (Y=635), SW mid-bus, Q2_S shunt bus (Y=360), PGND flags
    const posts = calc.spec.terminalStyle === 'T44001' ? ['J1', 'J5', 'J2', 'J6'] : [];
    for (const ref of posts) {
      const pins = matchedPinByConn.filter(c => c.ref === ref);
      if (pins.length !== 4) throw new Error('Expected four pins on ' + ref);
      const net = pins[0].net;
      const left = Math.min(...pins.map(c => c.pin.x)) - 8;
      const right = Math.max(...pins.map(c => c.pin.x)) + 8;
      const bottom = Math.min(...pins.map(c => c.pin.y)) - 25;
      for (const {pin} of pins) {
        const x = pin.x < (left + right) / 2 ? left : right;
        g.addPolyline([[pin.x, pin.y], [x, pin.y], [x, bottom]], net, {width: 2});
      }
      g.addPolyline([[left, bottom], [right, bottom]], net, {width: 2});
      g.addLabel(left + 9, bottom, net, 0);
    }
    if (terminalBoard) stubLabel(pinOf('R9', 'VBUS'), 'VBUS', {len: 14, flagType: 'Power'});
    wireNetToHorizontalBus('VBUS', 635, { addPowerFlag: true, width: 2, excludeRefs: terminalBoard ? [...posts, 'R9', 'J8'] : posts });
    const q1S = pinOf('Q1', 'SW'), q2D = pinOf('Q2', 'SW'), r7S = pinOf('R7', 'SW'), j2S = pinOf('J2', 'SW');
    if (q1S && q2D) {
      const ySw = Math.round(((q1S.y + q2D.y) / 2) / 5) * 5;
      g.addPolyline([[q1S.x, q1S.y], [q2D.x, q2D.y]], 'SW', { width: 2 });
      if (r7S) {
        g.addPolyline([[q1S.x, ySw], [r7S.x, ySw], [r7S.x, r7S.y]], 'SW', { width: 2 });
        g.addLabel(815, ySw, 'SW', 0);
      }
    }
    if (j2S && !posts.length) {
      // Clean staggered horizontal SW label stub on J2.2 (NEVER drops across J2.1 PGND!)
      stubLabel(j2S, 'SW', { len: 24, width: 2 });
    }
    // RC Snubber R7 -> C8 & HV LED R9 -> LED2
    const r7M = pinOf('R7', 'SNUB_MID'), c8M = pinOf('C8', 'SNUB_MID');
    if (r7M && c8M) {
      g.addPolyline([[r7M.x, r7M.y], [c8M.x, c8M.y]], 'SNUB_MID', { width: 1 });
      g.addLabel(r7M.x, Math.round(((r7M.y + c8M.y) / 2) / 5) * 5, 'SNUB_MID', 0);
    }
    const r9L = pinOf('R9', 'LED2_A'), led2A = pinOf('LED2', 'LED2_A');
    if (r9L && led2A) {
      g.addPolyline([[r9L.x, r9L.y], [led2A.x, led2A.y]], 'LED2_A', { width: 1 });
      g.addLabel(r9L.x, r9L.y, 'LED2_A', 0);
    }

    // Q2.S -> 4x parallel shunts RS1..RS4
    const q2S = pinOf('Q2', 'Q2_S');
    const rsTops = ['RS1', 'RS2', 'RS3', 'RS4'].map((r) => pinOf(r, 'Q2_S')).filter(Boolean);
    if (q2S && rsTops.length) {
      const yShunt = 360;
      const minX = Math.min(q2S.x, ...rsTops.map((p) => p.x));
      const maxX = Math.max(q2S.x, ...rsTops.map((p) => p.x));
      g.addPolyline([[q2S.x, q2S.y], [q2S.x, yShunt]], 'Q2_S', { width: 2 });
      g.addPolyline([[minX, yShunt], [maxX, yShunt]], 'Q2_S', { width: 2 });
      for (const p of rsTops) g.addPolyline([[p.x, p.y], [p.x, yShunt]], 'Q2_S', { width: 2 });
      g.addLabel(minX - 18, yShunt, 'Q2_S', 0);
      g.addPolyline([[minX - 18, yShunt], [minX, yShunt]], 'Q2_S', { width: 1 });
    }

    // All remaining GND pins -> crisp local Ground flags; all PGND power pins -> local PGND Ground flags!
    for (const item of matchedPinByConn.filter((c) => c.net === 'GND' && !['J4', 'U1', 'R13'].includes(c.ref))) {
      if (terminalBoard && item.ref === 'J3') continue;
      stubLabel(item.pin, 'GND', { len: 12, width: 1, flagType: 'Ground' });
    }
    for (const item of matchedPinByConn.filter((c) => c.net === 'PGND' && c.ref !== 'R13' && c.ref !== 'J8' && !posts.includes(c.ref))) {
      if (item.ref === 'J2') {
        // Use clean short PGND label above J2.2 SW stub so Ground symbol never touches SW!
        stubLabel(item.pin, 'PGND', { len: 12, width: 2 });
      } else {
        stubLabel(item.pin, 'PGND', { len: 14, width: 2, flagType: 'Ground' });
      }
    }
  } else {
    wireNetToHorizontalBus('VIN', Y_TOP_BUS, { addPowerFlag: true, width: 2 });
    wireNetToHorizontalBus('VOUT', Y_TOP_BUS, { addPowerFlag: true, width: 2 });
  }

  // Module boxes cleanly ABOVE A4 title block + bottom-left Engineering Design Notes panel!
  const annotations = buildSchematicAnnotations(topology, calc, Y_GND_BUS - 45, Y_TOP_BUS + 62);
  return { ...g.compile(), annotations };
}

function buildSchematicAnnotations(topology, calc, boxMinY, boxMaxY) {
  const h = Math.max(400, boxMaxY - boxMinY);
  const is4L = Number(calc.spec.layers || 2) >= 4;
  const isProBuck = topology === 'buck' && Boolean(calc.spec.reversePolarityMosfet || calc.spec.postLdoVout);
  const specLine = topology === 'halfbridge'
    ? calc.spec.externalSense ? 'PowerEDA HB  |  5A DESIGN TARGET  |  J7 SW LOOP  /  J8 INPUT LOOP  |  NO ONBOARD TRIP' : calc.spec.terminalStyle === 'T44001' ? 'PowerEDA HB / T44001   |   EG2106   |   80V BUS   |   20R TEST   |   EXTERNAL PROTECTION REQUIRED' : `PowerEDA REV4 Industrial Reference | 4-Layer ${calc.spec.vbusMin}~${calc.spec.vbusNom}V / ${calc.spec.iout}A Half-Bridge Driver (EG2106 + Dual 150V/100A MOSFETs)`
    : isProBuck
    ? `PowerEDA Master V13 Dual-Rail Pro | 4-Layer P-MOS Protected BUCK ${calc.spec.vinNom}V -> ${calc.spec.vout}V/${calc.spec.iout}A + ${calc.spec.postLdoVout}V LDO`
    : topology === 'buck'
    ? `PowerEDA Master V12 Reference | ${is4L ? '4-Layer ' : ''}Synchronous BUCK ${calc.spec.vinMin}~${calc.spec.vinMax}V -> ${calc.spec.vout}V / ${calc.spec.iout}A (${calc.spec.fswKHz}kHz)`
    : topology === 'boost'
    ? `PowerEDA Master V12 Reference | Synchronous/Async BOOST ${calc.spec.vinMin}~${calc.spec.vinMax}V -> ${calc.spec.vout}V / ${calc.spec.iout}A (${calc.spec.fswKHz}kHz)`
    : topology === 'rectifier'
    ? `PowerEDA Master V12 Reference | AC ${calc.spec.vacRmsNom}Vrms Bridge Rectifier + Post-LDO -> DC ${calc.spec.regulatedVout}V / ${calc.spec.iout}A`
    : `PowerEDA Master V12 Reference | LDO ${calc.spec.vinNom}V -> ${calc.spec.vout}V / ${calc.spec.iout}A`;

  const boxes = topology === 'halfbridge'
    ? [
        { x: 96,  y: boxMinY, width: 204, height: h, title: '1. Control & 12V Supply', dashed: true, color: '#5B7699' },
        { x: 308, y: boxMinY, width: 410, height: h, title: '2. EG2106 Driver, Bootstrap & Gate Drive', dashed: true, color: '#5B7699' },
        { x: 726, y: boxMinY, width: 414, height: h, title: calc.spec.terminalStyle === 'T44001' ? '3. Half-Bridge Power Stage & M4 Terminals' : '3. 80V/30A Half-Bridge Power Stage', dashed: true, color: '#5B7699' },
      ]
    : topology === 'rectifier'
    ? [
        { x: 96,  y: boxMinY, width: 358, height: h, title: '1. AC Input & Bridge Rectifier', dashed: true, color: '#5B7699' },
        { x: 464, y: boxMinY, width: 282, height: h, title: '2. Surge TVS & Bulk Filter', dashed: true, color: '#5B7699' },
        { x: 756, y: boxMinY, width: 382, height: h, title: '3. Post-LDO & DC Output', dashed: true, color: '#5B7699' },
      ]
    : isProBuck
    ? [
        { x: 96,  y: boxMinY, width: 374, height: h, title: '1. Input, TVS & P-MOS Reverse-Polarity', dashed: true, color: '#5B7699' },
        { x: 478, y: boxMinY, width: 244, height: h, title: '2. Buck Core & UVLO', dashed: true, color: '#5B7699' },
        { x: 730, y: boxMinY, width: 422, height: h, title: '3. 5V Filter/FB & 3.3V Post-LDO Rail', dashed: true, color: '#5B7699' },
      ]
    : [
        { x: 96,  y: boxMinY, width: 420, height: h, title: '1. Input, Overcurrent/OVP & Decoupling', dashed: true, color: '#5B7699' },
        { x: 524, y: boxMinY, width: 274, height: h, title: `2. ${topology.toUpperCase()} Power Stage`, dashed: true, color: '#5B7699' },
        { x: 806, y: boxMinY, width: 334, height: h, title: calc.spec.powerLed ? '3. Output Filter, FB, LED & Port' : '3. Output Filter, Feedback & Port', dashed: true, color: '#5B7699' },
      ];

  // Bottom-Left Industrial Design Notes & Electrical Spec Summary Box (balances A4 Title Block on Bottom-Right!)
  const notesBox = { x: 96, y: 45, width: 342, height: 180, title: '', dashed: false, color: '#475569' };
  const notesLines = topology === 'halfbridge'
    ? calc.spec.externalSense ? [
        'HB / EXTERNAL CURRENT SENSE',
        '1. J1 IN_RAW / J5 PGND     J2 OUT_SW / J6 PGND',
        '2. J3 pin 1 +12V, pin 2 GND. J4 pin 3 NC, pin 5 +12V.',
        '3. J7 pin 1 SW to pin 2 OUT_SW. J8 pin 1 VBUS to pin 2 IN_RAW.',
        '4. Fit a series sensor or a rated link on each port separately.',
        '5. Never link J1-J5 or J2-J6. No onboard overcurrent protection.',
      ] : calc.spec.terminalStyle === 'T44001' ? [
        'HB / T44001    |    ENGINEERING SAMPLE',
        '1. J1 BUS+ / J5 PGND     J2 SW / J6 PGND     J3 12V / GND',
        '2. J4 pin 5 is +12V. ISENSE monitors the low-side shunt only.',
        '3. Use external fuse and fast hardware shutdown. No on-board trip.',
        '4. 20 ohm load test. 30A operation has not been qualified.',
        '5. Fit each M4 post or use the adjacent plated wire pad.',
      ] : [
        'DESIGN NOTES & KEY PARAMETERS (PowerEDA Half-Bridge REV4 | 4L)',
        `1. Power Stage: Vbus=${calc.spec.vbusMin}~${calc.spec.vbusNom}V @ ${calc.spec.iout}A (${calc.operatingPoint.poutMaxW}W), fsw=${calc.spec.fswKHz}kHz`,
        `2. Derating: Dual 150V/100A MOSFETs + SMCJ85A (Vc=137V < 150V) + 160V/250V Caps`,
        `3. Gate & Boot: EG2106 + Real 4.7R/US1M Boot + 10R||B5819W (MCU DeadTime>=${calc.spec.deadTimeMinNs}ns)`,
        `4. Sense & Port: 4x10mR/2W Shunts (2.5mR/8W, 2.25W@30A) + 60A XT60 Connectors`,
        `5. PCB Stackup: 4-Layer 2oz (TOP/IN1-PGND/IN2-VBUS+SW/BOT-PGND), 0 AutoRoute`,
      ]
    : topology === 'buck'
    ? [
        `DESIGN NOTES & KEY PARAMETERS (PowerEDA Master ${isProBuck ? 'V13 Pro | 4L' : `V12${is4L ? ' | 4L' : ''}`})`,
        `1. Input / Output: Vin=${calc.spec.vinMin}~${calc.spec.vinMax}V -> ${calc.spec.vout}V/${calc.spec.iout}A${calc.spec.postLdoVout ? ` + ${calc.spec.postLdoVout}V Post-LDO` : ''}`,
        `2. Protection: PPTC + SMBJ TVS${calc.spec.reversePolarityMosfet ? ' + AOD4185 P-MOS Reverse-Polarity + 12V Zener' : ''}`,
        `3. Mag & Ripple: L1=${calc.inductor.lStdUH}uH (Isat>=${calc.inductor.iSatMinA}A), Est. Ripple=${calc.outputCapacitor.estRippleTotalMv}mV`,
        `4. Control & Test: ${calc.spec.uvloDivider ? 'Hardware UVLO Divider + ' : ''}Ultra-Short FB + Scope Test Points + PWR LEDs`,
        is4L
          ? `5. PCB Stackup: 4-Layer (TOP / IN1-GND / IN2-PWR / BOT-GND), 0 AutoRoute`
          : `5. PCB DFM: 2-Layer, Chamfered VIN/SW/VOUT Copper Islands + Solid GND, 0 AutoRoute`,
      ]
    : topology === 'boost'
    ? [
        'DESIGN NOTES & KEY PARAMETERS (PowerEDA Master V9)',
        `1. Input / Output: Vin=${calc.spec.vinMin}~${calc.spec.vinMax}V (Nom ${calc.spec.vinNom}V) -> Vout=${calc.spec.vout}V @ ${calc.spec.iout}A`,
        `2. Switching & Mag: fsw=${calc.spec.fswKHz}kHz, L1=${calc.inductor.lStdUH}uH, f_RHPZ=${calc.operatingPoint.fRhpzKHz}kHz`,
        `3. Ripple & Feedback: Est. Ripple=${calc.outputCapacitor.estRippleTotalMv}mV, E96 1% Kelvin-Sense at Cout`,
        `4. Protection: Input PPTC Fuse + SMBJ6.0A TVS + 40V/3A Schottky SS34`,
        `5. PCB DFM: Compact D1-C3 Hot Loop, SW<->FB>=50mil, Top/Bot GND Pour`,
      ]
    : [
        'DESIGN NOTES & KEY PARAMETERS (PowerEDA Master V9)',
        `1. AC Input / DC Bus: AC ${calc.spec.vacRmsNom}Vrms -> Rectified Peak ${calc.dcBus?.vdcPeakNom ?? '-'}V`,
        `2. Bulk & Post-LDO: C1=${calc.bulkCapacitor?.stdUF ?? 3300}uF Low-ESR -> Regulated ${calc.spec.regulatedVout ?? calc.spec.vout}V @ ${calc.spec.iout}A`,
        `3. Protection: AC PPTC Fuse + MB6S 600V Bridge + SMBJ18A Surge TVS`,
        `4. Thermal: SOT-223 TAB Top VOUT Copper Island + Thermal Via Array to Bot GND`,
        `5. PCB Safety: AC Creepage >= 20mil (0.51mm), 0 AutoRoute, Verified LCSC BOM`,
      ];

  const texts = [
    { x: 102, y: Math.min(730, boxMaxY + 18), text: specLine, color: '#0F172A', size: 11, bold: true },
    ...boxes.map((b) => ({ x: b.x + 10, y: boxMaxY - 10, text: b.title, color: '#1E3A8A', size: 9, bold: true })),
    ...notesLines.map((line, i) => ({
      x: notesBox.x + 10,
      y: notesBox.y + notesBox.height - 14 - i * 26,
      text: line,
      color: i === 0 ? '#1E3A8A' : '#334155',
      size: i === 0 ? 8.5 : 7.5,
      bold: i === 0,
    })),
  ];
  return { boxes: [...boxes, notesBox], texts };
}

// Match only the original generated strings, preserving user-edited notes.
function buckAnnotationUpdates(before, after) {
  if (before.topology !== 'buck' || after.topology !== 'buck') return [];
  const dynamic = calc => buildSchematicAnnotations('buck', calc, 0, 400).texts
    .filter(({ text }, i) => i === 0 || text.startsWith('1. Input / Output:') || text.startsWith('3. Mag & Ripple:'))
    .map(t => t.text);
  const next = dynamic(after);
  return dynamic(before).map((from, i) => ({ from, to: next[i] })).filter(x => x.from !== x.to);
}

module.exports = { SchematicWireGraph, buildRealSchematicWiring, buckAnnotationUpdates };
