import { CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import type { FileEntry } from '@/components/file-tree-utils';
import type { BrainListing, BrainListingQuery } from './brain-listing';
import { listingOf, symlinkRow } from './brain-listing.test-helper';
import { __resetDocumentListInflightForTests, fetchDocumentListShared } from './documents-fetch';
import { listedAssetsForWrite, showListedEntries } from './listed-assets';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const MODIFIED = '2026-10-10T00:00:00.000Z';
const DIGEST = 'a'.repeat(64);

function listedFile(path: string, sha256?: string) {
  return { kind: 'asset', path, assetExt: 'png', referencedBy: [], sha256 };
}

function shownFile(path: string, uploadState?: 'uploading' | 'incomplete'): FileEntry {
  return {
    kind: 'asset',
    entryKey: `asset:${path}`,
    path,
    assetExt: 'png',
    mediaKind: 'image',
    size: 3,
    modified: MODIFIED,
    referencedBy: [],
    ...(uploadState === undefined ? {} : { uploadState }),
  };
}

async function listDocuments(rows: unknown[]): Promise<void> {
  listBrainEntries.mockResolvedValue(listingOf(rows));
  await fetchDocumentListShared();
}

function showInSidebar(...entries: FileEntry[]): void {
  onTestFinished(showListedEntries(() => entries));
}

afterEach(() => {
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
});

test('an asset write is told each file either listing shows, with the digest of a finished one, and no page, folder or link', async () => {
  await listDocuments([
    listedFile('img/logo.png', DIGEST),
    listedFile('uploading.png', DIGEST),
    listedFile('incomplete.png', DIGEST),
    symlinkRow('img/alias.png', 'logo.png'),
    symlinkRow('pictures', 'img'),
  ]);
  showInSidebar(
    { kind: 'document', entryKey: 'doc:note', documentPath: 'note', size: 1, modified: MODIFIED },
    { kind: 'folder', entryKey: 'folder:art', path: 'art', size: 0, modified: MODIFIED },
    shownFile('img/logo.png'),
    shownFile('uploading.png', 'uploading'),
    shownFile('incomplete.png', 'incomplete'),
    shownFile('shown-only.png'),
  );

  expect(listedAssetsForWrite()).toEqual([
    { path: 'img/logo.png', sha256: DIGEST },
    { path: 'uploading.png' },
    { path: 'incomplete.png' },
    { path: 'shown-only.png' },
  ]);
});

test('the files told stop at what one write takes, those of the documents listing first', async () => {
  const listed = Array.from(
    { length: CLOUD_ASSET_WRITE_LISTED_ASSETS_MAX },
    (_, index) => `listed-${index}.png`,
  );
  await listDocuments(listed.map((path) => listedFile(path)));
  showInSidebar(shownFile('shown-only.png'));

  expect(listedAssetsForWrite().map(({ path }) => path)).toEqual(listed);
});
