import { expect, test } from 'vitest';
import { ResourceError, retryTransientOnceWhileOnline } from './resource-error';

test.each([
  { failure: 'a server that is briefly unavailable', status: 503, source: 'api', retried: true },
  { failure: 'a dropped connection', status: null, source: 'transport', retried: true },
  { failure: 'a refusal', status: 404, source: 'api', retried: false },
  { failure: 'a rate limit', status: 429, source: 'api', retried: false },
  { failure: 'a request this window never sent', status: null, source: 'client', retried: false },
] as const)(
  'a resource read that fails with $failure is retried once: $retried',
  ({ status, source, retried }) => {
    const error = new ResourceError('The read failed.', { status, source });
    expect(retryTransientOnceWhileOnline(0, error)).toBe(retried);
    expect(retryTransientOnceWhileOnline(1, error)).toBe(false);
  },
);
