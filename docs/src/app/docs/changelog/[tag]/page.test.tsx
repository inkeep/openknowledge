import { FrameworkProvider } from 'fumadocs-core/framework';
import { TreeContextProvider } from 'fumadocs-ui/contexts/tree';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { installChangelogFixture } from '@/lib/changelog.test-helper';

installChangelogFixture();
const DOCS_PAGE = { slug: ['get-started', 'overview'] };
vi.doMock('@/lib/source', () => ({
  source: { generateParams: () => [DOCS_PAGE], getPage: () => undefined },
}));
const { default: ReleasePage, generateMetadata } = await import('./page');
const { metadata: listMetadata } = await import('../page');
const { generateStaticParams, GET } = await import('@/app/og/docs/[...slug]/route');

afterEach(() => vi.unstubAllEnvs());

test('release notes follow the version heading without skipping a level', async () => {
  const tag = 'v1.2.3';
  const page = await ReleasePage({
    params: Promise.resolve({ tag }),
    searchParams: Promise.resolve({}),
  });
  const html = renderToStaticMarkup(
    <FrameworkProvider
      usePathname={() => `/docs/changelog/${tag}`}
      useParams={() => ({ tag })}
      useRouter={() => ({ push: vi.fn(), refresh: vi.fn() })}
    >
      <TreeContextProvider tree={{ name: 'Docs', children: [] }}>{page}</TreeContextProvider>
    </FrameworkProvider>,
  );
  const article = /<article\b[^>]*>(.*?)<\/article>/s.exec(html);
  expect.assert(article);
  expect(article[1]).toMatch(/<h[23]\b[^>]*>Patch Changes<\/h[23]>/);
  const headings = [...article[1].matchAll(/<h([1-6])\b/g)].map((match) => Number(match[1]));
  expect(headings.slice(0, 2)).toEqual([1, 2]);
});

async function pictureOf(...slug: string[]) {
  const picture = await GET(new Request('https://openknowledge.ai'), {
    params: Promise.resolve({ slug }),
  });
  expect(picture.headers.get('content-type')).toBe('image/png');
  return Buffer.from(await picture.arrayBuffer()).toString('latin1');
}

test.each([
  {
    page: 'a release',
    slug: ['changelog', 'v1.2.3'],
    title: 'v1.2.3 · OpenKnowledge Changelog',
    description: 'Release notes for OpenKnowledge v1.2.3, published Aug 2, 2026.',
    read: () =>
      generateMetadata({
        params: Promise.resolve({ tag: 'v1.2.3' }),
        searchParams: Promise.resolve({}),
      }),
  },
  {
    page: 'the list of releases',
    slug: ['changelog'],
    title: 'Changelog · OpenKnowledge',
    description: 'Release notes for OpenKnowledge v1 and later.',
    read: () => listMetadata,
  },
])('a link to $page is shared with its own words and picture', async (shared) => {
  vi.stubEnv('VERCEL', '1');
  const { openGraph, twitter } = await shared.read();
  const { title, description, slug } = shared;
  const card = { title, description, images: [`/og/docs/${slug.join('/')}`] };

  expect(openGraph).toMatchObject(card);
  expect(twitter).toMatchObject({ card: 'summary_large_image', ...card });
  expect(await generateStaticParams()).toContainEqual({ slug });
  expect((await pictureOf(...slug)).slice(1, 4)).toBe('PNG');
});

test('a CI build off Vercel, which publishes nothing, draws the docs pages’ pictures and no release’s', async () => {
  vi.stubEnv('CI', 'true');
  vi.stubEnv('VERCEL', undefined);
  expect(await generateStaticParams()).toEqual([DOCS_PAGE, { slug: ['changelog'] }]);
});

test('the picture of a release differs from that of the list', async () => {
  expect(await pictureOf('changelog', 'v1.2.3')).not.toBe(await pictureOf('changelog'));
});
