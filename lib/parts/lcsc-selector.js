'use strict';

const fs = require('fs');
const path = require('path');

const SYSTEM_LIB_UUID = '0819f05c4eef4c71ace90d822a990e87';

/**
 * Curated catalog of live-verified LCSC stocked components with genuine C-IDs
 * and verified PCB footprints (no C99 community pseudo-IDs).
 * Each entry also carries electrical stress ratings used by the PowerEDA auditor.
 */
const VERIFIED_CATALOG = {
  // ---- Power ICs ----
  TPS54302DDCR: {
    supplierId: 'C311983',
    name: 'TPS54302DDCR',
    lib: SYSTEM_LIB_UUID,
    category: 'ic_buck',
    footprint: 'SOT-23-6_L2.9-W1.6-P0.95-LS2.8-BL',
    ratings: { vinMaxV: 28, ioutMaxA: 3.0, fswKHz: 400, vrefV: 0.596, thetaJA: 52 },
    pinMap: { GND: '1', SW: '2', VIN: '3', FB: '4', EN: '5', BST: '6' },
  },
  MT3608: {
    supplierId: 'C84817',
    name: 'MT3608',
    lib: SYSTEM_LIB_UUID,
    category: 'ic_boost',
    footprint: 'SOT-23-6_L2.9-W1.6-P0.95-LS2.8-BL',
    ratings: { vinMaxV: 24, voutMaxV: 28, iswMaxA: 4.0, fswKHz: 1200, vrefV: 0.6, thetaJA: 120 },
    pinMap: { SW: '1', GND: '2', FB: '3', EN: '4', IN: '5', NC: '6' },
  },
  MB6S: {
    supplierId: 'C2900667',
    name: 'MB6S',
    lib: SYSTEM_LIB_UUID,
    category: 'bridge_rectifier',
    footprint: 'MBS_L4.8-W3.9-P2.5-LS6.7-BL',
    ratings: { vrrmV: 600, ioMaxA: 1.0, ifsmA: 40, vfV: 1.0, thetaJA: 75 },
    pinMap: { POS: '1', NEG: '2', AC1: '3', AC2: '4' },
  },
  AMS1117_5V0: {
    supplierId: 'C6187',
    name: 'AMS1117-5.0_C6187',
    lib: SYSTEM_LIB_UUID,
    category: 'ic_ldo',
    footprint: 'SOT-223_L6.5-W3.5-P2.30-LS7.0-BR',
    ratings: { vinMaxV: 15, voutV: 5.0, ioutMaxA: 1.0, vDropoutV: 1.2, thetaJA: 45 },
    pinMap: { GND: '1', VOUT: '2', VIN: '3', TAB: '4' },
  },
  AMS1117_3V3: {
    supplierId: 'C6186',
    name: 'AMS1117-3.3_C6186',
    lib: SYSTEM_LIB_UUID,
    category: 'ic_ldo',
    footprint: 'SOT-223_L6.5-W3.5-P2.30-LS7.0-BR',
    ratings: { vinMaxV: 15, voutV: 3.3, ioutMaxA: 1.0, vDropoutV: 1.2, thetaJA: 45 },
    pinMap: { GND: '1', VOUT: '2', VIN: '3', TAB: '4' },
  },

  // ---- Shielded Power Inductors (Low EMI) ----
  IND_15UH_3A4: {
    supplierId: 'C16853',
    name: 'SWPA8040S150MT',
    lib: SYSTEM_LIB_UUID,
    category: 'inductor',
    footprint: 'IND-SMD_L8.0-W8.0',
    ratings: { inductanceUH: 15, iRmsA: 2.6, iSatA: 3.4, dcrOhm: 0.047, shielded: true },
  },
  IND_10UH_4A1: {
    supplierId: 'C37429',
    name: 'SWPA8040S100MT',
    lib: SYSTEM_LIB_UUID,
    category: 'inductor',
    footprint: 'IND-SMD_L8.0-W8.0_SMNR8040',
    ratings: { inductanceUH: 10, iRmsA: 3.3, iSatA: 4.1, dcrOhm: 0.036, shielded: true },
  },
  IND_15UH_2A7: {
    supplierId: 'C83374',
    name: 'SWPA6045S150MT',
    lib: SYSTEM_LIB_UUID,
    category: 'inductor',
    footprint: 'IND-SMD_L6.0-W6.0_SWPA6045S',
    ratings: { inductanceUH: 15, iRmsA: 2.05, iSatA: 2.7, dcrOhm: 0.068, shielded: true },
  },
  IND_4R7UH_3A2: {
    supplierId: 'C57269',
    name: 'SWPA4030S4R7MT',
    lib: SYSTEM_LIB_UUID,
    category: 'inductor',
    footprint: 'IND-SMD_L4.0-W4.0',
    ratings: { inductanceUH: 4.7, iRmsA: 2.0, iSatA: 3.2, dcrOhm: 0.072, shielded: true },
  },
  IND_22UH_3A: {
    supplierId: 'C15857',
    name: 'SWPA8040S220MT',
    lib: SYSTEM_LIB_UUID,
    category: 'inductor',
    footprint: 'IND-SMD_L8.0-W8.0',
    ratings: { inductanceUH: 22, iRmsA: 2.3, iSatA: 3.0, dcrOhm: 0.060, shielded: true },
  },

  // ---- Indicators (Power-Good LEDs) ----
  LED_GREEN_0603: {
    supplierId: 'C72043',
    name: '19-217/GHC-YR1S2/3T',
    lib: SYSTEM_LIB_UUID,
    category: 'led',
    footprint: 'LED0603-RD',
    ratings: { vfV: 2.8, ifMaxMa: 25, color: 'Green', pkg: '0603' },
  },
  LED_RED_0603: {
    supplierId: 'C2286',
    name: 'KT-0603R',
    lib: SYSTEM_LIB_UUID,
    category: 'led',
    footprint: 'LED-SMD_L1.6-W0.8-R-RD',
    ratings: { vfV: 2.0, ifMaxMa: 20, color: 'Red', pkg: '0603' },
  },
  LED_GREEN_0805: {
    supplierId: 'C2297',
    name: 'KT-0805G',
    lib: SYSTEM_LIB_UUID,
    category: 'led',
    footprint: 'LED0805-R-RD',
    ratings: { vfV: 2.8, ifMaxMa: 20, color: 'Green', pkg: '0805' },
  },
  LED_RED_0805: {
    supplierId: 'C2295',
    name: 'KT-0805R',
    lib: SYSTEM_LIB_UUID,
    category: 'led',
    footprint: 'LED0805-R-RD',
    ratings: { vfV: 2.0, ifMaxMa: 20, color: 'Red', pkg: '0805' },
  },

  // ---- High-Power Half-Bridge Drivers, MOSFETs & Active Protection ----
  EG2106: {
    supplierId: 'C480655',
    name: 'EG2106',
    lib: SYSTEM_LIB_UUID,
    category: 'ic_driver',
    footprint: 'SOIC-8_L5.0-W4.0-P1.27-LS6.0-BL',
    ratings: { vOffsetMaxV: 600, vccMinV: 10, vccMaxV: 20, iSourceA: 0.3, iSinkA: 0.6 },
    pinMap: { VCC: '1', HIN: '2', LIN: '3', GND: '4', LO: '5', VS: '6', HO: '7', VB: '8' },
  },
  FDP075N15A: {
    supplierId: 'C7568999',
    name: 'FDP075N15A_F102-VB',
    lib: SYSTEM_LIB_UUID,
    category: 'mosfet_n',
    footprint: 'TO-220AB-3_L10.4-W4.6-P2.54-L',
    ratings: { vdsMaxV: 150, idMaxA: 100, rdsOnOhm: 0.0098, qgNc: 95 },
    pinMap: { G: '1', D: '2', S: '3' },
  },
  AOD4185: {
    supplierId: 'C2984007',
    name: 'AOD4185_C2984007',
    lib: SYSTEM_LIB_UUID,
    category: 'mosfet_p',
    footprint: 'TO-252-2_L6.6-W6.1-P4.57-LS9.9-BR-CW',
    ratings: { vdsMaxV: 40, idMaxA: 40, rdsOnOhm: 0.015 },
    pinMap: { G: '1', D: '2', S: '3' },
  },
  BZT52C12: {
    supplierId: 'C5353991',
    name: 'BZT52C12S_C5353991',
    lib: SYSTEM_LIB_UUID,
    category: 'zener',
    footprint: 'SOD-323_L1.8-W1.3-LS2.5-RD',
    ratings: { vzV: 12, powerW: 0.2 },
  },
  US1M: {
    supplierId: 'C466495',
    name: 'US1M',
    lib: SYSTEM_LIB_UUID,
    category: 'diode_fast',
    footprint: 'SMA_L4.2-W2.6-LS5.3-RD',
    ratings: { vrV: 1000, ifAvgA: 1.0, trrNs: 75, vfV: 1.7 },
  },
  B5819W: {
    supplierId: 'C2943878',
    name: 'B5819W',
    lib: SYSTEM_LIB_UUID,
    category: 'schottky',
    footprint: 'SOD-123F_L2.7-W1.6-LS3.8-RD-1',
    ratings: { vrV: 40, ifAvgA: 1.0, vfV: 0.58 },
  },
  SMCJ85A: {
    supplierId: 'C2985029',
    name: 'SMCJ85A',
    lib: SYSTEM_LIB_UUID,
    category: 'tvs',
    footprint: 'SMC_L6.9-W5.9-LS7.9-RD',
    ratings: { vrwmV: 85, vcMaxV: 137, pppW: 1500 },
  },
  // Rubycon BXW 160 V, 16 x 40 mm. 120 Hz base rating at 105 C.
  CAP_BXW_470UF_160V: {
    supplierId: 'C5113108', name: '160BXW470MEFR16X40',
    lib: SYSTEM_LIB_UUID, category: 'capacitor',
    footprint: 'CAP-TH_BD16.0-P7.50-D0.8-FD',
    ratings: { capUF: 470, voltageV: 160, rippleA: 1.55, rippleFactor10k: 1.9,
      lifetimeH: 12000, maxTempC: 105, type: 'ELECTROLYTIC' },
  },
  CAP_330UF_160V_TH: {
    supplierId: 'C359209',
    name: 'NFA 160V330 16*31.5 3.0LA',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'CAP-TH_BD16.0-P7.50-D1.2-FD',
    ratings: { capUF: 330, voltageV: 160, rippleA: 1.5, type: 'ELECTROLYTIC' },
  },
  CAP_100NF_250V_1206: {
    supplierId: 'C54916898',
    name: 'CV1206X7R250V104KN',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C1206',
    ratings: { capUF: 0.1, voltageV: 250, dielectric: 'X7R', pkg: '1206', type: 'MLCC' },
  },
  CAP_1NF_500V_1206: {
    supplierId: 'C53084556',
    name: 'CV1206CG500V102JN',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C1206',
    ratings: { capUF: 0.001, voltageV: 500, dielectric: 'C0G', pkg: '1206', type: 'MLCC' },
  },
  CAP_100NF_50V_0805: {
    supplierId: 'C38141',
    name: '0805B104K500NT',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C0805',
    ratings: { capUF: 0.1, voltageV: 50, dielectric: 'X7R', pkg: '0805', type: 'MLCC' },
  },
  CAP_10NF_50V_0805: {
    supplierId: 'C2830723',
    name: '0805B103K500NT',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C0805',
    ratings: { capUF: 0.01, voltageV: 50, dielectric: 'X7R', pkg: '0805', type: 'MLCC' },
  },
  RES_4R7_0805:     { supplierId: 'C17675',   name: '0805W8F470KT5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0805', ratings: { ohms: 4.7,    tolPct: 1, powerW: 0.125 } },
  RES_10R_0805:     { supplierId: 'C17415',   name: '0805W8F100JT5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0805_NEW', ratings: { ohms: 10, tolPct: 1, powerW: 0.125 } },
  RES_22R_0805:     { supplierId: 'C17561',   name: '0805W8F220JT5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0805', ratings: { ohms: 22,     tolPct: 1, powerW: 0.125 } },
  RES_100R_0805:    { supplierId: 'C17408',   name: '0805W8F1000T5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0805', ratings: { ohms: 100,    tolPct: 1, powerW: 0.125 } },
  RES_4K7_0805:     { supplierId: 'C17673',   name: '0805W8F4701T5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0805', ratings: { ohms: 4700,   tolPct: 1, powerW: 0.125 } },
  RES_10K_0805:     { supplierId: 'C38522',   name: '0805W8F1002T5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0805', ratings: { ohms: 10000,  tolPct: 1, powerW: 0.125 } },
  RES_68K_1206:     { supplierId: 'C25834',   name: '1206W4F6802T5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R1206', ratings: { ohms: 68000,  tolPct: 1, powerW: 0.25, vMaxV: 200 } },
  RES_0R_1206:      { supplierId: 'C19290',   name: '1206W4J0000T5E',       lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R1206', ratings: { ohms: 0,      tolPct: 5, powerW: 0.25 } },
  RES_10R_2W_2512:  { supplierId: 'C5123624', name: 'HoCR2512-2W-10R-1%',   lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R2512', ratings: { ohms: 10,     tolPct: 1, powerW: 2.0, vMaxV: 250 } },
  SHUNT_10MR_2W:    { supplierId: 'C2985675', name: 'HoLRM2512-2W-10mR-1%', lib: SYSTEM_LIB_UUID, category: 'shunt',    footprint: 'RES-SMD_L6.4-W3.2-1', ratings: { ohms: 0.01, tolPct: 1, powerW: 2.0 } },
  CONN_KF135T_2P: { supplierId: 'C475108', name: 'KF135T-10.16-2P', lib: SYSTEM_LIB_UUID, category: 'connector', footprint: 'CONN-TH_P10.16_KF135T-10.16-2P', ratings: { iMaxA: 65, vMaxV: 300 } },
  CONN_T44001: { supplierId: 'C481447', name: 'T44001', lib: SYSTEM_LIB_UUID, category: 'connector', footprint: 'CONN-TH_T44001', ratings: { iMaxA: 40 } },
  CONN_2EDG_381_2AW: { supplierId: 'C22397851', name: '2EDG-3.81-2AW', lib: SYSTEM_LIB_UUID, category: 'connector', footprint: 'CONN-TH_2EDG-3.81-2AW', ratings: { iMaxA: 8, vMaxV: 300 } },
  CONN_XT60PW_M:    { supplierId: 'C98732',   name: 'XT60PW-M',             lib: SYSTEM_LIB_UUID, category: 'connector', footprint: 'CONN-TH_XT60PW-M', ratings: { iMaxA: 60, vMaxV: 500 } },
  CONN_HDR_1X5P:    { supplierId: 'C492404',  name: 'PZ254V-11-05P',        lib: SYSTEM_LIB_UUID, category: 'connector', footprint: 'HDR-TH_5P-P2.54-V-M', ratings: { iMaxA: 3, vMaxV: 250 } },

  // ---- Diodes, TVS Overvoltage Protection & PPTC Fuses ----
  SS34: {
    supplierId: 'C8678',
    name: 'SS34_C8678',
    lib: SYSTEM_LIB_UUID,
    category: 'schottky',
    footprint: 'SMA_L4.3-W2.6-LS5.2-RD',
    ratings: { vrV: 40, ifAvgA: 3.0, vfV: 0.55 },
  },
  SMBJ15A: {
    supplierId: 'C357961',
    name: 'SMBJ15A',
    lib: SYSTEM_LIB_UUID,
    category: 'tvs',
    footprint: 'SMB_L4.6-W3.6-LS5.3-RD',
    ratings: { vrwmV: 15, vcMaxV: 24.4, pppW: 600 },
  },
  SMBJ18A: {
    supplierId: 'C356764',
    name: 'SMBJ18A',
    lib: SYSTEM_LIB_UUID,
    category: 'tvs',
    footprint: 'SMB_L4.6-W3.6-LS5.4-RD',
    ratings: { vrwmV: 18, vcMaxV: 29.2, pppW: 600 },
  },
  SMBJ6V0A: {
    supplierId: 'C140903',
    name: 'SMBJ6.0A',
    lib: SYSTEM_LIB_UUID,
    category: 'tvs',
    footprint: 'SMB_L4.6-W3.6-LS5.3-RD',
    ratings: { vrwmV: 6.0, vcMaxV: 10.3, pppW: 600 },
  },
  FUSE_2A_36V: {
    supplierId: 'C49196649',
    name: '1812L200/36GR',
    lib: SYSTEM_LIB_UUID,
    category: 'fuse',
    footprint: 'F1812',
    ratings: { vMaxV: 36, iHoldA: 2.0, iTripA: 4.0 },
  },
  FUSE_3A_16V: {
    supplierId: 'C18198349',
    name: '1812L300/16GR',
    lib: SYSTEM_LIB_UUID,
    category: 'fuse',
    footprint: 'F1812',
    ratings: { vMaxV: 16, iHoldA: 3.0, iTripA: 5.0 },
  },
  FUSE_1A5_33V: {
    supplierId: 'C49318454',
    name: '1812L150/33V',
    lib: SYSTEM_LIB_UUID,
    category: 'fuse',
    footprint: 'F1812',
    ratings: { vMaxV: 33, iHoldA: 1.5, iTripA: 3.0 },
  },

  // ---- Capacitors (MLCC & Electrolytic) ----
  CAP_100NF_50V_0603: {
    supplierId: 'C14663',
    name: 'CC0603KRX7R9BB104',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C0603',
    ratings: { capUF: 0.1, voltageV: 50, dielectric: 'X7R', pkg: '0603', type: 'MLCC' },
  },
  CAP_10UF_50V_1206: {
    supplierId: 'C13585',
    name: 'CL31A106KBHNNNE',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C1206',
    ratings: { capUF: 10, voltageV: 50, dielectric: 'X5R', pkg: '1206', type: 'MLCC' },
  },
  CAP_10UF_25V_0805: {
    supplierId: 'C15850',
    name: 'CL21A106KAYNNNE_C15850',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C0805',
    ratings: { capUF: 10, voltageV: 25, dielectric: 'X5R', pkg: '0805', type: 'MLCC' },
  },
  CAP_22UF_25V_0805: {
    supplierId: 'C45783',
    name: 'CL21A226MAQNNNE',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C0805',
    ratings: { capUF: 22, voltageV: 25, dielectric: 'X5R', pkg: '0805', type: 'MLCC' },
  },
  CAP_22UF_25V_1206: {
    supplierId: 'C12891',
    name: 'CL31A226KAHNNNE',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'C1206',
    ratings: { capUF: 22, voltageV: 25, dielectric: 'X5R', pkg: '1206', type: 'MLCC' },
  },
  CAP_3300UF_16V_TH: {
    supplierId: 'C1597831',
    name: '16YXF3300MEFC16X25',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'CAP-TH_BD16.0-P7.50-D1.2-FD',
    ratings: { capUF: 3300, voltageV: 16, rippleA: 1.48, esrOhm: 0.034, type: 'ELECTROLYTIC' },
  },
  CAP_3300UF_35V_TH: {
    supplierId: 'C1599682',
    name: '35WA3300MEFC18X25',
    lib: SYSTEM_LIB_UUID,
    category: 'capacitor',
    footprint: 'CAP-TH_BD18.0-P7.50-D1.8-FD',
    ratings: { capUF: 3300, voltageV: 35, rippleA: 1.85, esrOhm: 0.04, type: 'ELECTROLYTIC' },
  },

  // ---- E96 1% Resistors (0603) ----
  RES_78K7_0603: { supplierId: 'C23109', name: '0603WAF7872T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 78700, tolPct: 1, powerW: 0.1 } },
  RES_10K7_0603: { supplierId: 'C22857', name: '0603WAF1072T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 10700, tolPct: 1, powerW: 0.1 } },
  RES_215K_0603: { supplierId: 'C22954', name: '0603WAF2153T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 215000, tolPct: 1, powerW: 0.1 } },
  RES_11K3_0603: { supplierId: 'C22860', name: '0603WAF1132T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 11300, tolPct: 1, powerW: 0.1 } },
  RES_100K_0603: { supplierId: 'C25803', name: '0603WAF1003T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 100000, tolPct: 1, powerW: 0.1 } },
  RES_75K_0603:  { supplierId: 'C23242', name: '0603WAF7502T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 75000, tolPct: 1, powerW: 0.1 } },
  RES_49K9_0603: { supplierId: 'C23184', name: '0603WAF4992T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 49900, tolPct: 1, powerW: 0.1 } },
  RES_47K_0603:  { supplierId: 'C25819', name: '0603WAF4702T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 47000, tolPct: 1, powerW: 0.1 } },
  RES_30K1_0603: { supplierId: 'C23000', name: '0603WAF3012T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 30100, tolPct: 1, powerW: 0.1 } },
  RES_15K_0603:  { supplierId: 'C22809', name: '0603WAF1502T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 15000, tolPct: 1, powerW: 0.1 } },
  RES_10K2_0603: { supplierId: 'C22772', name: '0603WAF1022T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 10200, tolPct: 1, powerW: 0.1 } },
  RES_10K_0603:  { supplierId: 'C25804', name: '0603WAF1002T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 10000, tolPct: 1, powerW: 0.1 } },
  RES_1K_0603:   { supplierId: 'C21190', name: '0603WAF1001T5E', lib: SYSTEM_LIB_UUID, category: 'resistor', footprint: 'R0603', ratings: { ohms: 1000, tolPct: 1, powerW: 0.1 } },

  // ---- Connectors ----
  CONN_KF301_2P: {
    supplierId: 'C474881',
    name: 'KF301-5.0-2P',
    lib: SYSTEM_LIB_UUID,
    category: 'connector',
    footprint: 'CONN-TH_P5.00_KF301-5.0-2P',
    ratings: { iMaxA: 17, vMaxV: 250 },
  },
  CONN_XH254_2P: {
    supplierId: 'C158012',
    name: 'B2B-XH-A(LF)(SN)',
    lib: SYSTEM_LIB_UUID,
    category: 'connector',
    footprint: 'CONN-TH_XH-2A',
    ratings: { iMaxA: 3, vMaxV: 250 },
  },
};

/**
 * Strictly check whether a raw EDA device item is a genuine LCSC Mall stocked part
 * with a valid schematic symbol and real PCB footprint (rejects C99 pseudo-IDs & deprecated items).
 */
function isVerifiedLcscDevice(device) {
  if (!device || typeof device !== 'object') return false;
  const sid = String(device.supplierId || '').trim();
  if (!/^C\d{3,8}$/.test(sid)) return false;
  if (sid.startsWith('C99')) return false; // community pseudo-ID
  const hasFp = Boolean(device.footprintUuid || device.footprintName || device.footprint);
  const hasSym = Boolean(device.symbolUuid || device.symbolName || device.symbol);
  if (!hasFp || !hasSym) return false;
  const nm = String(device.name || '');
  if (nm.includes('作废') || nm.includes('模块板')) return false;
  return true;
}

/**
 * Match a resistor value (ohms) to the closest verified 0603 1% resistor in our catalog,
 * or build an exact UniOhm 0603WAF part-number query for live LCSC search.
 */
function pickCatalogResistor(targetOhms) {
  const resistors = Object.values(VERIFIED_CATALOG).filter((p) => p.category === 'resistor');
  let best = null;
  let bestErr = Infinity;
  for (const r of resistors) {
    const err = Math.abs(r.ratings.ohms - targetOhms) / targetOhms;
    if (err < bestErr) {
      bestErr = err;
      best = r;
    }
  }
  if (best && bestErr <= 0.01) {
    return { ...best, matchErrorPct: Number((bestErr * 100).toFixed(2)) };
  }
  return {
    category: 'resistor',
    footprint: 'R0603',
    dynamicQuery: buildUniOhm0603Code(targetOhms),
    fallbackQuery: `0603 ${targetOhms >= 1000 ? `${Number((targetOhms / 1000).toFixed(2))}k` : targetOhms} 1%`,
    targetOhms,
    ratings: { ohms: targetOhms, tolPct: 1, powerW: 0.1 },
    fallback: best,
  };
}

function buildUniOhm0603Code(ohms) {
  // E.g. 78700 -> 0603WAF7872T5E, 10700 -> 0603WAF1072T5E
  const exp = Math.floor(Math.log10(ohms));
  const sig3 = Math.round(ohms / Math.pow(10, exp - 2));
  const mult = exp - 2;
  if (mult >= 0 && mult <= 6) {
    return `0603WAF${String(sig3).padStart(3, '0')}${mult}T5E`;
  }
  return `0603 ${ohms}R 1%`;
}

function pickCatalogInductor(targetUH, iSatMinA) {
  const inductors = Object.values(VERIFIED_CATALOG).filter((p) => p.category === 'inductor');
  const candidates = inductors
    .filter((p) => p.ratings.iSatA >= iSatMinA * 0.95)
    .sort((a, b) => Math.abs(a.ratings.inductanceUH - targetUH) - Math.abs(b.ratings.inductanceUH - targetUH));
  if (candidates.length) return candidates[0];
  // Fallback: highest Isat available
  return inductors.sort((a, b) => b.ratings.iSatA - a.ratings.iSatA)[0];
}

function pickCatalogTvs(vrwmMinV) {
  if (vrwmMinV <= 7.0) return VERIFIED_CATALOG.SMBJ6V0A;
  if (vrwmMinV <= 17.5) return VERIFIED_CATALOG.SMBJ15A;
  return VERIFIED_CATALOG.SMBJ18A;
}

function pickCatalogFuse(iHoldMinA, vMaxMinV = 16) {
  const vDerated = vMaxMinV * 1.25; // Require >= 25% fuse voltage derating!
  if (iHoldMinA <= 1.5 && vDerated <= 33) return VERIFIED_CATALOG.FUSE_1A5_33V;
  if (vDerated > 16 || iHoldMinA <= 2.2) return VERIFIED_CATALOG.FUSE_2A_36V;
  return VERIFIED_CATALOG.FUSE_3A_16V;
}

// Both Buck templates populate C4 and C5 with the same reservoir MLCC.
function pickBuckOutputCap(vMin, iout) {
  return pickCatalogCap(22, vMin, 'MLCC', iout >= 2.5);
}

function pickCatalogCap(uF, vMin, type = 'MLCC', preferLargerPkg = false) {
  if (type === 'ELECTROLYTIC' || uF >= 470) {
    return vMin > 16 ? VERIFIED_CATALOG.CAP_3300UF_35V_TH : VERIFIED_CATALOG.CAP_3300UF_16V_TH;
  }
  if (uF <= 0.22) return VERIFIED_CATALOG.CAP_100NF_50V_0603;
  if (uF >= 20) {
    return (vMin > 16 || preferLargerPkg) ? VERIFIED_CATALOG.CAP_22UF_25V_1206 : VERIFIED_CATALOG.CAP_22UF_25V_0805;
  }
  return vMin > 25 ? VERIFIED_CATALOG.CAP_10UF_50V_1206 : VERIFIED_CATALOG.CAP_10UF_25V_0805;
}

/**
 * Resolve & verify all BOM parts against live JLCEDA Pro library in a single invoke call.
 * Guarantees every placed component has a verified non-C99 LCSC C-ID and real PCB footprint.
 */
function verifyPartsLive(edaClient, sessionId, partSpecs) {
  const code = `
    const withTimeout = (promise, ms) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('API_TIMEOUT_' + ms + 'ms')), ms)),
    ]);

    for (let i = 0; i < 12; i++) {
      try { await withTimeout(eda.lib_Device.search('10k', undefined, undefined, undefined, 1, 1), 8000); break; }
      catch { await new Promise(r => setTimeout(r, 1000)); }
    }
    const items = __CLI__.args.items;
    const cidCache = new Map();
    const uniqueCids = Array.from(new Set(items.map(it => it.supplierId).filter(Boolean)));
    // Fetch in small bounded chunks with per-call timeout so a single hung cloud call never stalls the whole invoke
    for (let i = 0; i < uniqueCids.length; i += 6) {
      const chunk = uniqueCids.slice(i, i + 6);
      try {
        const batch = await withTimeout(eda.lib_Device.getByLcscIds(chunk), 15000);
        if (Array.isArray(batch)) {
          for (const d of batch) {
            if (d && d.supplierId && d.footprintUuid && d.symbolUuid) {
              cidCache.set(String(d.supplierId).toUpperCase(), d);
            }
          }
        }
      } catch {}
    }

    async function lookupByCid(cid) {
      const key = String(cid || '').toUpperCase();
      if (!key) return null;
      if (cidCache.has(key)) return cidCache.get(key);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await withTimeout(eda.lib_Device.getByLcscIds(key), 15000);
          const d = Array.isArray(r) ? r[0] : r;
          if (d && d.footprintUuid && d.symbolUuid) {
            cidCache.set(key, d);
            return d;
          }
        } catch {}
      }
      cidCache.set(key, null);
      return null;
    }

    const resolved = [];
    for (const item of items) {
      let dev = null;
      if (item.supplierId) {
        dev = await lookupByCid(item.supplierId);
      }
      if (!dev && (item.dynamicQuery || item.name)) {
        const queries = [item.dynamicQuery, item.fallbackQuery, item.name].filter(Boolean);
        for (const q of queries) {
          try {
            const list = await eda.lib_Device.search(q, undefined, undefined, undefined, 15, 1);
            const hit = (list || []).find(d => {
              const s = String(d.supplierId || '');
              const nm = String(d.name || '');
              return /^C\\d{3,8}$/.test(s) && !s.startsWith('C99') && d.footprintUuid && d.symbolUuid && !nm.includes('作废') && !nm.includes('模块板');
            });
            if (hit) { dev = hit; break; }
          } catch {}
        }
      }
      if (!dev && item.fallback && item.fallback.supplierId) {
        dev = await lookupByCid(item.fallback.supplierId);
      }
      if (!dev) {
        throw new Error('Verified LCSC part with footprint not found for ' + item.ref + ' (' + (item.supplierId || item.dynamicQuery || item.name) + ')');
      }
      resolved.push({
        ref: item.ref,
        role: item.role,
        category: item.category || (item.fallback && item.fallback.category) || 'other',
        name: dev.name,
        lib: dev.libraryUuid,
        uuid: dev.uuid,
        supplierId: dev.supplierId || item.supplierId,
        footprint: dev.footprintName || item.footprint || '',
        footprintUuid: dev.footprintUuid,
        symbolUuid: dev.symbolUuid,
        description: (dev.description || '').slice(0, 140),
        ratings: (item.ratings && Object.keys(item.ratings).length) ? item.ratings : ((item.fallback && item.fallback.ratings) || {}),
      });
    }
    return resolved;
  `;
  return edaClient.invoke(sessionId, code, { items: partSpecs }, 180000);
}

function exportBomFiles(resolvedParts, outDir, projectName) {
  fs.mkdirSync(outDir, { recursive: true });
  const csvLines = ['Designator,Role,LCSC_C_ID,DeviceName,Footprint,KeyRatings,LCSC_Description'];
  const mdLines = [
    `# BOM 清单 — ${projectName}`,
    '',
    '> 所有器件均通过 PowerEDA 真实立创商城料号与实体封装核验（拒绝 `C99` 社区伪编号与无封装符号）。',
    '',
    '| 位号 | 功能角色 | 立创编号 | 器件型号 | 封装 | 关键额定参数 |',
    '|---|---|---|---|---|---|',
  ];

  for (const p of resolvedParts) {
    const ratingStr = Object.entries(p.ratings || {})
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    const esc = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
    csvLines.push([p.ref, p.role, p.supplierId, p.name, p.footprint, ratingStr, p.description].map(esc).join(','));
    mdLines.push(`| ${p.ref} | ${p.role} | \`${p.supplierId}\` | ${p.name} | \`${p.footprint}\` | ${ratingStr || '-'} |`);
  }

  const csvPath = path.join(outDir, `${projectName}_BOM.csv`);
  const mdPath = path.join(outDir, `${projectName}_BOM.md`);
  fs.writeFileSync(csvPath, '\uFEFF' + csvLines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(mdPath, mdLines.join('\n') + '\n', 'utf8');
  return { csvPath, mdPath };
}

/**
 * Normalize a raw LCSC device + optional `lib_Device.get()` full-attribute object into a clean
 * engineering lookup candidate (including LCSC Datasheet URL & JLCPCB Basic/Extended class).
 */
function formatLookupCandidate(dev, fullDetail = null) {
  const attrs = (fullDetail && (fullDetail.otherProperty || fullDetail.attributes || fullDetail.property))
    || (dev && (dev.otherProperty || dev.attributes || dev.property))
    || {};
  const supplierId = String(dev.supplierId || attrs['Supplier Part'] || '').trim().toUpperCase();
  const datasheetUrl = String(
    attrs.Datasheet || attrs.datasheet || dev.datasheet || (fullDetail && fullDetail.datasheet) || ''
  ).trim() || null;
  return {
    supplierId,
    name: dev.name || '',
    manufacturer: String(attrs.Manufacturer || dev.manufacturer || '').trim(),
    manufacturerPart: String(attrs['Manufacturer Part'] || dev.manufacturerId || dev.name || '').trim(),
    footprint: String(dev.footprintName || attrs['Supplier Footprint'] || dev.footprint || '').trim(),
    jlcpcbPartClass: String(attrs['JLCPCB Part Class'] || '').trim() || null,
    datasheetUrl,
    lcscSearchUrl: supplierId ? `https://so.szlcsc.com/global.html?k=${supplierId}` : null,
    description: String(attrs.Description || dev.description || '').trim().slice(0, 220),
    libraryUuid: dev.libraryUuid || null,
    uuid: dev.uuid || null,
    symbolUuid: dev.symbolUuid || null,
    footprintUuid: dev.footprintUuid || null,
  };
}

/**
 * Live lookup of genuine LCSC Mall parts via official `lceda-pro` CLI (`lib_Device.getByLcscIds` / `search` / `get`),
 * strictly filtering out C99 pseudo-IDs, deprecated parts, and symbol-only parts without PCB footprints.
 */
async function lookupLcscParts({ query, limit = 5, edaClient = null }) {
  const q = String(query || '').trim();
  if (!q) throw new Error('lookup requires a non-empty --query <part-or-C-id>');
  const maxItems = Math.max(1, Math.min(20, Number(limit) || 5));
  const { EdaClient } = require('../eda/client');
  const client = edaClient || new EdaClient();

  return client.withSession(async (sid) => {
    const code = `
      const { q, maxItems } = __CLI__.args;
      for (let i = 0; i < 12; i++) {
        try { await eda.lib_Device.search('10k', undefined, undefined, undefined, 1, 1); break; }
        catch { await new Promise(r => setTimeout(r, 1000)); }
      }
      const raw = [];
      const isCid = /^C\\d{3,8}$/i.test(q);
      if (isCid && !/^C99/i.test(q)) {
        try {
          const cidUpper = q.toUpperCase();
          const r = await eda.lib_Device.getByLcscIds(cidUpper);
          const list = Array.isArray(r) ? r : (r ? [r] : []);
          for (const d of list) {
            if (d && typeof d === 'object') raw.push({ ...d, supplierId: d.supplierId || cidUpper });
          }
        } catch {}
      }
      if (raw.length < maxItems) {
        try {
          const list = await eda.lib_Device.search(q, undefined, undefined, undefined, Math.max(20, maxItems * 4), 1);
          if (Array.isArray(list)) raw.push(...list);
        } catch {}
      }
      const seen = new Set();
      const kept = [];
      for (const d of raw) {
        if (!d || typeof d !== 'object') continue;
        const s = String(d.supplierId || '').trim().toUpperCase();
        const nm = String(d.name || '');
        if (!/^C\\d{3,8}$/.test(s) || s.startsWith('C99')) continue;
        if (!d.footprintUuid || !d.symbolUuid) continue;
        if (nm.includes('作废') || nm.includes('模块板')) continue;
        if (seen.has(s)) continue;
        seen.add(s);
        kept.push({ dev: d, full: null });
        if (kept.length >= maxItems) break;
      }
      return { query: q, rawCount: raw.length, items: kept };
    `;
    const res = client.invoke(sid, code, { q, maxItems }, 90000);
    const items = (res.items || []).map(({ dev, full }) => formatLookupCandidate(dev, full));
    return {
      query: q,
      matchedCount: items.length,
      items,
    };
  }, { headless: true, keepOpen: false });
}

/**
 * Resolve a free-selected IC / power device from `spec.ic` (or `spec.mosfet`, `spec.postLdoIc`, etc.)
 * into a schematic-ready part descriptor while enforcing genuine LCSC C-ID rules (NO C99 pseudo-IDs).
 *
 * Accepts:
 *  - null/undefined -> returns `defaultCatalogPart` (catalog_default)
 *  - string         -> catalog key, genuine C-ID, or MPN/dynamic query
 *  - object         -> { catalogKey?, supplierId?, name?, dynamicQuery?, footprint?, lib?, ratings?, pinMap?, hasBootstrap?, hasEnable? }
 */
function resolveCustomPartSpec(customSpec, defaultCatalogPart, categoryOverride = null) {
  if (!customSpec) {
    return { ...defaultCatalogPart, selectionSource: 'catalog_default' };
  }

  const rejectPseudoCid = (cid) => {
    const s = String(cid || '').trim().toUpperCase();
    if (/^C99\d*/.test(s)) {
      throw new Error(`Rejected C99 community pseudo-ID "${s}" in custom part selection; genuine LCSC C-ID required`);
    }
    return s;
  };

  const findInCatalog = (keyOrId) => {
    const raw = String(keyOrId || '').trim();
    if (!raw) return null;
    if (VERIFIED_CATALOG[raw]) return VERIFIED_CATALOG[raw];
    const upper = raw.toUpperCase();
    for (const entry of Object.values(VERIFIED_CATALOG)) {
      if (String(entry.supplierId || '').toUpperCase() === upper || String(entry.name || '').toUpperCase() === upper) {
        return entry;
      }
    }
    return null;
  };

  if (typeof customSpec === 'string') {
    const trimmed = customSpec.trim();
    if (!trimmed) return { ...defaultCatalogPart, selectionSource: 'catalog_default' };
    rejectPseudoCid(trimmed);
    const hit = findInCatalog(trimmed);
    if (hit) {
      return { ...hit, selectionSource: 'catalog_override' };
    }
    const isCid = /^C\d{3,8}$/i.test(trimmed);
    return {
      supplierId: isCid ? trimmed.toUpperCase() : undefined,
      name: trimmed,
      dynamicQuery: trimmed,
      lib: SYSTEM_LIB_UUID,
      category: categoryOverride || defaultCatalogPart?.category || 'other',
      footprint: '',
      ratings: {},
      pinMap: {},
      fallback: defaultCatalogPart || null,
      selectionSource: 'custom_lcsc',
    };
  }

  if (typeof customSpec === 'object' && !Array.isArray(customSpec)) {
    const cid = customSpec.supplierId ? rejectPseudoCid(customSpec.supplierId) : '';
    const catHit = findInCatalog(customSpec.catalogKey) || findInCatalog(cid) || findInCatalog(customSpec.name);
    if (catHit && !customSpec.forceCustom) {
      return {
        ...catHit,
        ...customSpec,
        supplierId: cid || catHit.supplierId,
        name: customSpec.name || catHit.name,
        lib: customSpec.lib || catHit.lib || SYSTEM_LIB_UUID,
        category: categoryOverride || customSpec.category || catHit.category,
        ratings: { ...(catHit.ratings || {}), ...(customSpec.ratings || {}) },
        pinMap: customSpec.pinMap ? { ...customSpec.pinMap } : { ...(catHit.pinMap || {}) },
        selectionSource: 'catalog_override',
      };
    }

    const name = String(customSpec.name || cid || customSpec.dynamicQuery || '').trim();
    if (!name && !cid) {
      return { ...defaultCatalogPart, selectionSource: 'catalog_default' };
    }
    return {
      supplierId: cid || undefined,
      name: name || cid,
      dynamicQuery: customSpec.dynamicQuery || name || cid,
      fallbackQuery: customSpec.fallbackQuery || undefined,
      lib: customSpec.lib || SYSTEM_LIB_UUID,
      category: categoryOverride || customSpec.category || defaultCatalogPart?.category || 'other',
      footprint: customSpec.footprint || '',
      ratings: { ...(customSpec.ratings || {}) },
      pinMap: customSpec.pinMap ? { ...customSpec.pinMap } : {},
      hasBootstrap: customSpec.hasBootstrap,
      hasEnable: customSpec.hasEnable,
      fallback: customSpec.allowFallback ? (defaultCatalogPart || null) : null,
      selectionSource: 'custom_ic',
    };
  }

  throw new Error(`Invalid custom part spec: expected string or object, got ${typeof customSpec}`);
}

module.exports = {
  SYSTEM_LIB_UUID,
  VERIFIED_CATALOG,
  isVerifiedLcscDevice,
  resolveCustomPartSpec,
  pickCatalogResistor,
  pickCatalogInductor,
  pickCatalogTvs,
  pickCatalogFuse,
  pickCatalogCap,
  pickBuckOutputCap,
  verifyPartsLive,
  formatLookupCandidate,
  lookupLcscParts,
  exportBomFiles,
};
