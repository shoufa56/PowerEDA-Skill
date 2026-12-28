'use strict';

/**
 * PowerEDA Stage 3–4 — Explicit Versioned SPICE Model Library.
 *
 * Every model entry carries explicit provenance (`source`, `version`, `evidenceType`) so
 * simulation reports NEVER disguise behavioral/parametric models as vendor silicon subcircuits.
 */

const MODEL_LIBRARY_VERSION = 'powereda-spice-models/v1.2';

const SPICE_MODELS = Object.freeze({
  SW_POWER_IDEAL: {
    modelId: 'SW_POWER_IDEAL',
    partNumber: 'BEHAVIORAL_POWER_SWITCH',
    version: '1.1',
    source: 'GENERIC_BEHAVIORAL_MODEL',
    evidenceType: 'MODEL_ASSUMPTION',
    buildDeck: ({ ronOhm = 0.045, roffOhm = 1e6, vtV = 2.5, vhV = 0.2 } = {}) =>
      `.model SW_PWR sw(Ron=${ronOhm} Roff=${roffOhm} Vt=${vtV} Vh=${vhV})`,
    note: '行为级两态电压控制开关模型（NGspice sw 模型仅在 Ron/Roff 间切换，含导通电阻 Ron），不代表完整硅片寄生电容/米勒平台',
  },
  DIODE_SS34: {
    modelId: 'DIODE_SS34',
    partNumber: 'SS34 (40V/3A Schottky)',
    version: '1.1',
    source: 'DATASHEET_PARAMETRIC_MODEL',
    evidenceType: 'MODEL_ASSUMPTION',
    buildDeck: () =>
      '.model D_SS34 D(IS=2.5e-5 RS=0.055 N=1.08 BV=40 IBV=1e-3 CJO=180p VJ=0.45 M=0.42 TT=0)',
    note: '依据 SS34 数据手册典型 Vf/Cjo/BV 拟合的肖特基参数模型（多数载流子器件，无 PN 结少数载流子存储电荷 TT=0）',
  },
  DIODE_MOS_BODY_150V: {
    modelId: 'DIODE_MOS_BODY_150V',
    partNumber: 'FDP075N15A Body Diode (150V)',
    version: '1.0',
    source: 'DATASHEET_PARAMETRIC_MODEL',
    evidenceType: 'MODEL_ASSUMPTION',
    buildDeck: () =>
      '.model D_BODY_150V D(IS=1.2e-9 RS=0.018 N=1.15 BV=150 IBV=2.5e-4 CJO=850p TT=95n)',
    note: '依据 150V/100A MOSFET 体二极管典型压降与反向恢复时间拟合的参数化模型',
  },
  MOSFET_SW_150V_100A: {
    modelId: 'MOSFET_SW_150V_100A',
    partNumber: 'FDP075N15A_F102-VB (parametric switch)',
    version: '1.0',
    source: 'DATASHEET_PARAMETRIC_MODEL',
    evidenceType: 'MODEL_ASSUMPTION',
    buildDeck: ({ rdsOnOhm } = {}) => [
      '* Parametric Half-Bridge MOSFET subcircuit (channel Rds_on + body diode + Coss)',
      '.subckt MOS_150V D G S',
      `S_CH D S G S SW_MOS150`,
      `.model SW_MOS150 sw(Ron=${rdsOnOhm} Roff=10Meg Vt=3.8 Vh=0.4)`,
      'D_BODY S D D_BODY_150V',
      'C_OSS D S 650p',
      'C_ISS G S 4200p',
      '.ends MOS_150V',
    ].join('\n'),
    note: '半桥功率管使用给定 Rds_on、参数化体二极管和固定 Ciss/Coss，未模拟温度变化及完整硅片特性',
  },
});

module.exports = {
  MODEL_LIBRARY_VERSION,
  SPICE_MODELS,
};
