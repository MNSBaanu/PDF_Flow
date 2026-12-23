import { PDFArray, PDFDict, PDFDocument, PDFName, PDFObjectCopier, PDFRef, PDFStream } from 'pdf-lib';
import { loadPdfJs } from './pdfjs';

const name = PDFName.of;

// PDF.js names an annotation after its object reference, for example "12R".
const annotationId = (ref) => `${ref.objectNumber}R${ref.generationNumber || ''}`;

function normalAppearance(annotation) {
  const normal = annotation.lookupMaybe(name('AP'), PDFDict)?.lookup(name('N'));
  if (normal instanceof PDFStream) return normal;
  const state = annotation.lookup(name('AS'));
  const selected = normal instanceof PDFDict && state instanceof PDFName ? normal.lookup(state) : null;
  return selected instanceof PDFStream ? selected : null;
}

// Reads the text that annotations actually draw. PDF.js does not expose it for
// stamps, signatures and buttons, and a form field can display something other
// than its stored value. Each appearance is placed on its own temporary page.
// Returns null when the file cannot be inspected, for example when encrypted.
export async function readAppearanceText(bytes) {
  let probeDoc;
  try {
    const source = await PDFDocument.load(bytes);
    const probe = await PDFDocument.create();
    const copier = PDFObjectCopier.for(source.context, probe.context);
    const formResources = source.catalog.lookupMaybe(name('AcroForm'), PDFDict)?.lookupMaybe(name('DR'), PDFDict);
    const ids = [];
    for (const page of source.getPages()) {
      const annotations = page.node.lookup(name('Annots'));
      if (!(annotations instanceof PDFArray)) continue;
      for (const ref of annotations.asArray()) {
        const annotation = source.context.lookup(ref);
        if (!(ref instanceof PDFRef) || !(annotation instanceof PDFDict)) continue;
        const appearance = normalAppearance(annotation);
        if (!appearance) continue;
        const form = copier.copy(appearance);
        form.dict.set(name('Subtype'), name('Form'));
        const resources = formResources ? copier.copy(formResources) : probe.context.obj({});
        resources.set(name('XObject'), probe.context.obj({ Appearance: probe.context.register(form) }));
        const { node } = probe.addPage();
        node.set(name('MediaBox'), probe.context.obj([-14400, -14400, 14400, 14400]));
        node.set(name('Resources'), resources);
        node.set(name('Contents'), probe.context.register(probe.context.stream('/Appearance Do')));
        ids.push(annotationId(ref));
      }
    }
    const texts = new Map();
    if (!ids.length) return texts;
    probeDoc = await loadPdfJs(await probe.save());
    for (const [index, id] of ids.entries()) {
      const page = await probeDoc.getPage(index + 1);
      const { items } = await page.getTextContent();
      texts.set(id, items.map((item) => item.str).join(''));
      page.cleanup();
    }
    return texts;
  } catch {
    return null;
  } finally {
    await probeDoc?.loadingTask.destroy();
  }
}

function storedText(data) {
  const texts = [];
  if (data.fieldType === 'Tx') texts.push(data.fieldValue);
  if (data.fieldType === 'Ch') {
    const values = [data.fieldValue].flat();
    // A list box shows all of its options, a dropdown only the selected one.
    const shown = data.options.filter((option) => !data.combo || values.includes(option.exportValue));
    texts.push(...values, ...shown.map((option) => option.displayValue));
  }
  if (data.subtype === 'FreeText') texts.push(data.contentsObj?.str);
  if (data.textContent) texts.push(data.textContent.join(''));
  return texts.filter((text) => typeof text === 'string' && text);
}

const mayDrawText = (data) => data.subtype === 'Stamp' || data.fieldType === 'Sig' || data.pushButton;

// Left to right, top to bottom, so a word typed into one box per letter reads in order.
function inReadingOrder(entries) {
  const rows = [];
  for (const entry of [...entries].sort((a, b) => a.box.y - b.box.y)) {
    const row = rows.at(-1);
    if (row && entry.box.y - row[0].box.y < row[0].box.h / 2) row.push(entry);
    else rows.push([entry]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.box.x - b.box.x));
}

// Lists the visible annotations of a page with their text and position on the
// canvas. `unreadable` marks those that may draw text which could not be read.
export async function getAnnotationTexts(page, viewport, appearanceText) {
  const annotations = await page.getAnnotations({ intent: 'display' });
  const entries = annotations.filter((data) => !data.hidden && data.rect).map((data) => {
    const [left, bottom, right, top] = data.rect;
    const [x1, y1] = viewport.convertToViewportPoint(left, bottom);
    const [x2, y2] = viewport.convertToViewportPoint(right, top);
    const drawn = appearanceText?.get(data.id);
    return {
      box: { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) },
      texts: [...new Set([drawn, ...storedText(data)].filter(Boolean))],
      unreadable: drawn === undefined && data.hasAppearance && mayDrawText(data),
    };
  });
  return inReadingOrder(entries);
}
