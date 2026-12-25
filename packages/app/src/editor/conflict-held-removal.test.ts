import { afterEach, describe, expect, test, vi } from 'vitest';
import { reconnectHeldDocument } from './conflict-held-removal';

function fakePool(open: Iterable<string>, active: string | null) {
  const entries = new Map<string, object>([...open].map((documentPath) => [documentPath, {}]));
  const prewarmed: string[] = [];
  const pool = {
    entries,
    prewarm: (documentPath: string) => {
      prewarmed.push(documentPath);
      entries.set(documentPath, {});
    },
  };
  const recycle = (documentPath: string) => {
    entries.delete(documentPath);
    if (documentPath === active) entries.set(documentPath, {});
  };
  return { pool, prewarmed, recycle };
}

describe('reconnecting a page once its conflict is resolved', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('reopens a background tab the recycle closed', () => {
    const { pool, prewarmed, recycle } = fakePool(['people/Untitled', 'docs/other'], 'docs/other');

    reconnectHeldDocument(pool, 'people/Untitled', recycle);

    expect(prewarmed).toEqual(['people/Untitled']);
  });

  test('leaves the focused tab to the recycle, which reopens it', () => {
    const { pool, prewarmed, recycle } = fakePool(['people/Untitled'], 'people/Untitled');

    reconnectHeldDocument(pool, 'people/Untitled', recycle);

    expect(prewarmed).toEqual([]);
  });

  test('opens nothing for a page whose tab was already closed', () => {
    const { pool, prewarmed, recycle } = fakePool([], null);

    reconnectHeldDocument(pool, 'people/Untitled', recycle);

    expect(prewarmed).toEqual([]);
    expect(pool.entries.has('people/Untitled')).toBe(false);
  });
});
