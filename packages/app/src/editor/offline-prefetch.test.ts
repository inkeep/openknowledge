import { publicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import { DocumentListEntrySchema } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { symlinkRow } from '@/lib/brain-listing.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import {
  offlineAssetsOfListing,
  offlinePagesOfListing,
  startOfflinePrefetch,
  withinScope,
} from './offline-prefetch';

type CacheResult = 'cached' | 'skipped' | 'deferred' | 'failed' | 'redirected';

interface Page {
  documentPath: string;
  modified: string;
  revision?: string;
}

function page(documentPath: string, minute: number, revision = `epoch:${minute}`): Page {
  return {
    documentPath,
    modified: `2026-09-30T10:${String(minute).padStart(2, '0')}:00.000Z`,
    revision,
  };
}

type PrefetchOptions = Parameters<typeof startOfflinePrefetch>[0];

function harness(options: {
  pages?: Page[];
  local?: string[];
  revisions?: Record<string, string>;
  results?: Record<string, CacheResult>;
  storageRoom?: () => boolean;
  loadPages?: () => Promise<Page[]>;
  assets?: Partial<NonNullable<PrefetchOptions['assets']>>;
  maxAssetBytes?: number;
  downloadMs?: number;
}) {
  const local = new Set(options.local ?? []);
  const state = {
    online: true,
    revisions: { ...options.revisions },
    revisionWrites: [] as Record<string, string>[],
    cached: [] as string[],
    pages: options.pages ?? [page('a', 1)],
    results: { ...options.results },
    pageLoads: 0,
  };
  let canRunChanged: (() => void) | null = null;
  const stop = startOfflinePrefetch({
    target: {
      listLocalCopies: async () => new Set(local),
      cacheDocumentForOffline: async (documentPath) => {
        state.cached.push(documentPath);
        if (options.downloadMs !== undefined)
          await new Promise((resolve) => setTimeout(resolve, options.downloadMs));
        const result = state.results[documentPath] ?? 'cached';
        if (result === 'cached') local.add(documentPath);
        return result;
      },
    },
    ...(options.assets === undefined
      ? {}
      : {
          assets: {
            list: async () => [],
            saved: async () => new Map(),
            save: async () => 'cached',
            forget: async () => {},
            ...options.assets,
          },
        }),
    ...(options.maxAssetBytes === undefined ? {} : { maxAssetBytes: options.maxAssetBytes }),
    loadPages:
      options.loadPages ??
      (async () => {
        state.pageLoads += 1;
        return state.pages;
      }),
    readRevisions: async () => ({ ...state.revisions }),
    writeRevisions: async (revisions) => {
      state.revisionWrites.push(revisions);
      state.revisions = revisions;
    },
    canRun: () => state.online,
    subscribeCanRun: (listener) => {
      canRunChanged = listener;
      return () => {
        canRunChanged = null;
      };
    },
    hasStorageRoom: async () => options.storageRoom?.() ?? true,
    exclusive: (run) => run(),
    startDelayMs: 1_000,
    betweenDocumentsMs: 10,
    rerunMs: 60_000,
    maxConsecutiveFailures: 2,
    storageCheckEvery: 2,
  });
  stops.push(stop);
  const announceCanRun = () => canRunChanged?.();
  return { state, stop, announceCanRun };
}

const stops: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('a run whose listing stopped because its brain is no longer shown ends without a warning', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  let listings = 0;
  const { state } = harness({
    pages: [page('kept', 1)],
    loadPages: async () => {
      listings += 1;
      throw publicApiScopeEnded(new DOMException('The brain is no longer shown.', 'AbortError'));
    },
  });

  await vi.advanceTimersByTimeAsync(1_000);

  expect(listings).toBe(1);
  expect(state.cached).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
});

test('downloads every document in the brain, the most recently changed first', async () => {
  const minutes = Array.from({ length: 31 }, (_, index) => (index * 7) % 31);
  const { state } = harness({ pages: minutes.map((minute) => page(`changed-${minute}`, minute)) });

  await vi.advanceTimersByTimeAsync(999);
  expect(state.cached).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);

  const newestFirst = [...minutes].sort((a, b) => b - a);
  expect(state.cached).toEqual(newestFirst.map((minute) => `changed-${minute}`));
  expect(state.revisionWrites).toHaveLength(16);
  expect(state.revisionWrites[0]).toEqual({ 'changed-30': 'epoch:30', 'changed-29': 'epoch:29' });
  expect(state.revisions).toEqual(
    Object.fromEntries(minutes.map((minute) => [`changed-${minute}`, `epoch:${minute}`])),
  );
});

test('skips documents already saved at the same revision and refreshes changed ones', async () => {
  const { state } = harness({
    pages: [page('same', 5), page('changed', 6, 'epoch:99'), page('lost', 7)],
    local: ['same', 'changed'],
    revisions: { same: 'epoch:5', changed: 'epoch:6', lost: 'epoch:7', deleted: 'epoch:1' },
  });

  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['lost', 'changed']);
  expect(state.revisions).toEqual({ same: 'epoch:5', changed: 'epoch:99', lost: 'epoch:7' });
});

test('runs again later and picks up documents changed since the last run', async () => {
  const { state } = harness({ pages: [page('a', 1)] });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.cached).toEqual(['a']);

  state.pages = [page('a', 2, 'epoch:2'), page('b', 1)];
  await vi.advanceTimersByTimeAsync(43_000);
  expect(state.cached).toEqual(['a']);
  await vi.advanceTimersByTimeAsync(18_000);

  expect(state.cached).toEqual(['a', 'a', 'b']);
});

test('devices that start together run again at different moments, none later than the interval', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.999);
  onTestFinished(() => random.mockRestore());
  const early = harness({ pages: [page('a', 1)] });
  const late = harness({ pages: [page('a', 1)] });
  await vi.advanceTimersByTimeAsync(2_000);
  expect([early.state.pageLoads, late.state.pageLoads]).toEqual([1, 1]);

  await vi.advanceTimersByTimeAsync(45_000);
  expect([early.state.pageLoads, late.state.pageLoads]).toEqual([2, 1]);

  await vi.advanceTimersByTimeAsync(15_000);
  expect([early.state.pageLoads, late.state.pageLoads]).toEqual([2, 2]);
});

test('a page changed while a long download was under way is saved right after it, not another interval later', async () => {
  const many = Array.from({ length: 100 }, (_, index) => page(`old-${index}`, 1));
  const { state } = harness({ pages: [page('a', 2), ...many], downloadMs: 790 });
  await vi.advanceTimersByTimeAsync(2_000);
  state.pages = [page('a', 3, 'epoch:3'), ...many];

  await vi.advanceTimersByTimeAsync(79_000);
  expect(state.pageLoads).toBe(1);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(state.pageLoads).toBe(2);
  expect(state.cached.filter((path) => path === 'a')).toEqual(['a', 'a']);
});

test('a finished run is not repeated when the connection returns, unless the computer slept past the next one', async () => {
  const { state } = harness({ pages: [page('a', 1)] });
  await vi.advanceTimersByTimeAsync(2_000);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.pageLoads).toBe(1);

  vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.pageLoads).toBe(2);
});

test('a hidden window does not even ask for the list, and catches up soon after it is shown again', async () => {
  const shown = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', shown);
  const { state } = harness({ pages: [page('a', 1)] });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.pageLoads).toBe(1);

  shown.visibilityState = 'hidden';
  state.pages = [page('a', 2, 'epoch:2')];
  await vi.advanceTimersByTimeAsync(600_000);
  expect(state.pageLoads).toBe(1);

  shown.visibilityState = 'visible';
  shown.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.pageLoads).toBe(2);
  expect(state.cached).toEqual(['a', 'a']);
});

test('a window hidden during a run starts no further page, file or list of files until it is shown again', async () => {
  const shown = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', shown);
  const hide = () => {
    shown.visibilityState = 'hidden';
  };
  const show = () => {
    shown.visibilityState = 'visible';
    shown.dispatchEvent(new Event('visibilitychange'));
  };
  const file = (path: string) => ({ path, version: 'v1', size: 1, viewKind: 'image' as const });
  const list = vi.fn(async () => [file('a.png'), file('b.png')]);
  const saved = new Map<string, string>();
  const save = vi.fn(async ({ path }: { path: string }) => {
    saved.set(path, 'v1');
    if (path === 'a.png') hide();
    return 'cached' as const;
  });
  const { state } = harness({
    pages: [page('a', 2), page('b', 1)],
    downloadMs: 100,
    assets: { list, save, saved: async () => new Map(saved) },
  });
  await vi.advanceTimersByTimeAsync(1_050);
  hide();
  await vi.advanceTimersByTimeAsync(2_000);
  expect([state.cached, list.mock.calls.length]).toEqual([['a'], 0]);

  show();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(state.cached).toEqual(['a', 'b']);
  expect(save.mock.calls.map(([{ path }]) => path)).toEqual(['a.png']);

  show();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(save.mock.calls.map(([{ path }]) => path)).toEqual(['a.png', 'b.png']);
});

test('a clock set back during a run does not postpone the next one', async () => {
  const { state } = harness({ pages: [page('a', 1)], downloadMs: 1_000 });
  await vi.advanceTimersByTimeAsync(1_500);
  vi.setSystemTime(Date.now() - 60 * 60_000);
  await vi.advanceTimersByTimeAsync(62_000);
  expect(state.pageLoads).toBe(2);
});

test('gives up after repeated failures and resumes when the connection comes back', async () => {
  const { state } = harness({
    pages: [page('a', 3), page('b', 2), page('c', 1)],
    results: { a: 'failed', b: 'failed' },
  });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.cached).toEqual(['a', 'b']);
  expect(state.revisions).toEqual({});

  state.results = {};
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'b', 'c', 'a', 'b']);
  expect(Object.keys(state.revisions).sort()).toEqual(['a', 'b', 'c']);
});

test('documents the server redirected to a new name do not count as failures', async () => {
  const { state } = harness({
    pages: [page('a', 4), page('b', 3), page('c', 2), page('d', 1)],
    results: { a: 'redirected', b: 'redirected', c: 'redirected' },
  });
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'b', 'c', 'd']);
  expect(state.revisions).toEqual({ d: 'epoch:1' });
});

test('a document that fails between successes does not end the run', async () => {
  const { state } = harness({
    pages: [page('a', 4), page('b', 3), page('c', 2), page('d', 1)],
    results: { a: 'failed', c: 'failed' },
  });
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'b', 'c', 'd']);
  expect(Object.keys(state.revisions).sort()).toEqual(['b', 'd']);
});

test('pauses while offline and continues where it left off', async () => {
  const { state } = harness({ pages: [page('a', 1), page('b', 2)] });
  state.online = false;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.cached).toEqual([]);

  state.online = true;
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(1_000);
  state.online = false;
  await vi.advanceTimersByTimeAsync(500);
  expect(state.revisionWrites).toEqual([{ b: 'epoch:2' }]);

  state.online = true;
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['b', 'a']);
});

test('a download held back from starting begins soon after it is told it can run, not at the next run', async () => {
  const { state, announceCanRun } = harness({ pages: [page('a', 1)] });
  state.online = false;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(state.pageLoads).toBe(0);

  state.online = true;
  announceCanRun();
  await vi.advanceTimersByTimeAsync(999);
  expect(state.cached).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.cached).toEqual(['a']);
});

test('a document open in the editor is not counted as downloaded', async () => {
  const { state } = harness({ pages: [page('open', 1)], results: { open: 'skipped' } });
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['open']);
  expect(state.revisions).toEqual({});
});

test('a pass the pool has to put off runs again soon instead of counting as done', async () => {
  const { state } = harness({
    pages: [page('a', 2), page('b', 1)],
    results: { a: 'deferred' },
  });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(state.cached).toEqual(['a']);
  expect(state.revisions).toEqual({});

  state.results = {};
  await vi.advanceTimersByTimeAsync(2_000);

  expect(state.cached).toEqual(['a', 'a', 'b']);
  expect(Object.keys(state.revisions).sort()).toEqual(['a', 'b']);
});

test('repeated deferrals slow down full listings until a document is saved', async () => {
  const { state } = harness({
    pages: [page('open', 3), page('a', 2), page('b', 1)],
    results: { open: 'skipped', a: 'deferred', b: 'deferred' },
  });

  await vi.advanceTimersByTimeAsync(3_500);
  expect(state.pageLoads).toBe(2);
  expect(state.revisions).toEqual({});

  state.results.a = 'cached';
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.revisions).toEqual({ a: 'epoch:2' });
  state.results.b = 'cached';
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.revisions).toEqual({ a: 'epoch:2', b: 'epoch:1' });
});

test('stops before the device runs short of storage and resumes on the next run', async () => {
  let room = true;
  const pages = Array.from({ length: 6 }, (_, index) => page(`doc-${index}`, index));
  const { state } = harness({ pages, storageRoom: () => room });
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.advanceTimersByTimeAsync(15);
  room = false;
  await vi.advanceTimersByTimeAsync(5_000);

  expect(state.cached.length).toBeGreaterThan(0);
  expect(state.cached.length).toBeLessThan(6);

  room = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(new Set(state.cached)).toEqual(new Set(pages.map((entry) => entry.documentPath)));
});

test('after the documents, saves new and changed assets, skips oversized ones and drops deleted ones', async () => {
  const saved = new Map([
    ['images/same.png', 'v1'],
    ['images/changed.png', 'v1'],
    ['images/deleted.png', 'v1'],
  ]);
  const order: string[] = [];
  const { state } = harness({
    assets: {
      list: async () => [
        { path: 'images/same.png', version: 'v1', size: 10 },
        { path: 'images/changed.png', version: 'v2', size: 10 },
        { path: 'images/new.png', version: 'v1', size: 10 },
        { path: 'videos/huge.mp4', version: 'v1', size: 5_000 },
      ],
      saved: async () => new Map(saved),
      save: async (asset) => {
        order.push(`${state.cached.length} document saved, then ${asset.path}`);
        saved.set(asset.path, asset.version);
        return 'cached';
      },
      forget: async (path) => {
        order.push(`forget ${path}`);
        saved.delete(path);
      },
    },
    maxAssetBytes: 1_000,
  });
  await vi.advanceTimersByTimeAsync(2_000);

  expect(order).toEqual([
    'forget images/deleted.png',
    '1 document saved, then images/changed.png',
    '1 document saved, then images/new.png',
  ]);
  expect(saved).toEqual(
    new Map([
      ['images/same.png', 'v1'],
      ['images/changed.png', 'v2'],
      ['images/new.png', 'v1'],
    ]),
  );
});

test('assets that keep failing move behind the rest on the next run', async () => {
  const order: string[] = [];
  harness({
    assets: {
      list: async () =>
        ['broken-1.png', 'broken-2.png', 'fine.png'].map((path) => ({
          path,
          version: 'v1',
          size: 10,
        })),
      save: async (asset) => {
        order.push(asset.path);
        return asset.path.startsWith('broken') ? 'failed' : 'cached';
      },
    },
  });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(order).toEqual(['broken-1.png', 'broken-2.png']);

  await vi.advanceTimersByTimeAsync(60_000);

  expect(order.slice(2, 3)).toEqual(['fine.png']);
});

test.each([
  ['cut short by a brain switch ends the pass quietly, even after an earlier one failed', true],
  ['that fails while its brain is still shown counts toward pausing the download', false],
])('a file download %s', async (_, switches) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  switchBrainScope({ brainPath: null });
  const listed = ['broken.png', 'last.png'].map((path) => ({ path, version: 'v1', size: 10 }));
  const tried: string[] = [];
  harness({
    assets: {
      list: async () => listed,
      save: withinScope(takeBrainRequestScope(), async (asset) => {
        tried.push(asset.path);
        if (switches && asset.path === 'last.png') switchBrainScope({ brainPath: null });
        return 'failed' as const;
      }),
    },
  });

  await vi.advanceTimersByTimeAsync(2_000);

  expect(tried).toEqual(['broken.png', 'last.png']);
  expect(warn.mock.calls).toEqual(
    switches ? [] : [['[offline] download paused after repeated failures', listed]],
  );
});

test('nothing is downloaded once stopped, before the first run or with a run to come', async () => {
  const early = harness({ pages: [page('a', 1)] });
  early.stop();
  const later = harness({ pages: [page('a', 1)] });
  await vi.advanceTimersByTimeAsync(2_000);
  later.state.pages = [page('a', 2, 'epoch:2')];
  later.stop();
  await vi.advanceTimersByTimeAsync(120_000);

  expect(early.state.cached).toEqual([]);
  expect(later.state.cached).toEqual(['a']);
});

test('checks for storage room before every file it saves', async () => {
  let room = true;
  const savedPaths: string[] = [];
  harness({
    pages: [],
    storageRoom: () => room,
    assets: {
      list: async () => [
        { path: 'videos/first.mp4', version: 'v1', size: 10 },
        { path: 'videos/second.mp4', version: 'v1', size: 10 },
      ],
      save: async (asset) => {
        savedPaths.push(asset.path);
        room = false;
        return 'cached';
      },
    },
  });
  await vi.advanceTimersByTimeAsync(2_000);

  expect(savedPaths).toEqual(['videos/first.mp4']);
});

const MIB = 1024 * 1024;

function storedRow(path: string, assetClass: string | undefined, size: number, kind = 'asset') {
  const dot = path.lastIndexOf('.');
  return {
    kind,
    path,
    extension: dot > path.lastIndexOf('/') ? path.slice(dot) : '',
    sha256: `sha-${path}`,
    size,
    ...(assetClass === undefined ? {} : { assetClass }),
  };
}

test('only files the viewer shows are saved for offline reading; a file that only ever shows the download card is not', () => {
  const listing = [
    storedRow('logs/big.log', 'text', 2 * MIB),
    storedRow('logs/small.log', 'text', 600 * 1024),
    storedRow('src/big.ts', 'text', 900 * 1024),
    storedRow('notes/nul.txt', 'generic', 9_000),
    storedRow('archive.zip', 'zip', 2 * MIB),
    storedRow('images/huge.png', 'png', 50 * MIB),
    storedRow('docs/report.pdf', 'pdf', 3 * MIB),
    storedRow('media/talk.mp4', 'mp4', 80 * MIB),
    storedRow('diagrams/flow.mmd', 'text', 2 * MIB),
    storedRow('exports/dump.log', undefined, 2 * MIB, 'file'),
    storedRow('exports/readme.txt', undefined, 2_000, 'file'),
  ];

  expect(offlineAssetsOfListing(listing, 'cloud').map((asset) => asset.path)).toEqual([
    'logs/small.log',
    'src/big.ts',
    'images/huge.png',
    'docs/report.pdf',
    'media/talk.mp4',
    'exports/readme.txt',
  ]);
});

test('a brain download saves the images the viewer draws, skill-folder images included, and leaves out images the browser cannot decode', () => {
  const listing = [
    storedRow('skills/demo/LOGO.PNG', 'skillfile', 40_000),
    storedRow('skills/demo/logo.svg', 'skillfile', 2_000),
    storedRow('media/anim.png', 'apng', 90_000),
    storedRow('icons/icon.bmp', 'bmp', 9_000),
    storedRow('photos/photo.heic', 'heic', 3 * MIB),
    storedRow('photos/photo.heif', 'heif', 3 * MIB),
    storedRow('photos/disguised.png', 'heic', 3 * MIB),
    storedRow('scans/scan.tiff', 'tiff', 3 * MIB),
  ];

  expect(offlineAssetsOfListing(listing, 'cloud').map((asset) => asset.path)).toEqual([
    'skills/demo/LOGO.PNG',
    'media/anim.png',
    'icons/icon.bmp',
  ]);
});

test('a link in the listing is prefetched as neither a page nor an asset', () => {
  const listing = [
    DocumentListEntrySchema.parse({
      kind: 'document',
      documentPath: 'docs/a',
      path: 'docs/a.md',
      docExt: '.md',
      size: 1,
      modified: '2026-06-24T00:00:00.000Z',
    }),
    DocumentListEntrySchema.parse({
      kind: 'asset',
      path: 'docs/notes.txt',
      assetExt: 'txt',
      referencedBy: [],
      sha256: 'a'.repeat(64),
      size: 2_000,
      assetClass: 'text',
    }),
    symlinkRow('notes', 'docs'),
    symlinkRow('notes.txt', 'docs/notes.txt'),
  ];

  expect(offlinePagesOfListing(listing).map((page) => page.documentPath)).toEqual(['docs/a']);
  expect(offlineAssetsOfListing(listing, 'cloud').map((asset) => asset.path)).toEqual([
    'docs/notes.txt',
  ]);
});
