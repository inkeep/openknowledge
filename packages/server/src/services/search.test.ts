import type { SearchSuccess } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { searchAtCurrentPaths } from './search.ts';

type SearchItem = SearchSuccess['items'][number];

const indexed = (path: string, title: string, kind: SearchItem['kind'] = 'document') =>
  ({ kind, id: 'indexed-id', path, title, snippet: null }) as SearchItem;

test.each([
  ['stays', indexed('Plan.md', 'Plan'), 'Plan.md', { path: 'Plan.md', title: 'Plan' }],
  [
    'renamed',
    indexed('Plan.md', 'Plan'),
    'Plan for May.md',
    { path: 'Plan for May.md', title: 'Plan for May' },
  ],
  [
    'renamed under its own heading',
    indexed('Plan.md', 'What we do in May'),
    'May.md',
    { path: 'May.md', title: 'What we do in May' },
  ],
  [
    'moved to a folder',
    indexed('Plan.md', 'Plan'),
    'Teams/Plan.md',
    { path: 'Teams/Plan.md', title: 'Plan' },
  ],
  [
    'a renamed text document',
    indexed('hours.csv', 'hours.csv'),
    'hours-may.csv',
    { path: 'hours-may.csv', title: 'hours-may.csv' },
  ],
  ['gone', indexed('Plan.md', 'Plan'), undefined, undefined],
  ['a folder', indexed('Teams', 'Teams', 'folder'), undefined, { path: 'Teams', title: 'Teams' }],
])('a search row of a page that %s', async (_case, item, path, shown) => {
  const search = searchAtCurrentPaths(
    { buildSearchResponse: async () => ({ items: [item], truncated: false }) },
    { pathForId: () => (path === undefined ? undefined : storedDocumentPath(path)) },
  );
  const answer = await search.buildSearchResponse({
    query: 'plan',
    intent: 'full_text',
    ranking: undefined,
    scopes: undefined,
    limit: undefined,
  });
  expect(answer).toEqual({
    items: shown === undefined ? [] : [{ ...item, ...shown }],
    truncated: false,
  });
});
