import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { PrintToPDFOptions, WebFrameMain } from 'electron';
import { expect, onTestFinished, test } from 'vitest';
import { createPagePdfSaver } from './save-page-pdf.ts';

function pdfExport(country = 'US') {
  const folder = mkdtempSync(join(tmpdir(), 'ok-pdf-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const target = join(folder, 'Chosen.pdf');
  const names: string[] = [];
  const prints: PrintToPDFOptions[] = [];
  const revealed: string[] = [];
  const warnings: Record<string, unknown>[] = [];
  const frame: Pick<WebFrameMain, 'frameToken' | 'origin' | 'printToPDF'> = {
    frameToken: 'copy',
    origin: APP_SHELL_ORIGIN,
    printToPDF: async (options: PrintToPDFOptions) => {
      prints.push(options);
      return Buffer.from('%PDF-1.7');
    },
  };
  const owner = { webContents: { mainFrame: { frames: [frame] } } };
  let choice: string | null = target;
  const exporter = createPagePdfSaver({
    country,
    chooseLocation: async (_owner, name) => {
      names.push(name);
      return choice;
    },
    showItemInFolder: (path) => revealed.push(path),
    logger: { warn: (data) => warnings.push(data) },
  });
  return {
    folder,
    target,
    names,
    prints,
    revealed,
    warnings,
    frame,
    owner,
    exporter,
    choose: (path: string | null) => {
      choice = path;
    },
  };
}

test.each([
  ['CA', 'Letter'],
  ['GB', 'A4'],
  ['', 'A4'],
])(
  'saves the print frame on the local paper size for %s and reveals only the chosen file',
  async (country, pageSize) => {
    const { exporter, owner, names, prints, folder, target, revealed } = pdfExport(country);
    const result = await exporter.save(owner, 'Project plan', 'copy');
    expect(names).toEqual(['Project plan.pdf']);
    expect(prints).toEqual([{ pageSize, printBackground: true, generateTaggedPDF: true }]);
    expect(readFileSync(target, 'utf8')).toBe('%PDF-1.7');
    const ordinary = join(folder, 'ordinary');
    writeFileSync(ordinary, '');
    expect(statSync(target).mode).toBe(statSync(ordinary).mode);
    expect(result).toEqual({ status: 'saved', name: 'Chosen.pdf', id: 'copy' });
    exporter.reveal({ ...owner }, 'copy');
    exporter.reveal(owner, 'other');
    expect(revealed).toEqual([]);
    exporter.reveal(owner, 'copy');
    expect(revealed).toEqual([target]);
  },
);

test.each([
  ['../Plan: Q1', 'Plan- Q1.pdf'],
  ['計'.repeat(84), `${'計'.repeat(83)}.pdf`],
  ['CON.pdf', '_CON.pdf'],
  ['', 'PDF.pdf'],
])('cancelling the suggestion for "%s" never prints or writes', async (title, expected) => {
  const { exporter, owner, names, prints, folder, choose } = pdfExport();
  choose(null);
  expect(await exporter.save(owner, title, 'copy')).toEqual({ status: 'cancelled' });
  expect(names).toEqual([expected]);
  expect(prints).toEqual([]);
  expect(readdirSync(folder)).toEqual([]);
});

test('only a print frame from the app window can open the dialog', async () => {
  const { exporter, owner, names, frame, warnings } = pdfExport();
  expect(await exporter.save(undefined, 'Note', 'copy')).toEqual({ status: 'failed' });
  expect(await exporter.save(owner, null, 'copy')).toEqual({ status: 'failed' });
  expect(await exporter.save(owner, 'Note', 'other')).toEqual({ status: 'failed' });
  owner.webContents.mainFrame.frames[0] = { ...frame, origin: 'https://example.com' };
  expect(await exporter.save(owner, 'Note', 'copy')).toEqual({ status: 'failed' });
  expect(names).toEqual([]);
  expect(warnings).toEqual(
    ['sender', 'request', 'frame', 'frame'].map((phase) => ({
      event: 'desktop-save-page-pdf-failed',
      phase,
    })),
  );
});

test('replacing a PDF keeps its permissions', async () => {
  const { exporter, owner, target } = pdfExport();
  writeFileSync(target, 'earlier', { mode: 0o600 });
  const { mode } = statSync(target);
  expect(await exporter.save(owner, 'Note', 'copy')).toMatchObject({ status: 'saved' });
  expect(readFileSync(target, 'utf8')).toBe('%PDF-1.7');
  expect(statSync(target).mode).toBe(mode);
});

test('a print failure preserves the existing file and a failed rename leaves no partial', async () => {
  const { exporter, owner, frame, folder, target, choose, revealed, warnings } = pdfExport();
  writeFileSync(target, 'original');
  const directory = join(folder, 'directory');
  mkdirSync(directory);
  choose(directory);
  expect(await exporter.save(owner, 'Note', 'copy')).toEqual({ status: 'failed' });
  choose(target);
  frame.printToPDF = async () => {
    throw new Error(`Could not print Note to ${target}`);
  };
  expect(await exporter.save(owner, 'Note', 'copy')).toEqual({ status: 'failed' });
  expect(warnings.map((warning) => warning.phase)).toEqual(['write', 'print']);
  expect(JSON.stringify(warnings)).not.toContain(folder);
  expect(JSON.stringify(warnings)).not.toContain('Note');
  expect(readFileSync(target, 'utf8')).toBe('original');
  expect(readdirSync(folder).sort()).toEqual(['Chosen.pdf', 'directory']);
  exporter.reveal(owner, 'copy');
  expect(revealed).toEqual([]);
});
