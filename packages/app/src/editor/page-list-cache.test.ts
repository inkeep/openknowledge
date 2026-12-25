import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { brainDirectoryScope } from '../lib/brain-directory-scope';
import { documentIndexOf } from './document-index';
import {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  buildPageIconsIndex,
  endPageListRefresh,
  getPageListCache,
  invalidatePageListCache,
  type PageListCacheSnapshot,
  pageListRefreshAttempt,
  pageListRefreshGeneration,
  pageListRefreshInFlightAttempt,
  publishPageListRefreshOutcome,
  setPageListCache,
  subscribePageListCache,
  subscribePageListRefreshes,
  subscribePageListRefreshOutcomes,
} from './page-list-cache';

afterEach(() => {
  __resetPageListCacheForTests();
});

function listing(changes: Partial<PageListCacheSnapshot> = {}): PageListCacheSnapshot {
  return {
    pages: new Set(['x', 'y']),
    folderPaths: new Set(['dir']),
    pagesBySlug: new Map(),
    assetPaths: new Set(['docs/image.png']),
    filePaths: new Set(['LICENSE']),
    pageTitles: new Map([['x', 'Note']]),
    pageExtensions: new Map([['x', '.md']]),
    assetSizes: new Map([['docs/image.png', 512]]),
    assetClasses: new Map([['docs/image.png', 'image']]),
    storedFileReasons: new Map([['LICENSE', 'not_utf8']]),
    documentIndex: documentIndexOf(new Set([storedDocumentPath('x.md')]), true),
    ...changes,
  };
}

describe('a listing that arrives again', () => {
  it('is not published when it says the same in another order', () => {
    const first = listing();
    const listener = vi.fn();
    setPageListCache(first);
    subscribePageListCache(listener);
    listener.mockClear();

    setPageListCache(listing({ pages: new Set(['y', 'x']), pageIcons: new Map() }));

    expect(getPageListCache()).toBe(first);
    expect(listener).not.toHaveBeenCalled();
  });

  it.each<{ what: string; change: Partial<PageListCacheSnapshot> }>([
    { what: 'one page is another', change: { pages: new Set(['x', 'z']) } },
    { what: 'a page is new', change: { pages: new Set(['x', 'y', 'z']) } },
    { what: 'a folder is renamed', change: { folderPaths: new Set(['other']) } },
    { what: 'an asset is renamed', change: { assetPaths: new Set(['docs/other.png']) } },
    { what: 'a file is renamed', change: { filePaths: new Set(['COPYING']) } },
    { what: 'a page gains an icon', change: { pageIcons: new Map([['x', 'A']]) } },
    { what: 'a title changes', change: { pageTitles: new Map([['x', 'Renamed']]) } },
    { what: 'an extension changes', change: { pageExtensions: new Map([['x', '.mdx']]) } },
    { what: 'an asset grows', change: { assetSizes: new Map([['docs/image.png', 2048]]) } },
    {
      what: 'an asset is another kind',
      change: { assetClasses: new Map([['docs/image.png', 'video']]) },
    },
    { what: 'a file is kept for another reason', change: { storedFileReasons: new Map() } },
    {
      what: 'only a document path changes',
      change: { documentIndex: documentIndexOf(new Set([storedDocumentPath('x.mdx')]), true) },
    },
    {
      what: 'only whether it is complete changes',
      change: { documentIndex: documentIndexOf(new Set([storedDocumentPath('x.md')]), false) },
    },
    { what: 'it is now confirmed', change: { confirmed: true } },
  ])('is published when $what', ({ change }) => {
    const listener = vi.fn();
    subscribePageListCache(listener);
    setPageListCache(listing());
    const next = listing(change);
    setPageListCache(next);
    expect(getPageListCache()).toBe(next);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(next);
  });

  it('does not expose a snapshot from another project scope', () => {
    setPageListCache({
      pages: new Set(['Makefile']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      scope: `${brainDirectoryScope()}-other`,
    });

    expect(getPageListCache()).toBeNull();
  });

  it('invalidates the exposed snapshot and notifies subscribers during a scope transition', () => {
    const listener = vi.fn();
    subscribePageListCache(listener);
    setPageListCache({
      pages: new Set(['Makefile']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      scope: brainDirectoryScope(),
    });
    listener.mockClear();

    invalidatePageListCache();
    expect(getPageListCache()).toBeNull();
    expect(listener).toHaveBeenCalledWith(null);
  });
});

describe('subscribePageListRefreshes', () => {
  it("counts every accepted listing as a refresh, an equal one included, but not an invalidation or another brain's listing", () => {
    const values = vi.fn();
    const refreshes = vi.fn();
    subscribePageListCache(values);
    subscribePageListRefreshes(refreshes);
    const first: PageListCacheSnapshot = {
      pages: new Set(['a']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
    };
    setPageListCache(first);
    const afterFirst = pageListRefreshGeneration();
    expect(refreshes).toHaveBeenLastCalledWith({ generation: afterFirst, snapshot: first });
    values.mockClear();
    refreshes.mockClear();

    setPageListCache({ pages: new Set(['a']), folderPaths: new Set(), pagesBySlug: new Map() });
    expect(values).not.toHaveBeenCalled();
    expect(getPageListCache()).toBe(first);
    expect(refreshes).toHaveBeenCalledTimes(1);
    expect(refreshes).toHaveBeenLastCalledWith({ generation: afterFirst + 1, snapshot: first });
    refreshes.mockClear();

    setPageListCache({
      pages: new Set(['b']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      scope: `${brainDirectoryScope()}-other`,
    });
    invalidatePageListCache();
    expect(values).toHaveBeenCalledWith(null);
    expect(refreshes).not.toHaveBeenCalled();
    expect(pageListRefreshGeneration()).toBe(afterFirst + 1);
  });
});

describe('subscribePageListRefreshOutcomes', () => {
  it('publishes terminal outcomes with their refresh attempt identity', () => {
    const outcomes = vi.fn();
    const unsubscribe = subscribePageListRefreshOutcomes(outcomes);
    const firstAttempt = beginPageListRefresh();
    const secondAttempt = beginPageListRefresh();
    expect(pageListRefreshAttempt()).toBe(secondAttempt);
    expect(pageListRefreshInFlightAttempt()).toBe(secondAttempt);

    publishPageListRefreshOutcome({ attemptId: firstAttempt, outcome: 'superseded' });
    expect(outcomes).toHaveBeenLastCalledWith({
      attemptId: firstAttempt,
      outcome: 'superseded',
    });
    expect(pageListRefreshAttempt()).toBe(secondAttempt);
    expect(pageListRefreshInFlightAttempt()).toBe(secondAttempt);

    endPageListRefresh(firstAttempt);
    expect(pageListRefreshInFlightAttempt()).toBe(secondAttempt);
    publishPageListRefreshOutcome({ attemptId: secondAttempt, outcome: 'failed' });
    expect(outcomes).toHaveBeenLastCalledWith({
      attemptId: secondAttempt,
      outcome: 'failed',
    });
    expect(pageListRefreshInFlightAttempt()).toBe(secondAttempt);
    endPageListRefresh(secondAttempt);
    expect(pageListRefreshInFlightAttempt()).toBeNull();

    unsubscribe();
    const loadedAttempt = beginPageListRefresh();
    endPageListRefresh(loadedAttempt);
    expect(pageListRefreshInFlightAttempt()).toBeNull();
    publishPageListRefreshOutcome({ attemptId: loadedAttempt, outcome: 'failed' });
    expect(outcomes).toHaveBeenCalledTimes(2);
  });
});

describe('subscribePageListCache', () => {
  it('fires immediately on subscribe when a snapshot already exists', () => {
    const snap: PageListCacheSnapshot = {
      pages: new Set(['a']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
    };
    setPageListCache(snap);
    const listener = vi.fn(() => {});
    subscribePageListCache(listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(snap);
  });

  it('does NOT fire immediately when cache is null at subscribe time', () => {
    const listener = vi.fn(() => {});
    subscribePageListCache(listener);
    expect(listener).not.toHaveBeenCalled();
  });

  it('unsubscribe stops subsequent notifications', () => {
    const listener = vi.fn(() => {});
    const unsubscribe = subscribePageListCache(listener);
    unsubscribe();
    setPageListCache({ pages: new Set(['a']), folderPaths: new Set(), pagesBySlug: new Map() });
    expect(listener).not.toHaveBeenCalled();
  });

  it('is safe to unsubscribe inside a listener (no double-fire on next change)', () => {
    let unsubscribe: (() => void) | null = null;
    const listener = vi.fn(() => {
      unsubscribe?.();
    });
    unsubscribe = subscribePageListCache(listener);
    setPageListCache({ pages: new Set(['a']), folderPaths: new Set(), pagesBySlug: new Map() });
    expect(listener).toHaveBeenCalledTimes(1);
    listener.mockClear();
    setPageListCache({
      pages: new Set(['a', 'b']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it('subscriber throw does NOT abort sibling notifications', () => {
    const original = console.error;
    const captured: unknown[] = [];
    console.error = (...args: unknown[]) => {
      captured.push(args);
    };
    try {
      const bad = vi.fn(() => {
        throw new Error('boom');
      });
      const good = vi.fn(() => {});
      subscribePageListCache(bad);
      subscribePageListCache(good);
      setPageListCache({ pages: new Set(['x']), folderPaths: new Set(), pagesBySlug: new Map() });
      expect(good).toHaveBeenCalledTimes(1);
      expect(captured.length).toBe(1);
    } finally {
      console.error = original;
    }
  });
});

describe('buildPageIconsIndex', () => {
  it('returns an empty map when no entries carry an icon', () => {
    const index = buildPageIconsIndex(
      new Map([
        ['a', {}],
        ['b', {}],
      ]),
    );
    expect(index.size).toBe(0);
  });

  it('projects the icon field while skipping blank values', () => {
    const index = buildPageIconsIndex(
      new Map([
        ['a', { icon: '📝' }],
        ['b', { icon: '' }],
        ['c', { icon: '   ' }],
        ['d', { icon: 'https://example.com/i.png' }],
        ['e', {}],
      ]),
    );
    expect(Array.from(index.entries())).toEqual([
      ['a', '📝'],
      ['d', 'https://example.com/i.png'],
    ]);
  });
});
