import {
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { QueryObserver } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import {
  channelReadPolicy,
  LOST_CONNECTION_POLL_MS,
  queryClient,
  refreshChannelReads,
} from '@/lib/data/query-client';
import { resumeAfterUnlock } from '@/lib/input-modality';
import {
  resumePollingQueries,
  subscribeToPollingResume,
  watchScreenLock,
} from '@/lib/page-polling';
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
let refusal: {
  readonly code: 'BRAIN_BUSY' | 'SERVICE_UNAVAILABLE';
  readonly status: number;
  readonly retryAfterSeconds: number;
  readonly namesDate?: true;
  readonly route?: string;
} | null;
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
  refusal = null;
  const beneath = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (unanswered) await unanswered;
      if (failure) throw failure;
      if (refusal && (refusal.route ?? brainApiRoute(input)) === brainApiRoute(input))
        return new Response(publicApiErrorEnvelope(refusal.code, 'The brain is busy.').body, {
          status: refusal.status,
          headers: {
            'content-type': 'application/json',
            'retry-after': refusal.namesDate
              ? new Date(Date.now() + refusal.retryAfterSeconds * 1_000).toUTCString()
              : String(refusal.retryAfterSeconds),
          },
        });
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

describe('a panel of a brain that is too busy to answer', () => {
  const busyPanels = [
    {
      name: 'outline',
      reads: 1,
      ui: (onScreen: boolean) => (
        <OutlinePanel documentPath="notes.md" isSourceMode={false} onScreen={onScreen} />
      ),
      empty: 'No headings yet.',
    },
    {
      name: 'links',
      reads: 2,
      ui: (onScreen: boolean) => <LinksPanel documentPath="notes.md" onScreen={onScreen} />,
      empty: 'No pages link here yet.',
    },
    {
      name: 'graph',
      reads: 1,
      ui: (onScreen: boolean) => (
        <GraphView
          activePath="notes.md"
          onScreen={onScreen}
          palette={fallbackGraphPalette('light')}
        />
      ),
      empty: 'No links yet. Add wiki links or markdown links to build a graph.',
    },
  ];
  const [, links] = busyPanels;

  beforeEach(() => {
    failure = null;
  });

  type LinkRoute = 'documents/headings' | 'links/backlinks' | 'links/forward' | 'links/graph';
  const readsOf = (route?: LinkRoute) =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => route === undefined || brainApiRoute(input) === route).length;
  const settled = () =>
    waitFor(() => {
      const unanswered = queryClient
        .getQueryCache()
        .findAll({ fetchStatus: 'fetching' })
        .filter(({ state }) => state.fetchFailureCount === 0);
      expect(unanswered).toEqual([]);
    });

  async function secondsUntilAsked(route?: LinkRoute): Promise<number> {
    await settled();
    const asked = readsOf(route);
    const from = Date.now();
    while (Date.now() - from < 100_000) {
      await advanceTime(500);
      if (readsOf(route) === asked) continue;
      const seconds = (Date.now() - from) / 1_000;
      await settled();
      return seconds;
    }
    throw new Error('It was not asked again');
  }

  function expectWait(seconds: number, named: number) {
    expect(seconds).toBeGreaterThanOrEqual(named - 0.5);
    expect(seconds).toBeLessThanOrEqual(named * 1.5 + 2.5);
  }

  const busyFor = (retryAfterSeconds: number) =>
    ({ code: 'BRAIN_BUSY', status: 429, retryAfterSeconds }) as const;

  test.each(
    busyPanels.flatMap((panel) => [
      { ...panel, code: 'BRAIN_BUSY' as const, status: 429, retryAfterSeconds: 2 },
      { ...panel, code: 'SERVICE_UNAVAILABLE' as const, status: 503, retryAfterSeconds: 2 },
      { ...panel, code: 'SERVICE_UNAVAILABLE' as const, status: 503, retryAfterSeconds: 12 },
      { ...panel, code: 'BRAIN_BUSY' as const, status: 429, retryAfterSeconds: 60 },
    ]),
  )(
    '$name: a refusal with $code for $retryAfterSeconds s is followed by a read after that wait, which fills the panel',
    async ({ ui, reads, empty, ...busy }) => {
      refusal = busy;
      renderWithI18n(ui(true));
      await waitFor(() => expect(readsOf()).toBe(reads));
      await settled();
      refusal = null;

      expectWait(await secondsUntilAsked(), busy.retryAfterSeconds);

      expect(await screen.findByText(empty)).toBeTruthy();
    },
  );

  test.each([
    busyFor(2),
    { code: 'SERVICE_UNAVAILABLE', status: 503, retryAfterSeconds: 2 },
  ] as const)(
    'is asked again after each wait while $code goes on, the waits grow to 45 s at most, and an answer makes them short again',
    async (busy) => {
      const isRetriedUnseen = busy.status === 503;
      refusal = busy;
      renderWithI18n(links?.ui(true));
      await waitFor(() => expect(readsOf('links/backlinks')).toBe(1));
      for (const wait of [2, 4, 8, 16, 30, 30]) {
        if (isRetriedUnseen) expectWait(await secondsUntilAsked('links/backlinks'), 2);
        expectWait(await secondsUntilAsked('links/backlinks'), wait);
      }
      await advanceTime(1_000);
      expect(readsOf('links/forward')).toBe(readsOf('links/backlinks'));

      refusal = null;
      expectWait(await secondsUntilAsked('links/backlinks'), isRetriedUnseen ? 2 : 30);
      await screen.findByText('No pages link here yet.');
      const answered = readsOf('links/backlinks');
      refusal = busy;
      act(() => refreshChannelReads(['backlinks']));
      await waitFor(() => expect(readsOf('links/backlinks')).toBe(answered + 1));

      expectWait(await secondsUntilAsked('links/backlinks'), 2);
    },
  );

  test('one short refusal does not take away what the panel shows', async () => {
    renderWithI18n(links?.ui(true));
    const shown = await screen.findByText('No pages link here yet.');
    const asked = readsOf('links/backlinks');
    refusal = { code: 'SERVICE_UNAVAILABLE', status: 503, retryAfterSeconds: 2 };
    act(() => refreshChannelReads(['backlinks']));
    await waitFor(() => expect(readsOf('links/backlinks')).toBe(asked + 1));
    refusal = null;

    while (readsOf('links/backlinks') === asked + 1) {
      expect(shown.isConnected).toBe(true);
      await advanceTime(500);
    }
    await settled();
    expect(shown.isConnected).toBe(true);
  });

  test('an answer to one read does not shorten the wait of another', async () => {
    refusal = busyFor(2);
    renderWithI18n(links?.ui(true));
    await waitFor(() => expect(readsOf('links/backlinks')).toBe(1));
    for (const wait of [2, 4]) expectWait(await secondsUntilAsked('links/backlinks'), wait);

    refusal = { ...busyFor(2), route: 'links/backlinks' };
    expectWait(await secondsUntilAsked('links/backlinks'), 8);
    await advanceTime(1_000);
    await screen.findByText("This page doesn't link to anything yet.");

    expectWait(await secondsUntilAsked('links/backlinks'), 16);
  });

  test('time without a connection does not lengthen the first wait after a refusal', async () => {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    failure = new TypeError('Failed to fetch');
    renderWithI18n(links?.ui(true));
    await everyReadFailsAndIsRetried();
    for (let poll = 0; poll < 4; poll += 1) await secondsUntilAsked('links/backlinks');

    failure = null;
    refusal = busyFor(2);
    await secondsUntilAsked('links/backlinks');

    expectWait(await secondsUntilAsked('links/backlinks'), 2);
  });

  const returns = [
    { event: 'the screen is unlocked', back: () => resumeAfterUnlock() },
    {
      event: 'the person returns to the window',
      back: () => queryClient.getQueryCache().onFocus(),
    },
  ];
  test.each(
    busyPanels.flatMap((panel) =>
      returns.flatMap((back) => [
        { ...panel, ...back, named: 'in seconds', header: {} },
        { ...panel, ...back, named: 'as a date', header: { namesDate: true } as const },
      ]),
    ),
  )(
    '$name: is not asked again before the wait named $named is over when $event',
    async ({ ui, reads, back, header }) => {
      onTestFinished(subscribeToPollingResume(() => resumePollingQueries(queryClient)));
      refusal = { ...busyFor(12), ...header };
      renderWithI18n(ui(true));
      await waitFor(() => expect(readsOf()).toBe(reads));
      await settled();

      await advanceTime(7_000);
      await act(async () => back());
      await settled();
      expect(readsOf()).toBe(reads);
      await advanceTime(3_000);
      await settled();
      expect(readsOf()).toBe(reads);

      await secondsUntilAsked();
    },
  );

  test('a screen lock during the wait does not start the wait again', async () => {
    onTestFinished(subscribeToPollingResume(() => resumePollingQueries(queryClient)));
    refusal = busyFor(60);
    renderWithI18n(links?.ui(true));
    await waitFor(() => expect(readsOf()).toBe(2));
    await settled();

    await advanceTime(54_000);
    let locked = true;
    const onChange = vi.fn<(listener: (locked: boolean) => void) => () => void>();
    vi.stubGlobal('okDesktop', { screenLock: { isLocked: () => locked, onChange } });
    watchScreenLock(queryClient);
    const lockChanged = onChange.mock.calls[0]?.[0];
    act(() => lockChanged?.(true));
    await advanceTime(1_000);
    locked = false;
    act(() => lockChanged?.(false));
    vi.stubGlobal('okDesktop', undefined);

    expect(await secondsUntilAsked('links/backlinks')).toBeLessThanOrEqual(60 * 1.5 + 2.5 - 55);
  });

  test('is not asked for again while it is closed, and at once when it opens after the wait', async () => {
    refusal = busyFor(30);
    const view = renderWithI18n(links?.ui(false));
    await waitFor(() => expect(readsOf()).toBe(2));
    await settled();

    await advanceTime(60_000);
    expect(readsOf()).toBe(2);

    refusal = null;
    view.rerender(links?.ui(true));
    expect(await secondsUntilAsked('links/backlinks')).toBeLessThan(5);
    expect(await screen.findByText('No pages link here yet.')).toBeTruthy();
  });

  test('is not asked for again by itself when the named wait is longer than a minute', async () => {
    refusal = busyFor(61);
    renderWithI18n(links?.ui(true));
    await waitFor(() => expect(readsOf()).toBe(2));
    await settled();

    await advanceTime(120_000);

    expect(readsOf()).toBe(2);
  });
});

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
