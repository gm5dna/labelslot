import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from '@cantoo/pdf-lib';
import { main } from '../src/cli.ts';
import { makeLabelPdf } from './fixtures.ts';

/** Run main() capturing stdout/stderr, restoring the real streams afterwards. */
async function runMain(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await main(argv);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test('--list-sheets exits 0 and lists ll04', async () => {
  const { code, stdout } = await runMain(['--list-sheets']);
  assert.equal(code, 0);
  assert.match(stdout, /ll04/);
});

test('conversion writes a PDF with the right page count and prints the 100% reminder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const inPath = join(dir, 'in.pdf');
  const outPath = join(dir, 'out.pdf');
  await writeFile(inPath, await makeLabelPdf());

  const { code, stdout } = await runMain(['--sheet', 'll04', '--pos', '2', inPath, '-o', outPath]);
  assert.equal(code, 0);
  assert.match(stdout, /100%/);

  const outBytes = await readFile(outPath);
  const doc = await PDFDocument.load(outBytes);
  assert.equal(doc.getPages().length, 1);
});

test('--used 2,3 skips those positions on the first sheet', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const inPath = join(dir, 'in.pdf');
  const outPath = join(dir, 'out.pdf');
  await writeFile(inPath, await makeLabelPdf({ pages: 2 }));

  const { code, stdout } = await runMain(['--sheet', 'll04', '--used', '2,3', inPath, '-o', outPath]);
  assert.equal(code, 0);
  assert.match(stdout, /page 1 position 1/);
  assert.match(stdout, /page 1 position 4/);
});

test('calibrate writes a one-page PDF', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const outPath = join(dir, 'cal.pdf');

  const { code } = await runMain(['calibrate', '--sheet', 'll04', '-o', outPath]);
  assert.equal(code, 0);

  const outBytes = await readFile(outPath);
  const doc = await PDFDocument.load(outBytes);
  assert.equal(doc.getPages().length, 1);
});

test('missing -o exits 1', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const inPath = join(dir, 'in.pdf');
  await writeFile(inPath, await makeLabelPdf());

  const { code, stderr } = await runMain(['--sheet', 'll04', inPath]);
  assert.equal(code, 1);
  assert.match(stderr, /output/i);
});

test('unknown sheet exits 1 with the known ids in stderr', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const inPath = join(dir, 'in.pdf');
  const outPath = join(dir, 'out.pdf');
  await writeFile(inPath, await makeLabelPdf());

  const { code, stderr } = await runMain(['--sheet', 'nope', inPath, '-o', outPath]);
  assert.equal(code, 1);
  assert.match(stderr, /ll04/);
});

test('--nudge with a negative value passed as two argv tokens is accepted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const inPath = join(dir, 'in.pdf');
  const outPath = join(dir, 'out.pdf');
  await writeFile(inPath, await makeLabelPdf());

  const { code, stderr } = await runMain(['--sheet', 'll04', '--nudge', '-1,-1', inPath, '-o', outPath]);
  assert.equal(code, 0, stderr);
});

test('--sheets file.json replaces the bundled list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const sheetsPath = join(dir, 'sheets.json');
  const custom = {
    sheets: [
      {
        id: 'custom1',
        name: 'Custom test sheet',
        aliases: [],
        page: { w: 210, h: 297 },
        cols: 1,
        rows: 1,
        label: { w: 210, h: 297 },
        marginLeft: 0,
        marginTop: 0,
        gapX: 0,
        gapY: 0,
        source: 'test fixture',
      },
    ],
  };
  await writeFile(sheetsPath, JSON.stringify(custom));

  const { code: listCode, stdout } = await runMain(['--sheets', sheetsPath, '--list-sheets']);
  assert.equal(listCode, 0);
  assert.match(stdout, /custom1/);
  assert.doesNotMatch(stdout, /ll04/);

  const inPath = join(dir, 'in.pdf');
  const outPath = join(dir, 'out.pdf');
  await writeFile(inPath, await makeLabelPdf());

  const { code: okCode, stderr: okStderr } = await runMain(['--sheets', sheetsPath, '--sheet', 'custom1', inPath, '-o', outPath]);
  assert.equal(okCode, 0, okStderr);

  const { code: badCode, stderr: badStderr } = await runMain(['--sheets', sheetsPath, '--sheet', 'll04', inPath, '-o', outPath]);
  assert.equal(badCode, 1);
  assert.match(badStderr, /Unknown sheet/);
});

test('output path equal to input exits 1 and leaves the input untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-cli-'));
  const inPath = join(dir, 'in.pdf');
  const original = await makeLabelPdf();
  await writeFile(inPath, original);

  const { code, stderr } = await runMain(['--sheet', 'll04', inPath, '-o', inPath]);
  assert.equal(code, 1);
  assert.ok(stderr.length > 0);

  const stillThere = await readFile(inPath);
  assert.deepEqual(new Uint8Array(stillThere), new Uint8Array(original));
});

test('--dpi must be positive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'labelslot-dpi-'));
  await writeFile(join(dir, 'in.pdf'), await makeLabelPdf());
  for (const bad of ['0', '-5']) {
    const { code, stderr } = await runMain(['--sheet', 'll04', `--dpi=${bad}`, '-o', join(dir, 'out.pdf'), join(dir, 'in.pdf')]);
    assert.equal(code, 1);
    assert.match(stderr, /--dpi must be greater than 0/);
  }
});
