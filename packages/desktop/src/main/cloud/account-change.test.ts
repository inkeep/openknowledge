import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CloudAssetStatusEvent,
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type CloudFolderBinding,
  createRemoteFolderBindingManager,
  type FolderRelayEvent,
} from '@inkeep/openknowledge-daemon/bindings';
import { expect, onTestFinished, test, vi } from 'vitest';
import { accountIdFor, type SignedInAccount } from '../endpoint-client/account-read.ts';
import { emptyState, type SavedAssetDrops } from '../state-store.ts';
import { cloudBrainOfUrl } from '../url-scheme.ts';
import {
  followSettledAccount,
  followWindowAccounts,
  withdrawFoldersFromOtherAccounts,
} from './account-change.ts';
import { assetRemoveGate, createAssetDropRegistry } from './asset-drops.ts';
import { createAssetStatusRelay } from './asset-status-relay.ts';
import { followFolderState } from './folder-state-follower.ts';
import { createLocalOnlyFiles } from './local-only-files.ts';
import {
  cloudWindowSpecFor,
  type ShownCloudBrain,
  showsUnder,
  windowReadsAsSignedInAccount,
} from './shown-cloud-windows.ts';

vi.mock('electron', () => ({ ipcMain: {} }));
const { broadcastCloudFolderState } = await import('./ipc.ts');

const ORIGIN = 'https://cloud.example';
const BRAIN = `${ORIGIN}/brains/11111111-1111-4111-8111-111111111111`;
const WINDOW = 7;
const SECOND_WINDOW = 8;
const ALICE: SignedInAccount = { status: 'signed-in', cloudOrigin: ORIGIN, accountId: 'alice' };
const BOB: SignedInAccount = { status: 'signed-in', cloudOrigin: ORIGIN, accountId: 'bob' };
const SIGNED_OUT: SignedInAccount = { status: 'signed-out' };
const UNKNOWN: SignedInAccount = { status: 'unknown' };
const ALICE_BINDING: CloudFolderBinding = {
  projectUrl: BRAIN,
  folder: '/Users/someone/Alice',
  projectDir: '/Users/someone/Alice',
  principalId: 'alice',
};
const BOB_BINDING: CloudFolderBinding = {
  projectUrl: BRAIN,
  folder: '/Users/someone/Bob',
  projectDir: '/Users/someone/Bob',
  principalId: 'bob',
};

function bobState(fields: Partial<CloudFolderState> = {}): CloudFolderState {
  return aliceState({ folder: BOB_BINDING.folder, ...fields });
}

function shownUnder(accountId: string): ShownCloudBrain {
  const brain = cloudBrainOfUrl(BRAIN);
  if (brain?.host !== 'cloud') throw new Error('the fixture brain must parse');
  return { brain, reportedAccountId: accountId, name: 'Notes' };
}

function aliceState(fields: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: BRAIN,
    folder: ALICE_BINDING.folder,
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
    updatedAt: 0,
    ...fields,
  };
}

function computer(bindings: readonly CloudFolderBinding[] = [ALICE_BINDING]) {
  let account = UNKNOWN;
  const accountListeners = new Set<() => void>();
  const signedInAccountOn = (brainUrl: string) => accountIdFor(account, brainUrl);
  let deliver: (event: FolderRelayEvent) => void = () => {};
  const folders = createRemoteFolderBindingManager({
    request: async () => ({ value: null }),
    subscribe: (listener) => {
      deliver = listener;
      return () => {};
    },
    roots: {
      loadBindings: () => bindings,
      currentPrincipal: signedInAccountOn,
      stagingRoots: {
        locate: (brainUrl, principal) => ({
          projectUrl: brainUrl,
          account: principal,
          root: `/staging/${principal}`,
          folder: `/staging/${principal}/files`,
        }),
        record: () => {},
        recorded: () => false,
        forget: () => {},
        list: () => [],
      },
      realpath: (folder) => folder,
      logger: { error: () => {} },
    },
  });
  onTestFinished(() => folders.dispose());
  const uploads: CloudAssetStatusEvent[] = [];
  const shown = new Map<number, ShownCloudBrain>([[WINDOW, shownUnder('alice')]]);
  const toWindows: { windowId: number; told: string | null }[] = [];
  const tell = (windowId: number, told: string | null) => toWindows.push({ windowId, told });
  const shownIn = (id: number | undefined) => (id === undefined ? null : (shown.get(id) ?? null));
  const cloudWindowSpec = (id: number) => {
    const brain = shownIn(id);
    return brain === null ? null : cloudWindowSpecFor(brain);
  };
  const brainOf = (id: number) => cloudWindowSpec(id)?.projectUrl ?? null;
  const relay = createAssetStatusRelay({
    windows: () =>
      [...shown.keys()].map((id) => ({
        id,
        send: (event) => {
          if (id === WINDOW) uploads.push(event);
          tell(id, `${event.kind} ${event.relPath}`);
        },
      })),
    brainOf,
    signedInAccountOn,
    windowShowsUnder: (id, asked) => {
      const brain = shownIn(id);
      return brain === null || showsUnder(brain, asked);
    },
  });
  let storedDrops: SavedAssetDrops = emptyState();
  const drops = createAssetDropRegistry({
    load: () => storedDrops,
    save: (next) => {
      storedDrops = next;
    },
    tracked: relay.tracked,
    signedInAccountOn,
    accountRoots: (brainUrl, principal) => folders.accountRoots(brainUrl, principal),
  });
  folders.onDaemonEvent((brainUrl, event, root, owner) => {
    relay.observe(brainUrl, event, root, owner);
    drops.observe(brainUrl, event, root, owner);
  });
  const agentRefreshes: (string | null)[] = [];
  const windowAgentRefreshes: string[] = [];
  const heard: CloudFolderStateEvent[] = [];
  const reads = windowReadsAsSignedInAccount({ brainOf, shown: shownIn, signedInAccountOn });
  const broadcast = (ids: Iterable<number>, event: CloudFolderStateEvent) =>
    broadcastCloudFolderState(
      { cloudWindowSpec },
      [...ids].map((id) => ({
        webContents: {
          id,
          isDestroyed: () => false,
          send: (channel: string, payload: CloudFolderStateEvent) => {
            expect(channel).toBe('ok:cloud:folder-state');
            expect(payload).toEqual(event);
            tell(id, payload.state?.folder ?? null);
          },
        },
      })),
      event,
      reads,
    );
  folders.onState(
    followFolderState({ relay, drops, signedInAccountOn, onBindingChange: () => {} }),
  );
  folders.onState((event) => {
    heard.push(event);
    broadcast(shown.keys(), event);
  });
  const windowFolders = {
    windows: () => shown.keys(),
    shown: shownIn,
    folders,
    sendFolderState: (id: number, event: CloudFolderStateEvent) => broadcast([id], event),
  };
  const windowsReported = followWindowAccounts({
    ...windowFolders,
    uploads: relay,
    refreshAgent: (brainUrl) => windowAgentRefreshes.push(brainUrl),
  });
  windowsReported();
  onTestFinished(
    followSettledAccount({
      account: {
        current: () => account,
        onChange: (listener) => {
          accountListeners.add(listener);
          return () => accountListeners.delete(listener);
        },
      },
      folders,
      withdrawFolders: () => withdrawFoldersFromOtherAccounts({ ...windowFolders, reads }),
      uploads: relay,
      refreshAgents: () => agentRefreshes.push(folders.getState(BRAIN)?.folder ?? null),
    }),
  );
  const upload = (relPath: string, root: 'folder' | 'staging', principalId: string) =>
    deliver({
      kind: 'daemon',
      projectUrl: BRAIN,
      event: { kind: 'upload-status', relPath, status: { kind: 'waiting-for-connection' } },
      root,
      principalId,
    });
  return {
    folders,
    relay,
    drops,
    removable: assetRemoveGate({ relay, drops, signedInAccountOn }),
    uploads,
    heard,
    agentRefreshes,
    windowAgentRefreshes,
    upload,
    dropped: (relPath: string, binding: CloudFolderBinding) =>
      drops.written({
        projectUrl: BRAIN,
        account: binding.principalId ?? '',
        relPath,
        sha256: 'a'.repeat(64),
        deduped: false,
        root: { kind: 'folder', folder: binding.folder },
      }),
    report: (windowId: number, accountId: string) => {
      shown.set(windowId, shownUnder(accountId));
      windowsReported();
    },
    toldTo: (windowId: number) =>
      toWindows.filter((entry) => entry.windowId === windowId).map(({ told }) => told),
    announce: (state: CloudFolderState | null, fields: { bindingRetained?: true } = {}) =>
      deliver({ kind: 'state', projectUrl: BRAIN, state, ...fields }),
    read: (next: SignedInAccount) => {
      account = next;
      for (const listener of accountListeners) listener();
    },
  };
}

test('signing out and in as someone else leaves nothing of the first account, whatever order the background process reports in', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'ok-account-change-'));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const missing = join(parent, 'missing-alice');
  const c = computer([{ ...ALICE_BINDING, folder: missing, projectDir: missing }]);
  const localOnly = createLocalOnlyFiles({
    boundFolder: (brainUrl) => c.folders.getState(brainUrl)?.folder ?? null,
    openSafely: async () => ({ ok: true }),
    showItemInFolder: () => {},
  });
  const listLocalOnly = async () =>
    (await localOnly.list(BRAIN, { kind: 'local-only-list', path: '', limit: 10 })).result;
  c.read(ALICE);
  c.announce(aliceState({ folder: missing }));
  c.dropped('alice-synced.png', { ...ALICE_BINDING, folder: missing });
  c.upload('alice-staged.png', 'staging', 'alice');
  c.upload('alice-synced.png', 'folder', 'alice');
  expect(c.relay.seed(BRAIN)).toHaveLength(2);
  await expect(listLocalOnly()).resolves.toMatchObject({ reason: 'folder-missing' });

  c.read(UNKNOWN);
  c.announce(aliceState({ folder: missing, phase: 'paused', pauseReason: 'signed-out' }));
  c.read(SIGNED_OUT);
  expect(c.heard.at(-1)).toEqual({ projectUrl: BRAIN, state: null, bindingRetained: true });
  const removed = c.uploads.filter((event) => event.kind === 'removed');
  expect(removed.map((event) => event.relPath).sort()).toEqual([
    'alice-staged.png',
    'alice-synced.png',
  ]);

  c.heard.length = 0;
  c.uploads.length = 0;
  c.read(UNKNOWN);
  c.read(BOB);
  c.announce(
    aliceState({ folder: missing, phase: 'paused', pauseReason: 'signed-out', updatedAt: 1 }),
  );
  c.upload('alice-late.png', 'staging', 'alice');

  expect(c.folders.getState(BRAIN)).toBeNull();
  expect(c.relay.seed(BRAIN)).toEqual([]);
  expect(c.heard).toEqual([]);
  expect(c.uploads).toEqual([]);
  await expect(listLocalOnly()).resolves.toEqual({ ok: false, reason: 'not-bound' });
  expect(c.folders.writeRoot(BRAIN)).toMatchObject({ folder: '/staging/bob/files' });
  c.read(ALICE);
  expect(c.drops.dropAt(BRAIN, 'alice-synced.png')).not.toBeNull();
});

test('while the account is being read again the same account keeps its folder and uploads in its windows', () => {
  const c = computer();
  c.read(ALICE);
  c.announce(aliceState());
  c.upload('held.png', 'folder', 'alice');
  c.heard.length = 0;
  c.uploads.length = 0;

  c.read(UNKNOWN);
  expect(c.heard).toEqual([]);
  expect(c.uploads).toEqual([]);

  c.read(ALICE);
  expect(c.heard).toEqual([{ projectUrl: BRAIN, state: aliceState() }]);
  expect(c.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['held.png']);
  expect(c.agentRefreshes.at(-1)).toBe(ALICE_BINDING.folder);
});

test('a folder reported before the account is first read reaches windows once it is', () => {
  const c = computer();
  c.announce(aliceState());
  c.upload('early.png', 'staging', 'alice');
  expect(c.heard).toEqual([]);

  c.read(ALICE);

  expect(c.heard).toEqual([{ projectUrl: BRAIN, state: aliceState() }]);
  expect(c.uploads).toMatchObject([{ kind: 'status', relPath: 'early.png' }]);
});

test('a direct switch keeps and shows the files the next account reported before its sign-in settled', () => {
  const c = computer([ALICE_BINDING, BOB_BINDING]);
  c.report(SECOND_WINDOW, 'bob');
  c.read(ALICE);
  c.announce(aliceState());
  c.upload('alice.png', 'folder', 'alice');

  c.read(UNKNOWN);
  c.announce(bobState());
  c.upload('bob-synced.png', 'folder', 'bob');
  c.upload('bob-staged.png', 'staging', 'bob');
  c.read(BOB);

  expect(c.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual([
    'bob-staged.png',
    'bob-synced.png',
  ]);
  expect(c.toldTo(SECOND_WINDOW)).toEqual([
    BOB_BINDING.folder,
    'status bob-synced.png',
    'status bob-staged.png',
  ]);
  expect(c.toldTo(WINDOW)).toEqual([
    ALICE_BINDING.folder,
    'status alice.png',
    null,
    'removed alice.png',
  ]);
  expect(c.agentRefreshes.at(-1)).toBe(BOB_BINDING.folder);
});

test('a window still showing the first account is sent nothing of the next until it shows that account', () => {
  const c = computer([ALICE_BINDING, BOB_BINDING]);
  c.read(ALICE);
  c.announce(aliceState());
  c.upload('alice.png', 'folder', 'alice');
  c.read(BOB);
  c.announce(bobState());
  c.upload('bob.png', 'folder', 'bob');
  c.announce(bobState({ pending: 1, updatedAt: 1 }));

  expect(c.toldTo(WINDOW)).toEqual([
    ALICE_BINDING.folder,
    'status alice.png',
    null,
    'removed alice.png',
  ]);
  expect(c.windowAgentRefreshes).toEqual([]);

  const before = c.toldTo(WINDOW).length;
  c.report(WINDOW, 'bob');
  c.report(WINDOW, 'bob');

  expect(c.toldTo(WINDOW).slice(before)).toEqual([BOB_BINDING.folder, 'status bob.png']);
  expect(c.windowAgentRefreshes).toEqual([BRAIN]);

  c.announce(bobState({ updatedAt: 2 }));
  expect(c.toldTo(WINDOW).at(-1)).toBe(BOB_BINDING.folder);
});

test('a window that already shows the next account when its sign-in settles is sent its state once', () => {
  const c = computer([ALICE_BINDING, BOB_BINDING]);
  c.read(ALICE);
  c.announce(aliceState());
  c.read(UNKNOWN);
  c.report(WINDOW, 'bob');
  c.announce(bobState());
  c.upload('bob.png', 'staging', 'bob');
  const before = c.toldTo(WINDOW).length;

  c.read(BOB);

  expect(c.toldTo(WINDOW).slice(before)).toEqual([BOB_BINDING.folder, 'status bob.png']);
});

test('switching to an account with no folder keeps the saved drops of the first account for its return', () => {
  const c = computer();
  c.read(ALICE);
  c.announce(aliceState());
  c.dropped('alice.png', ALICE_BINDING);
  c.upload('alice.png', 'folder', 'alice');
  expect(c.removable(BRAIN, 'alice.png').kind).toBe('drop');

  c.announce(null, { bindingRetained: true });
  c.read(UNKNOWN);
  c.read(BOB);
  c.announce(null, { bindingRetained: true });
  expect(c.drops.dropAt(BRAIN, 'alice.png')).toBeNull();
  expect(c.drops.pendingIn(BRAIN, [{ kind: 'folder', folder: ALICE_BINDING.folder }])).toEqual([
    'alice.png',
  ]);

  c.read(UNKNOWN);
  c.read(ALICE);
  c.announce(aliceState({ updatedAt: 1 }));
  c.upload('alice.png', 'folder', 'alice');
  expect(c.removable(BRAIN, 'alice.png')).toEqual({
    kind: 'drop',
    sha256: 'a'.repeat(64),
    account: 'alice',
  });

  c.announce(null);
  expect(c.drops.dropAt(BRAIN, 'alice.png')).toBeNull();
});
