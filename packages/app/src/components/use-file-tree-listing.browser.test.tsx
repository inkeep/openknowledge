import type { DirectorySortSpec } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { fileEntryToTreePath } from './file-tree-adapter';
import type {
  DirectoryListingSource,
  DirectoryPageRequest,
  DirectoryPageResult,
} from './file-tree-listing-source';
import { compareFileEntries } from './file-tree-sort';
import type { FileEntry } from './file-tree-utils';
import { useFileTreeListing } from './use-file-tree-listing';

const relaunchState = vi.hoisted(() => ({ inFlight: false }));

vi.mock('@/lib/relaunch-store', () => ({
  getRelaunchInFlightSnapshot: () => relaunchState.inFlight,
  useRelaunchInFlight: () => relaunchState.inFlight,
}));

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
}

function createFakeNamespace(initial: readonly FileEntry[]) {
  const entries = [...initial];
  const revisions = new Map<string, number>();
  const requests: RecordedRequest[] = [];
  let failNext: DirectoryPageResult | undefined;
  const revisionOf = (path: string) => revisions.get(path) ?? 1;
  const children = (path: string, sort: DirectorySortSpec) =>
    entries
      .filter((entry) => parentOf(entry) === path)
      .sort((left, right) => compareFileEntries(left, right, sort));
  const source: DirectoryListingSource = {
    async listPage(request: DirectoryPageRequest) {
      requests.push({ kind: 'page', path: request.path });
      if (failNext !== undefined) {
        const result = failNext;
        failNext = undefined;
        return result;
      }
      return {
        kind: 'page',
        page: {
          entries: children(request.path, request.sort),
          nextCursor: null,
          revision: String(revisionOf(request.path)),
        },
      };
    },
    async readRevisions(paths) {
      requests.push({ kind: 'revisions', path: '' });
      return {
        kind: 'revisions',
        revisions: new Map(paths.map((path) => [path, String(revisionOf(path))])),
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
    failNextPage(result: DirectoryPageResult) {
      failNext = result;
    },
    pageRequests() {
      return requests.filter((request) => request.kind === 'page');
    },
    clear() {
      requests.length = 0;
    },
  };
}

function renderListing(source: DirectoryListingSource) {
  return renderHook(() =>
    useFileTreeListing({ showHiddenFiles: false, sort: folderFirst, messages, source }),
  );
}

function names(entries: readonly FileEntry[]): string[] {
  return entries.map((entry) => fileEntryToTreePath(entry)).sort();
}

afterEach(() => {
  cleanup();
  relaunchState.inFlight = false;
});

describe('useFileTreeListing with the namespace source', () => {
  test('transforms the controller current entries and returns the committed visible result', async () => {
    const fake = createFakeNamespace([documentEntry('first.md')]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    const fresh = documentEntry('fresh.md');
    const copy = documentEntry('first copy.md');

    act(() => {
      result.current.setDocuments((current) => [...current, fresh]);
      const next = result.current.transformDocuments((current) => [...current, copy]);
      expect(names(next)).toEqual(['first copy.md', 'first.md', 'fresh.md']);
    });

    await waitFor(() =>
      expect(names(result.current.documents)).toEqual(['first copy.md', 'first.md', 'fresh.md']),
    );
  });

  test('a change to some folders reads the open ones among them again', async () => {
    const fake = createFakeNamespace([
      folderEntry('a'),
      folderEntry('b'),
      folderEntry('c'),
      documentEntry('a/one.md'),
      documentEntry('b/two.md'),
      documentEntry('c/three.md'),
    ]);
    const { result } = renderListing(fake.source);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => result.current.observeExpandedFolderPaths(['a/', 'b/']));
    await waitFor(() => expect(names(result.current.documents)).toContain('b/two.md'));
    fake.clear();

    fake.add(documentEntry('b/new.md'));
    act(() => emitDocumentsChanged(['files'], { dirs: ['b', 'c/unloaded'] }));
    await waitFor(() => expect(names(result.current.documents)).toContain('b/new.md'));
    expect(fake.requests.map((request) => request.path)).toEqual(['b']);
  });

  test('retries a relaunch outage and recovers when the server returns', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      relaunchState.inFlight = true;
      const fake = createFakeNamespace([documentEntry('doc.md')]);
      fake.failNextPage({ kind: 'network-error', cause: new Error('connection refused') });
      const { result } = renderListing(fake.source);
      await waitFor(() => expect(result.current.reconnecting).toBe(true));
      expect(result.current.error).toBeNull();
      relaunchState.inFlight = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      await waitFor(() => expect(names(result.current.documents)).toEqual(['doc.md']));
      expect(result.current.reconnecting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('file listing connection recovery', () => {
  test.each(['online', 'openknowledge:connection-recovered', 'backoff'])(
    'recovers without a click using %s',
    async (signal) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const fake = createFakeNamespace([documentEntry('recovered.md')]);
        fake.failNextPage({ kind: 'network-error', cause: new TypeError('offline') });
        const { result } = renderListing(fake.source);
        await waitFor(() => expect(result.current.error).toBe(messages.couldNotReachServerTitle));
        expect(fake.pageRequests()).toHaveLength(1);
        await act(async () => {
          if (signal === 'backoff') await vi.advanceTimersByTimeAsync(2_000);
          else {
            await vi.advanceTimersByTimeAsync(1_000);
            window.dispatchEvent(new Event(signal));
          }
        });
        await waitFor(() => expect(names(result.current.documents)).toEqual(['recovered.md']));
        expect(result.current.error).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test('never retries HTTP errors automatically', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fake = createFakeNamespace([documentEntry('doc.md')]);
      fake.failNextPage({ kind: 'http-error', title: 'Unauthorized' });
      const { result } = renderListing(fake.source);
      await waitFor(() => expect(result.current.error).toBe('Unauthorized'));
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fake.pageRequests()).toHaveLength(1);
      expect(result.current.error).toBe('Unauthorized');
    } finally {
      vi.useRealTimers();
    }
  });

  test('stops pending outage retries on unmount', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fake = createFakeNamespace([documentEntry('doc.md')]);
      fake.failNextPage({ kind: 'network-error', cause: new TypeError('offline') });
      const { result, unmount } = renderListing(fake.source);
      await waitFor(() => expect(result.current.error).toBe(messages.couldNotReachServerTitle));
      unmount();
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fake.pageRequests()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
