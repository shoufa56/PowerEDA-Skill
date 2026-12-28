'use strict';

const {
  VERIFIED_CATALOG,
  resolveCustomPartSpec,
  pickCatalogResistor,
  pickCatalogInductor,
  pickCatalogTvs,
  pickCatalogFuse,
  pickCatalogCap,
  pickBuckOutputCap,
} = require('../parts/lcsc-selector');

/**
 * Build a dynamic pin matcher token string for schematic wiring (`builder.js`).
 * - If the selected part explicitly declares `pinMap[pinRole]`, append that pin number.
 * - If it is a free-selected custom IC without an explicit `pinMap[pinRole]`, rely purely on
 *   canonical pin name aliases (never leak the default catalog IC's pin number onto a different chip!).
 * - Otherwise (catalog default), preserve the verified default pin number fallback.
 */
function pinMatcherFor(part, pinRole, aliases, defaultPinNumber = null) {
  const mapped = part?.pinMap && part.pinMap[pinRole] != null ? String(part.pinMap[pinRole]).trim() : '';
  if (mapped) return aliases ? `${aliases}|${mapped}` : mapped;
  const isCustom = part?.selectionSource === 'custom_ic' || part?.selectionSource === 'custom_lcsc';
  if (isCustom || !defaultPinNumber) return aliases;
  return aliases ? `${aliases}|${defaultPinNumber}` : String(defaultPinNumber);
}

/**
 * Convert a calculated power design (Buck / Boost / Rectifier+LDO / LDO) into a
 * spacious, textbook-grade schematic blueprint positioned CLEANLY ABOVE the A4 title block:
 *   A4 Title Block occupies X=450..1150, Y=0..205 -> We keep ALL schematics in X=[120..1085], Y=[260..735]!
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
    case 'halfbridge':
      return buildHalfBridgeBlueprint(calc);
    default:
      throw new Error(`No schematic topology template for: ${calc.topology}`);
  }
}

function buildBuckBlueprint(calc) {
  const ic = resolveCustomPartSpec(calc.spec.ic, VERIFIED_CATALOG.TPS54302DDCR, 'ic_buck');
  const hasBootstrap = ic.hasBootstrap !== false;
  const hasEnable = ic.hasEnable !== false;
  const fuse = pickCatalogFuse(calc.protection.inputFuseMinA, calc.spec.vinMax);
  const tvs = pickCatalogTvs(calc.protection.inputTvsVrwmMinV);
  const cinBulk = pickCatalogCap(calc.inputCapacitor.bulkNominalUF, calc.inputCapacitor.voltageRatedMinV, 'MLCC');
  const cinHf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const cBoot = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const ind = pickCatalogInductor(calc.inductor.lStdUH, calc.inductor.iSatMinA);
  const cout = calc.outputCapacitor;
  const coutCap = pickBuckOutputCap(cout.voltageRatedMinV, calc.spec.iout);
  if (cout.count !== 2 || cout.unitNominalUF !== coutCap.ratings.capUF || cout.voltageRatedMinV > coutCap.ratings.voltageV) {
    throw new Error('Buck C4/C5 template requires 2 × 22 µF / 25 V. Recalculate the design or revise the output bank.');
  }
  const rEn = VERIFIED_CATALOG.RES_100K_0603;
  const rTop = pickCatalogResistor(calc.feedback.rTopOhms);
  const rBot = pickCatalogResistor(calc.feedback.rBotOhms);
  const jIn = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;
  const hasLed = Boolean(calc.spec.powerLed);
  const hasRevPmos = Boolean(calc.spec.reversePolarityMosfet);
  const hasUvlo = Boolean(calc.spec.uvloDivider) && hasEnable;
  const hasPostLdo = Boolean(calc.spec.postLdoVout);
  const icLabel = ic.name || 'Buck IC';

  if (hasRevPmos || hasPostLdo) {
    // Master V13 Dual-Rail Pro Buck Schematic (cleanly inside Y=[305..640], above A4 title block!)
    const defaultLdo = (calc.spec.postLdoVout || 3.3) <= 3.6 ? VERIFIED_CATALOG.AMS1117_3V3 : VERIFIED_CATALOG.AMS1117_5V0;
    const ldo = resolveCustomPartSpec(calc.spec.postLdoIc, defaultLdo, 'ic_ldo');
    const parts = [
      // Zone 1: Input, PPTC, TVS & Active Reverse-Polarity P-MOSFET Driver (Q1 + ZD1 + R6)
      { ref: 'J1',  role: '输入电源端子(12V)', ...jIn, x: 122, y: 485, rot: 180, pcbZone: 'input' },
      { ref: 'F1',  role: '输入过流保护(PPTC)', ...fuse, x: 205, y: 585, rot: 0, pcbZone: 'protection' },
      { ref: 'D1',  role: '输入浪涌钳位(TVS)', ...tvs, x: 256, y: 485, rot: 270, pcbZone: 'protection' },
      { ref: 'Q1',  role: '输入防反接P-MOSFET(40V/40A)', ...VERIFIED_CATALOG.AOD4185, x: 325, y: 585, rot: 90, pcbZone: 'protection' },
      { ref: 'ZD1', role: 'P-MOS栅极12V稳压钳位', ...VERIFIED_CATALOG.BZT52C12, x: 325, y: 500, rot: 180, pcbZone: 'protection' },
      { ref: 'R6',  role: 'P-MOS栅极下拉偏置(100kΩ)', ...rEn, x: 325, y: 390, rot: 90, pcbZone: 'protection' },
      { ref: 'C1',  role: '输入主滤波电容(50V MLCC)', ...cinBulk, x: 392, y: 485, rot: 90, pcbZone: 'cin' },
      { ref: 'C2',  role: '输入高频去耦电容(100nF)', ...cinHf, x: 444, y: 485, rot: 90, pcbZone: 'cin_hf' },
      // Zone 2: Synchronous Buck Core + Hardware UVLO Enable Divider
      { ref: 'U1',  role: `同步Buck主控(${icLabel})`, ...ic, x: 545, y: 485, rot: 0, pcbZone: 'ic' },
      ...(hasEnable ? [{ ref: 'R1',  role: 'UVLO使能上拉电阻(100kΩ)', ...rEn, x: 632, y: 515, rot: 90, pcbZone: 'control' }] : []),
      ...(hasUvlo ? [{
        ref: 'R5',
        role: `UVLO使能下拉电阻(${calc.uvlo ? `${Number((calc.uvlo.rBotOhms / 1000).toFixed(1))}kΩ` : '15kΩ'})`,
        ...pickCatalogResistor(calc.uvlo ? calc.uvlo.rBotOhms : 15000),
        x: 632,
        y: 385,
        rot: 90,
        pcbZone: 'control',
      }] : []),
      ...(hasBootstrap ? [{ ref: 'C3',  role: '自举电容(BST-SW)', ...cBoot, x: 632, y: 615, rot: 0, pcbZone: 'boot' }] : []),
      { ref: 'L1',  role: '屏蔽功率电感(10uH/4.1A)', ...ind, x: 684, y: 565, rot: 0, pcbZone: 'inductor' },
      // Zone 3: 5V Buck Output Filter, Feedback, Indicator & Main Output Port
      { ref: 'C4',  role: '5V输出主滤波电容1', ...coutCap, x: 720, y: 485, rot: 90, pcbZone: 'cout' },
      { ref: 'C5',  role: '5V输出主滤波电容2', ...coutCap, x: 754, y: 485, rot: 90, pcbZone: 'cout' },
      { ref: 'C6',  role: '5V输出高频旁路电容', ...cinHf, x: 788, y: 485, rot: 90, pcbZone: 'cout' },
      { ref: 'R2',  role: 'FB上分压电阻(E96 1%)', ...rTop, x: 830, y: 485, rot: 90, pcbZone: 'feedback' },
      { ref: 'R3',  role: 'FB下分压电阻(E96 1%)', ...rBot, x: 830, y: 365, rot: 90, pcbZone: 'feedback' },
      { ref: 'R4',  role: '5V电源指示限流电阻', ...VERIFIED_CATALOG.RES_1K_0603, x: 882, y: 485, rot: 90, pcbZone: 'indicator' },
      { ref: 'LED1', role: '5V输出电源指示灯(绿)', ...VERIFIED_CATALOG.LED_GREEN_0603, x: 882, y: 365, rot: 90, pcbZone: 'indicator' },
      { ref: 'J2',  role: '5V主功率输出端子', ...jOut, x: hasPostLdo ? 816 : 1096, y: hasPostLdo ? 600 : 485, rot: 0, pcbZone: 'output' },
      // Zone 4: Cascaded Low-Noise 3.3V Post-LDO Auxiliary Stage (U2 left riser cleanly right of R4!)
      ...(hasPostLdo ? [
        { ref: 'U2',   role: `低噪后级稳压(${ldo.name || 'LDO'})`, ...ldo, x: 980, y: 485, rot: 0, pcbZone: 'ldo' },
        { ref: 'C7',   role: '3.3V输出稳定电容(22uF)', ...VERIFIED_CATALOG.CAP_22UF_25V_0805, x: 1030, y: 485, rot: 90, pcbZone: 'ldo_out' },
        { ref: 'C8',   role: '3.3V高频旁路电容(100nF)', ...cinHf, x: 1060, y: 485, rot: 90, pcbZone: 'ldo_out' },
        { ref: 'R7',   role: '3.3V电源指示限流电阻', ...VERIFIED_CATALOG.RES_1K_0603, x: 1092, y: 485, rot: 90, pcbZone: 'ldo_ind' },
        { ref: 'LED2', role: '3.3V输出电源指示灯(红)', ...VERIFIED_CATALOG.LED_RED_0603, x: 1092, y: 365, rot: 90, pcbZone: 'ldo_ind' },
        { ref: 'J3',   role: '3.3V辅助输出端子', ...VERIFIED_CATALOG.CONN_XH254_2P, x: 1126, y: 485, rot: 0, pcbZone: 'ldo_port' },
      ] : []),
    ];

    const connections = [
      ['J1', '1', 'VIN_RAW', 'PWR'],
      ['J1', '2', 'GND', 'GND'],
      ['F1', '1', 'VIN_RAW', 'PWR'],
      ['F1', '2', 'VIN_PROT', 'PWR'],
      ['D1', 'K|1', 'VIN_PROT', 'PWR'],
      ['D1', 'A|2', 'GND', 'GND'],
      ['Q1', 'D|2', 'VIN_PROT', 'PWR'],
      ['Q1', 'S|SOURCE|3', 'VIN', 'PWR'],
      ['Q1', 'G|1', 'PMOS_G', 'LBL'],
      ['ZD1', 'K|1', 'VIN', 'PWR'],
      ['ZD1', 'A|2', 'PMOS_G', 'LBL'],
      ['R6', '2', 'PMOS_G', 'LBL'],
      ['R6', '1', 'GND', 'GND'],
      ['C1', '2', 'VIN', 'PWR'],
      ['C1', '1', 'GND', 'GND'],
      ['C2', '2', 'VIN', 'PWR'],
      ['C2', '1', 'GND', 'GND'],
      ...(hasEnable ? [['R1', '2', 'VIN', 'PWR'], ['R1', '1', 'EN', 'LBL']] : []),
      ...(hasUvlo ? [['R5', '2', 'EN', 'LBL'], ['R5', '1', 'GND', 'GND']] : []),
      ['U1', pinMatcherFor(ic, 'GND', 'GND|PGND|AGND', '1'), 'GND', 'GND'],
      ['U1', pinMatcherFor(ic, 'SW', 'SW|LX|PH', '2'), 'SW', 'LBL'],
      ['U1', pinMatcherFor(ic, 'VIN', 'VIN|IN|PVIN', '3'), 'VIN', 'PWR'],
      ['U1', pinMatcherFor(ic, 'FB', 'FB|VFB', '4'), 'FB', 'LBL'],
      ...(hasEnable ? [['U1', pinMatcherFor(ic, 'EN', 'EN|SHDN|CE', '5'), 'EN', 'LBL']] : []),
      ...(hasBootstrap ? [
        ['U1', pinMatcherFor(ic, 'BST', 'BST|BOOT|CB', '6'), 'BST', 'LBL'],
        ['C3', '1', 'BST', 'LBL'],
        ['C3', '2', 'SW', 'LBL'],
      ] : []),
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
      ['R4', '2', 'VOUT', 'PWR'],
      ['R4', '1', 'LED1_A', 'LBL'],
      ['LED1', 'A|+|2', 'LED1_A', 'LBL'],
      ['LED1', 'K|-|1', 'GND', 'GND'],
      ['J2', '1', 'VOUT', 'PWR'],
      ['J2', '2', 'GND', 'GND'],
      ...(hasPostLdo ? [
        ['U2', pinMatcherFor(ldo, 'GND', 'GND|ADJ', '1'), 'GND', 'GND'],
        ['U2', pinMatcherFor(ldo, 'VOUT', 'VO|VOUT|OUT', '2'), 'V3V3', 'PWR'],
        ['U2', pinMatcherFor(ldo, 'VIN', 'VI|VIN|IN', '3'), 'VOUT', 'PWR'],
        ...(ldo.pinMap?.TAB || ldo.selectionSource === 'catalog_default'
          ? [['U2', pinMatcherFor(ldo, 'TAB', 'TAB', '4'), 'V3V3', 'PWR']]
          : []),
        ['C7', '2', 'V3V3', 'PWR'],
        ['C7', '1', 'GND', 'GND'],
        ['C8', '2', 'V3V3', 'PWR'],
        ['C8', '1', 'GND', 'GND'],
        ['R7', '2', 'V3V3', 'PWR'],
        ['R7', '1', 'LED2_A', 'LBL'],
        ['LED2', 'A|1', 'LED2_A', 'LBL'],
        ['LED2', 'K|2', 'GND', 'GND'],
        ['J3', '1', 'V3V3', 'PWR'],
        ['J3', '2', 'GND', 'GND'],
      ] : []),
    ];

    const sigNets = ['PMOS_G', 'FB', ...(hasEnable ? ['EN'] : []), ...(hasBootstrap ? ['BST'] : []), 'LED1_A', ...(hasPostLdo ? ['LED2_A'] : [])];
    return {
      topology: 'buck',
      proMode: true,
      parts,
      connections,
      boardOutlineMil: { width: 3200, height: 1520 },
      powerNets: hasPostLdo ? ['VIN_RAW', 'VIN_PROT', 'VIN', 'SW', 'VOUT', 'V3V3', 'GND'] : ['VIN_RAW', 'VIN_PROT', 'VIN', 'SW', 'VOUT', 'GND'],
      signalNets: sigNets,
    };
  }

  const parts = [
    // Zone 1: Input, Overcurrent/OVP & Input Decoupling (generous 68-72u pitch -> ZERO text-on-wire overlap!)
    { ref: 'J1', role: '输入电源端子', ...jIn, x: 135, y: 485, rot: 180, pcbZone: 'input' },
    { ref: 'F1', role: '输入过流保护(PPTC)', ...fuse, x: 250, y: 575, rot: 0, pcbZone: 'protection' },
    { ref: 'D1', role: '输入过压保护(TVS)', ...tvs, x: 322, y: 485, rot: 270, pcbZone: 'protection' },
    { ref: 'C1', role: '输入主滤波电容(50V MLCC)', ...cinBulk, x: 392, y: 485, rot: 90, pcbZone: 'cin' },
    { ref: 'C2', role: '输入高频去耦电容(100nF)', ...cinHf, x: 460, y: 485, rot: 90, pcbZone: 'cin_hf' },
    // Zone 2: Buck Power Stage — R1 sits cleanly on RIGHT side of U1 with local VIN flag (ZERO wrap under U1!)
    { ref: 'U1', role: `同步Buck主控(${icLabel})`, ...ic, x: 600, y: 485, rot: 0, pcbZone: 'ic' },
    ...(hasEnable ? [{ ref: 'R1', role: 'EN使能上拉电阻', ...rEn, x: 695, y: 505, rot: 90, pcbZone: 'control' }] : []),
    ...(hasBootstrap ? [{ ref: 'C3', role: '自举电容(BST-SW)', ...cBoot, x: 695, y: 615, rot: 0, pcbZone: 'boot' }] : []),
    { ref: 'L1', role: '屏蔽功率电感', ...ind, x: 760, y: 565, rot: 0, pcbZone: 'inductor' },
    // Zone 3: Output Filtering (Y=485), Stacked Feedback Divider (R2/R3), Optional Power-Good LED (R4/LED1), Output Port
    { ref: 'C4', role: '输出主滤波电容1', ...coutCap, x: hasLed ? 814 : 828, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'C5', role: '输出主滤波电容2', ...coutCap, x: hasLed ? 866 : 892, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'C6', role: '输出高频旁路电容', ...cinHf, x: hasLed ? 918 : 956, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'R2', role: 'FB上分压电阻(E96 1%)', ...rTop, x: hasLed ? 970 : 1020, y: 485, rot: 90, pcbZone: 'feedback' },
    { ref: 'R3', role: 'FB下分压电阻(E96 1%)', ...rBot, x: hasLed ? 970 : 1020, y: 365, rot: 90, pcbZone: 'feedback' },
    ...(hasLed
      ? [
          { ref: 'R4', role: '输出电源指示限流电阻(1kΩ)', ...VERIFIED_CATALOG.RES_1K_0603, x: 1022, y: 485, rot: 90, pcbZone: 'indicator' },
          { ref: 'LED1', role: '输出电源指示灯(绿光LED)', ...VERIFIED_CATALOG.LED_GREEN_0603, x: 1022, y: 365, rot: 90, pcbZone: 'indicator' },
        ]
      : []),
    { ref: 'J2', role: '输出电源端子', ...jOut, x: 1098, y: 485, rot: 0, pcbZone: 'output' },
  ];

  const connections = [
    ['J1', '1', 'VIN_RAW', 'PWR'],
    ['J1', '2', 'GND', 'GND'],
    ['F1', '1', 'VIN_RAW', 'PWR'],
    ['F1', '2', 'VIN', 'PWR'],
    ['D1', 'K|1', 'VIN', 'PWR'],
    ['D1', 'A|2', 'GND', 'GND'],
    ['C1', '2', 'VIN', 'PWR'],
    ['C1', '1', 'GND', 'GND'],
    ['C2', '2', 'VIN', 'PWR'],
    ['C2', '1', 'GND', 'GND'],
    ...(hasEnable ? [['R1', '2', 'VIN', 'PWR'], ['R1', '1', 'EN', 'LBL']] : []),
    ['U1', pinMatcherFor(ic, 'GND', 'GND|PGND|AGND', '1'), 'GND', 'GND'],
    ['U1', pinMatcherFor(ic, 'SW', 'SW|LX|PH', '2'), 'SW', 'LBL'],
    ['U1', pinMatcherFor(ic, 'VIN', 'VIN|IN|PVIN', '3'), 'VIN', 'PWR'],
    ['U1', pinMatcherFor(ic, 'FB', 'FB|VFB', '4'), 'FB', 'LBL'],
    ...(hasEnable ? [['U1', pinMatcherFor(ic, 'EN', 'EN|SHDN|CE', '5'), 'EN', 'LBL']] : []),
    ...(hasBootstrap ? [
      ['U1', pinMatcherFor(ic, 'BST', 'BST|BOOT|CB', '6'), 'BST', 'LBL'],
      ['C3', '1', 'BST', 'LBL'],
      ['C3', '2', 'SW', 'LBL'],
    ] : []),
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
    ...(hasLed
      ? [
          ['R4', '2', 'VOUT', 'PWR'],
          ['R4', '1', 'LED_A', 'LBL'],
          ['LED1', 'A|+|2', 'LED_A', 'LBL'],
          ['LED1', 'K|-|1', 'GND', 'GND'],
        ]
      : []),
    ['J2', '1', 'VOUT', 'PWR'],
    ['J2', '2', 'GND', 'GND'],
  ];

  return {
    topology: 'buck',
    parts,
    connections,
    boardOutlineMil: { width: 2680, height: 1340 },
    powerNets: ['VIN_RAW', 'VIN', 'SW', 'VOUT', 'GND'],
    signalNets: ['FB', ...(hasEnable ? ['EN'] : []), ...(hasBootstrap ? ['BST'] : []), ...(hasLed ? ['LED_A'] : [])],
  };
}

function buildBoostBlueprint(calc) {
  const ic = resolveCustomPartSpec(calc.spec.ic, VERIFIED_CATALOG.MT3608, 'ic_boost');
  const hasEnable = ic.hasEnable !== false;
  const fuse = pickCatalogFuse(calc.protection.inputFuseMinA, calc.spec.vinMax);
  const tvsIn = pickCatalogTvs(calc.protection.inputTvsVrwmMinV);
  const cinBulk = VERIFIED_CATALOG.CAP_10UF_25V_0805;
  const cinHf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const ind = pickCatalogInductor(calc.inductor.lStdUH, calc.inductor.iSatMinA);
  const diode = resolveCustomPartSpec(calc.spec.diode, VERIFIED_CATALOG.SS34, 'schottky');
  const coutCap = VERIFIED_CATALOG.CAP_10UF_25V_0805;
  const cout = calc.outputCapacitor;
  if (cout.count !== 2 || cout.unitNominalUF !== coutCap.ratings.capUF || cout.voltageRatedMinV > coutCap.ratings.voltageV) {
    throw new Error('Boost C3/C4 template requires 2 × 10 µF / 25 V. Recalculate the design or revise the output bank.');
  }
  const rTop = pickCatalogResistor(calc.feedback.rTopOhms);
  const rBot = pickCatalogResistor(calc.feedback.rBotOhms);
  const rEn = VERIFIED_CATALOG.RES_100K_0603;
  const jIn = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;

  const parts = [
    { ref: 'J1', role: '输入电源端子', ...jIn, x: 145, y: 485, rot: 180, pcbZone: 'input' },
    { ref: 'F1', role: '输入过流保护(PPTC)', ...fuse, x: 265, y: 575, rot: 0, pcbZone: 'protection' },
    { ref: 'D2', role: '输入过压保护(TVS)', ...tvsIn, x: 335, y: 485, rot: 270, pcbZone: 'protection' },
    { ref: 'C1', role: '输入滤波电容(25V MLCC)', ...cinBulk, x: 398, y: 485, rot: 90, pcbZone: 'cin' },
    { ref: 'C2', role: '输入高频去耦(100nF)', ...cinHf, x: 458, y: 485, rot: 90, pcbZone: 'cin_hf' },
    // Zone 2: Boost Power Stage — R1 cleanly on RIGHT of U1 with local VIN flag (ZERO wrap under U1!)
    { ref: 'L1', role: '屏蔽升压电感', ...ind, x: 595, y: 580, rot: 0, pcbZone: 'inductor' },
    { ref: 'U1', role: `Boost升压主控(${ic.name || 'Boost IC'})`, ...ic, x: 615, y: 480, rot: 0, pcbZone: 'ic' },
    ...(hasEnable ? [{ ref: 'R1', role: 'EN使能上拉电阻', ...rEn, x: 735, y: 490, rot: 90, pcbZone: 'control' }] : []),
    { ref: 'D1', role: `续流肖特基二极管(${diode.name || 'SS34'})`, ...diode, x: 755, y: 580, rot: 180, pcbZone: 'diode' },
    // Zone 3: Output Filter, Feedback & Port
    { ref: 'C3', role: '输出主滤波电容1(25V)', ...coutCap, x: 845, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'C4', role: '输出主滤波电容2(25V)', ...coutCap, x: 900, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'C5', role: '输出高频旁路电容', ...cinHf, x: 955, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'R2', role: 'FB上分压电阻(E96 1%)', ...rTop, x: 1012, y: 485, rot: 90, pcbZone: 'feedback' },
    { ref: 'R3', role: 'FB下分压电阻(E96 1%)', ...rBot, x: 1012, y: 365, rot: 90, pcbZone: 'feedback' },
    { ref: 'J2', role: '输出电源端子', ...jOut, x: 1095, y: 485, rot: 0, pcbZone: 'output' },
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
    ...(hasEnable ? [['R1', '2', 'VIN', 'PWR'], ['R1', '1', 'EN', 'LBL']] : []),
    ['U1', pinMatcherFor(ic, 'SW', 'SW|LX', '1'), 'SW', 'LBL'],
    ['U1', pinMatcherFor(ic, 'GND', 'GND|PGND', '2'), 'GND', 'GND'],
    ['U1', pinMatcherFor(ic, 'FB', 'FB|VFB', '3'), 'FB', 'LBL'],
    ...(hasEnable ? [['U1', pinMatcherFor(ic, 'EN', 'EN|SHDN|CE', '4'), 'EN', 'LBL']] : []),
    ['U1', pinMatcherFor(ic, 'IN', 'IN|VIN|VDD', '5'), 'VIN', 'PWR'],
    ...(ic.pinMap?.NC || ic.selectionSource === 'catalog_default'
      ? [['U1', pinMatcherFor(ic, 'NC', 'NC', '6'), '', 'NC']]
      : []),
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
    boardOutlineMil: { width: 2280, height: 1260 },
    powerNets: ['VIN_RAW', 'VIN', 'SW', 'VOUT', 'GND'],
    signalNets: ['FB', ...(hasEnable ? ['EN'] : [])],
  };
}

function buildRectifierBlueprint(calc) {
  const bridge = resolveCustomPartSpec(calc.spec.bridge, VERIFIED_CATALOG.MB6S, 'bridge_rectifier');
  const fuse = pickCatalogFuse(calc.protection.acFuseMinA, 33);
  const tvs = VERIFIED_CATALOG.SMBJ18A;
  const cBulk = pickCatalogCap(calc.bulkCapacitor.stdUF, calc.bulkCapacitor.voltageRatedMinV, 'ELECTROLYTIC');
  const cHf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const defaultLdo = (calc.spec.regulatedVout || 5) <= 3.6 ? VERIFIED_CATALOG.AMS1117_3V3 : VERIFIED_CATALOG.AMS1117_5V0;
  const ldo = resolveCustomPartSpec(calc.spec.postLdoIc || calc.spec.ic, defaultLdo, 'ic_ldo');
  const cOutBulk = VERIFIED_CATALOG.CAP_22UF_25V_0805;
  const jAc = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;

  const parts = [
    { ref: 'J1', role: '交流输入端子(AC)', ...jAc, x: 145, y: 485, rot: 180, pcbZone: 'input' },
    { ref: 'F1', role: '交流侧过流保护(PPTC)', ...fuse, x: 265, y: 575, rot: 0, pcbZone: 'protection' },
    { ref: 'BR1', role: `单相全桥整流器(${bridge.name || 'MB6S'})`, ...bridge, x: 400, y: 485, rot: 0, pcbZone: 'bridge' },
    { ref: 'D1', role: '直流母线浪涌钳位(TVS)', ...tvs, x: 525, y: 485, rot: 90, pcbZone: 'protection' },
    { ref: 'C1', role: '工频主滤波电解电容(3300uF)', ...cBulk, x: 615, y: 485, rot: 0, pcbZone: 'bulk' },
    { ref: 'C2', role: '母线高频去耦电容(100nF)', ...cHf, x: 695, y: 485, rot: 90, pcbZone: 'cin_hf' },
    { ref: 'U1', role: `后级线性稳压(${ldo.name || 'LDO'})`, ...ldo, x: 835, y: 485, rot: 0, pcbZone: 'ic' },
    { ref: 'C3', role: '输出稳定滤波电容(22uF)', ...cOutBulk, x: 935, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'C4', role: '输出高频旁路电容(100nF)', ...cHf, x: 995, y: 485, rot: 90, pcbZone: 'cout' },
    { ref: 'J2', role: '直流输出端子(DC)', ...jOut, x: 1090, y: 485, rot: 0, pcbZone: 'output' },
  ];

  const connections = [
    ['J1', '1', 'AC_IN', 'LBL'],
    ['J1', '2', 'AC_N', 'LBL'],
    ['F1', '1', 'AC_IN', 'LBL'],
    ['F1', '2', 'AC_L', 'LBL'],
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
    ['U1', pinMatcherFor(ldo, 'GND', 'GND|ADJ', '1'), 'GND', 'GND'],
    ['U1', pinMatcherFor(ldo, 'VOUT', 'VO|VOUT|OUT', '2'), 'VOUT', 'PWR'],
    ['U1', pinMatcherFor(ldo, 'VIN', 'VI|VIN|IN', '3'), 'VRECT', 'PWR'],
    ...(ldo.pinMap?.TAB || ldo.selectionSource === 'catalog_default'
      ? [['U1', pinMatcherFor(ldo, 'TAB', 'TAB', '4'), 'VOUT', 'PWR']]
      : []),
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
    boardOutlineMil: { width: 2660, height: 1420 },
    powerNets: ['AC_IN', 'AC_L', 'AC_N', 'VRECT', 'VOUT', 'GND'],
    signalNets: [],
  };
}

function buildLdoBlueprint(calc) {
  const defaultLdo = calc.spec.vout <= 3.6 ? VERIFIED_CATALOG.AMS1117_3V3 : VERIFIED_CATALOG.AMS1117_5V0;
  const ldo = resolveCustomPartSpec(calc.spec.ic, defaultLdo, 'ic_ldo');
  const tvs = pickCatalogTvs(calc.protection.inputTvsVrwmMinV);
  const cin = VERIFIED_CATALOG.CAP_10UF_25V_0805;
  const cout = VERIFIED_CATALOG.CAP_22UF_25V_0805;
  const chf = VERIFIED_CATALOG.CAP_100NF_50V_0603;
  const jIn = VERIFIED_CATALOG.CONN_KF301_2P;
  const jOut = VERIFIED_CATALOG.CONN_KF301_2P;

  const parts = [
    { ref: 'J1', role: '输入端子', ...jIn, x: 160, y: 490, rot: 180, pcbZone: 'input' },
    { ref: 'D1', role: '输入过压保护(TVS)', ...tvs, x: 330, y: 490, rot: 270, pcbZone: 'protection' },
    { ref: 'C1', role: '输入滤波电容', ...cin, x: 430, y: 490, rot: 90, pcbZone: 'cin' },
    { ref: 'C2', role: '输入高频去耦', ...chf, x: 510, y: 490, rot: 90, pcbZone: 'cin_hf' },
    { ref: 'U1', role: `LDO稳压器(${ldo.name || 'LDO'})`, ...ldo, x: 660, y: 490, rot: 0, pcbZone: 'ic' },
    { ref: 'C3', role: '输出稳定电容', ...cout, x: 815, y: 490, rot: 90, pcbZone: 'cout' },
    { ref: 'C4', role: '输出高频旁路', ...chf, x: 895, y: 490, rot: 90, pcbZone: 'cout' },
    { ref: 'J2', role: '输出端子', ...jOut, x: 1030, y: 490, rot: 0, pcbZone: 'output' },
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
    ['U1', pinMatcherFor(ldo, 'GND', 'GND|ADJ', '1'), 'GND', 'GND'],
    ['U1', pinMatcherFor(ldo, 'VOUT', 'VO|VOUT|OUT', '2'), 'VOUT', 'PWR'],
    ['U1', pinMatcherFor(ldo, 'VIN', 'VI|VIN|IN', '3'), 'VIN', 'PWR'],
    ...(ldo.pinMap?.TAB || ldo.selectionSource === 'catalog_default'
      ? [['U1', pinMatcherFor(ldo, 'TAB', 'TAB', '4'), 'VOUT', 'PWR']]
      : []),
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
    boardOutlineMil: { width: 2100, height: 1200 },
    powerNets: ['VIN', 'VOUT', 'GND'],
    signalNets: [],
  };
}

function buildHalfBridgeBlueprint(calc) {
  const driverIc = resolveCustomPartSpec(calc.spec.driverIc || calc.spec.ic, VERIFIED_CATALOG.EG2106, 'ic_driver');
  const mosfet = resolveCustomPartSpec(calc.spec.mosfet, VERIFIED_CATALOG.FDP075N15A, 'mosfet_n');
  // Industrial 80V / 30A 4-Layer Half-Bridge Power Driver REV3 (EG2106 + Dual 150V/100A FDP075N15A MOSFETs)
  // 41 live-verified LCSC stocked components (zero C99, zero mismatched C-IDs, zero voltage/current violations!)
  const parts = [
    // Zone 1: Control Interface (5P MCU Header), 12V Drive Supply & Status LED
    { ref: 'J4',   role: 'MCU控制与采样接口(1x5P)', ...VERIFIED_CATALOG.CONN_HDR_1X5P, x: 132, y: 540, rot: 180, pcbZone: 'ctrl_port' },
    { ref: 'R11',  role: 'HIN信号限流电阻(100Ω)', ...VERIFIED_CATALOG.RES_100R_0805, x: 215, y: 575, rot: 0, pcbZone: 'ctrl_in' },
    { ref: 'R6',   role: 'HIN下拉防误触发(10kΩ)', ...VERIFIED_CATALOG.RES_10K_0805, x: 262, y: 515, rot: 90, pcbZone: 'ctrl_in' },
    { ref: 'R12',  role: 'LIN信号限流电阻(100Ω)', ...VERIFIED_CATALOG.RES_100R_0805, x: 215, y: 455, rot: 0, pcbZone: 'ctrl_in' },
    { ref: 'R10',  role: 'LIN下拉防误触发(10kΩ)', ...VERIFIED_CATALOG.RES_10K_0805, x: 262, y: 395, rot: 90, pcbZone: 'ctrl_in' },
    { ref: 'J3',   role: '12V驱动供电接口(XH2.54)', ...VERIFIED_CATALOG.CONN_XH254_2P, x: 132, y: 350, rot: 180, pcbZone: 'vcc_port' },
    { ref: 'R8',   role: '12V电源LED限流(4.7kΩ)', ...VERIFIED_CATALOG.RES_4K7_0805, x: 205, y: 350, rot: 0, pcbZone: 'vcc_ind' },
    { ref: 'LED1', role: '12V驱动指示灯(绿光)', ...VERIFIED_CATALOG.LED_GREEN_0805, x: 265, y: 350, rot: 180, pcbZone: 'vcc_ind' },

    // Zone 2: Half-Bridge Driver, Real 4.7Ω Bootstrap, Fast 1A Schottky Gate Drive & Star GND
    { ref: 'C6',   role: '12V主去耦电容(10uF/25V)', ...VERIFIED_CATALOG.CAP_10UF_25V_0805, x: 325, y: 585, rot: 90, pcbZone: 'vcc_cap' },
    { ref: 'C7',   role: '12V高频旁路(100nF/50V)', ...VERIFIED_CATALOG.CAP_100NF_50V_0805, x: 365, y: 585, rot: 90, pcbZone: 'vcc_cap' },
    { ref: 'R1',   role: '自举限流电阻(真4.7Ω!)', ...VERIFIED_CATALOG.RES_4R7_0805, x: 420, y: 635, rot: 0, pcbZone: 'boot' },
    { ref: 'D1',   role: '自举超快二极管(US1M 1kV)', ...VERIFIED_CATALOG.US1M, x: 485, y: 635, rot: 180, pcbZone: 'boot' },
    { ref: 'C4',   role: '自举主储能电容(10uF/25V)', ...VERIFIED_CATALOG.CAP_10UF_25V_0805, x: 545, y: 585, rot: 90, pcbZone: 'boot' },
    { ref: 'C5',   role: '自举高频旁路(100nF/50V)', ...VERIFIED_CATALOG.CAP_100NF_50V_0805, x: 585, y: 585, rot: 90, pcbZone: 'boot' },
    { ref: 'U1',   role: `半桥驱动IC(${driverIc.name || 'EG2106'})`, ...driverIc, x: 455, y: 495, rot: 0, pcbZone: 'ic' },
    { ref: 'D2',   role: '上管快关断肖特基(B5819W 1A)', ...VERIFIED_CATALOG.B5819W, x: 645, y: 565, rot: 0, pcbZone: 'gate_hi' },
    { ref: 'R2',   role: '上管栅极开通电阻(10Ω)', ...VERIFIED_CATALOG.RES_10R_0805, x: 645, y: 525, rot: 0, pcbZone: 'gate_hi' },
    { ref: 'R4',   role: '上管G-S泄放电阻(10kΩ)', ...VERIFIED_CATALOG.RES_10K_0805, x: 700, y: 495, rot: 90, pcbZone: 'gate_hi' },
    { ref: 'D3',   role: '下管快关断肖特基(B5819W 1A)', ...VERIFIED_CATALOG.B5819W, x: 645, y: 445, rot: 0, pcbZone: 'gate_lo' },
    { ref: 'R3',   role: '下管栅极开通电阻(10Ω)', ...VERIFIED_CATALOG.RES_10R_0805, x: 645, y: 405, rot: 0, pcbZone: 'gate_lo' },
    { ref: 'R5',   role: '下管G-S泄放电阻(10kΩ)', ...VERIFIED_CATALOG.RES_10K_0805, x: 700, y: 375, rot: 90, pcbZone: 'gate_lo' },
    { ref: 'R13',  role: 'GND/PGND单点星形桥(0Ω)', ...VERIFIED_CATALOG.RES_0R_1206, x: 455, y: 335, rot: 0, pcbZone: 'star_gnd' },
    { ref: 'R14',  role: 'ISENSE开尔文滤波电阻(100Ω)', ...VERIFIED_CATALOG.RES_100R_0805, x: 610, y: 335, rot: 0, pcbZone: 'isense' },
    { ref: 'C9',   role: 'ISENSE滤波电容(10nF/50V)', ...VERIFIED_CATALOG.CAP_10NF_50V_0805, x: 545, y: 315, rot: 90, pcbZone: 'isense' },

    // Zone 3: 80V / 30A High-Power Half-Bridge Stage
    { ref: 'Q1',   role: `上管MOSFET(${mosfet.name || 'FDP075N15A'})`, ...mosfet, x: 760, y: 545, rot: 0, pcbZone: 'fet_hi' },
    { ref: 'Q2',   role: `下管MOSFET(${mosfet.name || 'FDP075N15A'})`, ...mosfet, x: 760, y: 415, rot: 0, pcbZone: 'fet_lo' },
    { ref: 'RS1',  role: '低端采样电阻1(10mΩ/2W)', ...VERIFIED_CATALOG.SHUNT_10MR_2W, x: 730, y: 325, rot: 90, pcbZone: 'shunt' },
    { ref: 'RS2',  role: '低端采样电阻2(10mΩ/2W)', ...VERIFIED_CATALOG.SHUNT_10MR_2W, x: 762, y: 325, rot: 90, pcbZone: 'shunt' },
    { ref: 'RS3',  role: '低端采样电阻3(10mΩ/2W)', ...VERIFIED_CATALOG.SHUNT_10MR_2W, x: 794, y: 325, rot: 90, pcbZone: 'shunt' },
    { ref: 'RS4',  role: '低端采样电阻4(10mΩ/2W)', ...VERIFIED_CATALOG.SHUNT_10MR_2W, x: 826, y: 325, rot: 90, pcbZone: 'shunt' },
    { ref: 'C3',   role: '母线高频去耦1(100nF/250V)', ...VERIFIED_CATALOG.CAP_100NF_250V_1206, x: 848, y: 565, rot: 90, pcbZone: 'bus_hf' },
    { ref: 'C10',  role: '母线高频去耦2(100nF/250V)', ...VERIFIED_CATALOG.CAP_100NF_250V_1206, x: 886, y: 565, rot: 90, pcbZone: 'bus_hf' },
    { ref: 'D4',   role: '80V母线浪涌TVS(SMCJ85A 1.5kW)', ...VERIFIED_CATALOG.SMCJ85A, x: 926, y: 565, rot: 270, pcbZone: 'tvs' },
    { ref: 'C1',   role: `母线主电解1(${calc.busCapacitor.bulkUnitUF}uF/160V)`, ...(calc.spec.externalSense ? VERIFIED_CATALOG.CAP_BXW_470UF_160V : VERIFIED_CATALOG.CAP_330UF_160V_TH), x: 968, y: 565, rot: calc.spec.externalSense ? 270 : 0, pcbZone: 'bus_bulk' },
    { ref: 'C2',   role: `母线主电解2(${calc.busCapacitor.bulkUnitUF}uF/160V)`, ...(calc.spec.externalSense ? VERIFIED_CATALOG.CAP_BXW_470UF_160V : VERIFIED_CATALOG.CAP_330UF_160V_TH), x: 1008, y: 565, rot: calc.spec.externalSense ? 270 : 0, pcbZone: 'bus_bulk' },
    { ref: 'R7',   role: 'SW RC吸收电阻(10Ω/2W)', ...VERIFIED_CATALOG.RES_10R_2W_2512, x: 886, y: 425, rot: 90, pcbZone: 'snubber' },
    { ref: 'C8',   role: 'SW RC吸收电容(1nF/500V C0G)', ...VERIFIED_CATALOG.CAP_1NF_500V_1206, x: 886, y: 345, rot: 90, pcbZone: 'snubber' },
    { ref: 'R9',   role: '80V母线指示限流(68kΩ 200V)', ...VERIFIED_CATALOG.RES_68K_1206, x: 1044, y: 575, rot: 90, pcbZone: 'hv_ind' },
    { ref: 'LED2', role: '80V高压母线警示灯(红光)', ...VERIFIED_CATALOG.LED_RED_0805, x: 1030, y: 505, rot: 90, pcbZone: 'hv_ind' },
    { ref: 'J1',   role: '80V/30A母线输入(XT60 60A)', ...VERIFIED_CATALOG.CONN_XT60PW_M, x: 1094, y: 585, rot: 0, pcbZone: 'pwr_in' },
    { ref: 'J2',   role: '30A半桥相线输出(XT60 60A)', ...VERIFIED_CATALOG.CONN_XT60PW_M, x: 1094, y: 415, rot: 0, pcbZone: 'pwr_out' },
  ];

  const connections = [
    ['J4', '1', 'HIN', 'LBL'], ['J4', '2', 'LIN', 'LBL'], ['J4', '3', 'ISENSE', 'LBL'],
    ['J4', '4', 'GND', 'GND'], ['J4', '5', 'VCC_12V', 'PWR'],
    ['J3', '1', 'VCC_12V', 'PWR'], ['J3', '2', 'GND', 'GND'],
    ['R8', '1', 'VCC_12V', 'PWR'], ['R8', '2', 'LED1_A', 'LBL'],
    ['LED1', 'A|1', 'LED1_A', 'LBL'], ['LED1', 'K|2', 'GND', 'GND'],
    ['R11', '1', 'HIN', 'LBL'], ['R11', '2', 'HIN_IC', 'LBL'],
    ['R6',  '2', 'HIN_IC', 'LBL'], ['R6', '1', 'GND', 'GND'],
    ['R12', '1', 'LIN', 'LBL'], ['R12', '2', 'LIN_IC', 'LBL'],
    ['R10', '2', 'LIN_IC', 'LBL'], ['R10', '1', 'GND', 'GND'],
    ['C6', '2', 'VCC_12V', 'PWR'], ['C6', '1', 'GND', 'GND'],
    ['C7', '2', 'VCC_12V', 'PWR'], ['C7', '1', 'GND', 'GND'],
    ['R1', '1', 'VCC_12V', 'PWR'], ['R1', '2', 'BOOT_A', 'LBL'],
    ['D1', 'A|2', 'BOOT_A', 'LBL'], ['D1', 'C|K|1', 'VB', 'LBL'],
    ['C4', '2', 'VB', 'LBL'], ['C4', '1', 'SW', 'LBL'],
    ['C5', '2', 'VB', 'LBL'], ['C5', '1', 'SW', 'LBL'],
    ['U1', pinMatcherFor(driverIc, 'VCC', 'VCC|VDD', '1'), 'VCC_12V', 'PWR'],
    ['U1', pinMatcherFor(driverIc, 'HIN', 'HIN|HI', '2'), 'HIN_IC', 'LBL'],
    ['U1', pinMatcherFor(driverIc, 'LIN', 'LIN|LI', '3'), 'LIN_IC', 'LBL'],
    ['U1', pinMatcherFor(driverIc, 'GND', 'GND|COM|VSS', '4'), 'GND', 'GND'],
    ['U1', pinMatcherFor(driverIc, 'LO', 'LO|LDRV', '5'), 'LO_DRV', 'LBL'],
    ['U1', pinMatcherFor(driverIc, 'VS', 'VS|HS', '6'), 'SW', 'LBL'],
    ['U1', pinMatcherFor(driverIc, 'HO', 'HO|HDRV', '7'), 'HO_DRV', 'LBL'],
    ['U1', pinMatcherFor(driverIc, 'VB', 'VB|BST', '8'), 'VB', 'LBL'],
    ['R2', '1', 'HO_DRV', 'LBL'], ['R2', '2', 'Q1_G', 'LBL'],
    ['D2', 'K|1', 'HO_DRV', 'LBL'], ['D2', 'A|2', 'Q1_G', 'LBL'],
    ['R4', '2', 'Q1_G', 'LBL'], ['R4', '1', 'SW', 'LBL'],
    ['R3', '1', 'LO_DRV', 'LBL'], ['R3', '2', 'Q2_G', 'LBL'],
    ['D3', 'K|1', 'LO_DRV', 'LBL'], ['D3', 'A|2', 'Q2_G', 'LBL'],
    ['R5', '2', 'Q2_G', 'LBL'], ['R5', '1', 'Q2_S', 'LBL'],
    ['R13', '1', 'GND', 'GND'], ['R13', '2', 'PGND', 'GND'],
    ['R14', '2', 'Q2_S', 'LBL'], ['R14', '1', 'ISENSE', 'LBL'],
    ['C9',  '2', 'ISENSE', 'LBL'], ['C9', '1', 'GND', 'GND'],
    ['Q1', pinMatcherFor(mosfet, 'G', 'G|GATE', '1'), 'Q1_G', 'LBL'],
    ['Q1', pinMatcherFor(mosfet, 'D', 'D|DRAIN', '2'), 'VBUS', 'PWR'],
    ['Q1', pinMatcherFor(mosfet, 'S', 'S|SOURCE', '3'), 'SW', 'LBL'],
    ['Q2', pinMatcherFor(mosfet, 'G', 'G|GATE', '1'), 'Q2_G', 'LBL'],
    ['Q2', pinMatcherFor(mosfet, 'D', 'D|DRAIN', '2'), 'SW', 'LBL'],
    ['Q2', pinMatcherFor(mosfet, 'S', 'S|SOURCE', '3'), 'Q2_S', 'LBL'],
    ['RS1', '2', 'Q2_S', 'LBL'], ['RS1', '1', 'PGND', 'GND'],
    ['RS2', '2', 'Q2_S', 'LBL'], ['RS2', '1', 'PGND', 'GND'],
    ['RS3', '2', 'Q2_S', 'LBL'], ['RS3', '1', 'PGND', 'GND'],
    ['RS4', '2', 'Q2_S', 'LBL'], ['RS4', '1', 'PGND', 'GND'],
    ['C3',  '2', 'VBUS', 'PWR'], ['C3',  '1', 'PGND', 'GND'],
    ['C10', '2', 'VBUS', 'PWR'], ['C10', '1', 'PGND', 'GND'],
    ['D4',  'C|K|1', 'VBUS', 'PWR'], ['D4', 'A|2', 'PGND', 'GND'],
    ['C1',  '1', 'VBUS', 'PWR'], ['C1',  '2', 'PGND', 'GND'],
    ['C2',  '1', 'VBUS', 'PWR'], ['C2',  '2', 'PGND', 'GND'],
    ['R7',  '2', 'SW', 'LBL'], ['R7', '1', 'SNUB_MID', 'LBL'],
    ['C8',  '2', 'SNUB_MID', 'LBL'], ['C8', '1', 'PGND', 'GND'],
    ['R9',  '2', 'VBUS', 'PWR'], ['R9', '1', 'LED2_A', 'LBL'],
    ['LED2', 'A|1', 'LED2_A', 'LBL'], ['LED2', 'K|2', 'PGND', 'GND'],
    ['J1', '+|2', 'VBUS', 'PWR'], ['J1', '-|1', 'PGND', 'GND'], ['J1', '3', '', 'NC'], ['J1', '4', '', 'NC'],
    ['J2', '+|2', 'SW',   'LBL'], ['J2', '-|1', 'PGND', 'GND'], ['J2', '3', '', 'NC'], ['J2', '4', '', 'NC'],
  ];

  const terminals = calc.spec.terminalStyle === 'T44001';
  if (terminals) {
    const offsets = {
      J3: [132, 305], R8: [209, 300], LED1: [265, 300],
      C3: [838, 585], C10: [883, 585], D4: [928, 598], C1: [967, 565], C2: [1018, 565],
      R9: [975, 420], LED2: [975, 340], R10: [262, 402],
    };
    for (const [ref, [x, y]] of Object.entries(offsets)) Object.assign(parts.find(p => p.ref === ref), {x, y});
    const aux = parts.find(p => p.ref === 'J3');
    Object.assign(aux, VERIFIED_CATALOG.CONN_2EDG_381_2AW, { role: '12V驱动供电接口' });
    // Each M4 post is a single electrical pole. Keep J1 and J2 on the live nodes.
    const posts = [
      ['J1', 'VBUS', '母线输入', 590], ['J5', 'PGND', '输入回流', 512],
      ['J2', 'SW', '半桥输出', 430], ['J6', 'PGND', '输出回流', 348],
    ];
    for (let i = connections.length - 1; i >= 0; i--) {
      if (['J1', 'J2'].includes(connections[i][0])) connections.splice(i, 1);
    }
    for (const [ref, net, role, y] of posts) {
      const part = { ref, role, ...VERIFIED_CATALOG.CONN_T44001, x: 1094, y, rot: 0, pcbZone: y > 450 ? 'pwr_in' : 'pwr_out' };
      const existing = parts.find(p => p.ref === ref);
      if (existing) Object.assign(existing, part);
      else parts.push(part);
      for (const pin of ['1', '2', '3', '4']) {
        connections.push([ref, pin, net, net === 'VBUS' ? 'PWR' : net === 'PGND' ? 'GND' : 'LBL']);
      }
    }
  }

  if (calc.spec.externalSense) {
    const removed = new Set(['RS1','RS2','RS3','RS4','R14','C9']);
    for (const list of [parts, connections]) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (removed.has(list[i].ref || list[i][0])) list.splice(i, 1);
      }
    }
    for (const c of connections) {
      if (c[2] === 'Q2_S') { c[2] = 'PGND'; c[3] = 'GND'; }
      if (c[2] === 'ISENSE') { c[2] = ''; c[3] = 'NC'; }
      if (c[0] === 'J2') c[2] = 'OUT_SW';
      if (c[0] === 'J1') { c[2] = 'IN_RAW'; c[3] = 'LBL'; }
    }
    for (const [ref, src, dest, x] of [['J7','SW','OUT_SW',548],['J8','VBUS','IN_RAW',646]]) {
      parts.push({ref, role: src + ' 外接串联采样', ...VERIFIED_CATALOG.CONN_KF135T_2P, x, y: 312, rot: 180, pcbZone: 'external_sense'});
      connections.push([ref,'1',src,'LBL'],[ref,'2',dest,'LBL']);
    }
  }

  return {
    topology: 'halfbridge',
    parts,
    connections,
    boardOutlineMil: terminals ? { width: 3860, height: 3540 } : { width: 4200, height: 2760 },
    powerNets: ['VBUS', 'SW', ...(calc.spec.externalSense ? ['OUT_SW','IN_RAW'] : ['Q2_S']), 'PGND', 'VCC_12V', 'VB', 'GND'],
    signalNets: ['HIN', 'HIN_IC', 'LIN', 'LIN_IC', 'HO_DRV', 'LO_DRV', 'Q1_G', 'Q2_G', ...(calc.spec.externalSense ? [] : ['ISENSE']), 'BOOT_A', 'SNUB_MID', 'LED1_A', 'LED2_A'],
  };
}

const POSITIVE_BUS_RE = /^(VBUS|VIN|VIN_RAW|VIN_PROT|VOUT|VRECT|V3V3|VCC|VCC_12V|VB)$/i;
const GROUND_NET_RE = /^(GND|PGND|AGND|DGND)$/i;

/**
 * Automatic pre-build schematic check for polarity reversals and same-net bus shorts
 * (e.g. swapped electrolytic capacitor or TVS orientation shorting VBUS/VIN to GND).
 */
function checkPolarityAndBusShorts(blueprint) {
  const issues = [];
  const partByRef = Object.fromEntries((blueprint?.parts || []).map((p) => [p.ref, p]));
  const connsByRef = {};
  for (const conn of blueprint?.connections || []) {
    const [ref, pinMatcher, net, kind] = conn;
    if (!ref || kind === 'NC' || !net) continue;
    (connsByRef[ref] = connsByRef[ref] || []).push({ pinMatcher: String(pinMatcher || ''), net: String(net), kind });
  }

  for (const [ref, conns] of Object.entries(connsByRef)) {
    const part = partByRef[ref];
    if (!part || conns.length !== 2) continue;
    const [c1, c2] = conns;
    // 1. Same-net short across a 2-terminal component
    if (c1.net === c2.net && part.category !== 'connector') {
      issues.push({
        id: 'POL-SHORT-01',
        severity: 'CRITICAL',
        ref,
        category: part.category,
        detail: `2端器件 ${ref} (${part.name || part.category}) 两端均接入同一网络 ${c1.net}，存在短路/无效连接`,
        autoFixable: false,
      });
      continue;
    }

    // 2. Polarized electrolytic capacitor reversed across positive bus <-> ground
    const isElectrolytic = part.category === 'capacitor' && String(part.ratings?.type || '').toUpperCase() === 'ELECTROLYTIC';
    if (isElectrolytic) {
      const plusConn = conns.find((c) => /(^|\|)\+(\||$)/.test(c.pinMatcher));
      const minusConn = conns.find((c) => /(^|\|)-(\||$)/.test(c.pinMatcher));
      if (plusConn && minusConn && GROUND_NET_RE.test(plusConn.net) && POSITIVE_BUS_RE.test(minusConn.net)) {
        issues.push({
          id: 'POL-CAP-01',
          severity: 'CRITICAL',
          ref,
          category: part.category,
          detail: `极性电解电容 ${ref} 方向接反：正极(+)接 ${plusConn.net}、负极(-)接 ${minusConn.net}，上电将炸电容/短路母线`,
          autoFixable: true,
        });
      }
    }

    // 3. Clamp diode / TVS / Zener across positive bus <-> ground must be reverse-biased (K -> bus, A -> GND)
    const isClampDiode = part.category === 'tvs' || part.category === 'zener';
    if (isClampDiode) {
      const kConn = conns.find((c) => /(^|\|)(K|C)(\||$)/i.test(c.pinMatcher));
      const aConn = conns.find((c) => /(^|\|)A(\||$)/i.test(c.pinMatcher));
      if (kConn && aConn && GROUND_NET_RE.test(kConn.net) && POSITIVE_BUS_RE.test(aConn.net)) {
        issues.push({
          id: 'POL-TVS-01',
          severity: 'CRITICAL',
          ref,
          category: part.category,
          detail: `保护器件 ${ref} (${part.category}) 极性接反：阳极(A)接 ${aConn.net}、阴极(K)接 ${kConn.net}，将直接短路电源母线`,
          autoFixable: true,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
  };
}

/**
 * Bounded auto-repair for reversed polarity connections on 2-terminal electrolytic caps / TVS / Zener diodes.
 * Swaps the two pin matchers in-place and returns the list of repaired refs for audit logging.
 */
function autoFixPolarityOrientation(blueprint) {
  const check = checkPolarityAndBusShorts(blueprint);
  const fixableRefs = new Set(check.issues.filter((i) => i.autoFixable).map((i) => i.ref));
  const fixed = [];
  if (!fixableRefs.size) return { blueprint, fixed, remainingIssues: check.issues };

  const cloned = JSON.parse(JSON.stringify(blueprint));
  for (const ref of fixableRefs) {
    const idxs = [];
    cloned.connections.forEach((c, idx) => {
      if (c[0] === ref && c[3] !== 'NC' && c[2]) idxs.push(idx);
    });
    if (idxs.length === 2) {
      const tmpMatcher = cloned.connections[idxs[0]][1];
      cloned.connections[idxs[0]][1] = cloned.connections[idxs[1]][1];
      cloned.connections[idxs[1]][1] = tmpMatcher;
      fixed.push({ ref, action: 'swapped_polarized_pins' });
    }
  }
  const after = checkPolarityAndBusShorts(cloned);
  return { blueprint: cloned, fixed, remainingIssues: after.issues };
}

module.exports = {
  buildSchematicBlueprint,
  pinMatcherFor,
  checkPolarityAndBusShorts,
  autoFixPolarityOrientation,
};
