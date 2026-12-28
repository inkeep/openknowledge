import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ControlClient } from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test, vi } from 'vitest';
import {
  FOLDER_SYNC_HOLD_REQUEST,
  FOLDER_SYNC_RELEASE_REQUEST,
} from '../background-host/sync/folder-sync-running.ts';
import { EXIT } from '../brain/generator/exit-codes.ts';
import type { FolderSyncUnavailable } from './folder-sync.ts';
import { RECONNECT_DELAYS_MS, watchFolderSync } from './folder-sync-watch.ts';

const BRAIN_URL = 'https://cloud.test/a5e2c9d0-4b1f-4c3a-9e8d-7f6a5b4c3d2e';
const FOLDER = '/synthetic/notes';

function folderState(overrides: Partial<CloudFolderState>): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: FOLDER,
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

interface FakeHost {
  readonly client: ControlClient;
  readonly requests: string[];
  closed: number;
  release: () => Promise<unknown>;
  listed: unknown;
  emit(state: CloudFolderState | null): void;
  emitEvent(event: Record<string, unknown>): void;
  drop(): void;
}

function fakeHost(first: CloudFolderState): FakeHost {
  let emit: ((event: Record<string, unknown>) => void) | undefined;
  let onClose: (() => void) | undefined;
  const host: FakeHost = {
    requests: [],
    closed: 0,
    release: async () => ({ syncing: false, released: true }),
    listed: [{ projectUrl: BRAIN_URL, folder: FOLDER, state: first }],
    client: {
      hello: {} as ControlClient['hello'],
      request: async (kind) => {
        host.requests.push(kind);
        if (kind === 'folder-states') return host.listed;
        if (kind === FOLDER_SYNC_HOLD_REQUEST) return { running: true };
        if (kind === FOLDER_SYNC_RELEASE_REQUEST) return host.release();
        throw new Error(`unexpected request ${kind}`);
      },
      subscribe: async (_topics, onEvent) => {
        emit = (event) => onEvent('folders', event);
      },
      answer: () => undefined,
      onClose: (listener) => {
        onClose = listener;
      },
      close: () => {
        host.closed += 1;
      },
    },
    emit: (state) =>
      emit?.({
        kind: 'state',
        projectUrl: BRAIN_URL,
        state,
        ...(state === null && { folder: FOLDER, bindingRetained: true }),
      }),
    emitEvent: (event) => emit?.(event),
    drop: () => onClose?.(),
  };
  return host;
}

interface Watching {
  readonly done: Promise<number>;
  readonly out: () => string;
  readonly err: () => string;
  readonly starts: boolean[];
  readonly exits: number[];
  signal(which: 'SIGINT' | 'SIGTERM'): void;
}

function watch(
  connect: (start: boolean) => Promise<ControlClient | FolderSyncUnavailable>,
): Watching {
  let out = '';
  let err = '';
  const starts: boolean[] = [];
  const exits: number[] = [];
  let listener: ((signal: 'SIGINT' | 'SIGTERM') => void) | undefined;
  const done = watchFolderSync({
    folder: FOLDER,
    cliCommand: 'open-knowledge-cloud',
    connect: (start) => {
      starts.push(start);
      return connect(start);
    },
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    onSignal: (heard) => {
      listener = heard;
      return () => undefined;
    },
    exit: (code) => {
      exits.push(code);
    },
    clock: () => new Date(0),
  });
  return {
    done,
    out: () => out,
    err: () => err,
    starts,
    exits,
    signal: (which) => listener?.(which),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test('watch follows an upload even after the scan finishes', async () => {
  const host = fakeHost(folderState({ phase: 'starting' }));
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');
  host.emit(
    folderState({
      phase: 'syncing',
      pending: 1,
      transfer: {
        direction: 'upload',
        documents: { done: 2, total: 2 },
        assets: { done: 1, total: 3 },
      },
    }),
  );
  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
  expect(watching.out()).toContain('uploading, documents 2 of 2, assets 1 of 3');
});

test('a paused folder names the folder-sync status command for its brain, and Ctrl-C releases the hold', async () => {
  const host = fakeHost(folderState({}));
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');
  host.emit(folderState({ phase: 'starting' }));
  expect(watching.out()).toContain('finding files');
  host.emit(null);
  expect(watching.out()).toMatch(/paused$/m);
  host.emit(
    folderState({
      phase: 'paused',
      safety: {
        bindingId: 'bnd',
        generation: 1,
        phase: 'paused',
        rescanRequired: false,
        holds: [{ kind: 'bulk-review-required', since: 1, detail: {} }],
      },
    }),
  );
  expect(watching.out()).toContain(
    `paused (review-pending): run \`open-knowledge-cloud folder-sync status --brain ${BRAIN_URL}\``,
  );
  host.emit(folderState({ phase: 'paused' }));
  expect(watching.out()).toMatch(/paused$/m);
  host.emit(folderState({ phase: 'syncing', pending: 2 }));
  await expect.poll(watching.out).toContain('syncing 2 changes');
  host.emit(folderState({ phase: 'syncing', pending: 1 }));
  await expect.poll(watching.out).toMatch(/syncing 1 change$/m);
  host.emit(folderState({ phase: 'paused', pauseReason: 'disk-full' }));
  expect(watching.out()).toContain(
    `paused (disk-full): run \`open-knowledge-cloud folder-sync status --brain ${BRAIN_URL}\` to see what it needs`,
  );
  host.release = async () => {
    host.emit(folderState({ phase: 'paused' }));
    return { syncing: false, released: true };
  };
  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
  expect(watching.out()).not.toContain('needs-attention');
  expect(watching.out().match(/paused$/gm)).toHaveLength(2);
  expect(host.requests).toEqual([
    'folder-states',
    FOLDER_SYNC_HOLD_REQUEST,
    FOLDER_SYNC_RELEASE_REQUEST,
  ]);
  expect(watching.out()).toContain('Stopping: waiting for the background process');
  expect(watching.out()).toContain(
    'stopped folder sync for every folder it was syncing and released this one',
  );
  expect(watching.starts).toEqual([true]);
});

test('when the background process goes away, the watch reattaches to the next one without starting a process itself', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = fakeHost(folderState({}));
  const second = fakeHost(folderState({}));
  const hosts: (ControlClient | FolderSyncUnavailable)[] = [
    first.client,
    { unavailable: 'not-running', message: 'not running' },
    second.client,
  ];
  const watching = watch(async () => hosts.shift() ?? second.client);
  await vi.waitFor(() => expect(watching.out()).toContain('Press Ctrl-C to stop'));
  first.drop();
  await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
  expect(watching.err()).toContain('could not reconnect: not running');
  await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[1]);
  await vi.waitFor(() => expect(watching.out()).toContain('reconnected'));
  expect(watching.starts).toEqual([true, false, false]);
  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
  expect(second.requests).toContain(FOLDER_SYNC_RELEASE_REQUEST);
  expect(first.requests).not.toContain(FOLDER_SYNC_RELEASE_REQUEST);
});

test('a reconnect that finds the folder no longer synced ends the watch with the refusal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = fakeHost(folderState({}));
  const second = fakeHost(folderState({}));
  second.listed = [];
  const hosts = [first.client, second.client];
  const watching = watch(async () => hosts.shift() ?? second.client);
  await vi.waitFor(() => expect(watching.out()).toContain('Press Ctrl-C to stop'));
  first.drop();
  await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
  expect(await watching.done).toBe(EXIT.refused);
  expect(watching.err()).toContain(`${FOLDER} is not synced on this computer.`);
  expect(second.closed).toBe(1);
  expect(watching.starts).toEqual([true, false]);
});

test('a background process that does not come back ends the watch once its retries run out', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = fakeHost(folderState({}));
  let attached = false;
  const watching = watch(async () => {
    if (attached) return { unavailable: 'not-running', message: 'not running' };
    attached = true;
    return first.client;
  });
  await vi.waitFor(() => expect(watching.out()).toContain('Press Ctrl-C to stop'));
  first.drop();
  for (const delayMs of RECONNECT_DELAYS_MS) await vi.advanceTimersByTimeAsync(delayMs);
  expect(await watching.done).toBe(EXIT.service);
  expect(watching.starts).toEqual([true, ...RECONNECT_DELAYS_MS.map(() => false)]);
  expect(watching.err()).toContain('did not come back');
});

test('a pass that fails after connecting closes its connection and is retried', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = fakeHost(folderState({}));
  const broken = fakeHost(folderState({}));
  broken.listed = 'not a listing';
  const second = fakeHost(folderState({}));
  const hosts = [first.client, broken.client, second.client];
  const watching = watch(async () => hosts.shift() ?? second.client);
  await vi.waitFor(() => expect(watching.out()).toContain('Press Ctrl-C to stop'));
  first.drop();
  await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
  expect(broken.closed).toBe(1);
  await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[1]);
  await vi.waitFor(() => expect(watching.out()).toContain('reconnected'));
  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
});

test('Ctrl-C while the watch waits to reconnect ends it without attaching again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = fakeHost(folderState({}));
  const watching = watch(async () => first.client);
  await vi.waitFor(() => expect(watching.out()).toContain('Press Ctrl-C to stop'));
  first.drop();
  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
  expect(watching.starts).toEqual([true]);
  expect(watching.out()).toContain('nothing to release');
});

test.each([
  [
    'answers that unsaved edits still hold the folder',
    async () => ({ syncing: false, released: false }),
    'not yet saved',
  ],
  [
    'does not answer the release',
    async () => {
      throw new Error('timed out');
    },
    'may still be locked',
  ],
] as const)(
  'a release the background process %s exits as a service failure and says so',
  async (_case, release, said) => {
    const host = fakeHost(folderState({}));
    host.release = release;
    const watching = watch(async () => host.client);
    await expect.poll(watching.out).toContain('Press Ctrl-C to stop');
    watching.signal('SIGINT');
    expect(await watching.done).toBe(EXIT.service);
    expect(watching.err()).toContain(said);
    expect(host.closed).toBe(1);
  },
);

test.each([
  ['SIGINT', EXIT.cancelled],
  ['SIGTERM', EXIT.terminated],
] as const)(
  'a second %s while the release waits exits at once with its code',
  async (which, code) => {
    const host = fakeHost(folderState({}));
    host.release = () => new Promise(() => undefined);
    const watching = watch(async () => host.client);
    await expect.poll(watching.out).toContain('Press Ctrl-C to stop');
    watching.signal(which);
    await expect.poll(watching.out).toContain('Stopping: waiting for the background process');
    expect(watching.exits).toEqual([]);
    watching.signal(which);
    expect(watching.exits).toEqual([code]);
    expect(host.closed).toBe(1);
  },
);

test('a plain unbind event naming the watched folder ends the watch without sending a shared release', async () => {
  const host = fakeHost(folderState({ phase: 'starting' }));
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');

  host.emitEvent({ kind: 'state', projectUrl: BRAIN_URL, state: null, folder: FOLDER });

  expect(await watching.done).toBe(EXIT.refused);
  expect(watching.err()).toContain(`${FOLDER} is not synced on this computer.`);
  expect(host.requests).toEqual(['folder-states', FOLDER_SYNC_HOLD_REQUEST]);
  expect(host.closed).toBe(1);
});

test('a replacement folder for the same brain is never printed as status for the unbound folder', async () => {
  const host = fakeHost(folderState({ phase: 'starting' }));
  const replacement = '/synthetic/replacement';
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');

  host.listed = [
    { projectUrl: BRAIN_URL, folder: replacement, state: folderState({ folder: replacement }) },
  ];
  host.emitEvent({ kind: 'state', projectUrl: BRAIN_URL, state: null, folder: FOLDER });
  host.emitEvent({
    kind: 'state',
    projectUrl: BRAIN_URL,
    state: folderState({ folder: replacement, phase: 'up-to-date' }),
  });

  expect(await watching.done).toBe(EXIT.refused);
  expect(watching.out()).not.toContain('up to date');
  expect(watching.out()).not.toContain('still keeps this folder in sync');
  expect(watching.err()).toContain(`${FOLDER} is not synced on this computer.`);
  expect(host.requests).not.toContain(FOLDER_SYNC_RELEASE_REQUEST);
  expect(host.closed).toBe(1);
});

test('a state snapshot for another folder on the same brain triggers a recheck without printing it', async () => {
  const host = fakeHost(folderState({ phase: 'starting' }));
  const replacement = '/synthetic/replacement';
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');

  host.listed = [
    { projectUrl: BRAIN_URL, folder: replacement, state: folderState({ folder: replacement }) },
  ];
  host.emitEvent({
    kind: 'state',
    projectUrl: BRAIN_URL,
    state: folderState({ folder: replacement, phase: 'up-to-date' }),
  });

  expect(await watching.done).toBe(EXIT.refused);
  expect(watching.out()).not.toContain('up to date');
  expect(watching.err()).toContain(`${FOLDER} is not synced on this computer.`);
  expect(host.requests).toEqual(['folder-states', FOLDER_SYNC_HOLD_REQUEST, 'folder-states']);
  expect(host.closed).toBe(1);
});

test('two accounts syncing the same brain never print the other folder state on attach or recheck', async () => {
  const other = '/synthetic/other-account';
  const otherState = folderState({ folder: other, phase: 'up-to-date' });
  const host = fakeHost(otherState);
  host.listed = [
    { projectUrl: BRAIN_URL, folder: FOLDER, state: otherState },
    { projectUrl: BRAIN_URL, folder: other, state: otherState },
  ];
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');
  expect(watching.out()).toMatch(/paused$/m);
  expect(watching.out()).not.toContain('up to date');

  host.emitEvent({ kind: 'state', projectUrl: BRAIN_URL, state: otherState });
  await expect.poll(() => host.requests.filter((kind) => kind === 'folder-states').length).toBe(2);
  expect(watching.out()).not.toContain('up to date');
  expect(watching.out().match(/paused$/gm)).toHaveLength(1);

  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
});

test('a failed recheck reconnects instead of silently ignoring a removal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = fakeHost(folderState({ phase: 'starting' }));
  const second = fakeHost(folderState({}));
  second.listed = [];
  const hosts = [first.client, second.client];
  const watching = watch(async () => hosts.shift() ?? second.client);
  await vi.waitFor(() => expect(watching.out()).toContain('Press Ctrl-C to stop'));

  first.listed = 'invalid-listing';
  first.emitEvent({
    kind: 'state',
    projectUrl: BRAIN_URL,
    state: folderState({ folder: '/synthetic/replacement', phase: 'up-to-date' }),
  });
  await vi.waitFor(() => expect(watching.out()).toContain('could not check folder sync'));
  expect(first.closed).toBe(1);

  await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
  expect(await watching.done).toBe(EXIT.refused);
  expect(watching.err()).toContain(`${FOLDER} is not synced on this computer.`);
  expect(second.closed).toBe(1);
});

test('an unbind emitted while attaching is not missed between folder-states and hold', async () => {
  const host = fakeHost(folderState({ phase: 'starting' }));
  const origRequest = host.client.request;
  host.client.request = async (kind, params, opts) => {
    const reply = await origRequest(kind, params, opts);
    if (kind === 'folder-states') {
      host.emitEvent({ kind: 'state', projectUrl: BRAIN_URL, state: null, folder: FOLDER });
    }
    return reply;
  };
  const watching = watch(async () => host.client);
  expect(await watching.done).toBe(EXIT.refused);
  expect(watching.out()).not.toContain('Press Ctrl-C to stop');
  expect(watching.err()).toContain(`${FOLDER} is not synced on this computer.`);
  expect(host.closed).toBe(1);
});

test('an ambiguous null state without bindingRetained rechecks and stays watching when the folder is still bound', async () => {
  const host = fakeHost(folderState({ phase: 'starting' }));
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');

  host.listed = [{ projectUrl: BRAIN_URL, folder: FOLDER, state: null }];
  host.emitEvent({ kind: 'state', projectUrl: BRAIN_URL, state: null });
  await expect.poll(watching.out).toMatch(/paused$/m);

  host.emit(folderState({ phase: 'up-to-date' }));
  expect(watching.out()).toContain('up to date');
  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
});

test('a null state naming a different folder on the same brain is ignored', async () => {
  const host = fakeHost(folderState({ phase: 'starting' }));
  const watching = watch(async () => host.client);
  await expect.poll(watching.out).toContain('Press Ctrl-C to stop');

  host.emitEvent({ kind: 'state', projectUrl: BRAIN_URL, state: null, folder: '/synthetic/other' });
  host.emit(folderState({ phase: 'up-to-date' }));
  expect(watching.out()).toContain('up to date');
  expect(host.requests).toEqual(['folder-states', FOLDER_SYNC_HOLD_REQUEST]);

  watching.signal('SIGINT');
  expect(await watching.done).toBe(EXIT.ok);
});
