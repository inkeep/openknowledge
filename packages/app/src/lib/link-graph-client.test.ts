import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  countBacklinks,
  listBacklinks,
  listForwardLinks,
  listTaggedDocuments,
  listTags,
  readLinkGraph,
} from '@/lib/link-graph-client';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';

const BRAIN_ID = 'project-1';

let requests: { method: string; path: string; query: string; body: unknown }[];

function serve(answer: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://local');
      requests.push({
        method: init?.method ?? 'GET',
        path: url.pathname,
        query: url.search,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });
      return Response.json(answer);
    }),
  );
}

beforeEach(() => {
  requests = [];
  setBrowserBrainId(BRAIN_ID);
  vi.stubGlobal('window', { location: new URL('http://local/') });
});

afterEach(() => {
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const DOC_ID = '00000000-0000-4000-8000-0000000000d1';

describe('link graph client', () => {
  test('reads the link graph through the brain API, centred on the document path', async () => {
    serve({
      nodes: [
        {
          key: 'n1',
          kind: 'document',
          target: 'notes/a.md',
          id: DOC_ID,
          path: 'notes/a.md',
          title: 'A',
          anchor: null,
          cluster: 'c',
          category: null,
          tags: ['t'],
          managed: false,
        },
        { key: 'n2', kind: 'missing_document', target: 'notes/gone' },
        { key: 'n3', kind: 'folder', target: 'notes', path: 'notes' },
        { key: 'n4', kind: 'external', url: 'https://example.com', title: 'Example' },
      ],
      links: [
        { from: 'n1', to: 'n2' },
        { from: 'n1', to: 'n4' },
      ],
      truncated: false,
    });
    expect(await readLinkGraph({ path: 'notes/a.md', degrees: 1 })).toEqual({
      nodes: [
        {
          kind: 'doc',
          linkKind: 'document',
          id: 'n1',
          label: 'A',
          documentPath: 'notes/a.md',
          path: 'notes/a.md',
          anchor: null,
          cluster: 'c',
          category: null,
          tags: ['t'],
          managed: false,
        },
        {
          kind: 'doc',
          linkKind: 'missing_document',
          id: 'n2',
          label: 'notes/gone',
          documentPath: 'notes/gone',
          anchor: null,
        },
        {
          kind: 'doc',
          linkKind: 'folder',
          id: 'n3',
          label: 'notes',
          documentPath: 'notes',
          anchor: null,
        },
        { kind: 'external', id: 'n4', label: 'Example', url: 'https://example.com' },
      ],
      links: [
        { source: 'n1', target: 'n2' },
        { source: 'n1', target: 'n4' },
      ],
      truncated: false,
    });
    expect(requests).toEqual([
      {
        method: 'GET',
        path: `/v1/brains/${BRAIN_ID}/links/graph`,
        query: `?${new URLSearchParams({ path: 'notes/a.md', degrees: '1' })}`,
        body: null,
      },
    ]);
  });

  test('asks for the links of a document at its path', async () => {
    serve({ items: [], unindexedDocuments: [], unindexedDocumentCount: 0 });
    await listBacklinks('guide.mdx');
    serve({ items: [] });
    await listForwardLinks('beta.md.md');
    expect(requests.map(({ path, query }) => `${path}${query}`)).toEqual([
      `/v1/brains/${BRAIN_ID}/links/backlinks?path=guide.mdx&limit=100`,
      `/v1/brains/${BRAIN_ID}/links/forward?path=beta.md.md&limit=100`,
    ]);
  });

  test('counts backlinks by path, leaving out what the server left out', async () => {
    serve({ counts: { 'notes/a.md': 3 } });
    const counts = await countBacklinks(['notes/a.md', 'notes/gone.md']);
    expect([...counts]).toEqual([['notes/a.md', 3]]);
    expect(requests).toEqual([
      {
        method: 'QUERY',
        path: `/v1/brains/${BRAIN_ID}/links/backlink-counts`,
        query: '',
        body: { paths: ['notes/a.md', 'notes/gone.md'] },
      },
    ]);
  });

  test('reads every page of the backlinks, passing each nextCursor back', async () => {
    const asked: { cursor: string | null; limit: string | null }[] = [];
    const backlink = (name: string) => ({
      id: `doc_${name.padStart(26, '0')}`,
      path: `${name}.md`,
      title: name,
      anchor: null,
    });
    const unindexed = { unindexedDocuments: [], unindexedDocumentCount: 0 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'http://local');
        const cursor = url.searchParams.get('cursor');
        asked.push({ cursor, limit: url.searchParams.get('limit') });
        return Response.json(
          cursor === null
            ? { items: [backlink('b')], nextCursor: 'after-b', ...unindexed }
            : { items: [backlink('c')], nextCursor: null, ...unindexed },
        );
      }),
    );
    expect(await listBacklinks('a')).toEqual({
      items: [backlink('b'), backlink('c')],
      nextCursor: null,
      ...unindexed,
    });
    expect(asked).toEqual([
      { cursor: null, limit: '100' },
      { cursor: 'after-b', limit: '100' },
    ]);
  });

  test('keeps the assets the first forward-links page carries', async () => {
    const link = (target: string) => ({
      kind: 'missing_document',
      target,
      anchor: null,
    });
    const assets = [
      {
        kind: 'missing',
        target: 'img/gone.png',
        reason: 'no_such_asset',
        references: [{ role: 'image', line: 3, column: 0 }],
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        Response.json(
          new URL(String(input), 'http://local').searchParams.get('cursor') === null
            ? { items: [link('b')], nextCursor: 'after-b', assets }
            : { items: [link('c')], nextCursor: null },
        ),
      ),
    );
    expect(await listForwardLinks('a')).toEqual({
      items: [link('b'), link('c')],
      nextCursor: null,
      assets,
    });
  });

  test.each([
    ['backlinks without items', () => listBacklinks('a'), { backlinks: [] }],
    ['backlink counts without counts', () => countBacklinks(['a']), {}],
    ['forward links without items', () => listForwardLinks('a'), { assets: [] }],
    ['a graph without nodes', () => readLinkGraph(null), { links: [] }],
    ['a graph without links', () => readLinkGraph(null), { nodes: [] }],
    ['tags without items', () => listTags(), { tags: [] }],
    ['tagged documents without items', () => listTaggedDocuments('x'), { nextCursor: null }],
  ])(
    '%s asks the reader to reload the page and reports the answer',
    async (_name, read, answer) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const reported = vi.fn();
      onTestFinished(subscribeUnreadablePublicApiAnswers(reported));
      serve(answer);

      await expect(read()).rejects.toThrow('Reload the page to get the latest version.');
      expect(reported).toHaveBeenCalledTimes(1);
    },
  );
});
