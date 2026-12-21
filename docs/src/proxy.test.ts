import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { proxy } from './proxy.ts';

const readPolicy = vi.hoisted(() => vi.fn(() => '{}'));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
      typeof args[0] === 'string' && args[0].endsWith('static-script-policy.generated.json')
        ? readPolicy()
        : fs.readFileSync(...args),
  };
});

beforeEach(() => {
  vi.stubEnv('VERCEL', undefined);
  vi.stubEnv('OK_PUBLIC_CSP_MODE', undefined);
  vi.stubEnv('OK_PUBLIC_CONNECT_CSP_MODE', undefined);
});

afterEach(() => vi.unstubAllEnvs());

function run(host: string, pathAndQuery: string) {
  const req = new NextRequest(`https://${host}${pathAndQuery}`, { headers: { host } });
  return proxy(req);
}

const APEX = 'openknowledge.com';
const WWW = 'www.openknowledge.com';
const LEGACY_HOSTS = ['openknowledge.ai', 'www.openknowledge.ai'];
const AASA = '/.well-known/apple-app-site-association';

describe.each(LEGACY_HOSTS)('%s', (host) => {
  test.each([
    ['GET', '/docs/get-started/overview?ref=one%20two&ref=three'],
    ['HEAD', '/docs/get-started/quickstart'],
    ['GET', '/docs'],
    ['GET', '/docs/overview.md'],
    ['GET', '/docs/overview.mdx'],
    ['GET', '/docs/overview.html.md'],
    ['GET', '/docs/overview?_rsc=ordinary'],
    ['GET', '/d/abc123'],
    ['GET', '/d/notice.webmanifest'],
    ['GET', '/updates-guide'],
    ['GET', '/download/beta-notes'],
    ['GET', '/api-docs'],
  ])('redirects %s %s directly to the canonical host', (method, path) => {
    const res = proxy(new NextRequest(`https://${host}${path}`, { method }));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`https://openknowledge.com${path}`);
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
  });

  test('moves the page before negotiating Markdown', () => {
    const res = proxy(
      new NextRequest(`https://${host}/docs/overview`, { headers: { accept: 'text/markdown' } }),
    );
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://openknowledge.com/docs/overview');
    expect(res.headers.get('x-middleware-rewrite')).toBeNull();
  });

  test.each([
    ['GET', '/docs/overview'],
    ['GET', '/docs/overview?_rsc=next'],
    ['GET', '/continue?port=12345&nonce=abc'],
    ['HEAD', '/continue/'],
  ])('keeps Flight %s %s on its original host', (method, path) => {
    const res = proxy(new NextRequest(`https://${host}${path}`, { method, headers: { rsc: '1' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(res.headers.get('location')).toBeNull();
  });

  test.each([
    ['POST', '/docs/overview'],
    ['OPTIONS', '/docs/overview'],
    ['POST', '/continue?port=12345&nonce=abc'],
    ['OPTIONS', '/continue/'],
    ['HEAD', '/updates/stable/latest.yml'],
  ])('passes through %s %s', (method, path) => {
    const res = proxy(new NextRequest(`https://${host}${path}`, { method }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(res.headers.get('location')).toBeNull();
  });

  test.each([
    AASA,
    '/.well-known/assetlinks.json',
    '/updates',
    '/updates/stable/latest.yml',
    '/updates/v1-guide',
    '/updates/v1-notes',
    '/download/stable',
    '/download/stable/',
    '/download/beta',
    '/download/beta/',
    '/download/cloud',
    '/download/cloud/',
    '/api',
    '/api/bug-report',
    '/llms.txt',
    '/llms-full.txt',
    '/llms.mdx',
    '/llms.mdx/get-started/overview',
    '/docs/changelog/rss.xml',
    '/robots.txt',
    '/sitemap.xml',
    '/manifest.webmanifest',
    '/ok-logo.png',
    '/opengraph-image',
    '/_next/image',
    '/_vercel/insights',
    '/ingest/decide',
    '/og/docs/overview',
    '/html-preview/example',
    ...'xml txt json svg png jpg jpeg gif webp avif ico pdf woff woff2 css js mjs map mp4 webm'
      .split(' ')
      .map((ext) => `/assets/example.${ext}`),
  ])('keeps %s on its original host', (path) => {
    const res = run(host, path);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(res.headers.get('location')).toBeNull();
  });
});

test.each([
  [
    'OpenKnowledge.AI',
    '/docs/get-started/overview',
    307,
    'https://openknowledge.com/docs/get-started/overview',
  ],
  ['WWW.OpenKnowledge.ai', '/continue', 307, 'https://openknowledge.com/continue'],
  [
    'WWW.OpenKnowledge.COM',
    '/docs/get-started/overview',
    308,
    'https://openknowledge.com/docs/get-started/overview',
  ],
])('treats the %s Host header case-insensitively', (host, path, status, location) => {
  const res = run(host, path);
  expect(res.status).toBe(status);
  expect(res.headers.get('location')).toBe(location);
});

describe('v0 Desktop return', () => {
  const preview = 'open-knowledge-git-feat.vercel.app';
  const query = '?port=12345&nonce=abc';

  test.each([
    ['GET', APEX, `/continue${query}`, APEX],
    ['GET', WWW, `/continue${query}`, APEX],
    ['GET', preview, `/continue${query}`, preview],
    ['HEAD', APEX, `/continue${query}`, APEX],
    ['GET', APEX, '/continue/', APEX],
    ['GET', WWW, `/continue/${query}`, APEX],
    ...LEGACY_HOSTS.flatMap((host) => [
      ['GET', host, '/continue', APEX],
      ['GET', host, '/continue/', APEX],
      ['GET', host, `/continue${query}`, APEX],
      ['HEAD', host, `/continue/${query}`, APEX],
    ]),
  ])('cleans %s https://%s%s in one hop', (method, host, path, destination) => {
    const res = proxy(new NextRequest(`https://${host}${path}`, { method, headers: { host } }));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`https://${destination}/continue`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  test.each([
    new NextRequest(`https://${APEX}/continue`),
    new NextRequest(`https://${APEX}/continue?_rsc=next`, { headers: { rsc: '1' } }),
    new NextRequest(`https://${APEX}/continue${query}`, { method: 'POST' }),
    new NextRequest(`https://${APEX}/docs/overview${query}`),
  ])('passes through $method $url', (request) => {
    const res = proxy(request);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(res.headers.get('location')).toBeNull();
  });
});

describe('proxy: www.openknowledge.com canonicalization', () => {
  test('www + AASA passes through (no redirect) so Apple gets a direct 200', () => {
    const res = run(WWW, AASA);
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('the whole /.well-known/* prefix is excluded on www, not just AASA', () => {
    const res = run(WWW, '/.well-known/assetlinks.json');
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('www + a normal page redirects 308 to apex', () => {
    const res = run(WWW, '/docs/get-started/quickstart');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`https://${APEX}/docs/get-started/quickstart`);
  });

  test('www + root redirects 308 to apex root', () => {
    const res = run(WWW, '/');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`https://${APEX}/`);
  });

  test('www redirect preserves the query string', () => {
    const res = run(WWW, '/docs/get-started/quickstart?ref=slack');
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(
      `https://${APEX}/docs/get-started/quickstart?ref=slack`,
    );
  });

  test('apex + a normal page is untouched (no redirect)', () => {
    const res = run(APEX, '/docs/get-started/quickstart');
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test('apex + AASA is untouched (the working host stays working)', () => {
    const res = run(APEX, AASA);
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test.each(['open-knowledge-git-feat.vercel.app', 'localhost:3000'])('%s stays local', (host) => {
    const res = run(host, '/docs');
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  test.each([
    new NextRequest(`https://${WWW}/api/search`, { method: 'POST' }),
    new NextRequest(`https://${WWW}/docs/overview`, { headers: { rsc: '1' } }),
    new NextRequest(`https://${WWW}/continue`),
  ])('canonicalizes $method $url', (request) => {
    const page = proxy(request);
    expect(page.status).toBe(308);
    expect(page.headers.get('location')).toBe(`https://${APEX}${request.nextUrl.pathname}`);
  });
});

function negotiate(pathAndQuery: string, accept?: string) {
  const headers: Record<string, string> = { host: APEX };
  if (accept !== undefined) headers.accept = accept;
  const res = proxy(new NextRequest(`https://${APEX}${pathAndQuery}`, { headers }));
  const rewrite = res.headers.get('x-middleware-rewrite');
  return {
    status: res.status,
    location: res.headers.get('location'),
    rewrittenTo: rewrite ? new URL(rewrite).pathname : null,
  };
}

const MARKDOWN = 'text/markdown';
const BROWSER_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';

describe('Markdown discovery', () => {
  const path = '/docs/get-started/overview';
  const links = [
    `<https://openknowledge.com${path}.md>; rel="alternate"; type="text/markdown"`,
    '<https://openknowledge.com/llms.txt>; rel="describedby"; type="text/markdown"',
  ].join(', ');
  const hash = "'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='";
  const discovery = { id: 'current', paths: [path] };

  async function withManifest(inventory: unknown) {
    vi.resetModules();
    vi.stubEnv('VERCEL', '1');
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'current');
    readPolicy.mockReturnValueOnce(
      JSON.stringify({
        assets: ['/_next/static/'],
        routes: { [path]: [hash], '/docs/html-only': [hash] },
        deploymentHosts: ['docs.vercel.app'],
        mode: 'enforce',
        discovery: inventory,
      }),
    );
    return (await import('./proxy.ts')).proxy;
  }

  afterEach(() => {
    readPolicy.mockReset();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  test.for(['GET', 'HEAD'])(
    'appends verified discovery links to %s without changing HTML Vary',
    async (method) => {
      const handle = await withManifest(discovery);
      const preload = '</style.css>; rel=preload; as=style';
      const response = NextResponse.next({ headers: { Link: preload } });
      vi.spyOn(NextResponse, 'next').mockReturnValueOnce(response);
      const result = handle(
        new NextRequest(`https://${APEX}${path}?ref=docs`, { method, headers: { host: APEX } }),
      );
      expect(result.headers.get('link')).toBe(`${preload}, ${links}`);
      expect(result.headers.get('vary')).toBeNull();
      expect(result.headers.get('content-security-policy')).toContain(hash);
    },
  );

  test.each([
    ['stale', { ...discovery, id: 'previous' }],
    ['missing', undefined],
    ['malformed', { ...discovery, paths: [path, null] }],
  ])('keeps script enforcement with %s discovery data', async (_, inventory) => {
    const request = new NextRequest(`https://${APEX}${path}`, { headers: { host: APEX } });
    const current = (await withManifest(discovery))(request).headers;
    expect(current.get('link')).toBe(links);
    expect(current.get('content-security-policy')).toContain(hash);
    const result = (await withManifest(inventory))(request).headers;
    expect(result.get('link')).toBeNull();
    for (const field of ['content-security-policy', 'content-security-policy-report-only']) {
      expect(result.get(field)).toBe(current.get(field));
    }
  });

  test.each([
    ['on Vercel', {}],
    ['under next start', { VERCEL: undefined, NEXT_DEPLOYMENT_ID: 'current' }],
  ])('reports a discovery inventory built for another deployment once %s', async (_, env) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const request = new NextRequest(`https://${APEX}${path}`, { headers: { host: APEX } });
    const serve = async (inventory: unknown) => {
      const handle = await withManifest(inventory);
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      return handle;
    };
    const matching = await serve(discovery);
    expect(matching(request).headers.get('link')).toBe(links);
    expect(error).not.toHaveBeenCalled();
    const stale = await serve({ ...discovery, id: 'previous' });
    expect(stale(request).headers.get('link')).toBeNull();
    expect(stale(request).headers.get('link')).toBeNull();
    expect(error).toHaveBeenCalledOnce();
  });

  test('requires a runtime deployment ID even when the manifest is valid', async () => {
    const handle = await withManifest(discovery);
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', undefined);
    const result = handle(new NextRequest(`https://${APEX}${path}`, { headers: { host: APEX } }));
    expect(result.headers.get('link')).toBeNull();
    expect(result.headers.get('content-security-policy')).toContain(hash);
  });

  test('only advertises the exact canonical HTML document', async () => {
    const handle = await withManifest(discovery);
    const url = `https://${APEX}${path}`;
    const headers = { host: APEX };
    expect(handle(new NextRequest(url, { headers })).headers.get('link')).toBe(links);
    for (const request of [
      new NextRequest(url, { method: 'POST' }),
      new NextRequest(url, { headers: { rsc: '1' } }),
      new NextRequest(url, { headers: { accept: MARKDOWN } }),
      new NextRequest(url, { headers: { host: 'docs.vercel.app' } }),
      new NextRequest(url, { headers: { host: WWW } }),
      new NextRequest(`${url}/`, { headers }),
      new NextRequest(`${url}.md`),
      new NextRequest(`https://${APEX}/docs/html-only`, { headers }),
      new NextRequest(`https://${APEX}/docs/nonexistent`),
      new NextRequest(`https://${APEX}/docs/get-started/install`),
      new NextRequest(`https://${APEX}/docs/changelog/rss.xml`),
      new NextRequest(`https://${APEX}/llms.mdx/get-started/overview`),
    ]) {
      expect(handle(request).headers.get('link'), request.url).toBeNull();
    }
  });
});

describe('public HTML policy', () => {
  function policy(path: string, headers?: HeadersInit) {
    return proxy(new NextRequest(`https://${APEX}${path}`, { headers })).headers.get(
      'content-security-policy',
    );
  }

  test.each([
    '/docs/get-started/quickstart',
    '/docs/changelog/v0.4.0',
    '/continue',
    '/continue/done',
    '/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9hY21lL2hhbmRib29rL2Jsb2IvbWFpbi9SRUFETUUubWQ',
    '/d/notice.webmanifest',
    '/unknown-path',
  ])('protects %s', (path) => {
    expect(policy(path, { accept: BROWSER_ACCEPT })).toBe(
      "base-uri 'none'; object-src 'none'; script-src-attr 'none'; frame-ancestors 'none'",
    );
  });

  test('does not change the negotiated Markdown or Next data', () => {
    expect(policy('/docs/overview', { accept: MARKDOWN })).toBeNull();
    expect(policy('/docs/overview?_rsc=next', { rsc: '1' })).toBeNull();
  });

  test.each([
    '/docs/changelog/rss.xml',
    '/docs/overview.md',
    '/api/search',
    '/download/stable',
    '/html-preview/example',
    '/ingest/decide',
    '/llms.mdx/overview',
    '/og/docs/overview',
    '/updates/stable/example.yml',
    '/updates/v1-guide',
    '/updates/v1-notes',
    '/images/overview.png',
    '/manifest.webmanifest',
  ])('does not change %s', (path) => expect(policy(path)).toBeNull());
});

test('reports only for public HTML, preserving the two browser search destinations', () => {
  const header = 'content-security-policy-report-only';
  expect(
    proxy(new NextRequest(`https://${APEX}/docs/get-started/quickstart`)).headers.get(header),
  ).toBe("connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com");
  expect(run(APEX, '/continue').headers.get(header)).toBe(
    "connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
  );
  expect(proxy(new NextRequest(`https://${APEX}/d/abc123`)).headers.get(header)).toBe(
    "connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
  );
  expect(proxy(new NextRequest(`https://${APEX}/api/search`)).headers.get(header)).toBeNull();
});

test('can enforce connections on an ordinary document without a script manifest entry', () => {
  vi.stubEnv('OK_PUBLIC_CONNECT_CSP_MODE', 'enforce');
  const page = run(APEX, '/unknown-path');
  expect(page.headers.get('content-security-policy')).toBe(
    "base-uri 'none'; object-src 'none'; script-src-attr 'none'; frame-ancestors 'none'; connect-src 'self' https://api.inkeep.com https://api.io.inkeep.com",
  );
  expect(page.headers.get('content-security-policy-report-only')).toBeNull();
});

describe('proxy: Accept negotiation', () => {
  test('a docs page requested as Markdown serves its Markdown rendition', () => {
    expect(negotiate('/docs/get-started/quickstart', MARKDOWN).rewrittenTo).toBe(
      '/llms.mdx/get-started/quickstart',
    );
  });

  test.each(['changelog', 'changelog/', 'changelog/v0.4.0', 'changelog/v1.2.3/'])(
    'negotiates /docs/%s with the query intact and leaves HTML alone',
    (slug) => {
      const url = `https://${APEX}/docs/${slug}?ref=agent`;
      const res = proxy(new NextRequest(url, { headers: { accept: MARKDOWN } }));
      expect(res.headers.get('x-middleware-rewrite')).toBe(
        `https://${APEX}/llms.mdx/${slug.replace(/\/$/, '')}?ref=agent`,
      );
      expect(negotiate(`/docs/${slug}`, BROWSER_ACCEPT).rewrittenTo).toBeNull();
    },
  );

  test('a one-segment slug resolves too', () => {
    expect(negotiate('/docs/overview', MARKDOWN).rewrittenTo).toBe('/llms.mdx/overview');
  });

  test('a trailing slash still resolves', () => {
    expect(negotiate('/docs/overview/', MARKDOWN).rewrittenTo).toBe('/llms.mdx/overview');
  });

  test('the query string survives the rewrite', () => {
    const res = negotiate('/docs/overview?ref=agent', MARKDOWN);
    expect(res.rewrittenTo).toBe('/llms.mdx/overview');
  });

  test('a browser gets the page untouched', () => {
    const res = negotiate('/docs/get-started/quickstart', BROWSER_ACCEPT);
    expect(res.rewrittenTo).toBeNull();
    expect(res.status).toBe(200);
  });

  test('a request with no Accept gets the page', () => {
    expect(negotiate('/docs/overview').rewrittenTo).toBeNull();
  });

  test('negotiation rewrites rather than redirecting, so the URL stays shareable', () => {
    const res = negotiate('/docs/overview', MARKDOWN);
    expect(res.location).toBeNull();
    expect(res.status).toBe(200);
  });

  test.each([
    ['the docs index, which only redirects', '/docs'],
    ['the changelog feed', '/docs/changelog/rss.xml'],
    ['the changelog feed with a trailing slash', '/docs/changelog/rss.xml/'],
  ])('%s is never negotiated', (_label, path) => {
    expect(negotiate(path, MARKDOWN).rewrittenTo).toBeNull();
  });

  test.each(['/docs/overview.md', '/docs/overview.html.md', '/docs/overview.mdx'])(
    '%s is left to the rewrite rules rather than negotiated again',
    (path) => {
      expect(negotiate(path, MARKDOWN).rewrittenTo).toBeNull();
    },
  );

  test('host canonicalization wins over negotiation', () => {
    const res = proxy(
      new NextRequest(`https://${WWW}/docs/overview`, { headers: { host: WWW, accept: MARKDOWN } }),
    );
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe(`https://${APEX}/docs/overview`);
  });

  test('the page a browser falls through to carries no Vary from the proxy', () => {
    const res = proxy(
      new NextRequest(`https://${APEX}/docs/overview`, {
        headers: { host: APEX, accept: BROWSER_ACCEPT },
      }),
    );
    expect(res.headers.get('x-middleware-rewrite')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
  });
});
