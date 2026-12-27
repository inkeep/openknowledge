import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  cloudLoadErrorMessage,
  isCloudNetworkError,
  silenceMeansOffline,
} from './cloud-network-error';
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
    'Failed to fetch (127.0.0.1:35027)',
  ])('recognizes the network failure "%s"', (message) => {
    expect(isCloudNetworkError(new TypeError(message))).toBe(true);
  });

  test.each([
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
    { limit: 'the client’s own limit', message: 'Request timed out after 30000ms', offline: true },
    { limit: 'a shorter limit of its caller', message: 'signal timed out', offline: false },
  ])(
    'a read that asks again and hears nothing within $limit is offline: $offline',
    async ({ message, offline }) => {
      const silence = new DOMException(message, 'TimeoutError');
      const failure: unknown = await Promise.reject(silence)
        .catch(silenceMeansOffline)
        .then(undefined, (error: unknown) => error);

      expect(isCloudNetworkError(failure)).toBe(offline);
    },
  );

  test('a read of a brain on this computer keeps its own failure when nothing answers', async () => {
    vi.stubGlobal('window', { location: { pathname: '/' } });
    const silence = new DOMException('Request timed out after 30000ms', 'TimeoutError');
    await expect(Promise.reject(silence).catch(silenceMeansOffline)).rejects.toBe(silence);
    expect(cloudLoadErrorMessage(silence, 'Failed to load hubs')).toBe(
      'The server is unavailable right now. Try again in a moment.',
    );
  });

  test('a load that nobody answered neither promises to load again nor sets off a retry by its words', () => {
    const silence = new DOMException('Request timed out after 30000ms', 'TimeoutError');
    const shown = cloudLoadErrorMessage(silence, 'Failed to load hubs');
    expect(shown).toBe("You're offline or can't reach the cloud. Reconnect and try again.");
    expect([silence, shown].map(isCloudNetworkError)).toEqual([false, false]);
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
