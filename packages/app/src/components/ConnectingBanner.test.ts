import { expect, test } from 'vitest';
import type { CollabUrlError } from '@/lib/use-collab-url';
import { cloudConnectingCopy, computeBannerMode, describeError } from './ConnectingBanner';

const URL = 'ws://localhost:5173/collab';

test.each([
  {
    when: 'a page that just opened',
    url: null,
    gaveUp: false,
    graceElapsed: false,
    mode: 'hidden',
  },
  {
    when: 'a page still unanswered',
    url: null,
    gaveUp: false,
    graceElapsed: true,
    mode: 'retrying',
  },
  { when: 'an answered page', url: URL, gaveUp: false, graceElapsed: true, mode: 'hidden' },
  { when: 'a page that gave up', url: null, gaveUp: true, graceElapsed: false, mode: 'terminal' },
])('$when shows the $mode banner', ({ url, gaveUp, graceElapsed, mode }) => {
  expect(computeBannerMode(url, gaveUp, graceElapsed)).toBe(mode);
});

test.each<[CollabUrlError, string]>([
  [{ kind: 'error', code: 'network' }, 'network error'],
  [{ kind: 'error', code: 'invalid-body' }, 'The server returned invalid connection information'],
  [{ kind: 'error', code: 404 }, 'The server returned HTTP 404'],
])('a local server that failed with %j is described as: %s', (error, description) => {
  expect(describeError(error)).toBe(description);
});

test.each<[CollabUrlError | null, string]>([
  [null, 'Connecting to the cloud…'],
  [{ kind: 'error', code: 'network' }, "Can't reach the cloud. Retrying automatically."],
  [{ kind: 'error', code: 503 }, "Can't reach the cloud. Retrying automatically."],
  [{ kind: 'error', code: 401 }, "You're signed out of this brain. Sign in again to reconnect."],
  [{ kind: 'error', code: 403 }, "Can't reach the cloud. Retrying automatically."],
])('a cloud window whose last answer was %j says: %s', (error, copy) => {
  expect(cloudConnectingCopy(error)).toBe(copy);
});
