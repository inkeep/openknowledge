import posthog from 'posthog-js/dist/module.no-external';
import { isLegacySharePath } from '@/lib/legacy-share-link';
import {
  resolveDocsRouteTemplate,
  sanitizeWebVitalsBeforeSend,
  startUnifiedWebVitals,
} from '@/lib/web-vitals-rum';

const rumDisabled = process.env.NEXT_PUBLIC_OK_RUM_DISABLED === '1';
const buildId =
  process.env.NEXT_PUBLIC_OK_RUM_BUILD_ID?.trim().slice(0, 12) ||
  process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA?.trim().slice(0, 12) ||
  'local';

let started = false;

export function startPostHog(key: string) {
  if (started || isLegacySharePath(window.location.pathname)) return;
  started = true;

  posthog.init(key, {
    api_host: '/ingest',
    ui_host: process.env.NEXT_PUBLIC_POSTHOG_HOST ?? 'https://us.posthog.com',
    disable_external_dependency_loading: true,
    disable_session_recording: true,
    capture_performance: { web_vitals: false },
    before_send: (event) => sanitizeWebVitalsBeforeSend(event, isLegacySharePath),
    defaults: '2026-05-30',
  });

  if (!rumDisabled) {
    startUnifiedWebVitals({
      posthog,
      zone: 'docs',
      buildId,
      resolveRouteTemplate: resolveDocsRouteTemplate,
      isExcludedPath: isLegacySharePath,
    });
  }
}
