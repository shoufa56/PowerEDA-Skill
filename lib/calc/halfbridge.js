'use strict';

const { calcTraceWidth, calcElectricalClearance, calcThermalRequirements } = require('./standard-values');
const { getClearancePolicy } = require('../pcb/rules');

/**
 * Industrial High-Power Half-Bridge MOSFET Gate-Driver & Power Stage Calculator (EG2106 / IR2106 class).
 *
 * Computes:
 *  - High-voltage derating (MOSFET Vdss >= 1.5x VbusMax & > TVS VcMax, Bus Caps >= 1.5x VbusMax)
 *  - Gate drive charge/switching time, bootstrap capacitance/diode/resistor (prevents linear-region burnout!)
 *  - Conduction & switching thermal budget per MOSFET + shunt resistor power derating (prevents 30A shunt desolder!)
 *  - 30A+ connector current margin & IPC-2221B / IPC-2152 4-layer copper & high-voltage clearance constraints
 */
function calcHalfBridge(raw) {
  const vbusMin = Number(raw.vbusMin ?? 48);
  const vbusNom = Number(raw.vbusNom ?? raw.vinNom ?? 80);
  const vbusMax = Number(raw.vbusMax ?? Math.max(vbusNom * 1.05, 84));
  const iout = Number(raw.iout ?? 30);
  const fswKHz = Number(raw.fswKHz ?? 25);
  const vccDrive = Number(raw.vccDrive ?? 12);
  const taMaxC = Number(raw.taMaxC ?? 50);
  const copperOz = Number(raw.copperOz ?? 2);
  const layers = Number(raw.layers ?? 4);
  const deltaTTraceC = Number(raw.deltaTTraceC ?? 25);
  const mosfetVdsMaxV = Number(raw.mosfetVdsMaxV ?? 150);
  const mosfetRdsOnOhm = Number(raw.mosfetRdsOnOhm ?? 0.0098); // FDP075N15A 9.8mΩ @ 10V
  const mosfetQgNc = Number(raw.mosfetQgNc ?? 95);
  const external = raw.externalSense === true;
  if (external && raw.terminalStyle !== 'T44001') throw new Error('External sense requires T44001 posts');
  const shuntCount = external ? 0 : Number(raw.shuntCount ?? 4); // 4x 10mΩ 2W = 2.5mΩ / 8W!
  const shuntUnitMohm = Number(raw.shuntUnitMohm ?? 10);
  const shuntUnitPowerW = Number(raw.shuntUnitPowerW ?? 2.0);
  const rgOnOhm = Number(raw.rgOnOhm ?? 10);
  const rBootOhm = Number(raw.rBootOhm ?? 4.7);
  const deadTimeMinNs = Number(raw.deadTimeMinNs ?? 600);

  if (!(vbusMax > 0 && iout > 0 && fswKHz > 0)) {
    throw new Error(`Half-bridge requires positive vbusMax (${vbusMax}V), iout (${iout}A), fswKHz (${fswKHz}kHz)`);
  }

  const fswHz = fswKHz * 1000;
  const poutMaxW = vbusNom * iout;

  // 1. High-voltage derating targets
  const mosfetVdsMinReqV = Math.ceil(vbusMax * 1.5);
  const busCapVoltMinReqV = Math.ceil(vbusMax * 1.5);
  const tvsVrwmMinV = Math.ceil(vbusMax * 1.01);
  const tvsVcMaxAllowedV = Number((mosfetVdsMaxV * 0.95).toFixed(1));
  const connectorCurrentMinA = Number((iout * 1.5).toFixed(1));

  // 2. MOSFET conduction + switching losses (per FET at 50% duty RMS)
  const iFetRmsA = iout / Math.SQRT2;
  const rdsHotOhm = mosfetRdsOnOhm * 1.35; // 100°C silicon Rds(on) factor
  const pCondPerFetW = iFetRmsA * iFetRmsA * rdsHotOhm;

  // EG2106: 0.3A source / 0.6A sink -> estimate realistic turn-on & fast-Schottky turn-off times
  const iGateOnA = Math.min(0.3, (vccDrive - 4.0) / (rgOnOhm + 18));
  const iGateOffA = Math.min(0.6, 4.0 / (4.7 + 10));
  const tRiseNs = (mosfetQgNc / Math.max(0.05, iGateOnA));
  const tFallNs = (mosfetQgNc * 0.7 / Math.max(0.1, iGateOffA));
  const pSwPerFetW = 0.5 * vbusNom * iout * ((tRiseNs + tFallNs) * 1e-9) * fswHz * 0.35; // inductive/Miller overlap factor
  const pTotalPerFetW = pCondPerFetW + pSwPerFetW;
  const thetaJABareTo220 = 62.0; // Un-heatsinked vertical TO-220AB in still air
  const tjBareTo220C = Number((taMaxC + pTotalPerFetW * thetaJABareTo220).toFixed(1));
  const thetaJAWithHeatsink = 3.5; // Conditional: TO-220 bolted to external extruded aluminum heatsink (Rjc 0.8 + Rcs 0.5 + Rsa 2.2 °C/W)
  const thermal = calcThermalRequirements(pTotalPerFetW, taMaxC, 125, thetaJAWithHeatsink);
  const heatsinkInBom = Boolean(raw.heatsinkInBom);

  // 3. Bootstrap sizing (Cboot >= 20x Qg / dVboot, Rboot <= 10Ω so tau << 1/fsw)
  const cBootMinUF = Number(((20 * mosfetQgNc * 1e-9) / 0.5 * 1e6).toFixed(2));
  const cBootRecUF = Math.max(4.7, 10);
  const bootTauUs = Number((rBootOhm * cBootRecUF).toFixed(1));
  const bootDiodeVrMinV = Math.max(200, Math.ceil(vbusMax * 2));

  // 4. Low-side current-sense shunt sizing & Kelvin RC filter
  const rShuntEffMohm = external ? 0 : Number((shuntUnitMohm / shuntCount).toFixed(2));
  const pShuntMaxW = Number((iout * iout * (rShuntEffMohm / 1000)).toFixed(2));
  const pShuntRatedW = Number((shuntCount * shuntUnitPowerW).toFixed(2));
  const shuntPowerMargin = Number((pShuntRatedW / Math.max(0.01, pShuntMaxW)).toFixed(2));
  const vSenseAtImaxMv = Number((iout * rShuntEffMohm).toFixed(1));
  const isenseFcKHz = Number((1 / (2 * Math.PI * 100 * 10e-9) / 1000).toFixed(1));

  // 5. RC Snubber & High-Voltage Bus Indicator LED
  const cSnubNf = 1.0;
  const rSnubOhm = 10;
  const pSnubW = Number((cSnubNf * 1e-9 * vbusNom * vbusNom * fswHz).toFixed(3));
  const rBusLedKohm = vbusNom >= 60 ? 68 : 33;
  const pBusLedResW = Number(((vbusNom - 2.0) * (vbusNom - 2.0) / (rBusLedKohm * 1000)).toFixed(3));

  // 6. High-Voltage IPC-2221B & 30A Multi-Layer Copper Constraints
  // Single source of truth: getClearancePolicy() is shared with PCB_Drc rules and the PCB-02 auditor.
  const clearance = calcElectricalClearance(Math.max(vbusMax * 1.4, 140));
  const busClrMil = getClearancePolicy('halfbridge', { pcbConstraints: { minClearanceMil: clearance.minClearanceMil } }).hvMinClrMil; // 23mil (0.58mm) for 80V/137V peak!
  // Explicit multi-layer current-sharing model (transparently quantifies track vs multi-layer pours + vias!)
  const perLayerCurrentA = iout / (layers >= 4 ? 2.5 : 1.5);
  const busTrace = calcTraceWidth(perLayerCurrentA, { deltaTC: deltaTTraceC, copperOz, minMil: 100 });
  // IPC-2221 external trace current capacity for a 60mil 2oz track at deltaTTraceC: I = 0.048 * dT^0.44 * A^0.725
  const area60mil2oz = 60 * (copperOz * 1.378);
  const single60milTrackCapA = Number((0.048 * Math.pow(deltaTTraceC, 0.44) * Math.pow(area60mil2oz, 0.725)).toFixed(1));
  const currentSharing = {
    targetCurrentA: iout,
    layers,
    copperOz,
    deltaTTraceC,
    single60milTrackCapA,
    requiresMultiLayerPour: iout > single60milTrackCapA,
    minPourLayersPerPowerNet: layers >= 4 ? 2 : 1,
    minPowerStitchViasPerNet: 5,
    note: `单根 60mil/${copperOz}oz 表层走线在 ΔT=${deltaTTraceC}°C 下仅载流 ~${single60milTrackCapA}A，${iout}A 连续工况依赖 TOP+IN2 双层 ${copperOz}oz 宽铺铜并联 + 过孔/通孔引脚分流，建议满载做红外温升实测（必要时表层开窗加锡）`,
  };

  const warnings = [];
  if (mosfetVdsMaxV < mosfetVdsMinReqV) {
    warnings.push(`MOS 管耐压 ${mosfetVdsMaxV}V 低于 1.5×VbusMax (${mosfetVdsMinReqV}V)，存在感性尖峰雪崩击穿风险`);
  }
  if (!external && shuntPowerMargin < 1.5) {
    warnings.push(`采样电阻额定功耗 ${pShuntRatedW}W 对 ${iout}A 发热 ${pShuntMaxW}W 降额不足（仅 ${shuntPowerMargin}×），需增加并联颗数或降阻`);
  }
  if (rBootOhm > 20) {
    warnings.push(`自举限流电阻 ${rBootOhm}Ω 过大，高边自举电容充电过慢存在欠压烧管风险`);
  }

  return {
    topology: 'halfbridge',
    spec: {
      ...(external ? { externalSense: true } : {}),
      ...(raw.terminalStyle === 'T44001' ? { terminalStyle: raw.terminalStyle } : {}),
      vbusMin, vbusNom, vbusMax, iout, fswKHz, vccDrive, taMaxC,
      copperOz, layers, mosfetVdsMaxV, icAbsMaxV: mosfetVdsMaxV,
      deadTimeMinNs, shuntCount, shuntUnitMohm, shuntUnitPowerW, rgOnOhm,
    },
    operatingPoint: {
      poutMaxW: Number(poutMaxW.toFixed(1)),
      iFetRmsA: Number(iFetRmsA.toFixed(2)),
      tRiseNs: Number(tRiseNs.toFixed(0)),
      tFallNs: Number(tFallNs.toFixed(0)),
      deadTimeMinNs,
      connectorCurrentMinA,
    },
    mosfet: {
      vdsMinReqV: mosfetVdsMinReqV,
      vdsRatedV: mosfetVdsMaxV,
      rdsOnOhm: mosfetRdsOnOhm,
      qgNc: mosfetQgNc,
      pCondPerFetW: Number(pCondPerFetW.toFixed(2)),
      pSwPerFetW: Number(pSwPerFetW.toFixed(2)),
      pTotalPerFetW: Number(pTotalPerFetW.toFixed(2)),
    },
    bootstrap: {
      rBootOhm,
      cBootMinUF,
      cBootRecUF,
      tauUs: bootTauUs,
      diodeVrMinV: bootDiodeVrMinV,
    },
    currentSense: external ? { external: true, shuntCount: 0, ports: ['J7', 'J8'] } : {
      shuntCount,
      shuntUnitMohm,
      rEffMohm: rShuntEffMohm,
      pMaxW: pShuntMaxW,
      pRatedW: pShuntRatedW,
      powerMargin: shuntPowerMargin,
      vSenseAtImaxMv,
      filterFcKHz: isenseFcKHz,
    },
    busCapacitor: {
      voltageRatedMinV: busCapVoltMinReqV,
      bulkUnitUF: external ? 470 : 330,
      bulkCount: 2,
      hfDecoupleNF: 100,
      hfVoltageV: 250,
    },
    snubber: {
      rOhm: rSnubOhm,
      cNf: cSnubNf,
      estLossW: pSnubW,
    },
    busIndicator: {
      rKohm: rBusLedKohm,
      estLossW: pBusLedResW,
    },
    protection: {
      inputTvsVrwmMinV: tvsVrwmMinV,
      inputTvsVcMaxV: tvsVcMaxAllowedV,
      clearance: { ...clearance, minClearanceMil: busClrMil },
    },
    thermal: {
      perFetLossW: Number(pTotalPerFetW.toFixed(2)),
      totalPowerStageLossW: Number((pTotalPerFetW * 2 + pShuntMaxW + pSnubW).toFixed(2)),
      ...thermal,
      tjBareTo220C,
      assumesExternalHeatsink: true,
      heatsinkInBom,
      heatsinkAssumption: {
        thetaJAEffCPerW: thetaJAWithHeatsink,
        rjcCPerW: 0.8,
        rcsCPerW: 0.5,
        rsaMaxCPerW: 2.2,
        airflow: `自然对流/轻风冷 (Ta=${taMaxC}°C)`,
        note: `裸 TO-220 估算结温 ${tjBareTo220C}°C（必烧），${thermal.tjEstC}°C 仅在加装 Rsa≤2.2°C/W 外置铝散热器 + Rcs≤0.5°C/W 绝缘导热垫条件下成立，须实测满载温升确认`,
      },
      recommendedThermalVias: Math.max(24, thermal.recommendedThermalVias),
    },
    currentSharing,
    pcbConstraints: {
      noAutoRouting: true,
      solidBottomGndPlane: true,
      hotLoopNets: ['VBUS', 'SW', 'Q2_S', 'PGND'],
      hvNets: [...(external ? ['OUT_SW','IN_RAW'] : []), 'VBUS', 'SW', 'Q2_S', 'PGND', 'SNUB_MID', 'BOOT_A'],
      switchNodeNet: 'SW',
      sensitiveNets: ['ISENSE', 'HIN_IC', 'LIN_IC'],
      minTraceWidthMil: {
        ...(external ? { OUT_SW: 60, IN_RAW: 60 } : {}),
        VBUS: Math.max(100, busTrace.widthMil),
        SW: Math.max(100, busTrace.widthMil),
        PGND: Math.max(100, busTrace.widthMil),
        Q2_S: Math.max(80, Math.round(busTrace.widthMil * 0.8)),
        HO_DRV: 20,
        LO_DRV: 20,
        Q1_G: 20,
        Q2_G: 20,
        VB: 20,
        VCC_12V: 20,
        GND: 24,
        HIN: 12,
        LIN: 12,
        ISENSE: 12,
      },
      minSwToFbClearanceMil: 40,
      maxCinToIcDistanceMil: 450,
      minClearanceMil: busClrMil,
      thermalVias: Math.max(24, thermal.recommendedThermalVias),
    },
    warnings,
  };
}

module.exports = { calcHalfBridge };
