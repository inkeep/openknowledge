import { cleanup, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import type { GraphData } from 'react-force-graph-2d';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('react-force-graph-2d', () => ({
  default: function Graph({ graphData }: { graphData: GraphData }) {
    useLayoutEffect(() => {
      drawn.push(graphData.nodes.length);
    });
    return <p>{`${graphData.nodes.length} nodes`}</p>;
  },
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes', 'elsewhere', 'third']) }),
}));
const { GraphView } = await import('@/components/GraphView');

const node = (key: string, n: number) => ({
  key,
  kind: 'document',
  target: `${key}.md`,
  id: `00000000-0000-4000-8000-0000000000c${n}`,
  path: `${key}.md`,
  title: key,
  anchor: null,
  cluster: null,
  category: null,
  tags: [],
  managed: false,
});
let drawn: number[];
beforeEach(() => {
  drawn = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (brainApiRoute(input) !== 'links/graph') return new Response(null, { status: 404 });
      return brainApiQuery(input).get('path') === null
        ? Response.json({
            nodes: [node('notes', 1), node('elsewhere', 2), node('third', 3)],
            links: [{ from: 'notes', to: 'elsewhere' }],
            truncated: false,
          })
        : Response.json({
            nodes: [node('notes', 1), node('elsewhere', 2)],
            links: [{ from: 'notes', to: 'elsewhere' }],
            truncated: false,
          });
    }),
  );
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('the small graph of a page not yet in the list never draws the whole graph', async () => {
  const stats: [number, number, boolean][] = [];
  const view = (activePath: string, isExpanded: boolean) => (
    <GraphView
      activePath={activePath}
      isExpanded={isExpanded}
      palette={fallbackGraphPalette('light')}
      onStatsChange={(nodes, links, loading) => stats.push([nodes, links, loading])}
    />
  );
  const { getByText, rerender } = renderWithI18n(view('notes', true));
  await waitFor(() => expect(stats.at(-1)).toEqual([3, 1, false]));
  expect(drawn.at(-1)).toBe(3);
  rerender(view('notes', false));
  await waitFor(() => expect(stats.at(-1)).toEqual([2, 1, false]));
  expect(drawn.at(-1)).toBe(2);

  stats.length = 0;
  drawn.length = 0;
  rerender(view('just-created', false));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(stats.at(-1)).toEqual([2, 1, true]);
  expect(getByText('2 nodes')).toBeVisible();
  expect(stats.map(([nodes]) => nodes)).not.toContain(3);
  expect(drawn.filter((nodes) => nodes !== 2)).toEqual([]);
});
