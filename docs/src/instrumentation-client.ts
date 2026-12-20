import { ISOLATED } from '@/lib/site';
import 'posthog-js/dist/posthog-recorder';
import posthog from 'posthog-js/dist/module.no-external';
import { config } from 'zod/v4/core';
import { isLegacySharePath } from '@/lib/legacy-share-link';
import {
  resolveDocsRouteTemplate,
  sanitizeWebVitalsBeforeSend,
  startUnifiedWebVitals,
} from '@/lib/web-vitals-rum';

config({ jitless: true });
const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
const rumDisabled = process.env.NEXT_PUBLIC_OK_RUM_DISABLED === '1';
const buildId = process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA?.slice(0, 12) || 'local';

if (!ISOLATED && key && !isLegacySharePath(window.location.pathname)) {
  posthog.init(key, {
    api_host: '/ingest',
    ui_host: process.env.NEXT_PUBLIC_POSTHOG_HOST ?? 'https://us.posthog.com',
    disable_external_dependency_loading: true,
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
