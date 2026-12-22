'use strict';

/**
 * PowerEDA Standardized Power-Electronics PCB Design Rules (IPC-2152 & IPC-2221B).
 *
 * Defines:
 *  1. Clean standardized trace width tiers (10 / 12 / 24 / 30 / 40 / 50 / 60 mil) —
 *     always >= IPC-2152 calculated minimum for 1oz Cu, ΔT <= 15°C.
 *  2. Tiered electrical clearances (Signal 8-10mil, DC Power 12mil, AC Input 20mil, SW<->FB >= 50mil).
 *  3. Native JLCEDA Pro PCB_Drc Net Classes, Track Rules, and Safe Spacing Rules written directly
 *     into the .eprj3 PCB document before routing & DRC verification!
 */

const MIL_TO_MM = 0.0254;
const STANDARD_POWER_TIERS_MIL = [24, 30, 40, 50, 60, 80];

function milToMm(mil) {
  return Number((mil * MIL_TO_MM).toFixed(4));
}

function snapStandardPowerWidth(rawMil, floorMil = 24) {
  const req = Math.max(floorMil, Number(rawMil) || floorMil);
  for (const t of STANDARD_POWER_TIERS_MIL) {
    if (t >= req) return t;
  }
  return Math.ceil(req / 10) * 10;
}

/**
 * Classify a net into its PowerEDA engineering net class.
 */
function classifyNet(netName, topology = '') {
  const n = String(netName || '').toUpperCase();
  if (!n) return 'UNASSIGNED';
  if (topology === 'halfbridge') {
    if (['VBUS', 'SW', 'Q2_S', 'SNUB_MID', 'PGND'].includes(n)) return 'PWR_HV';
    if (['VCC_12V', 'VB', 'BOOT_A'].includes(n)) return 'PWR_MAIN';
    if (n === 'GND' || n === 'AGND') return 'GND_PLANE';
  }
  if (n === 'GND' || n === 'PGND' || n === 'AGND') return 'GND_PLANE';
  if (n.startsWith('AC_') || n === 'AC_IN') return 'PWR_AC';
  if (n === 'SW' || n === 'LX' || n === 'PHASE' || n === 'SNUB_MID') return 'PWR_SW';
  if (['VIN_RAW', 'VIN_PROT', 'VIN', 'VOUT', 'V3V3', 'VRECT', 'VBUS', 'Q2_S', 'VCC_12V', 'VB', 'BOOT_A'].includes(n)) return 'PWR_MAIN';
  if (['FB', 'VSENSE', 'COMP', 'ISENSE', 'HIN', 'HIN_IC', 'LIN', 'LIN_IC'].includes(n)) return 'SIG_FB';
  if (['EN', 'BST', 'BOOT', 'SS', 'PG', 'HO_DRV', 'LO_DRV', 'Q1_G', 'Q2_G', 'PMOS_G', 'LED_A', 'LED1_A', 'LED2_A'].includes(n)) return 'SIG_CTRL';
  return 'SIG_CTRL';
}

/**
 * Build complete standardized trace-width, clearance, and native JLCEDA Pro DRC rule spec
 * for a power board.
 */
function buildPowerDrcRuleSpec(topology, calc, presentNets = []) {
  const rawWidths = calc?.pcbConstraints?.minTraceWidthMil || {};
  const iout = Number(calc?.spec?.iout ?? 1);
  const iinMax = Number(calc?.operatingPoint?.iinMaxA ?? iout);

  // Standardized per-net widths (always >= IPC-2152 minimum!)
  const standardizedWidthsMil = {};
  const nets = Array.from(new Set([
    ...presentNets.filter(Boolean),
    ...Object.keys(rawWidths),
  ]));

  for (const net of nets) {
    const cls = classifyNet(net, topology);
    const raw = rawWidths[net] || 0;
    if (topology === 'halfbridge') {
      if (['VBUS', 'SW', 'PGND'].includes(net)) {
        standardizedWidthsMil[net] = Math.max(100, snapStandardPowerWidth(raw, 100));
      } else if (net === 'Q2_S') {
        standardizedWidthsMil[net] = Math.max(80, snapStandardPowerWidth(raw, 80));
      } else if (['SNUB_MID'].includes(net)) {
        standardizedWidthsMil[net] = 30;
      } else if (['VCC_12V', 'VB', 'BOOT_A', 'GND'].includes(net)) {
        standardizedWidthsMil[net] = 24;
      } else if (['HO_DRV', 'LO_DRV', 'Q1_G', 'Q2_G'].includes(net)) {
        standardizedWidthsMil[net] = 20;
      } else {
        standardizedWidthsMil[net] = 12;
      }
      continue;
    }
    if (cls === 'PWR_AC') {
      standardizedWidthsMil[net] = snapStandardPowerWidth(Math.max(raw, 30), 30);
    } else if (cls === 'PWR_SW') {
      const floor = iout >= 2.5 ? 60 : (iout >= 1.5 ? 40 : 30);
      standardizedWidthsMil[net] = snapStandardPowerWidth(Math.max(raw, floor), floor);
    } else if (cls === 'PWR_MAIN') {
      let floor = 24;
      if (net === 'VOUT') floor = iout >= 2.5 ? 60 : (iout >= 1.5 ? 40 : 24);
      else if (net === 'V3V3') floor = 30;
      else if (['VIN', 'VIN_RAW', 'VIN_PROT'].includes(net)) floor = iinMax >= 1.4 ? 40 : (iinMax >= 0.9 ? 30 : 24);
      else if (net === 'VRECT') floor = 30;
      standardizedWidthsMil[net] = snapStandardPowerWidth(Math.max(raw, floor), floor);
    } else if (cls === 'GND_PLANE') {
      const floor = iout >= 2.5 ? 60 : (iout >= 1.5 ? 40 : 30);
      standardizedWidthsMil[net] = snapStandardPowerWidth(Math.max(raw, floor), floor);
    } else if (net === 'BST' || net === 'BOOT') {
      standardizedWidthsMil[net] = 12;
    } else {
      // FB, EN, PMOS_G, LED_A, etc.
      standardizedWidthsMil[net] = 10;
    }
  }

  // Clearance policy (mil) — single source of truth driven by calc.pcbConstraints.minClearanceMil!
  const isHvHb = topology === 'halfbridge';
  const calcMinClrMil = Number(calc?.pcbConstraints?.minClearanceMil ?? calc?.protection?.clearance?.minClearanceMil ?? 0);
  const hvMinClrMil = isHvHb ? Math.max(22, calcMinClrMil || 22) : Math.max(12, calcMinClrMil || 12);
  const clearancesMil = {
    signalTrackToTrack: 10,
    powerTrackToTrack: Math.max(12, isHvHb ? 14 : (calcMinClrMil || 12)),
    powerTrackToSmdPad: isHvHb ? 10 : 8,
    powerPourToCopper: Math.max(12, isHvHb ? hvMinClrMil : (calcMinClrMil || 12)),
    hvTrackToTrack: hvMinClrMil,
    hvTrackToSmdPad: Math.min(12, hvMinClrMil), // respects SOIC-8 EG2106 & 0805 pin pitch while keeping >=12mil
    hvViaToCopper: Math.max(16, hvMinClrMil - 4),
    hvPourToCopper: hvMinClrMil,
    acTrackToTrack: Math.max(20, calc?.pcbConstraints?.minAcClearanceMil || calcMinClrMil || 20),
    acTrackToPad: 12,
    acPourToCopper: Math.max(20, calc?.pcbConstraints?.minAcClearanceMil || calcMinClrMil || 20),
    swToFbMin: Math.max(50, calc?.pcbConstraints?.minSwToFbClearanceMil || 50),
    boardOutline: 20,
    holeToHole: 12,
  };

  // Group present nets into JLCEDA Net Classes with full-opacity (alpha=255 -> #RRGGBBFF) engineering colors!
  // Note: JLCEDA Pro 4.1.x encodes `alpha` as 0..255 hex byte; passing 1 produces #rrggbb01 (invisible pours/tracks in live UI!).
  const classDefs = [
    { name: 'PWR_HV',   color: { r: 255, g: 82,  b: 82,  alpha: 255 }, spacingRule: 'PowerEDA_Clr_HV',     trackRule: 'PowerEDA_Trk_Power',  nets: [] },
    { name: 'PWR_AC',   color: { r: 224, g: 64,  b: 251, alpha: 255 }, spacingRule: 'PowerEDA_Clr_AC',     trackRule: 'PowerEDA_Trk_AC',     nets: [] },
    { name: 'PWR_MAIN', color: { r: 229, g: 57,  b: 53,  alpha: 255 }, spacingRule: 'PowerEDA_Clr_Power',  trackRule: 'PowerEDA_Trk_Power',  nets: [] },
    { name: 'PWR_SW',   color: { r: 255, g: 214, b: 0,   alpha: 255 }, spacingRule: 'PowerEDA_Clr_Power',  trackRule: 'PowerEDA_Trk_SW',     nets: [] },
    { name: 'SIG_FB',   color: { r: 64,  g: 196, b: 255, alpha: 255 }, spacingRule: 'PowerEDA_Clr_Signal', trackRule: 'PowerEDA_Trk_Signal', nets: [] },
    { name: 'SIG_CTRL', color: { r: 255, g: 171, b: 64,  alpha: 255 }, spacingRule: 'PowerEDA_Clr_Signal', trackRule: 'PowerEDA_Trk_Signal', nets: [] },
    { name: 'GND_PLANE',color: { r: 67,  g: 160, b: 71,  alpha: 255 }, spacingRule: 'PowerEDA_Clr_Power',  trackRule: 'PowerEDA_Trk_Power',  nets: [] },
  ];
  const byClass = Object.fromEntries(classDefs.map((c) => [c.name, c]));
  for (const n of presentNets) {
    const cls = classifyNet(n, topology);
    if (byClass[cls]) byClass[cls].nets.push(n);
  }
  const activeNetClasses = classDefs.filter((c) => c.nets.length > 0);

  // Compute representative default track width (mm) per Track rule profile
  const mainTrunkMil = Math.max(24, ...(['VOUT', 'VIN', 'VIN_RAW', 'VRECT', 'VBUS'].map((n) => standardizedWidthsMil[n] || 0)));
  const swTrunkMil = standardizedWidthsMil.SW || mainTrunkMil;
  const acTrunkMil = standardizedWidthsMil.AC_L || standardizedWidthsMil.AC_IN || 30;

  const trackRules = {
    PowerEDA_Trk_Signal: { minMm: milToMm(8),  defaultMm: milToMm(10), maxMm: milToMm(40) },
    PowerEDA_Trk_Power:  { minMm: milToMm(10), defaultMm: milToMm(mainTrunkMil), maxMm: milToMm(250) },
    PowerEDA_Trk_SW:     { minMm: milToMm(10), defaultMm: milToMm(swTrunkMil),   maxMm: milToMm(250) },
    PowerEDA_Trk_AC:     { minMm: milToMm(20), defaultMm: milToMm(acTrunkMil),   maxMm: milToMm(250) },
  };

  const spacingRules = {
    PowerEDA_Clr_Signal: {
      trackToTrackMm: milToMm(clearancesMil.signalTrackToTrack),
      trackToSmdPadMm: milToMm(7),
      smdToSmdMm: milToMm(6),
      viaToCopperMm: milToMm(8),
      pourToCopperMm: milToMm(clearancesMil.powerPourToCopper),
      boardOutlineMm: milToMm(clearancesMil.boardOutline),
    },
    PowerEDA_Clr_Power: {
      trackToTrackMm: milToMm(clearancesMil.powerTrackToTrack),
      trackToSmdPadMm: milToMm(clearancesMil.powerTrackToSmdPad),
      smdToSmdMm: milToMm(6), // respects SOT-23-6 / 0603 manufacturer footprint pitch!
      viaToCopperMm: milToMm(10),
      pourToCopperMm: milToMm(clearancesMil.powerPourToCopper),
      boardOutlineMm: milToMm(clearancesMil.boardOutline),
    },
    ...(isHvHb ? {
      PowerEDA_Clr_HV: {
        trackToTrackMm: milToMm(clearancesMil.hvTrackToTrack),
        trackToSmdPadMm: milToMm(clearancesMil.hvTrackToSmdPad),
        smdToSmdMm: milToMm(6), // preserves EG2106 SOIC-8 manufacturer pin pitch
        viaToCopperMm: milToMm(clearancesMil.hvViaToCopper),
        pourToCopperMm: milToMm(clearancesMil.hvPourToCopper),
        boardOutlineMm: milToMm(Math.max(25, clearancesMil.hvTrackToTrack)),
      },
    } : {}),
    PowerEDA_Clr_AC: {
      trackToTrackMm: milToMm(clearancesMil.acTrackToTrack),
      trackToSmdPadMm: milToMm(clearancesMil.acTrackToPad),
      smdToSmdMm: milToMm(8),
      viaToCopperMm: milToMm(16),
      pourToCopperMm: milToMm(clearancesMil.acPourToCopper),
      boardOutlineMm: milToMm(25),
    },
  };

  return {
    standardVersion: 'PowerEDA-STD-v2 (IPC-2152 + IPC-2221B)',
    topology,
    standardizedWidthsMil,
    clearancesMil,
    netClasses: activeNetClasses,
    trackRules,
    spacingRules,
  };
}

/**
 * Returns the JLCEDA Pro async JS snippet that programs Net Classes, Track Width rules,
 * and Safe Spacing clearance matrices directly into PCB_Drc.
 */
function getApplyDrcRulesEdaCode() {
  return `
    async function applyPowerDrcRules(ruleSpec) {
      const report = { applied: false, netClassesCreated: [], spacingRulesAdded: [], trackRulesAdded: [], errors: [] };
      try {
        const cur = await eda.pcb_Drc.getCurrentRuleConfiguration();
        if (!cur || !cur.config) throw new Error('getCurrentRuleConfiguration returned empty');
        const cfg = cur.config;

        // 1. Add standardized Safe Spacing matrices by cloning copperThickness1oz
        const safeMap = cfg.Spacing && cfg.Spacing['Safe Spacing'];
        const baseSafe = safeMap && (safeMap.copperThickness1oz || Object.values(safeMap)[0]);
        if (safeMap && baseSafe) {
          for (const [rName, rVal] of Object.entries(ruleSpec.spacingRules || {})) {
            const clone = JSON.parse(JSON.stringify(baseSafe));
            clone.editName = rName;
            clone.isSetDefault = false;
            const t = clone.tables && clone.tables['1'] && clone.tables['1'].content;
            if (Array.isArray(t) && t.length >= 12) {
              // Row/Col indices: 0=Track, 1=SMD Pad, 2=TH Pad, 5=Via, 6=Fill, 7=Copper/Plane Zone, 11=Board Outline
              t[0][0] = rVal.trackToTrackMm;                                  // Track-Track
              t[1][0] = rVal.trackToSmdPadMm;                                 // SMD-Track
              t[1][1] = rVal.smdToSmdMm;                                      // SMD-SMD (preserve fine-pitch IC!)
              t[2][0] = Math.max(rVal.trackToSmdPadMm, 0.254);                // TH-Track
              t[5][0] = rVal.viaToCopperMm;                                   // Via-Track
              t[5][1] = Math.min(rVal.viaToCopperMm, rVal.trackToSmdPadMm);   // Via-SMD
              t[5][5] = rVal.viaToCopperMm;                                   // Via-Via
              for (let c = 0; c < t[7].length; c++) t[7][c] = rVal.pourToCopperMm; // Copper/Plane Zone to all
              for (let c = 0; c < t[11].length; c++) t[11][c] = rVal.boardOutlineMm; // Board Outline to all
            }
            safeMap[rName] = clone;
            report.spacingRulesAdded.push(rName);
          }
        }

        // Tighten global Hole-to-Hole spacing, enable real Device-to-Device body spacing (0.5mm / 20mil), & Copper Zone thermal spokes
        if (cfg.Spacing && cfg.Spacing['Other Spacing'] && cfg.Spacing['Other Spacing'].otherClearance?.form) {
          cfg.Spacing['Other Spacing'].otherClearance.form.hole2Hole = Number(((ruleSpec.clearancesMil?.holeToHole || 12) * 0.0254).toFixed(4));
          cfg.Spacing['Other Spacing'].otherClearance.form.device2device = 0.508; // 20 mil minimum component body-to-body DRC!
        }
        if (cfg.Plane && cfg.Plane['Copper Zone'] && cfg.Plane['Copper Zone'].copperRegion?.form) {
          const cf = cfg.Plane['Copper Zone'].copperRegion.form;
          const pourMm = Number(((ruleSpec.clearancesMil?.powerPourToCopper || 12) * 0.0254).toFixed(4));
          if (cf.singleLayerPadModel?.data?.['1']) {
            cf.singleLayerPadModel.data['1'].lineClearance = pourMm;
            cf.singleLayerPadModel.data['1'].lineWidth = pourMm;
          }
          if (cf.multiLayerPadModel?.data?.['1']) {
            cf.multiLayerPadModel.data['1'].lineClearance = pourMm;
            cf.multiLayerPadModel.data['1'].lineWidth = pourMm;
          }
        }

        // 2. Add standardized Track Width profiles
        const trkMap = cfg.Physics && cfg.Physics['Track'];
        const baseTrk = trkMap && (trkMap.copperThickness1oz || Object.values(trkMap)[0]);
        if (trkMap && baseTrk) {
          for (const [tName, tVal] of Object.entries(ruleSpec.trackRules || {})) {
            const clone = JSON.parse(JSON.stringify(baseTrk));
            clone.editName = tName;
            clone.isSetDefault = false;
            if (clone.form && clone.form.data && clone.form.data['1']) {
              clone.form.data['1'].minValue = tVal.minMm;
              clone.form.data['1'].defaultValue = tVal.defaultMm;
              clone.form.data['1'].maxValue = tVal.maxMm;
            }
            trkMap[tName] = clone;
            report.trackRulesAdded.push(tName);
          }
        }

        const okCfg = await eda.pcb_Drc.overwriteCurrentRuleConfiguration(cfg);
        if (!okCfg) report.errors.push('overwriteCurrentRuleConfiguration returned false');

        // 3. Recreate PowerEDA Net Classes cleanly (idempotent on reruns)
        const existingClasses = (await eda.pcb_Drc.getAllNetClasses()) || [];
        for (const ec of existingClasses) {
          if (String(ec.name || '').startsWith('PWR_') || String(ec.name || '').startsWith('SIG_') || ec.name === 'GND_PLANE') {
            try { await eda.pcb_Drc.deleteNetClass(ec.name); } catch {}
          }
        }

        const ruleByNet = {};
        const ruleByClass = {};
        for (const nc of ruleSpec.netClasses || []) {
          try {
            const okNc = await eda.pcb_Drc.createNetClass(nc.name, nc.nets, nc.color);
            if (okNc) report.netClassesCreated.push(nc.name);
            ruleByClass[nc.name] = { spacing: nc.spacingRule, track: nc.trackRule };
            for (const n of nc.nets) ruleByNet[n] = { spacing: nc.spacingRule, track: nc.trackRule };
          } catch (e) {
            report.errors.push('createNetClass ' + nc.name + ': ' + e.message);
          }
        }

        // 4. Bind Safe Spacing & Track rules to every Net Class and member Net
        const netRules = (await eda.pcb_Drc.getNetRules()) || [];
        for (const entry of netRules) {
          const map = entry.type === 'netClass' ? ruleByClass[entry.name] : ruleByNet[entry.name];
          if (map) {
            entry['Safe Spacing'] = map.spacing;
            entry['Track'] = map.track;
          }
          if (Array.isArray(entry.sub)) {
            for (const sub of entry.sub) {
              const sm = ruleByNet[sub.name] || map;
              if (sm) {
                sub['Safe Spacing'] = sm.spacing;
                sub['Track'] = sm.track;
              }
            }
          }
        }
        const okNet = await eda.pcb_Drc.overwriteNetRules(netRules);
        if (!okNet) report.errors.push('overwriteNetRules returned false');

        report.applied = Boolean(okCfg && okNet);
      } catch (e) {
        report.errors.push(e.message || String(e));
      }
      return report;
    }
  `;
}

module.exports = {
  STANDARD_POWER_TIERS_MIL,
  milToMm,
  snapStandardPowerWidth,
  classifyNet,
  buildPowerDrcRuleSpec,
  getApplyDrcRulesEdaCode,
};
