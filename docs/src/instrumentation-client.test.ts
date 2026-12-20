import { afterEach, expect, test, vi } from 'vitest';

const SHARE_PATH = '/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9hY21lL2hhbmRib29rL2Jsb2IvbWFpbi9SRUFETUUubWQ';

async function analyticsInitOn(pathname: string, env: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.stubEnv('OK_DOCS_BUILD_PROFILE', undefined);
  vi.stubEnv('NEXT_PUBLIC_OK_RUM_DISABLED', undefined);
  for (const [k, v] of Object.entries(env)) {
    vi.stubEnv(k, v);
  }
  vi.stubGlobal('window', {
    location: { origin: 'https://openknowledge.com', pathname },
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
  const init = vi.fn();
  const capture = vi.fn();
  const startUnifiedWebVitals = vi.fn();
  vi.doMock('posthog-js/dist/posthog-recorder', () => ({}));
  vi.doMock('posthog-js/dist/module.no-external', () => ({ default: { init, capture } }));
  vi.doMock('@/lib/web-vitals-rum', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/web-vitals-rum')>();
    return {
      ...actual,
      startUnifiedWebVitals,
    };
  });
  await import('./instrumentation-client');
  return { init, startUnifiedWebVitals };
}

afterEach(() => {
  vi.doUnmock('posthog-js/dist/posthog-recorder');
  vi.doUnmock('posthog-js/dist/module.no-external');
  vi.doUnmock('@/lib/web-vitals-rum');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('analytics and unified web vitals start on a docs page with built-in observer disabled', async () => {
  const { init, startUnifiedWebVitals } = await analyticsInitOn('/docs/changelog');
  expect(init).toHaveBeenCalledOnce();
  expect(init.mock.calls[0]?.[1]).toMatchObject({
    api_host: '/ingest',
    disable_external_dependency_loading: true,
    capture_performance: { web_vitals: false },
  });
  expect(startUnifiedWebVitals).toHaveBeenCalledOnce();
  expect(startUnifiedWebVitals.mock.calls[0]?.[0]).toMatchObject({
    zone: 'docs',
  });
});

test('analytics and unified web vitals do not start on a legacy share page', async () => {
  const { init, startUnifiedWebVitals } = await analyticsInitOn(SHARE_PATH);
  expect(init).not.toHaveBeenCalled();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test('isolated docs keep analytics and web vitals off even with a PostHog key', async () => {
  const { init, startUnifiedWebVitals } = await analyticsInitOn('/docs/get-started/overview', {
    OK_DOCS_BUILD_PROFILE: JSON.stringify({
      id: '0123456789abcdef',
      site: 'https://docs.example.test',
      cloud: 'https://api.example.test',
    }),
  });
  expect(init).not.toHaveBeenCalled();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test('NEXT_PUBLIC_OK_RUM_DISABLED=1 disables custom web vitals while keeping PostHog active', async () => {
  const { init, startUnifiedWebVitals } = await analyticsInitOn('/docs/changelog', {
    NEXT_PUBLIC_OK_RUM_DISABLED: '1',
  });
  expect(init).toHaveBeenCalledOnce();
  expect(startUnifiedWebVitals).not.toHaveBeenCalled();
});

test('the configured before_send scrubs both web vitals events and leaves other events untouched', async () => {
  const { init } = await analyticsInitOn('/docs/changelog');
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
