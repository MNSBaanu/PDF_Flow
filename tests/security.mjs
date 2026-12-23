import { createServer } from 'vite';
import { chromium } from 'playwright';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import assert from 'node:assert/strict';

const server = await createServer({
  server: { host: '127.0.0.1', port: 5198, strictPort: true },
  plugins: [{
    name: 'isolated-test-auth',
    enforce: 'pre',
    transform(_, id) {
      if (id.endsWith('/src/api/supabaseClient.js')) return `
        export const isSupabaseConfigured = false;
        export const supabase = { auth: {
          async getSession() { return {data:{session: window.testUser ? {user:{id:window.testUser}} : null}}; },
          onAuthStateChange() { return {data:{subscription:{unsubscribe(){}}}}; }
        }};
      `;
    },
  }],
});
await server.listen();
const browser = await chromium.launch();
try {
  const pdf = await PDFDocument.create();
  const src = pdf.addPage([300, 300]);
  src.drawText('SECRET', { x: 30, y: 240, size: 20 });
  src.drawText('Visible', { x: 30, y: 140, size: 20 });
  pdf.setTitle('Original secret title');
  // Text that is drawn on the page but stored outside its content.
  const form = await PDFDocument.create();
  const sheet = form.addPage([300, 400]);
  const fields = form.getForm();
  const addText = (id, value, x, y, width = 100) => {
    const field = fields.createTextField(id);
    field.setText(value);
    field.addToPage(sheet, { x, y, width, height: 24 });
    return field;
  };
  addText('match', 'My Secret', 20, 360);
  addText('other', 'Visible', 160, 360);
  const stale = addText('stale', 'SECRET', 20, 320);
  fields.updateFieldAppearances();
  stale.acroField.dict.set(PDFName.of('V'), PDFString.of('changed'));
  const choice = fields.createDropdown('choice');
  choice.addOptions(['Secret', 'Other']);
  choice.select('Secret');
  choice.addToPage(sheet, { x: 160, y: 320, width: 100, height: 24 });
  [...'SECRET'].forEach((letter, index) => addText(`letter${index}`, letter, 20 + index * 26, 280, 24));
  const stampFont = await form.embedFont('Helvetica');
  const addStamp = (label, y) => {
    const appearance = form.context.register(form.context.stream(`BT /F 14 Tf 4 7 Td (${label}) Tj ET`, {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 24], Resources: { Font: { F: stampFont.ref } },
    }));
    sheet.node.addAnnot(form.context.register(form.context.obj({
      Type: 'Annot', Subtype: 'Stamp', Rect: [20, y, 120, y + 24], F: 4, AP: { N: appearance },
    })));
  };
  addStamp('By Secret', 240);
  addStamp('Approved', 200);
  const formBytes = [...await form.save()];
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:5198/');
  const results = await page.evaluate(async raw => {
    const bytes = Uint8Array.from(raw);
    const { buildPdf } = await import('/src/lib/pdf/exportPdf.js');
    const { loadPdfJs } = await import('/src/lib/pdf/pdfjs.js');
    const { createRedaction } = await import('/src/lib/pdf/elements.js');
    const { runAdvancedTool } = await import('/src/lib/pdf/advancedTools.js');
    const store = await import('/src/lib/pdf/documentStore.js');
    const source = { id: 'one', bytes };
    const mark = createRedaction({ x: 15, y: 20 }, { x: 160, y: 80 }, { fill: '#000000' });
    const docPage = { srcId: 'one', index: 0, w: 300, h: 300, elements: [mark], rotation: 0 };
    const redacted = await buildPdf([source], [docPage]);
    const file = new File([bytes], 'sample.pdf');
    const search = await runAdvancedTool('smart-redact', [file], { term: 'secret' });
    const checks = [];
    for (const data of [redacted, search.data]) {
      const doc = await loadPdfJs(data);
      const sheet = await doc.getPage(1);
      const viewport = sheet.getViewport({ scale: 1 });
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 300;
      const ctx = canvas.getContext('2d');
      await sheet.render({ canvasContext: ctx, viewport }).promise;
      const pixels = ctx.getImageData(25, 135, 100, 35).data;
      checks.push({
        text: (await sheet.getTextContent()).items.length,
        black: ctx.getImageData(45, 51, 1, 1).data[0] < 10,
        visible: pixels.some((value, i) => i % 4 === 0 && value < 80),
        titleRemoved: (await doc.getMetadata()).info.Title !== 'Original secret title',
      });
      await doc.loadingTask.destroy();
    }
    window.testUser = 'alice';
    const id = await store.createDocument('confidential.pdf', [source]);
    await store.saveDocumentDraft(id, [docPage]);
    window.testUser = 'bob';
    const other = await store.getDocument(id);
    const list = await store.listDocumentDrafts();
    await store.clearDocumentDrafts();
    window.testUser = 'alice';
    const own = await store.listDocumentDrafts();
    return { checks, other, list, count: own.length };
  }, [...await pdf.save()]);
  assert.deepEqual(results.checks, Array(2).fill({ text: 0, black: true, visible: true, titleRemoved: true }));
  assert.equal(results.other, null);
  assert.equal(results.list.length, 0);
  assert.equal(results.count, 1);
  const boxes = await page.evaluate(async raw => {
    const { runAdvancedTool } = await import('/src/lib/pdf/advancedTools.js');
    const { loadPdfJs } = await import('/src/lib/pdf/pdfjs.js');
    const { data } = await runAdvancedTool('smart-redact', [new File([Uint8Array.from(raw)], 'form.pdf')], { term: 'secret' });
    const doc = await loadPdfJs(data);
    const output = await doc.getPage(1);
    const canvas = document.createElement('canvas');
    canvas.width = 300; canvas.height = 400;
    const context = canvas.getContext('2d');
    await output.render({ canvasContext: context, viewport: output.getViewport({ scale: 1 }) }).promise;
    // Share of black pixels inside each field, given in PDF coordinates.
    const dark = (x, y, w = 100) => {
      const pixels = context.getImageData(x, 400 - y - 24, w, 24).data;
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 60) count++;
      return count / (w * 24);
    };
    const result = {
      match: dark(20, 360), other: dark(160, 360), stale: dark(20, 320), choice: dark(160, 320),
      letters: dark(20, 280, 154), stamp: dark(20, 240), approved: dark(20, 200),
    };
    await doc.loadingTask.destroy();
    return result;
  }, formBytes);
  for (const id of ['match', 'stale', 'choice', 'letters', 'stamp']) assert.ok(boxes[id] > 0.98, `${id} must be covered (${boxes[id]})`);
  for (const id of ['other', 'approved']) assert.ok(boxes[id] > 0.01 && boxes[id] < 0.5, `${id} must stay readable (${boxes[id]})`);
  console.log('Both redaction exports and account separation passed.');
} finally {
  await browser.close();
  await server.close();
}
