'use strict';

const fs = require('fs');
const path = require('path');
const { EdaClient } = require('../eda/client');
const { buildPowerPlacementPlan } = require('./placer');
const { routePowerBoard } = require('./grid-router');

/**
 * End-to-end Custom Power PCB Placement & Routing Pipeline (NO autoRouting!).
 * 1. Opens .eprj3 project & PCB1, imports changes from schematic (force: true).
 * 2. Clears any existing traces/vias/pours/outlines so reruns are idempotent.
 * 3. Draws exact board outline on BOARD_OUTLINE (layer 11) and places every component
 *    according to modular power-electronics floorplanning rules.
 * 4. Queries exact live pad coordinates, dimensions, and layers of every placed component.
 * 5. Runs our custom Power-Aware 2-Layer Grid A* Router (wide IPC-2152 power traces,
 *    EMI SW-to-FB separation, fine-pitch neck-down, GND stitching + thermal via arrays).
 * 6. Commits tracks, vias, and solid Bottom GND reference plane pour, rebuilds copper regions.
 * 7. Runs live PCB_Drc.check + getRatlines and saves quantitative PCB report.
 */
async function routePowerPcb({ manifest, eprj3Path, outDir, edaClient = null, headless = false }) {
  const client = edaClient || new EdaClient();
  const targetEprj3 = eprj3Path || manifest.eprj3Path;
  const plan = buildPowerPlacementPlan(manifest.calc.topology, manifest.calc);

  return client.withSession(async (sid) => {
    // Wait for project tree to finish loading (with fallback to openProject by UUID)
    const loaded = client.waitProjectLoaded(sid, 30000, manifest.projectId);

    // Step 1-3: Open PCB, import schematic, clean old routing, draw outline, place components, dump exact pads
    const placeAndReadCode = `
      const { pcbUuid, board, placements } = __CLI__.args;
      const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
      if (!tabId || !(await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000))) {
        throw new Error('PCB document failed to load');
      }
      await eda.dmt_EditorControl.activateDocument(tabId);
      const imp = await eda.pcb_Document.importChanges(undefined, true);
      await new Promise(r => setTimeout(r, 1200));

      // Clear previous tracks, vias, pours, and old board outline (idempotent)
      const oldLines = await eda.pcb_PrimitiveLine.getAllPrimitiveId();
      if (oldLines && oldLines.length) await eda.pcb_PrimitiveLine.delete(oldLines);
      const oldVias = await eda.pcb_PrimitiveVia.getAllPrimitiveId();
      if (oldVias && oldVias.length) await eda.pcb_PrimitiveVia.delete(oldVias);
      const oldPours = await eda.pcb_PrimitivePour.getAllPrimitiveId();
      if (oldPours && oldPours.length) await eda.pcb_PrimitivePour.delete(oldPours);
      const oldPolys = await eda.pcb_PrimitivePolyline.getAll();
      for (const pl of oldPolys || []) {
        if (pl.getState_Layer() === 11) {
          await eda.pcb_PrimitivePolyline.delete(pl.getState_PrimitiveId());
        }
      }

      // Draw Board Outline on layer 11 (EPCB_LayerId.BOARD_OUTLINE)
      const { x0, y0, width: w, height: h } = board;
      const outlinePoly = eda.pcb_MathPolygon.createPolygon([x0, y0, 'L', x0 + w, y0, x0 + w, y0 + h, x0, y0 + h, x0, y0]);
      await eda.pcb_PrimitivePolyline.create('', 11, outlinePoly, 10, false);

      // Apply power-aware modular floorplan
      const comps = await eda.pcb_PrimitiveComponent.getAll();
      const placedSummary = [];
      for (const c of comps) {
        const ref = c.getState_Designator();
        const cid = c.getState_PrimitiveId();
        const target = placements[ref];
        if (target) {
          await eda.pcb_PrimitiveComponent.modify(cid, {
            x: target.x,
            y: target.y,
            rotation: target.rotation || 0,
            layer: 1,
          });
          placedSummary.push({ ref, id: cid, x: target.x, y: target.y, rot: target.rotation || 0 });
        }
      }
      await new Promise(r => setTimeout(r, 600));

      // Re-read exact world pad coordinates & shapes after placement
      const refreshedComps = await eda.pcb_PrimitiveComponent.getAll();
      const pads = [];
      const compPos = {};
      for (const c of refreshedComps) {
        const ref = c.getState_Designator();
        const cid = c.getState_PrimitiveId();
        compPos[ref] = { x: c.getState_X(), y: c.getState_Y(), rot: c.getState_Rotation() };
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
      return { imp, placedCount: placedSummary.length, compPos, pads };
    `;

    const placed = client.invoke(sid, placeAndReadCode, {
      pcbUuid: loaded.pcb.uuid,
      board: plan.board,
      placements: plan.placements,
    }, 120000);

    // Compute EMI keepout centers around inductor body from live positions
    const emiKeepouts = (plan.emiKeepoutCenters || [])
      .filter((k) => placed.compPos[k.ref])
      .map((k) => ({ x: placed.compPos[k.ref].x, y: placed.compPos[k.ref].y, radiusMil: k.radiusMil }));

    // Step 4: Run our custom Power-Aware 2-Layer Grid A* Router in Node.js (ZERO autoRouting!)
    const routeRes = routePowerBoard({
      board: plan.board,
      pads: placed.pads,
      pcbConstraints: manifest.calc.pcbConstraints,
      thermalViaZones: plan.thermalViaZones || [],
      emiKeepouts,
    });

    // Measure hot-loop component distance (e.g., C2 <-> U1 for Buck, D1 <-> C3 for Boost)
    let hotLoopDistanceMil = null;
    if (plan.hotLoopRefs && plan.hotLoopRefs.length === 2) {
      const a = placed.compPos[plan.hotLoopRefs[0]];
      const b = placed.compPos[plan.hotLoopRefs[1]];
      if (a && b) hotLoopDistanceMil = Number(Math.hypot(a.x - b.x, a.y - b.y).toFixed(1));
    }

    // Step 5-6: Commit custom tracks, vias, solid Bottom GND copper pour, rebuild copper, check DRC & ratlines!
    const commitCode = `
      const { board, segments, vias } = __CLI__.args;
      let createdLines = 0;
      let createdVias = 0;
      const errors = [];

      // Create VIAs FIRST so lines connecting to them register into the live connectivity graph immediately
      for (const v of vias) {
        try {
          await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.drill, v.dia);
          createdVias++;
        } catch (e) {
          errors.push({ type: 'via', net: v.net, err: e.message });
        }
      }

      for (const s of segments) {
        if (Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 0.5) continue;
        try {
          await eda.pcb_PrimitiveLine.create(s.net, s.layer, s.x1, s.y1, s.x2, s.y2, s.width, false);
          createdLines++;
        } catch (e) {
          errors.push({ type: 'line', net: s.net, err: e.message });
        }
      }

      // Create solid Bottom Layer (layer 2) GND reference plane pour using explicit 'L' polygon matching board [x0..x0+w, y0..y0+h]
      const inset = 20;
      const px0 = board.x0 + inset;
      const py0 = board.y0 + inset;
      const px1 = board.x0 + board.width - inset;
      const py1 = board.y0 + board.height - inset;
      const gndPoly = eda.pcb_MathPolygon.createPolygon([px0, py0, 'L', px1, py0, px1, py1, px0, py1, px0, py0]);
      const pour = await eda.pcb_PrimitivePour.create('GND', 2, gndPoly, 'solid', false, 'GND_SOLID_BOTTOM', 1, 10, false);

      // Rebuild all copper regions so GND pours flood cleanly around clearances & connect all stitching/thermal vias!
      const poured = await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
      await eda.pcb_Document.save();
      try { await eda.pcb_Document.startCalculatingRatline(); } catch {}
      await new Promise(r => setTimeout(r, 1500));

      // Verify ratlines and live DRC
      const ratlines = await eda.pcb_Document.getRatlines();
      const drc = await eda.pcb_Drc.check(true, false, true);
      await eda.pcb_Document.save();

      return {
        createdLines,
        createdVias,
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
      board: plan.board,
      segments: routeRes.segments,
      vias: routeRes.vias,
    }, 180000);

    const pcbReport = {
      routedAt: new Date().toISOString(),
      routingEngine: 'PowerEDA Custom Power-Aware 2-Layer Grid A* (autoRouting DISABLED)',
      projectName: manifest.projectName,
      eprj3Path: targetEprj3,
      topology: manifest.calc.topology,
      boardOutlineMil: plan.board,
      placedComponentCount: placed.placedCount,
      compPositions: placed.compPos,
      routingMetrics: {
        ...routeRes.metrics,
        hotLoopRefs: plan.hotLoopRefs,
        hotLoopDistanceMil,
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
  }, { projectPath: targetEprj3, headless });
}

module.exports = { routePowerPcb };
