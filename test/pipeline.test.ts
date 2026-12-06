import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, PDFName, degrees, rgb } from '@cantoo/pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { run, LabelslotError, INTEGRATED_MESSAGE } from '../src/pipeline.ts';
import { labelBox, mm, pt, type Box, type Sheet } from '../src/geometry.ts';
import { findSheet } from '../src/sheets.ts';
import { measure } from '../src/measure.ts';
import { makeLabelPdf } from './fixtures.ts';

const ll04 = findSheet('ll04');
const sixByFour = findSheet('6x4');

/** Grow a Box by `mm` on every side. */
function grow(box: Box, mmAmount: number): Box {
  return { x: box.x - mmAmount, y: box.y - mmAmount, w: box.w + 2 * mmAmount, h: box.h + 2 * mmAmount };
}

function within(bbox: Box, container: Box, msg: string): void {
  assert.ok(bbox.x >= container.x, `${msg}: left ${bbox.x} < ${container.x}`);
  assert.ok(bbox.y >= container.y, `${msg}: top ${bbox.y} < ${container.y}`);
  assert.ok(bbox.x + bbox.w <= container.x + container.w, `${msg}: right ${bbox.x + bbox.w} > ${container.x + container.w}`);
  assert.ok(bbox.y + bbox.h <= container.y + container.h, `${msg}: bottom ${bbox.y + bbox.h} > ${container.y + container.h}`);
}

test('plain fixture, ll04 pos 2: one output page, ink lands within the label + 1mm', async () => {
  const pdf = await makeLabelPdf();
  const { pdf: outPdf, report } = await run([pdf], { sheet: ll04, pos: 2, createCanvas });

  const outDoc = await PDFDocument.load(outPdf);
  assert.equal(outDoc.getPages().length, 1);

  const remeasured = await measure(outPdf, 0, { createCanvas });
  assert.ok(remeasured.bbox);
  within(remeasured.bbox, grow(labelBox(ll04, 2), 1), 'plain fixture bbox');

  assert.equal(report.length, 1);
  assert.equal(report[0].position, 2);
  assert.equal(report[0].outputPage, 0);
});

test('pages: 5 fixture, ll04 pos 3: spills to a second output page at positions 3,4 then 1,2,3', async () => {
  const pdf = await makeLabelPdf({ pages: 5 });
  const { pdf: outPdf, report } = await run([pdf], { sheet: ll04, pos: 3, createCanvas });

  const outDoc = await PDFDocument.load(outPdf);
  assert.equal(outDoc.getPages().length, 2);

  assert.deepEqual(report.map((r) => r.outputPage), [0, 0, 1, 1, 1]);
  assert.deepEqual(report.map((r) => r.position), [3, 4, 1, 2, 3]);
});

test('skip 2,3 on ll04 pos 1: three labels fill 1, 4, then 1 of a fresh sheet', async () => {
  const pdf = await makeLabelPdf({ pages: 3 });
  const { report } = await run([pdf], { sheet: ll04, pos: 1, skip: [2, 3], createCanvas });

  assert.deepEqual(report.map((r) => r.outputPage), [0, 0, 1]);
  assert.deepEqual(report.map((r) => r.position), [1, 4, 1]);
});

test('two inputs on 6x4: one page per label, a landscape label rotates and is centred', async () => {
  const pdfA = await makeLabelPdf({ pages: 1 });
  // Landscape: too wide for the portrait label but fits once turned 90 degrees.
  const pdfB = await makeLabelPdf({ pages: 2, label: { x: 15, y: 16, w: 125.2, h: 80.2 } });
  const { pdf: outPdf, report } = await run([pdfA, pdfB], { sheet: sixByFour, createCanvas });

  const outDoc = await PDFDocument.load(outPdf);
  const pages = outDoc.getPages();
  assert.equal(pages.length, 3);
  assert.equal(report.length, 3);

  assert.equal(report[0].placement.rotate, 0);
  assert.equal(report[1].placement.rotate, 90);

  for (let i = 0; i < 3; i++) {
    const size = pages[i].getSize();
    const rotated = report[i].placement.rotate === 90;
    const [expectW, expectH] = rotated ? [432, 288] : [288, 432];
    assert.ok(Math.abs(size.width - expectW) < 1e-6, `page ${i} width`);
    assert.ok(Math.abs(size.height - expectH) < 1e-6, `page ${i} height`);

    const remeasured = await measure(outPdf, i, { createCanvas });
    assert.ok(remeasured.bbox);
    const pageMm = { w: mm(size.width), h: mm(size.height) };
    const centreX = remeasured.bbox.x + remeasured.bbox.w / 2;
    const centreY = remeasured.bbox.y + remeasured.bbox.h / 2;
    assert.ok(Math.abs(centreX - pageMm.w / 2) < 1, `page ${i} not centred horizontally: ${centreX} vs ${pageMm.w / 2}`);
    assert.ok(Math.abs(centreY - pageMm.h / 2) < 1, `page ${i} not centred vertically: ${centreY} vs ${pageMm.h / 2}`);
  }
});

test('integrated fixture: LabelslotError containing INTEGRATED_MESSAGE', async () => {
  const pdf = await makeLabelPdf({ integrated: true });
  await assert.rejects(
    async () => run([pdf], { sheet: ll04, createCanvas }),
    (err: unknown) => {
      assert.ok(err instanceof LabelslotError);
      assert.ok((err as Error).message.includes(INTEGRATED_MESSAGE));
      return true;
    },
  );
});

test('rotate: 90 fixture: LabelslotError mentioning rotation', async () => {
  const pdf = await makeLabelPdf({ rotate: 90 });
  await assert.rejects(async () => run([pdf], { sheet: ll04, createCanvas }), /rotation/i);
});

test('assumePosition skips measurement (createCanvas throws if called) and still lands within the label + 1mm', async () => {
  const pdf = await makeLabelPdf();
  const throwingCreateCanvas = () => {
    throw new Error('createCanvas must not be called when assumePosition is set');
  };
  const { pdf: outPdf } = await run([pdf], {
    sheet: ll04,
    pos: 2,
    assumePosition: 1,
    createCanvas: throwingCreateCanvas,
  });

  const remeasured = await measure(outPdf, 0, { createCanvas });
  assert.ok(remeasured.bbox);
  within(remeasured.bbox, grow(labelBox(ll04, 2), 1), 'assumePosition bbox');
});

test('relocated-label fixture lands within labelBox(ll04, 1) + 1mm', async () => {
  const label: Box = { x: 110, y: 130, w: 80.2, h: 125.2 };
  const pdf = await makeLabelPdf({ label });
  const { pdf: outPdf } = await run([pdf], { sheet: ll04, pos: 1, createCanvas });

  const remeasured = await measure(outPdf, 0, { createCanvas });
  assert.ok(remeasured.bbox);
  within(remeasured.bbox, grow(labelBox(ll04, 1), 1), 'relocated-label bbox');
});

test('too-large: oversized label on ll04 rejects as a detection failure, not a large label', async () => {
  const pdf = await makeLabelPdf({ label: { x: 10, y: 10, w: 110, h: 150 } });
  const { bbox } = await measure(pdf, 0, { createCanvas });
  assert.ok(bbox);

  await assert.rejects(
    async () => run([pdf], { sheet: ll04, createCanvas }),
    (err: unknown) => {
      assert.ok(err instanceof LabelslotError);
      const msg = (err as Error).message;
      assert.match(msg, /detection failed/);
      assert.ok(msg.includes(`${bbox.w.toFixed(1)}x${bbox.h.toFixed(1)}mm`), `message missing measured size: ${msg}`);
      assert.ok(msg.includes('99.1x139mm'), `message missing label size: ${msg}`);
      return true;
    },
  );
});

test('too-large with --allow-scale: succeeds, shrinks, and warns about 203 dpi scanning', async () => {
  const pdf = await makeLabelPdf({ label: { x: 10, y: 10, w: 110, h: 150 } });
  const { report } = await run([pdf], { sheet: ll04, allowScale: true, createCanvas });

  assert.equal(report.length, 1);
  assert.ok(report[0].placement.scale < 1, `expected scale < 1, got ${report[0].placement.scale}`);
  assert.ok(
    report[0].placement.warnings.some((w) => /203 dpi/.test(w)),
    `expected a 203 dpi warning, got ${JSON.stringify(report[0].placement.warnings)}`,
  );
});

test('a Buffer input is left untouched by run(), and the same Uint8Array can be run() twice', async () => {
  const bytes = await makeLabelPdf();
  const buf = Buffer.from(bytes);
  const { report: report1 } = await run([buf], { sheet: ll04, pos: 2, createCanvas });
  assert.equal(report1.length, 1);
  // pdf.js transfers/detaches the array it's handed, truncating it to length 0; the pipeline's
  // `new Uint8Array(bytes)` copy (mirroring measure.ts) must leave the caller's buffer intact.
  assert.equal(buf.length, bytes.length);

  // A second run() on the same (uncopied, un-detached) input must also succeed.
  const { report: report2 } = await run([bytes], { sheet: ll04, pos: 3, createCanvas });
  assert.equal(report2.length, 1);
  assert.equal(report2[0].position, 3);
});

test('CropBox differing from MediaBox rejects', async () => {
  const bytes = await makeLabelPdf();
  const doc = await PDFDocument.load(bytes);
  doc.getPages()[0].setCropBox(10, 10, 400, 600);
  const modified = await doc.save();

  await assert.rejects(async () => run([modified], { sheet: ll04, createCanvas }), /CropBox/);
});

/** Count dark pixels of output page 0 inside a mm rectangle (72 dpi render). */
async function darkPixels(pdf: Uint8Array, r: Box): Promise<number> {
  const task = getDocument({ data: new Uint8Array(pdf) });
  const doc = await task.promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 1 });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ viewport, canvas: canvas as unknown as HTMLCanvasElement }).promise;
  const k = 72 / 25.4;
  const { data } = canvas.getContext('2d').getImageData(Math.floor(r.x * k), Math.floor(r.y * k), Math.ceil(r.w * k), Math.ceil(r.h * k));
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] < 200) n++;
  await task.destroy();
  return n;
}

test('opaque white source backgrounds do not paint over earlier labels', async () => {
  const pdf = await makeLabelPdf({ pages: 3, whiteBackground: true });
  const { pdf: out } = await run([pdf], { sheet: ll04, skip: [2], createCanvas }); // positions 1, 3, 4
  const b1 = labelBox(ll04, 1);
  const inkBottom = b1.y + (b1.h - 125.6) / 2 + 125.6; // bottom border of label 1
  const n = await darkPixels(out, { x: b1.x, y: inkBottom - 0.8, w: b1.w, h: 1.2 });
  assert.ok(n > 100, `label 1 bottom border was painted over (${n} dark pixels)`);
});

test('nudge on rotated 6x4 output: +x moves the label right and +y down as displayed (drawn space: -y\' and +x\')', async () => {
  // A 150x90mm landscape label only fits 6x4 turned.
  const pdf = await makeLabelPdf({ label: { x: 20, y: 20, w: 150, h: 90 } });
  const at = async (nudge: { x: number; y: number }) => {
    const { pdf: out, report } = await run([pdf], { sheet: sixByFour, nudge, createCanvas });
    assert.equal(report[0].placement.rotate, 90);
    const m = await measure(out, 0, { createCanvas, dpi: 300 });
    assert.ok(m.bbox);
    return m.bbox;
  };
  const base = await at({ x: 0, y: 0 });
  const right = await at({ x: 2, y: 0 });
  const down = await at({ x: 0, y: 3 });
  // measure() renders the drawn page (rotation 0): displayed X = H' - y', displayed Y = x'.
  assert.ok(Math.abs(right.y - (base.y - 2)) < 0.2 && Math.abs(right.x - base.x) < 0.2, `right: ${JSON.stringify([base, right])}`);
  assert.ok(Math.abs(down.x - (base.x + 3)) < 0.2 && Math.abs(down.y - base.y) < 0.2, `down: ${JSON.stringify([base, down])}`);
});

test('first label with every position from the start used: LabelslotError, nothing written', async () => {
  const pdf = await makeLabelPdf();
  for (const [sheet, pos, skip] of [
    [ll04, 4, [4]],
    [ll04, 1, [1, 2, 3, 4]],
    [sixByFour, 1, [1]],
  ] as [Sheet, number, number[]][]) {
    await assert.rejects(run([pdf], { sheet, pos, skip, createCanvas }), (e: Error) => e instanceof LabelslotError && /No free position at or after/.test(e.message));
  }
});

test('later labels still spill to a fresh sheet and --used applies to the first sheet only', async () => {
  const { report } = await run([await makeLabelPdf({ pages: 3 })], { sheet: ll04, pos: 3, skip: [4, 1], createCanvas });
  assert.deepEqual(report.map((r) => [r.outputPage, r.position]), [[0, 3], [1, 1], [1, 2]]);
});

test('start position outside the sheet is a LabelslotError', async () => {
  await assert.rejects(run([await makeLabelPdf()], { sheet: ll04, pos: 5, createCanvas }), (e: Error) => e instanceof LabelslotError && /start position 5/.test(e.message));
});

test('annotation appearances do not count as ink', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([pt(210), pt(297)]);
  page.drawRectangle({ x: pt(20), y: pt(200), width: pt(60), height: pt(60), color: rgb(0, 0, 0) });
  const ctx = doc.context;
  const ap = ctx.register(ctx.stream('0 0 50 50 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 50, 50] }));
  const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [400, 700, 450, 750], F: 4, AP: { N: ap } }));
  page.node.set(PDFName.of('Annots'), ctx.obj([annot]));
  const m = await measure(await doc.save(), 0, { createCanvas });
  assert.ok(m.bbox && m.bbox.x + m.bbox.w < 100, `annotation counted as ink: ${JSON.stringify(m.bbox)}`);
});

test('empty-password encrypted input works and lands in the label; a real password gives a LabelslotError', async () => {
  const mk = async (userPassword: string) => {
    const doc = await PDFDocument.load(await makeLabelPdf());
    doc.encrypt({ userPassword, ownerPassword: 'owner', permissions: {} });
    return doc.save();
  };
  const { pdf: out } = await run([await mk('')], { sheet: ll04, createCanvas });
  const m = await measure(out, 0, { createCanvas });
  assert.ok(m.bbox);
  within(m.bbox, grow(labelBox(ll04, 1), 1), 'decrypted output bbox');
  await assert.rejects(run([await mk('secret')], { sheet: ll04, createCanvas }), (e: Error) => e instanceof LabelslotError && /input 1 is password-protected/.test(e.message));
});

test('/UserUnit != 1 is refused naming the page; /Rotate 360 counts as 0', async () => {
  const doc = await PDFDocument.load(await makeLabelPdf());
  doc.getPage(0).node.set(PDFName.of('UserUnit'), doc.context.obj(2));
  await assert.rejects(run([await doc.save()], { sheet: ll04, createCanvas }), /input 1, page 1: \/UserUnit/);
  const doc2 = await PDFDocument.load(await makeLabelPdf());
  doc2.getPage(0).setRotation(degrees(360));
  await run([await doc2.save()], { sheet: ll04, createCanvas });
});
