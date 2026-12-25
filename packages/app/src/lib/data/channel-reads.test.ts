import type { DerivedViewChannel } from '@inkeep/openknowledge-core/schemas/cc1';
import {
  type QueryKey,
  QueryObserver,
  type QueryObserverOptions,
  queryOptions,
} from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '../brain-capabilities';
import { bindSystemChannel } from '../system-channel-liveness';
import type { BrainReadScope } from './brain-read-scope';
import {
  backlinkCountReadOptions,
  backlinksReadOptions,
  forwardLinksReadOptions,
  hubsReadOptions,
  linkGraphReadOptions,
  orphansReadOptions,
} from './graph-reads';
import { channelReadPolicy, queryClient, refreshChannelReads } from './query-client';
import { DEVICE_ROOT } from './query-roots';
import { ResourceError } from './resource-error';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const SCOPE: BrainReadScope = { root: [DEVICE_ROOT, 'no-brain'], brainId: BRAIN_ID };
const FULL_GRAPH = linkGraphReadOptions(SCOPE, null);

beforeEach(() => {
  vi.stubGlobal('window', { location: new URL('http://local/') });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'ada'));
});

afterEach(() => {
  queryClient.clear();
  setBrowserBrainId(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function watch<TData, TKey extends QueryKey>(
  options: QueryObserverOptions<TData, Error, TData, TData, TKey>,
) {
  const observer = new QueryObserver(queryClient, options);
  onTestFinished(observer.subscribe(() => {}));
  return observer;
}

function listedRead(channels: readonly DerivedViewChannel[], read: () => Promise<string>) {
  return queryOptions({
    ...channelReadPolicy(channels),
    queryKey: ['listed', ...channels],
    queryFn: read,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

describe('a change the live connection announces', () => {
  test('drops a newer answer still on its way and shows the one read after it, leaving other reads alone', async () => {
    const overtaken = Promise.withResolvers<string>();
    const read = vi
      .fn(async () => 'links after the change')
      .mockResolvedValueOnce('links')
      .mockReturnValueOnce(overtaken.promise);
    const unrelated = vi.fn(async () => 'tags');
    const shown = watch(listedRead(['graph', 'files'], read));
    const tags = watch(listedRead(['tags'], unrelated));
    const seen = new Set<string | undefined>();
    onTestFinished(shown.subscribe(({ data }) => seen.add(data)));
    await vi.waitFor(() => expect(tags.getCurrentResult().data).toBe('tags'));
    await vi.waitFor(() => expect(shown.getCurrentResult().data).toBe('links'));

    refreshChannelReads(['graph']);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    refreshChannelReads(['graph']);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    overtaken.resolve('links before the change');

    await vi.waitFor(() => expect(shown.getCurrentResult().data).toBe('links after the change'));
    expect(seen).not.toContain('links before the change');
    expect(unrelated).toHaveBeenCalledTimes(1);
  });

  test('lets a first answer land, however many changes come meanwhile, and then reads once more', async () => {
    const first = Promise.withResolvers<string>();
    const read = vi.fn(async () => 'links after the change').mockReturnValueOnce(first.promise);
    const shown = watch(listedRead(['graph'], read));
    const seen: (string | undefined)[] = [];
    onTestFinished(shown.subscribe(({ data }) => seen.push(data)));

    for (let change = 0; change < 3; change += 1) refreshChannelReads(['graph']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve('links');

    await vi.waitFor(() => expect(shown.getCurrentResult().data).toBe('links after the change'));
    expect(seen).toContain('links');
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('is not kept waiting by a first read that failed and is due to ask again later', async () => {
    const read = vi
      .fn(async () => 'links')
      .mockRejectedValueOnce(new ResourceError('Busy', { status: 503, source: 'api' }));
    const shown = watch({ ...listedRead(['graph'], read), retryDelay: 60_000 });
    await vi.waitFor(() =>
      expect(shown.getCurrentResult()).toMatchObject({ failureCount: 1, isPending: true }),
    );

    refreshChannelReads(['graph']);

    await vi.waitFor(() => expect(shown.getCurrentResult().data).toBe('links'));
  });

  test('reads again a page that failed its first read while the change was announced', async () => {
    const first = Promise.withResolvers<string>();
    const read = vi.fn(async () => 'links').mockReturnValueOnce(first.promise);
    const shown = watch(listedRead(['graph'], read));

    refreshChannelReads(['graph']);
    first.reject(new ResourceError('Not found', { status: 404, source: 'api' }));

    await vi.waitFor(() => expect(shown.getCurrentResult().data).toBe('links'));
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('lets the first graph of one page land while the whole graph is held', async () => {
    const first = Promise.withResolvers<Response>();
    const read = serveGraph(() => Response.json(EMPTY_GRAPH));
    await queryClient.query(FULL_GRAPH);
    read.mockReturnValueOnce(first.promise);
    const page = watch(linkGraphReadOptions(SCOPE, { path: 'notes.md', degrees: 1 }));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    for (let change = 0; change < 3; change += 1) {
      refreshChannelReads(['files']);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(read).toHaveBeenCalledTimes(2);
    first.resolve(Response.json(EMPTY_GRAPH));

    await vi.waitFor(() => expect(page.getCurrentResult().data).toEqual(EMPTY_GRAPH));
  });

  test('that only says the connection opened does not ask a second time for a read still running', async () => {
    const answer = Promise.withResolvers<string>();
    const read = vi.fn(() => answer.promise);
    const links = listedRead(['graph'], read);
    const loading = queryClient.query(links);

    refreshChannelReads(['graph'], 'keep');
    answer.resolve('links');

    await expect(loading).resolves.toBe('links');
    expect(queryClient.getQueryState(links.queryKey)?.isInvalidated).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  const LINK_READS = {
    backlinks: backlinksReadOptions(SCOPE, 'notes.md'),
    'backlink count': backlinkCountReadOptions(SCOPE, 'notes.md'),
    'forward links': forwardLinksReadOptions(SCOPE, 'notes.md'),
    'disconnected pages': orphansReadOptions(SCOPE, 'both'),
    hubs: hubsReadOptions(SCOPE, 50),
  };

  test.each<[readonly DerivedViewChannel[], readonly string[]]>([
    [['files'], ['backlinks', 'backlink count', 'forward links', 'disconnected pages', 'hubs']],
    [['backlinks'], ['backlinks', 'backlink count', 'forward links']],
    [['local-targets'], ['backlinks', 'backlink count', 'forward links']],
    [['graph'], ['disconnected pages', 'hubs']],
    [['tags'], []],
  ])('on %j marks %j out of date', async (channels, stale) => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        items: [],
        counts: {},
        assets: [],
        unindexedDocuments: [],
        unindexedDocumentCount: 0,
      }),
    );
    await Promise.all([
      queryClient.query(LINK_READS.backlinks),
      queryClient.query(LINK_READS['backlink count']),
      queryClient.query(LINK_READS['forward links']),
      queryClient.query(LINK_READS['disconnected pages']),
      queryClient.query(LINK_READS.hubs),
    ]);

    refreshChannelReads(channels);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      Object.entries(LINK_READS)
        .filter(([, { queryKey }]) => queryClient.getQueryState(queryKey)?.isInvalidated)
        .map(([name]) => name),
    ).toEqual(stale);
  });
});

function serveGraph(answer: () => Response) {
  const read = vi.fn(async () => answer());
  vi.stubGlobal('fetch', (input: RequestInfo | URL) =>
    brainApiRoute(input) === 'links/graph'
      ? read()
      : Promise.resolve(new Response(null, { status: 404 })),
  );
  return read;
}

const EMPTY_GRAPH = { nodes: [], links: [], truncated: false };

test('the full graph read skips window returns until its connection changes', async () => {
  let connected = true;
  const channel = bindSystemChannel(() => connected);
  onTestFinished(() => channel.release());
  channel.live();
  const read = serveGraph(() => Response.json(EMPTY_GRAPH));
  const observer = watch({ ...FULL_GRAPH, staleTime: 0 });
  const settled = () =>
    vi.waitFor(() => expect(queryClient.isFetching({ queryKey: FULL_GRAPH.queryKey })).toBe(0));
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(EMPTY_GRAPH));
  queryClient.getQueryCache().onFocus();
  await settled();
  expect(read).toHaveBeenCalledTimes(1);
  connected = false;
  queryClient.getQueryCache().onFocus();
  await settled();
  expect(read).toHaveBeenCalledTimes(1);
  queryClient.setQueryData(FULL_GRAPH.queryKey, (previous) => previous, { updatedAt: 0 });
  connected = true;
  channel.live();
  queryClient.getQueryCache().onFocus();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

test.each([
  { failures: 1, outcome: { data: EMPTY_GRAPH, isError: false } },
  { failures: 3, outcome: { data: undefined, isError: true } },
])(
  'the full graph read asks at most once more after $failures transient failures',
  async ({ failures, outcome }) => {
    let left = failures;
    const read = serveGraph(() =>
      left-- > 0
        ? Response.json(
            { code: 'SERVICE_UNAVAILABLE', message: 'Temporarily unavailable' },
            { status: 503 },
          )
        : Response.json(EMPTY_GRAPH),
    );
    const observer = watch({ ...FULL_GRAPH, retryDelay: 0 });
    await vi.waitFor(() => expect(observer.getCurrentResult()).toMatchObject(outcome));
    expect(read).toHaveBeenCalledTimes(2);
  },
);
