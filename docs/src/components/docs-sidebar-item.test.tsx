import { FrameworkProvider } from 'fumadocs-core/framework';
import { Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, expect, test, vi } from 'vitest';

vi.doMock('docs-collection', () => ({
  docs: {
    toFumadocsSource: () => ({
      files: [
        {
          type: 'page',
          path: 'workflows/entity-vault.mdx',
          slugs: ['workflows', 'entity-vault'],
          data: {
            title: 'Entity vault (GBrain-compatible) workflow',
            sidebarTitle: 'Entity vault (GBrain)',
            icon: 'LuBoxes',
          },
        },
        {
          type: 'page',
          path: 'workflows/plain-notes.mdx',
          slugs: ['workflows', 'plain-notes'],
          data: { title: 'Plain notes' },
        },
        {
          type: 'meta',
          path: 'workflows/meta.json',
          data: {
            title: 'Workflows',
            pages: [
              'entity-vault',
              'plain-notes',
              'external:[LuCodeXml][API](https://api.example.com/docs)',
            ],
          },
        },
      ],
    }),
  },
}));

vi.doMock('../lib/github-stars', () => ({
  getDocsBuildGitHubStars: async () => ({ stars: 0 }),
}));

vi.doMock('fumadocs-ui/provider/next', () => ({ RootProvider: Fragment }));

vi.doMock('next/font/google', () => ({
  Inter: () => ({ style: { fontFamily: 'Inter' } }),
  JetBrains_Mono: () => ({ style: { fontFamily: 'JetBrains Mono' } }),
}));

const { default: Layout } = await import('../app/docs/layout.tsx');

let docsPage: string;

beforeAll(async () => {
  docsPage = renderToStaticMarkup(
    <FrameworkProvider
      usePathname={() => '/docs/workflows/entity-vault/'}
      useParams={() => ({})}
      useRouter={() => ({ push() {}, refresh() {} })}
    >
      {await Layout({ children: null, params: Promise.resolve({}) })}
    </FrameworkProvider>,
  );
});

function sidebarRow(href: string) {
  const [, attributes, content] =
    docsPage.match(new RegExp(`<a\\b([^>]*\\bhref="${href}"[^>]*)>(.*?)</a>`)) ?? [];
  expect.assert(content);
  return {
    attributes,
    text: content.replace(/<[^>]+>/g, ''),
    icons: content.match(/<svg\b/g)?.length ?? 0,
  };
}

test('the page being read shows its short title and icon, marked as the current page', () => {
  const row = sidebarRow('/docs/workflows/entity-vault');

  expect(row.text).toBe('Entity vault (GBrain)');
  expect(row.icons).toBe(1);
  expect(row.attributes).toContain('aria-current="page"');
});

test('a page with no short title or icon shows its title alone', () => {
  const row = sidebarRow('/docs/workflows/plain-notes');

  expect(row).toMatchObject({ text: 'Plain notes', icons: 0 });
  expect(row.attributes).not.toContain('aria-current');
});

test('a link out of the docs shows and says that it opens in a new tab', () => {
  const row = sidebarRow('https://api.example.com/docs');

  expect(row).toMatchObject({ text: 'API (opens in a new tab)', icons: 2 });
  expect(row.attributes).toContain('target="_blank"');
});
