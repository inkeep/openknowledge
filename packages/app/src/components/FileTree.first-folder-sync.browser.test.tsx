import type { DocumentListEntry } from '@inkeep/openknowledge-core';
import type {
  CloudFolderState,
  CloudFolderTransfer,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { FIRST_SYNC_SETTLE_MS } from '@/lib/first-folder-sync';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { CloudFolderFirstSyncRecorder } from './CloudFolderFirstSyncRecorder';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: null,
    activeTarget: null,
    closeTabs: () => {},
    closeDocument: () => {},
    isNewTabActive: false,
    openTarget: () => {},
    prewarm: () => {},
    reconcileLocalRemoval: async () => {},
    reconcileLocalRename: async () => {},
  }),
}));
vi.mock('@/components/PageListContext', () => ({ usePageList: () => pageListDouble() }));
vi.mock('./FileSidebarProvider', () => ({
  useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildFolderHandoffInput: () => null,
  buildHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));

const { FileTree } = await import('./FileTree');
await import('./file-tree-listing-sources');
await import('@inkeep/openknowledge-core/public-api');

const EMPTY = 'No files yet.';
const SYNCING = "Syncing files. They'll show up here.";
const CREATE = 'Create your first file';

const IMPORTED: readonly DocumentListEntry[] = [
  {
    kind: 'document',
    documentPath: 'meeting-notes.md',
    path: 'meeting-notes.md',
    docExt: '.md',
    isSymlink: false,
    targetPath: null,
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
];

let host: DesktopCloudHost;
let listed: readonly DocumentListEntry[];
let listings: number;

function uploaded(done: number, total: number): CloudFolderTransfer {
  return { direction: 'upload', documents: { done, total }, assets: { done: 0, total: 0 } };
}

function importing(overrides: Partial<CloudFolderState> = {}): Partial<CloudFolderState> {
  return { phase: 'downloading', transfer: uploaded(0, 1), ...overrides };
}

async function openTree(): Promise<void> {
  renderWithPersonalSettings(
    <div className="flex h-96 w-72 flex-col">
      <CloudFolderFirstSyncRecorder />
      <FileTree />
    </div>,
  );
  await waitFor(() => expect(listings).toBeGreaterThan(0));
  await act(async () => {});
}

function watchForEmptyState(): () => boolean {
  let seen = false;
  const look = () => {
    if (document.body.textContent?.includes(EMPTY)) seen = true;
  };
  const observer = new MutationObserver(look);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  look();
  return () => {
    look();
    observer.disconnect();
    return seen;
  };
}

beforeEach(() => {
  window.localStorage.clear();
  listed = [];
  listings = 0;
  host = installDesktopCloudHost({ bound: false });
  const answer = async (request: Request) => {
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = parseNamespaceRequest(request.url, { body });
    if (!parsed) throw new Error(`not a listing request: ${request.url}`);
    listings += 1;
    return namespaceListingResponse(parsed, listed, { revision: listed.length });
  };
  host.endpoint.answerCloud('brains.files.list', answer);
  host.endpoint.answerCloud('brains.folders.revisions.get', answer);
});

afterEach(() => {
  cleanup();
  host.uninstall();
  window.localStorage.clear();
});

describe('an empty Files sidebar while a folder syncs into the brain', () => {
  test('never says the brain has no files between opening it mid-import and the first file showing', async () => {
    host.setBound(true, importing());
    const release = host.holdFolderStateReads();
    const saidEmpty = watchForEmptyState();

    await openTree();
    await expect
      .element(
        page
          .getByRole('region', { name: 'File drop zone' })
          .getByRole('status', { name: 'Loading files' }),
      )
      .toBeVisible();

    await act(release);
    await expect.element(page.getByText(SYNCING, { exact: true })).toBeVisible();
    expect(screen.queryByRole('button', { name: CREATE })).toBeNull();

    act(() => host.setBound(true, { lastSyncedAt: Date.now(), transfer: uploaded(1, 1) }));
    await expect.element(page.getByText(SYNCING, { exact: true })).toBeVisible();

    listed = IMPORTED;
    act(() => emitDocumentsChanged(['files']));
    await waitFor(() =>
      expect(
        document
          .querySelector('file-tree-container')
          ?.shadowRoot?.querySelector('[data-item-path="meeting-notes.md"]'),
      ).toBeTruthy(),
    );
    expect(saidEmpty()).toBe(false);
  });

  test.each<[string, () => void]>([
    ['no folder is linked', () => host.setBound(false)],
    ['the folder that finished syncing had no files', () => host.setBound(true)],
    [
      'the folder is paused',
      () => host.setBound(true, importing({ phase: 'paused', pauseReason: 'disk-full' })),
    ],
    ["the folder's state can't be read", () => host.failFolderStateReads(new Error('no answer'))],
  ])('offers to create the first file when %s', async (_case, arrange) => {
    arrange();
    await openTree();

    await expect.element(page.getByText(EMPTY, { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: CREATE })).toBeVisible();
  });

  test('offers to create the first file as soon as an empty folder finishes syncing', async () => {
    host.setBound(true, { phase: 'starting' });
    await openTree();
    await expect.element(page.getByText(SYNCING, { exact: true })).toBeVisible();

    act(() => host.setBound(true, { lastSyncedAt: Date.now(), transfer: uploaded(0, 0) }));
    expect(screen.getByText(EMPTY)).toBeVisible();
    expect(screen.getByRole('button', { name: CREATE })).toBeVisible();
  });

  test.each<[string, Partial<CloudFolderState>]>([
    ['the app starts again', { phase: 'starting', safety: null }],
    ['its last page is deleted in Cloud', { phase: 'syncing', pending: 1 }],
  ])(
    'keeps offering to create the first file after an empty folder has synced once and %s',
    async (_case, later) => {
      host.setBound(true, { lastSyncedAt: Date.now() });
      await openTree();
      await expect.element(page.getByText(EMPTY, { exact: true })).toBeVisible();

      act(() => host.setBound(true, later));
      expect(screen.getByText(EMPTY)).toBeVisible();
      expect(screen.getByRole('button', { name: CREATE })).toBeVisible();
    },
  );

  test('stops waiting for uploaded files that are never listed', async () => {
    host.setBound(true, importing());
    await openTree();
    await expect.element(page.getByText(SYNCING, { exact: true })).toBeVisible();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    act(() => host.setBound(true, { lastSyncedAt: Date.now(), transfer: uploaded(1, 1) }));
    act(() => vi.advanceTimersByTime(FIRST_SYNC_SETTLE_MS - 1));
    expect(screen.getByText(SYNCING)).toBeVisible();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText(EMPTY)).toBeVisible();
    expect(screen.getByRole('button', { name: CREATE })).toBeVisible();
  });
});

expectPageListDoublesToConform('usePageList');
