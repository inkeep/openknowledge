import * as Sentry from '@sentry/react';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { firstContent, pageListReady } from '@/lib/perf/startup-marks';
import { openAtAddress, sentTransactions } from './sentry-envelopes.test-helper';
import { addressOpensPage } from './sentry-page-load';

const sent = vi.hoisted(() => ({ envelopes: [] as unknown[] }));

vi.mock('@sentry/react', async (importOriginal) => {
  const { withStubTransport } = await import('./sentry-envelopes.test-helper');
  return withStubTransport(await importOriginal(), sent.envelopes);
});

beforeAll(() => {
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.test/1');
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', '1');
});

const originalUrl = location.href;

afterAll(() => {
  vi.unstubAllEnvs();
  openAtAddress(originalUrl);
});

test.each([
  { address: '/acme/handbook/~/guides/start.md', opensPage: true },
  { address: '/acme/handbook/~/images/logo.png', opensPage: false },
  { address: '/acme/handbook#/src/server.ts', opensPage: true },
  { address: '/acme/handbook/~/skills', opensPage: false },
  { address: '/acme/handbook/~/skills/.claude/skills/run-tests/SKILL.md', opensPage: true },
])('$address opens a page: $opensPage', ({ address, opensPage }) => {
  openAtAddress(address);
  expect(addressOpensPage()).toBe(opensPage);
});

test('a Cloud image address, which opens no page, ends its page load when idle, without startup marks', async () => {
  openAtAddress('/acme/handbook/~/images/logo.png');
  const heading = document.createElement('h1');
  heading.textContent = 'logo.png';
  document.body.append(heading);

  (await import('./sentry')).setSentrySignedIn(true);
  await expect
    .poll(() => Sentry.getClient()?.getIntegrationByName('BrowserTracing'), { timeout: 5_000 })
    .toBeDefined();
  pageListReady();
  firstContent();
  await expect.poll(() => sentTransactions(sent.envelopes).length, { timeout: 10_000 }).toBe(1);

  const [pageLoad] = sentTransactions(sent.envelopes);
  expect(pageLoad.contexts.trace.op).toBe('pageload');
  expect(Object.keys(pageLoad.measurements ?? {})).not.toContain('ok.startup.first_content');
  expect(pageLoad.contexts.trace.status).toBe('ok');
  expect(pageLoad.contexts.trace.data['sentry.idle_span_finish_reason']).toBe('idleTimeout');
});
