import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { subscribeAccountSignOut } from '@/lib/account-sign-out';
import { isolateBroadcastChannels } from '@/test-utils/broadcast-channels.test-helper';

const cleanup: Array<() => void> = [];

beforeEach(() => {
  isolateBroadcastChannels();
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('sessionStorage', memoryStorage());
});

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

function outcomesToldToAnotherTab(): boolean[] {
  const outcomes: boolean[] = [];
  cleanup.push(
    subscribeAccountSignOut((waitUntilSettled) => {
      void waitUntilSettled(60_000).then(({ signedOut }) => outcomes.push(signedOut));
    }),
  );
  return outcomes;
}

test('withdraws local collaboration and notifies other tabs before sign-out responds, then says it worked', async () => {
  vi.resetModules();
  const { brainSessionCollaborationAllowed } = await import('@/lib/brain-session-ended');
  const { signOutBrowser } = await import('./web-launcher-data');
  const remote = vi.fn();
  cleanup.push(subscribeAccountSignOut(remote));
  const outcomes = outcomesToldToAnotherTab();
  const response = Promise.withResolvers<Response>();
  const fetchRequest = vi.fn(() => {
    expect(brainSessionCollaborationAllowed()).toBe(false);
    return response.promise;
  });
  vi.stubGlobal('fetch', fetchRequest);
  expect(brainSessionCollaborationAllowed()).toBe(true);
  const pending = signOutBrowser();
  expect(fetchRequest).toHaveBeenCalledOnce();
  await expect.poll(() => remote.mock.calls.length).toBe(1);
  expect(brainSessionCollaborationAllowed()).toBe(false);
  vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
  response.resolve(new Response(null, { status: 401 }));
  await pending;
  await expect.poll(() => outcomes).toEqual([true]);
  expect(brainSessionCollaborationAllowed()).toBe(false);
});

test('hands back where to land only once the offline brain pages are deleted', async () => {
  vi.resetModules();
  const { signOutBrowser } = await import('./web-launcher-data');
  const savedPages = new Set(['ok-offline-shell-v1', 'ok-offline-assets-v1']);
  const pagesReleased = Promise.withResolvers<void>();
  vi.stubGlobal('caches', {
    delete: async (name: string) => {
      await pagesReleased.promise;
      return savedPages.delete(name);
    },
  });
  vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 401 })),
  );
  let landing: string | null | undefined;
  const pending = signOutBrowser().then((href) => {
    landing = href;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(landing).toBeUndefined();

  pagesReleased.resolve();
  await pending;
  expect(landing).not.toBeNull();
  expect([...savedPages]).toEqual(['ok-offline-assets-v1']);
});

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
  };
}

test.each([
  ['the request cannot be sent', async () => Promise.reject(new TypeError('Failed to fetch'))],
  ['the server fails it', async () => new Response('down', { status: 503 })],
  ['the server cannot confirm it', async () => Response.json({ success: false })],
])('keeps the account signed in and tells other tabs so when %s', async (_case, answer) => {
  vi.resetModules();
  const { brainSessionCollaborationAllowed } = await import('@/lib/brain-session-ended');
  const { readLastWorkspace, rememberLastWorkspace } = await import('@/lib/last-open-brain');
  const { installClients } = await import('@/lib/data/clients/installed-clients');
  const { createWebClients } = await import('@/lib/data/clients/web-clients');
  const { signOutBrowser } = await import('./web-launcher-data');
  installClients(
    createWebClients({
      cloudServer: 'https://cloud.example.test' as CloudServer,
      onSignedIn: () => {},
    }),
  );
  const localStorage = memoryStorage();
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', memoryStorage());
  vi.stubGlobal('window', {
    location: { origin: 'https://cloud.example.test' },
    localStorage,
  });
  vi.stubGlobal('caches', { delete: vi.fn(async () => true) });
  vi.stubGlobal('fetch', vi.fn(answer));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  rememberLastWorkspace('user-1', 'workspace-1');
  const outcomes = outcomesToldToAnotherTab();

  await expect(signOutBrowser()).resolves.toBeNull();
  await expect.poll(() => outcomes).toEqual([false]);

  expect(readLastWorkspace('user-1')).toBe('workspace-1');
  expect(brainSessionCollaborationAllowed()).toBe(true);
});
