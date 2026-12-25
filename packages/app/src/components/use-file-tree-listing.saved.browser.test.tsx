import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { readOfflineListing } from '@/lib/offline-listing-store';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';
import { useFileTreeListing } from './use-file-tree-listing';

const CLOUD_SERVER = 'https://cloud.example';
const ACCOUNT = 'usr_ada';
const SETTLE = { timeout: 10_000 };

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

const sort = { order: 'default', lexicographic: 'default', reverse: false } as const;

let respond: () => readonly DocumentListEntry[] | Promise<readonly DocumentListEntry[]>;
let listingsAsked = 0;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function page(documentPath: string): DocumentListEntry {
  return {
    kind: 'document',
    documentPath,
    path: documentPath,
    docExt: '.md',
    isSymlink: false,
    targetPath: null,
    size: 1,
    modified: '2026-11-18T00:00:00.000Z',
  };
}

function serveCloudListing(): void {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
    }),
  );
  endpoint.answerCloud('brains.files.list', async (request) => {
    listingsAsked += 1;
    const documents = await respond();
    return namespaceListingResponse(issued(parseNamespaceRequest(request.url, {})), documents);
  });
}

function showCloudBrain(): void {
  const brainId = crypto.randomUUID();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: ACCOUNT },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: ACCOUNT,
    displayName: 'Ada',
    displayEmail: '',
    display_name: 'Ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-18T00:00:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
  });
}

function shownNames(documents: readonly FileEntry[]): string[] {
  return documents
    .map((entry) => (entry.kind === 'document' ? entry.documentPath : entry.path))
    .sort();
}

function renderTreeListing() {
  return renderHook(() => useFileTreeListing({ showHiddenFiles: false, sort, messages }));
}

beforeEach(() => {
  listingsAsked = 0;
  respond = () => [page('welcome.md'), page('plan.md')];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveCloudListing();
  showCloudBrain();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

test('a reload shows the file tree saved on this device while the listing is held, then the listing replaces it', async () => {
  const first = renderTreeListing();
  await waitFor(
    () => expect(shownNames(first.result.current.documents)).toEqual(['plan.md', 'welcome.md']),
    SETTLE,
  );
  await waitFor(async () => expect(await readOfflineListing('file-tree')).not.toBeNull(), SETTLE);
  first.unmount();

  const held = Promise.withResolvers<readonly DocumentListEntry[]>();
  respond = () => held.promise;
  listingsAsked = 0;
  const reloaded = renderTreeListing();

  await waitFor(() => expect(reloaded.result.current.loading).toBe(false), SETTLE);
  expect(shownNames(reloaded.result.current.documents)).toEqual(['plan.md', 'welcome.md']);
  expect(reloaded.result.current.error).toBeNull();
  expect(listingsAsked).toBe(1);

  await act(async () => held.resolve([page('welcome.md'), page('added-elsewhere.md')]));

  await waitFor(
    () =>
      expect(shownNames(reloaded.result.current.documents)).toEqual([
        'added-elsewhere.md',
        'welcome.md',
      ]),
    SETTLE,
  );
});

test('a first load with nothing saved waits for the listing', async () => {
  const held = Promise.withResolvers<readonly DocumentListEntry[]>();
  respond = () => held.promise;
  const { result } = renderTreeListing();

  await waitFor(() => expect(listingsAsked).toBe(1), SETTLE);
  expect(await readOfflineListing('file-tree')).toBeNull();
  expect(result.current.loading).toBe(true);
  expect(result.current.documents).toEqual([]);

  await act(async () => held.resolve([page('welcome.md')]));

  await waitFor(() => expect(result.current.loading).toBe(false), SETTLE);
  expect(shownNames(result.current.documents)).toEqual(['welcome.md']);
});
