import { setImmediate } from 'node:timers/promises';
import { DEFAULT_DIRECTORY_SORT } from '@inkeep/openknowledge-core/namespace/order';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { fileEntryToTreePath } from './file-tree-adapter';
import { FileTreeListingController } from './file-tree-listing-controller';
import type { DirectoryListingSource, DirectoryPageResult } from './file-tree-listing-source';
import { STALE_REFRESH_PRESERVE_WINDOW_MS } from './file-tree-merge';
import type { DocumentEntry, FileEntry, FolderEntry } from './file-tree-utils';

const startedAt = Date.parse('2026-05-21T00:00:00Z');

function document(path: string): DocumentEntry {
  return { kind: 'document', documentPath: path, docExt: '.md', size: 0, modified: '' };
}

function folder(path: string): FolderEntry {
  return { kind: 'folder', path, entryKey: `folder:${path}`, size: 0, modified: '' };
}

function page(
  entries: FileEntry[],
  revision: number,
  nextCursor: string | null = null,
): DirectoryPageResult {
  return {
    kind: 'page',
    page: { entries, nextCursor, revision: String(revision) },
  };
}

type RevisionsResult = Awaited<ReturnType<DirectoryListingSource['readRevisions']>>;

const lost = { kind: 'network-error', cause: new TypeError('Failed to fetch') } as const;

function startListing({
  holdRevisionReads = false,
  pageSize = 200,
  saved = null,
}: {
  holdRevisionReads?: boolean;
  pageSize?: number;
  saved?: readonly FileEntry[] | null;
} = {}) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: startedAt });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const pending: {
    path: string;
    cursor: string | undefined;
    resolve: (result: DirectoryPageResult) => void;
  }[] = [];
  const pendingRevisionReads: {
    paths: readonly string[];
    resolve: (result: RevisionsResult) => void;
  }[] = [];
  const controller = new FileTreeListingController({
    source: {
      listPage: ({ path, cursor, signal }) => {
        const { promise, resolve } = Promise.withResolvers<DirectoryPageResult>();
        const abort = () => resolve({ kind: 'stale' });
        signal.addEventListener('abort', abort, { once: true });
        pending.push({ path, cursor, resolve });
        return promise.finally(() => signal.removeEventListener('abort', abort));
      },
      readRevisions: async (paths) => {
        if (!holdRevisionReads) return { kind: 'unsupported' };
        const { promise, resolve } = Promise.withResolvers<RevisionsResult>();
        pendingRevisionReads.push({ paths, resolve });
        return promise;
      },
    },
    pageSize,
    retainedEntryBudget: 100,
    isRelaunchInFlight: () => false,
    savedEntries: { read: async () => saved, write: () => undefined },
  });
  onTestFinished(async () => {
    controller.dispose();
    await setImmediate();
  });
  controller.configure({
    visibility: { showHiddenFiles: false },
    sort: DEFAULT_DIRECTORY_SORT,
    messages: {
      fallbackErrorTitle: 'Failed to load documents',
      couldNotReachServerTitle: 'Could not reach server',
    },
  });
  controller.start();

  return {
    controller,
    paths: () => controller.getSnapshot().entries.map(fileEntryToTreePath).sort(),
    async takeRequest(path: string, cursor?: string) {
      await setImmediate();
      const request = pending.shift();
      if (request === undefined)
        throw new Error(`Expected a listing request for ${path || 'root'}`);
      expect(request.path).toBe(path);
      expect(request.cursor).toBe(cursor);
      return async (result: DirectoryPageResult) => {
        request.resolve(result);
        await setImmediate();
      };
    },
    async takeRevisionRead() {
      await setImmediate();
      const read = pendingRevisionReads.shift();
      if (read === undefined) throw new Error('Expected a revision read');
      return {
        paths: [...read.paths].sort(),
        reply: async (revisions: ReadonlyMap<string, string | null>) => {
          read.resolve({ kind: 'revisions', revisions });
          await setImmediate();
        },
        lose: async () => {
          read.resolve(lost);
          await setImmediate();
        },
      };
    },
  };
}

describe('Files search after a folder changes', () => {
  const plans: FolderEntry = { kind: 'folder', path: 'Plans', size: 0, modified: '' };

  test('search reads a changed folder again after it was closed', async () => {
    const { controller, paths, takeRequest } = startListing();
    const root = await takeRequest('');
    await root(page([plans], 1));
    controller.observeExpandedFolderPaths(['Plans/']);
    const first = await takeRequest('Plans');
    await first(page([document('Plans/Outline.md')], 1));
    controller.observeExpandedFolderPaths([]);
    controller.handleFilesChanged(['Plans']);

    controller.setSearchActive(true);
    expect(controller.getSnapshot().searchCoverage).toBe('loading');
    const refresh = await takeRequest('Plans');
    controller.handleFilesChanged(['Plans']);
    await refresh(page([document('Plans/Draft.md')], 2));
    expect(paths()).toEqual(['Plans/', 'Plans/Draft.md']);
    expect(controller.getSnapshot().searchCoverage).toBe('loading');
    const latest = await takeRequest('Plans');
    await latest(page([document('Plans/Notes.md')], 3));
    expect(paths()).toEqual(['Plans/', 'Plans/Notes.md']);
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
  });

  test('an open search takes in a new folder with all its pages, and never says meanwhile that it is searching', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 2 });
    const root = await takeRequest('');
    const home = document('Home.md');
    await root(page([home], 1));
    controller.setSearchActive(true);
    const coverage = new Set([controller.getSnapshot().searchCoverage]);
    onTestFinished(
      controller.subscribe(() => coverage.add(controller.getSnapshot().searchCoverage)),
    );

    controller.handleFilesChanged(['Plans']);
    const refresh = await takeRequest('');
    await refresh(page([plans, home], 2));
    const first = await takeRequest('Plans');
    await first(page([document('Plans/Brief.md'), document('Plans/Notes.md')], 1, 'next'));
    const last = await takeRequest('Plans', 'next');
    await last(page([document('Plans/Outline.md')], 1));
    expect(paths()).toEqual([
      'Home.md',
      'Plans/',
      'Plans/Brief.md',
      'Plans/Notes.md',
      'Plans/Outline.md',
    ]);
    expect(coverage).toEqual(new Set(['complete']));
  });

  test('a folder now listed as empty loses its last cached match', async () => {
    const { controller, paths, takeRequest } = startListing();
    const root = await takeRequest('');
    await root(page([plans], 1));
    controller.setSearchActive(true);
    const first = await takeRequest('Plans');
    await first(page([document('Plans/Draft.md')], 1));
    controller.setSearchActive(false);

    controller.handleFilesChanged(['Plans', '']);
    const parent = await takeRequest('');
    await parent(page([{ ...plans, hasChildren: false }], 2));
    controller.setSearchActive(true);
    const empty = await takeRequest('Plans');
    await empty(page([], 2));
    expect(paths()).toEqual(['Plans/']);
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
  });

  test('a page deleted while its folder is being read again leaves the search complete', async () => {
    const { controller, paths, takeRequest } = startListing();
    const root = await takeRequest('');
    await root(page([plans], 1));
    controller.setSearchActive(true);
    const first = await takeRequest('Plans');
    await first(page([document('Plans/Draft.md'), document('Plans/Notes.md')], 1));

    controller.handleFilesChanged(['Plans']);
    await takeRequest('Plans');
    controller.setEntries((entries) =>
      entries.filter((entry) => fileEntryToTreePath(entry) !== 'Plans/Draft.md'),
    );
    const latest = await takeRequest('Plans');
    await latest(page([document('Plans/Notes.md')], 2));
    expect(paths()).toEqual(['Plans/', 'Plans/Notes.md']);
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
  });

  test.each([
    { change: 'renames', next: { ...folder('Plans'), path: 'Roadmap' } },
    { change: 'deletes and creates again', next: { ...folder('Plans'), entryKey: 'folder:new' } },
  ])('a folder that somebody $change during its read is read again', async ({ next }) => {
    const { controller, paths, takeRequest } = startListing();
    const root = await takeRequest('');
    await root(page([folder('Plans')], 1));
    controller.setSearchActive(true);
    const old = await takeRequest('Plans');
    controller.handleFilesChanged(['']);
    const parent = await takeRequest('');
    await old({ kind: 'missing' });
    await parent(page([next], 2));
    const parentAgain = await takeRequest('');
    await parentAgain(page([next], 2));

    const first = await takeRequest(next.path);
    await first(page([document(`${next.path}/Notes.md`)], 1));
    expect(paths()).toEqual([`${next.path}/`, `${next.path}/Notes.md`]);
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
  });

  test('a failed refresh leaves results incomplete until the search is opened again', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const root = await takeRequest('');
    await root(page([plans], 1));
    controller.setSearchActive(true);
    const first = await takeRequest('Plans');
    await first(page([document('Plans/Draft.md')], 1));

    controller.handleFilesChanged(undefined);
    const check = await takeRevisionRead();
    await check.reply(
      new Map([
        ['', '1'],
        ['Plans', '2'],
      ]),
    );
    const refresh = await takeRequest('Plans');
    await refresh({ kind: 'unsupported' });
    expect(controller.getSnapshot().searchCoverage).toBe('partial');
    expect(paths()).toContain('Plans/Draft.md');

    controller.setSearchActive(false);
    controller.setSearchActive(true);
    const next = await takeRequest('Plans');
    await next(page([document('Plans/Final.md')], 3));
    expect(paths()).toEqual(['Plans/', 'Plans/Final.md']);
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
  });
});

describe('Files search after a lost connection', () => {
  test('a search that loses closed folders finishes once a check of the connection is answered', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const root = await takeRequest('');
    await root(page([folder('Drafts'), folder('Plans')], 1));
    controller.setSearchActive(true);
    const drafts = await takeRequest('Drafts');
    const plans = await takeRequest('Plans');
    await drafts(lost);
    await plans(lost);
    const check = await takeRevisionRead();
    await check.lose();
    await expect(takeRevisionRead()).rejects.toThrow('Expected a revision read');
    expect(controller.getSnapshot().searchCoverage).toBe('partial');

    await vi.advanceTimersByTimeAsync(2_000);
    const answered = await takeRevisionRead();
    await expect(takeRequest('Drafts')).rejects.toThrow('Expected a listing request');
    await answered.reply(new Map(answered.paths.map((path) => [path, '1'])));
    const draftsAgain = await takeRequest('Drafts');
    const plansAgain = await takeRequest('Plans');
    await draftsAgain(page([document('Drafts/Notes.md')], 1));
    await plansAgain(page([document('Plans/Outline.md')], 1));
    expect(paths()).toEqual(['Drafts/', 'Drafts/Notes.md', 'Plans/', 'Plans/Outline.md']);
    expect(controller.getSnapshot()).toMatchObject({ searchCoverage: 'complete', error: null });
  });

  test('a closed folder lost while an open one waits for the connection adds no check of its own', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const root = await takeRequest('');
    await root(page([folder('Drafts'), folder('Plans')], 1));
    controller.observeExpandedFolderPaths(['Plans/']);
    controller.setSearchActive(true);
    const plans = await takeRequest('Plans');
    const drafts = await takeRequest('Drafts');
    await plans(lost);
    await drafts(lost);
    await expect(takeRevisionRead()).rejects.toThrow('Expected a revision read');

    await vi.advanceTimersByTimeAsync(2_000);
    const check = await takeRevisionRead();
    await check.reply(new Map(check.paths.map((path) => [path, '1'])));
    const plansAgain = await takeRequest('Plans');
    await plansAgain(page([document('Plans/Outline.md')], 1));
    const draftsAgain = await takeRequest('Drafts');
    await draftsAgain(page([document('Drafts/Notes.md')], 1));
    expect(paths()).toEqual(['Drafts/', 'Drafts/Notes.md', 'Plans/', 'Plans/Outline.md']);
    expect(controller.getSnapshot()).toMatchObject({ searchCoverage: 'complete', error: null });
  });

  test('a folder closed before its read is lost still reports the connection while no search is open', async () => {
    const { controller, takeRequest } = startListing();
    const root = await takeRequest('');
    await root(page([folder('Plans')], 1));
    controller.observeExpandedFolderPaths(['Plans/']);
    const plans = await takeRequest('Plans');
    controller.observeExpandedFolderPaths([]);
    await plans(lost);
    expect(controller.getSnapshot().error).toBe('Could not reach server');
  });

  test('a search opened on saved rows reads the whole top level once it answers', async () => {
    const { controller, paths, takeRequest } = startListing({
      pageSize: 1,
      saved: [document('Saved.md')],
    });
    const root = await takeRequest('');
    expect(paths()).toEqual(['Saved.md']);
    controller.setSearchActive(true);
    await root(lost);
    expect(controller.getSnapshot().searchCoverage).toBe('partial');

    await controller.recover();
    const first = await takeRequest('');
    await first(page([document('Agenda.md')], 1, 'next'));
    const last = await takeRequest('', 'next');
    await last(page([document('Budget.md')], 1));
    expect(paths()).toEqual(['Agenda.md', 'Budget.md']);
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
  });
});

describe('FileTreeListingController after a folder write', () => {
  test('a late source listing cannot move an item back from its newly listed destination', async () => {
    const { controller, paths, takeRequest } = startListing();
    const root = await takeRequest('');
    await root(page([folder('source'), folder('destination')], 1));
    controller.observeExpandedFolderPaths(['source/', 'destination/']);
    const source = await takeRequest('source');
    const destination = await takeRequest('destination');
    const original = folder('source/child');
    await destination(page([{ ...original, path: 'destination/child' }], 1));
    await source(page([original], 1));
    expect(paths()).toEqual(['destination/', 'destination/child/', 'source/']);
    const current = await takeRequest('source');
    await current(page([document('source/other.md')], 2));
    expect(paths()).toEqual(['destination/', 'destination/child/', 'source/', 'source/other.md']);
  });

  test('a late cursor page cannot reclaim a child already listed at its destination', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 1 });
    const root = await takeRequest('');
    await root(page([folder('source'), folder('destination')], 1));
    controller.observeExpandedFolderPaths(['source/']);
    const first = await takeRequest('source');
    await first(page([document('source/a.md')], 1, 'more'));
    controller.loadMore('source/');
    const more = await takeRequest('source', 'more');
    controller.observeExpandedFolderPaths(['source/', 'destination/']);
    const destination = await takeRequest('destination');
    const original = folder('source/child');
    await destination(page([{ ...original, path: 'destination/child' }], 1));
    await more(page([original], 1));
    expect(paths()).toEqual(['destination/', 'destination/child/', 'source/', 'source/a.md']);
    const refreshed = await takeRequest('source');
    await refreshed(page([document('source/a.md')], 2));
    expect(controller.getSnapshot().directoriesWithMore.size).toBe(0);
  });

  test('reads an expanded empty folder when a refreshed parent reports its first child', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const folder: FolderEntry = {
      kind: 'folder',
      path: 'Photos',
      entryKey: 'folder:photos',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([folder], 1));
    controller.observeExpandedFolderPaths(['Photos/']);
    expect(paths()).toEqual(['Photos/']);

    controller.handleFilesChanged(undefined);
    const revisions = await takeRevisionRead();
    expect(revisions.paths).toEqual(['']);
    await revisions.reply(new Map([['', '2']]));
    const replyToRefreshedRoot = await takeRequest('');
    await replyToRefreshedRoot(page([{ ...folder, hasChildren: true }], 2));

    const replyToFirstChildRead = await takeRequest('Photos');
    await replyToFirstChildRead(page([document('Photos/Spring.md')], 1));
    expect(paths()).toEqual(['Photos/', 'Photos/Spring.md']);
  });

  test.each([
    { parentFirst: false, order: 'comes back missing' },
    {
      parentFirst: true,
      order: 'follows a pre-ack parent update',
    },
  ])(
    'keeps a renamed folder when an earlier destination lookup $order until a fresh lookup settles it',
    async ({ parentFirst }) => {
      const { controller, paths, takeRequest } = startListing();
      const welcome = document('Welcome.md');
      const orchard: FolderEntry = {
        kind: 'folder',
        path: 'Orchard',
        entryKey: 'folder:orchard',
        size: 0,
        modified: '',
        hasChildren: false,
      };
      const meadow = { ...orchard, path: 'Meadow' };
      const replyToInitialRoot = await takeRequest('');
      await replyToInitialRoot(page([orchard, welcome], 2));
      expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

      controller.observeExpandedFolderPaths(['Orchard/']);
      controller.observeExpandedFolderPaths(['Meadow/']);
      const replyToPreMoveLookup = await takeRequest('Meadow');
      expect(controller.getSnapshot().loadingDirectories).toContain('Meadow/');

      vi.setSystemTime(startedAt + 1);
      if (parentFirst) {
        controller.handleFilesChanged(['']);
      } else {
        controller.setEntries([meadow, welcome]);
        expect(paths()).toEqual(['Meadow/', 'Welcome.md']);
      }
      const replyToPostMoveRoot = await takeRequest('');
      const confirmedMeadow = { ...meadow, modified: new Date().toISOString() };
      await replyToPostMoveRoot(page([confirmedMeadow, welcome], 3));
      expect(controller.getSnapshot().entries).toContainEqual(confirmedMeadow);
      expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

      if (parentFirst) controller.setEntries([confirmedMeadow, welcome]);

      await replyToPreMoveLookup({ kind: 'missing' });

      expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

      const replyToFreshLookup = await takeRequest('Meadow');
      await replyToFreshLookup({ kind: 'missing' });

      expect(paths()).toEqual(['Welcome.md']);
    },
  );

  test('keeps a renamed folder when a reconnect probe sent before the move reports it absent, until a later probe does', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const welcome = document('Welcome.md');
    const orchard: FolderEntry = {
      kind: 'folder',
      path: 'Orchard',
      entryKey: 'folder:orchard',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([orchard, welcome], 2));

    controller.observeExpandedFolderPaths(['Orchard/']);
    controller.observeExpandedFolderPaths(['Meadow/']);
    const replyToPreMoveLookup = await takeRequest('Meadow');

    controller.handleFilesChanged(undefined);
    const preMoveProbe = await takeRevisionRead();
    expect(preMoveProbe.paths).toEqual(['', 'Meadow']);

    vi.setSystemTime(startedAt + 1);
    controller.handleFilesChanged(['']);
    const replyToPostMoveRoot = await takeRequest('');
    const meadow: FolderEntry = {
      ...orchard,
      path: 'Meadow',
      hasChildren: true,
      modified: new Date().toISOString(),
    };
    await replyToPostMoveRoot(page([meadow, welcome], 3));
    controller.setEntries([meadow, welcome]);

    await replyToPreMoveLookup({ kind: 'missing' });
    const replyToFreshLookup = await takeRequest('Meadow');
    await replyToFreshLookup(page([document('Meadow/Seed.md')], 4));
    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Welcome.md']);

    await preMoveProbe.reply(
      new Map([
        ['', '2'],
        ['Meadow', null],
      ]),
    );

    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Welcome.md']);

    const replyToRootRefresh = await takeRequest('');
    await replyToRootRefresh(page([meadow, welcome], 3));
    const replyToMeadowReread = await takeRequest('Meadow');
    await replyToMeadowReread(page([document('Meadow/Seed.md'), document('Meadow/Sprout.md')], 5));
    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Meadow/Sprout.md', 'Welcome.md']);

    controller.handleFilesChanged(undefined);
    const laterProbe = await takeRevisionRead();
    expect(laterProbe.paths).toEqual(['', 'Meadow']);
    await laterProbe.reply(
      new Map([
        ['', '5'],
        ['Meadow', null],
      ]),
    );

    expect(paths()).toEqual(['Welcome.md']);
  });

  test('keeps a newly named folder when an earlier parent listing arrives after the watcher lag window', async () => {
    const { controller, paths, takeRequest } = startListing();
    const welcome = document('Welcome.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));
    expect(paths()).toEqual(['Welcome.md']);

    const preCreatePage = page([document('Peer-note.md'), welcome], 2);
    controller.handleFilesChanged(['']);
    const replyToPreCreateListing = await takeRequest('');

    const confirmedAt = startedAt + 1;
    vi.setSystemTime(confirmedAt);
    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    vi.setSystemTime(confirmedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 100);
    await replyToPreCreateListing(preCreatePage);

    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);
  });

  test('a fresh parent listing settles a newly named folder that an earlier listing omitted because it was deleted', async () => {
    const { controller, paths, takeRequest } = startListing();
    const welcome = document('Welcome.md');
    const peerNote = document('Peer-note.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));

    controller.handleFilesChanged(['']);
    const replyToEarlierListing = await takeRequest('');

    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    vi.setSystemTime(startedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 1);
    await replyToEarlierListing(page([peerNote, welcome], 3));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    const replyToFreshListing = await takeRequest('');
    await replyToFreshListing(page([peerNote, welcome], 3));

    expect(paths()).toEqual(['Peer-note.md', 'Welcome.md']);
  });

  test('reads the parent afresh after a reconnect at the same revision when the read that would settle an omitted folder failed', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const welcome = document('Welcome.md');
    const peerNote = document('Peer-note.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));

    controller.handleFilesChanged(['']);
    const replyToEarlierListing = await takeRequest('');

    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });

    vi.setSystemTime(startedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 1);
    await replyToEarlierListing(page([peerNote, welcome], 3));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    const replyToFollowUpListing = await takeRequest('');
    await replyToFollowUpListing({
      kind: 'network-error',
      cause: new TypeError('Failed to fetch'),
    });
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    controller.handleFilesChanged(undefined);
    const reconnectProbe = await takeRevisionRead();
    expect(reconnectProbe.paths).toEqual(['']);
    await reconnectProbe.reply(new Map([['', '3']]));

    const replyToFreshListing = await takeRequest('');
    await replyToFreshListing(page([peerNote, welcome], 3));

    expect(paths()).toEqual(['Peer-note.md', 'Welcome.md']);
  });

  test('a later parent listing removes a locally named folder after the watcher lag window', async () => {
    const { controller, paths, takeRequest } = startListing();
    const welcome = document('Welcome.md');
    const peerNote = document('Peer-note.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));

    controller.handleFilesChanged(['']);
    const replyToPreCreateListing = await takeRequest('');
    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });
    await replyToPreCreateListing(page([peerNote, welcome], 2));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);
    const replyToFollowUpListing = await takeRequest('');
    await replyToFollowUpListing(page([peerNote, welcome], 2));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    controller.handleFilesChanged(['']);
    const replyToPostDeleteListing = await takeRequest('');
    vi.setSystemTime(startedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 1);
    await replyToPostDeleteListing(page([peerNote, welcome], 4));
    expect(paths()).toEqual(['Peer-note.md', 'Welcome.md']);
  });

  test('keeps a rename destination first listed on a later parent page when its earlier lookup comes back missing, until a fresh lookup settles it', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 1 });
    const welcome = document('Welcome.md');
    const orchard: FolderEntry = {
      kind: 'folder',
      path: 'Orchard',
      entryKey: 'folder:orchard',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([orchard, welcome], 2));

    controller.ensureDirectoriesLoaded(['Meadow']);
    const replyToPreMoveLookup = await takeRequest('Meadow');
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    vi.setSystemTime(startedAt + 1);
    const meadow: FolderEntry = { ...orchard, path: 'Meadow', modified: new Date().toISOString() };
    controller.handleFilesChanged(['']);
    const replyToPostMoveRoot = await takeRequest('');
    await replyToPostMoveRoot(page([orchard, welcome], 3, 'root-page-2'));
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    controller.loadMore('');
    const replyToNextRootPage = await takeRequest('', 'root-page-2');
    await replyToNextRootPage(page([meadow], 3, null));
    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    await replyToPreMoveLookup({ kind: 'missing' });

    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    const replyToFreshLookup = await takeRequest('Meadow');
    await replyToFreshLookup({ kind: 'missing' });

    expect(paths()).toEqual(['Welcome.md']);
  });

  test('a next page asked for while its folder is being read again is read once, after the last of those reads', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 1 });
    const replyToRoot = await takeRequest('');
    await replyToRoot(page([document('a.md')], 1, 'page-2 of 1'));

    controller.handleFilesChanged(['']);
    const replyToReread = await takeRequest('');
    controller.loadMore('');
    controller.loadMore('');
    controller.handleFilesChanged(['']);
    await replyToReread(page([document('a.md')], 2, 'page-2 of 2'));
    const replyToLastReread = await takeRequest('');
    await replyToLastReread(page([document('a.md')], 3, 'page-2 of 3'));

    const replyToNextPage = await takeRequest('', 'page-2 of 3');
    await replyToNextPage(page([document('b.md')], 3, 'page-3 of 3'));
    expect(paths()).toEqual(['a.md', 'b.md']);
    await expect(takeRequest('')).rejects.toThrow('Expected a listing request');
  });

  test('a next page asked for during a read is forgotten when that read brings the whole folder', async () => {
    const { controller, takeRequest } = startListing({ pageSize: 1 });
    const replyToRoot = await takeRequest('');
    await replyToRoot(page([document('a.md')], 1, 'page-2 of 1'));

    controller.handleFilesChanged(['']);
    const replyToReread = await takeRequest('');
    controller.loadMore('');
    await replyToReread(page([document('a.md')], 2, null));

    controller.handleFilesChanged(['']);
    const replyToLaterRead = await takeRequest('');
    await replyToLaterRead(page([document('a.md')], 3, 'page-2 of 3'));
    await expect(takeRequest('')).rejects.toThrow('Expected a listing request');
  });

  test('reads a folder afresh when its next page, requested before the folder was named again, comes back missing', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 1 });
    const welcome = document('Welcome.md');
    const orchard: FolderEntry = {
      kind: 'folder',
      path: 'Orchard',
      entryKey: 'folder:orchard',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const deletedMeadow: FolderEntry = { kind: 'folder', path: 'Meadow', size: 0, modified: '' };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([deletedMeadow, orchard, welcome], 1));

    controller.ensureDirectoriesLoaded(['Meadow']);
    const replyToMeadow = await takeRequest('Meadow');
    await replyToMeadow(page([document('Meadow/Seed.md')], 2, 'meadow-page-2'));
    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Orchard/', 'Welcome.md']);

    controller.loadMore('Meadow/');
    const replyToNextMeadowPage = await takeRequest('Meadow', 'meadow-page-2');

    controller.handleFilesChanged(['']);
    const replyToPostDeleteRoot = await takeRequest('');
    await replyToPostDeleteRoot(page([orchard, welcome], 3));
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    const meadow: FolderEntry = { ...orchard, path: 'Meadow' };
    controller.setEntries([meadow, welcome]);
    const replyToPostMoveRoot = await takeRequest('');
    await replyToPostMoveRoot(page([meadow, welcome], 4));
    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    await replyToNextMeadowPage({ kind: 'missing' });

    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    const replyToFreshMeadow = await takeRequest('Meadow');
    await replyToFreshMeadow(page([document('Meadow/Pear.md')], 4));

    expect(paths()).toEqual(['Meadow/', 'Meadow/Pear.md', 'Welcome.md']);
  });
});
