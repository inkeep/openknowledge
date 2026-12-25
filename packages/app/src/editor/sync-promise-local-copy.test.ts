import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import type { CloudConnection } from '@/lib/cloud-connection';
import {
  emitProviderEvent,
  emitSocketEvent,
  UNCONNECTED_SOCKET,
} from '@/test-utils/hocuspocus-provider.test-helper';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { ClientOutdatedError, SyncPageSizeError } from './document-refusals';
import {
  __resetSyncPromiseCache,
  forgetLocalCopy,
  PreSyncDisconnectError,
  registerLocalCopy,
  SyncAccessError,
  SyncTimeoutError,
  syncPromise,
  syncPromiseHasResolved,
  trackSyncFailure,
} from './sync-promise';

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

const providers: HocuspocusProvider[] = [];

function makeProvider(documentPath: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    ...UNCONNECTED_SOCKET,
    name: documentPath,
  });
  providers.push(provider);
  return provider;
}

function closeBeforeSync(provider: HocuspocusProvider, code = 1006): void {
  emitProviderEvent(provider, 'close', { event: { code, reason: 'offline', wasClean: false } });
}

function settledOutcome(promise: Promise<void>): { settled: boolean; error: unknown } {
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

function stubCloudWindow(): void {
  vi.stubGlobal('window', {
    location: { pathname: '/projects/p1/' },
    addEventListener() {},
    dispatchEvent() {},
    removeEventListener() {},
    CustomEvent: class {
      readonly type: string;
      readonly init?: { detail?: unknown };
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.init = init;
      }
    },
  });
}

beforeEach(() => {
  connection.reset();
  stubCloudWindow();
  __resetSyncPromiseCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetSyncPromiseCache();
  for (const provider of providers.splice(0)) provider.destroy();
});

describe('opening a document from its saved copy when the server is unreachable', () => {
  test('does not let a superseded timeout reject after the local-copy wait', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
    try {
      const provider = session.createProvider({ name: 'superseded-local-copy-timeout' });
      providers.push(provider);
      const ready = Promise.withResolvers<boolean>();
      registerLocalCopy('superseded-local-copy-timeout', provider, ready.promise);
      const opened = syncPromise('superseded-local-copy-timeout', provider);
      const outcome = settledOutcome(opened);
      const event = { code: 1006, reason: '', wasClean: false };

      await vi.advanceTimersByTimeAsync(30_000);
      emitSocketEvent(session.websocket, 'close', { event });
      emitProviderEvent(provider, 'close', { event });
      ready.resolve(false);
      await vi.advanceTimersByTimeAsync(3_000);

      expect(outcome.settled).toBe(false);
      emitProviderEvent(provider, 'synced', { state: true });
      await expect(opened).resolves.toBeUndefined();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  test('a local brain ignores its saved copy and reports the sync timeout', async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('navigator', { onLine: false });
    vi.useFakeTimers();
    const provider = makeProvider('local-project-timeout');
    registerLocalCopy('local-project-timeout', provider, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(0);
    const opened = syncPromise('local-project-timeout', provider);
    const settled = opened.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled, 'a local page needs no internet').toBeInstanceOf(SyncTimeoutError);
    expect(syncPromiseHasResolved('local-project-timeout')).toBe(false);
  });

  test.each(['had already loaded', 'is still loading'])(
    'a page that loses its connection while offline opens from a saved copy that %s, whether it lost it before or during the wait',
    async (copy) => {
      connection.set('offline');
      for (const [documentPath, closesFirst] of [
        ['closed-before', true],
        ['closed-during', false],
      ] as const) {
        const provider = makeProvider(documentPath);
        const ready = Promise.withResolvers<boolean>();
        trackSyncFailure(documentPath, provider);
        registerLocalCopy(documentPath, provider, ready.promise);
        if (copy === 'had already loaded') ready.resolve(true);
        await Promise.resolve();
        if (closesFirst) closeBeforeSync(provider, 1000);
        const opened = syncPromise(documentPath, provider);
        if (!closesFirst) closeBeforeSync(provider);
        ready.resolve(true);

        await expect(opened).resolves.toBeUndefined();
        expect(syncPromiseHasResolved(documentPath)).toBe(true);
      }
    },
  );

  test('a page without a saved copy goes on waiting for its server while the connection is up, though the browser reports offline', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: false });
    const provider = makeProvider('browser-reports-offline');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const opened = syncPromise('browser-reports-offline', provider);
    const outcome = settledOutcome(opened);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome.settled).toBe(false);

    emitProviderEvent(provider, 'synced', { state: true });
    await expect(opened).resolves.toBeUndefined();
  });

  test('a prewarmed document refused before opening never shows its saved copy', async () => {
    const provider = makeProvider('prewarmed-refused');
    trackSyncFailure('prewarmed-refused', provider);
    registerLocalCopy('prewarmed-refused', provider, Promise.resolve(true));
    await Promise.resolve();
    closeBeforeSync(provider, 4403);
    await expect(syncPromise('prewarmed-refused', provider)).rejects.toBeInstanceOf(
      SyncAccessError,
    );
  });

  test('refused access never falls back to the saved copy', async () => {
    const provider = makeProvider('revoked');
    registerLocalCopy('revoked', provider, Promise.resolve(true));
    await Promise.resolve();
    const opened = syncPromise('revoked', provider);
    closeBeforeSync(provider, 4403);
    await expect(opened).rejects.toBeInstanceOf(SyncAccessError);
  });

  test('a saved copy registered for an older provider is ignored', async () => {
    const stale = makeProvider('replaced');
    const current = makeProvider('replaced');
    registerLocalCopy('replaced', stale, Promise.resolve(true));
    await Promise.resolve();
    const opened = syncPromise('replaced', current);
    closeBeforeSync(current);
    connection.set('offline');
    await expect(opened).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a forgotten saved copy is no longer used', async () => {
    const provider = makeProvider('forgotten');
    registerLocalCopy('forgotten', provider, Promise.resolve(true));
    await Promise.resolve();
    forgetLocalCopy('forgotten', provider);
    const opened = syncPromise('forgotten', provider);
    closeBeforeSync(provider);
    connection.set('offline');
    await expect(opened).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a saved copy that finishes loading while a connected server is still syncing opens as soon as it loads', async () => {
    vi.useFakeTimers();
    const provider = makeProvider('slow-copy');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const ready = Promise.withResolvers<boolean>();
    registerLocalCopy('slow-copy', provider, ready.promise);
    const opened = syncPromise('slow-copy', provider);
    await vi.advanceTimersByTimeAsync(500);
    expect(syncPromiseHasResolved('slow-copy')).toBe(false);

    ready.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(syncPromiseHasResolved('slow-copy')).toBe(true);
    await expect(opened).resolves.toBeUndefined();
  });
});

test('an offline connection says a page with no saved copy is not saved here even while its socket still reports connected', async () => {
  vi.useFakeTimers();
  connection.set('offline');
  const provider = makeProvider('offline-stale-socket');
  provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
  const state = settledOutcome(syncPromise('offline-stale-socket', provider));

  await vi.advanceTimersByTimeAsync(0);

  expect(state.error).toBeInstanceOf(PreSyncDisconnectError);
});

describe('opening a document in an app too old for the cloud', () => {
  const findTooOld = () =>
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: '1.3.0' });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(resetAppUpdateRequiredForTests);

  test.for([
    { found: 'before it opens', copy: 'no saved copy', foundFirst: true },
    { found: 'while it waits for its server', copy: 'no saved copy', foundFirst: false },
    { found: 'before it opens', copy: 'an unusable saved copy', foundFirst: true },
  ])(
    'a document with $copy is refused as too old at once when that is found $found',
    async ({ copy, foundFirst }) => {
      const provider = makeProvider('too-old');
      if (copy === 'an unusable saved copy')
        registerLocalCopy('too-old', provider, Promise.resolve(false));
      if (foundFirst) findTooOld();
      const outcome = settledOutcome(syncPromise('too-old', provider));
      if (!foundFirst) {
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome.settled).toBe(false);
        findTooOld();
      }

      await vi.advanceTimersByTimeAsync(0);

      expect(outcome.error).toBeInstanceOf(ClientOutdatedError);
    },
  );

  test.for([
    { found: 'before it opens', foundFirst: true },
    { found: 'while it waits for its server', foundFirst: false },
  ])(
    'a saved copy that is still loading opens once it loads when that is found $found',
    async ({ foundFirst }) => {
      const provider = makeProvider('too-old-saved');
      const ready = Promise.withResolvers<boolean>();
      registerLocalCopy('too-old-saved', provider, ready.promise);
      if (foundFirst) findTooOld();
      const opened = syncPromise('too-old-saved', provider);
      await vi.advanceTimersByTimeAsync(0);
      if (!foundFirst) findTooOld();

      ready.resolve(true);

      await expect(opened).resolves.toBeUndefined();
    },
  );

  test.for([
    { closed: 'before the document opens', closedFirst: true },
    { closed: 'while the document waits', closedFirst: false },
  ])(
    'a saved copy that loads slowly still opens after the server closes $closed',
    async ({ closedFirst }) => {
      const provider = makeProvider('too-old-slow-copy');
      const ready = Promise.withResolvers<boolean>();
      trackSyncFailure('too-old-slow-copy', provider);
      registerLocalCopy('too-old-slow-copy', provider, ready.promise);
      findTooOld();
      if (closedFirst) closeBeforeSync(provider, 1000);
      const outcome = settledOutcome(syncPromise('too-old-slow-copy', provider));
      if (!closedFirst) closeBeforeSync(provider, 1000);
      await vi.advanceTimersByTimeAsync(5_000);

      ready.resolve(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(outcome).toEqual({ settled: true, error: undefined });
    },
  );
});

test.each(['offline', 'slow-server'] as const)(
  'a late page-size refusal replaces a fulfilled %s local-copy gate without losing edits',
  async (mode) => {
    vi.useFakeTimers();
    if (mode === 'offline') connection.set('offline');
    const provider = makeProvider(`late-size-${mode}`);
    if (mode === 'slow-server')
      provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const name = provider.configuration.name;
    const doc = provider.document;
    doc.getText('source').insert(0, 'Saved copy with an unsent edit\n');
    const unsynced = provider.unsyncedChanges;
    expect(unsynced).toBeGreaterThan(0);
    trackSyncFailure(name, provider);
    registerLocalCopy(name, provider, Promise.resolve(true));
    const local = syncPromise(name, provider);
    await vi.advanceTimersByTimeAsync(0);
    await expect(local).resolves.toBeUndefined();
    emitProviderEvent(provider, 'authenticationFailed', {
      reason: COLLABORATION_REJECTION.documentOpenTooLarge,
    });
    const refused = syncPromise(name, provider);
    await expect(refused).rejects.toBeInstanceOf(SyncPageSizeError);
    expect(refused).not.toBe(local);
    expect(syncPromiseHasResolved(name)).toBe(false);
    expect(provider.document).toBe(doc);
    expect(doc.getText('source').toString()).toBe('Saved copy with an unsent edit\n');
    expect(provider.unsyncedChanges).toBe(unsynced);
    emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
    const recovered = syncPromise(name, provider);
    emitProviderEvent(provider, 'synced', { state: true });
    await expect(recovered).resolves.toBeUndefined();
    expect(syncPromiseHasResolved(name)).toBe(true);
    expect(provider.document).toBe(doc);
  },
);
