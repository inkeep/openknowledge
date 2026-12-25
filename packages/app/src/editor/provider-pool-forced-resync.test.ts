import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  AUTH_FRAME,
  fakeCollabSockets,
  SYNC_FRAME,
  serverMessage,
} from '../lib/fake-collab-socket.test-helper';
import { QUIET_SOCKET_RESYNC_MS, SETTLED_RESYNC_INTERVAL_MS } from './forced-resync';
import { FORCE_SYNC_INTERVAL_MS, ProviderPool } from './provider-pool.test-helper';

const eventually = <Value>(check: () => Value) => vi.waitFor(check, { timeout: 10_000 });
const CLOSE_MESSAGE = 7;
const collab = { ...fakeCollabSockets() };
let pool: ProviderPool;

beforeEach(() => {
  Object.assign(collab, fakeCollabSockets());
  vi.stubGlobal('WebSocket', collab.Socket);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});

afterEach(() => {
  pool.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function sleepingServer() {
  const liveness = new CollaborationLiveness({ start: () => {}, stop: () => {} });
  liveness.setMode('ping');
  return liveness;
}

async function openPage(liveness?: CollaborationLiveness) {
  pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    liveness,
    accountId: 'account-a',
    storageNamespace: 'brain',
  });
  const page = pool.open('notes');
  if (page?.kind !== 'active') throw new Error('expected an open page');
  pool.setActive('notes');
  await eventually(() => collab.latest());
  return page;
}

test.each([
  { state: 'settled', synced: true, silent: false, asks: 1, of: SETTLED_RESYNC_INTERVAL_MS },
  {
    state: 'settled, on a silent connection',
    synced: true,
    silent: true,
    asks: 1,
    of: QUIET_SOCKET_RESYNC_MS + FORCE_SYNC_INTERVAL_MS,
  },
  {
    state: 'never confirmed',
    synced: false,
    silent: false,
    asks: 3,
    of: FORCE_SYNC_INTERVAL_MS * 3,
  },
  {
    state: 'settled, on a server that sleeps',
    synced: true,
    silent: true,
    sleeps: true,
    asks: 0,
    of: SETTLED_RESYNC_INTERVAL_MS * 3,
  },
])(
  'a page that is $state asks for the server’s state $asks times in $of ms, even with no tab showing it',
  async ({ synced, silent, sleeps, asks, of }) => {
    const { provider } = await openPage(sleeps ? sleepingServer() : undefined);
    pool.setActivityPaths(new Set());
    const socket = provider.configuration.websocketProvider;
    provider.synced = synced;
    provider.unsyncedChanges = 0;
    const asked = vi.spyOn(provider, 'forceSync').mockImplementation(() => {
      socket.lastMessageReceived = Date.now();
    });
    socket.lastMessageReceived = Date.now();

    for (let elapsed = 0; elapsed < of; elapsed += 1_000) {
      if (!silent) socket.lastMessageReceived = Date.now();
      vi.advanceTimersByTime(1_000);
    }

    expect(asked).toHaveBeenCalledTimes(asks);
  },
);

test.each([
  { server: 'a server that sleeps', liveness: sleepingServer },
  { server: 'any other server', liveness: () => undefined },
])(
  'a page that $server closed asks for its state right after signing in again',
  async ({ liveness }) => {
    const page = await openPage(liveness());
    const socket = collab.latest();
    socket.open();
    await eventually(() => expect(socket.sentKinds()).toContain(SYNC_FRAME));
    const before = socket.sentKinds().length;

    socket.receive(serverMessage(page.provider.effectiveName, CLOSE_MESSAGE, 'Document unloaded'));
    await eventually(() => expect(socket.sentKinds().slice(before)).toContain(AUTH_FRAME));
    await eventually(() => expect(page.serverDrivenCloseReauthInFlight).toBe(false));

    const asked = socket.sentKinds().slice(before);
    expect(asked.slice(asked.lastIndexOf(AUTH_FRAME), asked.lastIndexOf(AUTH_FRAME) + 2)).toEqual([
      AUTH_FRAME,
      SYNC_FRAME,
    ]);
  },
);
