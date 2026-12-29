import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import {
  assetBytes,
  type LifecycleCloud,
  lifecycleCloud,
  uploadRefusal,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { rememberBrowserLocalBrainId } from '@/lib/brain-scope';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { pageCreateRefusals, retryPageCreate } from '@/lib/page-create-refusals';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { toast } from '@/lib/toast';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const OPEN_PAGE = 'notes/page-a.md';

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl: 'ws://localhost:1/collab',
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

function listingOf(pages: readonly string[]): PageList {
  return pageListDouble({
    pages: new Set(pages),
    pageMeta: new Map(pages.map((page) => [page, { size: 0, modified: '', docExt: '.md' }])),
    folderPaths: new Set(['notes']),
    addPage: listPage,
  });
}

let listing = listingOf([OPEN_PAGE]);
const listingSubscribers = new Set<() => void>();

function listPage(documentPath: string): void {
  if (!listing.pages.has(documentPath)) showListing(listingOf([...listing.pages, documentPath]));
}

function showListing(next: PageList): void {
  listing = next;
  setPageListCache({
    pages: next.pages,
    folderPaths: next.folderPaths,
    pagesBySlug: next.pagesBySlug,
    pageExtensions: next.pageExtensions,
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
  ['@/components/acp/AgentThreadClientBinder', 'AgentThreadClientBinder'],
  ['@/components/SessionsHost', 'SessionsHost'],
] as const) {
  vi.doMock(module, async (importOriginal) => {
    const actual = await importOriginal<object>();
    return { ...actual, [component]: () => null };
  });
}

const { App } = await import('./App');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');

interface HeldCreate {
  readonly path: string;
  readonly key: string | undefined;
  readonly answer: (response: Response) => void;
}

let creates: HeldCreate[] = [];
let uploads: LifecycleCloud = lifecycleCloud();
let settingsApi: SettingsApiFake | undefined;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (brainApiRoute(input)?.startsWith('uploads')) return uploads.fetch(input, init);
  if (brainApiRoute(input) !== 'documents' || method !== 'POST')
    return new Response(null, { status: 204 });
  const body = JSON.parse(String(init?.body ?? '{}')) as { path?: string; idempotencyKey?: string };
  const { promise, resolve } = Promise.withResolvers<Response>();
  creates.push({ path: body.path ?? '', key: body.idempotencyKey, answer: resolve });
  return promise;
}

function heldCreate(index: number): Promise<HeldCreate> {
  return waitFor(() => {
    const held = creates[index];
    if (held === undefined) throw new Error(`no create request number ${index + 1} was sent`);
    return held;
  });
}

async function renderApp(): Promise<void> {
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <App />
      <BaseToaster />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(window.document.querySelector('.ProseMirror')).not.toBeNull(), {
    timeout: 10_000,
  });
}

function focusedEditor(): HTMLElement | null {
  return window.document.activeElement?.closest<HTMLElement>('.ProseMirror') ?? null;
}

rememberBrowserLocalBrainId(TEST_LOCAL_BRAIN_ID);

beforeEach(() => {
  creates = [];
  uploads = lifecycleCloud();
  settingsApi = installSettingsApi({ brainSettings: { local: {} } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `${window.location.pathname}#/${OPEN_PAGE}`);
  setBrainRuntime(true);
  showListing(listingOf([OPEN_PAGE]));
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  __resetCloudUploadQueueForTests();
  __resetPageListCacheForTests();
  queryClient.clear();
  setBrainRuntime(false);
  window.localStorage.clear();
  window.history.replaceState(null, '', window.location.pathname);
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a new page takes typing before its create is answered, is sent again under one key, and moves with its text and cursor when its name is taken', async () => {
  await renderApp();

  await userEvent.keyboard(isMacOS() ? '{Meta>}n{/Meta}' : '{Control>}n{/Control}');
  await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled.md'));
  await waitFor(() => expect(focusedEditor()).not.toBeNull());
  await waitFor(() => expect(creates.map((create) => create.path)).toEqual(['notes/untitled.md']));
  await userEvent.keyboard('Typed before ');
  const editorUnderFirstName = focusedEditor();
  expect(editorUnderFirstName?.textContent).toBe('Typed before ');

  const first = await heldCreate(0);
  first.answer(publicApiError(503, 'SERVICE_UNAVAILABLE', 'Busy', {}));
  act(() => notifyConnectionRecovered());
  const resent = await heldCreate(1);
  expect(first.key).toEqual(expect.any(String));
  expect({ path: resent.path, key: resent.key }).toEqual({ path: first.path, key: first.key });

  resent.answer(
    publicApiError(409, 'CONFLICT', 'File already exists.', { reason: 'already_exists' }),
  );
  await waitFor(() => expect(window.location.hash).toBe('#/notes/untitled-2.md'));
  const moved = await heldCreate(2);
  expect(moved.path).toBe('notes/untitled-2.md');
  await waitFor(() => {
    const editor = focusedEditor();
    expect(editor).not.toBeNull();
    expect(editor).not.toBe(editorUnderFirstName);
    expect(editor?.textContent).toBe('Typed before ');
  });
  await userEvent.keyboard('and after the move');
  expect(focusedEditor()?.textContent).toBe('Typed before and after the move');

  moved.answer(Response.json({ document: documentItem('notes/untitled-2.md') }, { status: 201 }));
  await waitFor(() => expect(listing.pages.has('notes/untitled-2.md')).toBe(true));
  expect(window.location.hash).toBe('#/notes/untitled-2.md');
  expect(focusedEditor()?.textContent).toBe('Typed before and after the move');
  expect(screen.queryByRole('dialog', { name: 'New file' })).toBeNull();

  window.history.back();
  await waitFor(() => expect(window.location.hash).toBe('#/notes/page-a.md'));
});

test('a picture pasted into a new page waits through a refused create and stands in the page once it is created, also when that gets the next name', async () => {
  const newPage = 'notes/untitled.md';
  const nextName = 'notes/untitled-2.md';
  const uploadPhases = () => [...cloudUploadQueue().jobs().values()].map(({ phase }) => phase.kind);
  let isPageOnServer = false;
  uploads = lifecycleCloud({
    refuseCreate: () =>
      isPageOnServer ? undefined : uploadRefusal('urn:openknowledge:error:document-not-found'),
  });
  await renderApp();
  await userEvent.keyboard(isMacOS() ? '{Meta>}n{/Meta}' : '{Control>}n{/Control}');
  await waitFor(() => expect(window.location.hash).toBe(`#/${newPage}`));
  await waitFor(() => expect(focusedEditor()).not.toBeNull());
  const create = await heldCreate(0);

  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([assetBytes('png')], 'image.png', { type: 'image/png' }));
  focusedEditor()?.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  await waitFor(() => expect(uploadPhases()).toEqual(['waiting']));

  create.answer(publicApiError(403, 'FORBIDDEN', 'Project access denied', {}));
  await waitFor(() =>
    expect(pageCreateRefusals().map(({ documentPath }) => documentPath)).toEqual([newPage]),
  );
  expect(uploadPhases()).toEqual(['waiting']);
  const retried = retryPageCreate(newPage);
  const again = await heldCreate(1);
  expect(uploadPhases()).toEqual(['waiting']);
  expect(uploads.createBodies).toHaveLength(1);

  isPageOnServer = true;
  again.answer(
    publicApiError(409, 'CONFLICT', 'File already exists.', { reason: 'already_exists' }),
  );
  const moved = await heldCreate(2);
  moved.answer(Response.json({ document: documentItem(nextName) }, { status: 201 }));
  expect(await retried).toBe(true);
  await waitFor(() => expect(window.location.hash).toBe(`#/${nextName}`));
  await waitFor(() => expect(cloudUploadQueue().hasPending()).toBe(false));
  expect(
    uploads.createBodies.map(({ target }) =>
      target.kind === 'new' ? target.parentDocumentPath : target.kind,
    ),
  ).toEqual([newPage, newPage]);
  await waitFor(() =>
    expect(focusedEditor()?.querySelector('img:not(.ProseMirror-separator)')).toBeInstanceOf(
      HTMLImageElement,
    ),
  );
  await waitFor(() => expect(shownNotices()).toEqual([]));
});
