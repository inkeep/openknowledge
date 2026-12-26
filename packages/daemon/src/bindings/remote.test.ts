import type {
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type ControlConnection, serveMethodRelay } from '@inkeep/openknowledge-core/server';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { DaemonEvent } from '../index.ts';
import type { CloudFolderBinding } from './folder-bindings.ts';
import { readFolderMessage, readFolderRequest, writeFolderMessage } from './folder-messages.ts';
import {
  createRemoteFolderBindingManager,
  type FolderRelayEvent,
  RELAYED_FOLDER_METHODS,
} from './remote.ts';
import { stagingRootFor } from './staging-roots.ts';

const BRAIN = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';

function remoteManager(sent: { kind: string; method: unknown; args: unknown }[]) {
  return createRemoteFolderBindingManager({
    request: async (kind, params) => {
      sent.push({ kind, method: params.method, args: params.args });
      return { value: null };
    },
    subscribe: () => () => {},
    roots: {
      loadBindings: () => [],
      currentPrincipal: () => null,
      stagingRoots: {
        locate: (brainUrl, principalId) => stagingRootFor('/staging', brainUrl, principalId),
        record: () => {},
        recorded: () => false,
        forget: () => {},
        list: () => [],
      },
      realpath: (folder) => folder,
      logger: { error: () => {} },
    },
  });
}

test('the app asks a background process to resume a brain as resumeForBrain', async () => {
  const sent: { kind: string; method: unknown; args: unknown }[] = [];
  await remoteManager(sent).resumeForBrain(BRAIN);
  expect(sent).toEqual([{ kind: 'folder', method: 'resumeForBrain', args: [BRAIN] }]);
});

test('a background process resumes a brain asked for as resumeForBrain and refuses the earlier resumeForProject', async () => {
  const resumed: string[] = [];
  const relay = serveMethodRelay(
    {
      resumeForBrain: async (brainUrl: string) => {
        resumed.push(brainUrl);
      },
    },
    RELAYED_FOLDER_METHODS,
  );
  const connection: ControlConnection = {
    id: 1,
    client: 'app',
    topics: new Set(),
    ask: async () => null,
  };
  await expect(
    relay({ method: 'resumeForBrain', args: [BRAIN] }, connection, () => {}),
  ).resolves.toEqual({
    value: null,
  });
  await expect(
    relay({ method: 'resumeForProject', args: [BRAIN] }, connection, () => {}),
  ).rejects.toMatchObject({
    code: 'unsupported',
    message: 'Method resumeForProject is not relayed.',
  });
  expect(resumed).toEqual([BRAIN]);
});

test('folder relays use the same paths with an earlier desktop or host', () => {
  const path = 'plans/draft.md';
  const sent: { kind: string; method: unknown; args: unknown }[] = [];
  remoteManager(sent).leaseLinks(BRAIN, { relPath: 'a.png', documentPath: path });
  const lease = { relPath: 'a.png', docName: path };
  expect(sent[0].args).toEqual([BRAIN, lease]);
  expect(readFolderRequest({ args: [BRAIN, lease] }).args).toEqual([
    BRAIN,
    { relPath: 'a.png', documentPath: path },
  ]);
  expect(writeFolderMessage({ args: [BRAIN, { pagePath: null }] })).toEqual({
    args: [BRAIN, { pageDocName: null }],
  });
  const query = {
    command: { kind: 'synced-location', item: { kind: 'document', documentPath: path } },
  };
  const wireQuery = {
    command: { kind: 'synced-location', item: { kind: 'document', docName: path } },
  };
  expect(writeFolderMessage(query)).toEqual(wireQuery);
  expect(readFolderMessage(wireQuery)).toEqual(query);
  for (const field of ['value', 'event', 'result']) {
    const internal = { [field]: { documentPath: path } };
    const wire = { [field]: { docName: path } };
    expect(writeFolderMessage(internal)).toEqual(wire);
    expect(readFolderMessage(wire)).toEqual(internal);
  }
  const state = { state: { stuck: [{ documentPath: path }] } };
  const stored = { state: { stuck: [{ docName: path }] } };
  expect(writeFolderMessage(state)).toEqual(stored);
  expect(readFolderMessage([stored])).toEqual([state]);
});

describe('folder state follows the signed-in account', () => {
  const ALICE = 'principal-alice';
  const BOB = 'principal-bob';
  const ALICE_FOLDER = '/Users/someone/Alice';
  const BOB_FOLDER = '/Users/someone/Bob';
  const ALICE_BINDING: CloudFolderBinding = {
    projectUrl: BRAIN,
    folder: ALICE_FOLDER,
    projectDir: ALICE_FOLDER,
    principalId: ALICE,
  };
  const BOB_BINDING: CloudFolderBinding = {
    projectUrl: BRAIN,
    folder: BOB_FOLDER,
    projectDir: BOB_FOLDER,
    principalId: BOB,
  };

  function folderState(folder: string, fields: Partial<CloudFolderState> = {}): CloudFolderState {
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
      ...fields,
    };
  }

  const pausedForSignOut = folderState(ALICE_FOLDER, {
    phase: 'paused',
    pauseReason: 'signed-out',
    updatedAt: 1,
  });

  function accountRig(
    bindings: readonly CloudFolderBinding[],
    signedIn: string | null,
    listed: readonly unknown[] = [],
  ) {
    const account = { signedIn };
    const saved = { bindings };
    let deliver: (event: FolderRelayEvent) => void = () => {};
    const remote = createRemoteFolderBindingManager({
      request: async (kind) => (kind === 'folder-states' ? listed : { value: null }),
      subscribe: (listener) => {
        deliver = listener;
        return () => {};
      },
      roots: {
        loadBindings: () => saved.bindings,
        currentPrincipal: () => account.signedIn,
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
    onTestFinished(() => remote.dispose());
    const heard: CloudFolderStateEvent[] = [];
    remote.onState((event) => heard.push(event));
    return {
      account,
      saved,
      remote,
      heard,
      announce: (state: CloudFolderState | null) =>
        deliver({ kind: 'state', projectUrl: BRAIN, state }),
      deliver: (event: FolderRelayEvent) => deliver(event),
    };
  }

  test('signing out stops reads and writes in the folder even while the background process still names it', () => {
    const { account, remote, announce } = accountRig([ALICE_BINDING], ALICE);
    announce(folderState(ALICE_FOLDER));
    expect(remote.getState(BRAIN)?.folder).toBe(ALICE_FOLDER);
    expect(remote.writeRoot(BRAIN)).toEqual({
      kind: 'folder',
      folder: ALICE_FOLDER,
      projectDir: ALICE_FOLDER,
    });

    account.signedIn = null;
    announce(pausedForSignOut);

    expect(remote.getState(BRAIN)).toBeNull();
    expect(remote.assetRoots(BRAIN)).toEqual([]);
    expect(remote.writeRoot(BRAIN)).toEqual({ kind: 'refused', reason: 'staging-unavailable' });
  });

  test('switching accounts stages the next account and never writes into the folder of the one before', () => {
    const { account, saved, remote, announce } = accountRig([ALICE_BINDING], ALICE);
    announce(folderState(ALICE_FOLDER));

    account.signedIn = BOB;
    announce(pausedForSignOut);

    const staged = `/staging/${BOB}/files`;
    expect(remote.getState(BRAIN)).toBeNull();
    expect(remote.assetRoots(BRAIN)).toEqual([{ kind: 'staging', folder: staged }]);
    expect(remote.writeRoot(BRAIN)).toEqual({
      kind: 'staging',
      folder: staged,
      projectDir: staged,
    });

    saved.bindings = [ALICE_BINDING, BOB_BINDING];
    expect(remote.getState(BRAIN)).toBeNull();
    expect(remote.writeRoot(BRAIN)).toEqual({
      kind: 'folder',
      folder: BOB_FOLDER,
      projectDir: BOB_FOLDER,
    });

    announce(folderState(BOB_FOLDER));
    expect(remote.getState(BRAIN)?.folder).toBe(BOB_FOLDER);
  });

  test('a folder no account has claimed yet belongs to whoever is signed in and to nobody signed out', () => {
    const { account, remote, announce } = accountRig(
      [{ ...ALICE_BINDING, principalId: null }],
      BOB,
    );
    announce(folderState(ALICE_FOLDER));
    expect(remote.getState(BRAIN)?.folder).toBe(ALICE_FOLDER);

    account.signedIn = null;
    expect(remote.getState(BRAIN)).toBeNull();
    expect(remote.writeRoot(BRAIN)).toEqual({ kind: 'refused', reason: 'staging-unavailable' });
  });

  test('a folder linked a moment ago is shown to the account that linked it before its saved binding arrives, and to no other', () => {
    const { account, remote, heard, deliver } = accountRig([], BOB);
    const linked = folderState(BOB_FOLDER);
    deliver({ kind: 'state', projectUrl: BRAIN, state: linked, principalId: BOB });
    expect(remote.getState(BRAIN)?.folder).toBe(BOB_FOLDER);
    expect(remote.writeRoot(BRAIN)).toMatchObject({ kind: 'folder', folder: BOB_FOLDER });
    expect(heard).toEqual([{ projectUrl: BRAIN, state: linked }]);

    account.signedIn = ALICE;
    expect(remote.getState(BRAIN)).toBeNull();
    expect(remote.writeRoot(BRAIN)).toMatchObject({ folder: `/staging/${ALICE}/files` });
    deliver({ kind: 'state', projectUrl: BRAIN, state: linked, principalId: BOB });
    expect(heard).toHaveLength(1);
  });

  test('a folder that is neither saved nor reported with an account waits for the list that names its account', async () => {
    const linked = folderState(BOB_FOLDER);
    const listed = [{ projectUrl: BRAIN, folder: BOB_FOLDER, principalId: BOB, state: linked }];
    for (const signedIn of [BOB, ALICE]) {
      const { remote, heard, announce } = accountRig([], signedIn, listed);
      announce(linked);
      expect(remote.getState(BRAIN)).toBeNull();
      expect(heard).toEqual([]);

      await remote.refresh();

      const shown = signedIn === BOB ? linked : null;
      expect(remote.getState(BRAIN)).toEqual(shown);
      expect(heard).toEqual(shown === null ? [] : [{ projectUrl: BRAIN, state: linked }]);
    }
  });

  test('a folder reported before anyone claimed it is closed to other accounts once its saved binding names one', () => {
    const { account, saved, remote, deliver } = accountRig([], ALICE);
    const state = folderState(ALICE_FOLDER);
    deliver({ kind: 'state', projectUrl: BRAIN, state, principalId: null });
    expect(remote.getState(BRAIN)).toEqual(state);

    saved.bindings = [ALICE_BINDING];
    expect(remote.getState(BRAIN)).toEqual(state);
    account.signedIn = BOB;
    expect(remote.getState(BRAIN)).toBeNull();
    expect(remote.writeRoot(BRAIN)).toMatchObject({ folder: `/staging/${BOB}/files` });
  });

  test('a list from an earlier host that carries no state leaves the saved folder in place', async () => {
    const listed = [{ projectUrl: BRAIN, folder: BOB_FOLDER, principalId: BOB }];
    const { remote, heard } = accountRig([BOB_BINDING], BOB, listed);
    await remote.refresh();
    expect(remote.getState(BRAIN)).toBeNull();
    expect(remote.writeRoot(BRAIN)).toMatchObject({ kind: 'folder', folder: BOB_FOLDER });
    expect(heard).toEqual([]);
  });

  test('a list naming the folders of two accounts gives the state to the account whose folder it describes', async () => {
    const state = folderState(BOB_FOLDER);
    const listed = [
      { projectUrl: BRAIN, folder: ALICE_FOLDER, principalId: ALICE, state },
      { projectUrl: BRAIN, folder: BOB_FOLDER, principalId: BOB, state },
    ];
    const { account, remote, heard } = accountRig([], ALICE, listed);
    await remote.refresh();
    expect(remote.getState(BRAIN)).toBeNull();
    expect(heard).toEqual([]);

    account.signedIn = BOB;
    remote.accountSettled();
    expect(heard).toEqual([{ projectUrl: BRAIN, state }]);
  });

  test('a brain with no folder for the signed-in account is told apart from an unlinked one', () => {
    const { heard, deliver } = accountRig([ALICE_BINDING], BOB);
    deliver({ kind: 'state', projectUrl: BRAIN, state: null, bindingRetained: true });
    deliver({ kind: 'state', projectUrl: BRAIN, state: null });
    expect(heard).toEqual([
      { projectUrl: BRAIN, state: null, bindingRetained: true },
      { projectUrl: BRAIN, state: null },
    ]);
  });

  test('a folder that goes away is reported with its account, whether the background process says so or stops listing it', async () => {
    const gone = { projectUrl: BRAIN, state: null, folder: ALICE_FOLDER, principalId: ALICE };
    const { account, remote, heard, deliver } = accountRig([], ALICE);
    const shown = { kind: 'state', projectUrl: BRAIN, principalId: ALICE } as const;
    deliver({ ...shown, state: folderState(ALICE_FOLDER) });
    account.signedIn = BOB;
    heard.length = 0;

    remote.accountSettled();
    expect(heard).toEqual([{ ...gone, bindingRetained: true }]);
    deliver({ kind: 'state', ...gone });
    expect(heard.at(-1)).toEqual(gone);

    deliver({ ...shown, state: folderState(ALICE_FOLDER) });
    heard.length = 0;
    await remote.refresh();
    expect(heard).toEqual([gone]);

    const listedRig = accountRig([], ALICE, [
      { projectUrl: BRAIN, folder: ALICE_FOLDER, principalId: ALICE, state: null },
    ]);
    listedRig.deliver({ ...shown, state: folderState(ALICE_FOLDER) });
    listedRig.account.signedIn = BOB;
    listedRig.heard.length = 0;
    await listedRig.remote.refresh();
    expect(listedRig.heard).toEqual([{ ...gone, bindingRetained: true }]);
  });

  test('windows are told once the account settles, and a folder kept for its account is not reported as unlinked', () => {
    const { account, remote, heard, announce } = accountRig([ALICE_BINDING], null);
    announce(folderState(ALICE_FOLDER));
    expect(heard).toEqual([]);

    account.signedIn = ALICE;
    remote.accountSettled();
    expect(heard).toEqual([{ projectUrl: BRAIN, state: folderState(ALICE_FOLDER) }]);

    heard.length = 0;
    account.signedIn = null;
    announce(pausedForSignOut);
    expect(heard).toEqual([]);
    remote.accountSettled();
    remote.accountSettled();
    expect(heard).toEqual([{ projectUrl: BRAIN, state: null, bindingRetained: true }]);

    heard.length = 0;
    account.signedIn = ALICE;
    announce(folderState(ALICE_FOLDER, { updatedAt: 2 }));
    expect(heard).toEqual([
      { projectUrl: BRAIN, state: folderState(ALICE_FOLDER, { updatedAt: 2 }) },
    ]);
  });

  test('a refresh does not announce the folder of another account', async () => {
    const { remote, heard } = accountRigListing(folderState(ALICE_FOLDER), BOB);
    await remote.refresh();
    expect(heard).toEqual([]);
    expect(remote.getState(BRAIN)).toBeNull();
  });

  function accountRigListing(state: CloudFolderState, signedIn: string) {
    const remote = createRemoteFolderBindingManager({
      request: async () => [{ projectUrl: BRAIN, state }],
      subscribe: () => () => {},
      roots: {
        loadBindings: () => [ALICE_BINDING],
        currentPrincipal: () => signedIn,
        stagingRoots: {
          locate: () => ({ projectUrl: BRAIN, account: '', root: '', folder: '' }),
          record: () => {},
          recorded: () => false,
          forget: () => {},
          list: () => [],
        },
        realpath: (folder) => folder,
        logger: { error: () => {} },
      },
    });
    onTestFinished(() => remote.dispose());
    const heard: CloudFolderStateEvent[] = [];
    remote.onState((event) => heard.push(event));
    return { remote, heard };
  }

  test('a file event reaches the app with the account whose sync sent it, when the background process names one', () => {
    const { remote, deliver } = accountRig([ALICE_BINDING], BOB);
    const owners: (string | null)[] = [];
    remote.onDaemonEvent((_brainUrl, _event, _root, owner) => owners.push(owner));
    const event: DaemonEvent = {
      kind: 'upload-status',
      relPath: 'shot.png',
      status: { kind: 'waiting-for-connection' },
    };
    deliver({ kind: 'daemon', projectUrl: BRAIN, event, root: 'staging', principalId: ALICE });
    deliver({ kind: 'daemon', projectUrl: BRAIN, event, root: 'staging' });
    expect(owners).toEqual([ALICE, null]);
  });
});
