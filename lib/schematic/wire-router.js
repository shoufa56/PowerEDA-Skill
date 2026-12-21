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
    const isConn = key.startsWith('J1:') || key.startsWith('J2:');
    items.sort((a, b) => b.pin.y - a.pin.y);
    items.forEach((it, idx) => {
      const len = items.length === 1 ? 15 : isConn ? (14 + idx * 14) : (15 + idx * 18);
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
  wireNetToHorizontalBus('GND', Y_GND_BUS, { addGndFlags: true, width: 2 });

  if (topology === 'buck') {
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
      g.addLabel(exU[0] + 5, c3Bst.y, 'BST', 0);
    }

    // R2 <-> R3 vertical divider + clean FB return along Y_FB_LANE (420) -> U1.FB!
    const r2Fb = pinOf('R2', 'FB'), r3Fb = pinOf('R3', 'FB'), u1Fb = pinOf('U1', 'FB');
    if (r2Fb && r3Fb && u1Fb) {
      g.addPolyline([[r2Fb.x, r2Fb.y], [r3Fb.x, r3Fb.y]], 'FB', { width: 1 });
      const u1Exit = [u1Fb.x + 25, u1Fb.y];
      g.addPolyline([[r2Fb.x, Y_FB_LANE], [u1Exit[0], Y_FB_LANE], u1Exit, [u1Fb.x, u1Fb.y]], 'FB', { width: 1 });
      g.addLabel(755, Y_FB_LANE, 'FB', 0);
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
  const specLine = topology === 'buck'
    ? `PowerEDA Reference Design | Synchronous BUCK ${calc.spec.vinMin}~${calc.spec.vinMax}V -> ${calc.spec.vout}V / ${calc.spec.iout}A (${calc.spec.fswKHz}kHz)`
    : topology === 'boost'
    ? `PowerEDA Reference Design | Synchronous/Async BOOST ${calc.spec.vinMin}~${calc.spec.vinMax}V -> ${calc.spec.vout}V / ${calc.spec.iout}A (${calc.spec.fswKHz}kHz)`
    : topology === 'rectifier'
    ? `PowerEDA Reference Design | AC ${calc.spec.vacRmsNom}Vrms Bridge Rectifier + Post-LDO -> DC ${calc.spec.regulatedVout}V / ${calc.spec.iout}A`
    : `PowerEDA Reference Design | LDO ${calc.spec.vinNom}V -> ${calc.spec.vout}V / ${calc.spec.iout}A`;

  const boxes = topology === 'rectifier'
    ? [
        { x: 100, y: boxMinY, width: 355, height: h, title: '1. AC Input & Bridge Rectifier', dashed: true, color: '#5B7699' },
        { x: 465, y: boxMinY, width: 280, height: h, title: '2. Surge TVS & Bulk Filter', dashed: true, color: '#5B7699' },
        { x: 755, y: boxMinY, width: 375, height: h, title: '3. Post-LDO & DC Output', dashed: true, color: '#5B7699' },
      ]
    : [
        { x: 100, y: boxMinY, width: 395, height: h, title: '1. Input, Overcurrent/OVP & Decoupling', dashed: true, color: '#5B7699' },
        { x: 505, y: boxMinY, width: 315, height: h, title: `2. ${topology.toUpperCase()} Power Stage`, dashed: true, color: '#5B7699' },
        { x: 830, y: boxMinY, width: 300, height: h, title: '3. Output Filter, Feedback & Port', dashed: true, color: '#5B7699' },
      ];

  // Bottom-Left Industrial Design Notes & Electrical Spec Summary Box (balances A4 Title Block on Bottom-Right!)
  const notesBox = { x: 100, y: 45, width: 335, height: 180, title: '', dashed: false, color: '#475569' };
  const notesLines = topology === 'buck'
    ? [
        'DESIGN NOTES & KEY PARAMETERS (PowerEDA Master V9)',
        `1. Input / Output: Vin=${calc.spec.vinMin}~${calc.spec.vinMax}V (Nom ${calc.spec.vinNom}V) -> Vout=${calc.spec.vout}V @ ${calc.spec.iout}A`,
        `2. Switching & Mag: fsw=${calc.spec.fswKHz}kHz, L1=${calc.inductor.lStdUH}uH (Ipk=${calc.inductor.iPeakA}A, Isat>=${calc.inductor.iSatMinA}A)`,
        `3. Ripple & Feedback: Est. Ripple=${calc.outputCapacitor.estRippleTotalMv}mV, E96 1% Kelvin-Sense at Cout`,
        `4. Protection: Input PPTC Fuse + SMBJ TVS Overvoltage Clamping`,
        `5. PCB DFM: 2-Layer, Top VIN/SW/VOUT Copper Islands + Solid GND Pour, 0 AutoRoute`,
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

module.exports = { SchematicWireGraph, buildRealSchematicWiring };
