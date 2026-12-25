import {
  type CLSMetricWithAttribution,
  type FCPMetricWithAttribution,
  type INPMetricWithAttribution,
  type LCPMetricWithAttribution,
  onCLS,
  onFCP,
  onINP,
  onLCP,
  onTTFB,
  type TTFBMetricWithAttribution,
} from 'web-vitals/attribution';

type AnyVitalMetric =
  | CLSMetricWithAttribution
  | FCPMetricWithAttribution
  | INPMetricWithAttribution
  | LCPMetricWithAttribution
  | TTFBMetricWithAttribution;

export interface PostHogEventLike {
  event: string;
  properties?: Record<string, unknown>;
  $set?: Record<string, unknown>;
  $set_once?: Record<string, unknown>;
}

interface PostHogLike {
  capture: (
    event: string,
    properties?: Record<string, unknown>,
    options?: { send_instantly?: boolean; transport?: 'fetch' | 'XHR' | 'sendBeacon' },
  ) => unknown;
}

export interface UnifiedRumConfig {
  posthog: PostHogLike;
  zone: 'marketing' | 'docs';
  buildId: string;
  resolveRouteTemplate?: (pathname: string) => string;
  isExcludedPath?: (pathname: string) => boolean;
}

export function sanitizeOriginPath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw === '$direct') return '$direct';
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return `${parsed.origin}${parsed.pathname}`.slice(0, 200);
  } catch {
    return undefined;
  }
}

export function resolveDocsRouteTemplate(pathname: string): string {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/docs/changelog') return '/docs/changelog';
  if (normalized.startsWith('/docs/changelog/')) return '/docs/changelog/[tag]';
  const docsMatch = /^\/docs\/([^/]+)(?:\/.+)?$/.exec(normalized);
  if (docsMatch) return `/docs/${docsMatch[1]}/[...slug]`;
  if (normalized.startsWith('/d/')) return '/d/[encoded]';
  return normalized;
}

function isUrlLikeKey(key: string): boolean {
  return key.endsWith('_url') || key.endsWith('_referrer') || key === '$referrer';
}

function scrubUrlMap(map: Record<string, unknown> | undefined) {
  if (!map) return;
  for (const key of Object.keys(map)) {
    if (!isUrlLikeKey(key)) continue;
    const val = map[key];
    if (typeof val === 'string') {
      const clean = sanitizeOriginPath(val);
      if (clean === undefined) {
        delete map[key];
      } else {
        map[key] = clean;
      }
    }
  }
}

export const WEB_VITALS_EVENT = '$web_vitals';
export const WEB_VITALS_UPDATE_EVENT = 'ok_rum_web_vitals_update';

function isWebVitalsEvent(name: string | undefined): boolean {
  return name === WEB_VITALS_EVENT || name === WEB_VITALS_UPDATE_EVENT;
}

export function sanitizeWebVitalsBeforeSend<T extends PostHogEventLike>(
  event: T | null,
  isExcludedPath?: (pathname: string) => boolean,
): T | null {
  if (!event || !isWebVitalsEvent(event.event)) return event;
  const props = event.properties;
  if (!props) return event;

  const pathname = typeof props.$pathname === 'string' ? props.$pathname : window.location.pathname;
  if (isExcludedPath?.(pathname) || isExcludedPath?.(window.location.pathname)) return null;

  scrubUrlMap(props);
  scrubUrlMap(event.$set);
  scrubUrlMap(event.$set_once);
  return event;
}

const SCRIPT_INVOKER_TYPES = new Set(['classic-script', 'module-script']);
const ELEMENT_SRC_INVOKER = /^(.*?)\[src=(.*)\]([^\]]*)$/s;

function serializeInvoker(invoker: string | undefined, invokerType: string | undefined) {
  if (!invoker) return undefined;
  if (invokerType && SCRIPT_INVOKER_TYPES.has(invokerType)) return sanitizeOriginPath(invoker);
  const srcMatch = ELEMENT_SRC_INVOKER.exec(invoker);
  if (!srcMatch) return invoker.slice(0, 120);
  const [, element, src, handler] = srcMatch;
  return `${element}[src=${sanitizeOriginPath(src) ?? ''}]${handler}`.slice(0, 120);
}

interface SerializedVital {
  serialized: Record<string, unknown>;
  attribution?: Record<string, unknown>;
}

function serializeMetricEvent(metric: AnyVitalMetric): SerializedVital {
  const base: Record<string, unknown> = {
    name: metric.name,
    value: metric.value,
    delta: metric.delta,
    rating: metric.rating,
    id: metric.id,
    navigationType: metric.navigationType,
  };

  let attribution: Record<string, unknown> | undefined;

  if (metric.name === 'LCP') {
    const a = metric.attribution;
    attribution = {
      target: a.target?.slice(0, 200),
      url: sanitizeOriginPath(a.url),
      timeToFirstByte: Math.round(a.timeToFirstByte),
      resourceLoadDelay: Math.round(a.resourceLoadDelay),
      resourceLoadDuration: Math.round(a.resourceLoadDuration),
      elementRenderDelay: Math.round(a.elementRenderDelay),
    };
  } else if (metric.name === 'INP') {
    const a = metric.attribution;
    const entry = a.longestScript?.entry;
    attribution = {
      interactionTarget: a.interactionTarget?.slice(0, 200),
      interactionType: a.interactionType,
      interactionTime: a.interactionTime !== undefined ? Math.round(a.interactionTime) : undefined,
      inputDelay: Math.round(a.inputDelay),
      processingDuration: Math.round(a.processingDuration),
      presentationDelay: Math.round(a.presentationDelay),
      loadState: a.loadState,
      totalScriptDuration:
        a.totalScriptDuration !== undefined ? Math.round(a.totalScriptDuration) : undefined,
      totalStyleAndLayoutDuration:
        a.totalStyleAndLayoutDuration !== undefined
          ? Math.round(a.totalStyleAndLayoutDuration)
          : undefined,
      totalPaintDuration:
        a.totalPaintDuration !== undefined ? Math.round(a.totalPaintDuration) : undefined,
      loaf_script_url: sanitizeOriginPath(entry?.sourceURL),
      loaf_script_function: entry?.sourceFunctionName?.slice(0, 120) || undefined,
      loaf_script_invoker: serializeInvoker(entry?.invoker, entry?.invokerType),
      loaf_script_invoker_type: entry?.invokerType?.slice(0, 60) || undefined,
      loaf_script_duration_ms:
        entry?.duration !== undefined ? Math.round(entry.duration) : undefined,
      loaf_intersecting_duration_ms:
        a.longestScript?.intersectingDuration !== undefined
          ? Math.round(a.longestScript.intersectingDuration)
          : undefined,
    };
  } else if (metric.name === 'CLS') {
    const a = metric.attribution;
    attribution = {
      largestShiftTarget: a.largestShiftTarget?.slice(0, 200),
      largestShiftValue: a.largestShiftValue,
      largestShiftTime:
        a.largestShiftTime !== undefined ? Math.round(a.largestShiftTime) : undefined,
      loadState: a.loadState,
    };
  } else if (metric.name === 'FCP') {
    const a = metric.attribution;
    attribution = {
      timeToFirstByte: Math.round(a.timeToFirstByte),
      firstByteToFCP: Math.round(a.firstByteToFCP),
      loadState: a.loadState,
    };
  } else if (metric.name === 'TTFB') {
    const a = metric.attribution;
    attribution = {
      waitingDuration: Math.round(a.waitingDuration),
      cacheDuration: Math.round(a.cacheDuration),
      dnsDuration: Math.round(a.dnsDuration),
      connectionDuration: Math.round(a.connectionDuration),
      requestDuration: Math.round(a.requestDuration),
    };
  }

  if (attribution) {
    base.attribution = attribution;
  }

  return { serialized: base, attribution };
}

interface BufferedSnapshot {
  serialized: Record<string, unknown>;
  attribution?: Record<string, unknown>;
  name: AnyVitalMetric['name'];
  id: string;
  value: number;
  activePath: string | undefined;
}

interface RouteSpan {
  since: number;
  path: string;
}

type CaptureOptions = Parameters<PostHogLike['capture']>[2];

const EARLY_CAPTURE: CaptureOptions = { send_instantly: true };
const BEACON_CAPTURE: CaptureOptions = { send_instantly: true, transport: 'sendBeacon' };
const MAX_ROUTE_SPANS = 50;
const INTERACTION_EVENTS = ['pointerdown', 'pointerup', 'click', 'keydown', 'keyup'] as const;

export function startUnifiedWebVitals({
  posthog,
  zone,
  buildId,
  resolveRouteTemplate,
  isExcludedPath,
}: UnifiedRumConfig) {
  const resolveTemplate = (pathname: string) =>
    resolveRouteTemplate ? resolveRouteTemplate(pathname) : pathname;
  let entryPath = window.location.pathname;
  let entryUrl = sanitizeOriginPath(`${window.location.origin}${entryPath}`);
  let entryTemplate = resolveTemplate(entryPath);

  const emittedValues = new Map<string, number>();
  const earlyBuffer = new Map<string, BufferedSnapshot>();
  const lifecycleBuffer = new Map<string, BufferedSnapshot>();
  const routeSpans: RouteSpan[] = [{ since: Number.NEGATIVE_INFINITY, path: entryPath }];
  let earlyFlushTimer: number | null = null;
  let hiding = false;

  const emitBatch = (source: Map<string, BufferedSnapshot>, options: CaptureOptions) => {
    if (
      source.size === 0 ||
      isExcludedPath?.(entryPath) ||
      isExcludedPath?.(window.location.pathname)
    ) {
      source.clear();
      return;
    }

    const buildProps = (): Record<string, unknown> => ({
      $pathname: entryPath,
      $current_url: entryUrl,
      ok_rum_zone: zone,
      ok_rum_build_id: buildId,
      ok_rum_entry_route_template: entryTemplate,
    });
    const firstReport = buildProps();
    const updateReport = buildProps();
    const firstValues = new Map<string, number>();
    const updateValues = new Map<string, number>();

    for (const snap of source.values()) {
      const dedupeKey = `${snap.name}:${snap.id}`;
      const previous = emittedValues.get(dedupeKey);
      if (previous === snap.value) continue;
      const props = previous === undefined ? firstReport : updateReport;
      (previous === undefined ? firstValues : updateValues).set(dedupeKey, snap.value);

      props[`$web_vitals_${snap.name}_value`] = snap.value;
      props[`$web_vitals_${snap.name}_event`] = {
        ...snap.serialized,
        delta: snap.value - (previous ?? 0),
      };
      const attr = snap.attribution;
      if (snap.name === 'INP' && attr) {
        props.ok_rum_inp_target = attr.interactionTarget;
        props.ok_rum_inp_script_url = attr.loaf_script_url;
        props.ok_rum_inp_script_function = attr.loaf_script_function;
        props.ok_rum_inp_script_duration_ms = attr.loaf_script_duration_ms;
        if (snap.activePath !== undefined) {
          props.ok_rum_inp_active_route_template = resolveTemplate(snap.activePath);
        }
      } else if (snap.name === 'LCP' && attr) {
        props.ok_rum_lcp_target = attr.target;
      } else if (snap.name === 'CLS' && attr) {
        props.ok_rum_cls_target = attr.largestShiftTarget;
      }
    }

    source.clear();
    const send = (event: string, props: Record<string, unknown>, values: Map<string, number>) => {
      if (values.size === 0 || posthog.capture(event, props, options) === undefined) return;
      for (const [key, value] of values) emittedValues.set(key, value);
    };
    send(WEB_VITALS_EVENT, firstReport, firstValues);
    send(WEB_VITALS_UPDATE_EVENT, updateReport, updateValues);
  };

  const flushEarly = (options: CaptureOptions) => {
    if (earlyFlushTimer !== null) {
      window.clearTimeout(earlyFlushTimer);
      earlyFlushTimer = null;
    }
    emitBatch(earlyBuffer, options);
  };

  const flushAllFinal = () => {
    flushEarly(BEACON_CAPTURE);
    emitBatch(lifecycleBuffer, BEACON_CAPTURE);
  };

  const interactionPath = (metric: AnyVitalMetric) => {
    const time = metric.name === 'INP' ? metric.attribution.interactionTime : undefined;
    if (time === undefined) return undefined;
    let match: RouteSpan | undefined;
    for (const span of routeSpans) {
      if (span.since <= time) match = span;
    }
    return match?.path;
  };

  const toSnapshot = (metric: AnyVitalMetric): BufferedSnapshot => {
    const { serialized, attribution } = serializeMetricEvent(metric);
    return {
      serialized,
      attribution,
      name: metric.name,
      id: metric.id,
      value: metric.value,
      activePath: interactionPath(metric),
    };
  };

  const isHiddenOutsideTransition = () => document.visibilityState === 'hidden' && !hiding;

  const recordEarly = (metric: AnyVitalMetric) => {
    earlyBuffer.set(metric.name, toSnapshot(metric));
    if (isHiddenOutsideTransition()) {
      flushEarly(BEACON_CAPTURE);
      return;
    }
    if (earlyFlushTimer === null && document.visibilityState !== 'hidden') {
      earlyFlushTimer = window.setTimeout(() => flushEarly(EARLY_CAPTURE), 5000);
    }
  };

  const recordLifecycle = (metric: AnyVitalMetric) => {
    lifecycleBuffer.set(metric.name, toSnapshot(metric));
    if (isHiddenOutsideTransition()) {
      emitBatch(lifecycleBuffer, BEACON_CAPTURE);
    }
  };

  const onInteraction = (event: Event) => {
    const path = window.location.pathname;
    if (routeSpans[routeSpans.length - 1]?.path === path) return;
    routeSpans.push({ since: event.timeStamp, path });
    if (routeSpans.length > MAX_ROUTE_SPANS) routeSpans.shift();
  };
  const onHidingStart = () => {
    if (document.visibilityState === 'hidden') hiding = true;
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      flushAllFinal();
    }
    hiding = false;
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    entryPath = window.location.pathname;
    entryUrl = sanitizeOriginPath(`${window.location.origin}${entryPath}`);
    entryTemplate = resolveTemplate(entryPath);
  };

  const listenerOptions = { capture: true, passive: true } as const;
  window.addEventListener('pageshow', onPageShow, true);
  window.addEventListener('visibilitychange', onHidingStart, true);
  for (const type of INTERACTION_EVENTS) {
    window.addEventListener(type, onInteraction, listenerOptions);
  }
  document.addEventListener('visibilitychange', onVisibilityChange);

  onTTFB(recordEarly);
  onFCP(recordEarly);
  onLCP(recordEarly);
  onINP(recordLifecycle, { reportAllChanges: true });
  onCLS(recordLifecycle, { reportAllChanges: true });

  return () => {
    flushAllFinal();
    window.removeEventListener('pageshow', onPageShow, true);
    window.removeEventListener('visibilitychange', onHidingStart, true);
    for (const type of INTERACTION_EVENTS) {
      window.removeEventListener(type, onInteraction, listenerOptions);
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
