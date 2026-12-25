import type { DirectorySortSpec } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type {
  DirectoryListingSource,
  DirectoryPageRequest,
} from '@/components/file-tree-listing-source';
import type { FileEntry } from '@/components/file-tree-utils';
import { useFileTreeListing } from '@/components/use-file-tree-listing';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf, listingUnreachable } from '@/lib/brain-listing.test-helper';
import { writeThroughDaemon } from '@/lib/daemon-upload-path';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  __resetDocumentListInflightForTests,
  fetchDocumentListShared,
} from '@/lib/documents-fetch';

const listBrainEntries = vi.hoisted(() =>
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
);
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const SORT: DirectorySortSpec = { order: 'default', lexicographic: 'default', reverse: false };
const COLLABORATORS_UPLOAD: FileEntry = {
  kind: 'asset',
  entryKey: 'asset:shot.png',
  path: 'shot.png',
  assetExt: 'png',
  mediaKind: 'image',
  size: 3,
  modified: '2026-10-10T00:00:00.000Z',
  referencedBy: [],
};

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

function namespace(initial: readonly FileEntry[]) {
  const entries = [...initial];
  let revision = 1;
  const source: DirectoryListingSource = {
    async listPage(request: DirectoryPageRequest) {
      const children = request.path === '' ? [...entries] : [];
      return {
        kind: 'page',
        page: { entries: children, nextCursor: null, revision: String(revision) },
      };
    },
    async readRevisions(paths) {
      return {
        kind: 'revisions',
        revisions: new Map(paths.map((path) => [path, String(revision)])),
      };
    },
  };
  return {
    source,
    add(entry: FileEntry) {
      entries.push(entry);
      revision += 1;
    },
  };
}

function sidebar(source: DirectoryListingSource) {
  return renderHook(() =>
    useFileTreeListing({
      showHiddenFiles: false,
      sort: SORT,
      messages,
      source,
    }),
  );
}

let reachable = true;

function stubDocumentsListing(): void {
  listBrainEntries.mockImplementation(async () => {
    if (!reachable) throw listingUnreachable();
    return listingOf([{ kind: 'document', documentPath: 'note', docExt: '.md' }]);
  });
}

async function cutNetwork(): Promise<void> {
  reachable = false;
  await expect(fetchDocumentListShared()).rejects.toThrow('Failed to fetch');
}

async function paste(name: string): Promise<void> {
  const written = await writeThroughDaemon(new File([new Uint8Array([1, 2, 3])], name), {
    parentPath: 'note',
    linksPage: true,
  });
  expect(written.kind).toBe('written');
}

let host: DesktopCloudHost;

beforeEach(() => {
  host = installDesktopCloudHost({ bound: false });
  reachable = true;
  stubDocumentsListing();
});

afterEach(() => {
  cleanup();
  host.uninstall();
  __resetDocumentListInflightForTests();
  listBrainEntries.mockReset();
});

test("a collaborator's upload the sidebar shows, with the network cut before the window's documents listing refreshed, is named to main so a paste stages under another name, until the sidebar is gone", async () => {
  await fetchDocumentListShared();
  const listing = namespace([]);
  const shown = sidebar(listing.source);
  await waitFor(() => expect(shown.result.current.loading).toBe(false));
  listing.add(COLLABORATORS_UPLOAD);
  act(() => emitDocumentsChanged(['files'], { dirs: [''] }));
  await waitFor(() => expect(shown.result.current.documents).toHaveLength(1));
  await cutNetwork();

  await paste('shot.png');
  shown.unmount();
  await paste('shot.png');

  expect(host.writes.map((write) => write.target.listedAssets)).toEqual([
    [{ path: 'shot.png' }],
    undefined,
  ]);
});
