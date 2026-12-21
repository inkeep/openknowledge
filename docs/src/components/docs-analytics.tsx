'use client';

import { startPostHog } from '@/lib/posthog-bootstrap';
import { ISOLATED } from '@/lib/site';

const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;

if (typeof window !== 'undefined' && !ISOLATED && key) startPostHog(key);

export function DocsAnalytics() {
  return null;
}
