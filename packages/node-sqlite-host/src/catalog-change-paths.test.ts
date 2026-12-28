import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type CatalogSource, watchCatalogChangePaths } from './catalog-change-paths.ts';

interface StoredAsset {
  readonly path: string;
  readonly sha256: string;
}

function catalogHolding(initial: readonly StoredAsset[]) {
  let assets = initial;
  let links: readonly { path: string; target: string }[] = [];
  const listeners = new Set<() => void>();
  const source: CatalogSource = {
    folderGraph: () => [{ path: '', childFolders: [], docs: [], assets }],
    listSymlinks: () => links,
    catalogSnapshot: () => [],
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    setLinks(next: typeof links) {
      links = next;
      for (const listener of listeners) listener();
    },
    store(next: readonly StoredAsset[]) {
      assets = next;
      for (const listener of listeners) listener();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test('new bytes stored under the same asset path report that path', () => {
  const catalog = catalogHolding([{ path: 'photos/photo.png', sha256: 'a'.repeat(64) }]);
  const changed = vi.fn();
  const stop = watchCatalogChangePaths(catalog.source, changed);

  catalog.store([{ path: 'photos/photo.png', sha256: 'b'.repeat(64) }]);
  vi.runAllTimers();

  expect(changed).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalledWith(['photos/photo.png']);
  stop();
});

test('a catalog change that leaves every asset with the same bytes reports nothing', () => {
  const catalog = catalogHolding([{ path: 'photos/photo.png', sha256: 'a'.repeat(64) }]);
  const changed = vi.fn();
  const stop = watchCatalogChangePaths(catalog.source, changed);

  catalog.store([{ path: 'photos/photo.png', sha256: 'a'.repeat(64) }]);
  vi.runAllTimers();

  expect(changed).not.toHaveBeenCalled();
  stop();
});

test('adding, retargeting and removing a symbolic link report its own path', () => {
  const catalog = catalogHolding([]);
  const changed = vi.fn();
  const stop = watchCatalogChangePaths(catalog.source, changed);
  const path = 'notes/latest.md';

  for (const target of ['a.md', 'a.md', 'b.md', undefined]) {
    catalog.setLinks(target === undefined ? [] : [{ path, target }]);
    vi.runAllTimers();
  }

  expect(changed.mock.calls).toEqual([[[path]], [[path]], [[path]]]);
  stop();
});
