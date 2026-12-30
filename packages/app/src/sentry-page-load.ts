import { cloudPageRoute } from '@inkeep/openknowledge-core/cloud-page-route';
import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import {
  addIntegration,
  browserTracingIntegration,
  getActiveSpan,
  setMeasurement,
} from '@sentry/react';
import { currentRoute } from '@/lib/app-route';
import { isPagePath } from '@/lib/listed-entry';
import { onStartupMark, type StartupMark } from '@/lib/perf/startup-marks';

const MEASUREMENTS = {
  pageListReadyMs: 'ok.startup.page_list_ready',
  firstContentMs: 'ok.startup.first_content',
} as const satisfies Record<StartupMark, string>;

function hiddenBeforeTracing(): boolean {
  return (
    document.visibilityState === 'hidden' ||
    performance.getEntriesByType('visibility-state').some((entry) => entry.name === 'hidden')
  );
}

export function addressOpensPage(): boolean {
  const address = currentRoute();
  const route = parseDocRoute(address);
  const isHashRoute = address === location.hash;
  return (
    (route?.kind === 'doc' && (isHashRoute || isPagePath(route.path))) ||
    route?.kind === 'artifact' ||
    (route?.kind === 'skills' && route.documentPath !== undefined)
  );
}

function afterBufferedEntries(run: () => void): void {
  requestAnimationFrame(() => setTimeout(run));
}

export function tracePageLoad(): void {
  if (hiddenBeforeTracing()) return;
  const addressesPage = addressOpensPage();
  addIntegration(
    browserTracingIntegration({
      instrumentNavigation: false,
      instrumentBfcacheRestore: false,
      traceFetch: false,
      traceXHR: false,
      enableReportPageLoaded: addressesPage,
      beforeStartSpan: (options) => ({ ...options, name: cloudPageRoute(location.pathname) }),
      // WARN: INP spans bypass scrubEvent in sentry-scrub.ts and are named from the interacted element; enabling INP needs a scrub for standalone spans.
      webVitals: { ignore: ['inp'] },
    }),
  );
  const pageLoad = getActiveSpan();
  if (!addressesPage || !pageLoad) return;
  const seen: number[] = [];
  onStartupMark((mark, atMs) => {
    setMeasurement(MEASUREMENTS[mark], atMs - performance.timeOrigin, 'millisecond', pageLoad);
    seen.push(atMs);
    if (seen.length === Object.keys(MEASUREMENTS).length)
      afterBufferedEntries(() => pageLoad.end(Math.max(...seen) / 1000));
  });
}
