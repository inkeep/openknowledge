import { EventEmitter } from 'node:events';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  createRemoteFolderBindingManager,
  type FolderRelayEvent,
} from '@inkeep/openknowledge-daemon/bindings';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { AgentHostIncoming } from '../../shared/agent-host.ts';
import { agentBrainFor } from '../agents/agent-brain.ts';
import { createAgentHost } from '../agents/agent-host.ts';
import { openCloudAgentBrain } from '../agents/window-agent-brain.ts';
import { CLOUD_SERVER, cloudBrainRef } from '../landing/references.test-helper.ts';
import { emptyState, type SavedAssetDrops } from '../state-store.ts';
import { installWithStandIns } from '../window-states/shell-window-main.test-helper.ts';
import { createAssetDropRegistry } from './asset-drops.ts';
import { createAssetStatusRelay } from './asset-status-relay.ts';
import { followFolderState } from './folder-state-follower.ts';

const ref = cloudBrainRef(1, 'team');
const BRAIN = cloudBrainBaseUrl(CLOUD_SERVER, ref.brainId);
const ALICE_FOLDER = '/Users/alice/Notes';
const BOB_FOLDER = '/Users/bob/Notes';

function remoteFolders(state: CloudFolderState | null | undefined) {
  let deliver: (event: FolderRelayEvent) => void = () => {};
  const remote = createRemoteFolderBindingManager({
    request: (kind) =>
      kind === 'folder-states'
        ? Promise.resolve(
            state === undefined
              ? []
              : [{ projectUrl: BRAIN, folder: state?.folder, principalId: 'principal-bob', state }],
          )
        : Promise.reject(new Error('no relayed call is expected')),
    roots: {
      loadBindings: () => [],
      currentPrincipal: () => 'principal-bob',
      stagingRoots: {
        locate: (brainUrl, account) => ({
          projectUrl: brainUrl,
          account,
          root: '/tmp/staging',
          folder: '/tmp/staging/files',
        }),
        record: () => undefined,
        recorded: () => false,
        forget: () => undefined,
        list: () => [],
      },
      realpath: (folder) => folder,
      logger: { error: () => undefined },
    },
    subscribe: (listener) => {
      deliver = listener;
      return () => undefined;
    },
  });
  onTestFinished(() => remote.dispose());
  return {
    remote,
    deliver: (event: FolderRelayEvent) =>
      deliver(event.kind === 'state' ? { principalId: 'principal-bob', ...event } : event),
  };
}

function folderState(folder: string): CloudFolderState {
  return {
    projectUrl: BRAIN,
    folder,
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
  };
}

const BOB = 'principal-bob';
const ALICE = 'principal-alice';

function rig(onBindingChange: (event: CloudFolderStateEvent) => void = () => {}) {
  let stored: SavedAssetDrops = emptyState();
  const account: { signedIn: string | null } = { signedIn: BOB };
  const signedInAccountOn = () => account.signedIn;
  const relay = createAssetStatusRelay({
    windows: () => [],
    brainOf: () => BRAIN,
    signedInAccountOn,
    windowShowsUnder: () => true,
  });
  const drops = createAssetDropRegistry({
    signedInAccountOn,
    accountRoots: (_brainUrl, owner) => [
      { kind: 'folder', folder: owner === ALICE ? ALICE_FOLDER : BOB_FOLDER },
    ],
    load: () => stored,
    save: (next) => {
      stored = next;
    },
    tracked: relay.tracked,
  });
  const follow = followFolderState({ relay, drops, signedInAccountOn, onBindingChange });
  return { relay, drops, follow, account };
}

function aliceUploadPending(r: ReturnType<typeof rig>): void {
  r.follow({ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
  r.drops.written({
    projectUrl: BRAIN,
    account: BOB,
    relPath: 'notes/shot.png',
    sha256: 'a'.repeat(64),
    deduped: false,
    root: { kind: 'folder', folder: ALICE_FOLDER },
  });
  r.relay.observe(
    BRAIN,
    {
      kind: 'upload-status',
      relPath: 'notes/shot.png',
      status: { kind: 'waiting-for-connection' },
    },
    'folder',
  );
}

test('folder changes refresh the open Cloud brain only on a running agent host', async () => {
  const sent: AgentHostIncoming[] = [];
  const child = Object.assign(new EventEmitter(), {
    postMessage: (message: AgentHostIncoming) => {
      sent.push(message);
      if (message.type === 'register')
        child.emit('message', { type: 'registered', requestId: message.requestId });
    },
    kill: () => true,
  });
  let forks = 0;
  const host = createAgentHost({
    fork: () => {
      forks += 1;
      return child;
    },
    log: { info: () => {}, warn: () => {} },
  });
  const brain = (syncedFolder: string | null) =>
    agentBrainFor({
      home: '/home',
      cliPath: '/app/openknowledge',
      cliCommand: 'openknowledge',
      cliCommandName: 'openknowledge',
      project: {
        kind: 'cloud',
        workspaceId: 'team',
        projectId: ref.brainId,
      },
      name: 'Notes',
      syncedFolder,
    });
  const { remote, deliver } = remoteFolders(null);
  const { main, registry, ipc } = installWithStandIns({ cloudFolders: () => remote });
  onTestFinished(() => main.dispose());
  const id = registry.open(1);
  await ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(id), {
    kind: 'report',
    view: { kind: 'brain', brain: ref, name: 'Notes' },
    toasts: null,
  });
  const current = (url: string) => {
    const shown = openCloudAgentBrain(main, url, (window) => window === id);
    return (
      shown &&
      agentBrainFor({
        home: '/home',
        cliPath: '/app/openknowledge',
        cliCommand: 'openknowledge',
        cliCommandName: 'openknowledge',
        project: shown.identity,
        name: shown.name,
        syncedFolder: shown.folder,
      })
    );
  };
  const refreshes: Promise<void>[] = [];
  const { follow } = rig(({ projectUrl }) => {
    refreshes.push(host.refreshBrainIfRunning(() => current(projectUrl)));
  });
  remote.onState(follow);
  deliver({ kind: 'state', projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
  expect(forks).toBe(0);
  expect(current(BRAIN)).toEqual(brain(ALICE_FOLDER));
  const endpoint = host.endpointFor(brain(ALICE_FOLDER), () => current(BRAIN));
  deliver({ kind: 'state', projectUrl: BRAIN, state: folderState(BOB_FOLDER) });
  child.emit('message', { type: 'ready', url: 'http://127.0.0.1:4000', token: 't' });
  await endpoint;
  await Promise.all(refreshes);
  expect(sent[0]).toMatchObject({ project: brain(BOB_FOLDER) });
  expect(sent.at(-1)).toMatchObject({
    type: 'register',
    project: { workDir: BOB_FOLDER, scratchWorkbench: false },
  });
  deliver({ kind: 'state', projectUrl: BRAIN, state: folderState(BOB_FOLDER) });
  deliver({
    kind: 'state',
    projectUrl: 'https://cloud.example/brains/22222222-2222-4222-8222-222222222222',
    state: null,
  });
  deliver({ kind: 'state', projectUrl: BRAIN, state: null });
  await Promise.all(refreshes);
  expect(sent).toHaveLength(3);
  expect(sent.at(-1)).toEqual({
    type: 'register',
    requestId: expect.any(Number),
    project: brain(null),
  });
  child.emit('exit', 0);
  deliver({ kind: 'state', projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
  await Promise.all(refreshes);
  expect(forks).toBe(1);
  expect(sent).toHaveLength(3);
});

describe('a brain whose folder changes hands between accounts', () => {
  test("the second account's first seed carries none of the first account's files, and the first account's kept upload stays removable", () => {
    const r = rig();
    aliceUploadPending(r);
    expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['notes/shot.png']);

    r.follow({ projectUrl: BRAIN, state: folderState(BOB_FOLDER) });

    expect(r.relay.seed(BRAIN)).toEqual([]);
    expect(r.drops.dropAt(BRAIN, 'notes/shot.png')?.sha256).toBe('a'.repeat(64));
    expect(
      r.drops.pendingAt(BRAIN, [{ kind: 'folder', folder: ALICE_FOLDER }]).map((p) => p.relPath),
    ).toEqual(['notes/shot.png']);
  });

  test('a later snapshot of the same folder keeps its file statuses', () => {
    const r = rig();
    aliceUploadPending(r);

    r.follow({ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });

    expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['notes/shot.png']);
  });

  test('an unbound brain loses its folder statuses and its folder drops', () => {
    const r = rig();
    aliceUploadPending(r);

    r.follow({ projectUrl: BRAIN, state: null });

    expect(r.relay.seed(BRAIN)).toEqual([]);
    expect(r.drops.dropAt(BRAIN, 'notes/shot.png')).toBeNull();
  });

  test.each([
    { next: folderState(BOB_FOLDER), shows: 'its own folder' },
    { next: null, shows: 'no folder' },
  ])(
    'the files of the account that signs in next survive its first folder report, with $shows',
    ({ next }) => {
      const changes: CloudFolderStateEvent[] = [];
      const r = rig((event) => changes.push(event));
      r.account.signedIn = ALICE;
      r.follow({ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
      const pending = (relPath: string, account: string) => {
        r.drops.written({
          projectUrl: BRAIN,
          account,
          relPath,
          sha256: 'a'.repeat(64),
          deduped: false,
          root: { kind: 'folder', folder: account === ALICE ? ALICE_FOLDER : BOB_FOLDER },
        });
        const status = { kind: 'waiting-for-connection' } as const;
        r.relay.observe(BRAIN, { kind: 'upload-status', relPath, status }, 'folder', account);
      };
      pending('alice.png', ALICE);
      r.account.signedIn = null;
      pending('bob.png', BOB);
      r.account.signedIn = BOB;

      r.follow({
        projectUrl: BRAIN,
        state: next,
        ...(next === null ? { bindingRetained: true } : {}),
      });

      expect(changes).toHaveLength(2);
      expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['bob.png']);
      expect(r.drops.dropAt(BRAIN, 'bob.png')).not.toBeNull();
      r.account.signedIn = ALICE;
      expect(r.relay.seed(BRAIN)).toEqual([]);
      expect(r.drops.dropAt(BRAIN, 'alice.png')).not.toBeNull();
    },
  );

  describe('a folder that finishes unlinking late', () => {
    const waiting = { kind: 'waiting-for-connection' } as const;
    const aliceUnlinked = {
      projectUrl: BRAIN,
      state: null,
      folder: ALICE_FOLDER,
      principalId: ALICE,
    } as const;

    function bothPending() {
      const r = rig();
      for (const [account, folder] of [
        [ALICE, ALICE_FOLDER],
        [BOB, BOB_FOLDER],
      ] as const) {
        const relPath = `${account}.png`;
        r.drops.written({
          projectUrl: BRAIN,
          account,
          relPath,
          sha256: 'a'.repeat(64),
          deduped: false,
          root: { kind: 'folder', folder },
        });
        r.relay.observe(
          BRAIN,
          { kind: 'upload-status', relPath, status: waiting },
          'folder',
          account,
        );
      }
      const kept = (account: string) => {
        const before = r.account.signedIn;
        r.account.signedIn = account;
        const relPath = `${account}.png`;
        const found = {
          status: r.relay.tracked(BRAIN, relPath),
          drop: r.drops.dropAt(BRAIN, relPath) !== null,
        };
        r.account.signedIn = before;
        return found;
      };
      return { ...r, kept };
    }

    test('after the next account signs in, loses its own files and leaves those of the next account', () => {
      const r = bothPending();
      r.account.signedIn = ALICE;
      r.follow({ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
      r.follow({ ...aliceUnlinked, bindingRetained: true });
      r.account.signedIn = BOB;
      expect(r.kept(ALICE)).toEqual({ status: false, drop: true });

      r.follow(aliceUnlinked);

      expect(r.kept(ALICE)).toEqual({ status: false, drop: false });
      expect(r.kept(BOB)).toEqual({ status: true, drop: true });
    });

    test('while no account is read and none was shown, still loses its own files only', () => {
      const r = bothPending();
      r.account.signedIn = null;

      r.follow(aliceUnlinked);

      expect(r.kept(ALICE)).toEqual({ status: false, drop: false });
      expect(r.kept(BOB)).toEqual({ status: true, drop: true });
    });

    test('from a background process that names no account, counts as the folder of the account last shown', () => {
      const r = bothPending();
      r.account.signedIn = ALICE;
      r.follow({ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
      r.account.signedIn = BOB;

      r.follow({ projectUrl: BRAIN, state: null });

      expect(r.kept(ALICE)).toEqual({ status: false, drop: false });
      expect(r.kept(BOB)).toEqual({ status: true, drop: true });
    });
  });

  test('a reconnect that omits the active binding clears its pending upload', async () => {
    const r = rig();
    const { remote, deliver } = remoteFolders(undefined);
    remote.onState(r.follow);
    deliver({ kind: 'state', projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
    aliceUploadPending(r);
    expect(r.drops.dropAt(BRAIN, 'notes/shot.png')?.sha256).toBe('a'.repeat(64));
    expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['notes/shot.png']);
    await remote.refresh();
    expect(remote.getState(BRAIN)).toBeNull();
    expect(r.relay.seed(BRAIN)).toEqual([]);
    expect(r.drops.dropAt(BRAIN, 'notes/shot.png')).toBeNull();
  });

  test.each([folderState(BOB_FOLDER), null])(
    "a reconnect with the next account's folder state %j drops the first account's statuses and keeps its upload removable",
    async (state) => {
      const folders: (string | null)[] = [];
      const r = rig((event) => {
        folders.push(event.state?.folder ?? null);
      });
      const { remote, deliver } = remoteFolders(state);
      remote.onState(r.follow);
      remote.onDaemonEvent((brainUrl, event, root) => r.relay.observe(brainUrl, event, root));
      deliver({ kind: 'state', projectUrl: BRAIN, state: folderState(ALICE_FOLDER) });
      r.drops.written({
        projectUrl: BRAIN,
        account: BOB,
        relPath: 'notes/shot.png',
        sha256: 'a'.repeat(64),
        deduped: false,
        root: { kind: 'folder', folder: ALICE_FOLDER },
      });
      deliver({
        kind: 'daemon',
        projectUrl: BRAIN,
        event: {
          kind: 'upload-status',
          relPath: 'notes/shot.png',
          status: { kind: 'waiting-for-connection' },
        },
        root: 'folder',
      });
      expect(r.relay.seed(BRAIN).map((entry) => entry.relPath)).toEqual(['notes/shot.png']);

      await remote.refresh();
      expect(remote.getState(BRAIN)).toEqual(state);
      expect(folders).toEqual([ALICE_FOLDER, state?.folder ?? null]);

      expect(r.relay.seed(BRAIN)).toEqual([]);
      expect(r.drops.dropAt(BRAIN, 'notes/shot.png')?.sha256).toBe('a'.repeat(64));
    },
  );
});
