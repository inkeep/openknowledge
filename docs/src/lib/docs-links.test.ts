import { expect, test } from 'vitest';
import { brokenLinks } from '../../scripts/docs-links';

const TABS_PAGE = `<Tabs
  groupId="exec-write"
  items={['OpenKnowledge · exec', 'raw shell · cat >>']}
>
</Tabs>`;

test('a link can open a tab whose label holds >, and a link to a missing tab is reported', async () => {
  const links = [
    'exec-write-openknowledge-exec',
    'exec-write-raw-shell-cat',
    'exec-write-missing',
  ].map((hash) => `[Tab](/docs/reference/search#${hash})`);
  const broken = await brokenLinks(
    [
      { path: 'content/reference/search.mdx', content: TABS_PAGE },
      { path: 'content/guide.mdx', content: links.join('\n\n') },
    ],
    'content',
  );

  expect(broken.flatMap(({ errors }) => errors.map(({ url }) => url))).toEqual([
    '/docs/reference/search#exec-write-missing',
  ]);
});
