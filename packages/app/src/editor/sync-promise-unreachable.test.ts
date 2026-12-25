import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type CloudConnection,
  createCloudConnectionMonitor,
  SLOW_ANSWER_GRACE_MS,
} from '@/lib/cloud-connection';
import { fakeBrowserNetwork, fakeCloudSocket } from '@/lib/cloud-connection.test-helper';
import {
  emitProviderEvent,
  UNCONNECTED_SOCKET,
} from '@/test-utils/hocuspocus-provider.test-helper';
import { getCollector } from '../lib/perf/collector';

const connection = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let current: CloudConnection = 'synced';
  return {
    current: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: CloudConnection) {
      current = next;
      for (const listener of listeners) listener();
    },
    reset() {
      current = 'synced';
      listeners.clear();
    },
  };
});

vi.mock('@/lib/cloud-connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection')>()),
  cloudConnection: () => connection.current(),
  subscribeCloudConnection: (listener: () => void) => connection.subscribe(listener),
}));

vi.mock('@/lib/collaboration-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/collaboration-session')>()),
  isPhysicalCollaborationClose: (_provider: unknown, event: { code: number }) =>
    event.code === 1006,
}));

const {
  __resetSyncPromiseCache,
  awaitPageAnswer,
  PreSyncDisconnectError,
  registerLocalCopy,
  SyncTimeoutError,
  syncPromise,
  syncPromiseHasResolved,
  trackSyncFailure,
} = await import('./sync-promise');

const providers: HocuspocusProvider[] = [];

function makeProvider(documentPath: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    ...UNCONNECTED_SOCKET,
    name: documentPath,
  });
  providers.push(provider);
  return provider;
}

function dropTransport(provider: HocuspocusProvider): void {
  emitProviderEvent(provider, 'close', { event: { code: 1006, reason: '', wasClean: false } });
}

function closeDocument(provider: HocuspocusProvider): void {
  emitProviderEvent(provider, 'close', { event: { code: 1000, reason: '' } });
}

function marksSince(before: number, name: string) {
  return (getCollector()?.marks.toArray() ?? [])
    .slice(before)
    .filter((mark) => mark.name === name)
    .map((mark) => mark.properties);
}

function markCount(): number {
  return getCollector()?.marks.toArray().length ?? 0;
}

function outcomeOf(promise: Promise<void>): { settled: boolean; error: unknown } {
  const state: { settled: boolean; error: unknown } = { settled: false, error: undefined };
  promise.then(
    () => {
      state.settled = true;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

beforeEach(() => {
  connection.reset();
  vi.stubGlobal('window', {
    location: { pathname: '/projects/p1/' },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.useFakeTimers();
  __resetSyncPromiseCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetSyncPromiseCache();
  for (const provider of providers.splice(0)) provider.destroy();
});

test('a page with a saved copy opens from it at once, whatever the connection is doing', async () => {
  for (const state of ['connecting', 'synced', 'slow', 'reconnecting', 'offline'] as const) {
    connection.set(state);
    const provider = makeProvider(`saved-${state}`);
    registerLocalCopy(`saved-${state}`, provider, Promise.resolve(true));
    const opened = syncPromise(`saved-${state}`, provider);
    await vi.advanceTimersByTimeAsync(0);

    expect(syncPromiseHasResolved(`saved-${state}`), state).toBe(true);
    await expect(opened).resolves.toBeUndefined();
  }
});

describe('a page with no saved copy keeps its skeleton until the connection is offline', () => {
  test.each(['connecting', 'slow', 'reconnecting'] as const)(
    'while %s it opens when the server answers late, and fails at 30 s when it does not',
    async (state) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      connection.set(state);
      const answered = makeProvider('answered');
      const opened = syncPromise('answered', answered);
      const before = markCount();
      const unanswered = outcomeOf(syncPromise('unanswered', makeProvider('unanswered')));

      await vi.advanceTimersByTimeAsync(25_000);
      expect(syncPromiseHasResolved('answered')).toBe(false);
      emitProviderEvent(answered, 'synced', { state: true });
      await expect(opened).resolves.toBeUndefined();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(unanswered.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(unanswered.error).toBeInstanceOf(SyncTimeoutError);
      expect(unanswered.error).toMatchObject({
        documentPath: 'unanswered',
        elapsedMs: 30_000,
        savedCopy: 'none',
      });
      expect(marksSince(before, 'ok/sync/reject')).toEqual([
        expect.objectContaining({
          documentPath: 'unanswered',
          reason: 'timeout',
          socketStatus: WebSocketStatus.Disconnected,
          connection: state,
        }),
      ]);
    },
  );

  test('a document close before sync does not end the wait until the connection goes offline, and is recorded', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = makeProvider('closed-document');
    const before = markCount();
    const outcome = outcomeOf(syncPromise('closed-document', provider));

    closeDocument(provider);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(outcome.settled).toBe(false);
    expect(marksSince(before, 'ok/sync/close-held')).toEqual([
      expect.objectContaining({ documentPath: 'closed-document', connection: 'synced' }),
    ]);

    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a page prewarmed and closed before it opened waits too, and says so once the connection goes offline', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = makeProvider('prewarmed-closed');
    trackSyncFailure('prewarmed-closed', provider);
    closeDocument(provider);
    const outcome = outcomeOf(syncPromise('prewarmed-closed', provider));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome.settled).toBe(false);

    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
  });

  test('going offline says the page is not saved here at once, and records the connection rather than a socket close', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    connection.set('reconnecting');
    const provider = makeProvider('went-offline');
    const before = markCount();
    const outcome = outcomeOf(syncPromise('went-offline', provider));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(outcome.settled).toBe(false);

    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
    expect(outcome.error).toMatchObject({ savedCopy: 'none' });
    const [rejection] = marksSince(before, 'ok/sync/reject');
    expect(rejection).toMatchObject({
      documentPath: 'went-offline',
      reason: 'server-unreachable',
      socketStatus: WebSocketStatus.Disconnected,
      connection: 'offline',
    });
    expect(rejection).not.toHaveProperty('closeCode');
  });
});

test('a page whose saved copy could not be used says so, whether it fails at the timeout, on going offline or on opening offline', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const waiting = makeProvider('unusable-timeout');
  registerLocalCopy('unusable-timeout', waiting, Promise.resolve(false));
  const timedOut = outcomeOf(syncPromise('unusable-timeout', waiting));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(timedOut.error).toBeInstanceOf(SyncTimeoutError);
  expect(timedOut.error).toMatchObject({ savedCopy: 'unusable' });

  connection.set('synced');
  const leaving = makeProvider('unusable-going-offline');
  registerLocalCopy('unusable-going-offline', leaving, Promise.resolve(false));
  const left = outcomeOf(syncPromise('unusable-going-offline', leaving));
  closeDocument(leaving);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(left.settled).toBe(false);
  connection.set('offline');
  await vi.advanceTimersByTimeAsync(0);
  const offline = makeProvider('unusable-offline');
  registerLocalCopy('unusable-offline', offline, Promise.resolve(false));
  const refused = outcomeOf(syncPromise('unusable-offline', offline));
  await vi.advanceTimersByTimeAsync(0);
  for (const { error } of [left, refused]) {
    expect(error).toBeInstanceOf(PreSyncDisconnectError);
    expect(error).toMatchObject({ savedCopy: 'unusable' });
  }
});

describe("the open page's awaited answer", () => {
  function connectedMonitor() {
    const monitor = createCloudConnectionMonitor(fakeBrowserNetwork());
    onTestFinished(monitor.dispose);
    const socket = fakeCloudSocket('connected');
    monitor.bindSocket(socket, socket.closedOnPurpose);
    return { monitor, socket };
  }

  function watchPage(
    provider: HocuspocusProvider,
    monitor: ReturnType<typeof connectedMonitor>['monitor'],
  ) {
    const stop = awaitPageAnswer(provider, () => monitor.awaitAnswer('page'));
    onTestFinished(stop);
  }

  test('a page that has not synced makes the connection slow after the grace, and synced once it syncs', async () => {
    const { monitor } = connectedMonitor();
    const provider = makeProvider('opening-page');
    watchPage(provider, monitor);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'page' });

    provider.synced = true;

    expect(monitor.current()).toBe('synced');
  });

  test('a page the server refuses stops counting as an awaited answer', async () => {
    const { monitor } = connectedMonitor();
    const provider = makeProvider('refused-page');
    trackSyncFailure('refused-page', provider);
    watchPage(provider, monitor);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.current()).toBe('slow');

    emitProviderEvent(provider, 'authenticationFailed', {
      reason: COLLABORATION_REJECTION.documentOpenTooLarge,
    });

    expect(monitor.current()).toBe('synced');
  });

  test('a page refused before it is watched never counts as an awaited answer', async () => {
    const { monitor } = connectedMonitor();
    const provider = makeProvider('refused-first');
    trackSyncFailure('refused-first', provider);
    emitProviderEvent(provider, 'authenticationFailed', {
      reason: COLLABORATION_REJECTION.documentNotText,
    });
    watchPage(provider, monitor);

    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(monitor.current()).toBe('synced');
  });

  test('a page whose open timed out stops counting as an awaited answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { monitor } = connectedMonitor();
    const provider = makeProvider('timed-out-page');
    void syncPromise('timed-out-page', provider).catch(() => {});
    watchPage(provider, monitor);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.current()).toBe('slow');

    await vi.advanceTimersByTimeAsync(30_000);

    expect(monitor.current()).toBe('synced');
  });

  test('a synced page that loses its socket holds the reconnect until it syncs again', async () => {
    const { monitor, socket } = connectedMonitor();
    const provider = makeProvider('resyncing-page');
    provider.synced = true;
    watchPage(provider, monitor);
    expect(monitor.current()).toBe('synced');

    dropTransport(provider);
    provider.synced = false;
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(monitor.current()).toBe('reconnecting');
    socket.set('connected');
    expect(monitor.current()).toBe('reconnecting');

    provider.synced = true;

    expect(monitor.current()).toBe('synced');
  });
});
