import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { holdDroppedUploadRow } from '@/lib/arriving-asset-links';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { resolvePageAddress } from './page-address';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { PageListProvider, usePageList } = await import('./PageListContext');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');

let latest: ReturnType<typeof usePageList> | null = null;

function Probe() {
  const value = usePageList();
  latest = value;
  return value.loading ? null : <div data-testid="settled" />;
}

afterEach(() => {
  cleanup();
  listBrainEntries.mockReset();
  __resetDocumentListInflightForTests();
});

test('a folder whose first file is still uploading opens at its address before the listing has it', async () => {
  listBrainEntries.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'Customer notes.md',
        path: 'Customer notes.md',
        docExt: '.md',
      },
    ]),
  );
  const address = { kind: 'folder', folderPath: 'Customer notes.assets' } as const;
  const openAddress = () => {
    const listing = latest ?? expect.unreachable('the listing loaded');
    return resolvePageAddress(
      address,
      { ...listing, index: listing.documentIndex },
      { canCreate: true, listingAuthoritative: true },
    ).kind;
  };
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  await screen.findByTestId('settled');
  expect(openAddress()).toBe('not-found');

  const upload = holdDroppedUploadRow('Customer notes.assets/metrics.csv');
  onTestFinished(() => upload.release());

  await waitFor(() => expect(openAddress()).toBe('open'));
  act(() => upload.release());
  await waitFor(() => expect(openAddress()).toBe('not-found'));
});
