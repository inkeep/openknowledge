import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import {
  assetTabId,
  docTabId,
  editorTabSessionItem,
  listedTabItems,
  readEditorTabSession,
  tabItemKey,
  writeEditorTabSession,
} from '@/editor/editor-tabs';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  type RecoveredEdit,
  readRecoveredEdits,
  removeRecoveredEdit,
  saveRecoveredEdit,
} from '@/editor/recovered-edits';
import { recoveryCopyOffers } from '@/editor/recovery-copy-offers';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { claimArrivalEditorFocus } from '@/lib/arrival-editor-focus';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { getBrainScope, rememberBrowserLocalBrainId } from '@/lib/brain-scope';
import { clearDocRefusedForStorage, markDocRefusedForStorage } from '@/lib/brain-storage-store';
import { emitCreateUntitledFile } from '@/lib/create-file-events';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { hashFromAssetPath, hashFromDocPath, hashFromThreadId } from '@/lib/doc-hash';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { rememberNewDocumentIntent, takeNewDocumentIntent } from '@/lib/new-doc-intent';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem, filePage } from '@/test-utils/file-items.test-helper';
import { recordLiveRegions } from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const OPEN_PAGE = 'notes/page-a.md';
const CREATE_FAILED = /^Couldn.t create untitled$/;
const STILL_REFUSED = "Still couldn't create untitled";
const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';
const KEPT_ON_DEVICE =
  'Its text is kept on this device as you type, and offered as a recovery copy if you close the window or leave the brain.';
const FAILED_OPEN: BrainOpenState = {
  phase: 'failed',
  failures: [{ file: 'notes.md', mismatch: 'stored-copy' }],
  failureCount: 1,
};

const FIRST_COLLAB_URL = 'ws://localhost:1/collab';
let collabUrl = FIRST_COLLAB_URL;
const collabUrlSubscribers = new Set<() => void>();

function useShownCollabUrl(): string {
  return useSyncExternalStore(
    (notify) => {
      collabUrlSubscribers.add(notify);
      return () => {
        collabUrlSubscribers.delete(notify);
      };
    },
    () => collabUrl,
  );
}

function showCollabUrl(next: string): void {
  collabUrl = next;
  for (const notify of collabUrlSubscribers) notify();
}

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl: useShownCollabUrl(),
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

interface ListingExtras {
  readonly loading?: boolean;
  readonly error?: string;
  readonly assets?: readonly string[];
  readonly files?: readonly string[];
  readonly docId?: string;
}

function listingOf(
  pages: readonly string[],
  { loading = false, error, assets = [], files = [], docId }: ListingExtras = {},
): PageList {
  return pageListDouble({
    pages: new Set(pages),
    pageMeta: new Map(
      pages.map((path) => [
        path,
        { size: 0, modified: '', docExt: path.endsWith('.mdx') ? '.mdx' : '.md', docId },
      ]),
    ),
    documentIndex: documentIndexOf(new Set(pages.map(storedDocumentPath)), error === undefined),
    folderPaths: new Set(['notes', 'guides']),
    assetPaths: new Set(assets),
    filePaths: new Set(files),
    addPage: listPage,
    loading,
    error: error ?? null,
  });
}

let listing = listingOf([OPEN_PAGE]);
const listingSubscribers = new Set<() => void>();

function showListedDocuments(ids: Readonly<Record<string, string>>): void {
  const pages = Object.keys(ids);
  const items = listedTabItems(
    pages.map((path) => ({ kind: 'document', path, documentPath: path, docId: ids[path] })),
  );
  act(() =>
    showListing({
      ...listingOf(pages),
      documentIndex: documentIndexOf(new Set(pages.map(storedDocumentPath)), true, items),
    }),
  );
  settingsApi?.replaceEveryAnswer(
    'brains.files.list',
    filePage(pages.map((path) => documentItem(path, { id: ids[path] }))),
  );
  emitDocumentsChanged(['files']);
}

function listPage(documentPath: string): void {
  if (listing.pages.has(documentPath)) return;
  showListing(listingOf([...listing.pages, documentPath]));
}

function showListing(next: PageList): void {
  listing = next;
  setPageListCache({
    pages: next.pages,
    folderPaths: next.folderPaths,
    pagesBySlug: next.pagesBySlug,
    pageExtensions: next.pageExtensions,
    assetPaths: next.assetPaths,
    filePaths: next.filePaths,
    documentIndex: next.documentIndex,
  });
  for (const notify of listingSubscribers) notify();
}

function subscribeToListing(notify: () => void): () => void {
  listingSubscribers.add(notify);
  return () => {
    listingSubscribers.delete(notify);
  };
}

function useShownListing(): PageList {
  return useSyncExternalStore(subscribeToListing, () => listing);
}

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: useShownListing,
    useOptionalPageList: useShownListing,
  };
});

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    fetchApiConfig: () =>
      Promise.resolve({
        status: 'ok' as const,
        config: { collabUrl: null, previewUrl: null, port: 0, singleFile: false },
      }),
  };
});

const readCommentThread = vi.fn();

vi.doMock('@/comments/v1-client', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, readCommentThread };
});

vi.doMock('@/lib/use-server-keepalive', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useServerKeepalive: () => {} };
});

for (const [module, component] of [
  ['@/components/ConnectingBanner', 'ConnectingBanner'],
  ['@/components/SystemDocSubscriber', 'SystemDocSubscriber'],
  ['@/editor/EditorLifecycleFlush', 'EditorLifecycleFlush'],
  ['@/editor/BackgroundThrottleReporter', 'BackgroundThrottleReporter'],
  ['@/editor/StaleTabReloadPrompt', 'StaleTabReloadPrompt'],
  ['@/components/CommandPalette', 'CommandPalette'],
  ['@/components/FileSidebar', 'FileSidebar'],
] as const) {
  vi.doMock(module, async (importOriginal) => {
    const actual = await importOriginal<object>();
    return { ...actual, [component]: () => null };
  });
}

const { useDocumentContext } = await import('@/editor/DocumentContext');
const { useUnresolvedPageAddress } = await import('@/lib/unresolved-page-address');
const { usePendingTreeCreates } = await import('@/components/file-tree-pending-creates');

type ShownWindow = ReturnType<typeof useDocumentContext> & {
  readonly unresolvedAddress: ReturnType<typeof useUnresolvedPageAddress>;
  readonly pendingRows: readonly string[];
};
let rendered: ShownWindow | null = null;
let sidebarShown = false;

function WindowUnderTest() {
  rendered = {
    ...useDocumentContext(),
    unresolvedAddress: useUnresolvedPageAddress(),
    pendingRows: usePendingTreeCreates().map((row) => row.treePath),
  };
  return sidebarShown ? <FileTree /> : null;
}

vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorPane: WindowUnderTest };
});

const { App } = await import('./App');
const { FileTree } = await import('@/components/FileTree');
await import('@/components/file-tree-listing-sources');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');
const { openPageOnScreen } = await import('@/test-utils/page-on-screen.test-helper');

function shown(): ShownWindow {
  if (rendered === null) throw new Error('the window has not rendered');
  return rendered;
}

function sidebarRow(path: string): Promise<HTMLElement> {
  return waitFor(
    () => {
      const rows = document
        .querySelector(FILE_TREE_TAG_NAME)
        ?.shadowRoot?.querySelectorAll<HTMLElement>('[role="treeitem"]');
      const found = [...(rows ?? [])].find((row) => row.dataset.itemPath === path);
      if (found === undefined) throw new Error(`the sidebar shows no row for ${path}`);
      return found;
    },
    { timeout: 10_000 },
  );
}

function hasTab(documentPath: string): boolean {
  return shown().panes.some((pane) => pane.openTabs.includes(docTabId(documentPath)));
}

function shownDocument(): Y.Doc {
  const entry = shown().providerPool?.getActive();
  if (entry?.kind !== 'active') throw new Error('no page is open in the window');
  return entry.provider.document;
}

function writeText(text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  shownDocument().getXmlFragment('default').push([paragraph]);
}

function shownText(): string {
  return shownDocument().getXmlFragment('default').toString();
}

async function closeTab(documentPath: string): Promise<void> {
  const { focusedPaneId, closeTabInPane } = shown();
  act(() => closeTabInPane(focusedPaneId, docTabId(documentPath)));
  await waitFor(() => expect(hasTab(documentPath)).toBe(false));
}

function shows(documentPath: string): Promise<void> {
  return waitFor(() => {
    expect(window.location.hash).toBe(`#/${documentPath}`);
    expect(shown().activeTabId).toBe(docTabId(documentPath));
  });
}

function goTo(hash: string): void {
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
}

function renderApp() {
  renderWithI18n(<BaseToaster />);
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
}

interface HeldCreate {
  readonly path: string;
  readonly key: string | undefined;
  readonly answer: (response: Response) => void;
}

let creates: HeldCreate[] = [];
let answerEveryCreate: (() => Response) | null = null;
let settingsApi: SettingsApiFake | undefined;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (brainApiRoute(input) === 'documents' && method === 'POST') {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      path?: string;
      idempotencyKey?: string;
    };
    if (answerEveryCreate !== null) return answerEveryCreate();
    const { promise, resolve } = Promise.withResolvers<Response>();
    creates.push({ path: body.path ?? '', key: body.idempotencyKey, answer: resolve });
    return promise;
  }
  return new Response(null, { status: 204 });
}

function createdPaths(): string[] {
  return creates.map((create) => create.path);
}

function heldCreate(index: number): Promise<HeldCreate> {
  return waitFor(
    () => {
      const held = creates[index];
      if (held === undefined) throw new Error(`no create request number ${index + 1} was sent`);
      return held;
    },
    { timeout: 10_000 },
  );
}

function createdAs(path: string, id = documentItem(path).id): Response {
  return Response.json({ document: documentItem(path, { id }) }, { status: 201 });
}

function nameTaken(): Response {
  return publicApiError(409, 'CONFLICT', 'File already exists.', { reason: 'already_exists' });
}

function answerLost(): Response {
  return publicApiError(504, 'GATEWAY_TIMEOUT', 'The server did not answer in time.');
}

function refused(): Response {
  return publicApiError(403, 'FORBIDDEN', 'Project access denied', {});
}

function pressNewFileShortcut(): void {
  fireEvent.keyDown(window, { key: 'n', code: 'KeyN', metaKey: isMacOS(), ctrlKey: !isMacOS() });
}

rememberBrowserLocalBrainId(TEST_LOCAL_BRAIN_ID);

const RECOVERY_SCOPE = { namespace: null, storageScope: localBrainScope() };

beforeEach(async () => {
  for (const edit of await readRecoveredEdits(RECOVERY_SCOPE))
    await removeRecoveredEdit(RECOVERY_SCOPE, edit.id);
  creates = [];
  sidebarShown = false;
  answerEveryCreate = null;
  settingsApi = installSettingsApi({ brainSettings: { local: {} } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', answer);
  goTo(`#/${OPEN_PAGE}`);
  setBrainRuntime(true);
  showListing(listingOf([OPEN_PAGE]));
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  rendered = null;
  __resetPageListCacheForTests();
  act(() => setBrainOpenState(BRAIN_OPEN));
  presentPendingBrain(null);
  collabUrl = FIRST_COLLAB_URL;
  queryClient.clear();
  setBrainRuntime(false);
  window.localStorage.clear();
  goTo('');
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.stubGlobal('fetch', answer);
  return () => vi.unstubAllGlobals();
});

function saveOpenPageOfLastVisit(documentPath = OPEN_PAGE, documentId?: string): void {
  const address = docTabId(documentPath);
  const lastTab = documentId === undefined ? address : tabItemKey(address, documentId);
  writeEditorTabSession(editorTabSessionItem(localBrainScope()), {
    updatedAt: null,
    focusedPaneId: 'pane-main',
    panes: [
      { id: 'pane-main', openTabs: [lastTab], pinnedTabIds: [], activeTabId: lastTab, size: 100 },
    ],
    ...(documentId === undefined ? {} : { tabAddresses: { [lastTab]: address } }),
  });
}

describe('the address of a page', () => {
  const PLAN = 'notes/plan.md';
  const PLAN_MDX = 'notes/plan.mdx';

  function showSyncedPlanWithLineage(lineageId: string): void {
    const pool = shown().providerPool;
    if (pool === null) throw new Error('the app rendered no provider pool');
    const entry = pool.getActive();
    if (entry?.kind !== 'active') throw new Error('the page is not open');
    entry.provider.document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, lineageId);
    vi.spyOn(pool, 'getActive').mockReturnValue({ ...entry, hasSynced: true });
  }

  test('opens the page while the file list fails to load', async () => {
    showListing(listingOf([], { error: 'Could not load the file list' }));
    goTo('#/guides/intro.mdx');
    renderApp();

    await shows('guides/intro.mdx');
    expect(shown().unresolvedAddress).toBeNull();
  });

  test.each([
    {
      comment: 'is found',
      answer: { ok: true, value: { path: PLAN, messages: [] } },
      address: `#/${PLAN}`,
      opened: PLAN,
    },
    {
      comment: 'is gone',
      answer: { ok: false, reason: 'not-found' },
      address: '#/',
      opened: '',
    },
  ])(
    'of a comment keeps the page of the last visit away until the comment $comment',
    async ({ answer, address, opened }) => {
      saveOpenPageOfLastVisit();
      const lookup = Promise.withResolvers<unknown>();
      onTestFinished(() => lookup.resolve(answer));
      readCommentThread.mockReturnValueOnce(lookup.promise);
      showListing(listingOf([OPEN_PAGE, PLAN]));
      goTo(hashFromThreadId('thread-1'));
      renderApp();
      await waitFor(() => expect(readCommentThread).toHaveBeenCalledWith('thread-1'));
      expect(shown().openTabs).toEqual([docTabId(OPEN_PAGE)]);
      expect(shown().activeTabId).toBeNull();

      lookup.resolve(answer);

      await waitFor(() => expect(shown().activeTarget?.target).toBe(opened));
      expect(window.location.hash).toBe(address);
    },
  );

  test.each([
    {
      person: 'goes back to it',
      does: () => {
        window.location.hash = `#/${OPEN_PAGE}`;
      },
      sees: () => expect(shownDocument()).toBeInstanceOf(Y.Doc),
    },
    {
      person: 'closes it',
      does: () => act(() => emitLocalMenuAction('close-active-tab-or-window')),
      sees: () => expect(shown().openTabs).toEqual([]),
    },
  ])(
    'that leads nowhere gives back the page of the last visit: a person $person',
    async ({ does, sees }) => {
      saveOpenPageOfLastVisit();
      goTo('#/deleted/');
      renderApp();
      await waitFor(() => expect(shown().unresolvedAddress).toBe('not-found'));
      await waitFor(() => expect(shown().activeTabId).toBe(docTabId(OPEN_PAGE)));

      does();

      await waitFor(sees);
    },
  );

  test('keeps its anchor when the same document moves from .md to .mdx', async () => {
    showListing(listingOf([PLAN], { docId: 'doc-plan' }));
    goTo(`#/${PLAN}#goals`);
    renderApp();
    await waitFor(() => expect(shown().activeTabId).toBe(docTabId(PLAN)));
    showSyncedPlanWithLineage('doc-plan');

    act(() => showListing(listingOf([PLAN_MDX], { docId: 'doc-plan' })));

    await waitFor(() => expect(window.location.hash).toBe('#/notes/plan.mdx#goals'));
    expect(shown().activeTabId).toBe(docTabId(PLAN_MDX));
  });

  test.for([
    ['plan.md', 'archive/plan.md'],
    [PLAN, 'archive/plan.md'],
    [PLAN_MDX, 'notes/roadmap.mdx'],
    [`${PLAN_MDX}#goals`, 'notes/roadmap.mdx'],
  ] as const)(
    'of the last visit keeps the page one types in on the screen while it follows it from %s to %s',
    async ([address, moved]) => {
      const opened = address.replace('#goals', '');
      saveOpenPageOfLastVisit(opened, 'doc-plan');
      showListing(listingOf([], { loading: true }));
      goTo(`#/${address}`);
      renderApp();
      await waitFor(() => expect(shown().activeTabId).toBe(docTabId(opened)));
      shownDocument().getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-plan');
      openPageOnScreen(opened).view.focus();

      showListedDocuments({ [moved]: 'doc-plan' });

      expect(shown().unresolvedAddress).toBeNull();
      expect(shown().activeTarget).toMatchObject({ kind: 'doc', documentPath: opened });
      await shows(moved);
      expect(shown().unresolvedAddress).toBeNull();
    },
  );

  test('is not taken by a different page listed under the open page name with another extension', async () => {
    showListing(listingOf([PLAN], { docId: 'doc-plan' }));
    goTo(`#/${PLAN}#goals`);
    renderApp();
    await waitFor(() => expect(shown().activeTabId).toBe(docTabId(PLAN)));
    showSyncedPlanWithLineage('doc-plan');

    act(() => showListing(listingOf([PLAN_MDX], { docId: 'doc-unrelated' })));

    await waitFor(() => expect(shown().unresolvedAddress).toBe('not-found'));
    expect(window.location.hash).toBe('#/notes/plan.md#goals');
  });

  test('is not found when a person goes back to it from a file after the page took another extension, and the file closes once it is deleted', async () => {
    const diagram = 'notes/diagram.png';
    const license = 'LICENSE';
    showListing(listingOf([PLAN], { assets: [diagram], files: [license] }));
    goTo(`#/${PLAN}`);
    renderApp();
    await shows(PLAN);
    for (const file of [license, diagram]) {
      window.location.hash = hashFromAssetPath(file);
      await waitFor(() => expect(shown().activeTabId).toBe(assetTabId(file)));
    }

    act(() => showListing(listingOf([PLAN_MDX], { assets: [diagram], files: [license] })));
    window.location.hash = `#/${PLAN}`;

    await waitFor(() => expect(shown().unresolvedAddress).toBe('not-found'));
    expect(window.location.hash).toBe(`#/${PLAN}`);
    expect(shown().openTabs).toContain(assetTabId(diagram));

    act(() => showListing(listingOf([PLAN_MDX], { files: [license] })));
    await waitFor(() => expect(shown().openTabs).not.toContain(assetTabId(diagram)));
    expect(shown().openTabs).toContain(assetTabId(license));
  });
});

describe('a new page', () => {
  test('a refused page keeps its text through every Try again, and its card goes once the page is created or its tab is closed', async () => {
    renderApp();
    await shows(OPEN_PAGE);
    pressNewFileShortcut();
    await shows('notes/untitled.md');
    writeText('Not lost to a refusal');

    (await heldCreate(0)).answer(refused());
    await screen.findAllByRole('heading', { name: CREATE_FAILED }, { timeout: 10_000 });
    expect(screen.getAllByText('Project access denied').length).toBeGreaterThan(0);
    expect(screen.getAllByText(KEPT_ON_DEVICE).length).toBeGreaterThan(0);
    expect(window.location.hash).toBe('#/notes/untitled.md');
    expect(shownText()).toContain('Not lost to a refusal');
    expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull();
    expect(screen.queryAllByRole('heading', { name: STILL_REFUSED })).toEqual([]);

    const tryAgain = screen.getAllByRole('button', { name: 'Try again' })[0] as HTMLElement;
    await userEvent.click(tryAgain);
    const second = await heldCreate(1);
    expect(second.path).toBe('notes/untitled.md');
    expect(tryAgain.isConnected).toBe(true);
    expect(window.document.activeElement).toBe(tryAgain);
    expect(tryAgain.textContent).toBe('Trying again');
    second.answer(refused());
    await screen.findAllByRole('heading', { name: STILL_REFUSED }, { timeout: 10_000 });
    expect(shownText()).toContain('Not lost to a refusal');

    await userEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0] as HTMLElement);
    (await heldCreate(2)).answer(createdAs('notes/untitled.md'));
    await waitFor(() =>
      expect(screen.queryAllByRole('heading', { name: STILL_REFUSED })).toEqual([]),
    );
    expect(shownText()).toContain('Not lost to a refusal');

    pressNewFileShortcut();
    (await heldCreate(3)).answer(refused());
    const secondPageFailed = { name: /^Couldn.t create untitled-2$/ };
    await screen.findAllByRole('heading', secondPageFailed, { timeout: 10_000 });
    await closeTab('notes/untitled-2.md');
    await waitFor(() => expect(screen.queryAllByRole('heading', secondPageFailed)).toEqual([]));
  });

  test('retrying a dismissed create from its secondary card announces each result while storage still leads', async () => {
    renderApp();
    await shows(OPEN_PAGE);
    await act(async () => markDocRefusedForStorage(OPEN_PAGE));
    onTestFinished(() => clearDocRefusedForStorage(OPEN_PAGE));
    pressNewFileShortcut();
    (await heldCreate(0)).answer(refused());
    const tray = await screen.findByRole('region', { name: 'Notifications' });
    const notice = await within(tray).findByRole('dialog', { name: CREATE_FAILED });
    await userEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
    await waitFor(() => expect(notice).not.toBeInTheDocument());
    const dot = screen.getByTestId('sync-status-dot');
    const lead = "This computer's disk is full";
    expect(dot).toHaveAccessibleName(lead);
    await userEvent.click(dot);
    const popover = await screen.findByTestId('sync-status-popover');
    const retry = () => within(popover).getByRole('button', { name: 'Try again' });
    const events = recordLiveRegions();
    const status = screen.getByTestId('sync-status-announcer');
    expect(status).toHaveTextContent(lead);
    const writes = (text: string) =>
      events().filter(
        (event) =>
          event.kind === 'write' &&
          event.element === status &&
          event.state.exposed &&
          !event.state.busy &&
          event.state.text.includes(text),
      );
    await userEvent.click(retry());
    const firstRetry = await heldCreate(1);
    const trying = 'Trying again to create untitled';
    await waitFor(() => expect(writes(trying)).toHaveLength(1));
    firstRetry.answer(refused());
    await within(popover).findByRole('heading', { name: STILL_REFUSED });
    await waitFor(() => expect(writes(STILL_REFUSED)).toHaveLength(1));
    expect(within(tray).queryByRole('dialog', { name: /couldn.t create untitled/i })).toBeNull();
    await userEvent.click(retry());
    const secondRetry = await heldCreate(2);
    await waitFor(() => expect(writes(trying)).toHaveLength(2));
    secondRetry.answer(nameTaken());
    const renamed = await heldCreate(3);
    expect(renamed.path).toBe('notes/untitled-2.md');
    await waitFor(() =>
      expect(within(popover).queryByRole('heading', { name: STILL_REFUSED })).toBeNull(),
    );
    expect(writes('Page created')).toHaveLength(0);
    renamed.answer(createdAs('notes/untitled-2.md'));
    await waitFor(() => expect(writes('Page created')).toHaveLength(1));
    expect(dot).toHaveAccessibleName(lead);
    expect(within(popover).queryByRole('heading', { name: STILL_REFUSED })).toBeNull();
    expect(within(tray).queryByRole('dialog', { name: /couldn.t create untitled/i })).toBeNull();
    expect(
      events().filter(
        (event) =>
          event.kind === 'write' &&
          event.element === tray &&
          /couldn.t create untitled/i.test(event.state.text),
      ),
    ).toEqual([]);
  });

  test('two new pages waiting at once each keep their tab and text, and closing one does not cancel its create', async () => {
    renderApp();
    await shows(OPEN_PAGE);
    pressNewFileShortcut();
    await shows('notes/untitled.md');
    writeText('Still mine');
    pressNewFileShortcut();
    await shows('notes/untitled-2.md');
    await waitFor(() =>
      expect(createdPaths()).toEqual(['notes/untitled.md', 'notes/untitled-2.md']),
    );

    (await heldCreate(1)).answer(createdAs('notes/untitled-2.md'));
    await waitFor(() => expect(listing.pages.has('notes/untitled-2.md')).toBe(true));
    act(() => shown().activateTabInPane(shown().focusedPaneId, docTabId('notes/untitled.md')));
    await shows('notes/untitled.md');
    await waitFor(() => expect(shownText()).toContain('Still mine'));

    await closeTab('notes/untitled.md');
    (await heldCreate(0)).answer(createdAs('notes/untitled.md'));
    await waitFor(() => expect(listing.pages.has('notes/untitled.md')).toBe(true));
    expect(screen.queryAllByRole('heading', { name: CREATE_FAILED })).toEqual([]);
    window.location.hash = '#/notes/untitled.md';
    await shows('notes/untitled.md');
    await waitFor(() => expect(shownText()).toContain('Still mine'));
  });

  test('while the page list loads, each press opens its own page, a taken name moves the shown one, and both keep their tabs once the list arrives', async () => {
    renderApp();
    await shows(OPEN_PAGE);
    act(() => showListing(listingOf([OPEN_PAGE], { loading: true })));

    pressNewFileShortcut();
    await shows('notes/untitled.md');
    pressNewFileShortcut();
    await shows('notes/untitled-2.md');
    await waitFor(() =>
      expect(createdPaths()).toEqual(['notes/untitled.md', 'notes/untitled-2.md']),
    );
    expect(hasTab('notes/untitled.md')).toBe(true);
    writeText('Typed while the list loads');

    (await heldCreate(1)).answer(nameTaken());
    await shows('notes/untitled-3.md');
    const moved = await heldCreate(2);
    expect(moved.path).toBe('notes/untitled-3.md');

    act(() => showListing(listingOf([OPEN_PAGE, 'notes/untitled-2.md'])));
    expect(hasTab('notes/untitled.md')).toBe(true);
    expect(hasTab('notes/untitled-3.md')).toBe(true);
    moved.answer(createdAs('notes/untitled-3.md'));
    await waitFor(() => expect(listing.pages.has('notes/untitled-3.md')).toBe(true));
    expect(window.location.hash).toBe('#/notes/untitled-3.md');
    expect(shownText()).toContain('Typed while the list loads');
  });

  test.each([
    { person: 'stays in the draft', sidebar: false },
    { person: 'comes back by its row in the sidebar to try again', sidebar: true },
  ])(
    'a draft keeps its numbered tab and the words typed next when the list shows who took its first name and the person $person',
    async ({ sidebar }) => {
      const open = 'page-a.md';
      const taken = 'untitled.md';
      const numbered = 'untitled-2.md';
      const before = { [open]: documentItem(open).id };
      const theirs = { ...before, [taken]: documentItem(taken).id };
      sidebarShown = sidebar;
      showListedDocuments(before);
      goTo(`#/${open}`);
      renderApp();
      await shows(open);
      if (sidebar) await sidebarRow(open);
      pressNewFileShortcut();
      await shows(taken);
      writeText('Draft before the reply');
      showListedDocuments(theirs);
      let answered = 0;
      if (sidebar) {
        (await heldCreate(answered++)).answer(answerLost());
        (await heldCreate(answered++)).answer(nameTaken());
        await screen.findAllByRole('heading', { name: CREATE_FAILED }, { timeout: 10_000 });
        window.location.hash = `#/${open}`;
        await shows(open);
        fireEvent.click(await sidebarRow(taken));
        await shows(taken);
        expect(shownText()).toContain('Draft before the reply');
        await userEvent.click(
          screen.getAllByRole('button', { name: 'Try again' })[0] as HTMLElement,
        );
      } else (await heldCreate(answered++)).answer(nameTaken());
      await shows(numbered);
      (await heldCreate(answered)).answer(createdAs(numbered));
      await waitFor(() => expect(listing.pages.has(numbered)).toBe(true));
      showListedDocuments({ ...theirs, [numbered]: documentItem(numbered).id });
      expect(shown().activeTabId).toBe(docTabId(numbered));

      writeText('Typed next');
      const saved = shown().providerPool?.peek(numbered)?.provider?.document;
      expect(shownDocument()).toBe(saved);
      expect(shownText()).toMatch(/Draft before the reply.*Typed next/);
    },
  );

  test('a draft keeps its tab when a page open in another tab is renamed to its name', async () => {
    const theirPage = 'plan.md';
    const taken = 'untitled.md';
    const numbered = 'untitled-2.md';
    const theirs = documentItem(theirPage).id;
    const open = { 'page-a.md': documentItem('page-a.md').id };
    const lastTab = docTabId(theirPage);
    writeEditorTabSession(editorTabSessionItem(localBrainScope()), {
      updatedAt: null,
      focusedPaneId: 'pane-main',
      panes: [
        { id: 'pane-main', openTabs: [lastTab], pinnedTabIds: [], activeTabId: null, size: 100 },
      ],
    });
    goTo('#/page-a.md');
    showListedDocuments({ ...open, [theirPage]: theirs });
    renderApp();
    await shows('page-a.md');
    expect(shown().openTabs).toContain(lastTab);
    pressNewFileShortcut();
    await shows(taken);
    writeText('Draft before the reply');

    showListedDocuments({ ...open, [taken]: theirs });
    await waitFor(() => expect(hasTab(theirPage)).toBe(false));
    (await heldCreate(0)).answer(nameTaken());
    await shows(numbered);
    (await heldCreate(1)).answer(createdAs(numbered));
    await waitFor(() => expect(listing.pages.has(numbered)).toBe(true));
    showListedDocuments({ ...open, [taken]: theirs, [numbered]: documentItem(numbered).id });
    expect(shown().activeTabId).toBe(docTabId(numbered));
    expect(shownText()).toContain('Draft before the reply');
  });

  test('a name taken after the person left the new page leaves them where they went, and its pending row goes when the brain connection is rebuilt', async () => {
    renderApp();
    await shows(OPEN_PAGE);
    act(() => showListing(listingOf([OPEN_PAGE], { loading: true })));
    pressNewFileShortcut();
    await shows('notes/untitled.md');
    await waitFor(() => expect(shown().pendingRows).toEqual(['notes/untitled.md']));
    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/notes/page-a.md'));

    (await heldCreate(0)).answer(nameTaken());
    expect((await heldCreate(1)).path).toBe('notes/untitled-2.md');
    await waitFor(() => expect(hasTab('notes/untitled-2.md')).toBe(true));
    expect(window.location.hash).toBe('#/notes/page-a.md');

    act(() => showListing(listingOf([OPEN_PAGE, 'notes/untitled.md'])));
    await shows('notes/page-a.md');
    expect(hasTab('notes/untitled-2.md')).toBe(true);

    expect(shown().pendingRows).toEqual(['notes/untitled-2.md']);
    act(() => showCollabUrl('ws://localhost:2/collab'));
    await waitFor(() => expect(shown().pendingRows).toEqual([]));
  });

  test('a page named on Home is created once the page list loads, numbered past a taken name, and opens for typing before the server answers', async () => {
    showListing(listingOf([OPEN_PAGE, 'plan.mdx', 'notes/plan.mdx'], { loading: true }));
    rememberNewDocumentIntent(window.location.pathname, 'plan.mdx');
    goTo('#new-doc');
    renderApp();
    await waitFor(() => expect(rendered).not.toBeNull());
    expect(createdPaths()).toEqual([]);
    expect(window.location.hash).toBe('#new-doc');

    act(() => showListing(listingOf([OPEN_PAGE, 'plan.mdx', 'notes/plan.mdx'])));

    const create = await heldCreate(0);
    expect(create.path).toMatch(/(^|\/)plan-2\.mdx$/);
    await shows(create.path);
    expect(shown().unresolvedAddress).toBeNull();
    expect(claimArrivalEditorFocus(getBrainScope().brainPath, create.path)).not.toBeNull();
    expect(takeNewDocumentIntent(window.location.pathname)).toBeNull();
  });

  test('in a brain that did not finish opening, a page opens only once the server creates it, and each refusal says what happened', async () => {
    showListing(listingOf([OPEN_PAGE, 'Meeting notes.md']));
    act(() => setBrainOpenState(FAILED_OPEN));
    rememberNewDocumentIntent(window.location.pathname, 'Meeting notes.md');
    goTo('#new-doc');
    renderApp();

    const named = await heldCreate(0);
    expect(named.path).toBe('Meeting notes-2.md');
    named.answer(refused());
    const dialog = await screen.findByRole('dialog', { name: 'New file' }, { timeout: 10_000 });
    await waitFor(() =>
      expect(
        within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'File name' }).value,
      ).toBe('Meeting notes-2.md'),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull());

    window.location.hash = `#/${OPEN_PAGE}`;
    await shows(OPEN_PAGE);
    const press = async (response: Response) => {
      const sent = creates.length;
      pressNewFileShortcut();
      const create = await heldCreate(sent);
      expect(create.path).toBe('notes/untitled.md');
      expect(window.location.hash).toBe('#/notes/page-a.md');
      create.answer(response);
    };
    const noticed = (title: string) =>
      waitFor(() => expect(shownNotices().map((notice) => notice.title)).toContain(title));

    await press(
      publicApiError(503, 'SERVICE_UNAVAILABLE', 'The project did not finish opening.', {
        reason: 'unavailable',
        type: 'urn:openknowledge:error:brain-open-failed',
      }),
    );
    await noticed("This brain couldn't finish opening, so editing is off.");
    await press(
      publicApiError(507, 'INSUFFICIENT_STORAGE', STORAGE_LIMIT_REACHED_MESSAGES.documentStorage, {
        type: 'urn:openknowledge:error:storage-limit-reached',
        reason: 'storage_limit_reached',
      }),
    );
    await noticed('This workspace is out of storage');
    let tries = 0;
    answerEveryCreate = () => {
      tries += 1;
      return publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout', {});
    };
    pressNewFileShortcut();
    for (const nth of [1, 2, 3, 4]) await waitFor(() => expect(tries).toBeGreaterThanOrEqual(nth));
    await noticed(PAGE_MAY_EXIST);
    answerEveryCreate = null;
    expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull();
    expect(window.location.hash).toBe('#/notes/page-a.md');

    await press(createdAs('notes/untitled.md'));
    await shows('notes/untitled.md');
  });

  test('in a brain still being set up, the tab does not open before the page is recorded on this device, and a clashing address names both files', async () => {
    showListing(listingOf([OPEN_PAGE, 'page-b.md']));
    renderApp();
    await shows(OPEN_PAGE);
    act(() => presentPendingBrain('brain-being-set-up'));

    pressNewFileShortcut();
    await screen.findByRole('dialog', { name: 'New file' }, { timeout: 10_000 });
    expect(window.location.hash).toBe('#/notes/page-a.md');
    expect(createdPaths()).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull());

    window.location.hash = '#/Page-B.md';
    const heading = await screen.findByRole('heading', {
      name: 'Page-B.md clashes with page-b.md, whose name differs only by letter case or accents.',
    });
    expect([...heading.querySelectorAll('bdi')].map((name) => name.textContent)).toEqual([
      'Page-B.md',
      'page-b.md',
    ]);
  });

  test('Back from a page made on the empty page of a phone shows the page before', async () => {
    renderApp();
    await shows(OPEN_PAGE);
    act(() => shown().openNewTabInPane(shown().focusedPaneId, { tabsHidden: true }));
    await waitFor(() => expect(window.location.hash).toBe(''));

    act(() => emitCreateUntitledFile({ paneId: shown().focusedPaneId }));
    const { path, answer } = await heldCreate(0);
    await shows(path);
    answer(createdAs(path));
    await waitFor(() => expect(listing.pages.has(path)).toBe(true));

    window.history.back();
    await shows(OPEN_PAGE);
  });

  test('a new file asked for in another pane opens in that pane, beside its page, even when focus moves while it is created', async () => {
    const other = 'guides/intro.md';
    showListing(listingOf([OPEN_PAGE, other]));
    renderApp();
    await shows(OPEN_PAGE);
    window.location.hash = `#/${other}`;
    await waitFor(() => expect(shown().activeTabId).toBe(docTabId(other)));
    await act(async () => shown().moveTabToNewPane(docTabId(other), 'right'));
    const [first, second] = shown().panes;
    if (first === undefined || second === undefined) throw new Error('the window did not split');
    act(() => shown().focusPane(first.id));
    const tabsOfSecond = () => shown().panes.find(({ id }) => id === second.id)?.openTabs;

    act(() => emitCreateUntitledFile({ paneId: second.id }));
    const opened = await heldCreate(0);
    expect(opened.path).toBe('guides/untitled.md');
    await waitFor(() => expect(tabsOfSecond()).toContain(docTabId('guides/untitled.md')));
    expect(shown().focusedPaneId).toBe(second.id);
    opened.answer(createdAs('guides/untitled.md'));
    await waitFor(() => expect(listing.pages.has('guides/untitled.md')).toBe(true));

    act(() => setBrainOpenState(FAILED_OPEN));
    act(() => shown().focusPane(first.id));
    act(() => emitCreateUntitledFile({ paneId: second.id }));
    const awaited = await heldCreate(1);
    expect(awaited.path).toBe('guides/untitled-2.md');
    act(() => shown().focusPane(first.id));
    awaited.answer(createdAs('guides/untitled-2.md'));
    await waitFor(() => expect(tabsOfSecond()).toContain(docTabId('guides/untitled-2.md')));
    expect(shown().focusedPaneId).toBe(second.id);
  });
});

describe('new pages a window was still creating when it crashed', () => {
  function heldPageState(text: string): Uint8Array {
    const doc = new Y.Doc();
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(text)]);
    doc.getXmlFragment('default').push([paragraph]);
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return state;
  }

  async function keepCopyOfCrashedWindow(
    documentPath: string,
    resume: RecoveredEdit['resume'],
  ): Promise<string> {
    const lock = `ok-held-page-copy:${crypto.randomUUID()}`;
    await saveRecoveredEdit(RECOVERY_SCOPE, {
      documentPath,
      branch: '_unknown_',
      markdown: `Kept text of ${documentPath}\n`,
      reason: 'page-not-created',
      editorKind: undefined,
      heldBy: lock,
      heldState: heldPageState(`Kept text of ${documentPath}`),
      ...(resume === undefined ? {} : { resume }),
    });
    return lock;
  }

  test.each([
    { colleague: 'keeps it', later: 'kept', listed: 'before the draft is created' },
    { colleague: 'renames it', later: 'renamed', listed: 'before the draft is created' },
    { colleague: 'renames it', later: 'renamed', listed: 'with the draft, before the answer' },
    { colleague: 'renames it', later: 'renamed', listed: 'after the draft is created' },
    { colleague: 'deletes it', later: 'deleted', listed: 'before the draft is created' },
    { colleague: 'deletes it', later: 'deleted', listed: 'after the draft is created' },
  ] as const)(
    'a draft that comes back to a tab already tied to the page of a colleague stays in it when the colleague $colleague and the list shows that $listed',
    async ({ later: fate, listed }) => {
      const crash = crypto.randomUUID();
      const openPage = 'page-a.md';
      const first = `${crash}.md`;
      const last = fate === 'kept' ? `${crash}-2.md` : first;
      const theirs = documentItem(first).id;
      const own = documentItem(`own ${last}`).id;
      const open = { [openPage]: documentItem(openPage).id };
      const later = { kept: first, renamed: 'plan.md', deleted: null }[fate];
      const savedKeys = () =>
        Object.keys(
          readEditorTabSession(editorTabSessionItem(localBrainScope())).tabAddresses ?? {},
        );
      sidebarShown = true;
      const theirPage = later === null ? {} : { [later]: theirs };
      const lock = await keepCopyOfCrashedWindow(first, {
        create: 'sending',
        idempotencyKey: null,
        keyFirstSentAt: null,
      });
      const granted = Promise.withResolvers<void>();
      const tabTied = Promise.withResolvers<void>();
      onTestFinished(() => tabTied.resolve());
      void navigator.locks.request(lock, () => {
        granted.resolve();
        return tabTied.promise;
      });
      await granted.promise;
      goTo(hashFromDocPath(storedDocumentPath(first)));
      showListedDocuments({ ...open, [first]: theirs });
      renderApp();
      await shows(first);
      await waitFor(() => expect(savedKeys()).toContain(tabItemKey(docTabId(first), theirs)));
      window.location.hash = `#/${openPage}`;
      await shows(openPage);
      tabTied.resolve();
      const create = await heldCreate(0);
      expect(create.path).toBe(first);
      await waitFor(() => expect(savedKeys()).not.toContain(tabItemKey(docTabId(first), theirs)));

      fireEvent.click(await sidebarRow(first));
      await shows(first);
      if (listed === 'before the draft is created') showListedDocuments({ ...open, ...theirPage });
      if (listed === 'with the draft, before the answer')
        showListedDocuments({ ...open, ...theirPage, [last]: own });
      expect(shown().openTabs).toEqual([docTabId(first), docTabId(openPage)]);
      if (fate === 'kept') {
        create.answer(nameTaken());
        (await heldCreate(1)).answer(createdAs(last, own));
      } else create.answer(createdAs(last, own));
      await waitFor(() => expect(shown().providerPool?.documentPathsAwaitingCreate()).toEqual([]));
      window.location.hash = `#/${openPage}`;
      await shows(openPage);
      showListedDocuments({ ...open, ...theirPage, [last]: own });

      expect(shown().openTabs).toEqual([docTabId(last), docTabId(openPage)]);
      await waitFor(() => expect(savedKeys()).toContain(tabItemKey(docTabId(last), own)));
      window.location.hash = hashFromDocPath(storedDocumentPath(last));
      await shows(last);
      expect(shownText()).toContain(`Kept text of ${first}`);
    },
  );

  test('resume with fresh keys for expired requests and offer only refused pages for recovery', async () => {
    const crash = crypto.randomUUID();
    const EXPIRED = `notes/${crash} a expired.md`;
    const NAMED = `notes/${crash} b named.md`;
    const REFUSED = `notes/${crash} c refused.md`;
    const SENT = `notes/${crash} d sent.md`;
    const offered = () =>
      recoveryCopyOffers()
        .map(({ documentPath }) => documentPath)
        .filter((path) => path.includes(crash))
        .toSorted();
    const sentDocument = documentItem(SENT, { brainId: TEST_LOCAL_BRAIN_ID });
    settingsApi?.replaceEveryAnswer('brains.documents.get', sentDocument);
    settingsApi?.failEvery(
      'brains.documents.get',
      { status: 404, message: 'Document not found', data: { resource: 'document' } },
      (request) => request.params.documentId !== sentDocument.id,
    );
    const key = crypto.randomUUID();
    await keepCopyOfCrashedWindow(SENT, {
      create: 'sending',
      idempotencyKey: key,
      keyFirstSentAt: Date.now() - 60_000,
    });
    await keepCopyOfCrashedWindow(NAMED, {
      create: 'sending',
      idempotencyKey: null,
      keyFirstSentAt: null,
    });
    const expiredKey = crypto.randomUUID();
    await keepCopyOfCrashedWindow(EXPIRED, {
      create: 'sending',
      idempotencyKey: expiredKey,
      keyFirstSentAt: Date.now() - 20 * 60_000,
    });
    await keepCopyOfCrashedWindow(REFUSED, undefined);
    goTo(hashFromDocPath(storedDocumentPath(SENT)));

    const app = renderApp();

    await waitFor(() => expect(createdPaths().toSorted()).toEqual([EXPIRED, NAMED, SENT]), {
      timeout: 10_000,
    });
    await waitFor(() => expect(offered()).toEqual([REFUSED]));
    await waitFor(() => expect(shown().activeTabId).toBe(docTabId(SENT)));
    await waitFor(() => expect(shownText()).toContain(`Kept text of ${SENT}`));
    expect(shown().pendingRows.toSorted()).toEqual([EXPIRED, NAMED, SENT]);

    const resumed = (path: string) => {
      const create = creates.find((sent) => sent.path === path);
      if (create === undefined) throw new Error(`${path} was not sent again`);
      return create;
    };
    expect(resumed(SENT).key).toBe(key);
    resumed(SENT).answer(Response.json({ document: sentDocument }, { status: 201 }));
    expect(resumed(EXPIRED).key).toEqual(expect.any(String));
    expect(resumed(EXPIRED).key).not.toBe(expiredKey);
    resumed(EXPIRED).answer(nameTaken());
    const numbered = await heldCreate(3);
    expect(numbered.path).toBe(`notes/${crash} a expired-2.md`);
    numbered.answer(createdAs(numbered.path));
    resumed(NAMED).answer(nameTaken());
    expect((await heldCreate(4)).path).toBe(`notes/${crash} b named-2.md`);
    await waitFor(() => expect(shown().pendingRows).toEqual([`notes/${crash} b named-2.md`]));
    expect(shownText()).toContain(`Kept text of ${SENT}`);
    expect(creates).toHaveLength(5);
    expect(offered()).toEqual([REFUSED]);
    const kept = await readRecoveredEdits(RECOVERY_SCOPE);
    expect(kept).toContainEqual(
      expect.objectContaining({ documentPath: REFUSED, markdown: `Kept text of ${REFUSED}\n` }),
    );

    app.unmount();
    await waitFor(() =>
      expect(shownNotices()).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          title: `Unsent edits to notes/${crash} c refused were saved on this device because the page wasn't created.`,
        }),
      ),
    );
  });
});
