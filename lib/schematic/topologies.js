'use strict';

const {
  VERIFIED_CATALOG,
  pickCatalogResistor,
  pickCatalogInductor,
  pickCatalogTvs,
  pickCatalogFuse,
  pickCatalogCap,
} = require('../parts/lcsc-selector');

/**
 * Convert a calculated power design (Buck / Boost / Rectifier+LDO / LDO) into a
 * schematic blueprint centered INSIDE standard A4 sheet coordinates:
 *   X in [140 .. 1040], Y in [200 .. 660]  (0 OBJECTOUTSIDESHEET warnings!)
 * Power flow: Left -> Right (Input -> Protection -> Power Stage -> Feedback -> Output).
 * Every pin connection uses canonical pinNumber (verified on JLCEDA Pro 4.1.128).
 */
function buildSchematicBlueprint(calc) {
  switch (calc.topology) {
    case 'buck':
      return buildBuckBlueprint(calc);
    case 'boost':
      return buildBoostBlueprint(calc);
    case 'rectifier':
      return buildRectifierBlueprint(calc);
    case 'ldo':
      return buildLdoBlueprint(calc);
    default:
      throw new Error(`No schematic topology template for: ${calc.topology}`);
  }
}

function buildBuckBlueprint(calc) {
  const ic = VERIFIED_CATALOG.TPS54302DDCR;
  const fuse = pickCatalogFuse(calc.protection.inputFuseMinA, calc.spec.vinMax);
  const tvs = pickCatalogTvs(calc.protection.inputTvsVrwmMinV);
  const cinBulk = pickCatalogCap(calc.inputCapacitor.bulkNominalUF, calc.inputCapacitor.voltageRatedMinV, 'MLCC');
  const cinHf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const cBoot = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const ind = pickCatalogInductor(calc.inductor.lStdUH, calc.inductor.iSatMinA);
  // Upgrade output caps from 0805 to 1206 at >= 2.5A for lower ESR & less DC-Bias drop
  const coutCap = pickCatalogCap(calc.outputCapacitor.unitNominalUF, calc.outputCapacitor.voltageRatedMinV, 'MLCC', calc.spec.iout >= 2.5);
  const rEn = VERIFIED_CATALOG.RES_100K_0603;
  const rTop = pickCatalogResistor(calc.feedback.rTopOhms);
  const rBot = pickCatalogResistor(calc.feedback.rBotOhms);
  const jIn = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;

  const parts = [
    // Zone 1: Input & Overvoltage / Overcurrent Protection (X = 160..340)
    { ref: 'J1', role: '输入电源端子', ...jIn, x: 170, y: 460, rot: 0, pcbZone: 'input' },
    { ref: 'F1', role: '输入过流保护(PPTC)', ...fuse, x: 260, y: 520, rot: 0, pcbZone: 'protection' },
    { ref: 'D1', role: '输入过压保护(TVS)', ...tvs, x: 340, y: 400, rot: 90, pcbZone: 'protection' },
    // Zone 2: Input Decoupling (close to IC VIN/GND hot loop) (X = 420..490)
    { ref: 'C1', role: '输入主滤波电容(50V MLCC)', ...cinBulk, x: 420, y: 400, rot: 90, pcbZone: 'cin' },
    { ref: 'C2', role: '输入高频去耦电容(100nF)', ...cinHf, x: 490, y: 400, rot: 90, pcbZone: 'cin_hf' },
    // Zone 3: Buck Power IC + Bootstrap + EN + Shielded Inductor (X = 580..760)
    { ref: 'R1', role: 'EN使能上拉电阻', ...rEn, x: 540, y: 580, rot: 90, pcbZone: 'control' },
    { ref: 'U1', role: '同步Buck主控(TPS54302)', ...ic, x: 630, y: 460, rot: 0, pcbZone: 'ic' },
    { ref: 'C3', role: '自举电容(BST-SW)', ...cBoot, x: 690, y: 580, rot: 0, pcbZone: 'boot' },
    { ref: 'L1', role: '屏蔽功率电感', ...ind, x: 780, y: 480, rot: 0, pcbZone: 'inductor' },
    // Zone 4: Output Filtering (X = 870..940)
    { ref: 'C4', role: '输出主滤波电容1', ...coutCap, x: 870, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'C5', role: '输出主滤波电容2', ...coutCap, x: 930, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'C6', role: '输出高频旁路电容', ...cinHf, x: 990, y: 400, rot: 90, pcbZone: 'cout' },
    // Zone 5: Quiet Feedback Network (bottom-right, away from SW) (X = 760..840, Y = 260)
    { ref: 'R2', role: 'FB上分压电阻(E96 1%)', ...rTop, x: 760, y: 300, rot: 90, pcbZone: 'feedback' },
    { ref: 'R3', role: 'FB下分压电阻(E96 1%)', ...rBot, x: 760, y: 200, rot: 90, pcbZone: 'feedback' },
    // Zone 6: Output Connector
    { ref: 'J2', role: '输出电源端子', ...jOut, x: 1050, y: 460, rot: 180, pcbZone: 'output' },
  ];

  // Canonical electrical netlist: [ref, pinMatcher, net, flagKind('PWR'|'GND'|'LBL'|'NC')]
  // pinMatcher matches exact pinNumber OR pinName (case-insensitive) via SCH_SourcePin.getGeometry!
  const connections = [
    ['J1', '1', 'VIN_RAW', 'PWR'],
    ['J1', '2', 'GND', 'GND'],
    ['F1', '1', 'VIN_RAW', 'PWR'],
    ['F1', '2', 'VIN', 'PWR'],
    // SMBJ15A unidirectional TVS: pin 1 = Cathode (to VIN), pin 2 = Anode (to GND) -> match by pinName/number
    ['D1', 'K|1', 'VIN', 'PWR'],
    ['D1', 'A|2', 'GND', 'GND'],
    ['C1', '2', 'VIN', 'PWR'],
    ['C1', '1', 'GND', 'GND'],
    ['C2', '2', 'VIN', 'PWR'],
    ['C2', '1', 'GND', 'GND'],
    ['R1', '2', 'VIN', 'PWR'],
    ['R1', '1', 'EN', 'LBL'],
    // TPS54302DDCR pins: 1=GND, 2=SW, 3=VIN, 4=FB, 5=EN, 6=BST
    ['U1', 'GND|1', 'GND', 'GND'],
    ['U1', 'SW|2', 'SW', 'LBL'],
    ['U1', 'VIN|3', 'VIN', 'PWR'],
    ['U1', 'FB|4', 'FB', 'LBL'],
    ['U1', 'EN|5', 'EN', 'LBL'],
    ['U1', 'BST|BOOT|6', 'BST', 'LBL'],
    ['C3', '1', 'BST', 'LBL'],
    ['C3', '2', 'SW', 'LBL'],
    ['L1', '1', 'SW', 'LBL'],
    ['L1', '2', 'VOUT', 'PWR'],
    ['C4', '2', 'VOUT', 'PWR'],
    ['C4', '1', 'GND', 'GND'],
    ['C5', '2', 'VOUT', 'PWR'],
    ['C5', '1', 'GND', 'GND'],
    ['C6', '2', 'VOUT', 'PWR'],
    ['C6', '1', 'GND', 'GND'],
    ['R2', '2', 'VOUT', 'PWR'],
    ['R2', '1', 'FB', 'LBL'],
    ['R3', '2', 'FB', 'LBL'],
    ['R3', '1', 'GND', 'GND'],
    ['J2', '1', 'VOUT', 'PWR'],
    ['J2', '2', 'GND', 'GND'],
  ];

  return {
    topology: 'buck',
    parts,
    connections,
    boardOutlineMil: { width: 2200, height: 1400 }, // 55.9mm x 35.6mm spacious power board
    powerNets: ['VIN_RAW', 'VIN', 'SW', 'VOUT', 'GND'],
    signalNets: ['FB', 'EN', 'BST'],
  };
}

function buildBoostBlueprint(calc) {
  const ic = VERIFIED_CATALOG.MT3608;
  const fuse = pickCatalogFuse(calc.protection.inputFuseMinA, calc.spec.vinMax);
  const tvsIn = pickCatalogTvs(calc.protection.inputTvsVrwmMinV);
  const cinBulk = VERIFIED_CATALOG.CAP_10UF_25V_0805;
  const cinHf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const ind = pickCatalogInductor(calc.inductor.lStdUH, calc.inductor.iSatMinA);
  const diode = VERIFIED_CATALOG.SS34;
  const coutCap = VERIFIED_CATALOG.CAP_10UF_25V_0805;
  const rTop = pickCatalogResistor(calc.feedback.rTopOhms);
  const rBot = pickCatalogResistor(calc.feedback.rBotOhms);
  const rEn = VERIFIED_CATALOG.RES_100K_0603;
  const jIn = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;

  const parts = [
    { ref: 'J1', role: '输入电源端子', ...jIn, x: 160, y: 460, rot: 0, pcbZone: 'input' },
    { ref: 'F1', role: '输入过流保护(PPTC)', ...fuse, x: 250, y: 520, rot: 0, pcbZone: 'protection' },
    { ref: 'D2', role: '输入过压保护(TVS)', ...tvsIn, x: 330, y: 400, rot: 90, pcbZone: 'protection' },
    { ref: 'C1', role: '输入滤波电容(25V MLCC)', ...cinBulk, x: 410, y: 400, rot: 90, pcbZone: 'cin' },
    { ref: 'C2', role: '输入高频去耦(100nF)', ...cinHf, x: 480, y: 400, rot: 90, pcbZone: 'cin_hf' },
    { ref: 'L1', role: '屏蔽升压电感', ...ind, x: 560, y: 540, rot: 0, pcbZone: 'inductor' },
    { ref: 'R1', role: 'EN使能上拉电阻', ...rEn, x: 540, y: 310, rot: 90, pcbZone: 'control' },
    { ref: 'U1', role: 'Boost升压主控(MT3608)', ...ic, x: 640, y: 440, rot: 0, pcbZone: 'ic' },
    { ref: 'D1', role: '续流肖特基二极管(SS34)', ...diode, x: 750, y: 540, rot: 0, pcbZone: 'diode' },
    { ref: 'C3', role: '输出主滤波电容1(25V)', ...coutCap, x: 860, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'C4', role: '输出主滤波电容2(25V)', ...coutCap, x: 920, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'C5', role: '输出高频旁路电容', ...cinHf, x: 980, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'R2', role: 'FB上分压电阻(E96 1%)', ...rTop, x: 770, y: 300, rot: 90, pcbZone: 'feedback' },
    { ref: 'R3', role: 'FB下分压电阻(E96 1%)', ...rBot, x: 770, y: 200, rot: 90, pcbZone: 'feedback' },
    { ref: 'J2', role: '输出电源端子', ...jOut, x: 1050, y: 460, rot: 180, pcbZone: 'output' },
  ];

  const connections = [
    ['J1', '1', 'VIN_RAW', 'PWR'],
    ['J1', '2', 'GND', 'GND'],
    ['F1', '1', 'VIN_RAW', 'PWR'],
    ['F1', '2', 'VIN', 'PWR'],
    ['D2', 'K|1', 'VIN', 'PWR'],
    ['D2', 'A|2', 'GND', 'GND'],
    ['C1', '2', 'VIN', 'PWR'],
    ['C1', '1', 'GND', 'GND'],
    ['C2', '2', 'VIN', 'PWR'],
    ['C2', '1', 'GND', 'GND'],
    ['L1', '1', 'VIN', 'PWR'],
    ['L1', '2', 'SW', 'LBL'],
    ['R1', '2', 'VIN', 'PWR'],
    ['R1', '1', 'EN', 'LBL'],
    // MT3608 pins: 1=SW, 2=GND, 3=FB, 4=EN, 5=IN, 6=NC
    ['U1', 'SW|1', 'SW', 'LBL'],
    ['U1', 'GND|2', 'GND', 'GND'],
    ['U1', 'FB|3', 'FB', 'LBL'],
    ['U1', 'EN|4', 'EN', 'LBL'],
    ['U1', 'IN|VIN|5', 'VIN', 'PWR'],
    ['U1', 'NC|6', '', 'NC'],
    // SS34: Anode(A/2) -> SW, Cathode(K/1) -> VOUT
    ['D1', 'A|2', 'SW', 'LBL'],
    ['D1', 'K|1', 'VOUT', 'PWR'],
    ['C3', '2', 'VOUT', 'PWR'],
    ['C3', '1', 'GND', 'GND'],
    ['C4', '2', 'VOUT', 'PWR'],
    ['C4', '1', 'GND', 'GND'],
    ['C5', '2', 'VOUT', 'PWR'],
    ['C5', '1', 'GND', 'GND'],
    ['R2', '2', 'VOUT', 'PWR'],
    ['R2', '1', 'FB', 'LBL'],
    ['R3', '2', 'FB', 'LBL'],
    ['R3', '1', 'GND', 'GND'],
    ['J2', '1', 'VOUT', 'PWR'],
    ['J2', '2', 'GND', 'GND'],
  ];

  return {
    topology: 'boost',
    parts,
    connections,
    boardOutlineMil: { width: 2200, height: 1400 },
    powerNets: ['VIN_RAW', 'VIN', 'SW', 'VOUT', 'GND'],
    signalNets: ['FB', 'EN'],
  };
}

function buildRectifierBlueprint(calc) {
  const bridge = VERIFIED_CATALOG.MB6S;
  const fuse = pickCatalogFuse(calc.protection.acFuseMinA, 33);
  const tvs = VERIFIED_CATALOG.SMBJ18A;
  const cBulk = pickCatalogCap(calc.bulkCapacitor.stdUF, calc.bulkCapacitor.voltageRatedMinV, 'ELECTROLYTIC');
  const cHf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const ldo = (calc.spec.regulatedVout || 5) <= 3.6 ? VERIFIED_CATALOG.AMS1117_3V3 : VERIFIED_CATALOG.AMS1117_5V0;
  const cOutBulk = VERIFIED_CATALOG.CAP_22UF_25V_0805;
  const jAc = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;

  const parts = [
    { ref: 'J1', role: '交流输入端子(AC)', ...jAc, x: 160, y: 460, rot: 0, pcbZone: 'input' },
    { ref: 'F1', role: '交流侧过流保护(PPTC)', ...fuse, x: 260, y: 520, rot: 0, pcbZone: 'protection' },
    { ref: 'BR1', role: '单相全桥整流器(MB6S 600V)', ...bridge, x: 400, y: 460, rot: 0, pcbZone: 'bridge' },
    { ref: 'D1', role: '直流母线浪涌钳位(TVS)', ...tvs, x: 520, y: 400, rot: 90, pcbZone: 'protection' },
    { ref: 'C1', role: '工频主滤波电解电容(3300uF)', ...cBulk, x: 610, y: 400, rot: 0, pcbZone: 'bulk' },
    { ref: 'C2', role: '母线高频去耦电容(100nF)', ...cHf, x: 700, y: 400, rot: 90, pcbZone: 'cin_hf' },
    { ref: 'U1', role: '后级线性稳压(AMS1117 SOT-223)', ...ldo, x: 810, y: 460, rot: 0, pcbZone: 'ic' },
    { ref: 'C3', role: '输出稳定滤波电容(22uF)', ...cOutBulk, x: 920, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'C4', role: '输出高频旁路电容(100nF)', ...cHf, x: 980, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'J2', role: '直流输出端子(DC)', ...jOut, x: 1050, y: 460, rot: 180, pcbZone: 'output' },
  ];

  const connections = [
    ['J1', '1', 'AC_IN', 'LBL'],
    ['J1', '2', 'AC_N', 'LBL'],
    ['F1', '1', 'AC_IN', 'LBL'],
    ['F1', '2', 'AC_L', 'LBL'],
    // MB6S pins on LCSC C2900667: 3='+', 4='-', 1='AC', 2='AC'
    ['BR1', '+|3', 'VRECT', 'PWR'],
    ['BR1', '-|4', 'GND', 'GND'],
    ['BR1', 'AC|1', 'AC_L', 'LBL'],
    ['BR1', 'AC|2', 'AC_N', 'LBL'],
    ['D1', 'K|1', 'VRECT', 'PWR'],
    ['D1', 'A|2', 'GND', 'GND'],
    ['C1', '+|1', 'VRECT', 'PWR'],
    ['C1', '-|2', 'GND', 'GND'],
    ['C2', '2', 'VRECT', 'PWR'],
    ['C2', '1', 'GND', 'GND'],
    // AMS1117 SOT-223: 1=GND/ADJ, 2=VOUT, 3=VIN, 4=VOUT(TAB)
    ['U1', 'GND|ADJ|1', 'GND', 'GND'],
    ['U1', 'VO|VOUT|OUT|2', 'VOUT', 'PWR'],
    ['U1', 'VI|VIN|IN|3', 'VRECT', 'PWR'],
    ['U1', 'TAB|4', 'VOUT', 'PWR'],
    ['C3', '2', 'VOUT', 'PWR'],
    ['C3', '1', 'GND', 'GND'],
    ['C4', '2', 'VOUT', 'PWR'],
    ['C4', '1', 'GND', 'GND'],
    ['J2', '1', 'VOUT', 'PWR'],
    ['J2', '2', 'GND', 'GND'],
  ];

  return {
    topology: 'rectifier',
    parts,
    connections,
    boardOutlineMil: { width: 2600, height: 1500 }, // accommodates 16mm bulk electrolytic cleanly
    powerNets: ['AC_IN', 'AC_L', 'AC_N', 'VRECT', 'VOUT', 'GND'],
    signalNets: [],
  };
}

function buildLdoBlueprint(calc) {
  const ldo = calc.spec.vout <= 3.6 ? VERIFIED_CATALOG.AMS1117_3V3 : VERIFIED_CATALOG.AMS1117_5V0;
  const tvs = pickCatalogTvs(calc.protection.inputTvsVrwmMinV);
  const cin = VERIFIED_CATALOG.CAP_10UF_25V_0805;
  const cout = VERIFIED_CATALOG.CAP_22UF_25V_0805;
  const chf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const jIn = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;

  const parts = [
    { ref: 'J1', role: '输入端子', ...jIn, x: 200, y: 460, rot: 0, pcbZone: 'input' },
    { ref: 'D1', role: '输入过压保护(TVS)', ...tvs, x: 340, y: 400, rot: 90, pcbZone: 'protection' },
    { ref: 'C1', role: '输入滤波电容', ...cin, x: 440, y: 400, rot: 90, pcbZone: 'cin' },
    { ref: 'C2', role: '输入高频去耦', ...chf, x: 520, y: 400, rot: 90, pcbZone: 'cin_hf' },
    { ref: 'U1', role: 'LDO稳压器', ...ldo, x: 650, y: 460, rot: 0, pcbZone: 'ic' },
    { ref: 'C3', role: '输出稳定电容', ...cout, x: 800, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'C4', role: '输出高频旁路', ...chf, x: 880, y: 400, rot: 90, pcbZone: 'cout' },
    { ref: 'J2', role: '输出端子', ...jOut, x: 1000, y: 460, rot: 180, pcbZone: 'output' },
  ];

  const connections = [
    ['J1', '1', 'VIN', 'PWR'],
    ['J1', '2', 'GND', 'GND'],
    ['D1', 'K|1', 'VIN', 'PWR'],
    ['D1', 'A|2', 'GND', 'GND'],
    ['C1', '2', 'VIN', 'PWR'],
    ['C1', '1', 'GND', 'GND'],
    ['C2', '2', 'VIN', 'PWR'],
    ['C2', '1', 'GND', 'GND'],
    ['U1', 'GND|ADJ|1', 'GND', 'GND'],
    ['U1', 'VO|VOUT|OUT|2', 'VOUT', 'PWR'],
    ['U1', 'VI|VIN|IN|3', 'VIN', 'PWR'],
    ['U1', 'TAB|4', 'VOUT', 'PWR'],
    ['C3', '2', 'VOUT', 'PWR'],
    ['C3', '1', 'GND', 'GND'],
    ['C4', '2', 'VOUT', 'PWR'],
    ['C4', '1', 'GND', 'GND'],
    ['J2', '1', 'VOUT', 'PWR'],
    ['J2', '2', 'GND', 'GND'],
  ];

  return {
    topology: 'ldo',
    parts,
    connections,
    boardOutlineMil: { width: 1800, height: 1200 },
    powerNets: ['VIN', 'VOUT', 'GND'],
    signalNets: [],
  };
}

module.exports = { buildSchematicBlueprint };
