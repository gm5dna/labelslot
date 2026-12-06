// Pure used-position logic for the web UI's per-sheet "used" tracking. DOM-free so it is
// testable under `node --test` without a browser. web/app.ts imports both functions.
import type { PageReport } from '../src/pipeline.ts';
import type { Sheet } from '../src/geometry.ts';

/**
 * The used set to persist after a run, given the used set from BEFORE the run (`prev`).
 * If the whole run landed on the first output page (the sheet the user is left holding),
 * the newly-filled positions accumulate onto `prev` (an earlier partial run on this same sheet
 * is still remembered). If the run spilled onto later output pages, only the LAST page's
 * positions are tracked (the physical sheet left in the tray); earlier pages in that run are
 * full printed sheets and `prev` no longer applies to what's in the tray now. When the result
 * has every position, nothing carries forward - the next sheet is fresh.
 */
export function nextUsed(prev: Set<number>, report: PageReport[], count: number): Set<number> {
  if (report.length === 0) return prev;
  const spilled = report.some((r) => r.outputPage > 0);
  const lastOutputPage = Math.max(...report.map((r) => r.outputPage));
  const positions = report.filter((r) => r.outputPage === lastOutputPage).map((r) => r.position);
  const result = spilled ? new Set(positions) : new Set([...prev, ...positions]);
  return result.size >= count ? new Set() : result;
}

/** The first 1-based position not in `used`, up to `count`. Falls back to 1 when all are used. */
export function firstUnused(used: Set<number>, count: number): number {
  for (let pos = 1; pos <= count; pos++) if (!used.has(pos)) return pos;
  return 1;
}

/** Toggle one position used/free. Returns a new set. */
export function toggleUsed(used: Set<number>, pos: number): Set<number> {
  const next = new Set(used);
  if (!next.delete(pos)) next.add(pos);
  return next;
}

/**
 * The positions on the first sheet the next run will fill: free positions in order (a run
 * starts at position 1 and skips used ones), at most `labels` of them. Later labels spill
 * onto further sheets and are not shown.
 */
export function willFill(used: Set<number>, count: number, labels: number): number[] {
  const out: number[] = [];
  for (let pos = 1; pos <= count && out.length < labels; pos++) if (!used.has(pos)) out.push(pos);
  return out;
}

/** [2,3,4,7] -> "2–4, 7". */
export function formatPositions(positions: number[]): string {
  const sorted = [...positions].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j > i ? `${sorted[i]}–${sorted[j]}` : String(sorted[i]));
    i = j + 1;
  }
  return parts.join(', ');
}

/** The one-line message after Save. `before`/`after` are the used sets around nextUsed(). */
export function savedSummary(before: Set<number>, after: Set<number>, count: number): string {
  if (after.size === 0) return 'Saved. That used up the sheet, so the next labels start on a fresh one.';
  const keptAll = [...before].every((p) => after.has(p));
  const added = [...after].filter((p) => !keptAll || !before.has(p));
  const word = added.length === 1 ? 'Position' : 'Positions';
  return `Saved. ${word} ${formatPositions(added)} marked used; ${count - after.size} left on this sheet.`;
}

/** "Label Planet LP4/99 / Avery L7169 — 4 per sheet". No internal ids. */
export function sheetOptionLabel(sheet: Sheet): string {
  const vendors = sheet.name.replace(/\s*\(.*\)\s*$/, '').replace(/, /g, ' / ');
  const count = sheet.cols * sheet.rows;
  if (count === 1) return `${vendors} — ${sheet.label.w} × ${sheet.label.h} mm`;
  return `${vendors} — ${count} per sheet`;
}

/** "4×6 in" from a single-label sheet's size. */
export function sizeInInches(sheet: Sheet): string {
  const inch = (mm: number): number => Math.round((mm / 25.4) * 10) / 10;
  const [a, b] = [inch(sheet.label.w), inch(sheet.label.h)].sort((x, y) => x - y);
  return `${a}×${b} in`;
}

/** True for the detection-failure / too-large messages from pipeline.ts and geometry.ts. */
export function isDetectionFailure(message: string): boolean {
  return /detection failed|does not fit label/.test(message);
}

/** True when run() has no free position left on the first sheet. */
export function isNoFreePosition(message: string): boolean {
  return message.startsWith('No free position');
}

/** CLI wording in pipeline/geometry error messages -> UI wording. The only place this happens. */
export function cliToUi(message: string, fileNames: string[]): string {
  return message
    .replace(/ Try --assume-position N to skip measurement, or --allow-scale to shrink to fit\./, ' Use the buttons below to try again.')
    .replace(/ Use --allow-scale to shrink, or check detection with --assume-position\./, ' Use the buttons below to try again.')
    .replace(/\(sheet "[^"]*", position (\d+)\)/g, '(position $1)')
    .replace(/ on sheet "[^"]*"/g, ' on this label paper')
    .replace(/--assume-position(?: N)?/g, '"treat the label as position N"')
    .replace(/--allow-scale/g, '"shrink to fit"')
    .replace(/--(?:sheet|target)\b/g, 'label paper')
    .replace(/--pos\b/g, 'starting position')
    .replace(/--used\b/g, 'used labels')
    .replace(/--nudge\b/g, 'printer alignment')
    .replace(/--dpi\b/g, 'resolution')
    .replace(/\binput (\d+), page (\d+)/g, (whole, n: string, p: string) => {
      const name = fileNames[Number(n) - 1];
      return name ? `${name}, page ${p}` : whole;
    });
}

