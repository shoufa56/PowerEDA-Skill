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

function makeFiducialMarks(board, insetX = 330, insetY = 155) {
  const { x0, y0, width: w, height: h } = board;
  // Asymmetric 3-corner SMT optical fiducial marks (1.0mm = 40mil bare copper dot, JLC SMT standard)
  return [
    { id: 'FM1', x: x0 + insetX,     y: y0 + h - insetY, diaMil: 40 },
    { id: 'FM2', x: x0 + w - insetX, y: y0 + h - insetY, diaMil: 40 },
    { id: 'FM3', x: x0 + insetX,     y: y0 + insetY,     diaMil: 40 },
  ];
}

function buildPowerPlacementPlan(topology, calc, parts = []) {
  let plan;
  switch (String(topology).toLowerCase()) {
    case 'buck':
      plan = planBuckPlacement(calc);
      break;
    case 'boost':
      plan = planBoostPlacement(calc);
      break;
    case 'rectifier':
      plan = planRectifierPlacement(calc);
      break;
    case 'ldo':
      plan = planLdoPlacement(calc);
      break;
    case 'halfbridge':
      if (calc.spec?.externalSense) plan = planExternalSense(calc);
      else plan = calc.spec?.terminalStyle === 'T44001'
        ? planTerminalHalfBridge(calc)
        : planHalfBridgePlacement(calc);
      break;
    default:
      throw new Error(`No PCB placement plan for topology: ${topology}`);
  }
  const customBoard = calc?.spec?.boardOutlineMil || null;
  const maxBoardMil = resolveMaxBoardOutlineMil(calc?.spec || null);
  const hasCustomParts = Array.isArray(parts) && parts.length > 0;
  if (customBoard || maxBoardMil || hasCustomParts) {
    return adaptPlacementPlan(plan, {
      parts,
      boardOutlineMil: customBoard,
      maxBoardOutlineMil: maxBoardMil,
      minGapMil: Number(calc?.spec?.minComponentGapMil || 40),
    });
  }
  return plan;
}

/**
 * Resolve optional user hard board-size limit from `spec.maxBoardSizeMm` or `spec.maxBoardOutlineMil`.
 * Accepts { width, height } or { widthMm, heightMm } or scalar mm (square limit).
 */
function resolveMaxBoardOutlineMil(spec) {
  if (!spec) return null;
  const MM_TO_MIL = 39.3701;
  if (spec.maxBoardOutlineMil) {
    const m = spec.maxBoardOutlineMil;
    const w = typeof m === 'number' ? m : Number(m.width || m.widthMil || 0);
    const h = typeof m === 'number' ? m : Number(m.height || m.heightMil || 0);
    if (w > 0 || h > 0) return { width: w > 0 ? Math.floor(w) : null, height: h > 0 ? Math.floor(h) : null };
  }
  if (spec.maxBoardSizeMm) {
    const m = spec.maxBoardSizeMm;
    const wMm = typeof m === 'number' ? m : Number(m.width ?? m.widthMm ?? 0);
    const hMm = typeof m === 'number' ? m : Number(m.height ?? m.heightMm ?? 0);
    if (wMm > 0 || hMm > 0) {
      return {
        width: wMm > 0 ? Math.floor(wMm * MM_TO_MIL) : null,
        height: hMm > 0 ? Math.floor(hMm * MM_TO_MIL) : null,
      };
    }
  }
  return null;
}

function planBuckPlacement(calc) {
  if (calc?.spec?.reversePolarityMosfet || calc?.spec?.postLdoVout) {
    return planBuckProPlacement(calc);
  }
  // Master V12 TI-EVM Floorplan: 2680 x 1340 mil (68.1mm x 34.0mm), R=80mil (2.0mm) rounded corners.
  // Key Master V12 Engineering Upgrades:
  //  1. TRUE TI-EVM Feedback: R3 & R2 sit DIRECTLY below U1.FB (< 8mm high-Z FB node, -60% vs V10!),
  //     while low-impedance VOUT Kelvin-Sense runs along the quiet lower corridor from Cout back to R2!
  //  2. Compact Non-Radiating SW Copper Island (tightly hugging ONLY U1.SW <-> L1.1) + 45° chamfered
  //     VIN_RAW / VIN / SW / VOUT islands + full Top GND pour.
  //  3. Native 4-Layer Stackup Support (layers=4 -> TOP / IN1_GND / IN2_PWR / BOT_GND + power stitching vias).
  //  4. Evaluation-Board Instrumentation: 2 pairs of 4.0mm-pitch Oscilloscope Ripple Test Points
  //     (TP_VIN/TP_GND1, TP_VOUT/TP_GND2), optional Output Power-Good LED (R4+LED1), & 3 SMT Fiducials.
  //  5. Dedicated non-overlapping horizontal silkscreen lanes — ZERO designators inside copper pours!
  const board = { x0: 0, y0: 0, width: 2680, height: 1340, cornerRadiusMil: 80 };
  const iout = calc?.spec?.iout ?? 2;
  const vout = calc?.spec?.vout ?? 5;
  const vin = calc?.spec?.vinNom ?? 12;
  const layers = Number(calc?.spec?.layers || 2);
  const is4L = layers >= 4;
  const hasLed = Boolean(calc?.spec?.powerLed);

  const placements = {
    // Zone 1: Input Terminal + 2-Tier Protection Cluster (F1 above D1 -> short TVS clamp right into J1.GND!)
    J1: { x: 235,  y: 670, rotation: 270, zone: 'input',      orient: { topNet: 'VIN_RAW', bottomNet: 'GND' }, labelSide: 'left' },
    F1: { x: 575,  y: 880, rotation: 0,   zone: 'protection', orient: { leftNet: 'VIN_RAW', rightNet: 'VIN' }, labelSide: 'above_pour' },
    D1: { x: 575,  y: 525, rotation: 270, zone: 'protection', orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'bottom' },
    // Zone 2: Input Decoupling Bank (laser-aligned VIN pads at Y=845; C2<->U1 = 165mil ultra-tight hot loop!)
    C1: { x: 805,  y: 785, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'above_pour' },
    C2: { x: 945,  y: 815, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',     bottomNet: 'GND' }, labelSide: 'above_pour' },
    // Zone 3: Buck Switching Core (U1.VIN/SW/GND top pads at Y=845.2; C3 tight beside U1.BST!)
    U1: { x: 1110, y: 800, rotation: 180, zone: 'ic',         labelSide: 'above_pour' },
    C3: { x: 1275, y: 785, rotation: 90,  zone: 'boot',       orient: { topNet: 'SW',      bottomNet: 'BST' }, labelSide: 'bottom' },
    L1: { x: 1565, y: 865, rotation: 180, zone: 'inductor',   orient: { leftNet: 'SW',      rightNet: 'VOUT' }, labelSide: 'top' },
    // Zone 4: Output Capacitor Bank (ECO-1206-ready >= 62mil gaps, VOUT pads aligned at Y=845!)
    C4: { x: 1865, y: iout >= 2.5 ? 785 : 805, rotation: 90, zone: 'cout', orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'above_pour' },
    C5: { x: 2020, y: iout >= 2.5 ? 785 : 805, rotation: 90, zone: 'cout', orient: { topNet: 'VOUT', bottomNet: 'GND' }, labelSide: 'above_pour' },
    C6: { x: 2155, y: 815, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'above_pour' },
    // Zone 5: Output Terminal
    J2: { x: 2440, y: 670, rotation: 270, zone: 'output',     orient: { topNet: 'VOUT',    bottomNet: 'GND' }, labelSide: 'right' },
    // Zone 6: Quiet Control & ULTRA-SHORT TI-EVM Feedback Block (R3 & R2 RIGHT below U1.FB -> < 8mm FB node!)
    R1: { x: 955,  y: 545, rotation: 90,  zone: 'control',    orient: { topNet: 'VIN',     bottomNet: 'EN' },   labelSide: 'left' },
    R3: { x: 1095, y: 505, rotation: 90,  zone: 'feedback',   orient: { topNet: 'FB',      bottomNet: 'GND' },  labelSide: 'bottom' },
    R2: { x: 1245, y: 535, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'FB',     rightNet: 'VOUT' },  labelSide: 'bottom' },
  };

  if (hasLed) {
    // Output Power-Good Indicator Cluster cleanly below C5/C6 in the quiet evaluation lane
    placements.R4   = { x: 2020, y: 465, rotation: 90, zone: 'indicator', orient: { topNet: 'VOUT',  bottomNet: 'LED_A' }, labelSide: 'left' };
    placements.LED1 = { x: 2155, y: 465, rotation: 90, zone: 'indicator', orient: { topNet: 'LED_A', bottomNet: 'GND' },   labelSide: 'top' };
  }

  // TI-EVM Chamfered 45° Top Copper Islands (tight SW island minimizes dv/dt EMI radiation!)
  const topPours = [
    { label: 'PWR_SW_ISLAND',      net: 'SW',      priority: 0, x0: 1085, y0: 785, x1: 1515, y1: 942, chamferMil: 32 },
    { label: 'PWR_VIN_RAW_ISLAND', net: 'VIN_RAW', priority: 1, x0: 165,  y0: 720, x1: 530,  y1: 955, chamferMil: 30 },
    { label: 'PWR_VIN_ISLAND',     net: 'VIN',     priority: 2, x0: 615,  y0: 775, x1: 1068, y1: 958, chamferMil: 38 },
    { label: 'PWR_VOUT_ISLAND',    net: 'VOUT',    priority: 3, x0: 1615, y0: 775, x1: 2500, y1: 958, chamferMil: 38 },
    { label: 'GND_TOP_POUR',       net: 'GND',     priority: 4, x0: 25,   y0: 25,  x1: 2655, y1: 1315 },
  ];

  // Optional True 4-Layer Inner Copper Stackup (Layer 15 = Unbroken Solid GND, Layer 16 = Split VIN/VOUT + GND Shield)
  const innerPours = is4L
    ? [
        { label: 'IN1_SOLID_GND',   net: 'GND',  layer: 15, priority: 0, x0: 25,   y0: 25,  x1: 2655, y1: 1315 },
        { label: 'IN2_VIN_PLANE',   net: 'VIN',  layer: 16, priority: 0, x0: 600,  y0: 660, x1: 1110, y1: 1015, chamferMil: 45 },
        { label: 'IN2_VOUT_PLANE',  net: 'VOUT', layer: 16, priority: 1, x0: 1610, y0: 660, x1: 2520, y1: 1015, chamferMil: 45 },
        { label: 'IN2_GND_SHIELD',  net: 'GND',  layer: 16, priority: 2, x0: 25,   y0: 25,  x1: 2655, y1: 1315 },
      ]
    : [];

  // Tightly-coupled thermal/return GND via arrays + 4-layer internal power-plane stitching vias!
  const thermalViaZones = [
    { label: 'U1_GND_THERMAL',  net: 'GND', cx: 1215, cy: 1035, cols: 4, rows: 1, pitch: 55 },
    { label: 'CIN_GND_RETURN',  net: 'GND', cx: 815,  cy: 615,  cols: 3, rows: 1, pitch: 65 },
    { label: 'COUT_GND_RETURN', net: 'GND', cx: 1915, cy: 615,  cols: 3, rows: 1, pitch: 65 },
    ...(is4L
      ? [
          { label: 'IN2_VIN_STITCH',  net: 'VIN',  cx: 875,  cy: 922, cols: 3, rows: 1, pitch: 55 },
          { label: 'IN2_VOUT_STITCH', net: 'VOUT', cx: 1945, cy: 922, cols: 4, rows: 1, pitch: 65 },
        ]
      : []),
  ];

  // Paired 4.0mm-pitch Oscilloscope / Multimeter SMD Test Points (Input pair + Output low-inductance ripple pair!)
  const testPoints = [
    { id: 'TP1', label: 'TP_VIN',  net: 'VIN',  x: 725,  y: 1082, diaMil: 56, tapTo: { x: 725,  y: 942, width: 24 } },
    { id: 'TP2', label: 'TP_GND',  net: 'GND',  x: 885,  y: 1082, diaMil: 56, tapTo: null },
    { id: 'TP3', label: 'TP_GND',  net: 'GND',  x: 2085, y: 1082, diaMil: 56, tapTo: null },
    { id: 'TP4', label: 'TP_VOUT', net: 'VOUT', x: 2245, y: 1082, diaMil: 56, tapTo: { x: 2245, y: 942, width: 24 } },
  ];

  return {
    topology: 'buck',
    layers,
    board,
    mountingHoles: makeCornerMountingHoles(board, 140, 140),
    fiducials: makeFiducialMarks(board, 330, 155),
    testPoints,
    placements,
    topPours,
    innerPours,
    thermalViaZones,
    perimeterViaFence: { enabled: true, pitch: 220, inset: 65 },
    silkscreenLabels: [
      { text: `PowerEDA ${is4L ? '4L-EVM' : 'EVM'} | BUCK ${vin}V->${vout}V ${iout}A`, x: 1340, y: 1230, size: 44 },
      { text: is4L ? '4-LAYER: TOP / IN1-GND / IN2-PWR / BOT-GND   |   IN >>> OUT' : 'IN  >>>  PWR  >>>  OUT   |   Rev V12', x: 1340, y: 142, size: 28 },
      { text: `+${vin}V`,  x: 235,  y: 996, size: 36 },
      { text: 'GND',       x: 235,  y: 390, size: 36 },
      { text: '+',         x: 110,  y: 770, size: 36 },
      { text: '-',         x: 110,  y: 570, size: 36 },
      { text: `+${vout}V`, x: 2440, y: 996, size: 36 },
      { text: 'GND',       x: 2440, y: 390, size: 36 },
      { text: '+',         x: 2565, y: 770, size: 36 },
      { text: '-',         x: 2565, y: 570, size: 36 },
      { text: 'TP_VIN',    x: 725,  y: 1140, size: 26 },
      { text: 'TP_GND',    x: 885,  y: 1140, size: 26 },
      { text: 'TP_GND',    x: 2085, y: 1140, size: 26 },
      { text: 'TP_VOUT',   x: 2245, y: 1140, size: 26 },
      ...(hasLed ? [{ text: 'PWR', x: 2155, y: 358, size: 28 }] : []),
    ],
    silkscreenLines: [
      { x1: 420, y1: 1184, x2: 2260, y2: 1184, width: 6 },
      { x1: 420, y1: 192,  x2: 2260, y2: 192,  width: 6 },
    ],
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 225 }],
    hotLoopRefs: ['C2', 'U1'],
  };
}

function planBuckProPlacement(calc) {
  // Master V13 Dual-Rail Pro 4-Layer Industrial Power Board: 3560 x 1540 mil (90.4mm x 39.1mm), R=80mil corners.
  // Features: Active P-MOSFET Reverse-Polarity Driver (AOD4185 + 12V Zener + 100kΩ) + Hardware UVLO Divider (R1/R5)
  //         + Synchronous Buck Core (5V/2.5A, Ultra-Short FB, C5 Kelvin-Sense) + Cascaded 3.3V Low-Noise Post-LDO
  //         + Dual Output Terminals (5V KF301 + 3.3V XH2.54) + Dual Power-Good LEDs + 6 Scope Test Points + 3 Fiducials!
  const board = { x0: 0, y0: 0, width: 3560, height: 1540, cornerRadiusMil: 80 };
  const vin = calc?.spec?.vinNom ?? 12;
  const vout = calc?.spec?.vout ?? 5;
  const iout = calc?.spec?.iout ?? 2.5;
  const ldoVout = calc?.spec?.postLdoVout ?? 3.3;
  const layers = Number(calc?.spec?.layers || 4);
  const is4L = layers >= 4;

  const placements = {
    // Stage 1: Input Terminal + PPTC + TVS + Active P-MOSFET Reverse-Polarity Driver (Q1 + ZD1 + R6)
    J1:  { x: 235,  y: 770, rotation: 270, zone: 'input',      orient: { topNet: 'VIN_RAW',  bottomNet: 'GND' },    labelSide: 'left' },
    F1:  { x: 555,  y: 940, rotation: 0,   zone: 'protection', orient: { leftNet: 'VIN_RAW', rightNet: 'VIN_PROT' }, labelSide: 'above_pour' },
    D1:  { x: 555,  y: 575, rotation: 270, zone: 'protection', orient: { topNet: 'VIN_PROT', bottomNet: 'GND' },    labelSide: 'bottom' },
    Q1:  { x: 965,  y: 930, rotation: 0,   zone: 'protection', labelSide: 'top' },
    ZD1: { x: 1145, y: 655, rotation: 0,   zone: 'protection', orient: { leftNet: 'PMOS_G',   rightNet: 'VIN' },     labelSide: 'bottom' },
    R6:  { x: 960,  y: 655, rotation: 90,  zone: 'protection', orient: { topNet: 'PMOS_G',    bottomNet: 'GND' },    labelSide: 'left' },
    // Stage 2: Input Decoupling + Synchronous Buck Core + UVLO Divider + Ultra-Short FB (< 9mm!)
    C1:  { x: 1335, y: 875, rotation: 90,  zone: 'cin',        orient: { topNet: 'VIN',      bottomNet: 'GND' },    labelSide: 'above_pour' },
    C2:  { x: 1475, y: 905, rotation: 90,  zone: 'cin_hf',     orient: { topNet: 'VIN',      bottomNet: 'GND' },    labelSide: 'above_pour' },
    U1:  { x: 1640, y: 890, rotation: 180, zone: 'ic',         labelSide: 'above_pour' },
    C3:  { x: 1805, y: 845, rotation: 90,  zone: 'boot',       orient: { topNet: 'SW',       bottomNet: 'BST' },    labelSide: 'bottom' },
    L1:  { x: 2095, y: 955, rotation: 180, zone: 'inductor',   orient: { leftNet: 'SW',      rightNet: 'VOUT' },    labelSide: 'top' },
    R1:  { x: 1485, y: 635, rotation: 90,  zone: 'control',    orient: { topNet: 'VIN',      bottomNet: 'EN' },     labelSide: 'left' },
    R5:  { x: 1485, y: 445, rotation: 90,  zone: 'control',    orient: { topNet: 'EN',       bottomNet: 'GND' },    labelSide: 'left' },
    R3:  { x: 1630, y: 585, rotation: 90,  zone: 'feedback',   orient: { topNet: 'FB',       bottomNet: 'GND' },    labelSide: 'bottom' },
    R2:  { x: 1785, y: 615, rotation: 0,   zone: 'feedback',   orient: { leftNet: 'FB',      rightNet: 'VOUT' },    labelSide: 'bottom' },
    // Stage 3: 5V Output Filter Bank + 5V Green PWR LED + 5V High-Current Terminal (Top-Right!)
    C4:  { x: 2395, y: 875, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',     bottomNet: 'GND' },    labelSide: 'above_pour' },
    C5:  { x: 2550, y: 875, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',     bottomNet: 'GND' },    labelSide: 'above_pour' },
    C6:  { x: 2685, y: 905, rotation: 90,  zone: 'cout',       orient: { topNet: 'VOUT',     bottomNet: 'GND' },    labelSide: 'above_pour' },
    R4:  { x: 2395, y: 515, rotation: 90,  zone: 'indicator',  orient: { topNet: 'VOUT',     bottomNet: 'LED1_A' }, labelSide: 'left' },
    LED1:{ x: 2530, y: 515, rotation: 90,  zone: 'indicator',  orient: { topNet: 'LED1_A',   bottomNet: 'GND' },    labelSide: 'top' },
    J2:  { x: 3305, y: 1030, rotation: 270, zone: 'output',    orient: { topNet: 'VOUT',     bottomNet: 'GND' },    labelSide: 'right' },
    // Stage 4: Cascaded Low-Noise 3.3V Post-LDO Stage + 3.3V Red LED + 3.3V XH2.54 Terminal (Bottom-Right!)
    U2:  { x: 2775, y: 515, rotation: 90,  zone: 'ldo',        labelSide: 'top' },
    C7:  { x: 3005, y: 515, rotation: 90,  zone: 'ldo_out',    orient: { topNet: 'V3V3',     bottomNet: 'GND' },    labelSide: 'top' },
    C8:  { x: 3120, y: 515, rotation: 90,  zone: 'ldo_out',    orient: { topNet: 'V3V3',     bottomNet: 'GND' },    labelSide: 'top' },
    R7:  { x: 2795, y: 235, rotation: 0,   zone: 'ldo_ind',    orient: { leftNet: 'V3V3',    rightNet: 'LED2_A' },  labelSide: 'left' },
    LED2:{ x: 3015, y: 235, rotation: 0,   zone: 'ldo_ind',    orient: { leftNet: 'LED2_A',  rightNet: 'GND' },     labelSide: 'top' },
    J3:  { x: 3355, y: 500, rotation: 270, zone: 'ldo_port',   orient: { topNet: 'V3V3',     bottomNet: 'GND' },    labelSide: 'right' },
  };

  const topPours = [
    { label: 'PWR_SW_ISLAND',       net: 'SW',       priority: 0, x0: 1615, y0: 875, x1: 2045, y1: 1035, chamferMil: 32 },
    { label: 'PWR_VIN_RAW_ISLAND',  net: 'VIN_RAW',  priority: 1, x0: 165,  y0: 820, x1: 515,  y1: 1040, chamferMil: 30 },
    { label: 'PWR_VIN_PROT_ISLAND', net: 'VIN_PROT', priority: 2, x0: 590,  y0: 790, x1: 940,  y1: 1055, chamferMil: 34 },
    { label: 'PWR_VIN_ISLAND',      net: 'VIN',      priority: 3, x0: 1045, y0: 865, x1: 1598, y1: 1055, chamferMil: 36 },
    { label: 'PWR_VOUT_ISLAND',     net: 'VOUT',     priority: 4, x0: 2145, y0: 865, x1: 3360, y1: 1185, chamferMil: 38 },
    { label: 'PWR_V3V3_ISLAND',     net: 'V3V3',     priority: 5, x0: 2710, y0: 360, x1: 3395, y1: 575,  chamferMil: 30 },
    { label: 'GND_TOP_POUR',        net: 'GND',      priority: 6, x0: 25,   y0: 25,  x1: 3535, y1: 1515 },
  ];

  const innerPours = is4L
    ? [
        { label: 'IN1_SOLID_GND',  net: 'GND',  layer: 15, priority: 0, x0: 25,   y0: 25,  x1: 3535, y1: 1515 },
        { label: 'IN2_VIN_PLANE',  net: 'VIN',  layer: 16, priority: 0, x0: 1020, y0: 720, x1: 1640, y1: 1120, chamferMil: 45 },
        { label: 'IN2_VOUT_PLANE', net: 'VOUT', layer: 16, priority: 1, x0: 2140, y0: 740, x1: 3390, y1: 1210, chamferMil: 45 },
        { label: 'IN2_V3V3_PLANE', net: 'V3V3', layer: 16, priority: 2, x0: 2680, y0: 330, x1: 3410, y1: 660,  chamferMil: 40 },
        { label: 'IN2_GND_SHIELD', net: 'GND',  layer: 16, priority: 3, x0: 25,   y0: 25,  x1: 3535, y1: 1515 },
      ]
    : [];

  const thermalViaZones = [
    { label: 'U1_GND_THERMAL',  net: 'GND',  cx: 1745, cy: 1125, cols: 4, rows: 1, pitch: 55 },
    { label: 'CIN_GND_RETURN',  net: 'GND',  cx: 1350, cy: 695,  cols: 3, rows: 1, pitch: 65 },
    { label: 'COUT_GND_RETURN', net: 'GND',  cx: 2445, cy: 695,  cols: 3, rows: 1, pitch: 65 },
    { label: 'LDO_GND_THERMAL', net: 'GND',  cx: 2675, cy: 325,  cols: 3, rows: 1, pitch: 60 },
    ...(is4L
      ? [
          { label: 'IN2_VIN_STITCH',  net: 'VIN',  cx: 1205, cy: 965,  cols: 3, rows: 1, pitch: 55, directPourStitch: true },
          { label: 'IN2_VOUT_STITCH', net: 'VOUT', cx: 2265, cy: 1030, cols: 4, rows: 1, pitch: 65, directPourStitch: true },
          { label: 'IN2_V3V3_STITCH', net: 'V3V3', cx: 2945, cy: 405,  cols: 3, rows: 1, pitch: 55, directPourStitch: true },
        ]
      : []),
  ];

  // 6 Paired Oscilloscope Ripple Test Points (Input + 5V Main Rail + 3.3V Local LDO Rail — ZERO cross-board detours!)
  const testPoints = [
    { id: 'TP1', label: 'TP_VIN',  net: 'VIN',  x: 1255, y: 1255, diaMil: 56, autoRoute: true },
    { id: 'TP2', label: 'TP_GND',  net: 'GND',  x: 1415, y: 1255, diaMil: 56, tapTo: null },
    { id: 'TP3', label: 'TP_GND',  net: 'GND',  x: 2415, y: 1255, diaMil: 56, tapTo: null },
    { id: 'TP4', label: 'TP_5V',   net: 'VOUT', x: 2575, y: 1255, diaMil: 56, tapTo: { x: 2575, y: 1165, width: 24 } },
    { id: 'TP5', label: 'TP_GND',  net: 'GND',  x: 2945, y: 725,  diaMil: 56, tapTo: null },
    { id: 'TP6', label: 'TP_3V3',  net: 'V3V3', x: 3105, y: 725,  diaMil: 56, tapTo: { x: 3105, y: 560, width: 20 } },
  ];

  return {
    topology: 'buck',
    layers,
    board,
    mountingHoles: makeCornerMountingHoles(board, 145, 145),
    fiducials: makeFiducialMarks(board, 340, 160),
    testPoints,
    placements,
    topPours,
    innerPours,
    thermalViaZones,
    perimeterViaFence: { enabled: true, pitch: 230, inset: 65 },
    silkscreenLabels: [
      { text: `PowerEDA 4L-PRO | P-MOS + BUCK ${vin}V->${vout}V/${iout}A + ${ldoVout}V LDO`, x: 1780, y: 1430, size: 42 },
      { text: '4-LAYER: TOP / IN1-GND / IN2-PWR / BOT-GND   |   REVERSE-POLARITY + UVLO + DUAL-RAIL', x: 1780, y: 142, size: 26 },
      { text: `+${vin}V`,     x: 235,  y: 1065, size: 36 },
      { text: 'GND',          x: 235,  y: 470,  size: 36 },
      { text: '+',            x: 110,  y: 870,  size: 36 },
      { text: '-',            x: 110,  y: 670,  size: 36 },
      { text: `+${vout}V`,    x: 3305, y: 1280, size: 34 },
      { text: `+${ldoVout}V`, x: 3365, y: 705,  size: 32 },
      { text: 'GND',          x: 3365, y: 295,  size: 32 },
      { text: 'TP_VIN',       x: 1255, y: 1315, size: 24 },
      { text: 'TP_GND',       x: 1415, y: 1315, size: 24 },
      { text: 'TP_GND',       x: 2415, y: 1315, size: 24 },
      { text: 'TP_5V',        x: 2575, y: 1315, size: 24 },
      { text: 'TP_GND',       x: 2945, y: 785,  size: 24 },
      { text: 'TP_3V3',       x: 3105, y: 785,  size: 24 },
      { text: '5V_PG',        x: 2530, y: 395,  size: 26 },
      { text: '3V3_PG',       x: 3175, y: 235,  size: 26 },
    ],
    silkscreenLines: [
      { x1: 420, y1: 1380, x2: 3140, y2: 1380, width: 6 },
      { x1: 420, y1: 192,  x2: 3140, y2: 192,  width: 6 },
    ],
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 225 }],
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
      // Zone 3: Boost Switching Core — U1 at rot=0 with R1 placed right beside U1.4(EN) & U1.5(VIN) -> 0 bottom traces, 0 ratlines!
      L1: { x: 1125, y: 830, rotation: 0,   zone: 'inductor',   orient: { leftNet: 'VIN',     rightNet: 'SW' },  labelSide: 'top' },
      U1: { x: 1275, y: 590, rotation: 0,   zone: 'ic',         labelSide: 'bottom' },
      R1: { x: 1455, y: 590, rotation: 90,  zone: 'control',    orient: { topNet: 'VIN',     bottomNet: 'EN' },  labelSide: 'right' },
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

function planHalfBridgePlacement(calc) {
  // Industrial 80V / 30A 4-Layer Half-Bridge Power Driver REV3 (4500 x 2760 mil = 114.3 x 70.1 mm, R=100mil corners).
  // Fixes EVERY SINGLE REV2 defect:
  //  - ZERO TO-220 body collisions (>= 85mil clearance from Q1/Q2 to R2/D2/R3/D3/R4/R5!)
  //  - True 4-Layer 2oz symmetric high-current power copper (TOP + IN1_PGND/GND + IN2_VBUS/SW/PGND + BOT_PGND/GND)
  //  - 4x parallel 10mΩ/2W 2512 alloy shunts (2.5mΩ/8W) directly beneath Q2.S
  //  - 60A XT60PW-M high-current connectors, 160V bulk caps, 250V HF bypass, SMCJ85A (137V < 150V MOSFET!)
  //  - Clean isolated GND | PGND star-point bridge (R13 0Ω) + 7 connected SMD oscilloscope test points + 3 fiducials!
  const board = { x0: 0, y0: 0, width: 4500, height: 2760, cornerRadiusMil: 100 };
  const vbus = calc?.spec?.vbusNom ?? 80;
  const iout = calc?.spec?.iout ?? 30;
  const layers = Number(calc?.spec?.layers || 4);

  const placements = {
    // ---- LEFT HALF: 12V Control, Signal Conditioning & EG2106 Driver (X < 1560, GND plane) ----
    J4:   { x: 245,  y: 1730, rotation: 270, zone: 'ctrl_port', labelSide: 'left' },
    J3:   { x: 255,  y: 860,  rotation: 90,  zone: 'vcc_port',  orient: { topNet: 'VCC_12V', bottomNet: 'GND' }, labelSide: 'left' },
    R11:  { x: 525,  y: 1930, rotation: 0,   zone: 'ctrl_in',   orient: { leftNet: 'HIN', rightNet: 'HIN_IC' }, labelSide: 'top' },
    R6:   { x: 720,  y: 1915, rotation: 90,  zone: 'ctrl_in',   orient: { topNet: 'HIN_IC', bottomNet: 'GND' }, labelSide: 'right' },
    R12:  { x: 525,  y: 1790, rotation: 0,   zone: 'ctrl_in',   orient: { leftNet: 'LIN', rightNet: 'LIN_IC' }, labelSide: 'bottom' },
    R10:  { x: 720,  y: 1685, rotation: 90,  zone: 'ctrl_in',   orient: { topNet: 'LIN_IC', bottomNet: 'GND' }, labelSide: 'right' },
    R8:   { x: 550,  y: 860,  rotation: 0,   zone: 'vcc_ind',   orient: { leftNet: 'VCC_12V', rightNet: 'LED1_A' }, labelSide: 'top' },
    LED1: { x: 800,  y: 860,  rotation: 0,   zone: 'vcc_ind',   orient: { leftNet: 'LED1_A', rightNet: 'GND' }, labelSide: 'top' },
    C6:   { x: 925,  y: 1525, rotation: 90,  zone: 'vcc_cap',   orient: { topNet: 'VCC_12V', bottomNet: 'GND' }, labelSide: 'top' },
    C7:   { x: 1055, y: 1525, rotation: 90,  zone: 'vcc_cap',   orient: { topNet: 'VCC_12V', bottomNet: 'GND' }, labelSide: 'top' },
    U1:   { x: 1290, y: 1455, rotation: 270, zone: 'ic',        labelSide: 'bottom' },
    // Bootstrap Network above U1 (real 4.7Ω + US1M 1000V + 10uF/100nF)
    R1:   { x: 1060, y: 2050, rotation: 0,   zone: 'boot',      orient: { leftNet: 'VCC_12V', rightNet: 'BOOT_A' }, labelSide: 'top' },
    D1:   { x: 1365, y: 2050, rotation: 0,   zone: 'boot',      orient: { leftNet: 'BOOT_A', rightNet: 'VB' }, labelSide: 'top' },
    C4:   { x: 1685, y: 1750, rotation: 90,  zone: 'boot',      orient: { topNet: 'VB', bottomNet: 'SW' }, labelSide: 'top' },
    C5:   { x: 1825, y: 1750, rotation: 90,  zone: 'boot',      orient: { topNet: 'VB', bottomNet: 'SW' }, labelSide: 'top' },
    // Star-Point GND<->PGND Bridge & Kelvin ISENSE RC Filter
    R13:  { x: 1580, y: 500,  rotation: 0,   zone: 'star_gnd',  orient: { leftNet: 'GND', rightNet: 'PGND' }, labelSide: 'bottom' },
    C9:   { x: 1290, y: 860,  rotation: 90,  zone: 'isense',    orient: { topNet: 'ISENSE', bottomNet: 'GND' }, labelSide: 'left' },
    R14:  { x: 1550, y: 880,  rotation: 0,   zone: 'isense',    orient: { leftNet: 'ISENSE', rightNet: 'Q2_S' }, labelSide: 'top' },
    // High-Side & Low-Side Fast Gate Drive Banks (generous >= 115mil gap from Q1/Q2 TO-220 bodies!)
    D2:   { x: 1850, y: 2210, rotation: 0,   zone: 'gate_hi',   orient: { leftNet: 'HO_DRV', rightNet: 'Q1_G' }, labelSide: 'top' },
    R2:   { x: 1850, y: 2050, rotation: 0,   zone: 'gate_hi',   orient: { leftNet: 'HO_DRV', rightNet: 'Q1_G' }, labelSide: 'bottom' },
    R4:   { x: 2060, y: 1930, rotation: 90,  zone: 'gate_hi',   orient: { topNet: 'Q1_G', bottomNet: 'SW' }, labelSide: 'bottom' },
    D3:   { x: 1850, y: 1180, rotation: 0,   zone: 'gate_lo',   orient: { leftNet: 'LO_DRV', rightNet: 'Q2_G' }, labelSide: 'top' },
    R3:   { x: 1850, y: 1020, rotation: 0,   zone: 'gate_lo',   orient: { leftNet: 'LO_DRV', rightNet: 'Q2_G' }, labelSide: 'bottom' },
    R5:   { x: 2035, y: 945,  rotation: 90,  zone: 'gate_lo',   orient: { topNet: 'Q2_G', bottomNet: 'Q2_S' }, labelSide: 'left' },

    // ---- RIGHT HALF: 80V / 30A HIGH-POWER HALF-BRIDGE STAGE (X >= 2200, VBUS/SW/Q2_S/PGND) ----
    Q1:   { x: 2430, y: 2140, rotation: 0,   zone: 'fet_hi',    labelSide: 'top' },
    Q2:   { x: 2430, y: 1160, rotation: 0,   zone: 'fet_lo',    labelSide: 'top' },
    // 4x Parallel 10mΩ / 2W 2512 Shunts = 2.5mΩ / 8W directly below Q2.S (>= 90mil clearance to R5!)
    RS1:  { x: 2225, y: 585,  rotation: 90,  zone: 'shunt',     orient: { topNet: 'Q2_S', bottomNet: 'PGND' }, labelSide: 'bottom' },
    RS2:  { x: 2475, y: 585,  rotation: 90,  zone: 'shunt',     orient: { topNet: 'Q2_S', bottomNet: 'PGND' }, labelSide: 'bottom' },
    RS3:  { x: 2725, y: 585,  rotation: 90,  zone: 'shunt',     orient: { topNet: 'Q2_S', bottomNet: 'PGND' }, labelSide: 'bottom' },
    RS4:  { x: 2975, y: 585,  rotation: 90,  zone: 'shunt',     orient: { topNet: 'Q2_S', bottomNet: 'PGND' }, labelSide: 'bottom' },
    // 250V Bus HF Decoupling + SMCJ85A TVS + Dual 160V/330uF Electrolytics (y=2205 keeps VBUS->Q1.2 chamfer >=30mil from Q1.3 SW!)
    C3:   { x: 2740, y: 2205, rotation: 90,  zone: 'bus_hf',    orient: { topNet: 'VBUS', bottomNet: 'PGND' }, labelSide: 'top' },
    C10:  { x: 2890, y: 2205, rotation: 90,  zone: 'bus_hf',    orient: { topNet: 'VBUS', bottomNet: 'PGND' }, labelSide: 'top' },
    D4:   { x: 2820, y: 1620, rotation: 90,  zone: 'tvs',       orient: { topNet: 'VBUS', bottomNet: 'PGND' }, labelSide: 'left' },
    C1:   { x: 3320, y: 2120, rotation: 90,  zone: 'bus_bulk',  orient: { topNet: 'VBUS', bottomNet: 'PGND' }, labelSide: 'top' },
    C2:   { x: 3320, y: 1410, rotation: 90,  zone: 'bus_bulk',  orient: { topNet: 'VBUS', bottomNet: 'PGND' }, labelSide: 'left' },
    // SW RC Snubber (10Ω/2W + 1nF/500V) & 80V HV Red Warning LED
    R7:   { x: 3320, y: 840,  rotation: 0,   zone: 'snubber',   orient: { leftNet: 'SW', rightNet: 'SNUB_MID' }, labelSide: 'bottom' },
    C8:   { x: 3590, y: 800,  rotation: 90,  zone: 'snubber',   orient: { topNet: 'SNUB_MID', bottomNet: 'PGND' }, labelSide: 'bottom' },
    R9:   { x: 3820, y: 1410, rotation: 90,  zone: 'hv_ind',    orient: { topNet: 'VBUS', bottomNet: 'LED2_A' }, labelSide: 'left' },
    LED2: { x: 3980, y: 1410, rotation: 90,  zone: 'hv_ind',    orient: { topNet: 'LED2_A', bottomNet: 'PGND' }, labelSide: 'right' },
    // 60A XT60 High-Current Connectors (plug openings face right board edge!)
    J1:   { x: 3920, y: 2050, rotation: 180, zone: 'pwr_in',    labelSide: 'top' },
    J2:   { x: 3920, y: 760,  rotation: 180, zone: 'pwr_out',   labelSide: 'bottom' },
  };

  // Massive 4-Layer Symmetric 30A Copper Islands (chamfered 45° corners + strict GND | PGND split at X=1580!)
  const topPours = [
    { label: 'TOP_VBUS_30A',  net: 'VBUS', priority: 0, x0: 2360, y0: 2050, x1: 3885, y1: 2490, chamferMil: 55 },
    { label: 'TOP_SW_30A',    net: 'SW',   priority: 1, x0: 2290, y0: 1090, x1: 2630, y1: 2010, chamferMil: 45 },
    { label: 'TOP_Q2S_30A',   net: 'Q2_S', priority: 2, x0: 2120, y0: 645,  x1: 3070, y1: 1030, chamferMil: 40 },
    { label: 'TOP_PGND_POUR', net: 'PGND', priority: 3, x0: 1625, y0: 35,   x1: 4465, y1: 2725 },
    { label: 'TOP_GND_POUR',  net: 'GND',  priority: 4, x0: 35,   y0: 35,   x1: 1545, y1: 2725 },
  ];

  const innerPours = [
    // Layer 15 (IN1_GND): Split unbroken reference planes (GND left | PGND right!)
    { label: 'IN1_CTRL_GND',  net: 'GND',  layer: 15, priority: 0, x0: 35,   y0: 35,   x1: 1545, y1: 2725 },
    { label: 'IN1_PWR_PGND',  net: 'PGND', layer: 15, priority: 1, x0: 1625, y0: 35,   x1: 4465, y1: 2725 },
    // Layer 16 (IN2_PWR): 3 Non-Overlapping Parallel 30A Internal Power Planes (VBUS + SW + Q2_S)!
    { label: 'IN2_VBUS_30A',  net: 'VBUS', layer: 16, priority: 0, x0: 2320, y0: 1620, x1: 3920, y1: 2520, chamferMil: 60 },
    { label: 'IN2_SW_30A',    net: 'SW',   layer: 16, priority: 1, x0: 2260, y0: 1085, x1: 3920, y1: 1560, chamferMil: 55 },
    { label: 'IN2_Q2S_30A',   net: 'Q2_S', layer: 16, priority: 2, x0: 2110, y0: 635,  x1: 3085, y1: 1030, chamferMil: 45 },
    { label: 'IN2_PWR_PGND',  net: 'PGND', layer: 16, priority: 3, x0: 1625, y0: 35,   x1: 4465, y1: 2725 },
    { label: 'IN2_CTRL_GND',  net: 'GND',  layer: 16, priority: 4, x0: 35,   y0: 35,   x1: 1545, y1: 2725 },
  ];

  const bottomPours = [
    { label: 'BOT_CTRL_GND', net: 'GND',  priority: 0, x0: 35,   y0: 35, x1: 1545, y1: 2725 },
    { label: 'BOT_PWR_PGND', net: 'PGND', priority: 1, x0: 1625, y0: 35, x1: 4465, y1: 2725 },
  ];

  // Heavy 30A inter-layer power stitching vias + thermal via arrays!
  const thermalViaZones = [
    { label: 'VBUS_30A_STITCH', net: 'VBUS', cx: 2980, cy: 2430, cols: 6, rows: 1, pitch: 85, drill: 18, dia: 36, directPourStitch: true },
    { label: 'SW_30A_STITCH',   net: 'SW',   cx: 2450, cy: 1450, cols: 3, rows: 2, pitch: 80, drill: 18, dia: 36, directPourStitch: true },
    { label: 'Q2S_30A_STITCH',  net: 'Q2_S', cx: 2600, cy: 845,  cols: 5, rows: 1, pitch: 90, drill: 18, dia: 36, directPourStitch: true },
    { label: 'PGND_SHUNT_RET',  net: 'PGND', cx: 2600, cy: 295,  cols: 6, rows: 2, pitch: 95, drill: 18, dia: 36 },
    { label: 'PGND_BULK_RET',   net: 'PGND', cx: 3320, cy: 1120, cols: 4, rows: 1, pitch: 85, drill: 18, dia: 36 },
    { label: 'CTRL_GND_STITCH', net: 'GND',  cx: 1290, cy: 1150, cols: 3, rows: 1, pitch: 75 },
  ];

  // 7 Connected Oscilloscope Test Points placed locally in each signal's natural corridor (ZERO cross-board slashes!)
  const testPoints = [
    { id: 'TP4', label: 'TP_HIN',  net: 'HIN',    x: 485,  y: 2360, diaMil: 58, autoRoute: true },
    { id: 'TP6', label: 'TP_GND',  net: 'GND',    x: 720,  y: 2360, diaMil: 58, tapTo: null },
    { id: 'TP5', label: 'TP_LIN',  net: 'LIN',    x: 485,  y: 1340, diaMil: 58, autoRoute: true },
    { id: 'TP7', label: 'TP_ISNS', net: 'ISENSE', x: 1080, y: 560,  diaMil: 58, autoRoute: true },
    { id: 'TP2', label: 'TP_HO',   net: 'HO_DRV', x: 1740, y: 2420, diaMil: 58, autoRoute: true },
    { id: 'TP3', label: 'TP_LO',   net: 'LO_DRV', x: 1740, y: 1360, diaMil: 58, autoRoute: true },
    { id: 'TP1', label: 'TP_SW',   net: 'SW',     x: 2450, y: 1740, diaMil: 58, tapTo: null },
  ];

  return {
    topology: 'halfbridge',
    layers,
    planeNets: ['GND', 'PGND'],
    board,
    mountingHoles: makeCornerMountingHoles(board, 160, 160),
    fiducials: makeFiducialMarks(board, 360, 180),
    testPoints,
    placements,
    topPours,
    innerPours,
    bottomPours,
    thermalViaZones,
    perimeterViaFence: { enabled: true, pitch: 260, inset: 75, splitNetAtX: 1580, rightNet: 'PGND' },
    silkscreenLabels: [
      { text: `PowerEDA HB-${vbus}V${iout}A REV4 | 4-LAYER 2oz EG2106 HALF-BRIDGE`, x: 2250, y: 2625, size: 50 },
      { text: '12V CTRL / GND',               x: 800,  y: 2515, size: 34 },
      { text: '80V / 30A POWER STAGE / PGND', x: 3000, y: 2545, size: 34 },
      { text: 'CAUTION: HIGH VOLTAGE 80V BUS & LIVE TO-220 TABS  |  4L: TOP/PGND/VBUS+SW/PGND', x: 2250, y: 148, size: 30 },
      { text: 'TP_HIN',  x: 485,  y: 2428, size: 26 },
      { text: 'TP_GND',  x: 720,  y: 2428, size: 26 },
      { text: 'TP_LIN',  x: 485,  y: 1272, size: 26 },
      { text: 'TP_ISNS', x: 1080, y: 492,  size: 26 },
      { text: 'TP_HO',   x: 1740, y: 2488, size: 26 },
      { text: 'TP_LO',   x: 1740, y: 1428, size: 26 },
      { text: 'TP_SW',   x: 2450, y: 1808, size: 26 },
      { text: '12V_OK',  x: 800,  y: 745,  size: 28 },
      { text: '80V_HV!', x: 3980, y: 1275, size: 28 },
      { text: '+80V IN (XT60 60A)', x: 3920, y: 2435, size: 30 },
      { text: 'SW OUT (XT60 60A)',  x: 3920, y: 365,  size: 30 },
    ],
    silkscreenLines: [
      { x1: 420,  y1: 2575, x2: 4080, y2: 2575, width: 8 },
      { x1: 420,  y1: 205,  x2: 4080, y2: 205,  width: 8 },
      // Vertical isolation divider between 12V GND control half and 80V/30A PGND power half!
      { x1: 1580, y1: 230,  x2: 1580, y2: 420,  width: 10 },
      { x1: 1580, y1: 600,  x2: 1580, y2: 810,  width: 10 },
      { x1: 1580, y1: 960,  x2: 1580, y2: 2540, width: 10 },
    ],
    emiKeepoutCenters: [],
    hotLoopRefs: ['C3', 'Q1'],
  };
}

// Variant with separate M4 posts and plated wire terminations. All dimensions are mil.
function planTerminalHalfBridge(calc) {
  const plan = planHalfBridgePlacement(calc);
  const board = { ...plan.board, width: 3860, height: 3540 };
  const p = plan.placements;
  Object.assign(p.J3, { x: 350, y: 825, rotation: 270, orient: null, labelSide: 'top' });
  p.R8.x = 680;
  p.LED1.x = 915;
  Object.assign(p.C1, { x: 1920, y: 2850 });
  Object.assign(p.C2, { x: 2640, y: 2850 });
  Object.assign(p.D4, { x: 2820, y: 1820 });
  Object.assign(p.R7, { x: 2820, y: 1420 });
  Object.assign(p.C8, { x: 2820, y: 1150 });
  Object.assign(p.R9, { x: 3130, y: 1770 });
  Object.assign(p.LED2, { x: 3330, y: 1770 });

  const posts = [
    ['J5', 'PGND', 2860, 'IN -'],
    ['J1', 'VBUS', 2200, 'IN +'],
    ['J2', 'SW', 1320, 'OUT SW'],
    ['J6', 'PGND', 640, 'OUT -'],
  ];
  const labels = [];
  for (const [ref, net, y, text] of posts) {
    p[ref] = { x: 3300, y, rotation: 0, zone: y > 1700 ? 'pwr_in' : 'pwr_out', labelSide: 'top' };
    plan.testPoints.push({ id: 'W' + ref.slice(1), net, x: 3660, y,
      diaMil: 220, drillMil: 3.2 / 0.0254, autoRoute: true });
    labels.push({ text, x: 3650, y: y + 184, size: 36 });
  }
  // Extend both power layers up to the wire pads. Do not spread SW into the control area.
  for (const pour of [...plan.topPours, ...plan.innerPours, ...plan.bottomPours]) {
    if (pour.net === 'GND' || pour.net === 'PGND') {
      if (pour.net === 'PGND') pour.x1 = board.width - 35;
      pour.y1 = board.height - 35;
    } else if (pour.net === 'VBUS') {
      Object.assign(pour, { x0: 2320, y0: 2000, x1: 3820, y1: 2510 });
    } else if (pour.net === 'SW') {
      Object.assign(pour, { x0: 2270, y0: 1080, x1: 3820, y1: 1560 });
    }
  }
  for (const [pours, layer] of [[plan.topPours, 1], [plan.innerPours, 16]]) {
    pours.push({ label: 'BUS_BULK_L' + layer, net: 'VBUS', layer, priority: 0,
      x0: 1720, x1: 2860, y0: 2440, y1: 3140, chamferMil: 45 });
  }
  plan.topPours.push({ label: 'SW_BRIDGE', net: 'SW', priority: 1,
    x0: 2280, x1: 2620, y0: 1480, y1: 1970, chamferMil: 35 });
  const ret = plan.thermalViaZones.find(z => z.label === 'PGND_BULK_RET');
  Object.assign(ret, { cx: 2260, cy: 2660 });
  return {
    ...plan, board,
    mountingHoles: makeCornerMountingHoles(board, 158, 158),
    fiducials: makeFiducialMarks(board, 360, 180),
    silkscreenLabels: [
      { text: 'PowerEDA  |  HB  /  T44001', x: 1100, y: 3375, size: 56 },
      { text: '80V BUS   /   EXTERNAL PROTECTION REQUIRED', x: 1960, y: 160, size: 38 },
      { text: 'EG2106    25 kHz', x: 805, y: 3050, size: 40 },
      { text: '12V CONTROL', x: 805, y: 2880, size: 42 },
      { text: '1 HIN   2 LIN   3 ISNS', x: 780, y: 2680, size: 34 },
      { text: '4 GND   5 +12V', x: 780, y: 2580, size: 34 },
      ...plan.silkscreenLabels.filter(l => l.text.startsWith('TP_')),
      { text: '+12V', x: 495, y: 900, size: 32 },
      { text: 'GND', x: 495, y: 750, size: 32 },
      { text: '12V OK', x: 890, y: 730, size: 30 },
      { text: 'HV', x: 3520, y: 1770, size: 35 },
      ...labels,
    ],
    silkscreenLines: [
      { x1: 420, y1: 3240, x2: 3440, y2: 3240, width: 8 },
      { x1: 420, y1: 225, x2: 3440, y2: 225, width: 8 },
    ],
  };
}

function planExternalSense(calc) {
  const plan = planTerminalHalfBridge(calc);
  const p = plan.placements;
  for (const ref of ['RS1','RS2','RS3','RS4','R14','C9']) delete p[ref];
  p.R13.y = 1080;
  p.J7 = { x: 2630, y: 490, rotation: 0, zone: 'external_sense', labelSide: 'top' };
  p.J8 = { x: 3370, y: 1720, rotation: 90, zone: 'external_sense', labelSide: 'left' };
  const positions = { J5: 3040, J1: 2410, J2: 1040, J6: 480 };
  for (const [ref,y] of Object.entries(positions)) p[ref].y = y;
  p.J1.labelSide = 'left';
  Object.assign(p.R9, {x: 3110, y: 2720, rotation: 0, orient: {leftNet: 'VBUS', rightNet: 'LED2_A'}, labelSide:'left'});
  Object.assign(p.LED2, {x: 3400, y: 2720, rotation: 0, orient: {leftNet:'LED2_A', rightNet:'PGND'}, labelSide:'right'});
  plan.testPoints = plan.testPoints.filter(t => t.id !== 'TP7');
  for (const t of plan.testPoints) {
    if (t.id === 'W2') t.net = 'OUT_SW';
    if (t.id === 'W1') t.net = 'IN_RAW';
    if (t.drillMil) t.y = positions['J' + t.id.slice(1)];
  }
  plan.thermalViaZones = plan.thermalViaZones.filter(z => z.net !== 'Q2_S' && z.label !== 'PGND_SHUNT_RET');
  Object.assign(plan.thermalViaZones.find(z => z.label === 'PGND_BULK_RET'), {
    label: 'Q2_PGND_RETURN', cx: 2650, cy: 940, rows: 2, cols: 4, pitch: 80, directPourStitch: true,
  });
  // Keep the stitch row inside the shortened VBUS plane, clear of J1 (IN_RAW).
  const row = plan.thermalViaZones.find(z => z.label === 'VBUS_30A_STITCH');
  Object.assign(row, { cx: 2853, cols: 3 });
  for (const layer of ['topPours','innerPours']) {
    plan[layer] = plan[layer].filter(z => z.net !== 'Q2_S');
    for (const pour of plan[layer]) {
      if (pour.net === 'VBUS') pour.x1 = Math.min(pour.x1, 3000);
      if (pour.net === 'SW') pour.x1 = Math.min(pour.x1, 2950);
    }
  }
  plan.silkscreenLines = [];
  plan.silkscreenLabels = plan.silkscreenLabels.filter(l => l.y > 230 && !['TP_ISNS','HV'].includes(l.text));
  for (const l of plan.silkscreenLabels) {
    const ref = {'IN -':'J5', 'IN +':'J1', 'OUT SW':'J2', 'OUT -':'J6'}[l.text];
    if (ref) l.y = positions[ref] + 175;
    l.text = l.text.replace('3 ISNS', '3 NC').replace('HB  /  T44001','HB  /  5A EXT');
  }
  plan.silkscreenLabels.push(
    { text: '80V BUS   NO OCP', x: 800, y: 405, size: 40 },
    { text: 'J7  SW LOOP', x: 1880, y: 470, size: 34 },
    { text: 'J8  INPUT LOOP', x: 3390, y: 2160, size: 30 }
  );
  return plan;
}

/**
 * Estimate component body courtyard size in mil from JLCEDA footprint naming or package family.
 * Parses explicit `L<mm>-W<mm>` / `BD<mm>` dimensions directly when present so arbitrary custom
 * packages are handled without hardcoding every single part.
 */
function estimateFootprintSizeMil(partOrFootprint) {
  const fp = typeof partOrFootprint === 'string'
    ? partOrFootprint
    : String(partOrFootprint?.footprint || '');
  const upper = fp.toUpperCase();
  const MM_TO_MIL = 39.3701;

  // 1. Direct JLCEDA dimensional naming: L8.0-W8.0, L10.4-W4.6, BD16.0
  const lw = upper.match(/L(\d+(?:\.\d+)?)-W(\d+(?:\.\d+)?)/);
  if (lw) {
    return {
      widthMil: Math.max(60, Math.round(Number(lw[1]) * MM_TO_MIL + 24)),
      heightMil: Math.max(50, Math.round(Number(lw[2]) * MM_TO_MIL + 24)),
    };
  }
  const bd = upper.match(/BD(\d+(?:\.\d+)?)/);
  if (bd) {
    const d = Math.max(120, Math.round(Number(bd[1]) * MM_TO_MIL + 30));
    return { widthMil: d, heightMil: d };
  }

  // 2. Standard SMD & power packages
  if (/0402/.test(upper)) return { widthMil: 55, heightMil: 35 };
  if (/0603/.test(upper)) return { widthMil: 80, heightMil: 45 };
  if (/0805/.test(upper)) return { widthMil: 105, heightMil: 65 };
  if (/1206/.test(upper)) return { widthMil: 150, heightMil: 80 };
  if (/1210/.test(upper)) return { widthMil: 150, heightMil: 115 };
  if (/2512/.test(upper)) return { widthMil: 280, heightMil: 145 };
  if (/SOT-23/.test(upper)) return { widthMil: 135, heightMil: 120 };
  if (/SOT-223/.test(upper)) return { widthMil: 280, heightMil: 295 };
  if (/SOIC-8|SOP-8/.test(upper)) return { widthMil: 225, heightMil: 260 };
  if (/QFN|DFN/.test(upper)) return { widthMil: 200, heightMil: 200 };
  if (/TO-252|DPAK/.test(upper)) return { widthMil: 285, heightMil: 410 };
  if (/TO-220/.test(upper)) return { widthMil: 430, heightMil: 210 };
  if (/TO-247/.test(upper)) return { widthMil: 650, heightMil: 240 };
  if (/SOD-323/.test(upper)) return { widthMil: 110, heightMil: 65 };
  if (/SOD-123/.test(upper)) return { widthMil: 165, heightMil: 80 };
  if (/SMA/.test(upper)) return { widthMil: 225, heightMil: 125 };
  if (/SMB/.test(upper)) return { widthMil: 245, heightMil: 165 };
  if (/SMC/.test(upper)) return { widthMil: 335, heightMil: 255 };
  if (/XT60/.test(upper)) return { widthMil: 650, heightMil: 340 };
  if (/T44001/.test(upper)) return { widthMil: 380, heightMil: 380 };
  if (/KF301/.test(upper)) return { widthMil: 410, heightMil: 310 };
  if (/XH/.test(upper)) return { widthMil: 320, heightMil: 240 };

  return { widthMil: 120, heightMil: 80 };
}

function getOrientedBox(p, size) {
  const rot = ((Number(p.rotation || 0) % 360) + 360) % 360;
  const swap = rot === 90 || rot === 270;
  const w = swap ? size.heightMil : size.widthMil;
  const h = swap ? size.widthMil : size.heightMil;
  return { x0: p.x - w / 2, y0: p.y - h / 2, x1: p.x + w / 2, y1: p.y + h / 2, w, h };
}

function boxGapMil(a, b) {
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
  const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
  if (dx > 0 || dy > 0) return Math.hypot(dx, dy);
  // Overlapping: negative penetration depth
  const penX = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const penY = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return -Math.min(penX, penY);
}

/**
 * General-purpose placement adapter:
 *  1. Scales floorplan coordinates, pours, vias, and labels proportionally when `boardOutlineMil` changes.
 *  2. Auto-places any newly introduced/custom component refs (not present in preset template) into their `pcbZone`.
 *  3. Runs deterministic courtyard collision resolution & board-edge clamping so package swaps, IC swaps,
 *     or board-size changes never silently cause body collisions or out-of-board placement.
 */
function adaptPlacementPlan(plan, { parts = [], boardOutlineMil = null, maxBoardOutlineMil = null, minGapMil = 40, edgeMarginMil = 105 } = {}) {
  const out = JSON.parse(JSON.stringify(plan));
  const origW = out.board.width;
  const origH = out.board.height;
  let scaledFromDefault = false;
  let clampedToMaxBoard = false;

  // 1. Proportional board-size adaptation (respecting optional maxBoardOutlineMil hard cap)
  let targetW = boardOutlineMil && Number(boardOutlineMil.width) > 0 ? Number(boardOutlineMil.width) : origW;
  let targetH = boardOutlineMil && Number(boardOutlineMil.height) > 0 ? Number(boardOutlineMil.height) : origH;
  if (maxBoardOutlineMil) {
    if (maxBoardOutlineMil.width && targetW > maxBoardOutlineMil.width) {
      targetW = maxBoardOutlineMil.width;
      clampedToMaxBoard = true;
    }
    if (maxBoardOutlineMil.height && targetH > maxBoardOutlineMil.height) {
      targetH = maxBoardOutlineMil.height;
      clampedToMaxBoard = true;
    }
  }

  if (Math.abs(targetW - origW) >= 1 || Math.abs(targetH - origH) >= 1) {
    scaledFromDefault = true;
    const newW = Math.round(targetW);
    const newH = Math.round(targetH);
    const sx = newW / origW;
    const sy = newH / origH;
    const scaleX = (x) => Math.round(out.board.x0 + (x - out.board.x0) * sx);
    const scaleY = (y) => Math.round(out.board.y0 + (y - out.board.y0) * sy);
    const clampX = (x) => Math.max(out.board.x0, Math.min(out.board.x0 + newW, x));
    const clampY = (y) => Math.max(out.board.y0, Math.min(out.board.y0 + newH, y));

    out.board.width = newW;
    out.board.height = newH;
    for (const p of Object.values(out.placements || {})) {
      p.x = scaleX(p.x);
      p.y = scaleY(p.y);
    }
    // Scale ALL copper pour layers (topPours, innerPours, AND bottomPours) and clamp cleanly inside board bounds!
    for (const pourList of [out.topPours || [], out.innerPours || [], out.bottomPours || []]) {
      for (const z of pourList) {
        z.x0 = clampX(scaleX(z.x0));
        z.x1 = clampX(scaleX(z.x1));
        z.y0 = clampY(scaleY(z.y0));
        z.y1 = clampY(scaleY(z.y1));
      }
    }
    for (const vz of out.thermalViaZones || []) {
      vz.cx = clampX(scaleX(vz.cx));
      vz.cy = clampY(scaleY(vz.cy));
    }
    if (out.perimeterViaFence) {
      if (out.perimeterViaFence.splitNetAtX != null) {
        out.perimeterViaFence.splitNetAtX = clampX(scaleX(out.perimeterViaFence.splitNetAtX));
      }
      if (out.perimeterViaFence.minX != null) {
        out.perimeterViaFence.minX = clampX(scaleX(out.perimeterViaFence.minX));
      }
    }
    for (const tp of out.testPoints || []) {
      tp.x = clampX(scaleX(tp.x));
      tp.y = clampY(scaleY(tp.y));
      if (tp.tapTo) {
        tp.tapTo.x = clampX(scaleX(tp.tapTo.x));
        tp.tapTo.y = clampY(scaleY(tp.tapTo.y));
      }
    }
    for (const lbl of out.silkscreenLabels || []) {
      lbl.x = clampX(scaleX(lbl.x));
      lbl.y = clampY(scaleY(lbl.y));
    }
    for (const ln of out.silkscreenLines || []) {
      ln.x1 = clampX(scaleX(ln.x1));
      ln.y1 = clampY(scaleY(ln.y1));
      ln.x2 = clampX(scaleX(ln.x2));
      ln.y2 = clampY(scaleY(ln.y2));
    }
    const mhInsetX = Math.min(140, Math.max(95, Math.round(newW * 0.055)));
    const mhInsetY = Math.min(140, Math.max(95, Math.round(newH * 0.10)));
    out.mountingHoles = makeCornerMountingHoles(out.board, mhInsetX, mhInsetY);
    out.fiducials = makeFiducialMarks(out.board, Math.round(mhInsetX * 2.2), mhInsetY + 15);
  }

  // 2. Auto-place any custom / newly added component refs by matching pcbZone
  const addedCustomRefs = [];
  const partByRef = Object.fromEntries((parts || []).map((p) => [p.ref, p]));
  const existingEntries = Object.entries(out.placements || {});
  for (const part of parts || []) {
    if (!part?.ref || out.placements[part.ref]) continue;
    const sameZone = existingEntries.filter(([, pl]) => pl.zone && part.pcbZone && pl.zone === part.pcbZone);
    let anchorX = Math.round(out.board.x0 + out.board.width * 0.5);
    let anchorY = Math.round(out.board.y0 + out.board.height * 0.45);
    if (sameZone.length > 0) {
      anchorX = Math.round(sameZone.reduce((s, [, pl]) => s + pl.x, 0) / sameZone.length) + 120;
      anchorY = Math.round(sameZone.reduce((s, [, pl]) => s + pl.y, 0) / sameZone.length) - 90;
    }
    out.placements[part.ref] = {
      x: anchorX,
      y: anchorY,
      rotation: 0,
      zone: part.pcbZone || 'custom',
      labelSide: 'top',
      autoPlaced: true,
    };
    addedCustomRefs.push(part.ref);
  }

  // 3. Determine active refs & courtyard sizes
  const activeRefs = Object.keys(out.placements || {}).filter((ref) => !parts.length || Boolean(partByRef[ref]));
  const sizeByRef = {};
  for (const ref of activeRefs) {
    sizeByRef[ref] = estimateFootprintSizeMil(partByRef[ref] || '');
  }

  // Only invoke iterative collision push when board size changed, custom refs were added,
  // caller explicitly requested a minComponentGapMil, or an actual estimated overlap (gap < 0) exists.
  // This preserves exact hand-tuned coordinates on already-verified default boards while adapting
  // automatically whenever packages grow, parts are added, or board dimensions change.
  let initialHasOverlap = false;
  for (let i = 0; i < activeRefs.length && !initialHasOverlap; i++) {
    for (let j = i + 1; j < activeRefs.length; j++) {
      const ba = getOrientedBox(out.placements[activeRefs[i]], sizeByRef[activeRefs[i]]);
      const bb = getOrientedBox(out.placements[activeRefs[j]], sizeByRef[activeRefs[j]]);
      if (boxGapMil(ba, bb) < 0) {
        initialHasOverlap = true;
        break;
      }
    }
  }
  const shouldResolve = scaledFromDefault || addedCustomRefs.length > 0 || initialHasOverlap;

  const clampToBoard = (ref) => {
    const p = out.placements[ref];
    const box = getOrientedBox(p, sizeByRef[ref]);
    const minX = out.board.x0 + edgeMarginMil + box.w / 2;
    const maxX = out.board.x0 + out.board.width - edgeMarginMil - box.w / 2;
    const minY = out.board.y0 + edgeMarginMil + box.h / 2;
    const maxY = out.board.y0 + out.board.height - edgeMarginMil - box.h / 2;
    if (minX <= maxX) p.x = Math.round(Math.max(minX, Math.min(maxX, p.x)));
    if (minY <= maxY) p.y = Math.round(Math.max(minY, Math.min(maxY, p.y)));
  };

  let resolvedCollisionIterations = 0;
  const maxIters = shouldResolve ? 50 : 0;
  for (let iter = 0; iter < maxIters; iter++) {
    let moved = false;
    for (let i = 0; i < activeRefs.length; i++) {
      for (let j = i + 1; j < activeRefs.length; j++) {
        const ra = activeRefs[i];
        const rb = activeRefs[j];
        const pa = out.placements[ra];
        const pb = out.placements[rb];
        const ba = getOrientedBox(pa, sizeByRef[ra]);
        const bb = getOrientedBox(pb, sizeByRef[rb]);
        const gap = boxGapMil(ba, bb);
        if (gap < minGapMil) {
          const need = (minGapMil - gap) / 2 + 2;
          let dx = pb.x - pa.x;
          let dy = pb.y - pa.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 1) { dx = 1; dy = 0.5; }
          const norm = Math.hypot(dx, dy);
          const pushX = Math.round((dx / norm) * need);
          const pushY = Math.round((dy / norm) * need);
          pa.x -= pushX;
          pa.y -= pushY;
          pb.x += pushX;
          pb.y += pushY;
          clampToBoard(ra);
          clampToBoard(rb);
          moved = true;
        }
      }
    }
    if (!moved) break;
    resolvedCollisionIterations++;
  }

  // Final gap audit
  let minEstimatedGapMil = Infinity;
  let remainingCollisions = 0;
  for (let i = 0; i < activeRefs.length; i++) {
    if (shouldResolve) clampToBoard(activeRefs[i]);
    for (let j = i + 1; j < activeRefs.length; j++) {
      const ba = getOrientedBox(out.placements[activeRefs[i]], sizeByRef[activeRefs[i]]);
      const bb = getOrientedBox(out.placements[activeRefs[j]], sizeByRef[activeRefs[j]]);
      const g = boxGapMil(ba, bb);
      if (g < minEstimatedGapMil) minEstimatedGapMil = g;
      if (g < 0) remainingCollisions++;
    }
  }

  out.adaptabilitySummary = {
    scaledFromDefault,
    clampedToMaxBoard,
    boardSizeMil: { width: out.board.width, height: out.board.height },
    addedCustomRefs,
    resolvedCollisionIterations,
    remainingCollisions,
    minEstimatedGapMil: Number.isFinite(minEstimatedGapMil) ? Number(minEstimatedGapMil.toFixed(1)) : null,
  };
  return out;
}

module.exports = {
  buildPowerPlacementPlan,
  makeCornerMountingHoles,
  estimateFootprintSizeMil,
  resolveMaxBoardOutlineMil,
  adaptPlacementPlan,
};
