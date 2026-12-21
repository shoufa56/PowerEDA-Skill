'use strict';

/**
 * Power-Electronics Modular PCB Floorplanner (mil coordinates, board origin [0..W, 0..H]).
 * Enforces:
 *  1. Left-to-right power flow: Input -> Overcurrent/Overvoltage Protection -> CIN -> IC/L -> COUT -> Output
 *  2. Tight high-frequency hot loops (CIN <-> IC for Buck; SW <-> Diode <-> COUT for Boost)
 *  3. Quiet feedback divider zone spatially isolated from SW switch node and inductor magnetic field
 *  4. Thermal headroom around power IC / bridge / LDO for copper pours & thermal via arrays
 *  5. Clear AC-to-DC safety separation zone for rectifier topologies
 */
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
  // Board: 2200 x 1400 mil (~55.9mm x 35.6mm), clean spacious 2-layer power board
  return {
    topology: 'buck',
    board: { x0: 0, y0: 0, width: 2200, height: 1400 },
    placements: {
      // Zone 1: Input & Overvoltage / Overcurrent Protection (left edge)
      J1: { x: 220, y: 800, rotation: 90, zone: 'input' },
      F1: { x: 470, y: 970, rotation: 0, zone: 'protection' },
      D1: { x: 660, y: 740, rotation: 270, zone: 'protection' }, // Cathode(1)=VIN up, Anode(2)=GND down
      // Zone 2: Tight Buck Input Hot Loop (CIN right next to U1 VIN/GND)
      C1: { x: 840, y: 780, rotation: 270, zone: 'cin' }, // 1206 10uF 50V: VIN up, GND down
      C2: { x: 975, y: 820, rotation: 270, zone: 'cin_hf' }, // 0603 100nF HF decouple < 150mil from U1!
      // Zone 3: Power Switching Core (U1 rot=180: VIN top-left, SW top-mid, GND top-right; FB/EN/BST bottom!)
      U1: { x: 1120, y: 830, rotation: 180, zone: 'ic' },
      R1: { x: 1210, y: 610, rotation: 90, zone: 'control' }, // EN pull-up right of FB path so FB stays 100% on Top layer!
      C3: { x: 1280, y: 780, rotation: 90, zone: 'boot' }, // Bootstrap BST-SW short loop
      L1: { x: 1450, y: 980, rotation: 180, zone: 'inductor' }, // 8x8mm shielded: SW faces left, VOUT faces right
      // Zone 4: Output Filtering (tight against L1 VOUT)
      C4: { x: 1710, y: 820, rotation: 270, zone: 'cout' },
      C5: { x: 1830, y: 820, rotation: 270, zone: 'cout' },
      C6: { x: 1930, y: 820, rotation: 270, zone: 'cout' },
      // Zone 5: Quiet Feedback Network (lower half, >= 400mil away from SW island!)
      R2: { x: 1560, y: 400, rotation: 180, zone: 'feedback' }, // VOUT right -> FB left
      R3: { x: 1360, y: 400, rotation: 180, zone: 'feedback' }, // FB right -> GND left
      // Zone 6: Output Connector (right edge)
      J2: { x: 2050, y: 800, rotation: 90, zone: 'output' },
    },
    // Dedicated thermal & GND stitching via zones (verified against obstacles before placing)
    thermalViaZones: [
      { label: 'U1_GND_THERMAL', net: 'GND', cx: 1150, cy: 1120, cols: 4, rows: 2, pitch: 55 },
      { label: 'CIN_GND_RETURN', net: 'GND', cx: 880, cy: 520, cols: 2, rows: 1, pitch: 65 },
      { label: 'COUT_GND_RETURN', net: 'GND', cx: 1800, cy: 520, cols: 3, rows: 1, pitch: 75 },
    ],
    // Local top-layer high-current copper regions / keepouts
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 180 }],
    hotLoopRefs: ['C2', 'U1'],
  };
}

function planBoostPlacement(calc) {
  return {
    topology: 'boost',
    board: { x0: 0, y0: 0, width: 2200, height: 1400 },
    placements: {
      // Zone 1: Input & Protection
      J1: { x: 220, y: 800, rotation: 90, zone: 'input' },
      F1: { x: 470, y: 970, rotation: 0, zone: 'protection' },
      D2: { x: 660, y: 740, rotation: 270, zone: 'protection' },
      // Zone 2: Input Filtering
      C1: { x: 840, y: 780, rotation: 270, zone: 'cin' },
      C2: { x: 960, y: 780, rotation: 270, zone: 'cin_hf' },
      // Zone 3: Boost Core (L1 feeds SW right into U1.SW & D1.Anode!)
      L1: { x: 1090, y: 980, rotation: 0, zone: 'inductor' }, // 4x4mm shielded
      U1: { x: 1210, y: 770, rotation: 0, zone: 'ic' }, // MT3608 SOT-23-6
      R1: { x: 1060, y: 600, rotation: 270, zone: 'control' },
      // Zone 4: Boost High di/dt Output Hot Loop (D1 Cathode tight to C3/C4/C5!)
      D1: { x: 1440, y: 960, rotation: 180, zone: 'diode' }, // SS34 SMA: Anode(2)=SW left, Cathode(1)=VOUT right
      C3: { x: 1660, y: 840, rotation: 270, zone: 'cout' },
      C4: { x: 1780, y: 840, rotation: 270, zone: 'cout' },
      C5: { x: 1890, y: 840, rotation: 270, zone: 'cout' },
      // Zone 5: Quiet Feedback Network (bottom quiet area away from SW & L1)
      R2: { x: 1580, y: 400, rotation: 180, zone: 'feedback' },
      R3: { x: 1380, y: 400, rotation: 180, zone: 'feedback' },
      // Zone 6: Output Connector
      J2: { x: 2040, y: 800, rotation: 90, zone: 'output' },
    },
    thermalViaZones: [
      { label: 'U1_GND_THERMAL', net: 'GND', cx: 1210, cy: 620, cols: 3, rows: 1, pitch: 55 },
      { label: 'COUT_HOTLOOP_GND', net: 'GND', cx: 1720, cy: 590, cols: 3, rows: 2, pitch: 65 },
    ],
    emiKeepoutCenters: [{ ref: 'L1', radiusMil: 140 }],
    hotLoopRefs: ['D1', 'C3'],
  };
}

function planRectifierPlacement(calc) {
  // Spacious 2600 x 1500 mil (~66mm x 38mm) board accommodating AC isolation + 16mm 3300uF cap + SOT-223 thermal copper
  return {
    topology: 'rectifier',
    board: { x0: 0, y0: 0, width: 2600, height: 1500 },
    placements: {
      // AC Safety Input Zone (left)
      J1: { x: 230, y: 780, rotation: 90, zone: 'input' },
      F1: { x: 480, y: 980, rotation: 0, zone: 'protection' },
      BR1: { x: 780, y: 800, rotation: 0, zone: 'bridge' }, // MB6S bridge
      // DC Bus Surge Protection & Bulk Filter Zone (center)
      D1: { x: 1030, y: 800, rotation: 270, zone: 'protection' }, // SMBJ18A TVS
      C1: { x: 1410, y: 800, rotation: 90, zone: 'bulk' }, // 3300uF 16mm radial electrolytic (needs clearance!)
      // Post-Regulator Thermal Zone (AMS1117 SOT-223: give generous clearance around 256x275 mil package!)
      C2: { x: 1730, y: 800, rotation: 270, zone: 'cin_hf' },
      U1: { x: 1960, y: 860, rotation: 90, zone: 'ic' },
      C3: { x: 2220, y: 800, rotation: 270, zone: 'cout' },
      C4: { x: 2330, y: 800, rotation: 270, zone: 'cout' },
      J2: { x: 2470, y: 780, rotation: 90, zone: 'output' },
    },
    thermalViaZones: [
      { label: 'BR1_THERMAL_GND', net: 'GND', cx: 880, cy: 520, cols: 3, rows: 1, pitch: 65 },
      { label: 'LDO_THERMAL_GND', net: 'GND', cx: 2010, cy: 1120, cols: 3, rows: 2, pitch: 60 },
      { label: 'LDO_GND_RETURN', net: 'GND', cx: 2200, cy: 520, cols: 3, rows: 1, pitch: 65 },
    ],
    emiKeepoutCenters: [],
    hotLoopRefs: ['C2', 'U1'],
  };
}

function planLdoPlacement(calc) {
  return {
    topology: 'ldo',
    board: { x0: 0, y0: 0, width: 1800, height: 1200 },
    placements: {
      J1: { x: 220, y: 650, rotation: 90, zone: 'input' },
      D1: { x: 480, y: 650, rotation: 270, zone: 'protection' },
      C1: { x: 680, y: 650, rotation: 270, zone: 'cin' },
      C2: { x: 800, y: 650, rotation: 270, zone: 'cin_hf' },
      U1: { x: 1020, y: 690, rotation: 0, zone: 'ic' },
      C3: { x: 1260, y: 650, rotation: 270, zone: 'cout' },
      C4: { x: 1380, y: 650, rotation: 270, zone: 'cout' },
      J2: { x: 1620, y: 650, rotation: 90, zone: 'output' },
    },
    thermalViaZones: [
      { label: 'LDO_THERMAL_VOUT', net: 'VOUT', cx: 1020, cy: 900, cols: 3, rows: 2, pitch: 55 },
      { label: 'LDO_GND_RETURN', net: 'GND', cx: 1020, cy: 420, cols: 3, rows: 1, pitch: 65 },
    ],
    emiKeepoutCenters: [],
    hotLoopRefs: ['C2', 'U1'],
  };
}

module.exports = { buildPowerPlacementPlan };
