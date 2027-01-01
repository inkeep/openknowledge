import { getEventListeners } from 'node:events';
import type {
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type SettlingManager, settleFolderPass } from './folder-settle.ts';

const BRAIN_URL = 'https://cloud.example/brains/brn_settle';

function folderState(overrides: Partial<CloudFolderState>): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/synthetic/notes',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1,
    ...overrides,
  };
}

function manager(state: CloudFolderState, scanned: boolean): SettlingManager & { scans: number } {
  const fake = {
    scans: 0,
    syncPassState: () => state,
    onState: () => () => undefined,
    rescan: async () => {
      fake.scans += 1;
      return scanned;
    },
  };
  return fake;
}

const pass = (fake: SettlingManager) =>
  settleFolderPass(fake, BRAIN_URL, {
    deadline: 0,
    signal: new AbortController().signal,
    now: () => 1,
    quietMs: 0,
  });

test('an up-to-date folder counts as synced once a second rescan after the quiet window finds nothing new', async () => {
  const fake = manager(folderState({}), true);
  expect((await pass(fake)).outcome).toEqual({ kind: 'settled' });
  expect(fake.scans).toBe(2);
});

test('an edit whose change event arrives after the first rescan is not counted as synced', async () => {
  const settling = {
    ...folderState({}),
    safety: { phase: 'settling', settling: { generation: 2 } },
  } as unknown as CloudFolderState;
  let state = folderState({});
  const fake = {
    scans: 0,
    syncPassState: () => state,
    onState: () => () => undefined,
    rescan: async () => {
      fake.scans += 1;
      if (fake.scans === 2) state = settling;
      return true;
    },
  };
  expect((await pass(fake)).outcome).toEqual({ kind: 'progressing' });
  expect(fake.scans).toBe(2);
});

function afterEdit(edit: number, phase: 'settling' | 'ready'): CloudFolderState {
  return folderState({
    updatedAt: edit,
    safety: {
      bindingId: null,
      generation: edit,
      phase,
      holds: [],
      rescanRequired: false,
      settling: {
        phase: phase === 'settling' ? 'settling' : 'settled',
        generation: edit,
        outboundOpen: false,
        waitingSinceMs: null,
        activePath: null,
        pendingRelevance: 0,
        rescanRequired: false,
        hintCount: 0,
      },
    },
  });
}

function folderWithLateEvents(
  edits: readonly { readonly seenAfterMs: number; readonly syncedAfterMs: number }[],
): SettlingManager {
  let state = folderState({});
  const listeners = new Set<(event: CloudFolderStateEvent) => void>();
  const show = (next: CloudFolderState) => {
    state = next;
    for (const listener of listeners) listener({ projectUrl: BRAIN_URL, state: next });
  };
  edits.forEach((edit, index) => {
    setTimeout(() => show(afterEdit(index + 1, 'settling')), edit.seenAfterMs);
    setTimeout(() => show(afterEdit(index + 1, 'ready')), edit.syncedAfterMs);
  });
  return {
    syncPassState: () => state,
    onState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    rescan: async () => true,
  };
}

test('edits already on disk whose change events arrive during the quiet window are synced before the pass answers synced', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], fakeNodeBuiltins: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const start = Date.now();
  const firstSyncedAfterMs = 1200;
  const quietMs = 1000;
  const folder = folderWithLateEvents([
    { seenAfterMs: 500, syncedAfterMs: firstSyncedAfterMs },
    { seenAfterMs: 1500, syncedAfterMs: 1700 },
  ]);
  const answer = settleFolderPass(folder, BRAIN_URL, {
    deadline: start + 60_000,
    signal: new AbortController().signal,
    quietMs,
  });
  await vi.runAllTimersAsync();
  expect(await answer).toEqual({ outcome: { kind: 'settled' }, state: afterEdit(2, 'ready') });
  expect(Date.now()).toBeGreaterThanOrEqual(start + firstSyncedAfterMs + quietMs);
});

test('a pass with too little time left for the quiet window answers that it is still syncing', async () => {
  const fake = manager(folderState({}), true);
  const outcome = await settleFolderPass(fake, BRAIN_URL, {
    deadline: 500,
    signal: new AbortController().signal,
    now: () => 1,
    quietMs: 1000,
  });
  expect(outcome.outcome).toEqual({ kind: 'progressing' });
  expect(fake.scans).toBe(1);
});

test.each(['during', 'after'])(
  'a download finishing %s an unavailable rescan needs no further notification',
  async (when) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], fakeNodeBuiltins: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let state = folderState({ phase: 'downloading', progress: { done: 1, total: 2 } });
    const ready = folderState({});
    const rescan = vi.fn(async () => {
      if (state === ready) return true;
      if (when === 'during') state = ready;
      return false;
    });
    const manager: SettlingManager = {
      syncPassState: () => state,
      rescan,
      onState: (listener) => {
        if (state === ready) return () => undefined;
        const timer = setTimeout(() => {
          state = ready;
          listener({ projectUrl: BRAIN_URL, state });
        }, 100);
        return () => clearTimeout(timer);
      },
    };
    const deadline = Date.now() + 50_000;
    const answer = settleFolderPass(manager, BRAIN_URL, {
      deadline,
      signal: new AbortController().signal,
      quietMs: 1000,
    });
    await vi.runAllTimersAsync();
    expect(await answer).toEqual({ outcome: { kind: 'settled' }, state: ready });
    expect(rescan).toHaveBeenCalledTimes(3);
    expect(Date.now()).toBeLessThan(deadline);
  },
);

test('an up-to-date folder whose rescan did not run is not counted as synced', async () => {
  const fake = manager(folderState({}), false);
  expect((await pass(fake)).outcome).toEqual({ kind: 'progressing' });
  expect(fake.scans).toBe(1);
});

test('a folder that is stopped still reports what stops it when its rescan did not run', async () => {
  const fake = manager(folderState({ phase: 'error' }), false);
  expect((await pass(fake)).outcome).toEqual({ kind: 'blocked', code: 'error', retryable: false });
});

test.for(['deadline', 'abort', 'late-second'] as const)(
  'a slow rescan stops waiting at %s and leaves no abort listeners behind',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], fakeNodeBuiltins: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = Date.now();
    const controller = new AbortController();
    const pending: Array<(value: boolean) => void> = [];
    const fake: SettlingManager = {
      syncPassState: () => folderState({}),
      onState: () => () => undefined,
      rescan: () =>
        new Promise<boolean>((resolve) => {
          pending.push(resolve);
          setTimeout(() => resolve(false), 30_000);
        }),
    };

    const result = settleFolderPass(fake, BRAIN_URL, {
      deadline: start + 1500,
      signal: controller.signal,
      quietMs: 1000,
    }).then((answer) => ({ ...answer, elapsed: Date.now() - start }));

    expect(pending).toHaveLength(1);
    if (mode === 'late-second') pending[0]?.(true);
    if (mode === 'abort') setTimeout(() => controller.abort(), 100);
    await vi.advanceTimersByTimeAsync(1000);
    if (mode === 'late-second') {
      expect(pending).toHaveLength(2);
      setTimeout(() => pending[1]?.(true), 1000);
    }
    await vi.advanceTimersByTimeAsync(31_000);

    expect(await result).toEqual({
      outcome: { kind: 'progressing' },
      state: folderState({}),
      elapsed: mode === 'abort' ? 100 : 1500,
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  },
);

test.for(['deadline', 'abort'] as const)(
  'a folder that needs a person is still reported as blocked when %s interrupts its rescan',
  async (mode) => {
    const state = folderState({ phase: 'needs-attention' });
    const controller = new AbortController();
    const answer = settleFolderPass(
      {
        syncPassState: () => state,
        onState: () => () => undefined,
        rescan: () => new Promise<boolean>(() => undefined),
      },
      BRAIN_URL,
      {
        deadline: mode === 'deadline' ? 0 : 60_000,
        signal: controller.signal,
        now: () => 0,
      },
    );
    if (mode === 'abort') controller.abort();
    expect(await answer).toEqual({
      outcome: { kind: 'blocked', code: 'needs-attention', retryable: false },
      state,
    });
  },
);

test('a pass canceled before it starts asks for no rescan', async () => {
  const fake = manager(folderState({}), true);
  const outcome = await settleFolderPass(fake, BRAIN_URL, {
    deadline: Date.now() + 60_000,
    signal: AbortSignal.abort(),
  });
  expect(outcome).toEqual({ outcome: { kind: 'progressing' }, state: folderState({}) });
  expect(fake.scans).toBe(0);
});

test('a rescan that rejects after the pass stops waiting does not surface an unhandled rejection', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], fakeNodeBuiltins: true });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  let rejectRescan!: (error: Error) => void;
  const fake: SettlingManager = {
    syncPassState: () => folderState({}),
    onState: () => () => undefined,
    rescan: () =>
      new Promise<boolean>((_, reject) => {
        rejectRescan = reject;
      }),
  };
  const controller = new AbortController();
  const answer = settleFolderPass(fake, BRAIN_URL, {
    deadline: Date.now() + 1500,
    signal: controller.signal,
    quietMs: 1000,
  });

  controller.abort();
  setTimeout(() => rejectRescan(new Error('late host timeout')), 500);
  const outcomePromise = answer.then((result) => result.outcome);
  await vi.advanceTimersByTimeAsync(500);
  expect(await outcomePromise).toEqual({ kind: 'progressing' });
  expect(unhandled).toEqual([]);
});
