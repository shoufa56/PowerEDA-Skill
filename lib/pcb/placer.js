'use strict';

/**
 * Power-Electronics Modular, Symmetric & Hand-Solderable PCB Floorplanner (mil coordinates, [0..W, 0..H]).
 *
 * v5 Real-BBox Zero-Overlap Standards (verified directly against JLCEDA Pro getPrimitivesBBox):
 *  1. Every component position is computed from TRUE LCSC footprint physical body widths (including
 *     KF301 316x434mil housing, SWPA8040 381x326mil body, 16YXF3300 640x640mil cylinder, SMBJ, SOT-223, 1206).
 *  2. Guaranteed >= 55-85 mil (1.4-2.2 mm) body-to-body clearance between EVERY pair of adjacent components
 *     for effortless hand-soldering, SMT rework, and zero silkscreen/courtyard collision!
 *  3. Laser-aligned horizontal power highway (ALL top power pads aligned to within 1 mil!) + 4 symmetric M3 NPTH holes.
 *  4. Explicit `orient` polarity guards verified live against real LCSC pads + explicit `labelSide` hints
 *     for upright, non-overlapping Top Silkscreen Designator placement.
 *  5. Dedicated Top-Layer high-current power copper pours + full Solid Bottom GND Reference Plane + symmetric thermal vias.
 */

function makeCornerMountingHoles(board, insetX = 145, insetY = 145) {
  const { x0, y0, width: w, height: h } = board;
  // Standard M3 screw NPTH: 3.2mm (126 mil) drill, 115 mil keepout courtyard radius
  return [
    { id: 'MH1', x: x0 + insetX,     y: y0 + insetY,     drillMil: 126, padMil: 126, keepoutMil: 115 },
    { id: 'MH2', x: x0 + w - insetX, y: y0 + insetY,     drillMil: 126, padMil: 126, keepoutMil: 115 },
    { id: 'MH3', x: x0 + insetX,     y: y0 + h - insetY, drillMil: 126, padMil: 126, keepoutMil: 115 },
    { id: 'MH4', x: x0 + w - insetX, y: y0 + h - insetY, drillMil: 126, padMil: 126, keepoutMil: 115 },
  ];
}

function buildPowerPlacementPlan(topology, calc) {
  switch (String(topology).toLowerCase()) {
    case 'buck':
      return planBuckPlacement(calc);
    case 'boost':
      return planBoostPlacement(calc);
    case 'rectifier':
      return planRectifierPlacement(calc);
    case 'ldo':
      return planLdoPlacement(calc);
    default:
      throw new Error(`No PCB placement plan for topology: ${topology}`);
  }
}

function planBuckPlacement(calc) {
  // Spacious, solder-friendly 2880 x 1380 mil (73.2mm x 35.1mm) power board — laser-aligned on Y_PWR = 720 mil!
  // Every adjacent body gap >= 56 mil (1.42mm) even after 3A ECO upgrades C4/C5 from 0805 to 1206!
  const board = { x0: 0, y0: 0, width: 2880, height: 1380 };
  const iout = calc?.spec?.iout ?? 2;
  const vout = calc?.spec?.vout ?? 5;
  const vin = calc?.spec?.vinNom ?? 12;

  return {
    topology: 'buck',
    board,
    mountingHoles: makeCornerMountingHoles(board, 145, 145),
    placements: {
      // Zone 1: Input Terminal & Overcurrent/OVP Protection (J1: 67..383, F1: 455..681, D1: 753..907 -> >= 72mil gaps!)
      J1: { x: 225,  y: 622, rotation: 270, zone: 'input',      orient: { topNet: 'VIN_RAW', bottomNet: 'GND' }, labelSide: 'left' },
      F1: { x: 568,  y: 720, rotation: 0,   zone: 'protection', orient: { leftNet: 'VIN_RAW', rightNet: 'VIN' }, labelSide: 'top' },
      D1: { x: 830,  y: 635, rotation: 270, zone: 'protection', orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 2: Input Decoupling Bank (C1: 974..1066, C2: 1127..1193 -> >= 61mil gaps, C2<->U1 = 165mil hot loop PASS!)
      C1: { x: 1020, y: 660, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      C2: { x: 1160, y: 689, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 3: Buck Switching Core (U1: 1254..1396, C3: 1452..1518, L1: 1584..1966 -> >= 56-66mil gaps!)
      U1: { x: 1325, y: 675, rotation: 180, zone: 'ic',         labelSide: 'top_high' },
      C3: { x: 1485, y: 660, rotation: 90,  zone: 'boot',       orient: { topNet: 'SW',      bottomNet: 'BST' }, labelSide: 'bottom' },
      L1: { x: 1775, y: 760, rotation: 180, zone: 'inductor',   orient: { leftNet: 'SW',      rightNet: 'VOUT' }, labelSide: 'top' },
      // Zone 4: Output Capacitor Bank (C4: 2029..2121, C5: 2184..2276, C6: 2337..2403 -> >= 61mil gaps even for 1206!)
      C4: { x: 2075, y: iout >= 2.5 ? 660 : 680, rotation: 90, zone: 'cout', orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      C5: { x: 2230, y: iout >= 2.5 ? 660 : 680, rotation: 90, zone: 'cout', orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      C6: { x: 2370, y: 689, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 5: Output Terminal (J2: 2487..2803 -> 84mil clear of C6 AND 77mil inside right edge!)
      J2: { x: 2645, y: 622, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'right' },
      // Zone 6: Quiet Control & Feedback Block (Lower Half, cleanly separated >= 95mil from main row!)
      R1: { x: 1215, y: 455, rotation: 90,  zone: 'control',    orient: { topNet: 'VIN',     bottomNet: 'EN' },  labelSide: 'left' },
      R3: { x: 1705, y: 340, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'GND',    rightNet: 'FB' },  labelSide: 'bottom' },
      R2: { x: 1915, y: 340, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'FB',     rightNet: 'VOUT' }, labelSide: 'bottom' },
    },
    topPours: [
      { label: 'PWR_VIN_TOP',  net: 'VIN',  x0: 760,  y0: 700, x1: 1220, y1: 1080 },
      { label: 'PWR_VOUT_TOP', net: 'VOUT', x0: 2020, y0: 700, x1: 2420, y1: 1080 },
    ],
    thermalViaZones: [
      { label: 'U1_GND_THERMAL',  net: 'GND', cx: 1345, cy: 1090, cols: 4, rows: 2, pitch: 60 },
      { label: 'CIN_GND_RETURN',  net: 'GND', cx: 920,  cy: 340,  cols: 3, rows: 1, pitch: 80 },
      { label: 'COUT_GND_RETURN', net: 'GND', cx: 2220, cy: 400,  cols: 3, rows: 1, pitch: 85 },
    ],
    silkscreenLabels: [
      { text: `PowerEDA BUCK ${vin}V->${vout}V ${iout}A`, x: 1440, y: 1295, size: 48 },
      { text: '+VIN',  x: 225,  y: 895, size: 36 },
      { text: 'GND',   x: 225,  y: 345, size: 36 },
      { text: '+VOUT', x: 2645, y: 895, size: 36 },
      { text: 'GND',   x: 2645, y: 345, size: 36 },
    ],
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 190 }],
    hotLoopRefs: ['C2', 'U1'],
  };
}

function planBoostPlacement(calc) {
  // Spacious, solder-friendly 2650 x 1380 mil (67.3mm x 35.1mm) Boost board — laser-aligned on Y_PWR = 720 mil!
  // Every adjacent body gap >= 55 mil (1.40mm), AND D1<->C3 hot loop = 223.6 mil <= 225 mil PASS!
  const board = { x0: 0, y0: 0, width: 2650, height: 1380 };
  const iout = calc?.spec?.iout ?? 0.5;
  const vout = calc?.spec?.vout ?? 12;
  const vin = calc?.spec?.vinNom ?? 5;

  return {
    topology: 'boost',
    board,
    mountingHoles: makeCornerMountingHoles(board, 145, 145),
    placements: {
      // Zone 1: Input & Protection (J1: 67..383, F1: 455..681, D2: 753..907 -> >= 72mil gaps!)
      J1: { x: 225,  y: 622, rotation: 270, zone: 'input',      orient: { topNet: 'VIN_RAW', bottomNet: 'GND' }, labelSide: 'left' },
      F1: { x: 568,  y: 720, rotation: 0,   zone: 'protection', orient: { leftNet: 'VIN_RAW', rightNet: 'VIN' }, labelSide: 'top' },
      D2: { x: 830,  y: 635, rotation: 270, zone: 'protection', orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 2: Input Decoupling (C1: 976..1054, C2: 1117..1183 -> >= 63mil gaps!)
      C1: { x: 1015, y: 680, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      C2: { x: 1150, y: 689, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 3: Boost Switching Core (L1: 1250..1440, U1: 1424..1566 cleanly below, D1: 1529..1781 -> >= 65-89mil gaps!)
      L1: { x: 1345, y: 745, rotation: 0,   zone: 'inductor',   orient: { leftNet: 'VIN',     rightNet: 'SW' },  labelSide: 'top' },
      U1: { x: 1495, y: 535, rotation: 0,   zone: 'ic',         labelSide: 'right_clear' },
      R1: { x: 1265, y: 455, rotation: 90,  zone: 'control',    orient: { topNet: 'VIN',     bottomNet: 'EN' },  labelSide: 'left' },
      // Zone 4: Tight Output Hot Loop (D1: 1529..1781, C3: 1836..1914 -> 55mil solder gap & 223.6mil hot-loop PASS!)
      D1: { x: 1655, y: 720, rotation: 180, zone: 'diode',      orient: { leftNet: 'SW',      rightNet: 'VOUT' }, labelSide: 'top' },
      C3: { x: 1875, y: 680, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      C4: { x: 2015, y: 680, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      C5: { x: 2145, y: 689, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 5: Output Terminal (J2: 2257..2573 -> 79mil clear of C5 AND 77mil inside right edge!)
      J2: { x: 2415, y: 622, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'right' },
      // Zone 6: Quiet Feedback Block
      R3: { x: 1645, y: 315, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'GND',    rightNet: 'FB' },  labelSide: 'bottom' },
      R2: { x: 1855, y: 315, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'FB',     rightNet: 'VOUT' }, labelSide: 'bottom' },
    },
    topPours: [
      { label: 'PWR_VIN_TOP',  net: 'VIN',  x0: 760,  y0: 700, x1: 1210, y1: 1080 },
      { label: 'PWR_VOUT_TOP', net: 'VOUT', x0: 1830, y0: 700, x1: 2195, y1: 1080 },
    ],
    thermalViaZones: [
      { label: 'U1_GND_THERMAL',   net: 'GND', cx: 1495, cy: 335, cols: 3, rows: 1, pitch: 65 },
      { label: 'COUT_HOTLOOP_GND', net: 'GND', cx: 2050, cy: 405, cols: 3, rows: 2, pitch: 75 },
    ],
    silkscreenLabels: [
      { text: `PowerEDA BOOST ${vin}V->${vout}V ${iout}A`, x: 1325, y: 1295, size: 48 },
      { text: '+VIN',  x: 225,  y: 895, size: 36 },
      { text: 'GND',   x: 225,  y: 345, size: 36 },
      { text: '+VOUT', x: 2415, y: 895, size: 36 },
      { text: 'GND',   x: 2415, y: 345, size: 36 },
    ],
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 140 }],
    hotLoopRefs: ['D1', 'C3'],
  };
}

function planRectifierPlacement(calc) {
  // Spacious, solder-friendly 3260 x 1560 mil (82.8mm x 39.6mm) AC->DC Rectifier+LDO board!
  // Accommodates 16mm (640mil) 3300uF electrolytic cap + SOT-223 + MB6S with >= 58 mil (1.47mm) gap EVERYWHERE!
  const board = { x0: 0, y0: 0, width: 3260, height: 1560 };
  const vac = calc?.spec?.vacRmsNom ?? 9;
  const vout = calc?.spec?.regulatedVout ?? 5;
  const iout = calc?.spec?.iout ?? 0.5;

  return {
    topology: 'rectifier',
    board,
    mountingHoles: makeCornerMountingHoles(board, 155, 155),
    placements: {
      // Zone 1: AC Safety Input Zone (J1: 72..388, F1: 462..688, BR1: 762..1098 -> >= 74mil gaps!)
      J1:  { x: 230,  y: 742, rotation: 270, zone: 'input',      orient: { topNet: 'AC_IN',  bottomNet: 'AC_N' }, labelSide: 'left' },
      F1:  { x: 575,  y: 840, rotation: 0,   zone: 'protection', orient: { leftNet: 'AC_IN', rightNet: 'AC_L' }, labelSide: 'top' },
      BR1: { x: 930,  y: 750, rotation: 270, zone: 'bridge',     labelSide: 'top' },
      // Zone 2: DC Bus Surge Protection & 16mm Bulk Electrolytic Filter (D1: 1178..1332, C1: 1415..2055 -> >= 80mil gaps!)
      D1:  { x: 1255, y: 755, rotation: 270, zone: 'protection', orient: { topNet: 'VRECT',  bottomNet: 'GND' },  labelSide: 'top' },
      C1:  { x: 1735, y: 690, rotation: 90,  zone: 'bulk',       orient: { topNet: 'VRECT',  bottomNet: 'GND' },  labelSide: 'top' },
      // Zone 3: Post-LDO Thermal & Filtering Zone (C2: 2142..2208, U1: 2268..2542, C3: 2606..2684, C4: 2742..2808, J2: 2867..3183)
      C2:  { x: 2175, y: 809, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VRECT',  bottomNet: 'GND' },  labelSide: 'top' },
      U1:  { x: 2405, y: 775, rotation: 90,  zone: 'ic',         labelSide: 'top' },
      C3:  { x: 2645, y: 745, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',   bottomNet: 'GND' },  labelSide: 'top' },
      C4:  { x: 2775, y: 754, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',   bottomNet: 'GND' },  labelSide: 'top' },
      J2:  { x: 3025, y: 687, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT',   bottomNet: 'GND' },  labelSide: 'right' },
    },
    topPours: [
      { label: 'PWR_VRECT_TOP',  net: 'VRECT', x0: 1180, y0: 820, x1: 1380, y1: 1180 },
      { label: 'LDO_THERM_VOUT', net: 'VOUT',  x0: 2265, y0: 420, x1: 2545, y1: 680 },
    ],
    thermalViaZones: [
      { label: 'BR1_THERMAL_GND', net: 'GND', cx: 1050, cy: 400, cols: 3, rows: 1, pitch: 75 },
      { label: 'LDO_THERMAL_GND', net: 'GND', cx: 2405, cy: 265, cols: 4, rows: 2, pitch: 65 },
      { label: 'LDO_GND_RETURN',  net: 'GND', cx: 2710, cy: 430, cols: 2, rows: 1, pitch: 75 },
    ],
    silkscreenLabels: [
      { text: `PowerEDA AC${vac}V->DC${vout}V ${iout}A`, x: 1630, y: 1475, size: 50 },
      { text: 'AC_IN', x: 230,  y: 1020, size: 36 },
      { text: 'AC_N',  x: 230,  y: 465,  size: 36 },
      { text: '+VOUT', x: 3025, y: 965,  size: 36 },
      { text: 'GND',   x: 3025, y: 410,  size: 36 },
    ],
    emiKeepoutCenters: [],
    hotLoopRefs: ['C2', 'U1'],
  };
}

function planLdoPlacement(calc) {
  const board = { x0: 0, y0: 0, width: 2150, height: 1200 };
  const vin = calc?.spec?.vinNom ?? 5;
  const vout = calc?.spec?.vout ?? 3.3;
  const iout = calc?.spec?.iout ?? 0.5;

  return {
    topology: 'ldo',
    board,
    mountingHoles: makeCornerMountingHoles(board, 140, 140),
    placements: {
      J1: { x: 225,  y: 600, rotation: 270, zone: 'input',      orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'left' },
      D1: { x: 545,  y: 615, rotation: 270, zone: 'protection', orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'top' },
      C1: { x: 745,  y: 655, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'top' },
      C2: { x: 885,  y: 665, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'top' },
      U1: { x: 1125, y: 640, rotation: 90,  zone: 'ic',         labelSide: 'top' },
      C3: { x: 1385, y: 655, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      C4: { x: 1525, y: 665, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      J2: { x: 1925, y: 600, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'right' },
    },
    topPours: [
      { label: 'LDO_THERM_VOUT', net: 'VOUT', x0: 985, y0: 320, x1: 1265, y1: 540 },
    ],
    thermalViaZones: [
      { label: 'LDO_THERMAL_GND', net: 'GND', cx: 1125, cy: 200, cols: 3, rows: 1, pitch: 65 },
      { label: 'LDO_GND_RETURN',  net: 'GND', cx: 1455, cy: 360, cols: 3, rows: 1, pitch: 75 },
    ],
    silkscreenLabels: [
      { text: `PowerEDA LDO ${vin}V->${vout}V ${iout}A`, x: 1075, y: 1120, size: 44 },
    ],
    emiKeepoutCenters: [],
    hotLoopRefs: ['C2', 'U1'],
  };
}

module.exports = { buildPowerPlacementPlan, makeCornerMountingHoles };
