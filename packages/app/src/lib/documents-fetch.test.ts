import { afterEach, describe, expect, test, vi } from 'vitest';
import { setBrowserBrainId } from './brain-capabilities';
import type { BrainListing, BrainListingQuery } from './brain-listing';
import { listingOf, listingRefused, listingUnreachable } from './brain-listing.test-helper';
import {
  __resetDocumentListInflightForTests,
  fetchDocumentListShared,
  lastDocumentListing,
  latestDocumentListing,
} from './documents-fetch';

const BRAIN_A_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const BRAIN_B_ID = '0a0b0c0d-0000-4000-8000-000000000002';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

afterEach(() => {
  __resetDocumentListInflightForTests();
  setBrowserBrainId(null);
  listBrainEntries.mockReset();
});

describe('fetchDocumentListShared', () => {
  test('a fresh request lists again instead of joining one already in flight, and later callers share it', async () => {
    const { promise: oldGate, resolve: releaseOld } = Promise.withResolvers<void>();
    listBrainEntries
      .mockImplementationOnce(async () => {
        await oldGate;
        return listingOf([{ kind: 'document', documentPath: 'before' }]);
      })
      .mockResolvedValueOnce(
        listingOf([
          { kind: 'document', documentPath: 'before' },
          { kind: 'document', documentPath: 'after' },
        ]),
      );
    const held = fetchDocumentListShared();
    const fresh = fetchDocumentListShared({ fresh: true });
    const joined = fetchDocumentListShared();
    expect(await fresh).toEqual(await joined);
    expect((await fresh).entries.map((entry) => entry.documentPath)).toEqual(['before', 'after']);
    releaseOld();
    expect((await held).entries.map((entry) => entry.documentPath)).toEqual(['before']);
    expect(lastDocumentListing().map((entry) => entry.documentPath)).toEqual(['before', 'after']);
    expect(listBrainEntries).toHaveBeenCalledTimes(2);
    expect(listBrainEntries.mock.calls.map(([query]) => query)).toEqual([
      { recursive: true },
      { recursive: true },
    ]);
  });

  test('refetches after the prior request settles (single-flight, not a cache)', async () => {
    listBrainEntries.mockResolvedValue(listingOf([]));
    const first = await fetchDocumentListShared();
    const second = await fetchDocumentListShared();
    expect(listBrainEntries).toHaveBeenCalledTimes(2);
    expect(second.request).toBeGreaterThan(first.request);
  });
});

test('shares documents within a scope but supersedes a held request after brain switch', async () => {
  setBrowserBrainId(BRAIN_A_ID);
  let releaseOld: (listing: BrainListing) => void = () => {};
  let releaseNew: (listing: BrainListing) => void = () => {};
  let oldSignal: AbortSignal | undefined;
  listBrainEntries
    .mockImplementationOnce((_query, signal) => {
      const { promise, resolve } = Promise.withResolvers<BrainListing>();
      releaseOld = resolve;
      oldSignal = signal;
      return promise;
    })
    .mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<BrainListing>();
      releaseNew = resolve;
      return promise;
    });
  const old = fetchDocumentListShared();
  expect(fetchDocumentListShared()).toBe(old);
  await vi.waitFor(() => expect(listBrainEntries).toHaveBeenCalledTimes(1));
  setBrowserBrainId(BRAIN_B_ID);
  const current = fetchDocumentListShared();
  expect(current).not.toBe(old);
  expect(oldSignal?.aborted).toBe(true);
  releaseOld(listingOf([{ kind: 'document', documentPath: 'old' }]));
  await old;
  expect(fetchDocumentListShared()).toBe(current);
  await vi.waitFor(() => expect(listBrainEntries).toHaveBeenCalledTimes(2));
  releaseNew(listingOf([{ kind: 'document', documentPath: 'new' }]));
  expect((await current).entries).toEqual([{ kind: 'document', documentPath: 'new' }]);
  expect(listBrainEntries).toHaveBeenCalledTimes(2);
});

describe('lastDocumentListing', () => {
  const SHOT = { kind: 'asset', path: 'notes/shot.png', sha256: 'a'.repeat(64) };

  test('keeps the rows of the last listing that answered, through later refreshes that fail', async () => {
    const refusal = listingRefused('unavailable', 503);
    listBrainEntries
      .mockResolvedValueOnce(listingOf([SHOT, { kind: 'folder', path: 'notes' }]))
      .mockRejectedValueOnce(listingUnreachable())
      .mockRejectedValueOnce(refusal);

    expect(lastDocumentListing()).toEqual([]);
    await fetchDocumentListShared();
    await expect(fetchDocumentListShared()).rejects.toThrow('Failed to fetch');
    const refresh = fetchDocumentListShared();
    const suggestions = latestDocumentListing();
    await expect(refresh).rejects.toBe(refusal);
    expect(await suggestions).toEqual([SHOT, { kind: 'folder', path: 'notes' }]);

    expect(lastDocumentListing()).toEqual([SHOT, { kind: 'folder', path: 'notes' }]);
  });

  test('a reader waiting on the previous brain gets neither brain’s rows after a switch', async () => {
    const held = Promise.withResolvers<BrainListing>();
    listBrainEntries.mockReturnValueOnce(held.promise).mockResolvedValueOnce(listingOf([SHOT]));
    setBrowserBrainId(BRAIN_A_ID);
    const old = fetchDocumentListShared();
    const reader = latestDocumentListing();
    await vi.waitFor(() => expect(listBrainEntries).toHaveBeenCalledTimes(1));

    setBrowserBrainId(BRAIN_B_ID);
    await fetchDocumentListShared();
    held.resolve(listingOf([{ kind: 'document', documentPath: 'old' }]));
    await old;
    expect(await reader).toEqual([]);
  });

  test('a listing of one brain is never read as the listing of another', async () => {
    setBrowserBrainId(BRAIN_A_ID);
    listBrainEntries.mockResolvedValue(listingOf([SHOT]));
    await fetchDocumentListShared();
    expect(lastDocumentListing()).toEqual([SHOT]);

    setBrowserBrainId(BRAIN_B_ID);

    expect(lastDocumentListing()).toEqual([]);
  });
});
