import {
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { QueryObserver } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { channelReadPolicy, LOST_CONNECTION_POLL_MS, queryClient } from '@/lib/data/query-client';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
  headingsPath,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { advanceTime, makeTimeSkippable } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeProvider: null, activePath: null, systemProvider: null }),
  useOptionalDocumentContext: () => ({
    activeProvider: null,
    activePath: null,
    systemProvider: null,
  }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes.md']) }),
}));

const { OutlinePanel } = await import('./OutlinePanel');
const { LinksPanel } = await import('./LinksPanel');
const { GraphView } = await import('./GraphView');
const { TimelineContent } = await import('./TimelinePanel');
const OFFLINE = 'Not available offline. This will load when you reconnect.';
const READ_RETRY_WAIT_MS = 1_000;
let failure: Error | null;
let unanswered: Promise<never> | null;
const originalUrl = location.href;

const LINK_ANSWERS = {
  'links/backlinks': {
    items: [],
    nextCursor: null,
    unindexedDocuments: [],
    unindexedDocumentCount: 0,
  },
  'links/forward': { items: [], nextCursor: null, assets: [] },
  'links/graph': { nodes: [], links: [], truncated: false },
} satisfies {
  'links/backlinks': PublicApiOutputs['brains']['links']['backlinks']['list'];
  'links/forward': PublicApiOutputs['brains']['links']['forward']['list'];
  'links/graph': PublicApiOutputs['brains']['links']['graph']['get'];
};

beforeEach(() => {
  makeTimeSkippable();
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000001');
  publishListedDocuments(['notes.md']);
  window.history.replaceState(null, '', '/');
  failure = new TypeError('Failed to fetch');
  unanswered = null;
  const beneath = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (unanswered) await unanswered;
      if (failure) throw failure;
      if ((init?.method ?? 'GET') !== 'GET') return beneath(input, init);
      const route = brainApiRoute(input);
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return metadata;
      const headingsOf = headingsPath(input);
      if (headingsOf !== null) return documentHeadingsAnswer(headingsOf, []);
      if (listsDocumentVersions(input)) return Response.json({ items: [], nextCursor: null });
      if (route === 'links/backlinks' || route === 'links/forward' || route === 'links/graph')
        return Response.json(LINK_ANSWERS[route]);
      return beneath(input, init);
    }),
  );
});
afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  queryClient.clear();
  window.history.replaceState(null, '', originalUrl);
  vi.unstubAllGlobals();
});

async function everyReadFailsAndIsRetried() {
  await waitFor(() => {
    expect(fetch).toHaveBeenCalled();
    const unanswered = queryClient
      .getQueryCache()
      .findAll({ fetchStatus: 'fetching' })
      .filter(({ state }) => state.fetchFailureCount === 0);
    expect(unanswered).toEqual([]);
  });
  await advanceTime(READ_RETRY_WAIT_MS);
}

test('a read no panel shows as offline is left alone while the connection is gone', async () => {
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  const settings = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
  onTestFinished(
    new QueryObserver(queryClient, {
      ...channelReadPolicy(['settings']),
      queryKey: ['settings'],
      queryFn: settings,
    }).subscribe(() => {}),
  );
  renderWithI18n(<LinksPanel documentPath="notes.md" />);
  await everyReadFailsAndIsRetried();
  await screen.findAllByText(OFFLINE);
  const asked = { settings: settings.mock.calls.length, links: vi.mocked(fetch).mock.calls.length };

  await advanceTime(2 * LOST_CONNECTION_POLL_MS);

  await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(asked.links));
  expect(settings).toHaveBeenCalledTimes(asked.settings);
});

const surfaces = [
  {
    name: 'outline',
    requests: 1,
    messages: 1,
    ui: () => <OutlinePanel documentPath="notes.md" isSourceMode={false} />,
    empty: 'No headings yet.',
  },
  {
    name: 'links, outgoing and assets',
    requests: 2,
    messages: 3,
    ui: () => <LinksPanel documentPath="notes.md" />,
    empty: 'No pages link here yet.',
  },
  {
    name: 'graph',
    requests: 1,
    messages: 1,
    ui: () => <GraphView activePath="notes.md" palette={fallbackGraphPalette('light')} />,
    empty: 'No links yet. Add wiki links or markdown links to build a graph.',
  },
  {
    name: 'history',
    requests: 1,
    messages: 1,
    ui: () => <TimelineContent documentPath="notes.md" onScreen />,
    empty: 'No history yet',
  },
];

describe.each(surfaces)('$name offline loading', ({ ui, empty, name, requests, messages }) => {
  async function mountAndFailTheRetry() {
    renderWithI18n(ui());
    await everyReadFailsAndIsRetried();
  }
  test('cloud network failure shows plain copy and reloads on reconnect', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    await mountAndFailTheRetry();
    expect((await screen.findAllByText(OFFLINE)).length).toBeGreaterThan(0);
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    failure = null;
    act(() => notifyConnectionRecovered());
    await advanceTime(LOST_CONNECTION_POLL_MS);
    expect(
      await screen.findByText(name === 'history' ? /No.*history|No.*versions/ : empty),
    ).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
  });
  test('a cloud that never answers shows plain copy after one wait and loads by itself once it does', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    unanswered = new Promise(() => {});
    renderWithI18n(ui());
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(requests));
    await advanceTime(PUBLIC_API_CLIENT_TIMEOUT_MS);
    await waitFor(() => expect(screen.getAllByText(OFFLINE)).toHaveLength(messages));

    failure = null;
    unanswered = null;
    await advanceTime(LOST_CONNECTION_POLL_MS);

    expect(
      await screen.findByText(name === 'history' ? /No.*history|No.*versions/ : empty),
    ).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
  });
  test('the plain copy stays while every failed read is tried again', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    await mountAndFailTheRetry();
    await waitFor(() => expect(screen.getAllByText(OFFLINE)).toHaveLength(messages));
    const failed = queryClient
      .getQueryCache()
      .findAll({ predicate: ({ state }) => state.status === 'error' });
    expect(failed).not.toEqual([]);
    unanswered = new Promise(() => {});

    await advanceTime(LOST_CONNECTION_POLL_MS);

    await waitFor(() =>
      expect(failed.filter(({ state }) => state.fetchStatus !== 'fetching')).toEqual([]),
    );
    expect(screen.getAllByText(OFFLINE)).toHaveLength(messages);
  });
  test('a failure that only looks like a lost network keeps its own error', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    failure = new TypeError('Cannot read properties of undefined');
    await mountAndFailTheRetry();
    expect(
      (
        await screen.findAllByText(
          name === 'history'
            ? 'History unavailable'
            : name === 'outline'
              ? 'Failed to load headings'
              : failure.message,
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(OFFLINE)).toBeNull();
  });
  test('a lost local server is not called offline and not read again on reconnect', async () => {
    await mountAndFailTheRetry();
    expect(
      (
        await screen.findAllByText(
          name === 'history'
            ? 'History unavailable'
            : name === 'outline'
              ? 'Failed to load headings'
              : 'The server is unavailable right now. Try again in a moment.',
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(OFFLINE)).toBeNull();
    const attempts = vi.mocked(fetch).mock.calls.length;
    act(() => notifyConnectionRecovered());
    expect(vi.mocked(fetch).mock.calls.length).toBe(attempts);
  });
});

expectPageListDoublesToConform('usePageList');
