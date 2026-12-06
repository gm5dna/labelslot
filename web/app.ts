// labelslot web UI. Plain DOM, no framework. Browser-only entry point (no node: imports).
// pdf.js needs a worker in the browser; set its URL before the first pipeline run() call.
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;

import { PDFDocument } from '@cantoo/pdf-lib';
import { labelBox, type Align, type Sheet } from '../src/geometry.ts';
import { BUILTIN_SHEETS, findSheet } from '../src/sheets.ts';
import { run, type PageReport } from '../src/pipeline.ts';
import { calibrationPage } from '../src/transform.ts';
import {
  nextUsed,
  toggleUsed,
  willFill,
  savedSummary,
  sheetOptionLabel,
  sizeInInches,
  isDetectionFailure,
  isNoFreePosition,
  cliToUi,
} from './used.ts';

function el<T extends Element = HTMLElement>(id: string): T {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as unknown as T;
}

// ---- tiny localStorage helpers: never let a private-mode/quota failure break the page ----
function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}
function storageKeys(): string[] {
  try {
    return Object.keys(localStorage);
  } catch {
    return [];
  }
}

// ---- used-position persistence, per sheet id ----
type UsedSet = Set<number>;
const usedKey = (sheetId: string): string => `labelslot:used:${sheetId}`;

function loadUsed(sheetId: string): UsedSet {
  const raw = storageGet(usedKey(sheetId));
  if (!raw) return new Set();
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return new Set(arr.filter((n): n is number => typeof n === 'number'));
  } catch {
    /* ignore corrupt storage */
  }
  return new Set();
}
function saveUsed(sheetId: string, used: UsedSet): void {
  storageSet(usedKey(sheetId), JSON.stringify([...used]));
}
const sheetCount = (sheet: Sheet): number => sheet.cols * sheet.rows;

// ---- state ----
type FileEntry = { name: string; bytes: Uint8Array; pages: number };
type Result = { pdf: Uint8Array; report: PageReport[]; sheet: Sheet; usedBefore: UsedSet };

let currentSheet: Sheet = BUILTIN_SHEETS[0];
let usedPositions: UsedSet = loadUsed(currentSheet.id);
let files: FileEntry[] = [];
/** Error-recovery overrides. Cleared when the files or the sheet change. */
let assumePosition: number | undefined;
let allowScale = false;
let result: Result | null = null;

/** Bumped by every change; a run whose value is stale is discarded. */
let changeSeq = 0;
let running = false;
let rerun = false;
let timer: ReturnType<typeof setTimeout> | undefined;

// ---- DOM refs ----
const sheetSelect = el<HTMLSelectElement>('sheet-select');
const gridWrap = el<HTMLDivElement>('grid-wrap');
const gridSvg = el<SVGSVGElement>('grid-svg');
const singlePanel = el<HTMLParagraphElement>('single-panel');
const resetSheetBtn = el<HTMLButtonElement>('reset-sheet');
const printerDetails = el<HTMLDetailsElement>('printer-details');
const printerNameInput = el<HTMLInputElement>('printer-name');
const printerNamesDatalist = el<HTMLDataListElement>('printer-names');
const nudgeXInput = el<HTMLInputElement>('nudge-x');
const nudgeYInput = el<HTMLInputElement>('nudge-y');
const alignSelect = el<HTMLSelectElement>('align-select');
const fileInput = el<HTMLInputElement>('file-input');
const fileListEl = el<HTMLUListElement>('file-list');
const fileNote = el<HTMLParagraphElement>('file-note');
const errorBanner = el<HTMLDivElement>('error-banner');
const noticeBanner = el<HTMLDivElement>('notice-banner');
const saveBtn = el<HTMLButtonElement>('save-btn');
const saveMsg = el<HTMLParagraphElement>('save-msg');
const printNote = el<HTMLParagraphElement>('print-note');
const previewHint = el<HTMLDivElement>('preview-hint');
const previewPages = el<HTMLDivElement>('preview-pages');
const previewStatus = el<HTMLParagraphElement>('preview-status');

const HINT_EMPTY = previewHint.innerHTML; // initial text lives in index.html
const HINT_ERROR = '<p><strong>No preview yet.</strong></p><p>Fix the problem above and the preview will update.</p>';

// ---- sheet select (grouped, vendor names first) ----
function addGroup(label: string, sheets: Sheet[]): void {
  if (sheets.length === 0) return;
  const group = document.createElement('optgroup');
  group.label = label;
  for (const s of sheets) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = sheetOptionLabel(s);
    group.appendChild(opt);
  }
  sheetSelect.appendChild(group);
}
addGroup('A4 label sheets', BUILTIN_SHEETS.filter((s) => sheetCount(s) > 1));
addGroup('Thermal labels', BUILTIN_SHEETS.filter((s) => sheetCount(s) === 1));
sheetSelect.value = currentSheet.id;

// ---- step 2: the clickable sheet ----
const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag: string, attrs: Record<string, string | number> = {}, cls?: string): SVGElement {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (cls) e.setAttribute('class', cls);
  return e;
}

function appendHatchPattern(): void {
  const defs = svgEl('defs');
  const pattern = svgEl('pattern', { id: 'used-hatch', width: 4, height: 4, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  pattern.appendChild(svgEl('rect', { width: 4, height: 4 }, 'hatch-bg'));
  pattern.appendChild(svgEl('line', { x1: 0, y1: 0, x2: 0, y2: 4 }, 'hatch-line'));
  defs.appendChild(pattern);
  gridSvg.appendChild(defs);
}

function totalPages(): number {
  return files.reduce((n, f) => n + f.pages, 0);
}

function renderGrid(focusPos?: number): void {
  const count = sheetCount(currentSheet);
  gridWrap.hidden = count === 1;
  singlePanel.hidden = count !== 1;
  el('s2-title').textContent = count === 1 ? 'Label size' : 'Labels left on this sheet';
  if (count === 1) {
    singlePanel.textContent =
      `${sizeInInches(currentSheet)} thermal label. Rotated automatically if needed. ` +
      "Turn off 'scale to fit' in the printer driver.";
    return;
  }
  gridSvg.textContent = '';
  appendHatchPattern();
  gridSvg.setAttribute('viewBox', `0 0 ${currentSheet.page.w} ${currentSheet.page.h}`);
  gridSvg.appendChild(svgEl('rect', { x: 0, y: 0, width: currentSheet.page.w, height: currentSheet.page.h }, 'sheet-page'));

  const labels = totalPages();
  const fills = willFill(usedPositions, count, labels);
  for (let pos = 1; pos <= count; pos++) {
    const box = labelBox(currentSheet, pos);
    const isUsed = usedPositions.has(pos);
    const fillIdx = fills.indexOf(pos);
    const rect = svgEl('rect', { x: box.x, y: box.y, width: box.w, height: box.h, tabindex: 0, role: 'checkbox' }, 'cell');
    if (isUsed) rect.classList.add('used');
    if (fillIdx >= 0) rect.classList.add('fills');
    rect.setAttribute('aria-checked', String(isUsed));
    rect.setAttribute('aria-label', `Label ${pos}`);
    const toggle = (): void => {
      usedPositions = toggleUsed(usedPositions, pos);
      saveUsed(currentSheet.id, usedPositions);
      changed();
      renderGrid(pos);
    };
    rect.addEventListener('click', toggle);
    rect.addEventListener('keydown', (e) => {
      const k = (e as KeyboardEvent).key;
      if (k === 'Enter' || k === ' ') {
        e.preventDefault();
        toggle();
      }
    });
    gridSvg.appendChild(rect);
    if (pos === focusPos) rect.focus();

    const text = isUsed ? 'used' : fillIdx >= 0 ? (totalPages() > 1 ? `Label ${fillIdx + 1}` : 'next') : '';
    if (text) {
      const t = svgEl('text', { x: box.x + box.w / 2, y: box.y + box.h / 2, 'font-size': Math.min(box.w, box.h) * 0.14 }, isUsed ? 'cell-text faint' : 'cell-text');
      t.textContent = text;
      gridSvg.appendChild(t);
    }
  }
}

function renderPrintNote(): void {
  printNote.textContent =
    sheetCount(currentSheet) > 1
      ? "Print at 100% / Actual size — not 'fit to page'."
      : "Print at 100% / Actual size — not 'fit to page'. Turn off 'scale to fit media' in the printer driver.";
}

function renderSheetUI(): void {
  renderGrid();
  renderPrintNote();
}
renderSheetUI();

function resetOverrides(): void {
  assumePosition = undefined;
  allowScale = false;
}

sheetSelect.addEventListener('change', () => {
  currentSheet = findSheet(sheetSelect.value);
  usedPositions = loadUsed(currentSheet.id);
  resetOverrides();
  changed();
  renderSheetUI();
});

resetSheetBtn.addEventListener('click', newSheet);
function newSheet(): void {
  usedPositions = new Set();
  saveUsed(currentSheet.id, usedPositions);
  changed();
  renderGrid();
}

// ---- printer profile + nudge, persisted per printer name ----
const nudgeKey = (name: string): string => `labelslot:nudge:${name}`;
const LAST_PRINTER_KEY = 'labelslot:lastPrinter';
const NUDGE_KEY_PREFIX = 'labelslot:nudge:';

function loadNudge(name: string): { x: number; y: number } {
  const raw = storageGet(nudgeKey(name));
  if (raw) {
    try {
      const v = JSON.parse(raw) as { x?: unknown; y?: unknown };
      if (typeof v.x === 'number' && typeof v.y === 'number') return { x: v.x, y: v.y };
    } catch {
      /* ignore corrupt storage */
    }
  }
  return { x: 0, y: 0 };
}
function saveNudge(name: string): void {
  if (!name) return;
  storageSet(nudgeKey(name), JSON.stringify({ x: Number(nudgeXInput.value) || 0, y: Number(nudgeYInput.value) || 0 }));
  renderPrinterDatalist();
}
function openIfNudged(): void {
  if (Number(nudgeXInput.value) !== 0 || Number(nudgeYInput.value) !== 0) printerDetails.open = true;
}

function renderPrinterDatalist(): void {
  printerNamesDatalist.textContent = '';
  for (const key of storageKeys()) {
    if (!key.startsWith(NUDGE_KEY_PREFIX)) continue;
    const opt = document.createElement('option');
    opt.value = key.slice(NUDGE_KEY_PREFIX.length);
    printerNamesDatalist.appendChild(opt);
  }
}
renderPrinterDatalist();

const lastPrinter = storageGet(LAST_PRINTER_KEY) ?? '';
printerNameInput.value = lastPrinter;
if (lastPrinter) {
  const n = loadNudge(lastPrinter);
  nudgeXInput.value = String(n.x);
  nudgeYInput.value = String(n.y);
  openIfNudged();
}

// Loaded on 'change' (blur/Enter/pick from the datalist), not 'input': typing must not reset
// the nudge fields on every keystroke, nor save a half-typed name as the last printer.
printerNameInput.addEventListener('change', () => {
  const name = printerNameInput.value.trim();
  storageSet(LAST_PRINTER_KEY, name);
  if (name) {
    if (storageGet(nudgeKey(name)) === null) {
      // No saved nudge for this printer yet: keep the current X/Y and save them under the new name.
      saveNudge(name);
    } else {
      const n = loadNudge(name);
      nudgeXInput.value = String(n.x);
      nudgeYInput.value = String(n.y);
      openIfNudged();
    }
  }
  changed();
});
for (const input of [nudgeXInput, nudgeYInput]) {
  input.addEventListener('input', () => {
    saveNudge(printerNameInput.value.trim());
    changed();
  });
}
alignSelect.addEventListener('change', changed);

// ---- downloads: Blob + a temporary <a download> ----
function downloadBytes(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoked later: revoking immediately can race the browser's own read of the blob URL.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

el<HTMLButtonElement>('calibrate-btn').addEventListener('click', () => {
  calibrationPage(currentSheet)
    .then((bytes) => downloadBytes(bytes, `labelslot-calibrate-${currentSheet.id}.pdf`))
    .catch((err: unknown) => showBanner('error', cliToUi(err instanceof Error ? err.message : String(err), [])));
});

// ---- step 3: files ----
el<HTMLButtonElement>('add-pdfs-btn').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  if (fileInput.files) void addFiles(fileInput.files);
  fileInput.value = '';
});

// A drag can enter/leave several elements as the pointer moves, so count nesting depth.
let dragDepth = 0;
const isFileDrag = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth++;
  document.body.classList.add('drag-over');
});
window.addEventListener('dragover', (e) => {
  if (isFileDrag(e)) e.preventDefault();
});
window.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) document.body.classList.remove('drag-over');
});
window.addEventListener('drop', (e) => {
  if (!isFileDrag(e)) return; // let text dropped into an input behave normally
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('drag-over');
  if (e.dataTransfer) void addFiles(e.dataTransfer.files);
});

async function addFiles(fileList: FileList): Promise<void> {
  const errors: string[] = [];
  const skipped: string[] = [];
  let added = false;
  for (const file of Array.from(fileList)) {
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      errors.push(`${file.name}: not a PDF, skipped.`);
      continue;
    }
    if (files.some((f) => f.name === file.name && f.bytes.length === file.size)) {
      skipped.push(file.name);
      continue;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      const doc = await PDFDocument.load(bytes.slice());
      files.push({ name: file.name, bytes, pages: doc.getPageCount() });
      added = true;
    } catch (err) {
      errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (added) {
    resetOverrides();
    changed();
  }
  renderFileList();
  renderGrid();
  fileNote.textContent = skipped.length ? `Already added: ${skipped.join(', ')}.` : '';
  fileNote.hidden = skipped.length === 0;
  if (errors.length > 0) showBanner('error', errors.join('\n'));
}

function renderFileList(): void {
  fileNote.hidden = true;
  fileListEl.textContent = '';
  files.forEach((f, index) => {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `${f.name} (${f.pages} page${f.pages === 1 ? '' : 's'})`;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'file-remove-btn';
    removeBtn.setAttribute('aria-label', `Remove ${f.name}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => {
      files.splice(index, 1);
      resetOverrides();
      changed();
      renderFileList();
      renderGrid();
    });
    li.appendChild(label);
    li.appendChild(removeBtn);
    fileListEl.appendChild(li);
  });
}

// ---- banners ----
type Action = { label: string; run: () => void };
function showBanner(kind: 'error' | 'notice', text: string, actions: Action[] = [], bold = ''): void {
  const box = kind === 'error' ? errorBanner : noticeBanner;
  const textEl = el(kind === 'error' ? 'error-text' : 'notice-text');
  const actEl = el(kind === 'error' ? 'error-actions' : 'notice-actions');
  textEl.textContent = '';
  if (bold) {
    const strong = document.createElement('strong');
    strong.textContent = bold + ' ';
    textEl.appendChild(strong);
  }
  textEl.append(text);
  actEl.textContent = '';
  for (const a of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn';
    b.textContent = a.label;
    b.addEventListener('click', a.run);
    actEl.appendChild(b);
  }
  box.hidden = false;
}
function hideBanners(): void {
  errorBanner.hidden = true;
  noticeBanner.hidden = true;
}

function showEmpty(kind: 'empty' | 'error'): void {
  previewPages.textContent = '';
  previewPages.hidden = true;
  previewHint.innerHTML = kind === 'empty' ? HINT_EMPTY : HINT_ERROR;
  previewHint.hidden = false;
}

// ---- change -> debounced regeneration ----
/** Something the preview depends on changed. The old preview stays up until the new one is ready. */
function changed(): void {
  changeSeq++;
  result = null;
  saveBtn.disabled = true;
  saveMsg.textContent = '';
  if (timer !== undefined) clearTimeout(timer);
  if (files.length === 0) {
    hideBanners();
    showEmpty('empty');
    previewStatus.innerHTML = '&nbsp;';
    return;
  }
  previewStatus.textContent = 'Updating preview…';
  timer = setTimeout(() => void doRun(), 300);
}
function rerunNow(): void {
  changed();
  if (timer !== undefined) clearTimeout(timer);
  void doRun();
}

// ---- preview: render each output page and overlay the sheet's label boundaries ----
const PREVIEW_DPI = 96;

async function renderPreview(pdfBytes: Uint8Array, sheet: Sheet, seq: number): Promise<void> {
  const frag = document.createDocumentFragment();
  const loadingTask = getDocument({ data: pdfBytes.slice() });
  const doc = await loadingTask.promise;
  const cssScale = PREVIEW_DPI / 72;
  const dpr = window.devicePixelRatio || 1;
  const pxPerMm = PREVIEW_DPI / 25.4;
  const count = sheetCount(sheet);

  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      try {
        const cssViewport = page.getViewport({ scale: cssScale });
        const renderViewport = page.getViewport({ scale: cssScale * dpr });
        const cssW = Math.ceil(cssViewport.width);
        const cssH = Math.ceil(cssViewport.height);
        // Displayed size comes from CSS max-width/max-height; the browser keeps the aspect ratio.
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(renderViewport.width);
        canvas.height = Math.ceil(renderViewport.height);
        await page.render({ viewport: renderViewport, canvas }).promise;

        const wrap = document.createElement('div');
        wrap.className = 'preview-page';
        wrap.appendChild(canvas);
        const svg = svgEl('svg', { viewBox: `0 0 ${cssW} ${cssH}` });
        for (let pos = 1; pos <= count; pos++) {
          const box = labelBox(sheet, pos);
          svg.appendChild(svgEl('rect', { x: box.x * pxPerMm, y: box.y * pxPerMm, width: box.w * pxPerMm, height: box.h * pxPerMm }, 'overlay-box'));
        }
        wrap.appendChild(svg);
        frag.appendChild(wrap);
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await loadingTask.destroy();
  }
  if (seq !== changeSeq) return; // a newer change arrived while rendering: leave the current preview alone
  previewPages.replaceChildren(frag);
  previewHint.hidden = true;
  previewPages.hidden = false;
}

// ---- run ----
async function doRun(): Promise<void> {
  if (files.length === 0) return;
  if (running) {
    rerun = true;
    return;
  }
  const seq = changeSeq;
  const count = sheetCount(currentSheet);
  const inputNames = files.map((f) => f.name);

  if (willFill(usedPositions, count, 1).length === 0) {
    showEmpty('error');
    previewStatus.innerHTML = '&nbsp;';
    showBanner('error', 'Every label on this sheet is marked as used.', [{ label: 'New sheet', run: newSheet }]);
    return;
  }

  running = true;
  const runSheet = currentSheet;
  const usedBefore = new Set(usedPositions);
  const attemptedAssume = assumePosition;
  try {
    const { pdf, report } = await run(
      files.map((f) => f.bytes),
      {
        sheet: runSheet,
        pos: 1, // free labels fill in order; used ones are skipped
        skip: count === 1 ? [] : [...usedBefore],
        align: alignSelect.value as Align,
        nudge: { x: Number(nudgeXInput.value) || 0, y: Number(nudgeYInput.value) || 0 },
        allowScale,
        assumePosition: attemptedAssume,
        createCanvas: (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h }),
      },
    );
    if (seq !== changeSeq) return;
    await renderPreview(pdf, runSheet, seq);
    if (seq !== changeSeq) return;
    result = { pdf, report, sheet: runSheet, usedBefore };
    hideBanners();
    showNotices(report);
    saveBtn.disabled = false;
    previewStatus.innerHTML = '&nbsp;';
  } catch (err) {
    if (seq !== changeSeq) return;
    const raw = err instanceof Error ? err.message : String(err);
    const actions: Action[] = [];
    if (isNoFreePosition(raw)) actions.push({ label: 'New sheet', run: newSheet });
    if (isDetectionFailure(raw)) {
      actions.push({
        label: 'Retry, treating the label as if it sits top-left',
        run: () => {
          assumePosition = 1; // where the label sits on the SOURCE page (eBay: position 1)
          rerunNow();
        },
      });
      actions.push({
        label: 'Shrink to fit — the barcode may not scan',
        run: () => {
          allowScale = true;
          rerunNow();
        },
      });
    }
    showEmpty('error');
    noticeBanner.hidden = true;
    previewStatus.innerHTML = '&nbsp;';
    showBanner('error', cliToUi(raw, inputNames), actions);
  } finally {
    running = false;
    if (rerun) {
      rerun = false;
      void doRun();
    }
  }
}

function showNotices(report: PageReport[]): void {
  const warnings = [...new Set(report.flatMap((r) => r.placement.warnings))];
  const shrunk = warnings.filter((w) => w.startsWith('Shrunk'));
  const other = warnings.filter((w) => !w.startsWith('Shrunk'));
  const parts: string[] = [];
  const actions: Action[] = [];
  let bold = '';
  if (shrunk.length > 0) {
    bold = 'Label shrunk.';
    parts.push(...shrunk);
    actions.push({ label: "Don't shrink", run: () => { allowScale = false; rerunNow(); } });
  }
  if (assumePosition !== undefined) {
    parts.push('Detection skipped: the label is being treated as sitting top-left on its page.');
    actions.push({ label: 'Measure normally', run: () => { assumePosition = undefined; rerunNow(); } });
  }
  parts.push(...other);
  if (parts.length > 0) showBanner('notice', parts.join('\n'), actions, bold);
}

// ---- save ----
saveBtn.addEventListener('click', () => {
  if (!result) return;
  const { pdf, report, sheet, usedBefore } = result;
  downloadBytes(pdf, `labelslot-${sheet.id}-${new Date().toISOString().slice(0, 10)}.pdf`);
  const count = sheetCount(sheet);
  let message: string;
  if (count === 1) {
    message = 'Saved. Print at 100% / Actual size, with scale-to-fit off in the printer driver.';
  } else {
    const after = nextUsed(usedBefore, report, count);
    usedPositions = after;
    saveUsed(sheet.id, after);
    message = savedSummary(usedBefore, after, count);
  }
  // Clear the files: the used positions have moved on, so keeping them would make the preview
  // re-place the same labels onto the next free positions and invite printing them twice.
  files = [];
  resetOverrides();
  changed(); // empty file list: resets the preview and Save
  renderFileList();
  renderGrid();
  saveMsg.textContent = `${message} Files cleared.`;
});

renderFileList();
