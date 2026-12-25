import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const callbacks = new Map<string, (metric: unknown) => void>();
const registrations = new Map<string, unknown>();

vi.mock('web-vitals/attribution', () => ({
  onTTFB: (cb: (metric: unknown) => void) => {
    callbacks.set('TTFB', cb);
    window.addEventListener(
      'pageshow',
      (event: { persisted?: boolean }) => {
        if (!event.persisted) return;
        cb({
          name: 'TTFB',
          value: 0,
          delta: 0,
          rating: 'good',
          id: 'v6-ttfb-bfcache',
          navigationType: 'back-forward-cache',
          attribution: {
            waitingDuration: 0,
            cacheDuration: 0,
            dnsDuration: 0,
            connectionDuration: 0,
            requestDuration: 0,
          },
        });
      },
      true,
    );
  },
  onFCP: (cb: (metric: unknown) => void) => callbacks.set('FCP', cb),
  onLCP: (cb: (metric: unknown) => void) => callbacks.set('LCP', cb),
  onINP: (cb: (metric: unknown) => void, options?: unknown) => {
    callbacks.set('INP', cb);
    registrations.set('INP', options);
  },
  onCLS: (cb: (metric: unknown) => void, options?: unknown) => {
    callbacks.set('CLS', cb);
    registrations.set('CLS', options);
  },
}));

const acceptCapture = (event: string) => ({ event });

import {
  resolveDocsRouteTemplate,
  sanitizeOriginPath,
  sanitizeWebVitalsBeforeSend,
  startUnifiedWebVitals,
} from './web-vitals-rum';

interface FakeEnv {
  location: { origin: string; pathname: string };
  visibilityState: 'visible' | 'hidden';
  dispatchDoc: (type: string) => void;
  dispatchWin: (type: string, event?: unknown) => void;
  hide: (drain?: () => void) => void;
}

type Listener = (event?: unknown) => void;
interface Registered {
  fn: Listener;
  capture: boolean;
}

function isCapture(options?: boolean | { capture?: boolean }): boolean {
  return typeof options === 'boolean' ? options : options?.capture === true;
}

function installFakeBrowser(pathname = '/docs/get-started/overview'): FakeEnv {
  const docListeners = new Map<string, Registered[]>();
  const winListeners = new Map<string, Registered[]>();
  const add =
    (map: Map<string, Registered[]>) =>
    (type: string, fn: Listener, options?: boolean | { capture?: boolean }) => {
      const list = map.get(type) ?? [];
      list.push({ fn, capture: isCapture(options) });
      map.set(type, list);
    };
  const remove = (map: Map<string, Registered[]>) => (type: string, fn: Listener) => {
    map.set(
      type,
      (map.get(type) ?? []).filter((entry) => entry.fn !== fn),
    );
  };
  const run = (list: Registered[], capture: boolean, event?: unknown) => {
    for (const entry of list.filter((item) => item.capture === capture)) entry.fn(event);
  };
  const env: FakeEnv = {
    location: { origin: 'https://openknowledge.com', pathname },
    visibilityState: 'visible',
    dispatchDoc(type) {
      run(winListeners.get(type) ?? [], true);
      run(docListeners.get(type) ?? [], true);
      run(docListeners.get(type) ?? [], false);
    },
    dispatchWin(type, event = {}) {
      run(winListeners.get(type) ?? [], true, event);
      run(winListeners.get(type) ?? [], false, event);
    },
    hide(drain) {
      env.visibilityState = 'hidden';
      run(winListeners.get('visibilitychange') ?? [], true);
      drain?.();
      run(docListeners.get('visibilitychange') ?? [], true);
      run(docListeners.get('visibilitychange') ?? [], false);
    },
  };

  vi.stubGlobal('window', {
    location: env.location,
    setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    addEventListener: add(winListeners),
    removeEventListener: remove(winListeners),
  });

  vi.stubGlobal('document', {
    get visibilityState() {
      return env.visibilityState;
    },
    addEventListener: add(docListeners),
    removeEventListener: remove(docListeners),
  });

  return env;
}

beforeEach(() => {
  callbacks.clear();
  registrations.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sanitizeOriginPath', () => {
  test('strips query strings and hashes and drops disallowed schemes', () => {
    installFakeBrowser();
    expect(sanitizeOriginPath('https://openknowledge.com/docs/cli?q=secret#tok')).toBe(
      'https://openknowledge.com/docs/cli',
    );
    expect(sanitizeOriginPath('/docs/search?q=private#h')).toBe(
      'https://openknowledge.com/docs/search',
    );
    expect(sanitizeOriginPath('$direct')).toBe('$direct');
    expect(sanitizeOriginPath('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeOriginPath(undefined)).toBeUndefined();
  });
});

describe('resolveDocsRouteTemplate', () => {
  test('maps docs, changelog, and legacy share routes', () => {
    expect(resolveDocsRouteTemplate('/docs/get-started/overview')).toBe(
      '/docs/get-started/[...slug]',
    );
    expect(resolveDocsRouteTemplate('/docs/features/skills/symlink-skills/')).toBe(
      '/docs/features/[...slug]',
    );
    expect(resolveDocsRouteTemplate('/docs/changelog')).toBe('/docs/changelog');
    expect(resolveDocsRouteTemplate('/docs/changelog/v1.0.0')).toBe('/docs/changelog/[tag]');
    expect(resolveDocsRouteTemplate('/d/abc')).toBe('/d/[encoded]');
    expect(resolveDocsRouteTemplate('/continue')).toBe('/continue');
  });
});

describe('sanitizeWebVitalsBeforeSend', () => {
  test('scrubs all url-like keys across properties, $set, and $set_once only on $web_vitals', () => {
    installFakeBrowser('/docs/reference/cli');
    const event = {
      event: '$web_vitals',
      properties: {
        $pathname: '/docs/reference/cli',
        $current_url: 'https://openknowledge.com/docs/reference/cli?search=secret#frag',
        $session_entry_url: 'https://openknowledge.com/docs/get-started/overview?utm=1#top',
        $referrer: 'https://example.com/ref?token=abc#sec',
        other: 'kept',
      },
      $set: {
        $current_url: 'https://openknowledge.com/docs/reference/cli?x=1',
      },
      $set_once: {
        $initial_current_url: 'https://openknowledge.com/docs/reference/cli?init=secret#h',
        $initial_referrer: '$direct',
      },
    };

    const scrubbed = sanitizeWebVitalsBeforeSend(event, (p) => p.startsWith('/d/'));
    expect(scrubbed?.properties?.$current_url).toBe('https://openknowledge.com/docs/reference/cli');
    expect(scrubbed?.properties?.$session_entry_url).toBe(
      'https://openknowledge.com/docs/get-started/overview',
    );
    expect(scrubbed?.properties?.$referrer).toBe('https://example.com/ref');
    expect(scrubbed?.$set?.$current_url).toBe('https://openknowledge.com/docs/reference/cli');
    expect(scrubbed?.$set_once?.$initial_current_url).toBe(
      'https://openknowledge.com/docs/reference/cli',
    );
    expect(scrubbed?.$set_once?.$initial_referrer).toBe('$direct');

    const pageview = {
      event: '$pageview',
      properties: { $current_url: 'https://openknowledge.com/docs/cli?keep=1' },
    };
    expect(sanitizeWebVitalsBeforeSend(pageview, (p) => p.startsWith('/d/'))).toBe(pageview);
    expect(pageview.properties.$current_url).toBe('https://openknowledge.com/docs/cli?keep=1');
  });

  test('drops $web_vitals events on excluded entry or active paths', () => {
    const env = installFakeBrowser('/docs/reference/cli');
    const excluded = {
      event: '$web_vitals',
      properties: { $pathname: '/d/token' },
    };
    expect(sanitizeWebVitalsBeforeSend(excluded, (p) => p.startsWith('/d/'))).toBeNull();

    env.location.pathname = '/d/active-token';
    const activeExcluded = {
      event: '$web_vitals',
      properties: { $pathname: '/docs/reference/cli' },
    };
    expect(sanitizeWebVitalsBeforeSend(activeExcluded, (p) => p.startsWith('/d/'))).toBeNull();
  });

  test('scrubs and drops lifecycle update events like $web_vitals', () => {
    installFakeBrowser('/docs/reference/cli');
    const update = {
      event: 'ok_rum_web_vitals_update',
      properties: {
        $pathname: '/docs/reference/cli',
        $current_url: 'https://openknowledge.com/docs/reference/cli?search=secret#frag',
      },
    };
    expect(
      sanitizeWebVitalsBeforeSend(update, (p) => p.startsWith('/d/'))?.properties?.$current_url,
    ).toBe('https://openknowledge.com/docs/reference/cli');

    const excludedUpdate = {
      event: 'ok_rum_web_vitals_update',
      properties: { $pathname: '/d/token' },
    };
    expect(sanitizeWebVitalsBeforeSend(excludedUpdate, (p) => p.startsWith('/d/'))).toBeNull();
  });
});

describe('startUnifiedWebVitals', () => {
  test('emits the latest INP at the first hide and pins entry pathname across soft navigation', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
      isExcludedPath: (p) => p.startsWith('/d/'),
    });

    callbacks.get('TTFB')?.({
      name: 'TTFB',
      value: 25,
      delta: 25,
      rating: 'good',
      id: 'v6-ttfb-1',
      navigationType: 'navigate',
      attribution: {
        waitingDuration: 10,
        cacheDuration: 2,
        dnsDuration: 3,
        connectionDuration: 4,
        requestDuration: 6,
      },
    });

    callbacks.get('INP')?.({
      name: 'INP',
      value: 112,
      delta: 112,
      rating: 'good',
      id: 'v6-inp-1',
      navigationType: 'navigate',
      attribution: {
        interactionTarget: 'button#search',
        interactionType: 'pointer',
        interactionTime: 400,
        inputDelay: 12,
        processingDuration: 80,
        presentationDelay: 20,
        loadState: 'complete',
      },
    });

    env.location.pathname = '/docs/reference/cli';
    vi.advanceTimersByTime(5000);

    expect(capture).toHaveBeenCalledTimes(1);
    const earlyProps = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(earlyProps.$pathname).toBe('/docs/get-started/overview');
    expect(earlyProps.ok_rum_entry_route_template).toBe('/docs/get-started/[...slug]');
    expect(earlyProps.$web_vitals_TTFB_value).toBe(25);
    expect(earlyProps.$web_vitals_INP_value).toBeUndefined();
    expect(capture.mock.calls[0]?.[2]).toEqual({ send_instantly: true });

    env.dispatchWin('pointerdown', { timeStamp: 6500 });
    callbacks.get('INP')?.({
      name: 'INP',
      value: 336,
      delta: 224,
      rating: 'needs-improvement',
      id: 'v6-inp-1',
      navigationType: 'navigate',
      attribution: {
        interactionTarget: 'button#copy',
        interactionType: 'pointer',
        interactionTime: 6500,
        inputDelay: 20,
        processingDuration: 280,
        presentationDelay: 36,
        loadState: 'complete',
        longestScript: {
          intersectingDuration: 260,
          entry: {
            sourceURL: 'https://openknowledge.com/_next/static/chunk.js?v=1#src',
            sourceFunctionName: 'handleCopy',
            invoker: 'BUTTON#copy.onclick',
            invokerType: 'event-listener',
            duration: 270,
          },
        },
      },
    });

    env.visibilityState = 'hidden';
    env.dispatchDoc('visibilitychange');
    env.dispatchWin('pagehide');
    stop();

    expect(capture).toHaveBeenCalledTimes(2);
    const lifecycleProps = capture.mock.calls[1]?.[1] as Record<string, unknown>;
    const lifecycleOpts = capture.mock.calls[1]?.[2] as {
      send_instantly?: boolean;
      transport?: string;
    };
    expect(lifecycleOpts?.send_instantly).toBe(true);
    expect(lifecycleOpts?.transport).toBe('sendBeacon');
    expect(lifecycleProps.$pathname).toBe('/docs/get-started/overview');
    expect(lifecycleProps.ok_rum_entry_route_template).toBe('/docs/get-started/[...slug]');
    expect(lifecycleProps.ok_rum_inp_active_route_template).toBe('/docs/reference/[...slug]');
    expect(lifecycleProps.$web_vitals_INP_value).toBe(336);
    expect(lifecycleProps.ok_rum_inp_script_url).toBe(
      'https://openknowledge.com/_next/static/chunk.js',
    );
    expect(lifecycleProps.ok_rum_inp_script_function).toBe('handleCopy');
    const inpEvent = lifecycleProps.$web_vitals_INP_event as {
      delta: number;
      attribution: Record<string, unknown>;
    };
    expect(inpEvent.delta).toBe(336);
    expect(inpEvent.attribution.loaf_script_invoker).toBe('BUTTON#copy.onclick');
  });

  test('a pagehide before the hidden visibilitychange sends the drained INP as the native sample', () => {
    const env = installFakeBrowser('/docs/changelog');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    callbacks.get('INP')?.(inpMetric(112, 112, 'button#search'));
    env.dispatchWin('pagehide', { persisted: false });
    env.hide(() => callbacks.get('INP')?.(inpMetric(480, 368, 'button#copy')));

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[0]).toBe('$web_vitals');
    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.$web_vitals_INP_value).toBe(480);
    expect(props.ok_rum_inp_target).toBe('button#copy');
    expect(capture.mock.calls[0]?.[2]).toEqual({ send_instantly: true, transport: 'sendBeacon' });
    stop();
    expect(capture).toHaveBeenCalledTimes(1);
  });

  test('a tab switch sends one native sample per metric after every pending value drains', () => {
    const env = installFakeBrowser('/docs/changelog');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    callbacks.get('INP')?.(inpMetric(112, 112, 'button#search'));
    callbacks.get('CLS')?.(clsMetric(0.01, 0.01, 'header > nav'));
    env.hide(() => {
      callbacks.get('INP')?.(inpMetric(480, 368, 'button#copy'));
      callbacks.get('CLS')?.(clsMetric(0.05, 0.04, 'main > article'));
    });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[0]).toBe('$web_vitals');
    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.$web_vitals_INP_value).toBe(480);
    expect(props.$web_vitals_CLS_value).toBe(0.05);
    expect(props.ok_rum_cls_target).toBe('main > article');
    stop();
    expect(capture).toHaveBeenCalledTimes(1);
  });

  test('a lower INP revision after the first hide is sent as an update and a revert to the sent value is not', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    callbacks.get('INP')?.(inpMetric(480, 480, 'button#copy'));
    env.hide();
    expect(capture).toHaveBeenCalledTimes(1);
    const firstProps = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(firstProps.$web_vitals_INP_value).toBe(480);

    env.visibilityState = 'visible';
    env.dispatchDoc('visibilitychange');
    callbacks.get('INP')?.(inpMetric(112, -368, 'button#search'));
    env.hide();

    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1]?.[0]).toBe('ok_rum_web_vitals_update');
    const updateProps = capture.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(updateProps.$web_vitals_INP_value).toBe(112);
    expect(updateProps.ok_rum_inp_target).toBe('button#search');
    expect((updateProps.$web_vitals_INP_event as { delta: number }).delta).toBe(-368);

    env.visibilityState = 'visible';
    env.dispatchDoc('visibilitychange');
    callbacks.get('INP')?.(inpMetric(200, 88, 'button#menu'));
    callbacks.get('INP')?.(inpMetric(112, -88, 'button#search'));
    env.hide();
    expect(capture).toHaveBeenCalledTimes(2);

    callbacks.get('CLS')?.(clsMetric(0.02, 0.02));
    expect(capture).toHaveBeenCalledTimes(3);
    expect(capture.mock.calls[2]?.[0]).toBe('$web_vitals');
    const clsProps = capture.mock.calls[2]?.[1] as Record<string, unknown>;
    expect(clsProps.$web_vitals_CLS_value).toBe(0.02);
    stop();
  });

  test('scrubs query strings and fragments from a script invoker URL', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    const metric = inpMetric(300, 300, 'button#copy');
    metric.attribution.longestScript = {
      intersectingDuration: 200,
      entry: {
        sourceURL: 'https://openknowledge.com/_next/static/chunks/app.js?v=1',
        sourceFunctionName: '',
        invoker: 'https://openknowledge.com/docs/get-started/overview?token=secret#frag',
        invokerType: 'classic-script',
        duration: 210,
      },
    };
    callbacks.get('INP')?.(metric);
    env.hide();
    stop();

    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    const attribution = (props.$web_vitals_INP_event as { attribution: Record<string, unknown> })
      .attribution;
    expect(attribution.loaf_script_invoker).toBe(
      'https://openknowledge.com/docs/get-started/overview',
    );
    expect(attribution.loaf_script_invoker_type).toBe('classic-script');
  });

  test('scrubs query strings and fragments from an element src inside an event listener invoker', () => {
    const env = installFakeBrowser('/docs/reference/components/img');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    const metric = inpMetric(300, 300, 'img');
    metric.attribution.longestScript = {
      intersectingDuration: 200,
      entry: {
        sourceURL: 'https://openknowledge.com/_next/static/chunks/app.js',
        sourceFunctionName: 'onLoad',
        invoker: 'IMG[src=/image?v=1#preview].onload',
        invokerType: 'event-listener',
        duration: 210,
      },
    };
    callbacks.get('INP')?.(metric);
    env.hide();
    stop();

    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    const attribution = (props.$web_vitals_INP_event as { attribution: Record<string, unknown> })
      .attribution;
    expect(attribution.loaf_script_invoker).toBe('IMG[src=https://openknowledge.com/image].onload');
  });

  test('credits an interaction to the route it happened on when the report lands after navigation', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    env.dispatchWin('pointerdown', { timeStamp: 400 });
    env.location.pathname = '/docs/reference/cli';
    env.dispatchWin('keydown', { timeStamp: 900 });
    env.location.pathname = '/docs/changelog';
    callbacks.get('INP')?.(inpMetric(300, 300, 'a#next', 900));
    env.hide();
    stop();

    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.ok_rum_inp_active_route_template).toBe('/docs/reference/[...slug]');
  });

  test('keeps the route of a slow early interaction after many later interactions on another page', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    env.dispatchWin('pointerdown', { timeStamp: 100 });
    env.location.pathname = '/docs/reference/cli';
    for (let i = 0; i < 97; i += 1) env.dispatchWin('pointerdown', { timeStamp: 200 + i * 10 });
    callbacks.get('INP')?.(inpMetric(600, 600, 'button#slow', 100));
    env.hide();
    stop();

    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.ok_rum_inp_active_route_template).toBe('/docs/get-started/[...slug]');
  });

  test('credits a standalone click and a release to the route active when that event happened', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    env.dispatchWin('pointerdown', { timeStamp: 100 });
    env.location.pathname = '/docs/reference/cli';
    env.dispatchWin('click', { timeStamp: 500 });
    callbacks.get('INP')?.(inpMetric(300, 300, 'button#copy', 500));
    env.hide();
    const clickProps = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(clickProps.ok_rum_inp_active_route_template).toBe('/docs/reference/[...slug]');

    env.visibilityState = 'visible';
    env.dispatchDoc('visibilitychange');
    env.dispatchWin('pointerdown', { timeStamp: 1000 });
    env.location.pathname = '/docs/changelog';
    env.dispatchWin('pointerup', { timeStamp: 1100 });
    callbacks.get('INP')?.(inpMetric(400, 100, 'a#changelog', 1100));
    env.hide();
    stop();

    const releaseProps = capture.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(releaseProps.ok_rum_inp_active_route_template).toBe('/docs/changelog');
  });

  test('leaves the interaction route unset when the report carries no interaction time', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    const metric = inpMetric(48, 48, 'button#copy');
    delete metric.attribution.interactionTime;
    callbacks.get('INP')?.(metric);
    env.hide();
    stop();

    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.$web_vitals_INP_value).toBe(48);
    expect(props).not.toHaveProperty('ok_rum_inp_active_route_template');
  });

  test('registers INP and CLS for every change so a pending interaction drains at hide', () => {
    installFakeBrowser('/docs/get-started/overview');
    const stop = startUnifiedWebVitals({
      posthog: { capture: vi.fn(acceptCapture) },
      zone: 'docs',
      buildId: 'sha-test',
    });
    stop();

    expect(registrations.get('INP')).toEqual({ reportAllChanges: true });
    expect(registrations.get('CLS')).toEqual({ reportAllChanges: true });
  });

  test('an update owes the change since the last sent value, not the last callback delta', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    callbacks.get('INP')?.(inpMetric(112, 112, 'button#search'));
    env.hide();
    env.visibilityState = 'visible';
    env.dispatchDoc('visibilitychange');
    callbacks.get('INP')?.(inpMetric(200, 88, 'button#menu'));
    callbacks.get('INP')?.(inpMetric(480, 280, 'button#copy'));
    env.hide();
    stop();

    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1]?.[0]).toBe('ok_rum_web_vitals_update');
    const updateProps = capture.mock.calls[1]?.[1] as Record<string, unknown>;
    expect((updateProps.$web_vitals_INP_event as { delta: number }).delta).toBe(368);
  });

  test('a capture the SDK rejects does not count as sent', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const accepted: number[] = [];
    let rejectNext = true;
    const capture = vi.fn((event: string, properties?: Record<string, unknown>) => {
      if (rejectNext) {
        rejectNext = false;
        return undefined;
      }
      accepted.push(properties?.$web_vitals_INP_value as number);
      return { event };
    });

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    const cycle = (value: number, delta: number) => {
      env.visibilityState = 'visible';
      env.dispatchDoc('visibilitychange');
      callbacks.get('INP')?.(inpMetric(value, delta, 'button#copy'));
      env.hide();
    };

    cycle(112, 112);
    cycle(160, 48);
    expect(capture.mock.calls[1]?.[0]).toBe('$web_vitals');

    rejectNext = true;
    cycle(240, 80);
    cycle(480, 240);
    stop();

    expect(accepted).toEqual([160, 480]);
    expect(capture.mock.calls[3]?.[0]).toBe('ok_rum_web_vitals_update');
    const updateProps = capture.mock.calls[3]?.[1] as Record<string, unknown>;
    expect((updateProps.$web_vitals_INP_event as { delta: number }).delta).toBe(320);
  });

  test('reports a worse INP after the reader returns to the tab as a separate update event', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    callbacks.get('INP')?.({
      name: 'INP',
      value: 112,
      delta: 112,
      rating: 'good',
      id: 'v6-inp-1',
      navigationType: 'navigate',
      attribution: {
        interactionTarget: 'button#search',
        interactionType: 'pointer',
        interactionTime: 400,
        inputDelay: 12,
        processingDuration: 80,
        presentationDelay: 20,
        loadState: 'complete',
      },
    });
    env.visibilityState = 'hidden';
    env.dispatchDoc('visibilitychange');

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[0]).toBe('$web_vitals');
    const firstProps = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(firstProps.$web_vitals_INP_value).toBe(112);

    env.visibilityState = 'visible';
    env.dispatchDoc('visibilitychange');
    callbacks.get('INP')?.({
      name: 'INP',
      value: 112,
      delta: 0,
      rating: 'good',
      id: 'v6-inp-1',
      navigationType: 'navigate',
      attribution: {
        interactionTarget: 'button#search',
        interactionType: 'pointer',
        interactionTime: 400,
        inputDelay: 12,
        processingDuration: 80,
        presentationDelay: 20,
        loadState: 'complete',
      },
    });
    callbacks.get('INP')?.({
      name: 'INP',
      value: 480,
      delta: 368,
      rating: 'good',
      id: 'v6-inp-1',
      navigationType: 'navigate',
      attribution: {
        interactionTarget: 'button#copy',
        interactionType: 'pointer',
        interactionTime: 400,
        inputDelay: 12,
        processingDuration: 80,
        presentationDelay: 20,
        loadState: 'complete',
      },
    });
    env.visibilityState = 'hidden';
    env.dispatchDoc('visibilitychange');
    env.dispatchWin('pagehide');
    stop();

    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1]?.[0]).toBe('ok_rum_web_vitals_update');
    const updateProps = capture.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(updateProps.$web_vitals_INP_value).toBe(480);
    expect(updateProps.ok_rum_inp_target).toBe('button#copy');
    expect(updateProps.$pathname).toBe('/docs/get-started/overview');
    expect(capture.mock.calls[1]?.[2]).toEqual({ send_instantly: true, transport: 'sendBeacon' });
  });

  test('credits load metrics after a back-forward cache restore to the restored page', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    env.location.pathname = '/docs/reference/cli';
    env.visibilityState = 'hidden';
    env.dispatchDoc('visibilitychange');
    env.dispatchWin('pagehide', { persisted: true });

    env.visibilityState = 'visible';
    env.dispatchWin('pageshow', { persisted: true });
    callbacks.get('FCP')?.({
      name: 'FCP',
      value: 8,
      delta: 8,
      rating: 'good',
      id: 'v6-fcp-bfcache',
      navigationType: 'back-forward-cache',
      attribution: { timeToFirstByte: 0, firstByteToFCP: 8, loadState: 'complete' },
    });
    vi.advanceTimersByTime(5000);
    stop();

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[2]).toEqual({ send_instantly: true });
    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.$web_vitals_FCP_value).toBe(8);
    expect(props.$pathname).toBe('/docs/reference/cli');
    expect(props.$current_url).toBe('https://openknowledge.com/docs/reference/cli');
    expect(props.ok_rum_entry_route_template).toBe('/docs/reference/[...slug]');
  });

  test('flushes buffered early metrics by sendBeacon when the tab hides before the 5s timer', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    callbacks.get('FCP')?.({
      name: 'FCP',
      value: 42,
      delta: 42,
      rating: 'good',
      id: 'v6-fcp-early-hide',
      navigationType: 'navigate',
      attribution: { timeToFirstByte: 10, firstByteToFCP: 32, loadState: 'loading' },
    });
    env.hide();
    vi.advanceTimersByTime(5000);
    stop();

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[0]).toBe('$web_vitals');
    expect(capture.mock.calls[0]?.[2]).toEqual({ send_instantly: true, transport: 'sendBeacon' });
    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.$web_vitals_FCP_value).toBe(42);
  });

  test('credits a restored TTFB reported while the tab is still hidden to the restored page', () => {
    const env = installFakeBrowser('/docs/get-started/overview');
    const capture = vi.fn(acceptCapture);

    const stop = startUnifiedWebVitals({
      posthog: { capture },
      zone: 'docs',
      buildId: 'sha-test',
      resolveRouteTemplate: resolveDocsRouteTemplate,
    });

    env.location.pathname = '/docs/reference/cli';
    env.hide();
    env.dispatchWin('pagehide', { persisted: true });
    env.dispatchWin('pageshow', { persisted: true });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]?.[2]).toEqual({ send_instantly: true, transport: 'sendBeacon' });
    const props = capture.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(props.$web_vitals_TTFB_value).toBe(0);
    expect(props.$pathname).toBe('/docs/reference/cli');
    stop();
    expect(capture).toHaveBeenCalledTimes(1);
  });
});

function inpMetric(value: number, delta: number, target: string, interactionTime = 400) {
  return {
    name: 'INP',
    value,
    delta,
    rating: 'good',
    id: 'v6-inp-1',
    navigationType: 'navigate',
    attribution: {
      interactionTarget: target,
      interactionType: 'pointer',
      interactionTime,
      inputDelay: 12,
      processingDuration: 80,
      presentationDelay: 20,
      loadState: 'complete',
    } as Record<string, unknown>,
  };
}

function clsMetric(value: number, delta: number, target = 'main > article') {
  return {
    name: 'CLS',
    value,
    delta,
    rating: 'good',
    id: 'v6-cls-1',
    navigationType: 'navigate',
    attribution: {
      largestShiftTarget: target,
      largestShiftValue: value,
      largestShiftTime: 1200,
      loadState: 'complete',
    },
  };
}
