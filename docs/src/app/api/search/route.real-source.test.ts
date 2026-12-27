import { expect, test } from 'vitest';
import { GET } from './route';

test('search returns the original table row from an included snippet on both pages', async () => {
  const response = await GET(new Request('https://example.com/api/search?query=Take+upstream'));
  expect(response.status).toBe(200);
  const results: unknown = await response.json();
  for (const page of ['team-updates', 'find-and-install']) {
    expect(results).toContainEqual(
      expect.objectContaining({
        url: expect.stringContaining(`/docs/features/skills/${page}`),
        content: expect.stringMatching(
          /The source changed since the skill was installed\..*Take upstream/,
        ),
      }),
    );
  }
});

async function search(query: string): Promise<unknown> {
  const response = await GET(
    new Request(`https://example.com/api/search?${new URLSearchParams({ query })}`),
  );
  expect(response.status).toBe(200);
  return response.json();
}

test('overlapping searches each rank their own matching guide first', async () => {
  const queries: [string, string][] = [
    ['how do I share a page', '/docs/teams/share-a-page'],
    ['sync', '/docs/app/folder-sync'],
    ['Desktop app', '/docs/get-started/desktop-app'],
    ['Editor', '/docs/features/editor'],
  ];
  const results = await Promise.all(queries.map(([query]) => search(query)));
  for (const [index, [query, url]] of queries.entries()) {
    expect
      .soft(results[index], query)
      .toHaveProperty('0', expect.objectContaining({ type: 'page', url }));
  }
});

test('empty and unmatched queries return no rows', async () => {
  expect(await search('')).toEqual([]);
  expect(await search('zzqvnomatchzz')).toEqual([]);
});
