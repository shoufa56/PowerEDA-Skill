'use strict';

const fs = require('fs');
const path = require('path');
const { EdaClient } = require('../eda/client');
const { verifyPartsLive, exportBomFiles } = require('../parts/lcsc-selector');
const { buildSchematicBlueprint, checkPolarityAndBusShorts, autoFixPolarityOrientation } = require('./topologies');
const { buildRealSchematicWiring } = require('./wire-router');

const LIVE_POS_BUS_RE = /^(VBUS|VIN|VIN_RAW|VIN_PROT|VOUT|VRECT|V3V3|VCC|VCC_12V|VB)$/i;
const LIVE_GND_RE = /^(GND|PGND|AGND|DGND)$/i;

/**
 * Inspect actual EDA symbol pin geometry (`pin.pinName`) after `matchPinLocal` to catch symbol-level
 * polarity reversals (e.g. a replacement capacitor symbol whose pin 1/2 polarity is swapped vs blueprint).
 */
function verifyMatchedPinPolarity(blueprint, matchedPinByConn = []) {
  const partByRef = Object.fromEntries((blueprint?.parts || []).map((p) => [p.ref, p]));
  const byRef = {};
  for (const m of matchedPinByConn) {
    if (!m?.ref || !m.net || m.kind === 'NC' || !m.pin) continue;
    (byRef[m.ref] = byRef[m.ref] || []).push(m);
  }
  const issues = [];
  for (const [ref, list] of Object.entries(byRef)) {
    const part = partByRef[ref];
    if (!part || list.length !== 2) continue;
    const isElectrolytic = part.category === 'capacitor' && String(part.ratings?.type || '').toUpperCase() === 'ELECTROLYTIC';
    const isClamp = part.category === 'tvs' || part.category === 'zener';
    if (!isElectrolytic && !isClamp) continue;

    const normPin = (m) => String(m.pin.pinName || '').trim().toUpperCase();
    if (isElectrolytic) {
      const posPin = list.find((m) => /^(\+|POS|ANODE)$/.test(normPin(m)));
      const negPin = list.find((m) => /^(-|NEG|CATHODE)$/.test(normPin(m)));
      if (posPin && negPin && LIVE_GND_RE.test(posPin.net) && LIVE_POS_BUS_RE.test(negPin.net)) {
        issues.push({
          id: 'LIVE-POL-CAP-01',
          ref,
          detail: `真实符号极性反接: ${ref} 符号正极(${posPin.pin.pinName}/pin${posPin.pin.pinNumber}) 接 ${posPin.net}，负极(${negPin.pin.pinName}/pin${negPin.pin.pinNumber}) 接 ${negPin.net}`,
        });
      }
    } else if (isClamp) {
      const kPin = list.find((m) => /^(K|C|CAT|CATHODE|-)$/.test(normPin(m)));
      const aPin = list.find((m) => /^(A|ANODE|\+)$/.test(normPin(m)));
      if (kPin && aPin && LIVE_GND_RE.test(kPin.net) && LIVE_POS_BUS_RE.test(aPin.net)) {
        issues.push({
          id: 'LIVE-POL-TVS-01',
          ref,
          detail: `真实符号极性反接: ${ref} 符号阳极(${aPin.pin.pinName}/pin${aPin.pin.pinNumber}) 接 ${aPin.net}，阴极(${kPin.pin.pinName}/pin${kPin.pin.pinNumber}) 接 ${kPin.net}`,
        });
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

/**
 * End-to-end schematic generator:
 * 1. Verifies every component in LCSC Mall (genuine C-ID + real PCB footprint).
 * 2. Creates a clean .eprj3 project (removing duplicate default boards).
 * 3. Places parts centered inside standard A4 frame via SCH_Source*.
 * 4. Reads exact pin geometry & wires each pin cleanly with zero overlaps.
 * 5. Persists & waits for consistency, runs SCH_Drc + SCH_Netlist + Overlap verification.
 * 6. Saves engineering manifest & BOM CSV/Markdown.
 */
function formatEngineeringDisplayValue(part) {
  const r = part.ratings || {};
  if (part.category === 'capacitor') {
    const capStr = r.capUF < 1 ? `${Math.round(r.capUF * 1000)}nF` : `${r.capUF}uF`;
    return r.voltageV ? `${capStr}/${r.voltageV}V` : capStr;
  }
  if (part.category === 'resistor') {
    const o = Number(r.ohms || 0);
    const valStr = o >= 1000 ? `${Number((o / 1000).toFixed(2))}kΩ` : `${o}Ω`;
    return r.tolPct ? `${valStr} ${r.tolPct}%` : valStr;
  }
  if (part.category === 'inductor') {
    return r.iSatA ? `${r.inductanceUH}uH/${r.iSatA}A` : `${r.inductanceUH}uH`;
  }
  if (part.category === 'tvs') return part.name;
  if (part.category === 'schottky') return [part.name.replace(/_C\d+$/, ''), r.vrV && r.vrV + 'V', r.ifAvgA && r.ifAvgA + 'A'].filter(Boolean).join(' ');
  if (part.category === 'fuse') return `PPTC ${r.iHoldA || 2}A/${r.vMaxV || 36}V`;
  if (part.category === 'bridge_rectifier') return `${part.name} ${r.vrrmV || 600}V`;
  if (part.category === 'led') return r.color === 'Red' ? 'LED-R' : 'LED-G';
  if (part.category === 'zener') return `${r.vzV || 12}V Zener`;
  if (part.category === 'shunt') return `${Math.round((r.ohms || 0.01) * 1000)}mΩ/${r.powerW || 2}W`;
  if (part.category === 'diode_fast') return `${part.name} ${r.vrV || 1000}V`;
  if (part.category === 'mosfet_n') return `${part.name.split('_')[0]} ${r.vdsMaxV || 150}V/${r.idMaxA || 100}A`;
  if (part.category === 'mosfet_p') return `${part.name.split('_')[0]} -${r.vdsMaxV || 40}V`;
  return null;
}

async function generatePowerSchematic({
  calc,
  blueprint: providedBlueprint = null,
  projectName,
  outDir,
  edaClient = null,
  headless = false,
  keepOpen = false,
  autoFixPolarity = true,
}) {
  const client = edaClient || new EdaClient();
  let blueprint = providedBlueprint ? JSON.parse(JSON.stringify(providedBlueprint)) : buildSchematicBlueprint(calc);
  const prePolCheck = checkPolarityAndBusShorts(blueprint);
  let polarityFixes = [];
  if (!prePolCheck.ok) {
    if (autoFixPolarity) {
      const repaired = autoFixPolarityOrientation(blueprint);
      blueprint = repaired.blueprint;
      polarityFixes = repaired.fixed;
      if (repaired.remainingIssues.length > 0) {
        throw new Error(`Schematic polarity/bus-short pre-check failed: ${repaired.remainingIssues.map((i) => `${i.id}(${i.ref}): ${i.detail}`).join('; ')}`);
      }
    } else {
      throw new Error(`Schematic polarity/bus-short pre-check failed: ${prePolCheck.issues.map((i) => `${i.id}(${i.ref}): ${i.detail}`).join('; ')}`);
    }
  }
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

    // Step 4: Match pins dynamically in Node, compile REAL orthogonal bus-and-branch wires (with proper T-junctions!),
    //         and emit wires + flags + minimal net labels + functional module frames in a single fast invoke!
    const consumed = {};
    const matchedPinByConn = [];
    const pinMatchErrors = [];
    const ncList = [];

    function matchPinLocal(ref, matcher) {
      const comp = placeRes.placed[ref];
      if (!comp) return null;
      consumed[ref] = consumed[ref] || new Set();
      const tokens = String(matcher).split('|').map((t) => t.trim().toUpperCase());
      const pins = comp.pins || [];
      for (const tok of tokens) {
        const hit = pins.find((p) => !consumed[ref].has(p.pinId) && String(p.pinName || '').toUpperCase() === tok);
        if (hit) { consumed[ref].add(hit.pinId); return hit; }
      }
      for (const tok of tokens) {
        const hit = pins.find((p) => !consumed[ref].has(p.pinId) && String(p.pinNumber || '').toUpperCase() === tok);
        if (hit) { consumed[ref].add(hit.pinId); return hit; }
      }
      for (const tok of tokens) {
        if (tok.length < 2) continue;
        const hit = pins.find((p) => !consumed[ref].has(p.pinId) && String(p.pinName || '').toUpperCase().includes(tok));
        if (hit) { consumed[ref].add(hit.pinId); return hit; }
      }
      return null;
    }

    for (const [ref, matcher, net, kind] of blueprint.connections) {
      const pin = matchPinLocal(ref, matcher);
      if (!pin) {
        if (matcher.includes('TAB') && (placeRes.placed[ref]?.pins?.length || 0) <= 3) continue;
        pinMatchErrors.push({ ref, matcher, net, err: 'pin not matched' });
        continue;
      }
      if (kind === 'NC') {
        ncList.push({ ref, primitiveId: placeRes.placed[ref].primitiveId, pinId: pin.pinId });
      }
      matchedPinByConn.push({ ref, matcher, net, kind, pin });
    }

    const livePolCheck = verifyMatchedPinPolarity(blueprint, matchedPinByConn);
    if (!livePolCheck.ok) {
      for (const issue of livePolCheck.issues) {
        pinMatchErrors.push({ ref: issue.ref, matcher: 'LIVE_SYMBOL_POLARITY', net: '', err: issue.detail });
      }
    }

    const compiledWiring = buildRealSchematicWiring({
      topology: blueprint.topology,
      placedPins: placeRes.placed,
      matchedPinByConn,
      calc,
    });

    const displayValueByRef = Object.fromEntries(
      blueprint.parts.map((bp) => [bp.ref, formatEngineeringDisplayValue(bp)]).filter(([, v]) => Boolean(v))
    );

    const wireCode = `
      const { id, pageUuid, segments, labels, flags, ncList, annotations, displayValueByRef, terminalBoard } = __CLI__.args;
      const errors = [];
      let wired = 0;

      // 1. Apply NC pin markers & Net Flags via Source API, then flush to canvas
      for (const nc of ncList) {
        const r = await eda.sch_SourcePin.setNoConnect({ ...id, primitiveId: nc.primitiveId, pinId: nc.pinId, noConnect: true });
        if (!r.ok) errors.push({ stage: 'nc', ref: nc.ref, err: r.error });
        else wired++;
      }

      for (const fl of flags) {
        const r = await eda.sch_SourcePrimitiveComponent.addNetFlag({
          ...id, type: fl.type, net: fl.net, x: fl.x, y: fl.y, rotation: fl.rotation || 0,
        });
        if (!r.ok) errors.push({ stage: 'flag', net: fl.net, err: r.error });
      }

      await eda.sch_SourceDocument.waitForPersistReady({ projectId: id.projectId, timeoutMs: 60000 });

      // 2. Open schematic page & draw REAL connected orthogonal wires via sch_PrimitiveWire.create
      //    (automatically merges connected branches into unified WIRE groups & renders crisp T-junction dots!)
      const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
      if (!tabId) throw new Error('openDocument schematic page failed');
      await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
      await eda.dmt_EditorControl.activateDocument(tabId);
      await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });

      // 2a. Draw subtle dashed rounded functional module boxes & navy industrial headers/design notes on canvas!
      if (annotations) {
        for (const box of annotations.boxes || []) {
          try {
            await eda.sch_PrimitiveRectangle.create(
              box.x,
              box.y + box.height, // topLeftY in upward-Y schematic coordinates
              box.width,
              box.height,
              box.dashed ? 8 : 4,
              0,
              box.color || '#5B7699',
              'none',
              1,
              box.dashed ? 1 : 0, // 1 = DASHED, 0 = SOLID
              null,
              null
            );
          } catch {}
        }
        for (const txt of annotations.texts || []) {
          try {
            await eda.sch_PrimitiveText.create(
              txt.x,
              txt.y,
              txt.text,
              0,
              txt.color || '#1E3A8A',
              null,
              txt.size || 9,
              Boolean(txt.bold),
              false,
              false,
              1 // LEFT_TOP
            );
          } catch {}
        }
      }

      for (const seg of segments) {
        try {
          // Pass undefined as 2nd arg (net) so EasyEDA Pro does NOT spam repeated blue net text on every segment!
          // Explicit Power/GND flags + 1 crisp Net Label per signal net cleanly assign every net name!
          await eda.sch_PrimitiveWire.create(seg.flat, undefined, null, seg.width || null, null);
          wired++;
        } catch (e) {
          errors.push({ stage: 'wire', net: seg.net, line: seg.flat, err: e.message });
        }
      }

      for (const lb of labels) {
        try {
          await eda.sch_PrimitiveAttribute.createNetLabel(lb.x, lb.y, lb.net, lb.rotation || 0);
        } catch {
          await eda.sch_SourcePrimitiveAttribute.addNetLabel({ ...id, net: lb.net, x: lb.x, y: lb.y, rotation: lb.rotation || 0 });
        }
      }

      // 3. Enforce crisp, complete engineering ratings (10uF/50V, 100nF/50V, 15uH/3.4A, 78.7kΩ 1%) & upright positions!
      try {
        const allSchComps = (await eda.sch_PrimitiveComponent.getAll()) || [];
        for (const sc of allSchComps) {
          try {
            const cid = sc.getState_PrimitiveId();
            const ref = sc.getState_Designator ? sc.getState_Designator() : '';
            if (!ref || ref.startsWith('GND') || ref.startsWith('VCC')) continue;
            const cx = sc.getState_X(), cy = sc.getState_Y();
            const rot = Math.round(sc.getState_Rotation ? sc.getState_Rotation() : 0);
            const normRot = ((rot % 360) + 360) % 360;
            const dispVal = displayValueByRef[ref] || null;
            const isVert2Pin = /^([CDR]|RS|ZD|LED)\\d+$/.test(ref) && (normRot === 90 || normRot === 270);
            const isHoriz2Pin = /^([FLCD]|RS|ZD|LED)\\d+$/.test(ref) && (normRot === 0 || normRot === 180);
            const attrs = (await eda.sch_PrimitiveAttribute.getAll(cid)) || [];
            for (const a of attrs) {
              try {
                const k = a.getState_Key ? a.getState_Key() : '';
                const aid = a.getState_PrimitiveId();
                if (terminalBoard && ['J1', 'J5', 'J2', 'J6'].includes(ref)) {
                  if (k === 'Designator' || k === 'Name') await eda.sch_PrimitiveAttribute.modify(aid, {
                    x: cx + (k === 'Designator' ? -24 : -6), y: cy + 24, rotation: 0, fontSize: 8, valueVisible: true,
                  });
                } else if (terminalBoard && ['Q1', 'Q2'].includes(ref)) {
                  if (k === 'Name') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 33, y: cy - 24, rotation: 0, fontSize: 6, valueVisible: true });
                } else if (terminalBoard && ref === 'LED2') {
                  if (k === 'Designator') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 27, y: cy + 9, rotation: 0 });
                  if (k === 'Name') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 27, y: cy - 7, rotation: 0, fontSize: 7, value: dispVal, valueVisible: true });
                } else if (terminalBoard && ['C1', 'C2'].includes(ref)) {
                  if (k === 'Designator') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 12, y: cy + 12, rotation: 0 });
                  if (k === 'Name') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 12, y: cy - 9, rotation: 0, fontSize: 6, value: dispVal, valueVisible: true });
                } else if (ref === 'J1' || ref === 'J2') {
                  if (k === 'Designator') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx - 8, y: cy + 24, rotation: 0, valueVisible: true });
                  else if (k === 'Name') await eda.sch_PrimitiveAttribute.modify(aid, { x: ref === 'J1' ? cx - 22 : cx - 12, y: cy - 34, rotation: 0, fontSize: 6.5, valueVisible: true });
                } else if (ref === 'BR1') {
                  if (k === 'Designator') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx - 12, y: cy + 28, rotation: 0, valueVisible: true });
                  else if (k === 'Name') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx - 18, y: cy - 30, rotation: 0, value: dispVal || 'MB6S 600V', valueVisible: true });
                } else if (ref === 'C1' && isHoriz2Pin) {
                  if (k === 'Designator') await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 16, y: cy + 6, rotation: 0, valueVisible: true });
                  else if (k === 'Name' && dispVal) await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 16, y: cy - 7, rotation: 0, fontSize: 6.5, value: dispVal, valueVisible: true });
                  else if (k === 'Value' && dispVal) await eda.sch_PrimitiveAttribute.modify(aid, { valueVisible: false });
                } else if (isVert2Pin) {
                  if (k === 'Designator') {
                    await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 8, y: cy + 6, rotation: 0, fontSize: 7.5, valueVisible: true });
                  } else if (k === 'Name' && dispVal) {
                    await eda.sch_PrimitiveAttribute.modify(aid, { x: cx + 8, y: cy - 6, rotation: 0, fontSize: 6.2, value: dispVal, valueVisible: true });
                  } else if (k === 'Value' && dispVal) {
                    await eda.sch_PrimitiveAttribute.modify(aid, { valueVisible: false });
                  }
                } else if (isHoriz2Pin) {
                  if (k === 'Designator') {
                    await eda.sch_PrimitiveAttribute.modify(aid, { x: cx - 8, y: cy + 16, rotation: 0, valueVisible: true });
                  } else if (k === 'Name' && dispVal) {
                    await eda.sch_PrimitiveAttribute.modify(aid, { x: cx - 20, y: cy - 16, rotation: 0, fontSize: 6.8, value: dispVal, valueVisible: true });
                  } else if (k === 'Value' && dispVal) {
                    await eda.sch_PrimitiveAttribute.modify(aid, { valueVisible: false });
                  }
                }
              } catch {}
            }
          } catch {}
        }
      } catch {}

      try { await eda.dmt_EditorControl.zoomToAllPrimitives(tabId); } catch {}

      await eda.sch_Document.save();
      await new Promise(r => setTimeout(r, 1000));
      const consistent = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
      const drc = await eda.sch_Drc.check(true, false, true);
      const overlaps = await eda.sch_Document.checkComponentOverlaps();
      const netlistRaw = await eda.sch_Netlist.getNetlist('JLCEDA');
      await eda.sch_Document.save();
      return { wired, errors, consistent, drc, overlaps, netlistRaw };
    `;
    const wireRes = client.invoke(sid, wireCode, {
      id: idTriple,
      pageUuid: proj.schematic.pageUuid,
      segments: compiledWiring.segments,
      labels: compiledWiring.labels,
      flags: compiledWiring.flags,
      ncList,
      annotations: compiledWiring.annotations,
      displayValueByRef,
      terminalBoard: calc.spec.terminalStyle === 'T44001',
    }, 150000);
    wireRes.errors = [...pinMatchErrors, ...(wireRes.errors || [])];
    const ver = wireRes;

    // Parse netlist summary & enforce strict netlist integrity (zero accidental shorts or $1N orphan nets!)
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

    // Verify every expected net exists independently (no merged/shorted nets and no unnamed $1N islands!)
    const expectedNetNames = new Set(matchedPinByConn.filter((c) => c.kind !== 'NC' && c.net).map((c) => c.net));
    const missingNets = [...expectedNetNames].filter((n) => !nets[n] || nets[n].length === 0);
    const orphanNets = Object.keys(nets).filter((n) => n.startsWith('$'));
    if (missingNets.length || orphanNets.length) {
      wireRes.errors.push({
        stage: 'netlist_integrity',
        missingOrShortedNets: missingNets,
        orphanNets,
      });
    }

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
        polarityFixes,
        overlapCount: (ver.overlaps?.overlaps || []).length,
        overlaps: ver.overlaps?.overlaps || [],
        drcErrorCount: drcErrors.length,
        drcWarningCount: drcWarnings.length,
        drcWarnings,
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
  }, { headless, keepOpen });
}

module.exports = { generatePowerSchematic, formatEngineeringDisplayValue, verifyMatchedPinPolarity };
