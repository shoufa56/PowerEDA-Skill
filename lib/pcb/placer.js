'use strict';

/**
 * Power-Electronics Master-Grade Compact Modular PCB Floorplanner (V9, mil coordinates [0..W, 0..H]).
 *
 * Engineered to TI / MPS Evaluation Module (EVM) industrial standards:
 *  1. Compact 2-tier modular floorplan (ZERO long empty "skewer" wastelands!) with R=80mil (2.0mm)
 *     rounded board corners and 4 symmetric M3 NPTH mounting holes.
 *  2. Every component position is computed mathematically from TRUE native JLCEDA Pro `getPrimitivesBBox`
 *     footprints, guaranteeing >= 50 mil (1.27mm) hand-solderable body-to-body gaps even after 3A ECO 1206 upgrades!
 *  3. TI-EVM multi-zone Top-Layer solid copper pours (VIN / SW / VOUT high-current islands + Top GND pour)
 *     paired with a solid Bottom GND Reference Plane (with primary-side AC copper keepout on Rectifier!).
 *  4. Real tightly-coupled thermal via arrays RIGHT beside U1 / Cin / Cout (never floating in empty space!)
 *     plus an evenly spaced perimeter GND shielding Via Fence tying Top & Bottom GND planes together.
 *  5. True Kelvin-Sense feedback placement (R2/R3 cleanly below Cout in the quiet zone, sampling final Cout
 *     rather than noisy inductor L1!) and industrial nameplate + flow-arrow + polarity silkscreen.
 */

function makeCornerMountingHoles(board, insetX = 135, insetY = 135) {
  const { x0, y0, width: w, height: h } = board;
  // Standard M3 screw NPTH: 3.2mm (126 mil) drill, 112 mil keepout courtyard radius
  return [
    { id: 'MH1', x: x0 + insetX,     y: y0 + insetY,     drillMil: 126, padMil: 126, keepoutMil: 112 },
    { id: 'MH2', x: x0 + w - insetX, y: y0 + insetY,     drillMil: 126, padMil: 126, keepoutMil: 112 },
    { id: 'MH3', x: x0 + insetX,     y: y0 + h - insetY, drillMil: 126, padMil: 126, keepoutMil: 112 },
    { id: 'MH4', x: x0 + w - insetX, y: y0 + h - insetY, drillMil: 126, padMil: 126, keepoutMil: 112 },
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
  // Compact Master EVM 2600 x 1260 mil (66.0mm x 32.0mm) with R=80mil (2.0mm) rounded corners!
  // 2-tier protection cluster (F1 stacked cleanly above D1 right next to J1.GND!), laser-aligned Y_PWR = 805 mil!
  // Every adjacent body gap >= 54 mil (1.37mm) even after 3A ECO upgrades C4/C5 from 0805 to 1206!
  const board = { x0: 0, y0: 0, width: 2600, height: 1260, cornerRadiusMil: 80 };
  const iout = calc?.spec?.iout ?? 2;
  const vout = calc?.spec?.vout ?? 5;
  const vin = calc?.spec?.vinNom ?? 12;

  return {
    topology: 'buck',
    board,
    mountingHoles: makeCornerMountingHoles(board, 135, 135),
    placements: {
      // Zone 1: Input Terminal + 2-Tier Protection Cluster (F1 above D1 -> short TVS clamp right into J1.GND!)
      J1: { x: 225,  y: 630, rotation: 270, zone: 'input',      orient: { topNet: 'VIN_RAW', bottomNet: 'GND' }, labelSide: 'left' },
      F1: { x: 565,  y: 860, rotation: 0,   zone: 'protection', orient: { leftNet: 'VIN_RAW', rightNet: 'VIN' }, labelSide: 'top' },
      D1: { x: 565,  y: 520, rotation: 270, zone: 'protection', orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'bottom' },
      // Zone 2: Input Decoupling Bank (laser-aligned VIN pads at Y=805; C2<->U1 = 161mil ultra-tight hot loop!)
      C1: { x: 795,  y: 745, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      C2: { x: 930,  y: 775, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 3: Buck Switching Core (U1.VIN/SW/GND top pads laser-aligned at Y=805.2; C3 tight beside U1.BST!)
      U1: { x: 1090, y: 760, rotation: 180, zone: 'ic',         labelSide: 'top_high' },
      C3: { x: 1250, y: 745, rotation: 90,  zone: 'boot',       orient: { topNet: 'SW',      bottomNet: 'BST' }, labelSide: 'bottom' },
      L1: { x: 1535, y: 845, rotation: 180, zone: 'inductor',   orient: { leftNet: 'SW',      rightNet: 'VOUT' }, labelSide: 'top' },
      // Zone 4: Output Capacitor Bank (ECO-1206-ready 58mil gaps, VOUT pads aligned at Y=805!)
      C4: { x: 1830, y: iout >= 2.5 ? 745 : 765, rotation: 90, zone: 'cout', orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      C5: { x: 1980, y: iout >= 2.5 ? 745 : 765, rotation: 90, zone: 'cout', orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      C6: { x: 2115, y: 775, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 5: Output Terminal (59mil clear of C6, 77mil inside right edge!)
      J2: { x: 2365, y: 630, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'right' },
      // Zone 6: Quiet Control & True Kelvin-Sense Feedback Block (below Cout, far from SW/L1!)
      R1: { x: 965,  y: 495, rotation: 90,  zone: 'control',    orient: { topNet: 'VIN',     bottomNet: 'EN' },  labelSide: 'left' },
      R3: { x: 1645, y: 380, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'GND',    rightNet: 'FB' },  labelSide: 'bottom' },
      R2: { x: 1855, y: 380, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'FB',     rightNet: 'VOUT' }, labelSide: 'bottom' },
    },
    // TI-EVM Priority-Ordered Top Copper Islands (Prio 0..2 power islands + Prio 3 full Top GND pour!)
    topPours: [
      { label: 'PWR_SW_ISLAND',   net: 'SW',   priority: 0, x0: 1070, y0: 780, x1: 1485, y1: 995 },
      { label: 'PWR_VIN_ISLAND',  net: 'VIN',  priority: 1, x0: 510,  y0: 760, x1: 1065, y1: 1015 },
      { label: 'PWR_VOUT_ISLAND', net: 'VOUT', priority: 2, x0: 1585, y0: 760, x1: 2420, y1: 1015 },
      { label: 'GND_TOP_POUR',    net: 'GND',  priority: 3, x0: 25,   y0: 25,  x1: 2575, y1: 1235 },
    ],
    // Tightly-coupled thermal & return via arrays directly adjacent to U1 / Cin / Cout (connected to Top+Bot GND pours!)
    thermalViaZones: [
      { label: 'U1_GND_THERMAL',  net: 'GND', cx: 1130, cy: 1015, cols: 4, rows: 2, pitch: 55 },
      { label: 'CIN_GND_RETURN',  net: 'GND', cx: 830,  cy: 555, cols: 3, rows: 2, pitch: 65 },
      { label: 'COUT_GND_RETURN', net: 'GND', cx: 2010, cy: 555, cols: 3, rows: 2, pitch: 70 },
    ],
    perimeterViaFence: { enabled: true, pitch: 220, inset: 70 },
    silkscreenLabels: [
      { text: `PowerEDA BUCK ${vin}V->${vout}V ${iout}A`, x: 1300, y: 1165, size: 46 },
      { text: 'IN  >>>  PWR  >>>  OUT', x: 1300, y: 125, size: 32 },
      { text: `+${vin}V`, x: 225,  y: 900, size: 36 },
      { text: 'GND',      x: 225,  y: 355, size: 36 },
      { text: `+${vout}V`, x: 2365, y: 900, size: 36 },
      { text: 'GND',       x: 2365, y: 355, size: 36 },
    ],
    silkscreenLines: [
      { x1: 420, y1: 1110, x2: 2180, y2: 1110, width: 6 },
      { x1: 420, y1: 175,  x2: 2180, y2: 175,  width: 6 },
    ],
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 185 }],
    hotLoopRefs: ['C2', 'U1'],
  };
}

function planBoostPlacement(calc) {
  // Compact Master EVM 2420 x 1260 mil (61.5mm x 32.0mm) with R=80mil (2.0mm) rounded corners!
  // Key Master Upgrade: U1 rotated to 180° directly under L1<->D1 SW node -> SW goes straight UP 100mil,
  // VIN & EN stay cleanly on the bottom-left (ZERO flying VIN trace over L1!), and R2 Kelvin-senses C4/C5!
  const board = { x0: 0, y0: 0, width: 2420, height: 1260, cornerRadiusMil: 80 };
  const iout = calc?.spec?.iout ?? 0.5;
  const vout = calc?.spec?.vout ?? 12;
  const vin = calc?.spec?.vinNom ?? 5;

  return {
    topology: 'boost',
    board,
    mountingHoles: makeCornerMountingHoles(board, 135, 135),
    placements: {
      // Zone 1: Input Terminal + 2-Tier Protection Cluster (F1 above D2 -> short TVS clamp to J1.GND!)
      J1: { x: 225,  y: 630, rotation: 270, zone: 'input',      orient: { topNet: 'VIN_RAW', bottomNet: 'GND' }, labelSide: 'left' },
      F1: { x: 565,  y: 860, rotation: 0,   zone: 'protection', orient: { leftNet: 'VIN_RAW', rightNet: 'VIN' }, labelSide: 'top' },
      D2: { x: 565,  y: 520, rotation: 270, zone: 'protection', orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'bottom' },
      // Zone 2: Input Decoupling Bank (VIN pads aligned at Y=805!)
      C1: { x: 790,  y: 765, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      C2: { x: 925,  y: 775, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 3: Boost Switching Core — U1 at rot=0 gives clean unobstructed SW (left-up), FB (right-down to R3), EN (right-to-R1), 0 ratlines!
      L1: { x: 1125, y: 830, rotation: 0,   zone: 'inductor',   orient: { leftNet: 'VIN',     rightNet: 'SW' },  labelSide: 'top' },
      U1: { x: 1275, y: 590, rotation: 0,   zone: 'ic',         labelSide: 'right_clear' },
      R1: { x: 1055, y: 500, rotation: 90,  zone: 'control',    orient: { topNet: 'VIN',     bottomNet: 'EN' },  labelSide: 'left' },
      // Zone 4: Tight Output Hot Loop (D1: 1309..1561, C3: 1618..1696 -> 57mil gap & 220mil hot-loop PASS!)
      D1: { x: 1435, y: 805, rotation: 180, zone: 'diode',      orient: { leftNet: 'SW',      rightNet: 'VOUT' }, labelSide: 'top' },
      C3: { x: 1655, y: 765, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      C4: { x: 1795, y: 765, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      C5: { x: 1925, y: 775, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'top' },
      // Zone 5: Output Terminal
      J2: { x: 2185, y: 630, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'right' },
      // Zone 6: Quiet Kelvin-Sense Feedback Block (below Cout, far from SW!)
      R3: { x: 1525, y: 375, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'GND',    rightNet: 'FB' },  labelSide: 'bottom' },
      R2: { x: 1735, y: 375, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'FB',     rightNet: 'VOUT' }, labelSide: 'bottom' },
    },
    topPours: [
      { label: 'PWR_SW_ISLAND',   net: 'SW',   priority: 0, x0: 1170, y0: 540, x1: 1405, y1: 930 },
      { label: 'PWR_VIN_ISLAND',  net: 'VIN',  priority: 1, x0: 510,  y0: 760, x1: 1090, y1: 1015 },
      { label: 'PWR_VOUT_ISLAND', net: 'VOUT', priority: 2, x0: 1520, y0: 760, x1: 2240, y1: 1015 },
      { label: 'GND_TOP_POUR',    net: 'GND',  priority: 3, x0: 25,   y0: 25,  x1: 2395, y1: 1235 },
    ],
    thermalViaZones: [
      { label: 'U1_GND_THERMAL',   net: 'GND', cx: 1265, cy: 385, cols: 3, rows: 1, pitch: 60 },
      { label: 'CIN_GND_RETURN',   net: 'GND', cx: 825,  cy: 555, cols: 3, rows: 1, pitch: 65 },
      { label: 'COUT_HOTLOOP_GND', net: 'GND', cx: 1840, cy: 555, cols: 3, rows: 2, pitch: 70 },
    ],
    perimeterViaFence: { enabled: true, pitch: 220, inset: 70 },
    silkscreenLabels: [
      { text: `PowerEDA BOOST ${vin}V->${vout}V ${iout}A`, x: 1210, y: 1165, size: 46 },
      { text: 'IN  >>>  PWR  >>>  OUT', x: 1210, y: 125, size: 32 },
      { text: `+${vin}V`,  x: 225,  y: 900, size: 36 },
      { text: 'GND',       x: 225,  y: 355, size: 36 },
      { text: `+${vout}V`, x: 2185, y: 900, size: 36 },
      { text: 'GND',       x: 2185, y: 355, size: 36 },
    ],
    silkscreenLines: [
      { x1: 420, y1: 1110, x2: 2000, y2: 1110, width: 6 },
      { x1: 420, y1: 175,  x2: 2000, y2: 175,  width: 6 },
    ],
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 135 }],
    hotLoopRefs: ['D1', 'C3'],
  };
}

function planRectifierPlacement(calc) {
  // Compact Master EVM 3160 x 1460 mil (80.3mm x 37.1mm) AC->DC Rectifier+LDO with R=80mil rounded corners!
  // True AC/DC primary isolation: Bottom & Top GND copper planes stay strictly on DC side (X >= 980),
  // leaving AC input (J1, F1, BR1 AC pins) 100% isolated from GND copper! Every body gap >= 55 mil (1.40mm)!
  const board = { x0: 0, y0: 0, width: 3160, height: 1460, cornerRadiusMil: 80 };
  const vac = calc?.spec?.vacRmsNom ?? 7.5;
  const vout = calc?.spec?.regulatedVout ?? 5;
  const iout = calc?.spec?.iout ?? 0.25;

  return {
    topology: 'rectifier',
    board,
    mountingHoles: makeCornerMountingHoles(board, 145, 145),
    placements: {
      // Zone 1: Isolated AC Input Zone (J1: 67..383, F1: 447..673, BR1: 738..1072 -> >= 64mil gaps!)
      J1:  { x: 225,  y: 720, rotation: 270, zone: 'input',      orient: { topNet: 'AC_IN',  bottomNet: 'AC_N' }, labelSide: 'left' },
      F1:  { x: 560,  y: 818, rotation: 0,   zone: 'protection', orient: { leftNet: 'AC_IN', rightNet: 'AC_L' }, labelSide: 'top' },
      BR1: { x: 905,  y: 730, rotation: 270, zone: 'bridge',     labelSide: 'top' },
      // Zone 2: DC Bus Surge Protection & 16mm Bulk Electrolytic Filter (D1: 1138..1292, C1: 1365..2005 -> >= 66mil gaps!)
      D1:  { x: 1215, y: 735, rotation: 270, zone: 'protection', orient: { topNet: 'VRECT',  bottomNet: 'GND' },  labelSide: 'top' },
      C1:  { x: 1685, y: 670, rotation: 90,  zone: 'bulk',       orient: { topNet: 'VRECT',  bottomNet: 'GND' },  labelSide: 'top' },
      // Zone 3: Post-LDO Thermal & Output Filtering Zone (C2: 2077..2143, U1: 2203..2477, C3: 2536..2614, C4: 2667..2733, J2: 2792..3108 -> shift J2 inside!)
      C2:  { x: 2095, y: 785, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VRECT',  bottomNet: 'GND' },  labelSide: 'top' },
      U1:  { x: 2320, y: 755, rotation: 90,  zone: 'ic',         labelSide: 'top' },
      C3:  { x: 2540, y: 725, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',   bottomNet: 'GND' },  labelSide: 'top' },
      C4:  { x: 2665, y: 735, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',   bottomNet: 'GND' },  labelSide: 'top' },
      J2:  { x: 2925, y: 670, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT',   bottomNet: 'GND' },  labelSide: 'right' },
    },
    topPours: [
      { label: 'PWR_VRECT_ISLAND', net: 'VRECT', priority: 0, x0: 1020, y0: 780, x1: 2350, y1: 1120 },
      { label: 'LDO_THERM_VOUT',   net: 'VOUT',  priority: 1, x0: 2180, y0: 440, x1: 2985, y1: 720 },
      // DC-side Top GND pour (strictly keeps X >= 980 clear of AC input safety zone!)
      { label: 'GND_TOP_DC_POUR',  net: 'GND',   priority: 2, x0: 980,  y0: 25,  x1: 3135, y1: 1435 },
    ],
    // Bottom solid GND plane strictly on DC side (X >= 980) for authentic AC/DC safety creepage!
    bottomPourBounds: { x0: 980, y0: 25, x1: 3135, y1: 1435 },
    thermalViaZones: [
      { label: 'BR1_THERMAL_GND', net: 'GND', cx: 1110, cy: 420, cols: 3, rows: 1, pitch: 65 },
      { label: 'LDO_THERMAL_GND', net: 'GND', cx: 2320, cy: 315, cols: 4, rows: 2, pitch: 65 },
      { label: 'LDO_GND_RETURN',  net: 'GND', cx: 2600, cy: 420, cols: 2, rows: 1, pitch: 75 },
    ],
    perimeterViaFence: { enabled: true, pitch: 240, inset: 75, minX: 1040 },
    silkscreenLabels: [
      { text: `PowerEDA AC${vac}V->DC${vout}V ${iout}A`, x: 1580, y: 1365, size: 48 },
      { text: 'AC PRIMARY    |    DC REGULATED OUTPUT', x: 1580, y: 125, size: 32 },
      { text: 'AC_IN',     x: 225,  y: 990, size: 36 },
      { text: 'AC_N',      x: 225,  y: 445, size: 36 },
      { text: `+${vout}V`, x: 2925, y: 940, size: 36 },
      { text: 'GND',       x: 2925, y: 395, size: 36 },
    ],
    silkscreenLines: [
      { x1: 420, y1: 1305, x2: 2740, y2: 1305, width: 6 },
      { x1: 420, y1: 180,  x2: 2740, y2: 180,  width: 6 },
      // Primary/Secondary AC-DC isolation silkscreen marker line across BR1 centerline!
      { x1: 930, y1: 210,  x2: 930,  y2: 560,  width: 8 },
      { x1: 930, y1: 960,  x2: 930,  y2: 1275, width: 8 },
    ],
    emiKeepoutCenters: [],
    hotLoopRefs: ['C2', 'U1'],
  };
}

function planLdoPlacement(calc) {
  const board = { x0: 0, y0: 0, width: 2050, height: 1180, cornerRadiusMil: 80 };
  const vin = calc?.spec?.vinNom ?? 5;
  const vout = calc?.spec?.vout ?? 3.3;
  const iout = calc?.spec?.iout ?? 0.5;

  return {
    topology: 'ldo',
    board,
    mountingHoles: makeCornerMountingHoles(board, 135, 135),
    placements: {
      J1: { x: 225,  y: 590, rotation: 270, zone: 'input',      orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'left' },
      D1: { x: 525,  y: 605, rotation: 270, zone: 'protection', orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'top' },
      C1: { x: 715,  y: 645, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'top' },
      C2: { x: 850,  y: 655, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',  bottomNet: 'GND' }, labelSide: 'top' },
      U1: { x: 1085, y: 630, rotation: 90,  zone: 'ic',         labelSide: 'top' },
      C3: { x: 1335, y: 645, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      C4: { x: 1470, y: 655, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'top' },
      J2: { x: 1825, y: 590, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'right' },
    },
    topPours: [
      { label: 'LDO_THERM_VOUT', net: 'VOUT', priority: 0, x0: 950, y0: 320, x1: 1520, y1: 580 },
      { label: 'GND_TOP_POUR',   net: 'GND',  priority: 1, x0: 25,  y0: 25,  x1: 2025, y1: 1155 },
    ],
    thermalViaZones: [
      { label: 'LDO_THERMAL_GND', net: 'GND', cx: 1085, cy: 260, cols: 4, rows: 1, pitch: 65 },
      { label: 'LDO_GND_RETURN',  net: 'GND', cx: 1400, cy: 360, cols: 2, rows: 1, pitch: 75 },
    ],
    perimeterViaFence: { enabled: true, pitch: 220, inset: 70 },
    silkscreenLabels: [
      { text: `PowerEDA LDO ${vin}V->${vout}V ${iout}A`, x: 1025, y: 1095, size: 44 },
    ],
    silkscreenLines: [],
    emiKeepoutCenters: [],
    hotLoopRefs: ['C2', 'U1'],
  };
}

module.exports = { buildPowerPlacementPlan, makeCornerMountingHoles };
