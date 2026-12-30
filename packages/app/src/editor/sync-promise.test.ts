import { HocuspocusProvider } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  emitProviderEvent,
  emitSocketEvent,
  UNCONNECTED_SOCKET,
} from '@/test-utils/hocuspocus-provider.test-helper';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { getCollector } from '../lib/perf/collector';
import {
  __coldMountSpanCount,
  __resetColdMountSpans,
  emitColdMountChild,
} from '../lib/perf/otel-spans';
import {
  __resetStartupMarksForTest,
  onStartupMark,
  pageListReady,
} from '../lib/perf/startup-marks';
import { SyncCapacityError } from './document-refusals';
import { __resetMountIdRegistry, setMountId } from './mount-id-registry';
import {
  __resetSyncPromiseCache,
  getSyncTimeoutMs,
  invalidateSyncPromise,
  PreSyncDisconnectError,
  retryRefusedOpenNow,
  SyncAccessError,
  SyncBrainOpenFailedError,
  SyncTimeoutError,
  syncPromise,
  syncPromiseHasResolved,
  trackSyncFailure,
  watchRefusedOpenAttempts,
  whenRefusalClears,
} from './sync-promise';

function capacityRefusalOf(promise: Promise<void>): Promise<SyncCapacityError> {
  return promise.then(
    () => Promise.reject(new Error('the open was not refused')),
    (error: unknown) => {
      if (error instanceof SyncCapacityError) return error;
      throw new Error(`the open was refused with ${String(error)}`);
    },
  );
}

function openProvider(documentPath: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({ ...UNCONNECTED_SOCKET, name: documentPath });
  onTestFinished(() => provider.destroy());
  trackSyncFailure(documentPath, provider);
  return provider;
}

function openSession(): CollaborationSession {
  const session = new CollaborationSession(
    'ws://localhost:1/collab',
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: WebSocket },
    },
  );
  onTestFinished(() => session.dispose());
  vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
  return session;
}

function openSessionProvider(
  session: CollaborationSession,
  documentPath: string,
): HocuspocusProvider {
  const provider = session.createProvider({ name: documentPath });
  onTestFinished(() => provider.destroy());
  trackSyncFailure(documentPath, provider);
  return provider;
}

function holdClock(toFake: ('Date' | 'setTimeout' | 'clearTimeout')[]): void {
  vi.useFakeTimers({ toFake });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const refuse = (provider: HocuspocusProvider, reason: string) =>
  emitProviderEvent(provider, 'authenticationFailed', { reason });
const authenticate = (provider: HocuspocusProvider) =>
  emitProviderEvent(provider, 'authenticated', { scope: 'read-write' });
const answer = (provider: HocuspocusProvider) =>
  emitProviderEvent(provider, 'synced', { state: true });
const close = (provider: HocuspocusProvider, code: number) =>
  emitProviderEvent(provider, 'close', { event: { code, reason: 'closed', wasClean: false } });

function dropSocket(session: CollaborationSession, provider: HocuspocusProvider): void {
  const event = { code: 1006, reason: '', wasClean: false };
  emitSocketEvent(session.websocket, 'close', { event });
  emitProviderEvent(provider, 'close', { event });
}

function settledOutcome(promise: Promise<void>): { settled: boolean; error: unknown } {
  const outcome: { settled: boolean; error: unknown } = { settled: false, error: undefined };
  promise.then(
    () => {
      outcome.settled = true;
    },
    (error: unknown) => {
      outcome.settled = true;
      outcome.error = error;
    },
  );
  return outcome;
}

beforeEach(() => {
  __resetSyncPromiseCache();
  __resetMountIdRegistry();
});

afterEach(() => {
  __resetSyncPromiseCache();
  __resetMountIdRegistry();
  vi.unstubAllGlobals();
});

describe('a page opening', () => {
  test('waits on one promise however often it renders, and opens when the server has sent it', async () => {
    const provider = openProvider('page');
    const opening = syncPromise('page', provider);
    expect(syncPromise('page', provider)).toBe(opening);
    expect(syncPromiseHasResolved('page')).toBe(false);

    answer(provider);

    await expect(opening).resolves.toBeUndefined();
    expect(syncPromiseHasResolved('page')).toBe(true);
    expect(syncPromise('page', provider)).toBe(opening);
  });

  test('opens at once when its connection had already synced, and reports first content', async () => {
    __resetStartupMarksForTest();
    onTestFinished(__resetStartupMarksForTest);
    const reported = vi.fn();
    onStartupMark(reported);
    const provider = openProvider('warm');
    provider.synced = true;

    const opening = syncPromise('warm', provider);

    expect(syncPromiseHasResolved('warm')).toBe(true);
    expect(reported.mock.calls).toEqual([['firstContentMs', expect.any(Number)]]);
    await expect(opening).resolves.toBeUndefined();
    expect(syncPromise('warm', provider)).toBe(opening);
  });

  test('reports first content for a Makefile only once the page list says which editor opens it', () => {
    __resetStartupMarksForTest();
    onTestFinished(__resetStartupMarksForTest);
    const reported = vi.fn();
    onStartupMark(reported);
    const provider = openProvider('Makefile');
    provider.synced = true;

    void syncPromise('Makefile', provider);
    expect(reported).not.toHaveBeenCalled();
    pageListReady();

    expect(reported.mock.calls.map(([mark]) => mark)).toEqual([
      'pageListReadyMs',
      'firstContentMs',
    ]);
  });

  test('opens on its synced replacement after a stale render of the retired connection', async () => {
    const retired = openProvider('replaced.md');
    syncPromise('replaced.md', retired);
    invalidateSyncPromise('replaced.md');
    syncPromise('replaced.md', retired);

    const replacement = openProvider('replaced.md');
    replacement.synced = true;
    const outcome = settledOutcome(syncPromise('replaced.md', replacement));
    await Promise.resolve();

    expect(outcome).toEqual({ settled: true, error: undefined });
  });

  test('is not opened by a late sync on the connection it replaced', async () => {
    const retired = openProvider('page');
    const orphaned = settledOutcome(syncPromise('page', retired));
    invalidateSyncPromise('page');
    const provider = openProvider('page');
    const replacement = syncPromise('page', provider);

    answer(retired);
    expect(syncPromiseHasResolved('page')).toBe(false);

    answer(provider);
    await expect(replacement).resolves.toBeUndefined();
    expect(orphaned.settled).toBe(false);
  });
});

describe('a page whose connection closes before it opened', () => {
  test('fails, keeps that failure across renders, and tries again once it is cleared', async () => {
    const provider = openProvider('page');
    const failed = syncPromise('page', provider);

    close(provider, 1006);

    await expect(failed).rejects.toBeInstanceOf(PreSyncDisconnectError);
    await expect(failed).rejects.toMatchObject({ documentPath: 'page' });
    expect(syncPromise('page', provider)).toBe(failed);
    expect(syncPromiseHasResolved('page')).toBe(false);

    invalidateSyncPromise('page');
    const again = openProvider('page');
    const retried = syncPromise('page', again);
    answer(again);

    await expect(retried).resolves.toBeUndefined();
  });

  test.each(['a close', 'a timeout'] as const)(
    'keeps showing a failure from %s when the connection later reports it signed in or synced',
    async (failure) => {
      holdClock(['Date', 'setTimeout', 'clearTimeout']);
      const provider = openProvider('page');
      const failed = syncPromise('page', provider);
      const outcome = settledOutcome(failed);
      if (failure === 'a close') close(provider, 1000);
      await vi.advanceTimersByTimeAsync(failure === 'a close' ? 0 : getSyncTimeoutMs());
      expect(outcome.error).toBeInstanceOf(
        failure === 'a close' ? PreSyncDisconnectError : SyncTimeoutError,
      );

      authenticate(provider);
      expect(syncPromise('page', provider)).toBe(failed);
      answer(provider);
      expect(syncPromise('page', provider)).toBe(failed);
    },
  );

  test.each([
    [1000, PreSyncDisconnectError],
    [1008, SyncAccessError],
    [4401, SyncAccessError],
    [4403, SyncAccessError],
  ] as const)(
    'with code %i says why, whether it closed before or during the wait',
    async (code, kind) => {
      const early = openProvider('closed-early');
      close(early, code);
      const refused = settledOutcome(syncPromise('closed-early', early));
      await Promise.resolve();
      expect(refused.error).toBeInstanceOf(kind);

      const waiting = openProvider('closed-while-waiting');
      const opening = syncPromise('closed-while-waiting', waiting);
      close(waiting, code);
      await expect(opening).rejects.toBeInstanceOf(kind);
    },
  );

  test('opens when it signed in again after the close', async () => {
    const provider = openProvider('reauthenticated');
    close(provider, 1000);
    authenticate(provider);

    const opening = syncPromise('reauthenticated', provider);
    answer(provider);

    await expect(opening).resolves.toBeUndefined();
  });
});

describe('a page whose socket drops', () => {
  test('before the wait starts stays pending for the reconnect', async () => {
    const session = openSession();
    const provider = openSessionProvider(session, 'transport-drop');
    dropSocket(session, provider);

    const opening = syncPromise('transport-drop', provider);
    const outcome = settledOutcome(opening);
    await Promise.resolve();
    expect(outcome.settled).toBe(false);

    answer(provider);
    await expect(opening).resolves.toBeUndefined();
  });

  test('gets one more full wait to reconnect, however often the socket drops', async () => {
    holdClock(['Date', 'setTimeout', 'clearTimeout']);
    const session = openSession();
    const provider = openSessionProvider(session, 'reconnecting');
    const outcome = settledOutcome(syncPromise('reconnecting', provider));

    await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() - 10_000);
    dropSocket(session, provider);
    await vi.advanceTimersByTimeAsync(5_000);
    dropSocket(session, provider);

    await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() - 6_000);
    expect(outcome.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(outcome.error).toBeInstanceOf(SyncTimeoutError);
  });

  test('fails when a sleeping tab wakes past that wait, while pages that had opened stay connected', async () => {
    holdClock(['Date', 'setTimeout', 'clearTimeout']);
    const tab = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    const session = openSession();
    const opened = openSessionProvider(session, 'opened');
    const provider = openSessionProvider(session, 'asleep');
    vi.stubGlobal('document', tab);
    syncPromise('opened', opened);
    answer(opened);
    const outcome = settledOutcome(syncPromise('asleep', provider));
    const wakeAfter = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      tab.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    };
    await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() - 10_000);
    dropSocket(session, provider);

    await wakeAfter(getSyncTimeoutMs() - 1);
    expect(outcome.settled).toBe(false);

    await wakeAfter(1);
    expect(outcome.error).toBeInstanceOf(SyncTimeoutError);
    expect(syncPromiseHasResolved('opened')).toBe(true);
    expect(opened.isAttached).toBe(true);
  });
});

describe('a page the server refuses', () => {
  test.each([
    [COLLABORATION_REJECTION.documentNotText, 'SyncNotTextError'],
    [COLLABORATION_REJECTION.documentOpenTooLarge, 'SyncPageSizeError'],
    [COLLABORATION_REJECTION.documentOpenFailed, 'SyncPageOpenError'],
    [COLLABORATION_REJECTION.projectOpenFailed, 'SyncProjectOpenFailedError'],
    [COLLABORATION_REJECTION.residentLimit, 'SyncCapacityError'],
    [COLLABORATION_REJECTION.editAccessRequired, 'SyncEditAccessError'],
    [
      `${COLLABORATION_REJECTION.editAccessRequired}:insufficient_role,workspace_read_only`,
      'SyncEditAccessError',
    ],
    ['Unauthorized', 'SyncAccessError'],
    ['principal_mismatch', 'SyncAccessError'],
    ['doc-deleted', 'DocumentNotFoundError'],
    ['client-outdated', 'ClientOutdatedError'],
  ])(
    'for %s fails as %s, whether the refusal came before or during the wait, and not as the close that follows',
    async (reason, name) => {
      const early = openProvider('refused-early');
      refuse(early, reason);
      close(early, 1000);
      await expect(syncPromise('refused-early', early)).rejects.toMatchObject({
        name,
        documentPath: 'refused-early',
      });

      const waiting = openProvider('refused-while-waiting');
      const opening = syncPromise('refused-while-waiting', waiting);
      refuse(waiting, reason);
      close(waiting, 1000);
      await expect(opening).rejects.toMatchObject({ name, documentPath: 'refused-while-waiting' });
    },
  );

  test('for edit access is still an access refusal to whoever shows it', async () => {
    const provider = openProvider('locked.md');
    refuse(provider, COLLABORATION_REJECTION.editAccessRequired);

    await expect(syncPromise('locked.md', provider)).rejects.toBeInstanceOf(SyncAccessError);
  });

  test.each(['authenticated', 'synced'] as const)(
    'opens again without being asked when the connection reports %s',
    async (event) => {
      const provider = openProvider('recovering');
      refuse(provider, 'Access refused');
      const refused = syncPromise('recovering', provider);
      await expect(refused).rejects.toBeInstanceOf(SyncAccessError);

      if (event === 'authenticated') authenticate(provider);
      else answer(provider);

      const recovered = syncPromise('recovering', provider);
      expect(recovered).not.toBe(refused);
      answer(provider);
      await expect(recovered).resolves.toBeUndefined();
    },
  );

  test('opens when it was let in again before the page asked', async () => {
    const provider = openProvider('early-authenticated');
    refuse(provider, 'Access refused');
    authenticate(provider);

    const opening = syncPromise('early-authenticated', provider);
    answer(provider);

    await expect(opening).resolves.toBeUndefined();
  });

  test.each(['server-instance-mismatch:next', 'doc-lineage-mismatch:next', 'rename-redirect:next'])(
    'with the redirect %s keeps waiting for the pool to recover it, through the close that follows',
    async (reason) => {
      const early = openProvider('redirected-early');
      refuse(early, reason);
      close(early, 1008);
      const waiting = openProvider('redirected-while-waiting');
      const openings = [
        syncPromise('redirected-early', early),
        syncPromise('redirected-while-waiting', waiting),
      ];
      const outcomes = openings.map(settledOutcome);
      refuse(waiting, reason);
      close(waiting, 1008);
      await Promise.resolve();
      expect(outcomes.map(({ settled }) => settled)).toEqual([false, false]);

      answer(early);
      answer(waiting);

      await expect(Promise.all(openings)).resolves.toHaveLength(2);
    },
  );

  test.each([
    ['a refusal that was only temporary', COLLABORATION_REJECTION.temporarilyUnavailable, false],
    ['a redirect it recovered from', 'rename-redirect:next', true],
  ] as const)('fails on a close that follows %s', async (_, reason, recovered) => {
    const provider = openProvider('page');
    refuse(provider, reason);
    if (recovered) authenticate(provider);
    close(provider, 1000);

    const outcome = settledOutcome(syncPromise('page', provider));
    await Promise.resolve();
    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
  });
});

describe('what an open leaves for the performance record', () => {
  beforeEach(__resetColdMountSpans);
  afterEach(__resetColdMountSpans);

  function startMount(documentPath: string): HocuspocusProvider {
    setMountId(documentPath, `mount of ${documentPath}`);
    emitColdMountChild(`mount of ${documentPath}`, 'ok.provider-pool.open', {}, Date.now());
    expect(__coldMountSpanCount()).toBe(1);
    return openProvider(documentPath);
  }

  test('a page that opens is timed under its own mount, and its trace ends', async () => {
    const collector = getCollector() ?? expect.unreachable('the collector is on in tests');
    const provider = startMount('timed');
    const before = collector.marks.toArray().length;
    const opening = syncPromise('timed', provider);
    answer(provider);
    await opening;

    const marks = collector.marks.toArray().slice(before);
    expect(marks.map((mark) => mark.name)).toEqual(['ok/sync/create', 'ok/sync/resolve']);
    for (const { properties } of marks)
      expect(properties).toMatchObject({ documentPath: 'timed', mountId: 'mount of timed' });
    expect(marks[1]?.properties).toMatchObject({ warm: false, elapsedMs: expect.any(Number) });
    expect(__coldMountSpanCount()).toBe(0);
  });

  test.each<[string, (provider: HocuspocusProvider) => Promise<void>, object[]]>([
    [
      'a close while it waited',
      (provider) => {
        const opening = syncPromise('failed', provider);
        close(provider, 1006);
        return opening;
      },
      [{ reason: 'pre-sync-disconnect', closeCode: 1006, closeReason: 'closed' }],
    ],
    [
      'a close before it asked',
      (provider) => {
        close(provider, 4403);
        return syncPromise('failed', provider);
      },
      [{ reason: 'pre-sync-disconnect', closeCode: 4403, closeReason: 'closed' }],
    ],
    [
      'a refusal before it asked',
      (provider) => {
        refuse(provider, 'Access refused');
        return syncPromise('failed', provider);
      },
      [],
    ],
    [
      'no answer in time',
      (provider) => {
        const opening = syncPromise('failed', provider);
        vi.advanceTimersByTime(getSyncTimeoutMs());
        return opening;
      },
      [{ reason: 'timeout' }],
    ],
    [
      'a refusal while it waited',
      (provider) => {
        const opening = syncPromise('failed', provider);
        refuse(provider, 'Access refused');
        return opening;
      },
      [],
    ],
  ])(
    'a page that fails from %s ends its trace, and a failed connection is recorded',
    async (_, fail, recorded) => {
      holdClock(['Date', 'setTimeout', 'clearTimeout']);
      const collector = getCollector() ?? expect.unreachable('the collector is on in tests');
      const provider = startMount('failed');
      const before = collector.marks.toArray().length;

      await expect(fail(provider)).rejects.toThrow();

      expect(__coldMountSpanCount()).toBe(0);
      const rejections = collector.marks
        .toArray()
        .slice(before)
        .filter((mark) => mark.name === 'ok/sync/reject');
      expect(rejections.map(({ properties }) => properties)).toEqual(
        recorded.map((record) =>
          expect.objectContaining({
            documentPath: 'failed',
            mountId: 'mount of failed',
            ...record,
          }),
        ),
      );
    },
  );
});

describe('a page refused because the brain is full', () => {
  function refuseForRoom(documentPath: string, provider: HocuspocusProvider) {
    const opening = syncPromise(documentPath, provider);
    refuse(provider, COLLABORATION_REJECTION.residentLimit);
    return { opening, refusal: capacityRefusalOf(opening) };
  }

  test.each(['before', 'during'] as const)(
    '%s the wait keeps waiting for room through another refusal, and tells its watcher once it opens',
    async (timing) => {
      const provider = openProvider('busy');
      if (timing === 'before') refuse(provider, COLLABORATION_REJECTION.residentLimit);
      const opening = syncPromise('busy', provider);
      if (timing === 'during') refuse(provider, COLLABORATION_REJECTION.residentLimit);
      const cleared = vi.fn();
      whenRefusalClears(await capacityRefusalOf(opening), cleared);

      authenticate(provider);
      refuse(provider, COLLABORATION_REJECTION.residentLimit);
      authenticate(provider);
      expect(cleared).not.toHaveBeenCalled();
      expect(syncPromise('busy', provider)).toBe(opening);

      provider.synced = true;
      expect(cleared).toHaveBeenCalledExactlyOnceWith(true);
      await expect(syncPromise('busy', provider)).resolves.toBeUndefined();
    },
  );

  test('keeps waiting through a temporary refusal and a resent token until it syncs', async () => {
    const provider = openProvider('busy');
    const { opening, refusal } = refuseForRoom('busy', provider);
    const cleared = vi.fn();
    whenRefusalClears(await refusal, cleared);

    authenticate(provider);
    refuse(provider, COLLABORATION_REJECTION.temporarilyUnavailable);
    authenticate(provider);
    authenticate(provider);
    expect(cleared).not.toHaveBeenCalled();
    expect(syncPromise('busy', provider)).toBe(opening);

    provider.synced = true;
    expect(cleared).toHaveBeenCalledExactlyOnceWith(true);
  });

  test('shows a later refusal the session does not retry in place of the wait for room', async () => {
    const provider = openProvider('busy');
    const { refusal } = refuseForRoom('busy', provider);
    const cleared = vi.fn();
    whenRefusalClears(await refusal, cleared);

    authenticate(provider);
    refuse(provider, COLLABORATION_REJECTION.projectOpenFailed);

    expect(cleared).toHaveBeenCalledExactlyOnceWith(false);
    await expect(syncPromise('busy', provider)).rejects.toBeInstanceOf(SyncBrainOpenFailedError);
  });

  test('tells a watcher that arrives after it opened at once, and one that stopped watching nothing', async () => {
    const provider = openProvider('busy');
    const { refusal } = refuseForRoom('busy', provider);
    const stopped = vi.fn();
    whenRefusalClears(await refusal, stopped)();
    authenticate(provider);
    provider.synced = true;

    const late = vi.fn();
    whenRefusalClears(await refusal, late);

    expect(late).toHaveBeenCalledExactlyOnceWith(true);
    expect(stopped).not.toHaveBeenCalled();
  });

  test('does not turn into a timeout while it waits', async () => {
    holdClock(['Date', 'setTimeout', 'clearTimeout']);
    const provider = openProvider('busy');
    const { opening } = refuseForRoom('busy', provider);
    const outcome = settledOutcome(opening);

    await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() * 3);
    refuse(provider, COLLABORATION_REJECTION.residentLimit);

    expect(outcome.error).toBeInstanceOf(SyncCapacityError);
    expect(syncPromise('busy', provider)).toBe(opening);
  });

  async function refusedInSession() {
    holdClock(['setTimeout', 'clearTimeout']);
    const provider = openSessionProvider(openSession(), 'busy');
    await Promise.resolve();
    const opening = syncPromise('busy', provider);
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
    return { provider, refusal: await capacityRefusalOf(opening) };
  }

  test('retries at once on the same connection when asked to, and only once', async () => {
    const { provider, refusal } = await refusedInSession();
    const refusedAddress = provider.effectiveName;

    expect(retryRefusedOpenNow(refusal)).toBe(true);

    const retriedAddress = provider.effectiveName;
    expect(retriedAddress).not.toBe(refusedAddress);
    expect(provider.isAttached).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.effectiveName).toBe(retriedAddress);
  });

  test('watched again, reports the retry its session queued while nobody watched', async () => {
    const { provider, refusal } = await refusedInSession();
    const stopShown = watchRefusedOpenAttempts(refusal, () => {});
    expect(retryRefusedOpenNow(refusal)).toBe(true);
    stopShown();
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);

    const revealed = vi.fn();
    onTestFinished(watchRefusedOpenAttempts(refusal, revealed));

    expect(revealed).toHaveBeenLastCalledWith(false);
    expect(retryRefusedOpenNow(refusal)).toBe(true);
  });

  test('reports an attempt under way when its session retries on its own', async () => {
    const { provider, refusal } = await refusedInSession();
    const refusedAddress = provider.effectiveName;
    const attempting = vi.fn();
    onTestFinished(watchRefusedOpenAttempts(refusal, attempting));

    await vi.advanceTimersByTimeAsync(5_000);

    expect(provider.effectiveName).not.toBe(refusedAddress);
    expect(attempting).toHaveBeenLastCalledWith(true);
    expect(retryRefusedOpenNow(refusal)).toBe(false);
  });
});
