import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import {
  type DocumentListEntry,
  DocumentListEntrySchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { afterEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { localBrainPrincipal } from '@/lib/brain-principal';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import type { DocumentListing } from '@/lib/documents-fetch';
import { currentAssetVersionHost } from '@/lib/listed-asset-version';
import { listOfflineAssets, readOfflineAssetForUrl, saveOfflineAsset } from '@/lib/offline-assets';
import {
  offlineListingDatabaseName,
  readOfflineListing,
  writeOfflineListing,
} from '@/lib/offline-listing-store';
import { noteServerContentChanged } from '@/lib/server-content-changes';
import { startBrainOfflinePrefetch } from './offline-prefetch';

const listings = new Map<string, DocumentListEntry[]>();

vi.mock('@/lib/documents-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/documents-fetch')>();
  return {
    ...actual,
    fetchDocumentListShared: async (): Promise<DocumentListing> => {
      const shown = getShownBrain();
      const brainId = shown?.kind === 'cloud' ? shown.brain.brainId : '';
      return { entries: listings.get(brainId) ?? [], request: 0, listed: null };
    },
  };
});

const ACCOUNT_ID = 'usr_1';
const SERVER = 'https://app.openknowledge.com';
const PREFETCH_START_MS = 15_000;
const PREFETCH_RERUN_MS = 10 * 60_000;
const stops: (() => void)[] = [];

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

function show(brainId: string): void {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { location: new URL(`${SERVER}/projects/${brainId}/`) }),
  );
  switchBrainScope({ brainPath: `/projects/${brainId}` });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(SERVER)), accountId: ACCOUNT_ID },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: ACCOUNT_ID,
    displayName: ACCOUNT_ID,
    displayEmail: '',
    display_name: ACCOUNT_ID,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
  });
}

function bytesOf(path: string, version: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${path}@${version}`);
}

function answerFiles(answer: (url: URL) => { url: URL; bytes: Uint8Array<ArrayBuffer> }): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const served = answer(new URL(String(input), SERVER));
      const response = new Response(served.bytes, { headers: { 'content-type': 'image/png' } });
      Object.defineProperty(response, 'url', { value: served.url.href });
      return response;
    }),
  );
}

function serveFiles(onRequest: (path: string, version: string) => void = () => {}): string[] {
  const requested: string[] = [];
  answerFiles((url) => {
    const path = url.searchParams.get('path') ?? '';
    const version = url.searchParams.get('etag') ?? '';
    requested.push(`${path}@${version}`);
    onRequest(path, version);
    return { url, bytes: bytesOf(path, version) };
  });
  return requested;
}

function fileRow(path: string, version: string): DocumentListEntry {
  return DocumentListEntrySchema.parse({
    kind: 'asset',
    path,
    assetExt: 'png',
    referencedBy: [],
    etag: version,
    size: 12,
    assetClass: 'png',
  });
}

function pageRow(documentPath: string, revision = 'epoch:1'): DocumentListEntry {
  return DocumentListEntrySchema.parse({
    kind: 'document',
    documentPath,
    path: `${documentPath}.md`,
    docExt: '.md',
    size: 1,
    modified: '2026-12-01T00:00:00.000Z',
    revision,
  });
}

async function save(path: string, version: string): Promise<void> {
  expect(await saveOfflineAsset({ path, version, size: 12 })).toBe('cached');
}

async function savedBytes(path: string): Promise<string | null> {
  const blob = await readOfflineAssetForUrl(assetHref(path));
  return blob === null ? null : new TextDecoder().decode(await blob.arrayBuffer());
}

async function prefetchHeld(name: string): Promise<boolean> {
  const { held } = await navigator.locks.query();
  return (held ?? []).some((lock) => lock.name === name);
}

function startPrefetch(
  cacheDocumentForOffline: (documentPath: string) => Promise<'cached'> = async () => 'cached',
  localCopies: readonly string[] = [],
) {
  const lock = `${issued(offlineListingDatabaseName())}:prefetch`;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  stops.push(
    startBrainOfflinePrefetch({
      listLocalCopies: async () => new Set(localCopies),
      cacheDocumentForOffline,
    }),
  );
  return lock;
}

async function passEnded(lock: string): Promise<void> {
  await vi.waitFor(async () => expect(await prefetchHeld(lock)).toBe(false), { timeout: 10_000 });
}

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  listings.clear();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

test('a file download that starts after the person switched brains leaves the newly shown brain’s saved files as they were', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const requested = serveFiles();
  show(second);
  await save('images/b.png', 'v-second');
  show(first);
  listings.set(first, [fileRow('images/a.png', 'v-first'), fileRow('images/b.png', 'v-first')]);
  requested.length = 0;

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(
    async () => {
      expect(requested).toEqual(['images/a.png@v-first']);
      expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'v-first']]));
      expect(vi.getTimerCount()).toBe(1);
    },
    { timeout: 10_000 },
  );
  expect(await prefetchHeld(lock)).toBe(true);

  show(second);
  await passEnded(lock);

  expect(await listOfflineAssets()).toEqual(new Map([['images/b.png', 'v-second']]));
  expect(await savedBytes('images/b.png')).toBe('images/b.png@v-second');
});

test('a file download that answers after the person switched brains leaves the newly shown brain’s saved files as they were', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  let switched = false;
  serveFiles((path, version) => {
    if (path === 'images/b.png' && version === 'v-first' && !switched) {
      switched = true;
      show(second);
    }
  });
  show(second);
  await save('images/b.png', 'v-second');
  show(first);
  listings.set(first, [fileRow('images/b.png', 'v-first')]);

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(switched).toBe(true), { timeout: 10_000 });
  await passEnded(lock);

  expect(await listOfflineAssets()).toEqual(new Map([['images/b.png', 'v-second']]));
  expect(await savedBytes('images/b.png')).toBe('images/b.png@v-second');
});

test('removing a file the old brain no longer lists, interrupted by a brain switch, leaves the newly shown brain’s saved files as they were', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  serveFiles();
  show(second);
  await save('images/y.png', 'v-second');
  show(first);
  await save('images/x.png', 'v-first');
  await save('images/y.png', 'v-first');
  listings.set(first, []);

  const removed: unknown[] = [];
  const deleteFromStore = IDBObjectStore.prototype.delete;
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
    this: IDBObjectStore,
    key: IDBValidKey | IDBKeyRange,
  ) {
    removed.push(key);
    if (removed.length === 1) show(second);
    return deleteFromStore.call(this, key);
  });

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(removed[0]).toBe('images/x.png'), { timeout: 10_000 });
  await passEnded(lock);

  expect(await listOfflineAssets()).toEqual(new Map([['images/y.png', 'v-second']]));
  expect(await savedBytes('images/y.png')).toBe('images/y.png@v-second');
});

test('a page download that finishes after the person switched brains leaves the newly shown brain’s record of downloaded pages as it was', async () => {
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const kept = { 'notes/kept': 'epoch:7' };
  show(second);
  await writeOfflineListing('prefetched-revisions', kept);
  show(first);
  listings.set(first, [pageRow('notes/new')]);

  const asked: string[] = [];
  const lock = startPrefetch(async (documentPath) => {
    asked.push(documentPath);
    show(second);
    return 'cached';
  });
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(asked).toEqual(['notes/new']), { timeout: 10_000 });
  await passEnded(lock);

  expect(await readOfflineListing('prefetched-revisions')).toEqual(kept);
});

test('the local browser editor saves images without downloading listed or changed pages', async () => {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { location: new URL('http://127.0.0.1:3000/') }),
  );
  setBrowserBrainId(crypto.randomUUID());
  bindBrowserBrainPrincipal(
    localBrainPrincipal({ id: 'sam', displayName: 'Sam', displayEmail: '', source: 'git_config' }),
  );
  const kept = { previous: 'epoch:7' };
  await writeOfflineListing('prefetched-revisions', kept);
  serveFiles();
  listings.set('', [pageRow('notes/new'), fileRow('images/a.png', 'v1')]);
  const download = vi.fn(async () => 'cached' as const);
  const lock = startPrefetch(download);
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await passEnded(lock);
  expect(await savedBytes('images/a.png')).toBe('images/a.png@v1');

  listings.set('', [pageRow('notes/new', 'epoch:2'), fileRow('images/a.png', 'v2')]);
  await vi.advanceTimersByTimeAsync(PREFETCH_RERUN_MS);
  await passEnded(lock);

  expect(download).not.toHaveBeenCalled();
  expect(await savedBytes('images/a.png')).toBe('images/a.png@v2');
  expect(await readOfflineListing('prefetched-revisions')).toEqual(kept);
});

test('a pass that runs to its end while the brain stays shown saves its files and its record', async () => {
  const first = crypto.randomUUID();
  serveFiles();
  show(first);
  listings.set(first, [pageRow('notes/new'), fileRow('images/a.png', 'v-first')]);

  const lock = startPrefetch();
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(
    async () => {
      expect(await listOfflineAssets()).toEqual(new Map([['images/a.png', 'v-first']]));
    },
    { timeout: 10_000 },
  );
  await passEnded(lock);

  expect(await readOfflineListing('prefetched-revisions')).toEqual({ 'notes/new': 'epoch:1' });
  expect(await savedBytes('images/a.png')).toBe('images/a.png@v-first');
});

test('a page somebody keeps changing is downloaded again at the next run ten minutes later, not after each change', async () => {
  const brainId = crypto.randomUUID();
  show(brainId);
  listings.set(brainId, [pageRow('notes/busy')]);
  const downloaded: string[] = [];
  const lock = startPrefetch(
    async (documentPath) => {
      downloaded.push(documentPath);
      return 'cached';
    },
    ['notes/busy'],
  );
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(downloaded).toEqual(['notes/busy']), { timeout: 10_000 });
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), { timeout: 10_000 });
  await vi.advanceTimersByTimeAsync(1_000);
  await passEnded(lock);

  for (let change = 2; change <= 20; change += 1) {
    listings.set(brainId, [pageRow('notes/busy', `epoch:${change}`)]);
    noteServerContentChanged(['notes/busy']);
    noteServerContentChanged(undefined);
    await vi.advanceTimersByTimeAsync(10_000);
  }
  expect(downloaded).toEqual(['notes/busy']);

  await vi.advanceTimersByTimeAsync(PREFETCH_RERUN_MS - 19 * 10_000);
  await vi.waitFor(() => expect(downloaded).toEqual(['notes/busy', 'notes/busy']), {
    timeout: 10_000,
  });
});

test('another window already downloading this brain leaves this one with nothing to do', async () => {
  const first = crypto.randomUUID();
  const requested = serveFiles();
  show(first);
  listings.set(first, [pageRow('notes/new'), fileRow('images/a.png', 'v-first')]);
  const pagesAsked: string[] = [];
  const otherWindowDone = Promise.withResolvers<void>();
  const lock = `${issued(offlineListingDatabaseName())}:prefetch`;
  const otherWindow = navigator.locks.request(lock, () => otherWindowDone.promise);
  await vi.waitFor(async () => expect(await prefetchHeld(lock)).toBe(true));

  startPrefetch(async (documentPath) => {
    pagesAsked.push(documentPath);
    return 'cached';
  });
  await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));

  expect({ pagesAsked, requested }).toEqual({ pagesAsked: [], requested: [] });
  otherWindowDone.resolve();
  await otherWindow;
});

const sha256 = (digit: string) => digit.repeat(64);

test.each([
  [
    'whole',
    { etag: `"sha256-${sha256('a')}"`, sha256: sha256('a') },
    { etag: `"sha256-${sha256('b')}"`, sha256: sha256('b') },
  ],
  [
    'in parts',
    { etag: `"sha256-parts-8388608-${sha256('a')}"` },
    { etag: `"sha256-parts-8388608-${sha256('b')}"` },
  ],
])(
  'a file uploaded %s, replaced while it was being saved and then put back, is saved with the bytes it was put back to, and not fetched again',
  async (_, original, replacement) => {
    const path = 'images/chart.png';
    const brainId = crypto.randomUUID();
    let current: { readonly etag: string; readonly sha256?: string } = original;
    let fetches = 0;
    answerFiles((url) => {
      fetches += 1;
      if (url.searchParams.get('etag') !== current.etag) url.searchParams.set('etag', current.etag);
      return { url, bytes: bytesOf(path, current.etag) };
    });
    show(brainId);
    expect(currentAssetVersionHost()).toBe('cloud');
    const list = () => listings.set(brainId, [{ ...fileRow(path, current.etag), ...current }]);
    const nextRun = async (lock: string, saved: string) => {
      await vi.waitFor(
        async () => expect(await listOfflineAssets()).toEqual(new Map([[path, saved]])),
        { timeout: 10_000 },
      );
      await passEnded(lock);
    };
    list();
    current = replacement;

    const lock = startPrefetch();
    await vi.advanceTimersByTimeAsync(PREFETCH_START_MS);
    await nextRun(lock, replacement.etag);
    expect(await savedBytes(path)).toBe(`${path}@${replacement.etag}`);

    current = original;
    list();
    await vi.advanceTimersByTimeAsync(PREFETCH_RERUN_MS);
    await nextRun(lock, original.etag);
    expect(await savedBytes(path)).toBe(`${path}@${original.etag}`);
    expect(fetches).toBe(2);

    await vi.advanceTimersByTimeAsync(PREFETCH_RERUN_MS);
    await passEnded(lock);
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    expect(fetches).toBe(2);
  },
);
