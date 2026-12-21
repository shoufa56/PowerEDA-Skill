'use strict';

const fs = require('fs');
const path = require('path');
const { EdaClient } = require('../eda/client');
const { buildPowerPlacementPlan } = require('./placer');
const { buildPowerDrcRuleSpec, getApplyDrcRulesEdaCode } = require('./rules');
const { routePowerBoard } = require('./grid-router');

/**
 * End-to-end Custom Power PCB Placement, Native DRC Rule Programming & Clean 45° Routing Pipeline (NO autoRouting!).
 *
 * 1. Opens .eprj3 project & PCB1, imports changes from schematic (force: true).
 * 2. Clears any existing traces, vias, pours, mounting pads, silkscreen strings, and board outline (idempotent).
 * 3. Draws compact board outline on BOARD_OUTLINE (layer 11) and places every component on symmetric power rows.
 * 4. Runs LIVE AUTO-ORIENTATION verification against real LCSC footprint pads (flips any inverted 2-pin part!).
 * 5. Programs native JLCEDA Pro PCB_Drc Net Classes, Track Width rules, and Safe Spacing clearance rules.
 * 6. Runs our custom Power-Aware Clean 45° + Smoothed 2-Layer Router in Node.js (ZERO autoRouting!).
 * 7. Commits mounting holes, vias, tracks, Top-layer local power copper islands, solid Bottom GND plane,
 *    and clean silkscreen labels; rebuilds all copper regions.
 * 8. Runs live PCB_Drc.check (under the newly programmed strict rules!) + getRatlines and saves rich PCB report.
 */
async function routePowerPcb({
  manifest,
  eprj3Path,
  outDir,
  edaClient = null,
  headless = false,
  liveUi = false,
  keepOpen = false,
  open3d = false,
}) {
  const client = edaClient || new EdaClient();
  const targetEprj3 = eprj3Path || manifest.eprj3Path;
  const plan = buildPowerPlacementPlan(manifest.calc.topology, manifest.calc);
  const useHeadless = liveUi ? false : Boolean(headless);
  const stayOpen = Boolean(keepOpen || liveUi);

  return client.withSession(async (sid) => {
    const loaded = client.waitProjectLoaded(sid, 30000, manifest.projectId);

    // Step 1-4: Import schematic, clean old routing, draw ROUNDED outline, zoom live if UI visible, place components, AUTO-VERIFY orientations!
    const placeAndOrientCode = `
      const { pcbUuid, board, placements, liveUi } = __CLI__.args;
      const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
      if (!tabId || !(await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000))) {
        throw new Error('PCB document failed to load');
      }
      await eda.dmt_EditorControl.activateDocument(tabId);
      const imp = await eda.pcb_Document.importChanges(undefined, true);
      await new Promise(r => setTimeout(r, 1200));

      // Clear previous tracks, vias, pours, standalone mounting pads, silkscreen labels/lines, and old board outline (idempotent)
      const oldLines = await eda.pcb_PrimitiveLine.getAllPrimitiveId();
      if (oldLines && oldLines.length) await eda.pcb_PrimitiveLine.delete(oldLines);
      const oldVias = await eda.pcb_PrimitiveVia.getAllPrimitiveId();
      if (oldVias && oldVias.length) await eda.pcb_PrimitiveVia.delete(oldVias);
      const oldPours = await eda.pcb_PrimitivePour.getAllPrimitiveId();
      if (oldPours && oldPours.length) await eda.pcb_PrimitivePour.delete(oldPours);
      // Remove standalone mounting hole pads (MH1..MH4) from previous runs
      try {
        const oldPads = await eda.pcb_PrimitivePad.getAll();
        for (const pd of oldPads || []) {
          const pn = String(pd.getState_PadNumber ? pd.getState_PadNumber() : '');
          if (pn.startsWith('MH')) await eda.pcb_PrimitivePad.delete(pd.getState_PrimitiveId());
        }
      } catch {}
      // Remove previous PowerEDA silkscreen strings
      try {
        const oldStrs = await eda.pcb_PrimitiveString.getAll();
        for (const st of oldStrs || []) {
          const txt = String(st.getState_Text ? st.getState_Text() : '');
          if (txt.startsWith('PowerEDA') || txt.includes('>>>') || txt.includes('PRIMARY') || /^([+-]?\\d+(\\.\\d+)?V|\\+VIN|\\+VOUT|GND|AC_IN|AC_N)$/.test(txt)) {
            await eda.pcb_PrimitiveString.delete(st.getState_PrimitiveId());
          }
        }
      } catch {}
      const oldPolys = await eda.pcb_PrimitivePolyline.getAll();
      for (const pl of oldPolys || []) {
        const lyr = pl.getState_Layer();
        if (lyr === 11 || lyr === 3) {
          await eda.pcb_PrimitivePolyline.delete(pl.getState_PrimitiveId());
        }
      }

      // Draw Rounded Board Outline on layer 11 (BOARD_OUTLINE) using ['R', topLeftX, topLeftY, width, height, 0, cornerRadius]!
      const { x0, y0, width: w, height: h, cornerRadiusMil = 0 } = board;
      const outlinePoly = cornerRadiusMil > 0
        ? eda.pcb_MathPolygon.createPolygon(['R', x0, y0 + h, w, h, 0, cornerRadiusMil])
        : eda.pcb_MathPolygon.createPolygon([x0, y0, 'L', x0 + w, y0, x0 + w, y0 + h, x0, y0 + h, x0, y0]);
      await eda.pcb_PrimitivePolyline.create('', 11, outlinePoly, 10, false);
      if (liveUi) {
        try { await eda.dmt_EditorControl.zoomToAllPrimitives(tabId); } catch {}
        await new Promise(r => setTimeout(r, 350));
      }

      // Apply modular symmetric floorplan
      const comps = await eda.pcb_PrimitiveComponent.getAll();
      const compIdByRef = {};
      for (const c of comps) {
        const ref = c.getState_Designator();
        const cid = c.getState_PrimitiveId();
        compIdByRef[ref] = cid;
        const target = placements[ref];
        if (target) {
          await eda.pcb_PrimitiveComponent.modify(cid, {
            x: target.x,
            y: target.y,
            rotation: target.rotation || 0,
            layer: 1,
          });
        }
      }
      await new Promise(r => setTimeout(r, 500));

      // LIVE AUTO-ORIENTATION PASS: verify every component with semantic orient constraint against actual LCSC footprint pads!
      const autoRotated = [];
      for (const [ref, target] of Object.entries(placements)) {
        if (!target.orient || !compIdByRef[ref]) continue;
        const cid = compIdByRef[ref];
        const pins = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(cid)) || [];
        if (pins.length < 2) continue;

        const findByNet = (netName) => pins.find(p => p.getState_Net() === netName);
        let curRot = target.rotation || 0;
        let delta = 0;

        if (target.orient.topNet && target.orient.bottomNet) {
          const pTop = findByNet(target.orient.topNet);
          const pBot = findByNet(target.orient.bottomNet);
          if (pTop && pBot) {
            const dx = Math.abs(pTop.getState_X() - pBot.getState_X());
            const dy = Math.abs(pTop.getState_Y() - pBot.getState_Y());
            if (dx > dy + 5) {
              // Currently horizontal instead of vertical! Rotate +90° then re-check sign below
              curRot = (curRot + 90) % 360;
              await eda.pcb_PrimitiveComponent.modify(cid, { rotation: curRot });
              const pins2 = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(cid)) || [];
              const t2 = pins2.find(p => p.getState_Net() === target.orient.topNet);
              const b2 = pins2.find(p => p.getState_Net() === target.orient.bottomNet);
              if (t2 && b2 && t2.getState_Y() < b2.getState_Y()) {
                curRot = (curRot + 180) % 360;
                await eda.pcb_PrimitiveComponent.modify(cid, { rotation: curRot });
              }
              autoRotated.push({ ref, from: target.rotation || 0, to: curRot, reason: 'axis+polarity' });
            } else if (pTop.getState_Y() < pBot.getState_Y() - 1) {
              delta = 180;
            }
          }
        } else if (target.orient.leftNet && target.orient.rightNet) {
          const pL = findByNet(target.orient.leftNet);
          const pR = findByNet(target.orient.rightNet);
          if (pL && pR) {
            const dx = Math.abs(pL.getState_X() - pR.getState_X());
            const dy = Math.abs(pL.getState_Y() - pR.getState_Y());
            if (dy > dx + 5) {
              curRot = (curRot + 90) % 360;
              await eda.pcb_PrimitiveComponent.modify(cid, { rotation: curRot });
              const pins2 = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(cid)) || [];
              const l2 = pins2.find(p => p.getState_Net() === target.orient.leftNet);
              const r2 = pins2.find(p => p.getState_Net() === target.orient.rightNet);
              if (l2 && r2 && l2.getState_X() > r2.getState_X()) {
                curRot = (curRot + 180) % 360;
                await eda.pcb_PrimitiveComponent.modify(cid, { rotation: curRot });
              }
              autoRotated.push({ ref, from: target.rotation || 0, to: curRot, reason: 'axis+polarity' });
            } else if (pL.getState_X() > pR.getState_X() + 1) {
              delta = 180;
            }
          }
        }

        if (delta) {
          curRot = (curRot + delta) % 360;
          await eda.pcb_PrimitiveComponent.modify(cid, { rotation: curRot });
          autoRotated.push({ ref, from: target.rotation || 0, to: curRot, reason: 'polarity_flip' });
        }
      }
      if (autoRotated.length) await new Promise(r => setTimeout(r, 400));

      // Re-read final exact world pad coordinates, shapes, AND TRUE NATIVE COMPONENT BOUNDING BOXES!
      const refreshedComps = await eda.pcb_PrimitiveComponent.getAll();
      const pads = [];
      const compPos = {};
      const compBBoxes = {};
      for (const c of refreshedComps) {
        const ref = c.getState_Designator();
        const cid = c.getState_PrimitiveId();
        compPos[ref] = { x: c.getState_X(), y: c.getState_Y(), rot: c.getState_Rotation() };
        try {
          const bb = await eda.pcb_Primitive.getPrimitivesBBox([cid]);
          if (bb && Number.isFinite(bb.minX)) {
            compBBoxes[ref] = {
              minX: Number(bb.minX.toFixed(1)),
              minY: Number(bb.minY.toFixed(1)),
              maxX: Number(bb.maxX.toFixed(1)),
              maxY: Number(bb.maxY.toFixed(1)),
              widthMil: Number((bb.maxX - bb.minX).toFixed(1)),
              heightMil: Number((bb.maxY - bb.minY).toFixed(1)),
            };
          }
        } catch {}

        // Cleanly position every component's yellow silkscreen Designator upright (0 deg) outside its real BBox!
        try {
          const bb = compBBoxes[ref];
          const target = placements[ref] || {};
          if (bb) {
            const attrs = (await eda.pcb_PrimitiveAttribute.getAll(cid)) || [];
            for (const a of attrs) {
              const k = a.getState_Key ? a.getState_Key() : '';
              const v = a.getState_Value ? a.getState_Value() : '';
              if (k === 'Designator' || v === ref) {
                const aid = a.getState_PrimitiveId();
                const cx = (bb.minX + bb.maxX) / 2;
                const cy = (bb.minY + bb.maxY) / 2;
                const side = target.labelSide || 'top';
                let tx = cx, ty = bb.maxY + 42;
                if (side === 'top_high') { tx = cx; ty = bb.maxY + 85; }
                else if (side === 'bottom') { tx = cx; ty = bb.minY - 42; }
                else if (side === 'left') { tx = bb.minX - 44; ty = cy; }
                else if (side === 'right') { tx = bb.maxX + 44; ty = cy; }
                else if (side === 'right_clear') { tx = bb.maxX + 75; ty = cy; }
                await eda.pcb_PrimitiveAttribute.modify(aid, {
                  x: Number(tx.toFixed(1)),
                  y: Number(ty.toFixed(1)),
                  rotation: 0,
                  fontSize: 36,
                  lineWidth: 6,
                  alignMode: 5, // CENTER
                });
              }
            }
          }
        } catch {}

        const pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(cid);
        for (const p of pins || []) {
          pads.push({
            ref,
            num: p.getState_PadNumber(),
            net: p.getState_Net(),
            x: p.getState_X(),
            y: p.getState_Y(),
            compX: compPos[ref].x,
            compY: compPos[ref].y,
            layer: p.getState_Layer(),
            pad: p.getState_Pad(),
            rot: p.getState_Rotation ? p.getState_Rotation() : 0,
          });
        }
      }
      return { imp, placedCount: refreshedComps.length, autoRotated, compPos, compBBoxes, pads };
    `;

    const placed = client.invoke(sid, placeAndOrientCode, {
      pcbUuid: loaded.pcb.uuid,
      board: plan.board,
      placements: plan.placements,
      liveUi: Boolean(liveUi),
    }, 120000);

    // Step 5: Build standardized PowerEDA DRC Rule Spec from live nets + calc
    const presentNets = Array.from(new Set(placed.pads.map((p) => p.net).filter(Boolean)));
    const ruleSpec = buildPowerDrcRuleSpec(manifest.calc.topology, manifest.calc, presentNets);

    // Compute EMI keepout centers around inductor body from live positions
    const emiKeepouts = (plan.emiKeepoutCenters || [])
      .filter((k) => placed.compPos[k.ref])
      .map((k) => ({ x: placed.compPos[k.ref].x, y: placed.compPos[k.ref].y, radiusMil: k.radiusMil }));

    // Step 6: Run custom Power-Aware Clean 45° + Smoothed 2-Layer Router (ZERO autoRouting!)
    const routeRes = routePowerBoard({
      board: plan.board,
      pads: placed.pads,
      pcbConstraints: manifest.calc.pcbConstraints,
      ruleSpec,
      thermalViaZones: plan.thermalViaZones || [],
      emiKeepouts,
      mountingHoles: plan.mountingHoles || [],
      perimeterViaFence: plan.perimeterViaFence || null,
    });

    // Measure hot-loop component distance
    let hotLoopDistanceMil = null;
    if (plan.hotLoopRefs && plan.hotLoopRefs.length === 2) {
      const a = placed.compPos[plan.hotLoopRefs[0]];
      const b = placed.compPos[plan.hotLoopRefs[1]];
      if (a && b) hotLoopDistanceMil = Number(Math.hypot(a.x - b.x, a.y - b.y).toFixed(1));
    }

    // Step 7-8: Program native PCB_Drc rules, commit mounting holes, vias, tracks, Top power copper pours,
    //           solid Bottom GND plane, silkscreen labels, rebuild copper, check DRC & ratlines!
    const commitCode = `
      ${getApplyDrcRulesEdaCode()}
      const { pcbUuid, board, segments, vias, mountingHoles, topPours, bottomPourBounds, silkscreenLabels, silkscreenLines, ruleSpec, liveUi, open3d } = __CLI__.args;
      let createdLines = 0;
      let createdVias = 0;
      let createdMountingHoles = 0;
      let createdTopPours = 0;
      const errors = [];

      // 1. Program native JLCEDA Pro Net Classes, Track Width & Safe Spacing rules FIRST!
      const drcRulesApplied = await applyPowerDrcRules(ruleSpec);

      // 2. Create 4 symmetric corner M3 NPTH mounting holes (non-plated mechanical drill, zero copper ring DRC!)
      for (const mh of mountingHoles || []) {
        try {
          await eda.pcb_PrimitivePad.create(
            12, mh.id, mh.x, mh.y, 0,
            ['ELLIPSE', mh.drillMil, mh.drillMil],
            '',
            ['ROUND', mh.drillMil],
            0, 0, 0,
            false, // non-plated mounting hole (NPTH)
            0
          );
          createdMountingHoles++;
        } catch (e) {
          errors.push({ type: 'mounting_hole', id: mh.id, err: e.message });
        }
      }

      // 3. Create VIAs FIRST so tracks register into the live connectivity graph immediately
      for (const v of vias) {
        try {
          await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.drill, v.dia);
          createdVias++;
        } catch (e) {
          errors.push({ type: 'via', net: v.net, err: e.message });
        }
      }

      // 4. Create clean standardized tracks
      for (const s of segments) {
        if (Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 0.5) continue;
        try {
          await eda.pcb_PrimitiveLine.create(s.net, s.layer, s.x1, s.y1, s.x2, s.y2, s.width, false);
          createdLines++;
        } catch (e) {
          errors.push({ type: 'line', net: s.net, err: e.message });
        }
      }

      // 5. Create TI-EVM Priority-Ordered Top-Layer Copper Islands (SW/VIN/VOUT + Top GND pour!)
      for (let i = 0; i < (topPours || []).length; i++) {
        const tp = topPours[i];
        try {
          const poly = eda.pcb_MathPolygon.createPolygon([tp.x0, tp.y0, 'L', tp.x1, tp.y0, tp.x1, tp.y1, tp.x0, tp.y1, tp.x0, tp.y0]);
          const prio = tp.priority != null ? tp.priority : (i + 1);
          await eda.pcb_PrimitivePour.create(tp.net, 1, poly, 'solid', false, tp.label, prio, 10, false);
          createdTopPours++;
        } catch (e) {
          errors.push({ type: 'top_pour', label: tp.label, err: e.message });
        }
      }

      // 6. Create Solid Bottom Layer (layer 2) GND Reference Plane Pour (respecting AC safety bounds when set!)
      const inset = 25;
      const px0 = bottomPourBounds ? bottomPourBounds.x0 : (board.x0 + inset);
      const py0 = bottomPourBounds ? bottomPourBounds.y0 : (board.y0 + inset);
      const px1 = bottomPourBounds ? bottomPourBounds.x1 : (board.x0 + board.width - inset);
      const py1 = bottomPourBounds ? bottomPourBounds.y1 : (board.y0 + board.height - inset);
      const gndPoly = eda.pcb_MathPolygon.createPolygon([px0, py0, 'L', px1, py0, px1, py1, px0, py1, px0, py0]);
      const pour = await eda.pcb_PrimitivePour.create('GND', 2, gndPoly, 'solid', false, 'GND_SOLID_BOTTOM', 0, 10, false);

      // 7. Add crisp Top Silkscreen nameplate labels & decorative divider lines (layer 3 = TOP_SILKSCREEN)
      for (const sl of silkscreenLabels || []) {
        try {
          await eda.pcb_PrimitiveString.create(3, sl.x, sl.y, sl.text, '', sl.size || 36, 6, 5, 0, false, 0, false, false);
        } catch {}
      }
      for (const ln of silkscreenLines || []) {
        try {
          const sPoly = eda.pcb_MathPolygon.createPolygon([ln.x1, ln.y1, 'L', ln.x2, ln.y2]);
          await eda.pcb_PrimitivePolyline.create('', 3, sPoly, ln.width || 6, false);
        } catch {}
      }

      // 8. Select Top Layer cleanly, rebuild all copper pours, save, compute ratlines & run native PCB_Drc check!
      try { await eda.pcb_Layer.selectLayer(1); } catch {}
      const poured = await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
      await eda.pcb_Document.save();
      try { await eda.pcb_Document.startCalculatingRatline(); } catch {}
      await new Promise(r => setTimeout(r, 1500));

      const ratlines = await eda.pcb_Document.getRatlines();
      const drc = await eda.pcb_Drc.check(true, false, true);
      await eda.pcb_Document.save();

      if (liveUi) {
        try { await eda.dmt_EditorControl.zoomToAllPrimitives(); } catch {}
        if (open3d) {
          try { await eda.dmt_EditorControl.openPcb3DPreview(); } catch {}
        }
      }

      return {
        drcRulesApplied,
        createdLines,
        createdVias,
        createdMountingHoles,
        createdTopPours,
        pourId: pour ? pour.getState_PrimitiveId() : null,
        pouredRegionCount: Array.isArray(poured) ? poured.length : 0,
        commitErrors: errors,
        ratlinesTotal: ratlines ? (ratlines.total ?? (ratlines.items || []).length) : 0,
        ratlinesSample: (ratlines && ratlines.items ? ratlines.items : []).slice(0, 10),
        drcCount: Array.isArray(drc) ? drc.length : -1,
        drcSummary: Array.isArray(drc) ? drc.map(g => ({ title: g.title, count: g.count, subs: (g.list || []).map(s => s.title) })) : drc,
        drcSample: Array.isArray(drc) ? drc.slice(0, 10) : drc,
      };
    `;

    const commit = client.invoke(sid, commitCode, {
      pcbUuid: loaded.pcb.uuid,
      board: plan.board,
      segments: routeRes.segments,
      vias: routeRes.vias,
      mountingHoles: plan.mountingHoles || [],
      topPours: plan.topPours || [],
      bottomPourBounds: plan.bottomPourBounds || null,
      silkscreenLabels: plan.silkscreenLabels || [],
      silkscreenLines: plan.silkscreenLines || [],
      ruleSpec,
      liveUi: Boolean(liveUi),
      open3d: Boolean(open3d),
    }, 180000);

    // Measure TRUE physical component body-to-body clearances (DFM hand-soldering collision gate!)
    const bboxEntries = Object.entries(placed.compBBoxes || {});
    const bodyCollisions = [];
    const tightBodyPairs = [];
    let minComponentGapMil = null;
    for (let i = 0; i < bboxEntries.length; i++) {
      for (let j = i + 1; j < bboxEntries.length; j++) {
        const [refA, a] = bboxEntries[i];
        const [refB, b] = bboxEntries[j];
        const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
        const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
        let gap;
        if (dx === 0 && dy === 0) {
          const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
          const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
          gap = -Number(Math.min(ox, oy).toFixed(1));
          bodyCollisions.push({ a: refA, b: refB, overlapMil: -gap });
        } else {
          gap = Number(Math.hypot(dx, dy).toFixed(1));
          if (gap < 40) tightBodyPairs.push({ a: refA, b: refB, gapMil: gap });
        }
        if (minComponentGapMil == null || gap < minComponentGapMil) minComponentGapMil = gap;
      }
    }
    const bodyClearanceVerification = {
      checkedComponents: bboxEntries.length,
      collisionCount: bodyCollisions.length,
      minComponentGapMil,
      bodyCollisions,
      tightBodyPairs,
    };

    const pcbReport = {
      routedAt: new Date().toISOString(),
      routingEngine: 'PowerEDA Custom Power-Aware Clean 45° + Smoothed 2-Layer Router (autoRouting DISABLED)',
      projectName: manifest.projectName,
      eprj3Path: targetEprj3,
      topology: manifest.calc.topology,
      boardOutlineMil: plan.board,
      mountingHoles: plan.mountingHoles || [],
      topPours: plan.topPours || [],
      placedComponentCount: placed.placedCount,
      autoRotatedComponents: placed.autoRotated || [],
      compPositions: placed.compPos,
      compBBoxes: placed.compBBoxes || {},
      bodyClearanceVerification,
      pads: placed.pads,
      drcRuleSpec: ruleSpec,
      routingMetrics: {
        ...routeRes.metrics,
        hotLoopRefs: plan.hotLoopRefs,
        hotLoopDistanceMil,
        bodyClearanceVerification,
        failedConnections: routeRes.failedConnections,
      },
      edaVerification: commit,
    };

    const targetOutDir = outDir || path.dirname(manifest.manifestPath || '.');
    fs.mkdirSync(targetOutDir, { recursive: true });
    const pcbReportPath = path.join(targetOutDir, `${manifest.projectName}_pcb_report.json`);
    fs.writeFileSync(pcbReportPath, JSON.stringify(pcbReport, null, 2), 'utf8');
    pcbReport.pcbReportPath = pcbReportPath;
    return pcbReport;
  }, { projectPath: targetEprj3, headless: useHeadless, keepOpen: stayOpen });
}

module.exports = { routePowerPcb };
