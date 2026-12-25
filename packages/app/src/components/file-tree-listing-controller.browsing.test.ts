import type { DirectorySortSpec } from '@inkeep/openknowledge-core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { fileEntryToTreePath } from './file-tree-adapter';
import { FileTreeListingController } from './file-tree-listing-controller';
import {
  DIRECTORY_PAGE_SIZE,
  type DirectoryListingSource,
  type DirectoryPageRequest,
} from './file-tree-listing-source';
import { compareFileEntries } from './file-tree-sort';
import { type FileEntry, filterVisibleEntries } from './file-tree-utils';

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

const folderFirst: DirectorySortSpec = {
  order: 'default',
  lexicographic: 'default',
  reverse: false,
};

function documentEntry(path: string, modified = '2026-01-01T00:00:00.000Z'): FileEntry {
  return {
    kind: 'document',
    entryKey: `doc:${path}`,
    documentPath: path,
    docExt: '.md',
    size: 1,
    modified,
  };
}

function folderEntry(path: string, hasChildren = true): FileEntry {
  return {
    kind: 'folder',
    entryKey: `folder:${path}`,
    path,
    size: 0,
    modified: '2026-01-01T00:00:00.000Z',
    hasChildren,
  };
}

function parentOf(entry: FileEntry): string {
  const treePath = fileEntryToTreePath(entry).replace(/\/$/, '');
  const slash = treePath.lastIndexOf('/');
  return slash < 0 ? '' : treePath.slice(0, slash);
}

interface RecordedRequest {
  readonly kind: 'page' | 'revisions';
  readonly path: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly sort?: DirectorySortSpec;
  readonly paths?: readonly string[];
}

function createFakeNamespace(initial: readonly FileEntry[]) {
  const entries = [...initial];
  const revisions = new Map<string, number>();
  const requests: RecordedRequest[] = [];
  const missing = new Set<string>();
  const revisionOf = (path: string) => revisions.get(path) ?? 1;
  const children = (path: string, sort: DirectorySortSpec) =>
    entries
      .filter((entry) => parentOf(entry) === path)
      .sort((left, right) => compareFileEntries(left, right, sort));
  const source: DirectoryListingSource = {
    async listPage(request: DirectoryPageRequest) {
      requests.push({
        kind: 'page',
        path: request.path,
        limit: request.limit,
        sort: request.sort,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      });
      if (missing.has(request.path)) return { kind: 'missing' };
      let offset = 0;
      if (request.cursor !== undefined) {
        const [revision, at] = request.cursor.split(':').map(Number);
        if (revision !== revisionOf(request.path)) return { kind: 'stale' };
        offset = at ?? 0;
      }
      const all = children(request.path, request.sort);
      const page = all.slice(offset, offset + request.limit);
      const next = offset + page.length;
      return {
        kind: 'page',
        page: {
          entries: page,
          nextCursor: next < all.length ? `${revisionOf(request.path)}:${next}` : null,
          revision: String(revisionOf(request.path)),
        },
      };
    },
    async readRevisions(paths) {
      requests.push({ kind: 'revisions', path: '', paths });
      return {
        kind: 'revisions',
        revisions: new Map(
          paths.map((path) => [path, missing.has(path) ? null : String(revisionOf(path))]),
        ),
      };
    },
  };
  return {
    source,
    requests,
    add(entry: FileEntry) {
      entries.push(entry);
      const parent = parentOf(entry);
      revisions.set(parent, revisionOf(parent) + 1);
    },
    remove(treePath: string) {
      const index = entries.findIndex((entry) => fileEntryToTreePath(entry) === treePath);
      if (index < 0) throw new Error(`fixture missing ${treePath}`);
      const [removed] = entries.splice(index, 1);
      if (removed) revisions.set(parentOf(removed), revisionOf(parentOf(removed)) + 1);
    },
    markMissing(path: string) {
      missing.add(path);
    },
    pageRequests() {
      return requests.filter((request) => request.kind === 'page');
    },
    clear() {
      requests.length = 0;
    },
  };
}

function browse(
  source: DirectoryListingSource,
  options: {
    readonly pageSize?: number;
    readonly retainedEntryBudget?: number;
  } = {},
) {
  const controller = new FileTreeListingController({
    source,
    pageSize: options.pageSize ?? DIRECTORY_PAGE_SIZE,
    retainedEntryBudget: options.retainedEntryBudget ?? 25_000,
    folderLookahead: 0,
    isRelaunchInFlight: () => false,
  });
  const visibility = { showHiddenFiles: false };
  const sortBy = (sort: DirectorySortSpec) => controller.configure({ visibility, sort, messages });
  sortBy(folderFirst);
  controller.start();
  onTestFinished(() => controller.dispose());
  const shown = () =>
    filterVisibleEntries([...controller.getSnapshot().entries], visibility)
      .map(fileEntryToTreePath)
      .sort();
  return {
    controller,
    sortBy,
    shown,
    loaded: () => until(() => expect(controller.getSnapshot().loading).toBe(false)),
    shows: (path: string) => until(() => expect(shown()).toContain(path)),
  };
}

function until(check: () => void): Promise<void> {
  return vi.waitFor(check, { interval: 1 });
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

test('loads only the root page on mount', async () => {
  const fake = createFakeNamespace([
    folderEntry('a'),
    folderEntry('b'),
    documentEntry('a/one.md'),
    documentEntry('top.md'),
  ]);
  const tree = browse(fake.source);
  await tree.loaded();
  expect(tree.shown()).toEqual(['a/', 'b/', 'top.md']);
  expect(fake.pageRequests().map((request) => request.path)).toEqual(['']);
});

test('expanding a folder requests that folder once and never re-requests the root or earlier folders', async () => {
  const fake = createFakeNamespace([
    folderEntry('a'),
    folderEntry('b'),
    folderEntry('c'),
    documentEntry('a/one.md'),
    documentEntry('b/two.md'),
    documentEntry('c/three.md'),
  ]);
  const tree = browse(fake.source);
  await tree.loaded();
  fake.clear();

  tree.controller.observeExpandedFolderPaths(['a/']);
  await tree.shows('a/one.md');
  tree.controller.observeExpandedFolderPaths(['a/', 'b/']);
  await tree.shows('b/two.md');
  tree.controller.observeExpandedFolderPaths(['a/', 'b/', 'c/']);
  await tree.shows('c/three.md');

  expect(fake.requests.map((request) => request.path)).toEqual(['a', 'b', 'c']);
});

test('re-expanding a cached folder makes no request until it is invalidated', async () => {
  const fake = createFakeNamespace([folderEntry('a'), documentEntry('a/one.md')]);
  const tree = browse(fake.source);
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['a/']);
  await tree.shows('a/one.md');
  fake.clear();

  tree.controller.observeExpandedFolderPaths([]);
  tree.controller.observeExpandedFolderPaths(['a/']);
  await settle();
  expect(fake.requests).toEqual([]);

  fake.add(documentEntry('a/two.md'));
  tree.controller.observeExpandedFolderPaths([]);
  tree.controller.handleFilesChanged(['a']);
  await settle();
  expect(fake.requests).toEqual([]);
  tree.controller.observeExpandedFolderPaths(['a/']);
  await tree.shows('a/two.md');
  expect(fake.requests.map((request) => request.path)).toEqual(['a']);
});

test('a signal for a folder its loaded parent does not list yet refreshes that parent once', async () => {
  const fake = createFakeNamespace([folderEntry('a'), documentEntry('a/one.md')]);
  const tree = browse(fake.source);
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['a/']);
  await tree.shows('a/one.md');
  fake.clear();

  fake.add(folderEntry('a/new'));
  fake.add(documentEntry('a/new/deep/doc.md'));
  tree.controller.handleFilesChanged(['a/new/deep']);
  await tree.shows('a/new/');
  expect(fake.requests.map((request) => request.path)).toEqual(['a']);
});

test('an expanded empty folder loads files that arrive after it was expanded', async () => {
  const fake = createFakeNamespace([folderEntry('empty', false), documentEntry('top.md')]);
  const tree = browse(fake.source);
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['empty/']);
  await settle();
  fake.clear();

  fake.add(documentEntry('empty/arrived.md'));
  tree.controller.handleFilesChanged(['empty']);
  await tree.shows('empty/arrived.md');
  expect(fake.requests.map((request) => request.path)).toEqual(['empty']);
});

test('re-expanding a parent refreshes a child that went stale while hidden', async () => {
  const fake = createFakeNamespace([
    folderEntry('parent'),
    folderEntry('parent/child'),
    documentEntry('parent/child/old.md'),
  ]);
  const tree = browse(fake.source);
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['parent/']);
  await tree.shows('parent/child/');
  tree.controller.observeExpandedFolderPaths(['parent/', 'parent/child/']);
  await tree.shows('parent/child/old.md');

  tree.controller.observeExpandedFolderPaths(['parent/child/']);
  fake.add(documentEntry('parent/child/fresh.md'));
  tree.controller.handleFilesChanged(['parent/child']);
  await settle();
  fake.clear();
  expect(tree.shown()).not.toContain('parent/child/fresh.md');

  tree.controller.observeExpandedFolderPaths(['parent/', 'parent/child/']);
  await tree.shows('parent/child/fresh.md');
  expect(fake.requests.map((request) => request.path)).toEqual(['parent/child']);
});

test('a sort change while the first page is loading reloads that page under the new sort', async () => {
  const gate: { release?: () => void } = {};
  const fake = createFakeNamespace(
    Array.from({ length: 30 }, (_, index) =>
      documentEntry(`doc-${String(index).padStart(2, '0')}.md`),
    ),
  );
  const gated: DirectoryListingSource = {
    ...fake.source,
    async listPage(request) {
      if (fake.pageRequests().length === 0)
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      return fake.source.listPage(request);
    },
  };
  const tree = browse(gated, { pageSize: 10 });
  await until(() => expect(gate.release).toBeDefined());
  const reversed = { ...folderFirst, reverse: true };
  tree.sortBy(reversed);
  gate.release?.();
  await tree.shows('doc-29.md');
  expect(tree.shown()).not.toContain('doc-00.md');
  expect(fake.pageRequests().at(-1)?.sort).toEqual(reversed);
});

test('trimming a refreshed directory keeps the entries its retained cursor follows', async () => {
  const fake = createFakeNamespace([
    folderEntry('big'),
    folderEntry('other'),
    ...Array.from({ length: 30 }, (_, index) =>
      documentEntry(`big/item-${String(index).padStart(2, '0')}.md`),
    ),
    ...Array.from({ length: 12 }, (_, index) => documentEntry(`other/doc-${index}.md`)),
  ]);
  const tree = browse(fake.source, { pageSize: 5, retainedEntryBudget: 30 });
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['big/']);
  await tree.shows('big/item-04.md');
  for (let page = 0; page < 3; page += 1) {
    tree.controller.loadMore('big/');
    await settle();
  }
  fake.add(documentEntry('big/item-zz.md'));
  tree.controller.handleFilesChanged(['big']);
  await tree.shows('big/item-19.md');

  tree.controller.observeExpandedFolderPaths(['big/', 'other/']);
  await tree.shows('other/doc-0.md');
  const big = () => tree.shown().filter((path) => path.startsWith('big/item-'));
  const kept = big().length;
  while (big().length < 31) {
    const before = big().length;
    tree.controller.loadMore('big/');
    await settle();
    if (big().length === before) break;
  }
  const items = big().sort();
  expect(items).toEqual(
    Array.from({ length: items.length }, (_, index) =>
      index < 30 ? `big/item-${String(index).padStart(2, '0')}.md` : 'big/item-zz.md',
    ),
  );
  expect(kept).toBeGreaterThan(0);
});

test('a folder larger than the budget keeps every page the user scrolled to', async () => {
  const fake = createFakeNamespace([
    folderEntry('huge'),
    ...Array.from({ length: 40 }, (_, index) =>
      documentEntry(`huge/item-${String(index).padStart(2, '0')}.md`),
    ),
  ]);
  const tree = browse(fake.source, { pageSize: 5, retainedEntryBudget: 20 });
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['huge/']);
  await tree.shows('huge/item-04.md');
  const huge = () => tree.shown().filter((path) => path.startsWith('huge/item-'));
  for (let page = 1; page < 8; page += 1) {
    tree.controller.loadMore('huge/');
    await until(() => expect(huge()).toHaveLength((page + 1) * 5));
  }
  expect(huge()).toContain('huge/item-00.md');
  expect(huge()).toContain('huge/item-39.md');
});

test('a loaded child folder deleted beyond a partial parent window is pruned', async () => {
  const fake = createFakeNamespace([
    folderEntry('zz-child'),
    documentEntry('zz-child/doc.md'),
    ...Array.from({ length: 12 }, (_, index) =>
      documentEntry(`root-${String(index).padStart(2, '0')}.md`),
    ),
  ]);
  const tree = browse(fake.source, { pageSize: 5 });
  await tree.loaded();
  tree.controller.ensureDirectoriesLoaded(['zz-child']);
  await tree.shows('zz-child/doc.md');
  tree.controller.ensureDirectoriesLoaded([]);

  fake.remove('zz-child/doc.md');
  fake.remove('zz-child/');
  fake.markMissing('zz-child');
  tree.controller.handleFilesChanged(['']);
  await until(() => expect(tree.shown()).not.toContain('zz-child/'));
  expect(tree.shown()).not.toContain('zz-child/doc.md');
});

test('concurrent unscoped signals share one revisions read plus one trailing read', async () => {
  const fake = createFakeNamespace([folderEntry('a'), documentEntry('a/one.md')]);
  const tree = browse(fake.source);
  await tree.loaded();
  fake.clear();
  for (let index = 0; index < 5; index += 1) tree.controller.handleFilesChanged(undefined);
  await settle();
  await settle();
  expect(fake.requests.filter((request) => request.kind === 'revisions')).toHaveLength(2);
});

test('an unscoped files signal costs one revisions request plus the changed directories', async () => {
  const fake = createFakeNamespace([
    folderEntry('a'),
    folderEntry('b'),
    documentEntry('a/one.md'),
    documentEntry('b/two.md'),
  ]);
  const tree = browse(fake.source);
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['a/', 'b/']);
  await tree.shows('b/two.md');
  fake.clear();

  fake.remove('a/one.md');
  tree.controller.handleFilesChanged(undefined);
  await until(() => expect(tree.shown()).not.toContain('a/one.md'));
  expect(fake.requests.map((request) => [request.kind, request.path])).toEqual([
    ['revisions', ''],
    ['page', 'a'],
  ]);
  expect(fake.requests[0]?.paths).toEqual(['', 'a', 'b']);
});

test('pages a large directory on demand and stops at the last page', async () => {
  const fake = createFakeNamespace(
    Array.from({ length: 450 }, (_, index) =>
      documentEntry(`doc-${String(index).padStart(3, '0')}.md`),
    ),
  );
  const tree = browse(fake.source);
  await until(() => expect(tree.shown()).toHaveLength(200));
  expect(tree.controller.getSnapshot().directoriesWithMore.has('')).toBe(true);

  tree.controller.loadMore('');
  await until(() => expect(tree.shown()).toHaveLength(400));
  tree.controller.loadMore('');
  await until(() => expect(tree.shown()).toHaveLength(450));
  expect(tree.controller.getSnapshot().directoriesWithMore.has('')).toBe(false);
  expect(fake.requests.map((request) => request.cursor)).toEqual([undefined, '1:200', '1:400']);
  tree.controller.loadMore('');
  await settle();
  expect(fake.requests).toHaveLength(3);
});

test('a stale cursor restarts only that directory, keeps the loaded window size and goes on to the next page', async () => {
  const fake = createFakeNamespace([
    folderEntry('big'),
    documentEntry('root-doc.md'),
    ...Array.from({ length: 300 }, (_, index) =>
      documentEntry(`big/item-${String(index).padStart(3, '0')}.md`),
    ),
  ]);
  const tree = browse(fake.source, { pageSize: 100 });
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['big/']);
  await until(() => expect(tree.shown()).toHaveLength(102));
  tree.controller.loadMore('big/');
  await until(() => expect(tree.shown()).toHaveLength(202));
  fake.clear();

  fake.add(documentEntry('big/aaa-new.md'));
  tree.controller.loadMore('big/');
  await until(() => expect(tree.shown()).toHaveLength(302));
  expect(fake.requests.map((request) => [request.path, request.cursor, request.limit])).toEqual([
    ['big', '1:200', 100],
    ['big', undefined, 200],
    ['big', '2:200', 100],
  ]);
  expect(tree.shown()).toContain('big/aaa-new.md');
  expect(tree.shown()).toContain('root-doc.md');
});

test('changing the sort refetches only partially loaded directories', async () => {
  const fake = createFakeNamespace([
    folderEntry('small'),
    documentEntry('small/one.md'),
    ...Array.from({ length: 150 }, (_, index) => documentEntry(`doc-${index}.md`)),
  ]);
  const tree = browse(fake.source, { pageSize: 100 });
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['small/']);
  await tree.shows('small/one.md');
  fake.clear();

  const reversed = { ...folderFirst, reverse: true };
  tree.sortBy(reversed);
  await until(() => expect(fake.pageRequests()).toHaveLength(1));
  expect(fake.pageRequests()[0]).toMatchObject({ path: '', sort: reversed, limit: 100 });
  expect(fake.pageRequests()[0]?.cursor).toBeUndefined();
});

test('keeps retained entries within the budget by evicting collapsed directories first', async () => {
  const folders = Array.from({ length: 8 }, (_, index) => `f${index}`);
  const fake = createFakeNamespace([
    ...folders.map((folder) => folderEntry(folder)),
    ...folders.flatMap((folder) =>
      Array.from({ length: 100 }, (_, index) => documentEntry(`${folder}/doc-${index}.md`)),
    ),
  ]);
  const tree = browse(fake.source, { retainedEntryBudget: 350, pageSize: 100 });
  await tree.loaded();
  for (const folder of folders) {
    tree.controller.observeExpandedFolderPaths([`${folder}/`]);
    await tree.shows(`${folder}/doc-0.md`);
    expect(tree.controller.stats().retainedEntries).toBeLessThanOrEqual(350 + 100);
  }
  expect(tree.shown()).toContain('f7/doc-99.md');
  expect(tree.shown()).not.toContain('f0/doc-0.md');
  expect(tree.controller.stats().loadedDirectories).toBeLessThan(folders.length + 1);

  fake.clear();
  tree.controller.observeExpandedFolderPaths(['f0/']);
  await tree.shows('f0/doc-0.md');
  expect(fake.requests.map((request) => request.path)).toEqual(['f0']);
});

test('reveals a deep directory by path without paging its ancestors', async () => {
  const fake = createFakeNamespace([
    ...Array.from({ length: 30 }, (_, index) => folderEntry(`aaa-${index}`)),
    folderEntry('zzz'),
    folderEntry('zzz/inner'),
    documentEntry('zzz/inner/target.md'),
  ]);
  const tree = browse(fake.source, { pageSize: 10 });
  await tree.loaded();
  expect(tree.shown()).not.toContain('zzz/');
  fake.clear();

  tree.controller.ensureDirectoriesLoaded(['zzz', 'zzz/inner']);
  await tree.shows('zzz/inner/target.md');
  expect(fake.requests.map((request) => request.path).sort()).toEqual(['zzz', 'zzz/inner']);
  expect(tree.shown()).toContain('zzz/');

  tree.controller.handleFilesChanged(['']);
  await until(() => expect(fake.pageRequests()).toHaveLength(3));
  expect(tree.shown()).toContain('zzz/inner/target.md');
});

test('prunes a directory the server reports missing', async () => {
  const fake = createFakeNamespace([folderEntry('gone'), documentEntry('gone/doc.md')]);
  const tree = browse(fake.source);
  await tree.loaded();
  tree.controller.observeExpandedFolderPaths(['gone/']);
  await tree.shows('gone/doc.md');

  fake.clear();
  fake.remove('gone/doc.md');
  fake.remove('gone/');
  fake.markMissing('gone');
  tree.controller.handleFilesChanged(['gone']);
  await until(() => expect(tree.shown()).not.toContain('gone/doc.md'));
  await until(() => expect(fake.pageRequests().map(({ path }) => path)).toContain(''));
  expect(tree.shown()).not.toContain('gone/');
});

test('keeps paging past a page whose entries are all hidden', async () => {
  const fake = createFakeNamespace([
    ...Array.from({ length: 5 }, (_, index) => documentEntry(`.hidden-${index}.md`)),
    documentEntry('visible.md'),
  ]);
  const tree = browse(fake.source, { pageSize: 5 });
  await until(() => expect(tree.shown()).toEqual(['visible.md']));
  expect(fake.requests).toHaveLength(2);
});

test('keeps a recent optimistic add through a refresh that does not list it yet', async () => {
  const fake = createFakeNamespace([documentEntry('existing.md')]);
  const tree = browse(fake.source);
  await tree.loaded();
  const optimistic = documentEntry('just-created.md');
  tree.controller.recordOptimisticAdd(optimistic);
  tree.controller.setEntries((current) => [...current, optimistic]);
  tree.controller.handleFilesChanged(['']);
  await until(() => expect(fake.requests.length).toBeGreaterThan(1));
  await settle();
  expect(tree.shown()).toEqual(['existing.md', 'just-created.md']);
});
