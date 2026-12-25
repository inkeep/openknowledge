import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { saveOmnibarRecents } from './command-palette-recents';

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';

let filePaths = new Set<string>();
let textFilePaths: string[] = [];

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({
        filePaths,
        documentIndex: documentIndexOf(
          new Set(textFilePaths.map((path) => storedDocumentPath(path))),
          true,
        ),
      }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({ activePath: null, activeTarget: null }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: async () => {} }),
  };
});

const { CommandPalette } = await import('./CommandPalette');

const originalUrl = window.location.href;

function showLocalBrain(): void {
  const brainId = parseDeviceBrainId(LOCAL_BRAIN);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  enterBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4100',
  });
}

async function openPalette(): Promise<void> {
  renderWithI18n(<CommandPalette bridge={null} open onOpenChange={() => {}} />);
  await vi.waitFor(() => expect(screen.getByRole('dialog')).not.toBeNull());
}

beforeEach(() => {
  filePaths = new Set();
  textFilePaths = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ results: [] })),
  );
  showLocalBrain();
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  localStorage.clear();
  window.history.replaceState(null, '', originalUrl);
});

describe("the palette's recent files in the shown brain", () => {
  test('reopening a file with no extension from recents opens the asset preview route', async () => {
    filePaths = new Set(['scans/receipt']);
    saveOmnibarRecents([
      { kind: 'file', path: 'scans/receipt', lastOpenedAt: '2026-09-25T00:00:00.000Z' },
    ]);
    await openPalette();

    await userEvent.click(await screen.findByTestId('command-palette-nav-file-scans/receipt'));

    expect(window.location.hash).toBe('#/__asset__/scans/receipt');
  });

  test('reopening a listed text file from recents opens it as a document', async () => {
    const path = 'tools/Makefile';
    filePaths = new Set([path]);
    textFilePaths = [path];
    saveOmnibarRecents([{ kind: 'file', path, lastOpenedAt: '2026-09-25T00:00:00.000Z' }]);
    await openPalette();

    await userEvent.click(await screen.findByTestId(`command-palette-nav-file-${path}`));

    expect(window.location.hash).toBe(`#/${path}`);
  });

  test('reopening an SVG from recents opens the asset preview route', async () => {
    const path = 'img/Mark.SVG';
    filePaths = new Set([path]);
    saveOmnibarRecents([{ kind: 'file', path, lastOpenedAt: '2026-09-25T00:00:00.000Z' }]);
    await openPalette();

    await userEvent.click(await screen.findByTestId(`command-palette-nav-file-${path}`));

    expect(window.location.hash).toBe(`#/__asset__/${path}`);
  });
});
