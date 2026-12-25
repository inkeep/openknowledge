import { basename } from 'node:path';
import { APP_SHELL_ORIGIN, sanitizeFolderName } from '@inkeep/openknowledge-core';
import { isWindowsReservedDeviceName } from '@inkeep/openknowledge-core/asset-naming';
import type { SavePagePdfResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { WebFrameMain } from 'electron';
import type { DesktopLogger } from './desktop-logger.ts';
import { boundedCauseFacts } from './ipc-log.ts';
import { writeAtomically } from './save-file.ts';

const CLDR_LETTER_REGIONS = new Set([
  'BZ',
  'CA',
  'CL',
  'CO',
  'CR',
  'GT',
  'MX',
  'NI',
  'PA',
  'PH',
  'PR',
  'SV',
  'US',
  'VE',
]);

type SavePhase = 'sender' | 'request' | 'frame' | 'dialog' | 'print' | 'write' | 'cleanup';

type PrintFrame = Pick<WebFrameMain, 'frameToken' | 'origin' | 'printToPDF'>;

interface PdfOwner {
  readonly webContents: { readonly mainFrame: { readonly frames: readonly PrintFrame[] } };
}

function pdfName(title: string): string {
  const safe = sanitizeFolderName(stripNameForDownload(title).replace(/\.pdf$/i, ''));
  let stem = '';
  for (const character of safe) {
    if (Buffer.byteLength(stem + character) > 250) break;
    stem += character;
  }
  if (isWindowsReservedDeviceName(stem)) stem = `_${stem}`;
  return `${stem || 'PDF'}.pdf`;
}

export function createPagePdfSaver<W extends PdfOwner>(deps: {
  readonly country: string;
  readonly chooseLocation: (owner: W, name: string) => Promise<string | null>;
  readonly showItemInFolder: (path: string) => void;
  readonly logger: Pick<DesktopLogger, 'warn'>;
}) {
  const saved = new WeakMap<W, { id: string; path: string }>();
  function failed(phase: SavePhase, error?: unknown): SavePagePdfResult {
    deps.logger.warn(
      { event: 'desktop-save-page-pdf-failed', phase, ...boundedCauseFacts(error) },
      'could not save the page as a PDF',
    );
    return { status: 'failed' };
  }
  return {
    async save(
      owner: W | undefined,
      title: unknown,
      id: string | undefined,
    ): Promise<SavePagePdfResult> {
      if (!owner) return failed('sender');
      if (typeof title !== 'string') return failed('request');
      if (!id) return failed('frame');
      let phase: SavePhase = 'frame';
      try {
        const frame = owner.webContents.mainFrame.frames.find(
          (child) => child.frameToken === id && child.origin === APP_SHELL_ORIGIN,
        );
        if (!frame) return failed(phase);
        phase = 'dialog';
        const path = await deps.chooseLocation(owner, pdfName(title));
        if (path === null) return { status: 'cancelled' };
        phase = 'print';
        const bytes = await frame.printToPDF({
          pageSize: CLDR_LETTER_REGIONS.has(deps.country) ? 'Letter' : 'A4',
          printBackground: true,
          generateTaggedPDF: true,
        });
        phase = 'write';
        await writeAtomically(path, bytes, undefined, (error) => failed('cleanup', error));
        saved.set(owner, { id, path });
        return { status: 'saved', name: basename(path), id };
      } catch (error) {
        return failed(phase, error);
      }
    },
    reveal(owner: W | undefined, id: string): void {
      const file = owner && saved.get(owner);
      if (file && file.id === id) deps.showItemInFolder(file.path);
    },
  };
}
