'use strict';

const fs = require('fs');
const path = require('path');
const { calculatePowerDesign } = require('../calc');
const { EdaClient } = require('../eda/client');
const { verifyPartsLive, exportBomFiles } = require('../parts/lcsc-selector');
const { buildSchematicBlueprint } = require('../schematic/topologies');
const { buckAnnotationUpdates } = require('../schematic/wire-router');
const { formatEngineeringDisplayValue } = require('../schematic/builder');
const { routePowerPcb } = require('../pcb/pipeline');
const { auditPowerDesign, evaluateFormatGate } = require('../audit/auditor');

/**
 * Evaluate ECO revision gate strictly (fail-closed) against the actual ecoReport schema.
 * Accepts both canonical `auditAfterUnderNewSpec` / `pcbEcoVerification` and legacy aliases.
 */
function evaluateEcoGate(eco, { requireFormatValidate = false } = {}) {
  const failures = [];
  if (!eco || typeof eco !== 'object') {
    return { ok: false, failures: ['ecoReport.missing'] };
  }

  // 1. After-ECO audit summary (fail-closed if missing)
  const afterSummary = eco.auditAfterUnderNewSpec || eco.afterAudit?.summary || null;
  if (!afterSummary) {
    failures.push('afterAudit.missing');
  } else if ((afterSummary.critical ?? 0) > 0) {
    failures.push(`afterAudit.critical=${afterSummary.critical}`);
  }

  // 2. Schematic ECO verification (present when components were replaced)
  const sch = eco.schematicEcoVerification || null;
  if (sch) {
    if (Array.isArray(sch.errors) && sch.errors.length > 0) {
      failures.push(`schEco.errors=${sch.errors.length}`);
    }
    if (Array.isArray(sch.disconnectedAfterEco) && sch.disconnectedAfterEco.length > 0) {
      failures.push(`schEco.disconnected=${sch.disconnectedAfterEco.length}`);
    }
    if ((sch.drcErrorCount ?? 0) > 0) {
      failures.push(`schEco.drcErrors=${sch.drcErrorCount}`);
    }
    if ((sch.overlapCount ?? 0) > 0) {
      failures.push(`schEco.overlaps=${sch.overlapCount}`);
    }
  }

  // 3. PCB ECO verification (fail-closed if missing)
  const pcb = eco.pcbEcoVerification || null;
  const legacyEda = eco.pcbReport?.edaVerification || null;
  const legacyClr = eco.pcbReport?.bodyClearanceVerification || null;
  if (!pcb && !legacyEda) {
    failures.push('pcbEcoVerification.missing');
  } else {
    const ratlines = pcb?.ratlinesTotal ?? legacyEda?.ratlinesTotal ?? null;
    const drc = pcb?.drcCount ?? legacyEda?.drcCount ?? null;
    const collisions = pcb?.collisionCount ?? legacyClr?.collisionCount ?? 0;
    const failedConns = pcb?.failedConnections ?? (Array.isArray(pcb?.routingMetrics?.failedConnections) ? pcb.routingMetrics.failedConnections.length : 0);
    const acuteAngles = pcb?.acuteAngles ?? pcb?.routingMetrics?.routingQuality?.totalAcuteCount ?? 0;
    const oddAngles = pcb?.oddAngles ?? pcb?.routingMetrics?.routingQuality?.oddAngleCount ?? 0;
    const remainingDangling = pcb?.remainingDangling ?? 0;

    if (ratlines == null) failures.push('pcbEco.ratlinesMissing');
    else if (ratlines > 0) failures.push(`ratlines=${ratlines}`);

    if (drc == null) failures.push('pcbEco.drcMissing');
    else if (drc > 0) failures.push(`drc=${drc}`);

    if (collisions > 0) failures.push(`collisions=${collisions}`);
    if (failedConns > 0) failures.push(`failedConnections=${failedConns}`);
    if (acuteAngles > 0) failures.push(`acuteAngles=${acuteAngles}`);
    if (oddAngles > 0) failures.push(`oddAngles=${oddAngles}`);
    if (remainingDangling > 0) failures.push(`danglingPoured=${remainingDangling}`);

    if (requireFormatValidate) {
      const fmtVal = pcb?.officialFormatValidation || eco.pcbReport?.formatIntegrity?.officialFormatValidation || null;
      failures.push(...evaluateFormatGate(fmtVal, { required: true }).failures);
    }
  }

  return { ok: failures.length === 0, failures };
}

/**
 * Pure ECO diff planner: compares existing BOM parts against newly calculated blueprint parts,
 * locking all unaffected components and listing only components that require in-place replacement.
 */
function computeEcoPlan(oldParts, calcAfter) {
  const newBlueprint = buildSchematicBlueprint(calcAfter);
  const oldByRef = Object.fromEntries((oldParts || []).map((p) => [p.ref, p]));
  const ecoChanges = [];
  const lockedRefs = [];

  for (const np of newBlueprint.parts) {
    const op = oldByRef[np.ref];
    if (!op) continue;
    const sameSupplier = np.supplierId && op.supplierId === np.supplierId;
    const sameName = np.name && op.name === np.name;
    const sameResistor = np.category === 'resistor' && op.ratings?.ohms && np.ratings?.ohms
      && Math.abs(op.ratings.ohms - np.ratings.ohms) / np.ratings.ohms <= 0.01;
    if ((sameSupplier && sameName) || sameResistor) {
      lockedRefs.push(np.ref);
    } else {
      ecoChanges.push({
        ref: np.ref,
        role: np.role,
        primitiveId: op.primitiveId,
        before: { supplierId: op.supplierId, name: op.name, footprint: op.footprint, ratings: op.ratings },
        afterSpec: np,
        displayValueAfter: formatEngineeringDisplayValue(np),
      });
    }
  }
  return { newBlueprint, ecoChanges, lockedRefs };
}

/**
 * Incremental Power Engineering Change Order (ECO) Reviser.
 *
 * Given an existing generated manifest (.eprj3) and a new electrical spec (e.g., 12V->5V/2A upgraded to 3A,
 * or Vout changed from 5V to 3.3V):
 *  1. Computes new engineering design & audits the OLD board under the NEW spec (baseline "before ECO").
 *  2. Diffs BOM parts role-by-role, LOCKING every unchanged component & pin connection.
 *  3. In the original .eprj3 project, replaces ONLY affected components via SCH_SourcePrimitiveComponent.replace
 *     (preserving Unique ID, Designator, and PCB links!), bridges shifted pins, updates schematic display values
 *     & spec banner text, waits for persist + consistency, re-checks SCH DRC/netlist.
 *  4. Re-imports changes to PCB and re-runs custom power-aware PCB routing with upgraded IPC-2152 trace widths.
 *  5. Runs full 16-rule PowerEDA audit AFTER ECO and outputs a quantitative Before/After ECO report!
 */
async function revisePowerProject({
  manifest,
  newSpec,
  outDir,
  edaClient = null,
  headless = false,
  liveUi = false,
  keepOpen = false,
  open3d = false,
}) {
  const client = edaClient || new EdaClient();
  const calcBefore = manifest.calc;
  const calcAfter = calculatePowerDesign(newSpec);

  // Load previous PCB report if present so Before-ECO audit reflects exact original copper!
  const prevDir = path.dirname(manifest.manifestPath || '.');
  const prevPcbPath = path.join(prevDir, `${manifest.projectName}_pcb_report.json`);
  const prevPcb = fs.existsSync(prevPcbPath) ? JSON.parse(fs.readFileSync(prevPcbPath, 'utf8')) : null;

  // Step 1: Audit OLD hardware against NEW electrical specification (exposes exact overstress failures!)
  const auditBeforeUnderNewSpec = auditPowerDesign({
    spec: newSpec,
    calc: calcAfter,
    parts: manifest.parts,
    pcbMetrics: prevPcb?.routingMetrics || null,
    eprj3Path: manifest.eprj3Path,
    edaVerification: prevPcb?.edaVerification || null,
  });

  // Step 2: Diff old parts vs newly calculated blueprint parts (lock unchanged refs!)
  const { ecoChanges, lockedRefs } = computeEcoPlan(manifest.parts, calcAfter);

  // Step 3: Live incremental update on the ORIGINAL .eprj3 schematic using SCH_SourcePrimitiveComponent.replace!
  let updatedParts = manifest.parts.map((p) => ({ ...p }));
  let schRevisionRes = null;

  if (ecoChanges.length > 0) {
    schRevisionRes = await client.withSession(async (sid) => {
      const loaded = client.waitProjectLoaded(sid, 30000, manifest.projectId);
      const verifiedNew = verifyPartsLive(client, sid, ecoChanges.map((c) => c.afterSpec));
      const verifiedByRef = Object.fromEntries(verifiedNew.map((v) => [v.ref, v]));

      const replaceCode = `
        const { id, changes, pageUuid } = __CLI__.args;
        const applied = [];
        const errors = [];
        const pinBridges = [];
        for (const ch of changes) {
          // Record original pin coordinates BEFORE replacement so if symbol size differs we bridge wires cleanly!
          const oldGeoRes = await eda.sch_SourcePin.getGeometry({ ...id, primitiveId: ch.primitiveId });
          const oldPins = (oldGeoRes && oldGeoRes.ok && Array.isArray(oldGeoRes.value)) ? oldGeoRes.value : [];

          const res = await eda.sch_SourcePrimitiveComponent.replace({
            ...id,
            primitiveId: ch.primitiveId,
            libraryUuid: ch.lib,
            name: ch.name,
          });
          let newPid = ch.primitiveId;
          let method = 'in_place_replace';

          if (res.ok) {
            applied.push({ ref: ch.ref, method, primitiveId: newPid, newName: ch.name, newSupplierId: ch.supplierId });
          } else if (res.error && res.error.code === 'REPLACE_REJECTED') {
            method = 're_place_fallback';
            const oldComp = await eda.sch_SourcePrimitiveComponent.get({ ...id, primitiveId: ch.primitiveId });
            if (oldComp.ok && oldComp.value) {
              const oc = oldComp.value;
              await eda.sch_SourcePrimitiveComponent.remove({ ...id, primitiveId: ch.primitiveId });
              const added = await eda.sch_SourcePrimitiveComponent.add({
                ...id,
                libraryUuid: ch.lib,
                name: ch.name,
                x: oc.x,
                y: oc.y,
                designator: ch.ref,
                rotation: oc.rotation || 0,
              });
              if (added.ok) {
                newPid = added.value.primitiveId || added.value;
                applied.push({ ref: ch.ref, method, primitiveId: newPid, newName: ch.name, newSupplierId: ch.supplierId });
              } else {
                errors.push({ ref: ch.ref, error: added.error });
                continue;
              }
            } else {
              errors.push({ ref: ch.ref, error: res.error });
              continue;
            }
          } else {
            errors.push({ ref: ch.ref, error: res.error });
            continue;
          }

          // Compare old vs new pin coordinates & queue micro-bridge wires for any shifted pins!
          const newGeoRes = await eda.sch_SourcePin.getGeometry({ ...id, primitiveId: newPid });
          const newPins = (newGeoRes && newGeoRes.ok && Array.isArray(newGeoRes.value)) ? newGeoRes.value : [];
          for (const op of oldPins) {
            const np = newPins.find(p => String(p.pinNumber) === String(op.pinNumber))
              || newPins.find(p => p.side === op.side);
            if (np && Math.hypot(np.x - op.x, np.y - op.y) >= 0.5) {
              pinBridges.push({ ref: ch.ref, pin: op.pinNumber, x1: op.x, y1: op.y, x2: np.x, y2: np.y });
            }
          }
        }
        const persisted = await eda.sch_SourceDocument.waitForPersistReady({ projectId: id.projectId, timeoutMs: 60000 });
        const tabId = await eda.dmt_EditorControl.openDocument(pageUuid);
        await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
        await eda.dmt_EditorControl.activateDocument(tabId);
        await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });

        // Draw any required pin micro-bridges so replaced parts with slightly different symbol sizes stay 100% wired!
        let bridgedCount = 0;
        for (const br of pinBridges) {
          try {
            if (Math.abs(br.x1 - br.x2) < 0.1 || Math.abs(br.y1 - br.y2) < 0.1) {
              await eda.sch_PrimitiveWire.create([br.x1, br.y1, br.x2, br.y2]);
            } else {
              await eda.sch_PrimitiveWire.create([br.x1, br.y1, br.x2, br.y1, br.x2, br.y2]);
            }
            bridgedCount++;
          } catch (e) {
            errors.push({ ref: br.ref, stage: 'pin_bridge', err: e.message });
          }
        }
        if (bridgedCount > 0) {
          await eda.sch_Document.save();
          await new Promise(r => setTimeout(r, 800));
        }

        // Refresh engineering display values on replaced schematic components + update spec banner text!
        try {
          const allComps = (await eda.sch_PrimitiveComponent.getAll()) || [];
          const valByRef = Object.fromEntries(changes.filter(c => c.displayValue).map(c => [c.ref, c.displayValue]));
          for (const sc of allComps) {
            const ref = sc.getState_Designator ? sc.getState_Designator() : '';
            if (!ref || !valByRef[ref]) continue;
            const attrs = (await eda.sch_PrimitiveAttribute.getAll(sc.getState_PrimitiveId())) || [];
            for (const a of attrs) {
              try {
                const k = a.getState_Key ? a.getState_Key() : '';
                if (k === 'Name') await eda.sch_PrimitiveAttribute.modify(a.getState_PrimitiveId(), { value: valByRef[ref], fontSize: 7.5, valueVisible: true });
                else if (k === 'Value') await eda.sch_PrimitiveAttribute.modify(a.getState_PrimitiveId(), { valueVisible: false });
              } catch {}
            }
          }
          const updates = __CLI__.args.annotationUpdates;
          if (updates.length) {
            const texts = await eda.sch_PrimitiveText.getAll();
            for (const t of texts) {
              const change = updates.find(u => u.from === t.getState_Content());
              if (!change) continue;
              const edited = await eda.sch_PrimitiveText.modify(t.getState_PrimitiveId(), { content: change.to });
              if (!edited || edited.getState_Content() !== change.to) throw new Error('ECO annotation update failed');
            }
          }
          await eda.sch_Document.save();
          await new Promise(r => setTimeout(r, 600));
        } catch (e) {
          errors.push({ stage: 'schematic_labels', error: e.message });
        }

        const consistent = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
        const drc = await eda.sch_Drc.check(true, false, true);
        const overlaps = await eda.sch_Document.checkComponentOverlaps();
        const netlistRaw = await eda.sch_Netlist.getNetlist('JLCEDA');
        await eda.sch_Document.save();

        // Verify every replaced component is still electrically connected in the live netlist!
        const nl = JSON.parse(netlistRaw || '{}');
        const disconnectedAfterEco = [];
        for (const ch of changes) {
          const comp = Object.values(nl.components || {}).find(c => c.props && c.props.Designator === ch.ref);
          const connectedPins = comp ? Object.values(comp.pinInfoMap || {}).filter(pi => pi.net && !pi.net.startsWith('$')).length : 0;
          if (connectedPins < 2) disconnectedAfterEco.push({ ref: ch.ref, connectedPins });
        }

        return {
          applied,
          pinBridges,
          bridgedCount,
          disconnectedAfterEco,
          errors,
          persisted,
          consistent,
          overlapCount: (overlaps?.overlaps || []).length,
          drcErrorCount: (drc || []).filter(d => d.type === 'error').length,
        };
      `;

      const sch = loaded.schematic;
      const idTriple = {
        projectId: loaded.project.uuid,
        schematicName: sch.name,
        pageName: sch.page[0].name,
      };
      const changePayload = ecoChanges.map((c) => {
        const v = verifiedByRef[c.ref];
        c.after = v;
        return {
          ref: c.ref,
          primitiveId: c.primitiveId,
          lib: v.lib,
          name: v.name,
          supplierId: v.supplierId,
          displayValue: c.displayValueAfter || null,
        };
      });
      const annotationUpdates = buckAnnotationUpdates(calcBefore, calcAfter);
      const rep = client.invoke(sid, replaceCode, { id: idTriple, changes: changePayload, pageUuid: sch.page[0].uuid, annotationUpdates }, 120000);
      if (rep.errors.length) {
        throw new Error(`ECO schematic replace failed: ${JSON.stringify(rep.errors)}`);
      }
      updatedParts = updatedParts.map((p) => (verifiedByRef[p.ref] ? { ...verifiedByRef[p.ref], primitiveId: p.primitiveId, pcbZone: p.pcbZone } : p));
      return rep;
    }, { projectPath: manifest.eprj3Path, headless });
  }

  // Update manifest with revised calc & parts
  const targetOutDir = outDir || prevDir;
  fs.mkdirSync(targetOutDir, { recursive: true });
  const revisedManifest = {
    ...manifest,
    revisedAt: new Date().toISOString(),
    calc: calcAfter,
    parts: updatedParts,
  };
  const revisedBom = exportBomFiles(updatedParts, targetOutDir, `${manifest.projectName}_ECO`);
  revisedManifest.bomFiles = revisedBom;
  const revisedManifestPath = path.join(targetOutDir, `${manifest.projectName}_ECO_manifest.json`);
  fs.writeFileSync(revisedManifestPath, JSON.stringify(revisedManifest, null, 2), 'utf8');
  revisedManifest.manifestPath = revisedManifestPath;

  // Step 4: Re-route PCB with upgraded IPC-2152 trace widths & thermal vias (custom router, NO autoRouting!)
  const pcbAfter = await routePowerPcb({
    manifest: revisedManifest,
    eprj3Path: manifest.eprj3Path,
    outDir: targetOutDir,
    edaClient: client,
    headless: liveUi ? false : headless,
    liveUi,
    keepOpen,
    open3d,
  });

  // Step 5: Audit revised board AFTER ECO under new spec
  const auditAfter = auditPowerDesign({
    spec: newSpec,
    calc: calcAfter,
    parts: updatedParts,
    pcbMetrics: pcbAfter.routingMetrics,
    eprj3Path: manifest.eprj3Path,
    edaVerification: pcbAfter.edaVerification,
  });

  const ecoReport = {
    ecoTimestamp: new Date().toISOString(),
    projectName: manifest.projectName,
    eprj3Path: manifest.eprj3Path,
    specBefore: calcBefore.spec,
    specAfter: calcAfter.spec,
    lockedComponentCount: lockedRefs.length,
    lockedRefs,
    changedComponentCount: ecoChanges.length,
    changes: ecoChanges.map((c) => ({
      ref: c.ref,
      role: c.role,
      before: c.before,
      after: c.after ? { supplierId: c.after.supplierId, name: c.after.name, footprint: c.after.footprint, ratings: c.after.ratings } : null,
    })),
    pcbConstraintDelta: {
      minTraceWidthBefore: calcBefore.pcbConstraints.minTraceWidthMil,
      minTraceWidthAfter: calcAfter.pcbConstraints.minTraceWidthMil,
      thermalViasBefore: calcBefore.pcbConstraints.thermalVias,
      thermalViasAfter: calcAfter.pcbConstraints.thermalVias,
    },
    schematicEcoVerification: schRevisionRes,
    pcbEcoVerification: {
      ratlinesTotal: pcbAfter.edaVerification.ratlinesTotal,
      drcCount: pcbAfter.edaVerification.drcCount,
      collisionCount: pcbAfter.bodyClearanceVerification?.collisionCount ?? 0,
      failedConnections: pcbAfter.routingMetrics?.failedConnections?.length ?? 0,
      acuteAngles: pcbAfter.routingMetrics?.routingQuality?.totalAcuteCount ?? 0,
      oddAngles: pcbAfter.routingMetrics?.routingQuality?.oddAngleCount ?? 0,
      remainingDangling: pcbAfter.formatIntegrity?.remainingDangling ?? 0,
      officialFormatValidation: pcbAfter.formatIntegrity?.officialFormatValidation || null,
      routingMetrics: pcbAfter.routingMetrics,
    },
    auditBeforeUnderNewSpec: auditBeforeUnderNewSpec.summary,
    auditAfterUnderNewSpec: auditAfter.summary,
    beforeFindings: auditBeforeUnderNewSpec.findings,
    afterFindings: auditAfter.findings,
  };
  const ecoGate = evaluateEcoGate(ecoReport);
  ecoReport.gatePassed = ecoGate.ok;
  ecoReport.gateFailures = ecoGate.failures;

  const ecoJsonPath = path.join(targetOutDir, `${manifest.projectName}_ECO_report.json`);
  const ecoMdPath = path.join(targetOutDir, `${manifest.projectName}_ECO_report.md`);
  fs.writeFileSync(ecoJsonPath, JSON.stringify(ecoReport, null, 2), 'utf8');
  fs.writeFileSync(ecoMdPath, renderEcoMarkdown(ecoReport), 'utf8');
  ecoReport.ecoJsonPath = ecoJsonPath;
  ecoReport.ecoMdPath = ecoMdPath;
  return ecoReport;
}

function renderEcoMarkdown(eco) {
  const lines = [
    `# PowerEDA 增量改版（ECO）量化对比报告 — ${eco.projectName}`,
    '',
    `- **工程路径**：\`${eco.eprj3Path}\``,
    `- **规格变更**：输出 ${eco.specBefore.vout}V / ${eco.specBefore.iout}A → **${eco.specAfter.vout}V / ${eco.specAfter.iout}A**`,
    `- **锁定约束**：保留 **${eco.lockedComponentCount}** 个未受影响器件位号与连线（\`${eco.lockedRefs.join(', ')}\`），精准增量替换 **${eco.changedComponentCount}** 个器件`,
    '',
    '## 1. 增量替换器件清单（保留 Unique ID 与 PCB 关联）',
    '| 位号 | 角色 | 改版前器件 | 改版后器件 |',
    '|---|---|---|---|',
  ];
  for (const c of eco.changes) {
    lines.push(`| ${c.ref} | ${c.role} | \`${c.before.supplierId}\` ${c.before.name} | \`${c.after?.supplierId}\` ${c.after?.name} |`);
  }
  lines.push(
    '',
    '## 2. PCB 载流与散热约束联动更新',
    `- 功率干线要求线宽变化：\`${JSON.stringify(eco.pcbConstraintDelta.minTraceWidthBefore)}\` → \`${JSON.stringify(eco.pcbConstraintDelta.minTraceWidthAfter)}\``,
    `- 实测自定义布线复验：飞线 = **${eco.pcbEcoVerification.ratlinesTotal}**，DRC 错误 = **${eco.pcbEcoVerification.drcCount}**，热过孔 = **${eco.pcbEcoVerification.routingMetrics.thermalViasPlaced}** 个`,
    '',
    '## 3. 新规格下改版前后电源专项审查对比',
    '| 指标 | 改版前（原板扛新规格） | 改版后（ECO 升级后） |',
    '|---|---|---|',
    `| 总体结论 | \`${eco.auditBeforeUnderNewSpec.verdict}\` | \`${eco.auditAfterUnderNewSpec.verdict}\` |`,
    `| 🔴 严重问题 (CRITICAL) | **${eco.auditBeforeUnderNewSpec.critical}** | **${eco.auditAfterUnderNewSpec.critical}** |`,
    `| 🟡 警告 (WARNING) | ${eco.auditBeforeUnderNewSpec.warning} | ${eco.auditAfterUnderNewSpec.warning} |`,
    `| 🟢 通过 (PASS) | ${eco.auditBeforeUnderNewSpec.pass} | ${eco.auditAfterUnderNewSpec.pass} |`,
    ''
  );
  return lines.join('\n');
}

module.exports = { computeEcoPlan, evaluateEcoGate, revisePowerProject, renderEcoMarkdown };
