import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { regexes } from 'zod/v4/core';
import {
  statusAfterSubmission,
  subscribeToProductUpdates,
  subscriptionFeedback,
} from './product-updates-form';

const pattern = { emailPattern: regexes.email.source, emailPatternFlags: regexes.email.flags };
const email = 'Reader+updates@example.org';

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each([
  'reader@example.org',
  'READER@EXAMPLE.ORG',
  'reader+docs@example.org',
  'first.last@docs.example.org',
  'a@b-.co',
  'a@b',
  'a..b@example.org',
  '.a@example.org',
  'a.@example.org',
  '',
  '   ',
  ' reader@example.org',
  'reader@example.org ',
])('submits %j only when the subscription schema accepts it', async (address) => {
  const post = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('fetch', post);
  const valid = z.email().safeParse(address).success;

  expect(await subscribeToProductUpdates(address, pattern)).toBe(valid ? 'subscribed' : 'invalid');
  expect(post).toHaveBeenCalledTimes(valid ? 1 : 0);
});

test('subscribes the unchanged address with docs attribution', async () => {
  const post = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('fetch', post);

  expect(await subscribeToProductUpdates(email, pattern)).toBe('subscribed');
  expect(post).toHaveBeenCalledExactlyOnceWith('/api/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, source: 'docs_toc' }),
  });
});

test.each([
  [400, 'invalid'],
  [503, 'failed'],
])('maps HTTP %i to %s', async (status, expected) => {
  vi.stubGlobal('fetch', async () => new Response(null, { status }));
  expect(await subscribeToProductUpdates(email, pattern)).toBe(expected);
});

test('reports a failed subscription when the connection fails', async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed');
  });
  expect(await subscribeToProductUpdates(email, pattern)).toBe('failed');
});

test.each([
  [false, { invalid: true, error: 'Please enter a valid email address.' }],
  [true, { invalid: false, error: 'Something went wrong. Please try again.' }],
])('after a failed request, a draft valid=%s shows its own feedback', (draftIsValid, expected) => {
  expect(subscriptionFeedback('failed', draftIsValid)).toEqual(expected);
});

test.each(['subscribed', 'failed', 'invalid'] as const)(
  'a %s submission leaves an address typed meanwhile without its confirmation or error',
  (result) => {
    const status = statusAfterSubmission(result, 'a@example.com', 'b@example.com');

    expect(status).not.toBe('subscribed');
    expect(subscriptionFeedback(status, true)).toEqual({ invalid: false, error: undefined });
    expect(subscriptionFeedback(status, false)).toEqual({ invalid: false, error: undefined });
    expect(statusAfterSubmission(result, 'a@example.com', 'a@example.com')).toBe(result);
  },
);
