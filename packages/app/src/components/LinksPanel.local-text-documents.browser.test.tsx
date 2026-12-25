import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { __resetBrainListingForTests } from '@/lib/brain-listing';
import { queryClient, refreshChannelReads } from '@/lib/data/query-client';
import { emitDocumentsChanged, subscribeToDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  LINKED_TEXT_DOCUMENTS,
  RECORDED_BACKLINKS,
  RECORDED_FILE_ITEMS,
  RECORDED_FORWARD_LINKS,
} from '../../tests/meta/links-panel-local-host-fixture.test-helper';
import { LinksPanel } from './LinksPanel';
import { PageListProvider } from './PageListContext';

const LISTING_PATH = '/v1/brains/local/files';
const BACKLINKS_PATH = '/v1/brains/local/links/backlinks';
const FORWARD_LINKS_PATH = '/v1/brains/local/links/forward';
const SETTLED_PANEL_MS = 5_000;
const MOVED_NOTICE = 'This page is no longer at this path.';

let servedItems = RECORDED_FILE_ITEMS;

function answerAsTheLocalHost(input: RequestInfo | URL): Response {
  const url = new URL(input instanceof Request ? input.url : input);
  const path = url.searchParams.get('path') ?? '';
  if (url.pathname === LISTING_PATH && url.searchParams.get('recursive') === 'true')
    return Response.json({ items: servedItems, nextCursor: null, folderRevision: null });
  const recorded =
    url.pathname === BACKLINKS_PATH
      ? RECORDED_BACKLINKS.get(path)
      : url.pathname === FORWARD_LINKS_PATH
        ? RECORDED_FORWARD_LINKS.get(path)
        : undefined;
  if (recorded !== undefined) return Response.json(recorded);
  return Response.json(
    { type: 'urn:openknowledge:error:not-found', title: 'Not found.', status: 404 },
    { status: 404 },
  );
}

function sectionState(title: string) {
  const section = screen.getByText(title).closest('[data-slot="collapsible"]');
  if (!(section instanceof HTMLElement)) throw new Error(`the ${title} section is not rendered`);
  return {
    count: section.querySelector('[data-slot="panel-count"]')?.textContent ?? null,
    notice: section.querySelector('[data-slot="panel-empty"]')?.textContent ?? null,
    rows: within(section)
      .queryAllByRole('link')
      .map((row) => row.textContent)
      .sort(),
  };
}

function linksTab(documentPath: string) {
  return (
    <PageListProvider>
      <LinksPanel documentPath={documentPath} />
    </PageListProvider>
  );
}

function linksTabState() {
  return {
    backlinks: sectionState('Backlinks'),
    outgoing: sectionState('Outgoing'),
    localFiles: sectionState('Assets'),
  };
}

function settledLinksTab(linkedFrom: readonly string[]) {
  return {
    backlinks: { count: String(linkedFrom.length), notice: null, rows: [...linkedFrom].sort() },
    outgoing: { count: '0', notice: "This page doesn't link to anything yet.", rows: [] },
    localFiles: { count: '0', notice: 'This page references no assets.', rows: [] },
  };
}

function movedLinksTab() {
  const moved = { count: null, notice: MOVED_NOTICE, rows: [] };
  return { backlinks: moved, outgoing: moved, localFiles: moved };
}

function stopListingAndPush(path: string) {
  const unsubscribe = subscribeToDocumentsChanged((channels) => refreshChannelReads(channels));
  onTestFinished(unsubscribe);
  servedItems = RECORDED_FILE_ITEMS.filter((item) => item.path !== path);
  expect(servedItems).toHaveLength(RECORDED_FILE_ITEMS.length - 1);
  act(() => {
    emitDocumentsChanged(['files']);
  });
}

beforeEach(() => {
  servedItems = RECORDED_FILE_ITEMS;
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  __resetBrainListingForTests();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => answerAsTheLocalHost(input)),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  __resetBrainListingForTests();
});

async function settles(documentPath: string, linkedFrom: readonly string[]) {
  await waitFor(
    () =>
      expect({ documentPath, ...linksTabState() }).toEqual({
        documentPath,
        ...settledLinksTab(linkedFrom),
      }),
    { timeout: SETTLED_PANEL_MS },
  );
}

test('moving between a Markdown page and each kind of text document lists the pages that link to it', async () => {
  const { rerender } = renderWithI18n(linksTab('target.md'));
  await settles('target.md', ['Page B']);

  for (const { documentPath, linkedFrom } of LINKED_TEXT_DOCUMENTS) {
    rerender(linksTab(documentPath));
    await settles(documentPath, linkedFrom);
    rerender(linksTab('target.md'));
    await settles('target.md', ['Page B']);
  }
});

test.each([
  ['a text document', 'src/app.ts', ['Page A', 'Page B']],
  ['a Markdown page', 'target.md', ['Page B']],
])(
  'every section says %s is no longer at this path once a listing refresh drops it',
  async (_kind, documentPath, linkedFrom) => {
    renderWithI18n(linksTab(documentPath));
    await settles(documentPath, linkedFrom);

    stopListingAndPush(documentPath);

    await waitFor(() => expect(linksTabState()).toEqual(movedLinksTab()), {
      timeout: SETTLED_PANEL_MS,
    });
  },
);
