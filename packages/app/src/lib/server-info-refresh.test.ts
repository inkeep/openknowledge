import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import type { BrainServerStatus } from '@inkeep/openknowledge-core/public-api';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import {
  BRAIN_SERVER_FACTS,
  BRAIN_SERVER_STATUS,
  leaveBrowserBrain,
  refusedStatus,
  serveBrainServerReads,
  serveBrainServerStatus,
  showBrowserBrain,
} from '@/test-utils/brain-server-reads.test-helper';
import type { ProviderPool } from '../editor/provider-pool';
import { enterLoneFile, switchBrainScope } from './brain-scope';
import { getFolderSync } from './folder-sync-store';
import { getLegacyConflictNoticeSnapshot } from './legacy-conflict-notice';
import {
  getEarlierBrainsNoticeSnapshot,
  getRebuiltBrainNoticeSnapshot,
  getSetAsideBrainNoticeSnapshot,
} from './local-host-upgrade-notices';
import { presentPendingBrain } from './pending-brain-presentation';
import { hasBrainRuntime } from './runtime-profile';
import {
  getAdvertisedServerCapabilities,
  isServerInfoFailed,
  isServerInfoRefused,
  subscribeToServerCapabilities,
} from './server-capabilities-store';
import { readOpeningServerStatus } from './server-info-read';
import {
  createSyncedReconnectGate,
  refreshServerInfo,
  startServerInfoRefresh,
} from './server-info-refresh';
import { __resetStoresWrittenByServerInfoForTests } from './server-info-refresh.test-helper';
import { serverSkillsRevisionReads, subscribeServerSkillsRevision } from './server-skills-revision';
import { subscribeServerVersionChange } from './server-version-store';
import { getUploadLimits } from './upload-limits-store';

function poolDouble(): ProviderPool {
  const used: Pick<
    ProviderPool,
    'setExpectedServerInstanceId' | 'setRecoveryDocumentCreation' | 'observeDiskAckBatch'
  > = {
    setExpectedServerInstanceId: vi.fn(),
    setRecoveryDocumentCreation: vi.fn(),
    observeDiskAckBatch: vi.fn(),
  };
  return used as ProviderPool;
}

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  __resetStoresWrittenByServerInfoForTests();
  showBrowserBrain();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  leaveBrowserBrain();
  __resetStoresWrittenByServerInfoForTests();
});

test('a reconnect is every sync after the first, counted separately for each connection', () => {
  const reconnected: string[] = [];
  const first = createSyncedReconnectGate(() => reconnected.push('first'));
  const second = createSyncedReconnectGate(() => reconnected.push('second'));
  first();
  second();
  expect(reconnected).toEqual([]);
  first();
  first();
  second();
  expect(reconnected).toEqual(['first', 'first', 'second']);
});

describe('refreshServerInfo', () => {
  function appliedToThePage() {
    return {
      folderSync: getFolderSync(),
      uploadLimits: getUploadLimits(),
      conflictNotice: getLegacyConflictNoticeSnapshot(),
      setAsideNotice: getSetAsideBrainNoticeSnapshot(),
      earlierBrainsNotice: getEarlierBrainsNoticeSnapshot(),
      capabilities: getAdvertisedServerCapabilities(),
    };
  }

  test('everything a server reports reaches the page, and a later answer without it takes it back', async () => {
    const folderSync: NonNullable<BrainServerStatus['folderSync']> = {
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    };
    const uploadLimits = {
      maxSize: 20_971_520,
      singlePartMaxSize: 20_971_520,
      basePartSize: 8_388_608,
      maxConcurrentParts: 2,
    };
    const version = { runtimeVersion: '0.83.2', protocolVersion: 2 };
    serveBrainServerReads({
      server: {
        serverInstanceId: 'srv-2',
        ...version,
        uploadLimits,
        serves: { ...BRAIN_SERVER_FACTS.serves, agentThreads: true, linkGraph: false },
      },
      status: {
        folderSync,
        localFiles: true,
        skillsRevision: 'skills-7',
        legacyConflictRecords: true,
        setAsideBrainDatabase: '/state/projects/older/project.sqlite',
        earlierBrainDatabases: ['/state/projects/earlier/project.sqlite'],
      },
    });
    const skillsRevision = vi.fn();
    onTestFinished(subscribeServerSkillsRevision(skillsRevision));
    const pool = poolDouble();
    await refreshServerInfo(pool);
    expect(skillsRevision).toHaveBeenCalledExactlyOnceWith('skills-7', expect.any(Number));
    expect(appliedToThePage()).toEqual({
      folderSync,
      uploadLimits: {
        maxSize: 20_971_520,
        singlePartMaxSize: 20_971_520,
        partSize: 8_388_608,
        maxConcurrentParts: 2,
      },
      conflictNotice: true,
      setAsideNotice: '/state/projects/older/project.sqlite',
      earlierBrainsNotice: ['/state/projects/earlier/project.sqlite'],
      capabilities: {
        brainCapabilities: { localFs: true },
        linkGraph: false,
        agentThreads: true,
        search: { query: true },
      },
    });
    expect(pool.setExpectedServerInstanceId).toHaveBeenCalledExactlyOnceWith('srv-2');
    expect(hasBrainRuntime()).toBe(true);

    const versionChanged = vi.fn();
    onTestFinished(subscribeServerVersionChange(versionChanged));
    serveBrainServerReads();
    await refreshServerInfo(poolDouble());
    expect(appliedToThePage()).toEqual({
      folderSync: null,
      uploadLimits: undefined,
      conflictNotice: false,
      setAsideNotice: undefined,
      earlierBrainsNotice: undefined,
      capabilities: {
        brainCapabilities: { localFs: false },
        linkGraph: true,
        agentThreads: false,
        search: { query: true },
      },
    });
    expect(versionChanged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        loaded: version,
        current: { runtimeVersion: '0.0.0-unknown', protocolVersion: 1 },
      }),
    );
  });

  test('the saved state vectors reach the pool decoded, and one that is not base64 is skipped', async () => {
    const pool = poolDouble();
    serveBrainServerReads({ status: { savedStateVectors: { note: 'AQI=', broken: '%' } } });
    await refreshServerInfo(pool);
    expect(pool.observeDiskAckBatch).toHaveBeenCalledWith({ note: new Uint8Array([1, 2]) });
  });

  test('a brain whose server facts cannot be read applies nothing', async () => {
    const pool = poolDouble();
    vi.stubGlobal('fetch', (url: string) =>
      url.endsWith('/server/status')
        ? Promise.resolve(Response.json({ ...BRAIN_SERVER_STATUS, legacyConflictRecords: true }))
        : Promise.reject(new TypeError('Failed to fetch')),
    );
    expect(await refreshServerInfo(pool)).toBe('unavailable');
    expect(getLegacyConflictNoticeSnapshot()).toBe(false);
    expect(pool.observeDiskAckBatch).not.toHaveBeenCalled();
  });

  test('on the desktop app, a failed status read keeps the rebuilt-brain notice an earlier answer reported', async () => {
    vi.stubGlobal('window', {
      okDesktop: {},
      location: { origin: 'http://localhost', pathname: '/', protocol: 'http:' },
    });
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52001',
        documentName: 'notes',
        fileName: 'notes.md',
        path: '/tmp/notes.md',
      },
      await loneFileDigest('/tmp/notes.md'),
    );
    onTestFinished(() => {
      switchBrainScope({ brainPath: null });
    });
    serveBrainServerReads({ status: { rebuildBackup: '/state/backups/rebuilt.sqlite' } });
    await refreshServerInfo(poolDouble());
    expect(getRebuiltBrainNoticeSnapshot()).toBe('/state/backups/rebuilt.sqlite');

    serveBrainServerStatus(async () => refusedStatus(503, 'SERVICE_UNAVAILABLE'));
    await refreshServerInfo(poolDouble());
    expect(getRebuiltBrainNoticeSnapshot()).toBe('/state/backups/rebuilt.sqlite');
  });

  test('a read that fails leaves the capabilities unanswered and logs its reason without the response body, and an answer clears the failure', async () => {
    const failures = [
      {
        respond: () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
        logged: { reason: 'timeout', status: null },
      },
      {
        respond: () => Promise.reject(new TypeError('Failed to fetch')),
        logged: { reason: 'network', status: null },
      },
      {
        respond: async () => refusedStatus(503, 'SERVICE_UNAVAILABLE'),
        logged: { reason: 'http', status: 503 },
      },
      {
        respond: async () => new Response('not json'),
        logged: { reason: 'malformed-response', status: null },
      },
    ];
    for (const { respond } of failures) {
      serveBrainServerStatus(respond);
      await refreshServerInfo(poolDouble());
      expect(getAdvertisedServerCapabilities()).toBeNull();
      expect(isServerInfoFailed()).toBe(true);
    }
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual(
      failures.map(({ logged }) => ({ event: 'ok-server-info-unavailable', ...logged })),
    );

    serveBrainServerReads();
    await refreshServerInfo(poolDouble());
    expect(isServerInfoFailed()).toBe(false);
  });
});

describe('startServerInfoRefresh keeps asking until the host answers', () => {
  const answered = async () => Response.json({ ...BRAIN_SERVER_STATUS, localFiles: true });
  const unavailable = async () => refusedStatus(503, 'SERVICE_UNAVAILABLE');
  const refused = async () => refusedStatus(401, 'UNAUTHORIZED');
  const ANSWERED = { localFs: true };
  const localFiles = () => getAdvertisedServerCapabilities()?.brainCapabilities;

  function serveStatusInTurn(...inTurn: Array<() => Promise<Response>>): number[] {
    const startedAt = Date.now();
    const readAt: number[] = [];
    serveBrainServerStatus(
      () => {
        readAt.push(Date.now() - startedAt);
        return (inTurn.shift() ?? answered)();
      },
      { serverInstanceId: 'srv-2' },
    );
    return readAt;
  }

  function start(
    delays: Parameters<typeof startServerInfoRefresh>[1] = [1_000],
    pool = poolDouble(),
  ) {
    const stop = startServerInfoRefresh(pool, delays);
    onTestFinished(stop);
    return stop;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    presentPendingBrain(null);
    vi.useRealTimers();
  });

  test('a read that gets no usable answer is tried again after each delay in turn, the last one repeating, until one comes', async () => {
    const readAt = serveStatusInTurn(
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      () => Promise.reject(new TypeError('Failed to fetch')),
      unavailable,
      async () => new Response('not json'),
      async () => Response.json({ localFiles: 'yes' }),
    );
    start([1_000, 5_000]);
    await vi.advanceTimersByTimeAsync(0);
    expect(isServerInfoFailed()).toBe(true);
    expect(isServerInfoRefused()).toBe(false);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(readAt).toEqual([0, 1_000, 6_000, 11_000, 16_000, 21_000]);
    expect(localFiles()).toEqual(ANSWERED);
    expect(isServerInfoFailed()).toBe(false);
  });

  test.each([
    ['a refused session', refused],
    ['a server without this route', async () => refusedStatus(404, 'NOT_FOUND')],
  ])(
    '%s cannot become an answer by waiting, so it is read once, until the page shows another brain',
    async (_answer, respond) => {
      const readAt = serveStatusInTurn(respond);
      start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readAt).toEqual([0]);
      expect(isServerInfoFailed()).toBe(true);
      expect(isServerInfoRefused()).toBe(true);

      switchBrainScope({ brainPath: null });
      expect(isServerInfoFailed()).toBe(false);
      expect(isServerInfoRefused()).toBe(false);
    },
  );

  test('a one-off read refused while the loop waits to retry leaves the answer still to come', async () => {
    const readAt = serveStatusInTurn(unavailable, refused);
    start();
    await vi.advanceTimersByTimeAsync(0);
    await refreshServerInfo(poolDouble());
    expect(readAt).toHaveLength(2);
    expect(isServerInfoFailed()).toBe(true);
    expect(isServerInfoRefused()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(localFiles()).toEqual(ANSWERED);
  });

  test("a later pool whose first read is lost retries, though an earlier pool's answer is in the store", async () => {
    serveBrainServerReads();
    await refreshServerInfo(poolDouble());
    expect(getAdvertisedServerCapabilities()).not.toBeNull();

    const later = poolDouble();
    serveStatusInTurn(unavailable);
    start([1_000], later);
    await vi.advanceTimersByTimeAsync(0);
    expect(later.setExpectedServerInstanceId).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(later.setExpectedServerInstanceId).toHaveBeenCalledWith('srv-2');
  });

  test('the first read joins the opening read already under way, and every later one asks again', async () => {
    const readAt = serveStatusInTurn();
    const opening = readOpeningServerStatus();
    const stop = start();
    await vi.advanceTimersByTimeAsync(0);
    expect((await opening).outcome).toBe('answered');
    expect(readAt).toHaveLength(1);
    expect(localFiles()).toEqual(ANSWERED);

    await refreshServerInfo(poolDouble());
    expect(readAt).toHaveLength(2);
    stop();
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(readAt).toHaveLength(3);
  });

  test.each([
    { opening: 'answered 5 seconds ago', respond: answered, outcome: 'answered', agoMs: 5_000 },
    { opening: 'got no answer', respond: unavailable, outcome: 'unavailable', agoMs: 0 },
  ])('an opening read that $opening is not reused', async ({ respond, outcome, agoMs }) => {
    const readAt = serveStatusInTurn(respond);
    expect((await readOpeningServerStatus()).outcome).toBe(outcome);
    await vi.advanceTimersByTimeAsync(agoMs);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(readAt).toEqual([0, agoMs]);
  });

  test('does not ask a brain still being set up, and asks once setup finishes', async () => {
    Object.assign(window, { dispatchEvent: () => true });
    const readAt = serveStatusInTurn();
    presentPendingBrain('brain-1');
    start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readAt).toEqual([]);
    expect(isServerInfoFailed()).toBe(false);

    presentPendingBrain(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(readAt).toEqual([60_000]);
    expect(localFiles()).toEqual(ANSWERED);
  });

  test('stopping cancels a pending retry', async () => {
    const readAt = serveStatusInTurn(unavailable);
    const stop = start();
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readAt).toEqual([0]);
  });

  test.each([
    {
      late: 'answers',
      settle: (read: PromiseWithResolvers<Response>) =>
        read.resolve(Response.json(BRAIN_SERVER_STATUS)),
    },
    {
      late: 'fails',
      settle: (read: PromiseWithResolvers<Response>) =>
        read.reject(new TypeError('Failed to fetch')),
    },
  ])(
    'a stopped read that $late late applies nothing, records nothing and is not retried',
    async ({ settle }) => {
      const held = Promise.withResolvers<Response>();
      const readAt = serveStatusInTurn(() => held.promise);
      const left = poolDouble();
      const stop = start([1_000], left);
      await vi.advanceTimersByTimeAsync(0);
      stop();
      const revisions = vi.fn();
      onTestFinished(subscribeServerSkillsRevision(revisions));

      settle(held);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(getAdvertisedServerCapabilities()).toBeNull();
      expect(left.setExpectedServerInstanceId).not.toHaveBeenCalled();
      expect(left.setRecoveryDocumentCreation).not.toHaveBeenCalled();
      expect(left.observeDiskAckBatch).not.toHaveBeenCalled();
      expect(isServerInfoFailed()).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      expect(revisions).not.toHaveBeenCalled();
      expect(readAt).toEqual([0]);
    },
  );

  test('a stop made by a subscriber to the failure it records arms no retry and starts no later read', async () => {
    const readAt = serveStatusInTurn(unavailable);
    const readsBefore = serverSkillsRevisionReads();
    let stop = () => {};
    onTestFinished(
      subscribeToServerCapabilities(() => {
        if (isServerInfoFailed()) stop();
      }),
    );
    stop = start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(isServerInfoFailed()).toBe(true);
    expect(readAt).toEqual([0]);
    expect(serverSkillsRevisionReads()).toBe(readsBefore + 1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
