import { describe, expect, test, vi } from 'vitest';

import { installChangelogFixture } from '@/lib/changelog.test-helper';

installChangelogFixture();

const overviewPage = {
  url: '/docs/get-started/overview',
  data: { title: 'Overview', description: 'What OpenKnowledge is.' },
};

vi.doMock('@/lib/source', () => ({
  source: { getPage: () => overviewPage, generateParams: () => [] },
}));

const { generateMetadata } = await import('./[...slug]/page.tsx');
const changelog = await import('./changelog/page.tsx');

describe('docs page markdown alternate link', () => {
  test('a docs page advertises its .md twin at an absolute URL', async () => {
    const meta = await generateMetadata({
      params: Promise.resolve({ slug: ['get-started', 'overview'] }),
    } as never);

    expect(meta.alternates?.types).toMatchObject({
      'text/markdown': 'https://openknowledge.com/docs/get-started/overview.md',
    });
  });

  test('the advertised twin is the URL the markdown rewrite serves', async () => {
    const meta = await generateMetadata({
      params: Promise.resolve({ slug: ['get-started', 'overview'] }),
    } as never);
    const advertised = String(meta.alternates?.types?.['text/markdown']);

    expect(new URL(advertised).pathname).toBe(`${overviewPage.url}.md`);
  });

  test('the changelog advertises both the feed and its Markdown index', () => {
    expect(changelog.metadata.alternates?.types).toMatchObject({
      'application/rss+xml': 'https://openknowledge.com/docs/changelog/rss.xml',
      'text/markdown': 'https://openknowledge.com/docs/changelog.md',
    });
  });

  test.each(['v0.4.0', 'v1.2.3'])('advertises the Markdown alternate for %s', async (tag) => {
    const release = await import('./changelog/[tag]/page');
    const metadata = await release.generateMetadata({
      params: Promise.resolve({ tag }),
      searchParams: Promise.resolve({}),
    });
    const url = `https://openknowledge.com/docs/changelog/${tag}`;
    expect(metadata.alternates).toMatchObject({
      canonical: url,
      types: { 'text/markdown': `${url}.md` },
    });
  });
});
