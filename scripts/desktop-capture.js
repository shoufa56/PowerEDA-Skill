'use strict';

/**
 * Real JLCEDA Pro Desktop Renderer & True Component Bounding-Box Auditor.
 *
 * Launches a VISIBLE (headless: false) JLCEDA Pro desktop session on a target .eprj3,
 * zooms to fit, captures REAL JLCEDA Pro canvas screenshots (via getCurrentRenderedAreaImage)
 * for BOTH Schematic and PCB, and queries native `getPrimitivesBBox` on EVERY component
 * to expose ANY real physical body overlap or tight hand-soldering gap!
 */

const fs = require('fs');
const path = require('path');
const { EdaClient } = require('../lib/eda/client');

function bboxGap(a, b) {
  const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
  const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
  if (dx === 0 && dy === 0) {
    // Overlapping! Return negative overlap depth
    const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
    const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
    return -Number(Math.min(ox, oy).toFixed(1));
  }
  return Number(Math.hypot(dx, dy).toFixed(1));
}

async function captureRealDesktopViews({ eprj3Path, projectId = null, outDir, prefix }) {
  fs.mkdirSync(outDir, { recursive: true });
  const client = new EdaClient();

  return client.withSession(async (sid) => {
    const loaded = client.waitProjectLoaded(sid, 45000, projectId);

    const code = `
      const { schPageUuid, pcbUuid } = __CLI__.args;
      async function blobToBase64(blob) {
        if (!blob) return null;
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return btoa(bin);
      }

      const out = { sch: null, pcb: null };

      // 1. Capture REAL Schematic PNG (via native sch_ManufactureData.getPngFile!) & true symbol BBoxes
      if (schPageUuid) {
        const tab = await eda.dmt_EditorControl.openDocument(schPageUuid);
        await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000);
        await eda.dmt_EditorControl.activateDocument(tab);
        await eda.dmt_EditorControl.zoomToAllPrimitives(tab);
        await new Promise(r => setTimeout(r, 1000));
        let imgBlob = null;
        try {
          imgBlob = await eda.sch_ManufactureData.getPngFile('sch.png', { width: 2200 });
        } catch {}
        if (!imgBlob || imgBlob.size < 2000) {
          imgBlob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tab);
        }
        const comps = (await eda.sch_PrimitiveComponent.getAll()) || [];
        const boxes = [];
        for (const c of comps) {
          const cid = c.getState_PrimitiveId();
          const ref = c.getState_Designator ? c.getState_Designator() : '';
          if (!ref || ref.startsWith('GND') || ref.startsWith('VCC')) continue;
          let bbox = null;
          try { bbox = await eda.sch_Primitive.getPrimitivesBBox([cid]); } catch {}
          boxes.push({
            ref,
            x: c.getState_X(),
            y: c.getState_Y(),
            rot: c.getState_Rotation ? c.getState_Rotation() : 0,
            bbox,
          });
        }
        const overlaps = await eda.sch_Document.checkComponentOverlaps();
        out.sch = {
          mime: imgBlob ? imgBlob.type : null,
          size: imgBlob ? imgBlob.size : 0,
          base64: await blobToBase64(imgBlob),
          boxes,
          overlaps: overlaps?.overlaps || [],
        };
      }

      // 2. Capture REAL PCB canvas & true footprint BBoxes (pads + silkscreen + body!)
      if (pcbUuid) {
        const tab = await eda.dmt_EditorControl.openDocument(pcbUuid);
        await eda.dmt_EditorControl.waitForDocumentReady(tab, 60000);
        await eda.dmt_EditorControl.activateDocument(tab);
        await eda.dmt_EditorControl.zoomToAllPrimitives(tab);
        await new Promise(r => setTimeout(r, 2000));
        const imgBlob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tab);
        const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
        const boxes = [];
        for (const c of comps) {
          const cid = c.getState_PrimitiveId();
          const ref = c.getState_Designator ? c.getState_Designator() : '';
          let bbox = null;
          try { bbox = await eda.pcb_Primitive.getPrimitivesBBox([cid]); } catch {}
          const x = c.getState_X(), y = c.getState_Y(), rot = c.getState_Rotation ? c.getState_Rotation() : 0;
          boxes.push({
            ref,
            name: c.getState_Name ? c.getState_Name() : '',
            x, y, rot,
            bbox,
            widthMil: bbox ? Number((bbox.maxX - bbox.minX).toFixed(1)) : null,
            heightMil: bbox ? Number((bbox.maxY - bbox.minY).toFixed(1)) : null,
          });
        }
        out.pcb = {
          mime: imgBlob ? imgBlob.type : null,
          size: imgBlob ? imgBlob.size : 0,
          base64: await blobToBase64(imgBlob),
          boxes,
        };
      }
      return out;
    `;

    const res = client.invoke(sid, code, {
      schPageUuid: loaded.schematic?.page?.[0]?.uuid || null,
      pcbUuid: loaded.pcb?.uuid || null,
    }, 150000);

    const summary = { eprj3Path, schPng: null, pcbPng: null, schOverlaps: [], pcbCollisions: [], pcbTightPairs: [], pcbBoxes: [], schBoxes: [] };

    if (res.sch?.base64) {
      const p = path.join(outDir, `${prefix}_real_sch.png`);
      fs.writeFileSync(p, Buffer.from(res.sch.base64, 'base64'));
      summary.schPng = p;
      summary.schOverlaps = res.sch.overlaps || [];
      summary.schBoxes = res.sch.boxes || [];
    }
    if (res.pcb?.base64) {
      const p = path.join(outDir, `${prefix}_real_pcb.png`);
      fs.writeFileSync(p, Buffer.from(res.pcb.base64, 'base64'));
      summary.pcbPng = p;
      const boxes = (res.pcb.boxes || []).filter((b) => b.bbox);
      summary.pcbBoxes = boxes;
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const gap = bboxGap(boxes[i].bbox, boxes[j].bbox);
          if (gap <= 0) {
            summary.pcbCollisions.push({ a: boxes[i].ref, b: boxes[j].ref, overlapMil: -gap });
          } else if (gap < 40) {
            summary.pcbTightPairs.push({ a: boxes[i].ref, b: boxes[j].ref, gapMil: gap });
          }
        }
      }
      summary.pcbCollisions.sort((a, b) => b.overlapMil - a.overlapMil);
      summary.pcbTightPairs.sort((a, b) => a.gapMil - b.gapMil);
    }

    const jsonPath = path.join(outDir, `${prefix}_real_bboxes.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(summary, null, 2), 'utf8');
    return summary;
  }, { projectPath: eprj3Path, headless: false }); // VISIBLE desktop window so WebGL renders crystal-clear!
}

if (require.main === module) {
  const [eprj3Path, outDir, prefix, projectId] = process.argv.slice(2);
  captureRealDesktopViews({ eprj3Path, outDir: outDir || 'tmp/desktop_diag', prefix: prefix || 'capture', projectId: projectId || null })
    .then((s) => {
      console.log(JSON.stringify({
        schPng: s.schPng,
        pcbPng: s.pcbPng,
        schOverlaps: s.schOverlaps.length,
        pcbCollisions: s.pcbCollisions,
        pcbTightPairs: s.pcbTightPairs,
        pcbSizes: s.pcbBoxes.map((b) => ({ ref: b.ref, x: b.x, y: b.y, rot: b.rot, w: b.widthMil, h: b.heightMil })),
      }, null, 2));
    })
    .catch((e) => {
      console.error(e.message || e);
      process.exit(1);
    });
}

module.exports = { captureRealDesktopViews, bboxGap };
