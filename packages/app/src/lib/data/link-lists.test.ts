import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { listBacklinks, listOrphans } from '@/lib/link-graph-client';
import { queryClient } from './query-client';
import { popularSkillsReadOptions } from './skill-registry-reads';

const DOCUMENT = '00000000-0000-4000-8000-0000000000d';
let asked: URL[];

function serve(reply: (url: URL) => Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://local/');
      asked.push(url);
      return reply(url);
    }),
  );
}

function pageOf(url: URL) {
  const item = (path: string, n: number) => ({ id: `${DOCUMENT}${n}`, path, title: path });
  return url.searchParams.get('cursor') === null
    ? { items: [item('zebra.md', 1)], nextCursor: 'more' }
    : { items: [item('apple.md', 2)], nextCursor: null };
}

beforeEach(() => {
  asked = [];
  setBrowserBrainId('project-1');
  vi.stubGlobal('window', { location: new URL('http://local/') });
});

afterEach(() => {
  setBrowserBrainId(null);
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('backlinks list every page of the answer in path order', async () => {
  serve((url) =>
    Response.json({ ...pageOf(url), unindexedDocuments: [], unindexedDocumentCount: 0 }),
  );

  expect((await listBacklinks('notes.md')).items.map(({ path }) => path)).toEqual([
    'apple.md',
    'zebra.md',
  ]);
});

test('disconnected pages list every page of the answer in path order', async () => {
  serve((url) => Response.json(pageOf(url)));

  expect((await listOrphans('both')).items.map(({ path }) => path)).toEqual([
    'apple.md',
    'zebra.md',
  ]);
  expect(asked.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'more']);
});

test.each([502, 503, 504])('a read answered %i is asked for once more', async (status) => {
  serve(() =>
    asked.length === 1
      ? new Response(null, { status })
      : Response.json({ items: [], nextCursor: null }),
  );

  const read = queryClient.query({ ...popularSkillsReadOptions(['account'], 10), retryDelay: 0 });

  await expect(read).resolves.toMatchObject({ items: [] });
  expect(asked).toHaveLength(2);
});

test.each([
  { wait: '2', askedAfterMs: [1_999, 2_000], times: [1, 2] },
  { wait: '60', askedAfterMs: [1_000, 60_000], times: [1, 1] },
])(
  'a busy server that asks for $wait s is asked again when it said, or not at all if that is long',
  async ({ wait, askedAfterMs, times }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    serve(() =>
      asked.length === 1
        ? Response.json(
            { code: 'SERVICE_UNAVAILABLE', message: 'The server is busy' },
            { status: 503, headers: { 'Retry-After': wait } },
          )
        : Response.json({ items: [], nextCursor: null }),
    );
    const read = queryClient.query(popularSkillsReadOptions(['account'], 10)).catch(() => 'failed');
    await vi.advanceTimersByTimeAsync(0);

    let passed = 0;
    for (const [index, at] of askedAfterMs.entries()) {
      await vi.advanceTimersByTimeAsync(at - passed);
      passed = at;
      expect(asked).toHaveLength(times[index] ?? 0);
    }
    await read;
  },
);
