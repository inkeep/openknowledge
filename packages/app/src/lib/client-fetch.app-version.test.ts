import { afterEach, expect, test, vi } from 'vitest';
import { isAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { installClientFetchWrapper } from './client-fetch';

vi.mock('@/lib/client-version', () => ({
  BROWSER_RUNTIME_VERSION: '0.85.1',
  browserClientVersionHeaders: () => ({}),
}));

afterEach(() => {
  resetAppUpdateRequiredForTests();
  vi.unstubAllGlobals();
});

test('a Cloud brain request names the known app version, and a minimum-version refusal requires the update', async () => {
  const network = vi.fn<typeof fetch>(
    async () =>
      new Response('{}', { status: 409, headers: { 'openknowledge-min-app-version': '0.86.0' } }),
  );
  vi.stubGlobal('window', {
    fetch: network,
    location: {
      origin: 'http://localhost:5173',
      pathname: '/projects/abcdef01-2345-4234-8234-123456789012/',
    },
  });
  installClientFetchWrapper();

  await window.fetch('/api/test-rescan-files', { method: 'POST' });

  const headers = new Headers(network.mock.calls[0]?.[1]?.headers);
  expect(headers.get('openknowledge-cloud-app-version')).toBe('0.85.1');
  expect(isAppUpdateRequired()).toBe(true);
});
