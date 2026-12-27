import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

const SHARE_PATH = '/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9hY21lL2hhbmRib29rL2Jsb2IvbWFpbi9SRUFETUUubWQ';
const ISOLATED_PROFILE = JSON.stringify({
  id: '0123456789abcdef',
  site: 'https://docs.example.test',
  cloud: 'https://api.example.test',
});

function stubEnv(env: Record<string, string | undefined>) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.stubEnv('OK_DOCS_BUILD_PROFILE', undefined);
  vi.stubEnv('NEXT_PUBLIC_OK_RUM_DISABLED', undefined);
  vi.stubEnv('NEXT_PUBLIC_OK_RUM_BUILD_ID', undefined);
  vi.stubEnv('NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA', undefined);
  for (const [k, v] of Object.entries(env)) {
    vi.stubEnv(k, v);
  }
}

function stubBrowser(pathname: string) {
  vi.stubGlobal('window', {
    location: {
      origin: 'https://openknowledge.com',
      pathname,
      href: `https://openknowledge.com${pathname}?ref=landing`,
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

async function analyticsOn(pathname: string | null, env: Record<string, string | undefined> = {}) {
  stubEnv(env);
  if (pathname !== null) stubBrowser(pathname);
  const init = vi.fn();
  const startUnifiedWebVitals = vi.fn();
  const loaded: string[] = [];
  vi.doMock('posthog-js/dist/posthog-recorder', () => {
    loaded.push('recorder');
    return {};
  });
  vi.doMock('posthog-js/dist/module.no-external', () => {
    loaded.push('sdk');
    return { default: { init, capture: vi.fn() } };
  });
  vi.doMock('@/lib/web-vitals-rum', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/web-vitals-rum')>();
    return { ...actual, startUnifiedWebVitals };
  });
  await import('./docs-analytics');
  return { init, startUnifiedWebVitals, loaded };
}

async function renderedWithAnalytics(
  load: () => Promise<() => Promise<ReactNode> | ReactNode>,
  env: Record<string, string | undefined> = {},
) {
  stubEnv(env);
  vi.doMock('@/components/docs-analytics', () => ({
    DocsAnalytics: () => createElement('i', { 'data-docs-analytics': '' }),
  }));
  vi.doMock('@/lib/github-stars', () => ({
    getDocsBuildGitHubStars: async () => ({ stars: 1 }),
  }));
  vi.doMock('@/lib/source', () => ({
    source: { pageTree: { name: 'Docs', children: [] } },
  }));
  const passthrough = ({ children }: { children?: ReactNode }) => children;
  vi.doMock('fumadocs-ui/layouts/docs', () => ({ DocsLayout: passthrough }));
  vi.doMock('fumadocs-ui/components/banner', () => ({ Banner: passthrough }));
  vi.doMock('@/app/docs/provider', () => ({ DocsProvider: passthrough }));
  vi.doMock('next/font/google', () => ({
    Inter: () => ({ style: { fontFamily: 'Inter' } }),
    JetBrains_Mono: () => ({ style: { fontFamily: 'JetBrains Mono' } }),
  }));
  const render = await load();
  const html = renderToStaticMarkup(await render());
  return { html, analytics: html.includes('data-docs-analytics') };
}

const docsLayout = async () => {
  const { default: Layout } = await import('@/app/docs/layout');
  return () =>
    Layout({ children: createElement('p', null, 'docs page body'), params: Promise.resolve({}) });
};

const continuePage = async () => {
  const { default: ContinuePage } = await import('@/app/continue/page');
  return () => ContinuePage();
};

afterEach(() => {
  vi.doUnmock('posthog-js/dist/posthog-recorder');
  vi.doUnmock('posthog-js/dist/module.no-external');
  vi.doUnmock('@/lib/web-vitals-rum');
  vi.doUnmock('@/components/docs-analytics');
  vi.doUnmock('@/lib/github-stars');
  vi.doUnmock('@/lib/source');
  vi.doUnmock('fumadocs-ui/layouts/docs');
  vi.doUnmock('fumadocs-ui/components/banner');
  vi.doUnmock('@/app/docs/provider');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('browser analytics start without session replay or the built-in web vitals observer', async () => {
  const { init, startUnifiedWebVitals, loaded } = await analyticsOn('/docs/changelog');
  expect(loaded).toEqual(['sdk']);
  expect(init).toHaveBeenCalledOnce();
  expect(init.mock.calls[0]?.[1]).toMatchObject({
    api_host: '/ingest',
    disable_external_dependency_loading: true,
    disable_session_recording: true,
    capture_performance: { web_vitals: false },
    defaults: '2026-05-30',
  });
  expect(startUnifiedWebVitals).toHaveBeenCalledOnce();
  expect(startUnifiedWebVitals.mock.calls[0]?.[0]).toMatchObject({ zone: 'docs' });
});

test('analytics start only once when startup runs again', async () => {
  const { init, startUnifiedWebVitals } = await analyticsOn('/docs/changelog');
  const { startPostHog } = await import('@/lib/posthog-bootstrap');
  startPostHog('phc_test');
  expect(init).toHaveBeenCalledOnce();
  expect(startUnifiedWebVitals).toHaveBeenCalledOnce();
});

test('server rendering loads the module without starting analytics', async () => {
  const { init, startUnifiedWebVitals } = await analyticsOn(null);
  expect(typeof window).toBe('undefined');
  expect(init).not.toHaveBeenCalled();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test('analytics do not start on a legacy share page', async () => {
  const { init, startUnifiedWebVitals } = await analyticsOn(SHARE_PATH);
  expect(init).not.toHaveBeenCalled();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test('isolated docs keep analytics off even with a PostHog key', async () => {
  const { init, startUnifiedWebVitals } = await analyticsOn('/docs/get-started/overview', {
    OK_DOCS_BUILD_PROFILE: ISOLATED_PROFILE,
  });
  expect(init).not.toHaveBeenCalled();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test('docs without a PostHog key keep analytics off', async () => {
  const { init, startUnifiedWebVitals } = await analyticsOn('/docs/changelog', {
    NEXT_PUBLIC_POSTHOG_KEY: undefined,
  });
  expect(init).not.toHaveBeenCalled();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test('NEXT_PUBLIC_OK_RUM_DISABLED=1 disables custom web vitals while keeping PostHog active', async () => {
  const { init, startUnifiedWebVitals } = await analyticsOn('/docs/changelog', {
    NEXT_PUBLIC_OK_RUM_DISABLED: '1',
  });
  expect(init).toHaveBeenCalledOnce();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test.each([
  [
    'uses trimmed 12-char NEXT_PUBLIC_OK_RUM_BUILD_ID ahead of NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA',
    {
      NEXT_PUBLIC_OK_RUM_BUILD_ID: '  abc123def456789  ',
      NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA: '9999999999999999',
    },
    'abc123def456',
  ],
  [
    'uses NEXT_PUBLIC_OK_RUM_BUILD_ID when NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA is unset',
    { NEXT_PUBLIC_OK_RUM_BUILD_ID: 'fedcba9876543210' },
    'fedcba987654',
  ],
  [
    'falls back to NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA when NEXT_PUBLIC_OK_RUM_BUILD_ID is blank',
    {
      NEXT_PUBLIC_OK_RUM_BUILD_ID: '   ',
      NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA: '1122334455667788',
    },
    '112233445566',
  ],
  ['falls back to local when neither build ID env var is set', {}, 'local'],
])('web vitals buildId %s', async (_label, env, expectedBuildId) => {
  const { startUnifiedWebVitals } = await analyticsOn('/docs/changelog', env);
  expect(startUnifiedWebVitals).toHaveBeenCalledOnce();
  expect(startUnifiedWebVitals.mock.calls[0]?.[0]).toMatchObject({ buildId: expectedBuildId });
});

test('the configured before_send scrubs both web vitals events and leaves other events untouched', async () => {
  const { init } = await analyticsOn('/docs/changelog');
  const beforeSend = init.mock.calls[0]?.[1]?.before_send as (
    event: { event: string; properties: Record<string, unknown> } | null,
  ) => { event: string; properties: Record<string, unknown> } | null;

  for (const name of ['$web_vitals', 'ok_rum_web_vitals_update']) {
    const sent = beforeSend({
      event: name,
      properties: {
        $pathname: '/docs/changelog',
        $current_url: 'https://openknowledge.com/docs/changelog?q=secret#frag',
      },
    });
    expect(sent?.properties.$current_url).toBe('https://openknowledge.com/docs/changelog');
  }

  const pageview = beforeSend({
    event: '$pageview',
    properties: { $current_url: 'https://openknowledge.com/docs/changelog?keep=1' },
  });
  expect(pageview?.properties.$current_url).toBe('https://openknowledge.com/docs/changelog?keep=1');

  expect(beforeSend({ event: '$web_vitals', properties: { $pathname: SHARE_PATH } })).toBeNull();
});

test.each([
  ['the docs layout', docsLayout, 'docs page body'],
  ['the continue page', continuePage, 'Return to OpenKnowledge'],
])('%s renders analytics on the public docs site', async (_name, load, content) => {
  const { html, analytics } = await renderedWithAnalytics(load);
  expect(html).toContain(content);
  expect(analytics).toBe(true);
});

test.each([
  [
    'the docs layout',
    'an isolated build',
    docsLayout,
    'docs page body',
    { OK_DOCS_BUILD_PROFILE: ISOLATED_PROFILE },
  ],
  [
    'the docs layout',
    'a build without a PostHog key',
    docsLayout,
    'docs page body',
    { NEXT_PUBLIC_POSTHOG_KEY: undefined },
  ],
  [
    'the continue page',
    'an isolated build',
    continuePage,
    'Return to OpenKnowledge',
    { OK_DOCS_BUILD_PROFILE: ISOLATED_PROFILE },
  ],
  [
    'the continue page',
    'a build without a PostHog key',
    continuePage,
    'Return to OpenKnowledge',
    { NEXT_PUBLIC_POSTHOG_KEY: undefined },
  ],
])('%s renders no analytics in %s', async (_name, _build, load, content, env) => {
  const { html, analytics } = await renderedWithAnalytics(load, env);
  expect(html).toContain(content);
  expect(analytics).toBe(false);
});
