import { FrameworkProvider } from 'fumadocs-core/framework';
import { TreeContextProvider } from 'fumadocs-ui/contexts/tree';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { installChangelogFixture } from '@/lib/changelog.test-helper';

installChangelogFixture();
const { default: ReleasePage } = await import('./page');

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
