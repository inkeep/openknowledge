import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api/contract-client';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { reconnectQueries } from '@/lib/data/reconnect-queries.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  advanceTime,
  framesPassed,
  makeTimeSkippable,
} from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes']) }),
}));
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/components/GraphView', () => ({
  GraphView: () => <div data-testid="graph-view" />,
}));

const { GraphPanel } = await import('./GraphPanel');
const { LOST_CONNECTION_POLL_MS, queryClient } = await import('@/lib/data/query-client');

const OFFLINE = 'Not available offline. This will load when you reconnect.';
const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
let failure: Error | null;
let silent = false;
let busy = false;
let graphOnlyFailure = false;
let pendingGraph: Promise<Response> | null = null;
const SKILL_DOC = '.claude/skills/offline-team/SKILL';
const NOTES_ID = '00000000-0000-4000-8000-0000000000b1';
const SKILL_ID = '00000000-0000-4000-8000-0000000000b2';
const SKILL_NODE = {
  key: 'skill',
  kind: 'document',
  target: `${SKILL_DOC}.md`,
  id: SKILL_ID,
  path: `${SKILL_DOC}.md`,
  title: 'Team skill',
  anchor: null,
  cluster: null,
  category: null,
  tags: [],
  managed: false,
};

beforeEach(() => {
  setBrowserBrainId(BRAIN_ID);
  window.history.replaceState(null, '', '/');
  failure = new TypeError('Failed to fetch');
  silent = false;
  busy = false;
  graphOnlyFailure = false;
  pendingGraph = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (silent) return new Promise<Response>(() => {});
      if (busy)
        return new Response(publicApiErrorEnvelope('BRAIN_BUSY', 'The brain is busy.').body, {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '2' },
        });
      const route = brainApiRoute(input);
      if (route === 'links/graph' && pendingGraph !== null) return pendingGraph;
      if (failure && (!graphOnlyFailure || route === 'links/graph')) throw failure;
      switch (route) {
        case 'links/orphans':
          return Response.json({
            items: graphOnlyFailure
              ? [
                  { id: NOTES_ID, path: 'notes.md', title: 'Notes' },
                  { id: SKILL_ID, path: `${SKILL_DOC}.md`, title: 'Team skill' },
                ]
              : [],
          });
        case 'links/hubs':
          return Response.json({
            items: graphOnlyFailure
              ? [
                  {
                    kind: 'document',
                    target: 'notes.md',
                    id: NOTES_ID,
                    path: 'notes.md',
                    title: 'Notes',
                    count: 2,
                  },
                  {
                    kind: 'document',
                    target: `${SKILL_DOC}.md`,
                    id: SKILL_ID,
                    path: `${SKILL_DOC}.md`,
                    title: 'Team skill',
                    count: 1,
                  },
                ]
              : [],
          });
        case 'links/graph':
          return Response.json({
            nodes: graphOnlyFailure ? [SKILL_NODE] : [],
            links: [],
            truncated: false,
          });
        default:
          return new Response(null, { status: 404 });
      }
    }),
  );
});

afterEach(() => {
  setBrowserBrainId(null);
  cleanup();
  queryClient.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const modes = [
  {
    mode: 'Orphans',
    empty:
      'No disconnected pages. Pages appear here only when they have no incoming and no outgoing graph edges.',
  },
  {
    mode: 'Hubs',
    empty: 'No hub pages yet. Hubs appear once pages accumulate inbound graph links.',
  },
];

async function advanceUntil<Shown>(read: () => Shown): Promise<Shown> {
  return vi.waitFor(async () => {
    await advanceTime(1_000);
    return read();
  });
}

async function openList(mode: string) {
  makeTimeSkippable();
  const view = renderWithI18n(<GraphPanel activePath="notes" />);
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  await userEvent.click(screen.getByRole('button', { name: mode }));
  return view;
}

const readsOf = (route: string) =>
  vi.mocked(fetch).mock.calls.filter(([input]) => brainApiRoute(input) === route).length;
const graphReads = () => readsOf('links/graph');

test('a graph-only offline failure keeps rows and recovers without a retry control', async () => {
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  graphOnlyFailure = true;
  await openList('Orphans');
  const offlineNotice = await advanceUntil(() => screen.getByText(OFFLINE));
  expect(screen.getByRole('button', { name: /Notes/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.queryByText('No results')).toBeNull();
  const pending = Promise.withResolvers<Response>();
  pendingGraph = pending.promise;
  const reads = graphReads();
  act(() => notifyConnectionRecovered());
  await advanceUntil(() => expect(graphReads()).toBe(reads + 1));
  expect(screen.getByText(OFFLINE)).toBe(offlineNotice);
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  failure = null;
  pending.resolve(Response.json({ nodes: [SKILL_NODE], links: [], truncated: false }));
  await screen.findByRole('button', { name: /Team skill/ });
  expect(screen.queryByText(OFFLINE)).toBeNull();
});

test.each(modes)(
  '$mode: a cloud network failure shows plain copy and reloads on reconnect',
  async ({ mode, empty }) => {
    window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
    await openList(mode);
    await advanceUntil(() => screen.getAllByText(OFFLINE));
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    failure = null;
    act(() => reconnectQueries());
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
    expect(await screen.findByText(empty)).toBeTruthy();
  },
);

test.each(modes)(
  '$mode: a cloud that never answers is explained after one wait and while it is asked again, and the list loads by itself once it answers',
  async ({ mode, empty }) => {
    window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
    silent = true;
    await openList(mode);
    const asked = (times: number) =>
      waitFor(() => expect(readsOf(`links/${mode.toLowerCase()}`)).toBe(times));
    await asked(1);
    await advanceTime(PUBLIC_API_CLIENT_TIMEOUT_MS);
    const explanation = await screen.findByText(OFFLINE);

    await advanceTime(LOST_CONNECTION_POLL_MS);
    await asked(2);
    expect(screen.getByText(OFFLINE)).toBe(explanation);

    silent = false;
    failure = null;
    await advanceTime(PUBLIC_API_CLIENT_TIMEOUT_MS + LOST_CONNECTION_POLL_MS);
    expect(await screen.findByText(empty)).toBeTruthy();
    expect(screen.queryByText(OFFLINE)).toBeNull();
  },
);

test.for([
  {
    failing: 'a failure that is not the network',
    address: `/projects/${BRAIN_ID}/`,
    error: new Error('Permission denied'),
    shown: 'Permission denied',
  },
  {
    failing: 'a lost local server',
    address: '/',
    error: new TypeError('Failed to fetch'),
    shown: 'The server is unavailable right now. Try again in a moment.',
  },
])(
  '$failing shows its own message and is not read again on reconnect',
  async ({ address, error, shown }, { signal }) => {
    window.history.replaceState(null, '', address);
    failure = error;
    await openList('Orphans');
    await advanceUntil(() => screen.getAllByText(shown));
    expect(screen.queryByText(OFFLINE)).toBeNull();
    const attempts = vi.mocked(fetch).mock.calls.length;
    act(() => notifyConnectionRecovered());
    for (let second = 0; second < 5; second += 1) await advanceTime(1_000);
    await framesPassed(signal);
    expect(vi.mocked(fetch).mock.calls.length).toBe(attempts);
  },
);

test.each(modes)(
  '$mode: a list that a busy brain refused is asked for again only while it is on screen',
  async ({ mode, empty }) => {
    busy = true;
    const view = await openList(mode);
    const route = `links/${mode.toLowerCase()}`;
    await waitFor(() => expect(readsOf(route)).toBe(1));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    view.rerender(<GraphPanel activePath="notes" onScreen={false} />);
    await advanceTime(60_000);
    expect(readsOf(route)).toBe(1);

    busy = false;
    failure = null;
    view.rerender(<GraphPanel activePath="notes" onScreen />);
    await advanceUntil(() => expect(readsOf(route)).toBe(2));
    expect(await screen.findByText(empty)).toBeTruthy();
  },
);

expectPageListDoublesToConform('usePageList');
