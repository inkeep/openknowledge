import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { describe, expect, test, vi } from 'vitest';
import { installChangelogFixture } from '@/lib/changelog.test-helper';

const overviewPage = {
  url: '/docs/get-started/overview',
  data: {
    title: 'Overview',
    description: 'What OpenKnowledge is.',
    getText: async () => '<Callout type="info">\n\nEarly days.\n\n</Callout>\n',
  },
};

vi.doMock('@/lib/source', () => ({
  source: {
    getPage: (slug: string[]) =>
      slug.join('/') === 'get-started/overview' ? overviewPage : undefined,
    generateParams: () => [{ slug: ['get-started', 'overview'] }],
  },
}));

installChangelogFixture();

const { GET, generateStaticParams } = await import('./route.ts');

function props(slug: string[]) {
  return { params: Promise.resolve({ slug }) };
}

function get(slug: string[]) {
  return GET(new Request(`https://openknowledge.com/docs/${slug.join('/')}.md`), {
    ...props(slug),
  });
}

describe('GET /docs/<slug>.md (markdown route handler)', () => {
  test('serves text/markdown with the page rendered by getLLMText', async () => {
    const res = await get(['get-started', 'overview']);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');

    const body = await res.text();
    expect(body).toContain('# Overview (https://openknowledge.com/docs/get-started/overview)');
    expect(body).toContain('> Early days.');
    expect(body).not.toContain('<Callout');
  });

  test('points at the human page with a canonical Link header', async () => {
    const res = await get(['get-started', 'overview']);
    expect(res.headers.get('link')).toBe(
      '<https://openknowledge.com/docs/get-started/overview>; rel="canonical"',
    );
  });

  test('is edge-cacheable', async () => {
    const res = await get(['get-started', 'overview']);
    expect(res.headers.get('cache-control')).toMatch(/\bs-maxage=\d+/);
  });

  test('answers an unknown page with a hard 404 whose body is markdown', async () => {
    const res = await get(['nope']);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');

    const body = await res.text();
    expect(body).toContain('# 404 Not Found');
    expect(body).toContain('https://openknowledge.com/llms.txt');
  });

  test('the 404 body is not mistakable for a real page rendition', async () => {
    const [missing, real] = await Promise.all([
      get(['nope']).then((r) => r.text()),
      get(['get-started', 'overview']).then((r) => r.text()),
    ]);
    expect(missing).not.toBe(real);
  });

  test('serves a frozen release as Markdown at its canonical tag URL', async () => {
    const res = await get(['changelog', 'v0.4.0']);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body.split('\n')[0]).toBe('# v0.4.0 (https://openknowledge.com/docs/changelog/v0.4.0)');
    expect(body).toContain('- Frozen notes.');
    expect(body).toContain('https://github.com/inkeep/openknowledge/releases/tag/v0.4.0');
    expect(body).not.toContain('Released');
  });

  test('lists only current releases with the same dated notes as the tag page', async () => {
    const index = await (await get(['changelog'])).text();
    const detail = await (await get(['changelog', 'v1.2.3'])).text();
    expect(index.split('\n')[0]).toBe('# Changelog (https://openknowledge.com/docs/changelog)');
    expect(index).toContain('## [v1.2.3](https://openknowledge.com/docs/changelog/v1.2.3)');
    expect(index).not.toContain('Frozen notes.');
    for (const body of [index, detail]) {
      expect(body).toContain('Released Aug 2, 2026.');
      expect(body).toContain('- 123abcd: Marked notes.');
      expect(body).not.toMatch(/Downloads|ok-notes-source/);
    }
  });

  test.each(['some-page', 'rss.xml', 'v1.2.3/extra', 'v1.2.3-beta.1', 'index'])(
    'changelog/%s has no Markdown page',
    async (path) => {
      const res = await get(['changelog', ...path.split('/')]);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(res.headers.has('link')).toBe(false);
      expect(await res.text()).toContain('# 404 Not Found');
    },
  );

  test.for(['new release', 'rate limit'])(
    'a production fallback stays a Markdown 404 without consulting GitHub after a %s',
    async (scenario, { onTestFinished }) => {
      vi.resetModules();
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('NEXT_PHASE', undefined);
      vi.stubEnv('VERCEL_ENV', 'production');
      onTestFinished(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        vi.resetModules();
      });
      const fetchFeed = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        scenario === 'rate limit'
          ? new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
          : Response.json([
              {
                tag_name: 'v999.0.0',
                body: 'New notes.\n<!-- ok-notes-source: stable-tag-tree -->',
              },
            ]),
      );
      const cold = await import('./route.ts');
      const res = await cold.GET(
        new Request('https://openknowledge.com/docs/changelog/v999.0.0.md'),
        props(['changelog', 'v999.0.0']),
      );
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(res.headers.has('link')).toBe(false);
      expect(await res.text()).toContain('# 404 Not Found');
      expect(fetchFeed).not.toHaveBeenCalled();
    },
  );

  test('a production build serves each published tag with its notes and canonical link', async ({
    onTestFinished,
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'changelog-route-'));
    mkdirSync(join(dir, 'docs/.next'), { recursive: true });
    vi.resetModules();
    vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'docs'));
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PHASE', PHASE_PRODUCTION_BUILD);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      vi.resetModules();
      rmSync(dir, { recursive: true });
    });
    const built = await import('./route.ts');
    const res = await built.GET(
      new Request('https://openknowledge.com/docs/changelog/v1.2.3.md'),
      props(['changelog', 'v1.2.3']),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('link')).toBe(
      '<https://openknowledge.com/docs/changelog/v1.2.3>; rel="canonical"',
    );
    expect(await res.text()).toContain('- 123abcd: Marked notes.');
  });

  test('local development generates docs paths without reading releases', async ({
    onTestFinished,
  }) => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'development');
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      vi.resetModules();
    });
    const fetchFeed = vi.spyOn(globalThis, 'fetch');
    const dev = await import('./route.ts');
    const params = await dev.generateStaticParams();
    expect(params.map(({ slug }) => slug.join('/')).sort()).toEqual([
      'get-started/overview',
      'index',
    ]);
    expect(fetchFeed).not.toHaveBeenCalled();
  });

  test('generates the docs, index alias, timeline and all stable tag paths once', async () => {
    const params = await generateStaticParams();
    expect(params.map(({ slug }) => slug.join('/')).sort()).toEqual([
      'changelog',
      'changelog/v0.3.0',
      'changelog/v0.4.0',
      'changelog/v1.2.3',
      'get-started/overview',
      'index',
    ]);
    expect(params.length).toBeGreaterThan(0);
    for (const entry of params) {
      expect(Array.isArray(entry.slug)).toBe(true);
    }
  });
});
