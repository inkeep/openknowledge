import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderActivityRow,
  CloudFolderSafety,
  CloudFolderSafetyCommandResult,
  CloudFolderState,
  CloudFolderStateEvent,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { WindowViewSchema } from '@inkeep/openknowledge-core/shell-bridge';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';

const toastCalls = vi.hoisted(() => [] as { text: string }[]);

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (typeof notice.title === 'string') toastCalls.push({ text: notice.title });
        return actual.toast.show(notice);
      },
    },
  };
});

import { toast } from '@/lib/toast';
import { _resetAppliedWindowView, noteAppliedReport } from './applied-window-report';
import { switchBrainScope } from './brain-scope';
import {
  _resetCloudFolderState,
  approveCloudFolderReview,
  cloudFolderBindFailureCopy,
  cloudFolderBridgeAvailable,
  cloudFolderCommandFailureCopy,
  cloudFolderStateIsRead,
  confirmCloudFolderReplacement,
  fetchCloudFolderConflict,
  fetchCloudFolderSafety,
  getCloudFolderState,
  markCloudFolderSeen,
  openCloudFolder,
  reconnectCloudFolder,
  refreshCloudFolderReview,
  repairCloudFolder,
  repairCloudFolderDoc,
  requestCloudFolderOpen,
  resolveCloudFolderDoc,
  retryCloudFolder,
  retryCloudFolderDoc,
  subscribeCloudFolderState,
} from './cloud-folder-state';
import { cloudFolderStuckReasonCopy } from './cloud-folder-stuck-copy';

const BRAIN_URL = 'https://ok.example.com/projects/11111111-1111-4111-8111-111111111111';

function folderState(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Documents/Notes',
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
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function infoRow(overrides: Partial<CloudFolderActivityRow>): CloudFolderActivityRow {
  return {
    id: 'row-1',
    path: 'notes/a.md',
    kind: 'info',
    at: 1_700_000_000_000,
    detail: null,
    reason: 'delete-lost-to-edit',
    unseen: true,
    ...overrides,
  };
}

interface Harness {
  emit: (event: CloudFolderStateEvent) => void;
  unsubscribeBridge: ReturnType<typeof vi.fn>;
  getFolderState: ReturnType<typeof vi.fn>;
  openFolder: ReturnType<typeof vi.fn>;
  retryFolderDoc: ReturnType<typeof vi.fn>;
  repairFolderDoc: ReturnType<typeof vi.fn>;
  resolveFolderDoc: ReturnType<typeof vi.fn>;
  folderConflictContent: ReturnType<typeof vi.fn>;
  repairFolder: ReturnType<typeof vi.fn>;
  retryFolder: ReturnType<typeof vi.fn>;
  markFolderSeen: ReturnType<typeof vi.fn>;
}

function installBridge(
  seedState: CloudFolderState | null,
  options: {
    getFolderState?: OkDesktopBridge['cloud']['getFolderState'];
    windowKind?: OkDesktopBridge['windowKind'];
  } = {},
): Harness {
  const bridgeListeners = new Set<(event: CloudFolderStateEvent) => void>();
  const unsubscribeBridge = vi.fn(() => {
    bridgeListeners.clear();
  });
  const getFolderState = vi.fn(async () => seedState);
  const openFolder = vi.fn(async () => ({ ok: true as const }));
  const ok = async () => ({ ok: true as const });
  const retryFolderDoc = vi.fn(ok);
  const repairFolderDoc = vi.fn(ok);
  const resolveFolderDoc = vi.fn(ok);
  const folderConflictContent = vi.fn(async () => null);
  const repairFolder = vi.fn(ok);
  const retryFolder = vi.fn(async () => {});
  const markFolderSeen = vi.fn(async () => {});
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      okDesktop: {
        windowKind: options.windowKind,
        cloud: {
          openFolder,
          getFolderState: options.getFolderState ?? getFolderState,
          onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
            bridgeListeners.add(listener);
            return unsubscribeBridge;
          },
          retryFolderDoc,
          repairFolderDoc,
          resolveFolderDoc,
          folderConflictContent,
          repairFolder,
          retryFolder,
          markFolderSeen,
        },
      },
    },
  });
  return {
    emit: (event) => {
      for (const listener of bridgeListeners) listener(event);
    },
    unsubscribeBridge,
    getFolderState,
    openFolder,
    retryFolderDoc,
    repairFolderDoc,
    resolveFolderDoc,
    folderConflictContent,
    repairFolder,
    retryFolder,
    markFolderSeen,
  };
}

const RETURN_SERVER = 'https://ok.example.com';
const RETURN_BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const RETURN_BRAIN_URL = cloudBrainBaseUrl(RETURN_SERVER, RETURN_BRAIN_ID);
const RETURN_VIEW = WindowViewSchema.parse({
  kind: 'brain',
  brain: {
    host: 'cloud',
    account: { server: RETURN_SERVER, accountId: 'usr_ada' },
    workspaceId: 'workspace',
    brainId: RETURN_BRAIN_ID,
  },
  name: 'Notes',
});

async function returnWithPendingRead(
  linked: CloudFolderState,
): Promise<PromiseWithResolvers<CloudFolderState | null>> {
  const { getFolderState } = installBridge(linked, { windowKind: 'main' });
  onTestFinished(_resetAppliedWindowView);
  noteAppliedReport(RETURN_VIEW);
  const leave = subscribeCloudFolderState(RETURN_BRAIN_URL, () => {});
  await expect.poll(() => getCloudFolderState(RETURN_BRAIN_URL)).toEqual(linked);
  leave();
  noteAppliedReport({ kind: 'home', place: { host: 'device' } });

  const reply = Promise.withResolvers<CloudFolderState | null>();
  onTestFinished(() => reply.resolve(null));
  getFolderState.mockClear();
  getFolderState.mockReturnValue(reply.promise);
  onTestFinished(subscribeCloudFolderState(RETURN_BRAIN_URL, () => {}));
  noteAppliedReport(RETURN_VIEW);
  await expect.poll(() => getFolderState.mock.lastCall).toEqual([{ projectUrl: RETURN_BRAIN_URL }]);
  return reply;
}

afterEach(() => {
  toast.clearAll();
  toastCalls.length = 0;
  _resetCloudFolderState();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

describe('cloud folder store', () => {
  test('reports whether the desktop bridge exposes the folder surface', () => {
    expect(cloudFolderBridgeAvailable()).toBe(false);
    installBridge(null);
    expect(cloudFolderBridgeAvailable()).toBe(true);
  });

  test('a fresh key reads as loading until the seed resolves', async () => {
    const harness = installBridge(folderState());
    expect(getCloudFolderState(BRAIN_URL)).toBeUndefined();

    const changes: number[] = [];
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => changes.push(1));
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getFolderState).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    expect(getCloudFolderState(BRAIN_URL)?.phase).toBe('up-to-date');
    expect(changes.length).toBeGreaterThan(0);
    unsubscribe();
  });

  test.each([
    ['unlink', null],
    ['progress', folderState({ phase: 'syncing' })],
  ])(
    'a desktop %s event that lands before an older linked reply stays shown',
    async (_name, state) => {
      const reply = Promise.withResolvers<CloudFolderState | null>();
      onTestFinished(() => reply.resolve(null));
      const getFolderState = vi.fn(() => reply.promise);
      const harness = installBridge(null, { getFolderState });
      onTestFinished(subscribeCloudFolderState(BRAIN_URL, () => {}));
      expect(getFolderState).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

      harness.emit({ projectUrl: BRAIN_URL, state });
      reply.resolve(folderState());
      await reply.promise;

      expect({
        state: getCloudFolderState(BRAIN_URL),
        read: cloudFolderStateIsRead(BRAIN_URL),
      }).toEqual({ state, read: true });
    },
  );

  test('dropping the last subscriber detaches the bridge, and subscribing again re-seeds from it', async () => {
    const harness = installBridge(folderState({ phase: 'up-to-date' }));
    subscribeCloudFolderState(BRAIN_URL, () => {})();
    expect(harness.unsubscribeBridge).toHaveBeenCalledTimes(1);
    harness.getFolderState.mockImplementation(async () =>
      folderState({ phase: 'needs-attention' }),
    );

    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getFolderState).toHaveBeenCalledTimes(2);
    expect(getCloudFolderState(BRAIN_URL)?.phase).toBe('needs-attention');
    unsubscribe();
  });

  test('a desktop unlink answered after activity was marked seen on return replaces the shown folder and notifies', async () => {
    const linked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      unseen: 1,
      activity: [infoRow({ reason: 'create-collision-suffixed', detail: 'notes/a-copy.md' })],
    });
    const reply = await returnWithPendingRead(linked);
    await markCloudFolderSeen(RETURN_BRAIN_URL);
    expect(getCloudFolderState(RETURN_BRAIN_URL)).toMatchObject({
      folder: linked.folder,
      unseen: 0,
    });
    const notified: { state: CloudFolderState | null | undefined; read: boolean }[] = [];
    onTestFinished(
      subscribeCloudFolderState(RETURN_BRAIN_URL, () =>
        notified.push({
          state: getCloudFolderState(RETURN_BRAIN_URL),
          read: cloudFolderStateIsRead(RETURN_BRAIN_URL),
        }),
      ),
    );

    reply.resolve(null);
    await expect.poll(() => getCloudFolderState(RETURN_BRAIN_URL)).toBeNull();
    expect(notified.at(-1)).toEqual({ state: null, read: true });
  });

  test('activity marked seen while the return read is pending stays seen when the still-linked answer lands', async () => {
    const linked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      unseen: 1,
      activity: [infoRow({ reason: 'create-collision-suffixed', detail: 'notes/a-copy.md' })],
    });
    const reply = await returnWithPendingRead(linked);
    await markCloudFolderSeen(RETURN_BRAIN_URL);
    expect(getCloudFolderState(RETURN_BRAIN_URL)?.unseen).toBe(0);
    let notified = 0;
    onTestFinished(
      subscribeCloudFolderState(RETURN_BRAIN_URL, () => {
        notified += 1;
      }),
    );

    reply.resolve(linked);
    await expect.poll(() => notified).toBe(1);
    const state = getCloudFolderState(RETURN_BRAIN_URL);
    expect({
      unseen: state?.unseen,
      activity: state?.activity.map(({ id, unseen }) => ({ id, unseen })),
    }).toEqual({ unseen: 0, activity: [{ id: 'row-1', unseen: false }] });
  });

  test('a newer safety generation a command returned while the return read is pending survives the still-linked answer', async () => {
    const linked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      phase: 'paused',
      safety: safety(4, ['root-missing']),
    });
    const reply = await returnWithPendingRead(linked);
    withSafetyBridge(async () => ({ ok: true, status: safety(5, []) }));
    await fetchCloudFolderSafety(RETURN_BRAIN_URL);
    expect(getCloudFolderState(RETURN_BRAIN_URL)?.safety).toEqual(safety(5, []));
    let notified = 0;
    onTestFinished(
      subscribeCloudFolderState(RETURN_BRAIN_URL, () => {
        notified += 1;
      }),
    );

    reply.resolve(linked);
    await expect.poll(() => notified).toBe(1);
    expect(getCloudFolderState(RETURN_BRAIN_URL)?.safety).toEqual(safety(5, []));
  });

  test('a different folder link answered after activity was marked seen on return replaces the shown folder', async () => {
    const linked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      safety: safety(4, []),
      unseen: 1,
      activity: [infoRow({ reason: 'create-collision-suffixed', detail: 'notes/a-copy.md' })],
    });
    const relinked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      folder: '/Users/ada/Documents/Notes 2',
      safety: { ...safety(1, []), bindingId: 'binding-2' },
    });
    const reply = await returnWithPendingRead(linked);
    await markCloudFolderSeen(RETURN_BRAIN_URL);
    expect(getCloudFolderState(RETURN_BRAIN_URL)).toMatchObject({
      folder: linked.folder,
      unseen: 0,
    });

    reply.resolve(relinked);
    await expect.poll(() => getCloudFolderState(RETURN_BRAIN_URL)).toEqual(relinked);
  });

  test('a page with no desktop bridge resolves the key to no binding', () => {
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    expect(getCloudFolderState(BRAIN_URL)).toBeNull();
    unsubscribe();
  });

  test('a rejected seed resolves the key to no binding', async () => {
    const harness = installBridge(null);
    harness.getFolderState.mockRejectedValue(new Error('offline'));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(getCloudFolderState(BRAIN_URL)).toBeNull();
    unsubscribe();
  });

  test.each([
    ['window report', () => noteAppliedReport(RETURN_VIEW)],
    [
      'screen that needs the folder',
      () => onTestFinished(subscribeCloudFolderState(RETURN_BRAIN_URL, () => {})),
    ],
  ])('a read that failed is asked again at the next %s, and not before', async (_, askAgain) => {
    const linked = folderState({ projectUrl: RETURN_BRAIN_URL });
    const { getFolderState } = installBridge(linked, { windowKind: 'main' });
    getFolderState.mockRejectedValueOnce(new Error('reply was never sent'));
    onTestFinished(_resetAppliedWindowView);
    noteAppliedReport(RETURN_VIEW);
    onTestFinished(subscribeCloudFolderState(RETURN_BRAIN_URL, () => {}));
    await expect.poll(() => getCloudFolderState(RETURN_BRAIN_URL)).toBeNull();
    expect(cloudFolderStateIsRead(RETURN_BRAIN_URL)).toBe(false);
    expect(getFolderState).toHaveBeenCalledOnce();

    askAgain();

    await expect.poll(() => cloudFolderStateIsRead(RETURN_BRAIN_URL)).toBe(true);
    expect(getCloudFolderState(RETURN_BRAIN_URL)).toEqual(linked);
    expect(getFolderState).toHaveBeenCalledTimes(2);
  });

  test('a null brain never touches the bridge', () => {
    const harness = installBridge(folderState());
    expect(getCloudFolderState(null)).toBeNull();
    expect(harness.getFolderState).not.toHaveBeenCalled();
  });

  test('opening the folder without a bridge reports an error result', async () => {
    expect(await openCloudFolder(BRAIN_URL)).toEqual({ ok: false, reason: 'error' });
    const harness = installBridge(null);
    harness.openFolder.mockRejectedValue(new Error('no such folder'));
    expect(await openCloudFolder(BRAIN_URL)).toEqual({ ok: false, reason: 'error' });
  });
});

describe('cloud folder commands', () => {
  test('path refusals explain both sync inclusion and folder containment', () => {
    const message =
      "Couldn't sync this path. Check that it's included in sync and stays inside the folder.";
    expect(cloudFolderCommandFailureCopy('path-refused')).toBe(message);
    expect(cloudFolderStuckReasonCopy('path-refused', null, null)).toBe(message);
  });

  test('each command forwards to its bridge method', async () => {
    const harness = installBridge(folderState());

    expect(await retryCloudFolderDoc(BRAIN_URL, 'notes/a.md')).toEqual({ ok: true });
    expect(harness.retryFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
    });

    expect(await repairCloudFolderDoc(BRAIN_URL, 'notes/a.md')).toEqual({ ok: true });
    expect(harness.repairFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
    });

    expect(await resolveCloudFolderDoc(BRAIN_URL, 'notes/a.md', { strategy: 'both' })).toEqual({
      ok: true,
    });
    expect(harness.resolveFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
      resolution: { strategy: 'both' },
    });
    expect(Object.keys(harness.resolveFolderDoc.mock.calls[0]?.[0] ?? {})).not.toContain(
      'revision',
    );

    expect(
      await resolveCloudFolderDoc(BRAIN_URL, 'notes/a.md', { strategy: 'mine' }, 'rev-9'),
    ).toEqual({ ok: true });
    expect(harness.resolveFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
      resolution: { strategy: 'mine' },
      revision: 'rev-9',
    });

    expect(await repairCloudFolder(BRAIN_URL)).toEqual({ ok: true });
    expect(harness.repairFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

    await retryCloudFolder(BRAIN_URL);
    expect(harness.retryFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

    expect(await fetchCloudFolderConflict(BRAIN_URL, 'notes/a.md')).toBeNull();
    expect(harness.folderConflictContent).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
    });
  });

  test('a throwing command surfaces the error message', async () => {
    const harness = installBridge(folderState());
    harness.repairFolder.mockRejectedValue(new Error('host is gone'));

    expect(await repairCloudFolder(BRAIN_URL)).toEqual({
      ok: false,
      reason: 'error',
      message: 'host is gone',
    });
  });

  test('a bridge with no command surface reports unavailable and stays quiet', async () => {
    expect(await retryCloudFolderDoc(BRAIN_URL, 'notes/a')).toEqual({
      ok: false,
      reason: 'error',
      message: 'desktop-bridge-unavailable',
    });
    expect(await fetchCloudFolderConflict(BRAIN_URL, 'notes/a')).toBeNull();
    await retryCloudFolder(BRAIN_URL);
    await markCloudFolderSeen(BRAIN_URL);
  });

  test('marking seen clears what is unseen and tells the host, but leaves a possible loss of unsaved edits unseen and counted', async () => {
    const harness = installBridge(
      folderState({
        unseen: 2,
        activity: [
          infoRow({ id: 'row-2' }),
          infoRow({ id: 'row-1', path: '', reason: 'unsaved-edits-may-be-lost' }),
        ],
      }),
    );
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    await markCloudFolderSeen(BRAIN_URL);

    expect(getCloudFolderState(BRAIN_URL)?.unseen).toBe(1);
    expect(getCloudFolderState(BRAIN_URL)?.activity.map((row) => row.unseen)).toEqual([
      false,
      true,
    ]);
    expect(harness.markFolderSeen).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    unsubscribe();
  });

  async function toastsFor(...reports: CloudFolderActivityRow[][]): Promise<string[]> {
    const harness = installBridge(folderState());
    onTestFinished(subscribeCloudFolderState(BRAIN_URL, () => {}));
    await Promise.resolve();
    await Promise.resolve();
    for (const activity of reports)
      harness.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ unseen: activity.length, activity }),
      });
    return toastCalls.map((call) => call.text);
  }

  test('two rows for one path inside the coalesce window explain the restoration once', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = infoRow({ id: 'row-1' });
    expect(await toastsFor([first], [infoRow({ id: 'row-2' }), first])).toEqual([
      "notes/a.md didn't delete: it changed in the cloud after your last sync, so your copy is back.",
    ]);
  });

  test.each([
    ['right away', 'a2', 1_000],
    ['after a host restart reuses an activity id', 'a1', 60_000],
  ] as const)('a new brain announces a restoration at the same path %s', (_, nextId, delay) => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const bridge = installBridge(null);
    const next = cloudBrainBaseUrl(RETURN_SERVER, '22222222-2222-4222-8222-222222222222');
    for (const [projectUrl, id] of [
      [RETURN_BRAIN_URL, 'a1'],
      [next, nextId],
    ] as const) {
      switchBrainScope({ brainPath: new URL(projectUrl).pathname });
      const stop = subscribeCloudFolderState(projectUrl, () => {});
      bridge.emit({ projectUrl, state: folderState({ projectUrl }) });
      const state = folderState({ projectUrl, unseen: 1, activity: [infoRow({ id })] });
      bridge.emit({ projectUrl, state });
      stop();
      expect(toastCalls.splice(0), projectUrl).toEqual([
        { text: expect.stringContaining("notes/a.md didn't delete") },
      ]);
      vi.advanceTimersByTime(delay);
    }
  });

  test.each<[CloudFolderActivityRow['reason'], string | null, string[]]>([
    [
      'link-delete-lost-to-change',
      null,
      [
        "notes/a.md didn't delete: this link's target changed in the cloud since your last sync, so it's back with the new target.",
      ],
    ],
    [
      'link-delete-refused',
      null,
      ["notes/a.md didn't delete: this account can't delete it from this brain, so it's back."],
    ],
    [
      'link-delete-workspace-read-only',
      null,
      ["notes/a.md didn't delete: this workspace is read-only, so it's back."],
    ],
    [
      'create-collision-suffixed',
      'notes/a (local).md',
      ['Your new notes/a.md is now notes/a (local).md: the cloud already had a notes/a.md.'],
    ],
    ['create-collision-suffixed', null, []],
    ['create-collision-suffixed', '', []],
  ])('a new %s notice with the detail %j toasts %j', async (reason, detail, toasts) => {
    expect(await toastsFor([infoRow({ reason, detail })])).toEqual(toasts);
  });

  test('an open request notifies subscribers', () => {
    installBridge(folderState());
    let notifications = 0;
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {
      notifications += 1;
    });
    const before = notifications;

    requestCloudFolderOpen(BRAIN_URL);

    expect(notifications).toBeGreaterThan(before);
    unsubscribe();
  });
});

function safety(generation: number, kinds: readonly string[]): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation,
    phase: kinds.length > 0 ? 'paused' : 'ready',
    holds: kinds.map((kind) => ({ kind, since: 1, detail: {} })),
    rescanRequired: false,
  };
}

function withSafetyBridge(answer: (input: unknown) => Promise<CloudFolderSafetyCommandResult>) {
  const calls = {
    folderSafetyStatus: vi.fn(answer),
    reconnectFolder: vi.fn(answer),
    confirmFolderReplacement: vi.fn(answer),
  };
  const cloud = (window as unknown as { okDesktop: { cloud: Record<string, unknown> } }).okDesktop
    .cloud;
  Object.assign(cloud, calls);
  return calls;
}

describe('folder safety commands', () => {
  test('each command forwards the binding id and generation and adopts the status it returns', async () => {
    installBridge(folderState({ phase: 'paused', safety: safety(3, ['root-missing']) }));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    const calls = withSafetyBridge(async () => ({ ok: true, status: safety(4, []) }));
    const expect3 = { bindingId: 'binding-1', generation: 3 };

    await reconnectCloudFolder(BRAIN_URL, expect3);
    await confirmCloudFolderReplacement(BRAIN_URL, expect3);
    await fetchCloudFolderSafety(BRAIN_URL);

    expect(calls.reconnectFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL, ...expect3 });
    expect(calls.confirmFolderReplacement).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      ...expect3,
    });
    expect(calls.folderSafetyStatus).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual(safety(4, []));
    unsubscribe();
  });

  test('an answer older than the status already shown does not replace it', async () => {
    installBridge(folderState({ phase: 'paused', safety: safety(9, ['branch-mismatch']) }));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    withSafetyBridge(async () => ({
      ok: false,
      reason: 'stale',
      message: 'stale',
      status: safety(8, ['root-missing']),
    }));

    const result = await reconnectCloudFolder(BRAIN_URL, {
      bindingId: 'binding-1',
      generation: 8,
    });

    expect(result.ok).toBe(false);
    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual(safety(9, ['branch-mismatch']));
    withSafetyBridge(async () => ({ ok: true, status: safety(10, []) }));
    await fetchCloudFolderSafety(BRAIN_URL);
    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual(safety(10, []));
    unsubscribe();
  });

  test('a throwing safety command reports busy with the error and keeps the status', async () => {
    installBridge(folderState({ safety: safety(2, ['root-missing']) }));
    withSafetyBridge(async () => {
      throw new Error('host went away');
    });
    expect(
      await reconnectCloudFolder(BRAIN_URL, { bindingId: 'binding-1', generation: 2 }),
    ).toEqual({ ok: false, reason: 'busy', message: 'host went away', status: null });
  });

  test('a stale branch selection asks for a fresh choice', () => {
    expect(
      cloudFolderBindFailureCopy({ reason: 'branch-selection-stale', message: 'host text' }),
    ).toBe('The branches changed. Try again to choose branches.');
  });

  test('a setup refused for its Git repositories has its own copy', () => {
    expect(
      cloudFolderBindFailureCopy({ reason: 'branches-blocked', message: 'host text' }),
    ).toContain('a Git repository in that folder needs attention first');
  });

  test.each([
    [
      'points to Move to cloud',
      {},
      'That folder is already the local brain Field notes. Open that brain and choose Move to cloud instead.',
    ],
    [
      'says to wait for the move or stop it while that brain is moving',
      { movingToCloud: true } as const,
      'That folder is the local brain Field notes, which is moving to the cloud. Wait for the move to finish in the OpenKnowledge app, or stop the move there.',
    ],
  ])('the folder of a local brain is refused by that brain’s name and %s', (_, moving, text) => {
    expect(
      cloudFolderBindFailureCopy({
        reason: 'local-brain',
        brainName: 'Field notes',
        ...moving,
        message: 'host text',
      }),
    ).toBe(text);
  });
});

describe('a folder that cannot be read', () => {
  const HOME = '/Users/ada';
  const refusedIn = (
    folder: string,
    platform: OkDesktopBridge['platform'],
    cliCommandName = 'openknowledge',
  ) => {
    vi.stubGlobal('window', {
      okDesktop: { platform, cliCommandName, config: { homeDirectory: HOME } },
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    return cloudFolderBindFailureCopy({
      reason: 'folder-unreadable',
      message: 'host text',
      folder,
    });
  };

  test.each([
    ['Documents/Notes', 'Turn on Documents Folder in System Settings'],
    ['Desktop/Notes', 'Turn on Desktop Folder in System Settings'],
    ['Downloads', 'Turn on Downloads Folder in System Settings'],
    ['Library/Mobile Documents/com~apple~CloudDocs/Notes', 'Allow access in System Settings'],
  ])('on a Mac, %s says which permission may be off', (folder, advice) => {
    const copy = refusedIn(`${HOME}/${folder}`, 'darwin');
    expect(copy).toContain(advice);
    expect(copy).toContain('Privacy & Security > Files & Folders > OpenKnowledge,');
  });

  test.each([
    ['openknowledge', 'OpenKnowledge'],
    ['openknowledge-beta', 'OpenKnowledge Beta'],
    ['openknowledge-cloud', 'OpenKnowledge Cloud'],
  ])('on a Mac, the %s build names its own entry, %s', (cliCommandName, productName) => {
    for (const folder of ['Documents', 'Library/Mobile Documents/com~apple~CloudDocs'])
      expect(refusedIn(`${HOME}/${folder}`, 'darwin', cliCommandName)).toContain(
        `Files & Folders > ${productName}, then try again.`,
      );
  });

  test.each([
    [`${HOME}/Projects/Notes`, 'darwin'],
    [`${HOME}/Documents/Notes`, 'linux'],
    ['C:\\Users\\ada\\Documents\\Notes', 'win32'],
  ] as const)('%s on %s says to check access, without macOS settings', (folder, platform) => {
    const copy = refusedIn(folder, platform);
    expect(copy).toContain('Check that you can open it, then try again.');
    expect(copy).not.toContain('macOS');
  });
});

describe('review and staging commands', () => {
  const OUTCOMES = { applied: 2, refused: 1, checking: 0, notAttempted: 3, interrupted: true };

  test('a review answer without the event projection keeps the outcomes and review already shown', async () => {
    const shown = {
      ...safety(3, ['bulk-review-required']),
      outcomes: OUTCOMES,
      pendingOutcomeCount: 3,
      unknownOutcomeCount: 1,
    };
    installBridge(folderState({ phase: 'paused', safety: shown }));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    const cloud = (window as unknown as { okDesktop: { cloud: Record<string, unknown> } }).okDesktop
      .cloud;
    cloud.folderReviewRefresh = vi.fn(async () => ({
      ok: true,
      status: safety(4, ['bulk-review-required']),
      review: null,
    }));

    await refreshCloudFolderReview(BRAIN_URL, { bindingId: 'binding-1', generation: 3 });

    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual({
      ...safety(4, ['bulk-review-required']),
      outcomes: OUTCOMES,
      pendingOutcomeCount: 3,
      unknownOutcomeCount: 1,
    });
    unsubscribe();
  });

  test('a throwing review command reports busy rather than an outcome', async () => {
    installBridge(folderState({ safety: safety(2, ['bulk-review-required']) }));
    const cloud = (window as unknown as { okDesktop: { cloud: Record<string, unknown> } }).okDesktop
      .cloud;
    cloud.folderReviewApprove = vi.fn(async () => {
      throw new Error('host went away');
    });
    expect(
      await approveCloudFolderReview(BRAIN_URL, {
        bindingId: 'binding-1',
        generation: 2,
        reviewId: 'review-1',
        revision: 'a'.repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: 'busy', message: 'host went away', status: null });
  });
});
