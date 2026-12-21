'use strict';

const fs = require('fs');
const path = require('path');
const { EdaClient } = require('../eda/client');
const { verifyPartsLive, exportBomFiles } = require('../parts/lcsc-selector');
const { buildSchematicBlueprint } = require('./topologies');

/**
 * End-to-end schematic generator:
 * 1. Verifies every component in LCSC Mall (genuine C-ID + real PCB footprint).
 * 2. Creates a clean .eprj3 project (removing duplicate default boards).
 * 3. Places parts centered inside standard A4 frame via SCH_Source*.
 * 4. Reads exact pin geometry & wires each pin cleanly with zero overlaps.
 * 5. Persists & waits for consistency, runs SCH_Drc + SCH_Netlist + Overlap verification.
 * 6. Saves engineering manifest & BOM CSV/Markdown.
 */
async function generatePowerSchematic({ calc, projectName, outDir, edaClient = null, headless = false }) {
  const client = edaClient || new EdaClient();
  const blueprint = buildSchematicBlueprint(calc);
  const safeName = projectName.replace(/[^a-zA-Z0-9-]/g, '-');

  return client.withSession(async (sid) => {
    // Step 1: Verify every BOM part has a genuine LCSC C-ID and real PCB footprint
    const verifiedParts = verifyPartsLive(client, sid, blueprint.parts);
    const verifiedByRef = Object.fromEntries(verifiedParts.map((p) => [p.ref, p]));

    // Step 2: Create clean .eprj3 project & single Board/Schematic/PCB pair
    const createCode = `
      const { safeName, friendlyName, desc } = __CLI__.args;
      const projectsRoots = await eda.sys_FileSystem.getProjectsPaths();
      const pid = await eda.dmt_Project.createProject(friendlyName, safeName, undefined, undefined, desc, undefined, 'eprj3');
      if (!pid) throw new Error('createProject returned undefined (check if name already exists: ' + safeName + ')');
      const opened = await eda.dmt_Project.openProject(pid);
      if (!opened) throw new Error('openProject failed');
      await eda.dmt_Project.waitForReady(pid, 60000);

      let boards = await eda.dmt_Board.getAllBoardsInfo();
      if (!boards.length) {
        await eda.dmt_Board.createBoard();
        await eda.dmt_Project.waitForReady(pid, 60000);
        boards = await eda.dmt_Board.getAllBoardsInfo();
      }
      // Clean up any duplicate default boards created by client
      if (boards.length > 1) {
        for (let i = 1; i < boards.length; i++) {
          if (boards[i].pcb) await eda.dmt_Pcb.deletePcb(boards[i].pcb.uuid);
          if (boards[i].schematic) await eda.dmt_Schematic.deleteSchematic(boards[i].schematic.uuid);
        }
        await eda.dmt_Project.waitForReady(pid, 60000);
        await new Promise(r => setTimeout(r, 1000));
      }
      const sch = (await eda.dmt_Schematic.getAllSchematicsInfo())[0];
      const pcb = (await eda.dmt_Pcb.getAllPcbsInfo())[0];
      const cur = await eda.dmt_Project.getCurrentProjectInfo();
      return {
        projectId: pid,
        projectName: cur.name,
        projectsRoot: projectsRoots[0],
        schematic: { uuid: sch.uuid, name: sch.name, pageUuid: sch.page[0].uuid, pageName: sch.page[0].name },
        pcb: { uuid: pcb.uuid, name: pcb.name },
      };
    `;
    const proj = client.invoke(sid, createCode, {
      safeName,
      friendlyName: projectName,
      desc: `PowerEDA-Skill generated ${calc.topology.toUpperCase()} power supply`,
    }, 90000);

    // Step 3: Place all verified parts & query exact pin geometry
    const placeCode = `
      const { id, parts } = __CLI__.args;
      const placed = {};
      const errors = [];
      for (const p of parts) {
        const res = await eda.sch_SourcePrimitiveComponent.add({
          ...id,
          libraryUuid: p.lib,
          name: p.name,
          x: p.x,
          y: p.y,
          designator: p.ref,
          rotation: p.rot || 0,
        });
        if (!res.ok) {
          errors.push({ ref: p.ref, name: p.name, error: res.error });
          continue;
        }
        const pid = res.value.primitiveId || res.value.id || res.value;
        const g = await eda.sch_SourcePin.getGeometry({ ...id, primitiveId: pid });
        placed[p.ref] = {
          primitiveId: pid,
          designator: p.ref,
          pins: g.ok ? g.value : [],
        };
      }
      return { placed, errors };
    `;
    const idTriple = {
      projectId: proj.projectId,
      schematicName: proj.schematic.name,
      pageName: proj.schematic.pageName,
    };
    const placePayload = blueprint.parts.map((bp) => {
      const v = verifiedByRef[bp.ref];
      return { ref: bp.ref, lib: v.lib, name: v.name, x: bp.x, y: bp.y, rot: bp.rot || 0 };
    });
    const placeRes = client.invoke(sid, placeCode, { id: idTriple, parts: placePayload }, 120000);
    if (placeRes.errors.length) {
      throw new Error(`Component placement errors: ${JSON.stringify(placeRes.errors)}`);
    }

    // Step 4: Resolve pin matchers dynamically from actual pin geometry & wire cleanly
    const wireCode = `
      const { id, placed, connections } = __CLI__.args;
      const errors = [];
      let wired = 0;

      // Track pins already consumed per component so multi-match names (like two '~' AC pins on MB6S) resolve cleanly
      const consumed = {};

      function matchPin(ref, matcher) {
        const comp = placed[ref];
        if (!comp) return null;
        consumed[ref] = consumed[ref] || new Set();
        const tokens = String(matcher).split('|').map(t => t.trim().toUpperCase());
        const pins = comp.pins || [];

        // Pass 1: exact pinName match
        for (const tok of tokens) {
          const hit = pins.find(p => !consumed[ref].has(p.pinId) && String(p.pinName || '').toUpperCase() === tok);
          if (hit) { consumed[ref].add(hit.pinId); return hit; }
        }
        // Pass 2: exact pinNumber match
        for (const tok of tokens) {
          const hit = pins.find(p => !consumed[ref].has(p.pinId) && String(p.pinNumber || '').toUpperCase() === tok);
          if (hit) { consumed[ref].add(hit.pinId); return hit; }
        }
        // Pass 3: substring match on pinName
        for (const tok of tokens) {
          if (tok.length < 2) continue;
          const hit = pins.find(p => !consumed[ref].has(p.pinId) && String(p.pinName || '').toUpperCase().includes(tok));
          if (hit) { consumed[ref].add(hit.pinId); return hit; }
        }
        return null;
      }

      // Compute per-component per-side stagger to avoid adjacent pin flag/label collisions
      const sideUse = {};
      for (const [ref, matcher, net, kind] of connections) {
        const pin = matchPin(ref, matcher);
        if (!pin) {
          // Optional pin (e.g. SOT-89 AMS1117 has no pin 4 TAB while SOT-223 has pin 4)
          if (matcher.includes('TAB') && (placed[ref]?.pins?.length || 0) <= 3) continue;
          errors.push({ ref, matcher, net, err: 'pin not matched', available: (placed[ref]?.pins || []).map(q => q.pinNumber + ':' + q.pinName) });
          continue;
        }
        if (kind === 'NC') {
          const r = await eda.sch_SourcePin.setNoConnect({ ...id, primitiveId: placed[ref].primitiveId, pinId: pin.pinId, noConnect: true });
          if (!r.ok) errors.push({ ref, pin: pin.pinNumber, kind, err: r.error });
          else wired++;
          continue;
        }

        const sideKey = ref + ':' + pin.side;
        sideUse[sideKey] = (sideUse[sideKey] || 0) + 1;
        const idx = sideUse[sideKey] - 1;
        const baseLen = 20;
        const len = baseLen + idx * 15;

        const px = pin.x, py = pin.y;
        let ex = px, ey = py;
        if (pin.side === 'left') ex = px - len;
        else if (pin.side === 'right') ex = px + len;
        else if (pin.side === 'top') ey = py + baseLen;
        else if (pin.side === 'bottom') ey = py - baseLen;
        else ex = px + baseLen;

        let line = [[px, py], [ex, ey]];
        let fx = ex, fy = ey;
        if (kind === 'GND' && (pin.side === 'left' || pin.side === 'right')) {
          fy = ey - 10;
          line = [[px, py], [ex, ey], [fx, fy]];
        } else if (kind === 'PWR' && (pin.side === 'left' || pin.side === 'right')) {
          fy = ey + 10;
          line = [[px, py], [ex, ey], [fx, fy]];
        }

        const rw = await eda.sch_SourcePrimitiveWire.add({ ...id, line, net: kind === 'LBL' ? net : undefined });
        if (!rw.ok) {
          errors.push({ ref, pin: pin.pinNumber, net, stage: 'wire', err: rw.error });
          continue;
        }

        if (kind === 'GND') {
          const rot = pin.side === 'top' ? 180 : 0;
          const rf = await eda.sch_SourcePrimitiveComponent.addNetFlag({ ...id, type: 'Ground', net, x: fx, y: fy, rotation: rot });
          if (!rf.ok) errors.push({ ref, pin: pin.pinNumber, net, stage: 'flag', err: rf.error });
          else wired++;
        } else if (kind === 'PWR') {
          const rot = pin.side === 'bottom' ? 180 : 0;
          const rf = await eda.sch_SourcePrimitiveComponent.addNetFlag({ ...id, type: 'Power', net, x: fx, y: fy, rotation: rot });
          if (!rf.ok) errors.push({ ref, pin: pin.pinNumber, net, stage: 'flag', err: rf.error });
          else wired++;
        } else if (kind === 'LBL') {
          const rl = await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...id, net, x: fx, y: fy, rotation: 0 });
          if (!rl.ok) errors.push({ ref, pin: pin.pinNumber, net, stage: 'label', err: rl.error });
          else wired++;
        }
      }
      const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId: id.projectId, timeoutMs: 60000 });
      return { wired, errors, persisted };
    `;
    const wireRes = client.invoke(sid, wireCode, {
      id: idTriple,
      placed: placeRes.placed,
      connections: blueprint.connections,
    }, 120000);

    // Step 5: Open schematic page, await consistency, verify DRC + overlaps + netlist
    const verifyCode = `
      const { pageUuid } = __CLI__.args;
      const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
      if (!tabId) throw new Error('openDocument schematic page failed');
      await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
      await eda.dmt_EditorControl.activateDocument(tabId);
      const consistent = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
      const drc = await eda.sch_Drc.check(true, false, true);
      const overlaps = await eda.sch_Document.checkComponentOverlaps();
      const netlistRaw = await eda.sch_Netlist.getNetlist('JLCEDA');
      await eda.sch_Document.save();
      return { consistent, drc, overlaps, netlistRaw };
    `;
    const ver = client.invoke(sid, verifyCode, { pageUuid: proj.schematic.pageUuid }, 120000);

    // Parse netlist summary
    const nl = JSON.parse(ver.netlistRaw || '{}');
    const nets = {};
    for (const c of Object.values(nl.components || {})) {
      const ref = c.props && c.props.Designator;
      for (const [pNum, info] of Object.entries(c.pinInfoMap || {})) {
        const net = info.net || '<NC>';
        (nets[net] = nets[net] || []).push(`${ref}.${pNum}`);
      }
    }
    for (const k of Object.keys(nets)) nets[k].sort();

    const drcErrors = (ver.drc || []).filter((d) => d.type === 'error');
    const drcWarnings = (ver.drc || []).filter((d) => d.type !== 'error');
    const outOfSheetCount = drcWarnings.filter((d) => d.rule === 'OBJECTOUTSIDESHEET').length;

    const projectDir = path.join(proj.projectsRoot, safeName);
    const eprj3Path = path.join(projectDir, `${safeName}.eprj3`);

    // Export BOM & manifest
    const targetOutDir = outDir || path.join(projectDir, 'powereda-reports');
    const bomFiles = exportBomFiles(verifiedParts, targetOutDir, safeName);

    const manifest = {
      generatedAt: new Date().toISOString(),
      edaVersion: client.version,
      projectName: safeName,
      projectId: proj.projectId,
      eprj3Path,
      schematic: proj.schematic,
      pcb: proj.pcb,
      calc,
      blueprint: {
        topology: blueprint.topology,
        boardOutlineMil: blueprint.boardOutlineMil,
        powerNets: blueprint.powerNets,
        signalNets: blueprint.signalNets,
        zones: Object.fromEntries(blueprint.parts.map((p) => [p.ref, p.pcbZone])),
      },
      parts: verifiedParts.map((v) => ({
        ...v,
        primitiveId: placeRes.placed[v.ref]?.primitiveId,
        pcbZone: blueprint.parts.find((b) => b.ref === v.ref)?.pcbZone,
      })),
      schematicVerification: {
        wiredCount: wireRes.wired,
        wireErrors: wireRes.errors,
        overlapCount: (ver.overlaps?.overlaps || []).length,
        drcErrorCount: drcErrors.length,
        drcWarningCount: drcWarnings.length,
        outOfSheetCount,
        drcErrors,
        nets,
      },
      bomFiles,
    };

    const manifestPath = path.join(targetOutDir, `${safeName}_manifest.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    manifest.manifestPath = manifestPath;
    return manifest;
  }, { headless });
}

module.exports = { generatePowerSchematic };
