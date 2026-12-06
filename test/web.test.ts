// DOM-free tests for the web UI's pure used-position logic (web/used.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextUsed, firstUnused, toggleUsed, willFill, formatPositions, savedSummary, sheetOptionLabel, sizeInInches, isDetectionFailure, isNoFreePosition, cliToUi } from '../web/used.ts';
import { BUILTIN_SHEETS, findSheet } from '../src/sheets.ts';
import type { PageReport } from '../src/pipeline.ts';

/** Hand-written report entries; nextUsed/firstUnused only look at outputPage and position. */
function fakeReport(entries: Array<{ outputPage: number; position: number }>): PageReport[] {
  return entries.map(
    (e, i): PageReport => ({
      input: 0,
      page: i,
      bbox: null,
      placement: { dx: 0, dy: 0, rotate: 0, scale: 1, warnings: [] },
      outputPage: e.outputPage,
      position: e.position,
    }),
  );
}

test('nextUsed: 6 labels spilling onto a second ll04 page (capacity 4) leaves {1,2} used, next position 3', () => {
  const report = fakeReport([
    { outputPage: 0, position: 1 },
    { outputPage: 0, position: 2 },
    { outputPage: 0, position: 3 },
    { outputPage: 0, position: 4 },
    { outputPage: 1, position: 1 },
    { outputPage: 1, position: 2 },
  ]);
  const used = nextUsed(new Set(), report, 4);
  assert.deepEqual([...used].sort(), [1, 2]);
  assert.equal(firstUnused(used, 4), 3);
});

test('nextUsed: a run that exactly fills the last page leaves nothing used (fresh sheet next)', () => {
  const report = fakeReport([
    { outputPage: 0, position: 1 },
    { outputPage: 0, position: 2 },
    { outputPage: 0, position: 3 },
    { outputPage: 0, position: 4 },
  ]);
  const used = nextUsed(new Set(), report, 4);
  assert.deepEqual([...used], []);
  assert.equal(firstUnused(used, 4), 1);
});

test('nextUsed: two single-label runs on the same first page accumulate onto prev, not forget it', () => {
  // Repro from the bug report: used {} -> label at 1 -> used {1}; next run at 2 -> used {1,2},
  // never {2} alone (which would let position 1 be printed over again).
  const firstRun = nextUsed(new Set(), fakeReport([{ outputPage: 0, position: 1 }]), 4);
  assert.deepEqual([...firstRun].sort(), [1]);

  const secondRun = nextUsed(firstRun, fakeReport([{ outputPage: 0, position: 2 }]), 4);
  assert.deepEqual([...secondRun].sort(), [1, 2]);
});

test('nextUsed: a spilled run replaces prev with only the last page\'s positions', () => {
  const prev = new Set([1]);
  const report = fakeReport([
    { outputPage: 0, position: 2 },
    { outputPage: 0, position: 3 },
    { outputPage: 0, position: 4 },
    { outputPage: 1, position: 1 },
  ]);
  const used = nextUsed(prev, report, 4);
  assert.deepEqual([...used], [1]);
});

test('toggleUsed flips a position without mutating the input', () => {
  const a = new Set([1]);
  assert.deepEqual([...toggleUsed(a, 2)].sort(), [1, 2]);
  assert.deepEqual([...toggleUsed(a, 1)], []);
  assert.deepEqual([...a], [1]);
});

test('willFill: free positions in order, capped by label count and sheet size', () => {
  assert.deepEqual(willFill(new Set([1, 3]), 4, 5), [2, 4]);
  assert.deepEqual(willFill(new Set(), 4, 2), [1, 2]);
  assert.deepEqual(willFill(new Set([1, 2, 3, 4]), 4, 1), []);
});

test('formatPositions collapses runs', () => {
  assert.equal(formatPositions([3, 2, 7]), '2–3, 7');
  assert.equal(formatPositions([4]), '4');
});

test('savedSummary', () => {
  assert.equal(savedSummary(new Set([1]), new Set([1, 2, 3]), 4), 'Saved. Positions 2–3 marked used; 1 left on this sheet.');
  assert.equal(savedSummary(new Set(), new Set([1]), 4), 'Saved. Position 1 marked used; 3 left on this sheet.');
  assert.match(savedSummary(new Set([1]), new Set(), 4), /fresh one/);
  // spilled: the new sheet's positions replace the old ones
  assert.equal(savedSummary(new Set([1, 2]), new Set([1]), 4), 'Saved. Position 1 marked used; 3 left on this sheet.');
});

test('sheetOptionLabel leads with vendor names and shows no ids', () => {
  assert.equal(sheetOptionLabel(findSheet('ll04')), 'Label Planet LP4/99 / Avery L7169 — 4 per sheet');
  for (const s of BUILTIN_SHEETS) assert.ok(!sheetOptionLabel(s).startsWith(`${s.id} `));
  assert.equal(sizeInInches(findSheet('6x4')), '4×6 in');
});

test('cliToUi removes CLI wording and names the file', () => {
  const msg =
    'input 2, page 1: detection failed - measured ink 200.0x250.0mm does not fit label 99.1x139mm on sheet "ll04". ' +
    'This means detection likely picked up extra marks, not that the label itself is too large. ' +
    'Try --assume-position N to skip measurement, or --allow-scale to shrink to fit.';
  assert.ok(isDetectionFailure(msg));
  const ui = cliToUi(msg, ['a.pdf', 'b.pdf']);
  assert.match(ui, /^b\.pdf, page 1: detection failed/);
  assert.doesNotMatch(ui, /--|ll04|input 2/);
  assert.doesNotMatch(cliToUi('x --sheet --target --pos --used --nudge --dpi', []), /--/);
  assert.doesNotMatch(cliToUi('(sheet "ll04", position 2) --assume-position', []), /ll04|--/);
});

test('full sheet: willFill finds nothing; run()\'s no-free-position error is recognised', () => {
  assert.equal(willFill(new Set([1, 2, 3, 4]), 4, 1).length, 0);
  assert.ok(isNoFreePosition('No free position at or after 1 on this sheet (all marked used). Load a fresh sheet.'));
  assert.ok(!isNoFreePosition('input 1, page 1: page is blank'));
});

test('unlabelled grid: with no files nothing is highlighted', () => {
  assert.deepEqual(willFill(new Set(), 4, 0), []);
});
