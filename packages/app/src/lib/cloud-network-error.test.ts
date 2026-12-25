import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cloudLoadErrorMessage, isCloudNetworkError } from './cloud-network-error';
import { ResourceError } from './data/resource-error';

describe('cloud network error messages', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { pathname: '/test-workspace/test-brain' } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.each([
    'Failed to fetch',
    'Load failed',
    'NetworkError when attempting to fetch resource.',
    'Failed to fetch (cloud.example)',
    'Load failed (cloud.example)',
    'NetworkError when attempting to fetch resource. (cloud.example)',
    'Failed to fetch (127.0.0.1:35027)',
    'Load failed (127.0.0.1:35027)',
    'NetworkError when attempting to fetch resource. (127.0.0.1:35027)',
  ])('recognizes the network failure "%s"', (message) => {
    expect(isCloudNetworkError(new TypeError(message))).toBe(true);
  });

  test.each([
    'Invalid URL (cloud.example:443)',
    'Request failed: Failed to fetch (cloud.example)',
    'Failed to fetch (cloud.example) after retry',
    'Failed to fetch ()',
    'Failed to fetch (cloud example)',
  ])('rejects the different failure "%s"', (message) => {
    expect(isCloudNetworkError(new TypeError(message))).toBe(false);
  });

  test('rejects a non-network error with the same message', () => {
    expect(isCloudNetworkError(new Error('Failed to fetch (cloud.example)'))).toBe(false);
  });

  test.each([
    { source: 'api', shown: 'words of the failure' },
    { source: 'client', shown: 'words of the failure' },
    { source: 'response', shown: 'Failed to load backlinks' },
    { source: 'gateway', shown: 'Failed to load backlinks' },
    { source: 'transport', shown: 'Failed to load backlinks' },
    { source: 'unknown', shown: 'Failed to load backlinks' },
  ] as const)('a load that failed at the $source shows "$shown"', ({ source, shown }) => {
    const failure = new ResourceError('words of the failure', { status: null, source });
    expect(cloudLoadErrorMessage(failure, 'Failed to load backlinks')).toBe(shown);
  });
});
