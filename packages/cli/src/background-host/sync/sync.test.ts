import assert from 'node:assert/strict';
import { execFileSync, fork, type SpawnOptions, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import type { CloudAuthState } from '@inkeep/openknowledge-core/desktop-bridge';
import { PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE } from '@inkeep/openknowledge-core/public-api';
import {
  backgroundHostPaths,
  type ControlConnection,
  type ControlServer,
  connectControlSocket,
  findCloudFolderBinding,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import {
  BindingSafetyGate,
  bindingStateDir,
  CustodyStore,
  FolderLock,
  IMPORT_STAMP_FILE,
  type UploadNowHandoff,
} from '@inkeep/openknowledge-daemon';
import {
  createRemoteFolderBindingManager,
  createStagingRoots,
  type FolderRelayEvent,
  FolderShutdownHeldError,
  FolderShutdownTimeoutError,
  type FolderStateChange,
  STAGING_ROOTS_DIR,
  settleFolderPass,
  stagingRootFor,
} from '@inkeep/openknowledge-daemon/bindings';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createGitFixture } from '../../../../daemon/src/git-coverage/git-fixture.test-helper.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import * as openTargets from '../../utils/open-target.ts';
import { CLI_ENTRY } from '../testing/host-process.test-helper.ts';
import { createHostBrainCredentials, type HostBrainCredentials } from './brain-credentials.ts';
import {
  FOLDER_SYNC_LINGER_MS,
  FOLDER_SYNC_NOT_RUNNING,
  FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT,
  FOLDER_SYNC_RELEASE_REQUEST,
  FOLDER_SYNC_RUNNING_REQUEST,
} from './folder-sync-running.ts';
import { pendingFolderBrains, pendingFolderBrainsPath } from './pending-folder-brains.ts';
import {
  createHostHandoffs,
  createHostRegistry,
  folderBrainDiscovery,
  folderHostEnv,
  HANDOFF_RETRY_MS,
  type HostSync,
  readRegistry,
  startHostSync,
} from './sync.ts';

let home: string;
let sync: HostSync | undefined;
let ensured: string[];

function cliConnection(id = 1): ControlConnection {
  return {
    id,
    client: 'cli',
    topics: new Set(),
    ask: async (kind) => {
      throw new Error(`Unexpected question for the CLI: ${kind}`);
    },
  };
}

const credentials: HostBrainCredentials = {
  currentCredential: () => null,
  apiOrigin: () => 'https://cloud.example.com',
  currentPrincipal: () => null,
  onAuthState: () => () => undefined,
  ensure: async (brainUrl) => {
    ensured.push(brainUrl);
  },
  whenOpen: async () => 'ready',
  settingUpFor: () => null,
  refreshFailed: () => false,
  unreached: () => [],
  onUnreached: () => () => undefined,
  rejected: () => undefined,
  brainDeleted: () => undefined,
  onBrainDeleted: () => () => undefined,
  close: () => undefined,
};

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-host-sync-')));
  chmodSync(home, 0o700);
  ensured = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await sync?.close();
  sync = undefined;
  rmSync(home, { recursive: true, force: true });
});

function start(
  registry?: Parameters<typeof startHostSync>[0]['registry'],
  using: HostBrainCredentials = credentials,
  log: (message: string) => void = () => undefined,
) {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  sync = startHostSync({
    ...(registry ? { registry } : {}),
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log,
    credentials: using,
    appConnection: () => undefined,
    publish: () => undefined,
  });
  return { paths, sync };
}

function observeStates(started: HostSync) {
  const changes: FolderStateChange[] = [];
  started.manager.onState((change) => changes.push(change));
  return changes;
}

function seed(bindings: { projectUrl: string; folder: string; projectDir?: string }[]) {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      bindings: bindings.map((binding) => ({ ...binding, principalId: null })),
    }),
  );
}

test('a folder refused as a home folder, drive top or system folder is named as unsafe; any other refusal stays unreadable', () => {
  expect(
    (['home-directory', 'filesystem-root', 'system-directory'] as const).map((reason) =>
      folderBrainDiscovery({ kind: 'rejected', reason }),
    ),
  ).toEqual(['home-directory', 'filesystem-root', 'system-directory']);
  expect(
    (['symlink-escape', 'unreadable'] as const).map((reason) =>
      folderBrainDiscovery({ kind: 'rejected', reason }),
    ),
  ).toEqual(['unreadable', 'unreadable']);
});

test('binding registry refuses malformed brain policy roots', () => {
  const folder = join(home, 'Notes');
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  seed([{ projectUrl: 'https://cloud.example/brains/p1', folder, projectDir: 'relative-root' }]);
  expect(readRegistry(paths).bindings).toEqual([]);
});

test('drain-state changes retain the saved brain policy root', () => {
  const folder = join(home, 'Notes');
  const brainUrl = 'https://cloud.example/brains/p1';
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const binding = { projectUrl: brainUrl, folder, projectDir: home, principalId: null };
  seed([binding]);
  const registry = createHostRegistry(paths, () => undefined);
  for (const undrained of [true, false]) {
    registry.markUndrained(brainUrl, folder, undrained);
    expect(readRegistry(paths).bindings).toEqual([
      { ...binding, ...(undrained ? { undrained: true } : {}) },
    ]);
  }
});

test('the binding registry reads bindings saved under brain keys and saves both the brain and the earlier keys', () => {
  const folder = join(home, 'Notes');
  const brainUrl = 'https://cloud.example/brains/p1';
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(folder);
  mkdirSync(paths.dataDir, { recursive: true });
  const file = join(paths.dataDir, 'folder-bindings.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      bindings: [{ brainUrl, folder, brainDir: home, principalId: null }],
    }),
  );
  expect(readRegistry(paths).bindings).toEqual([
    { projectUrl: brainUrl, folder, projectDir: home, principalId: null },
  ]);
  expect(findCloudFolderBinding(folder, paths.stateRoot)).toMatchObject({
    projectUrl: brainUrl,
    projectId: 'p1',
  });
  createHostRegistry(paths, () => undefined).markUndrained(brainUrl, folder, true);
  expect(JSON.parse(readFileSync(file, 'utf8')).bindings).toEqual([
    {
      projectUrl: brainUrl,
      brainUrl,
      folder,
      projectDir: home,
      brainDir: home,
      principalId: null,
      undrained: true,
    },
  ]);
});

test('folder-state listings retain the saved brain policy root', async () => {
  const folder = join(home, 'Notes');
  const brainUrl = 'https://cloud.example/brains/p1';
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder, projectDir: home }]);
  const { sync: started } = start();
  expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
    expect.objectContaining({ projectUrl: brainUrl, folder, projectDir: home }),
  ]);
});

test('binding a fresh folder creates no .openknowledge folder, and an old per-folder record is left as it is', async () => {
  const fresh = join(home, 'Fresh');
  const upgraded = join(home, 'Upgraded');
  mkdirSync(fresh);
  const oldRecord = join(upgraded, '.openknowledge', 'local', 'cloud.json');
  mkdirSync(join(upgraded, '.openknowledge', 'local'), { recursive: true });
  writeFileSync(oldRecord, '{"version":1}');
  const { sync: started } = start();
  await started.handlers['import-bindings']?.(
    {
      bindings: [
        { projectUrl: 'https://cloud.example.com/brains/p1', folder: fresh, principalId: null },
        {
          projectUrl: 'https://cloud.example.com/brains/p2',
          folder: upgraded,
          principalId: null,
        },
      ],
    },
    cliConnection(),
    () => {},
  );
  expect(readRegistry(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home)).bindings).toHaveLength(2);
  expect(readdirSync(fresh)).not.toContain('.openknowledge');
  expect(
    findCloudFolderBinding(fresh, backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).stateRoot),
  ).toMatchObject({ projectUrl: 'https://cloud.example.com/brains/p1', projectId: 'p1' });
  expect(readFileSync(oldRecord, 'utf8')).toBe('{"version":1}');
});

test('a selected server resumes and lists only its own sync state without deleting the rest', async () => {
  const active = { projectUrl: 'https://selected.test/brains/p1', folder: join(home, 'Active') };
  const dormant = { projectUrl: 'https://other.test/brains/p2', folder: join(home, 'Dormant') };
  mkdirSync(active.folder);
  mkdirSync(dormant.folder);
  seed([active, dormant]);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  sync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => {},
    credentials,
    appConnection: () => undefined,
    publish: () => {},
    selectedServer: 'https://selected.test',
  });
  await sync.start();
  expect(ensured).toEqual([active.projectUrl]);
  expect(sync.bindings()).toMatchObject([active]);
  expect(await sync.handlers['folder-states']?.({}, cliConnection(), () => {})).toMatchObject([
    active,
  ]);
  expect(readRegistry(paths).bindings).toMatchObject([active, dormant]);
});

test.each(['same', 'enclosing', 'nested'])(
  'switching servers keeps a dormant folder reserved against %s paths',
  async (relation) => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubGlobal('fetch', async () =>
      Response.json({ items: [], nextCursor: null, folderRevision: null }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
    const parent = join(home, 'Projects');
    const folder = join(parent, 'Notes');
    const child = join(folder, 'Nested');
    const picked = relation === 'same' ? folder : relation === 'enclosing' ? parent : child;
    mkdirSync(relation === 'nested' ? child : folder, { recursive: true });
    const dormant = {
      projectUrl: 'https://other.test/brains/p1',
      folder,
      principalId: 'user',
      undrained: true,
    };
    const file = join(paths.dataDir, 'folder-bindings.json');
    const saved = JSON.stringify({ version: 1, bindings: [dormant] });
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(file, saved);
    sync = startHostSync({
      paths,
      cliEntry: CLI_ENTRY,
      logFd: 'ignore',
      log: () => {},
      credentials: {
        ...credentials,
        currentPrincipal: () => 'user',
        currentCredential: () => ({ mode: 'bearer', accessToken: 'test', expiresAt: 0 }),
      },
      appConnection: () => undefined,
      publish: () => {},
      selectedServer: 'https://selected.test',
    });
    await sync.start();
    expect(readRegistry(paths).bindings).toEqual([dormant]);
    expect(sync.bindings()).toEqual([]);
    expect(ensured).toEqual([]);
    const refused = { ok: false, reason: 'already-bound' };
    expect(await sync.manager.preflightFolder(picked)).toMatchObject(refused);
    expect(
      await sync.manager.bind('https://selected.test/brains/p1', 'Notes', picked),
    ).toMatchObject(refused);
    expect(readFileSync(file, 'utf8')).toBe(saved);
  },
);

test('OSS sync preflight refuses an unreadable Stable reservation', async () => {
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  const stable = backgroundHostPaths(DESKTOP_PRODUCTS.stable, home);
  mkdirSync(stable.dataDir, { recursive: true });
  writeFileSync(join(stable.dataDir, 'folder-bindings.json'), '{');
  sync = startHostSync({
    paths: backgroundHostPaths(DESKTOP_PRODUCTS.oss, home),
    channel: 'oss',
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => {},
    credentials,
    appConnection: () => undefined,
    publish: () => {},
  });
  await sync.start();
  await expect(sync.manager.preflightFolder(folder)).rejects.toThrow(/Stable/);
  writeFileSync(join(stable.dataDir, 'folder-bindings.json'), '{"bindings":[]}');
  await expect(sync.manager.preflightFolder(folder)).resolves.toMatchObject({ ok: true, folder });
});

test('every persisted binding is resumed when folder sync starts', async () => {
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  seed([{ projectUrl: 'https://cloud.example.com/brains/p1', folder }]);
  const { sync: started } = start();
  await started.start();
  expect(ensured).toEqual(['https://cloud.example.com/brains/p1']);
  expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
    expect.objectContaining({ projectUrl: 'https://cloud.example.com/brains/p1', folder }),
  ]);
});

test('shutdown preparation seals folder mutations until every owned host has stopped', async () => {
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: 'https://cloud.example/brains/p1', folder }]);
  const { sync: started } = start();
  const drained = Promise.withResolvers<void>();
  onTestFinished(() => drained.resolve());
  const stopAll = vi.spyOn(started.manager, 'stopAll').mockReturnValue(drained.promise);
  onTestFinished(() => stopAll.mockRestore());
  const closing = started.prepareClose();
  expect(started.prepareClose()).toBe(closing);
  try {
    await expect(
      started.handlers.folder?.(
        { method: 'unbind', args: ['https://cloud.example/brains/p1'] },
        cliConnection(),
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'busy' });
    await expect(
      started.handlers['import-bindings']?.({}, cliConnection(), () => {}),
    ).rejects.toMatchObject({ code: 'busy' });
    await started.start();
    expect(ensured).toEqual([]);
  } finally {
    drained.resolve();
    await closing;
  }
});

test('canceling a completed shutdown preparation restores folder actions with current credentials', async () => {
  const brainUrl = 'https://cloud.example/brains/p1';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  let principal: string | null = null;
  const { sync: started } = start(undefined, {
    ...credentials,
    currentPrincipal: () => principal,
  });
  await started.start();
  const first = started.prepareClose();
  await first;
  principal = 'principal-b';
  await started.cancelClose();
  expect(ensured).toEqual([brainUrl, brainUrl]);
  expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
    expect.objectContaining({ projectUrl: brainUrl, folder, principalId: 'principal-b' }),
  ]);
  await expect(
    started.handlers['import-bindings']?.({ bindings: [] }, cliConnection(), () => {}),
  ).resolves.toMatchObject({ imported: 0, carried: true });
  const second = started.prepareClose();
  expect(second).not.toBe(first);
  await second;
  await expect(
    started.handlers['import-bindings']?.({}, cliConnection(), () => {}),
  ).rejects.toMatchObject({ code: 'busy' });
});

test('canceling shutdown waits for its drain and keeps signed-out bindings unclaimed', async () => {
  const brainUrl = 'https://cloud.example/brains/p1';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  const { sync: started } = start();
  await started.start();
  const drained = Promise.withResolvers<void>();
  onTestFinished(() => drained.resolve());
  const stopAll = vi.spyOn(started.manager, 'stopAll').mockReturnValue(drained.promise);
  onTestFinished(() => stopAll.mockRestore());
  const closing = started.prepareClose();
  const canceling = started.cancelClose();
  await expect(
    started.handlers['import-bindings']?.({}, cliConnection(), () => {}),
  ).rejects.toMatchObject({ code: 'busy' });
  expect(ensured).toEqual([brainUrl]);
  drained.resolve();
  await Promise.all([closing, canceling]);
  expect(ensured).toEqual([brainUrl, brainUrl]);
  expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
    expect.objectContaining({ projectUrl: brainUrl, folder, principalId: null }),
  ]);
  expect(started.processes()).toEqual([]);
  await expect(
    started.handlers['import-bindings']?.({ bindings: [] }, cliConnection(), () => {}),
  ).resolves.toMatchObject({ imported: 0, carried: true });
});

test('credential acquisition crossing shutdown preparation does not claim a persisted binding', async () => {
  const brainUrl = 'https://cloud.example/brains/p1';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  const entered = Promise.withResolvers<void>();
  const acquired = Promise.withResolvers<void>();
  onTestFinished(() => acquired.resolve());
  let principal: string | null = null;
  const { sync: started } = start(undefined, {
    ...credentials,
    currentPrincipal: () => principal,
    ensure: async () => {
      entered.resolve();
      await acquired.promise;
      principal = 'principal-a';
    },
  });
  expect(started.manager.getState(brainUrl)?.phase).toBe('paused');
  const changes = observeStates(started);
  const resuming = started.start();
  await entered.promise;
  expect(started.manager.getState(brainUrl)?.phase).toBe('starting');
  expect(started.manager.syncPassState(brainUrl)?.phase).toBe('starting');
  await started.prepareClose();
  expect(started.manager.getState(brainUrl)?.phase).toBe('paused');
  expect(changes.map(({ state }) => state?.phase)).toEqual(['starting', 'paused']);
  acquired.resolve();
  await resuming;
  expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
    expect.objectContaining({ projectUrl: brainUrl, folder, principalId: null }),
  ]);
});

test('subscribers see the start and then lose the saved folder when another account signs in', async () => {
  const folder = join(home, 'Notes');
  writeEarlierRegistry({ bindings: [{ projectUrl: P1, folder, principalId: 'principal-b' }] });
  const { sync: started } = start(undefined, cloudAccount(openBrain).signIn());
  const changes = observeStates(started);
  await started.start();
  expect(changes).toMatchObject([
    { state: { folder, phase: 'starting' } },
    { folder, principalId: 'principal-b', state: null, bindingRetained: true },
  ]);
});

test('a recovery refusal releases shutdown preparation so status and later folder actions remain available', async () => {
  const brainUrl = 'https://cloud.example/brains/p1';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  const { sync: started } = start();
  await started.start();
  const held = new FolderShutdownHeldError();
  const stopAll = vi.spyOn(started.manager, 'stopAll').mockRejectedValueOnce(held);
  onTestFinished(() => stopAll.mockRestore());
  await expect(started.prepareClose()).rejects.toBe(held);
  expect(ensured).toEqual([brainUrl, brainUrl]);
  expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
    expect.objectContaining({ projectUrl: brainUrl, folder }),
  ]);
  expect(
    await started.handlers.folder?.(
      { method: 'unbind', args: [brainUrl] },
      cliConnection(),
      () => {},
    ),
  ).toEqual({ value: null });
  await started.prepareClose();
});

test('folder calls share one lingering sync hold that each call re-arms, that ends on its own, and that a release ends at once', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let held = 0;
  const releasedFor: number[] = [];
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  sync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => undefined,
    credentials,
    appConnection: () => undefined,
    publish: () => undefined,
    holdSync: () => {
      held += 1;
      return () => {
        held -= 1;
      };
    },
    releaseSyncFor: (connection) => releasedFor.push(connection.id),
  });
  await sync.syncing(async () => undefined);
  expect(held).toBe(1);
  await vi.advanceTimersByTimeAsync(FOLDER_SYNC_LINGER_MS / 2);
  await sync.syncing(async () => undefined);
  expect(held).toBe(1);
  await vi.advanceTimersByTimeAsync(FOLDER_SYNC_LINGER_MS - 1);
  expect(held).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(held).toBe(0);

  await sync.syncing(async () => undefined);
  expect(held).toBe(1);
  await sync.handlers[FOLDER_SYNC_RELEASE_REQUEST]?.({}, cliConnection(7), () => {});
  expect(held).toBe(0);
  expect(releasedFor).toEqual([7]);
});

test.each([
  ['answers released once the close stops every folder', 'resolve', true],
  ['answers not released when the close is refused for unsaved edits', 'reject', false],
] as const)('a release while the process closes %s', async (_case, settle, released) => {
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: 'https://cloud.example/brains/p1', folder }]);
  const { sync: started } = start();
  const drained = Promise.withResolvers<void>();
  const stopAll = vi.spyOn(started.manager, 'stopAll').mockReturnValueOnce(drained.promise);
  onTestFinished(() => stopAll.mockRestore());
  const closing = started.prepareClose().catch(() => undefined);
  try {
    let answered: unknown;
    const releasing = Promise.resolve(
      started.handlers[FOLDER_SYNC_RELEASE_REQUEST]?.({}, cliConnection(9), () => {}),
    ).then((answer) => {
      answered = answer;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBeUndefined();
    if (settle === 'resolve') drained.resolve();
    else drained.reject(new FolderShutdownHeldError());
    await releasing;
    expect(answered).toEqual({ syncing: false, released });
  } finally {
    drained.resolve();
    await closing;
  }
});

test.each([
  [
    'the app is signed in for a process the standalone CLI started',
    true,
    FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT,
  ],
  ['any other process', false, FOLDER_SYNC_NOT_RUNNING],
] as const)(
  'a folder command while sync is off says what runs it when %s',
  async (_case, appOwnsSync, message) => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    sync = startHostSync({
      paths,
      cliEntry: CLI_ENTRY,
      logFd: 'ignore',
      log: () => undefined,
      credentials,
      appConnection: () => undefined,
      publish: () => undefined,
      appOwnsSync: () => appOwnsSync,
    });
    await expect(
      sync.handlers.folder?.(
        { method: 'openFolder', args: ['https://cloud.example/brains/p1'] },
        cliConnection(),
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'busy', message });
  },
);

async function folderSyncRunning(started: HostSync): Promise<unknown> {
  return started.handlers[FOLDER_SYNC_RUNNING_REQUEST]?.({}, cliConnection(), () => {});
}

test('a cancelled shutdown leaves folder sync stopped when nothing started it', async () => {
  const brainUrl = 'https://cloud.example/brains/p1';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  const { sync: started } = start();
  await started.prepareClose();
  await started.cancelClose();
  expect(await folderSyncRunning(started)).toEqual({ running: false });
  expect(ensured).toEqual([]);

  await started.start();
  expect(await folderSyncRunning(started)).toEqual({ running: true });
  expect(ensured).toEqual([brainUrl]);
});

test('a cancelled shutdown leaves folder sync stopped when it was stopped while the shutdown was being prepared', async () => {
  const brainUrl = 'https://cloud.example/brains/p1';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  const { sync: started } = start();
  await started.start();
  expect(ensured).toEqual([brainUrl]);
  const closing = started.prepareClose();
  expect(await folderSyncRunning(started)).toEqual({ running: false });
  await started.stop();
  await closing;
  await started.cancelClose();
  expect(await folderSyncRunning(started)).toEqual({ running: false });
  expect(ensured).toEqual([brainUrl]);

  await started.start();
  expect(await folderSyncRunning(started)).toEqual({ running: true });
  expect(ensured).toEqual([brainUrl, brainUrl]);
});

test('a refused shutdown leaves folder sync stopped when nothing started it', async () => {
  const brainUrl = 'https://cloud.example/brains/p1';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  const { sync: started } = start();
  const held = new FolderShutdownHeldError();
  const stopAll = vi.spyOn(started.manager, 'stopAll').mockRejectedValueOnce(held);
  onTestFinished(() => stopAll.mockRestore());
  await expect(started.prepareClose()).rejects.toBe(held);
  expect(await folderSyncRunning(started)).toEqual({ running: false });
  expect(ensured).toEqual([]);

  await started.start();
  expect(await folderSyncRunning(started)).toEqual({ running: true });
  expect(ensured).toEqual([brainUrl]);
});

test('a forked folder sync child is registered and unregistered once it exits', async () => {
  vi.stubEnv('HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  const brainUrl = 'https://cloud.example.com/brains/p1';
  mkdirSync(bindingStateDir(brainUrl, folder), { recursive: true });
  seed([{ projectUrl: brainUrl, folder }]);
  const added: { pid: number; kind: string }[] = [];
  const removed: number[] = [];
  const { sync: started } = start(
    {
      add: (pid, kind) => added.push({ pid, kind }),
      remove: (pid) => removed.push(pid),
    },
    {
      ...credentials,
      currentCredential: () => ({ mode: 'bearer', accessToken: 'token' }) as never,
      currentPrincipal: () => 'principal-a',
    },
  );
  await started.start();
  await vi.waitFor(
    () => expect(added).toEqual([{ pid: expect.any(Number), kind: 'folder-sync' }]),
    { timeout: 15_000 },
  );
  if (process.platform !== 'win32')
    expect(
      execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(added[0]?.pid)], {
        encoding: 'utf8',
      }),
    ).toContain('--max-semi-space-size=8 --heap-growing-percent=50 ');
  await started.close();
  sync = undefined;
  await vi.waitFor(() => expect(removed).toEqual([added[0]?.pid]), { timeout: 10_000 });
});

test('a binding whose folder has no saved sync state is not resumed and says why', async () => {
  vi.stubEnv('HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  const brainUrl = 'https://cloud.example.com/brains/p1';
  seed([{ projectUrl: brainUrl, folder }]);
  const added: number[] = [];
  const { sync: started } = start(
    { add: (pid) => added.push(pid), remove: () => undefined },
    {
      ...credentials,
      currentCredential: () => ({ mode: 'bearer', accessToken: 'token' }) as never,
      currentPrincipal: () => 'principal-a',
    },
  );
  await started.start();
  await vi.waitFor(async () =>
    expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
      expect.objectContaining({
        projectUrl: brainUrl,
        folder,
        state: expect.objectContaining({
          phase: 'error',
          lastError:
            'This folder has no saved sync state. In folder settings, choose Stop syncing, then Choose folder and pick an empty folder.',
        }),
      }),
    ]),
  );
  expect(existsSync(bindingStateDir(brainUrl, folder))).toBe(false);
  expect(added).toEqual([]);
});

async function childEnvironment(pid: number): Promise<string[]> {
  if (process.platform === 'linux') {
    const environment = await vi.waitUntil(() => readFileSync(`/proc/${pid}/environ`, 'utf8'), {
      timeout: 10_000,
    });
    return environment.split('\0');
  }
  return execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8',
  }).split(' ');
}

test.skipIf(process.platform === 'win32')(
  'a forked folder sync child runs with the host release version in its environment',
  async () => {
    vi.stubEnv('HOME', home);
    vi.stubEnv('OK_RELEASE_VERSION', '0.9.0-cloud.1');
    vi.stubEnv('OK_DESKTOP_VERSION', '0.1.0-stale');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const folder = join(home, 'Wine');
    mkdirSync(folder);
    const brainUrl = 'https://cloud.example.com/brains/p1';
    mkdirSync(bindingStateDir(brainUrl, folder), { recursive: true });
    seed([{ projectUrl: brainUrl, folder }]);
    const added: number[] = [];
    const { sync: started } = start(
      { add: (pid) => added.push(pid), remove: () => undefined },
      {
        ...credentials,
        currentCredential: () => ({ mode: 'bearer', accessToken: 'token' }) as never,
        currentPrincipal: () => 'principal-a',
      },
    );
    await started.start();
    await vi.waitFor(() => expect(added).toHaveLength(1), { timeout: 15_000 });
    const environment = await childEnvironment(added[0] as number);
    expect(environment).toContain('OK_DESKTOP_VERSION=0.9.0-cloud.1');
    expect(environment).not.toContain('OK_DESKTOP_VERSION=0.1.0-stale');
  },
  30_000,
);

test('folder sync has no off switch, so a registry an earlier build marked off still resumes', async () => {
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      fileSync: false,
      imported: true,
      bindings: [{ projectUrl: 'https://cloud.example.com/brains/p1', folder, principalId: null }],
    }),
  );
  const { sync: started } = start();
  expect(started.handlers['set-file-sync']).toBeUndefined();
  await started.start();
  expect(ensured).toEqual(['https://cloud.example.com/brains/p1']);
});

test('the folder sync child is told the host release version, over any inherited version', () => {
  expect(
    folderHostEnv({
      HOME: home,
      OK_DESKTOP_VERSION: '0.1.0-stale',
      OK_RELEASE_VERSION: '0.9.0-cloud.1',
    }),
  ).toMatchObject({ HOME: home, OK_DESKTOP_VERSION: '0.9.0-cloud.1' });
  expect(folderHostEnv({ OK_DESKTOP_VERSION: '0.1.0-stale' }).OK_DESKTOP_VERSION).toBe(
    PACKAGE_VERSION,
  );
});

test('the folder sync child runs as a plain Node child process and stops on shutdown', async () => {
  const child = fork(CLI_ENTRY, ['host', 'folder-sync'], {
    execPath: process.execPath,
    execArgv: [],
    env: { ...process.env, HOME: home, OPENKNOWLEDGE_CHANNEL: 'cloud' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(child.exitCode).toBeNull();
  child.send({ type: 'shutdown' });
  const code = await Promise.race([
    exited,
    new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 5_000)),
  ]);
  if (code === 'still running') child.kill('SIGKILL');
  expect(code).toBe(0);
}, 30_000);

test('the app bindings are imported once into a fresh host registry and never twice', async () => {
  const wine = join(home, 'Wine');
  const beer = join(home, 'Beer');
  mkdirSync(wine);
  mkdirSync(beer);
  const { paths, sync: started } = start();
  await started.start();
  const offered = {
    bindings: [
      { projectUrl: 'https://cloud.example.com/brains/p1', folder: wine, principalId: null },
      { projectUrl: 'https://cloud.example.com/brains/p1', folder: wine, principalId: null },
      {
        projectUrl: 'https://cloud.example.com/brains/p2',
        folder: 'relative',
        principalId: null,
      },
    ],
  };
  expect(await started.handlers['import-bindings']?.(offered, cliConnection(), () => {})).toEqual({
    imported: 1,
    carried: true,
  });
  expect(ensured).toEqual(['https://cloud.example.com/brains/p1']);
  const again = {
    bindings: [
      { projectUrl: 'https://cloud.example.com/brains/p3', folder: beer, principalId: null },
    ],
  };
  expect(await started.handlers['import-bindings']?.(again, cliConnection(), () => {})).toEqual({
    imported: 0,
    carried: true,
  });
  await started.close();
  sync = undefined;
  const { sync: restarted } = start();
  expect(await restarted.handlers['import-bindings']?.(again, cliConnection(), () => {})).toEqual({
    imported: 0,
    carried: true,
  });
  expect(readRegistry(paths).bindings.map((binding) => binding.projectUrl)).toEqual([
    'https://cloud.example.com/brains/p1',
  ]);
});

test('an existing host registry is never overwritten by an app import', async () => {
  seed([]);
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  const { paths, sync: started } = start();
  const offered = {
    bindings: [{ projectUrl: 'https://cloud.example.com/brains/p1', folder, principalId: null }],
  };
  expect(await started.handlers['import-bindings']?.(offered, cliConnection(), () => {})).toEqual({
    imported: 0,
    carried: true,
  });
  expect(readRegistry(paths).bindings).toEqual([]);
});

test('a bind that needs a folder with no app connected is cancelled, not guessed', async () => {
  const { sync: started } = start();
  const result = await started.manager.bind('https://cloud.example.com/brains/p1', 'Wine');
  expect(result).toMatchObject({ ok: false });
  expect(started.manager.getState('https://cloud.example.com/brains/p1')).toBeNull();
});

test('a selected server relays local Git blockers and preflight without requesting credentials', async () => {
  const git = createGitFixture();
  onTestFinished(() => git.cleanup());
  const folder = git.initRepo(git.path('Notes'));
  const marker = join(folder, '.git', 'MERGE_HEAD');
  git.write(marker, `${'a'.repeat(40)}\n`);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
  sync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => {},
    credentials,
    appConnection: () => undefined,
    publish: () => {},
    selectedServer: 'https://selected.test',
  });
  await sync.start();
  const server = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: 0, version: 'test', host: 'app' }),
    handlers: sync.handlers,
  });
  onTestFinished(() => server.close());
  const app = await connectControlSocket(paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  onTestFinished(() => app.close());
  const remote = createRemoteFolderBindingManager({
    request: (kind, params) => app.request(kind, params),
    roots: {
      loadBindings: sync.bindings,
      currentPrincipal: credentials.currentPrincipal,
      stagingRoots: createStagingRoots(join(paths.dataDir, STAGING_ROOTS_DIR)),
      realpath: (path) => realpathSync(path),
      logger: { error: () => {} },
    },
    subscribe: () => () => {},
  });
  onTestFinished(() => remote.dispose());
  await expect.soft(remote.preflightFolder(folder)).resolves.toMatchObject({ ok: true, folder });
  await expect
    .soft(remote.syncedLocation('https://other.test/brains/p1', { kind: 'root' }))
    .rejects.toThrow('another server');
  await expect(remote.branchProposal(folder)).resolves.toMatchObject({
    confirmable: false,
    blockers: [{ kind: 'unverified', cause: 'operation-in-progress', path: marker }],
  });
  await expect(remote.bindingTarget('https://other.test/brains/p1', folder)).rejects.toThrow(
    'another server',
  );
  expect(ensured).toEqual([]);
  const brain = 'https://selected.test/brains/p1';
  await remote.bindingTarget(brain, folder);
  expect(ensured).toEqual([brain]);
});

test('a bind for a brain not yet synced loads its sign-in before binding', async () => {
  const fresh = 'https://cloud.example.com/brains/fresh';
  const targetDir = join(home, 'Notes');
  mkdirSync(targetDir);
  const { promise: signInLoaded, resolve: finishSignIn } = Promise.withResolvers<void>();
  const { sync: started } = start(undefined, {
    ...credentials,
    ensure: async (brainUrl) => {
      ensured.push(brainUrl);
      await signInLoaded;
    },
  });
  await started.start();
  const bindingTarget = vi.spyOn(started.manager, 'bindingTarget');
  onTestFinished(() => bindingTarget.mockRestore());
  const folder = started.handlers.folder;
  assert(folder);
  const request = Promise.resolve(
    folder({ method: 'bindingTarget', args: [fresh, targetDir] }, cliConnection(), () => {}),
  );
  await vi.waitFor(() => expect(ensured).toContain(fresh));
  await Promise.resolve();
  expect(bindingTarget).not.toHaveBeenCalled();
  finishSignIn();
  await request;
  expect(bindingTarget.mock.calls).toEqual([[fresh, targetDir]]);
});

test('a missing brain keeps its binding and skips automatic folder reads until a manual retry', async () => {
  const brainUrl = 'https://cloud.example.com/brains/11111111-2222-3333-4444-555555555555';
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  const pending = join(folder, 'pending.md');
  writeFileSync(pending, 'local change');
  seed([{ projectUrl: brainUrl, folder }]);
  let reads = 0;
  const auth = createHostBrainCredentials({
    frontDoor: {
      apiToken: async () => ({
        kind: 'token',
        token: {
          accessToken: 'token',
          expiresAt: Date.now() + 3_600_000,
          clientId: 'c',
          issuer: 'i',
        },
      }),
    },
    fetch: async () => {
      reads++;
      return Response.json({ code: 'NOT_FOUND', message: 'Brain not found' }, { status: 404 });
    },
  });
  onTestFinished(() => auth.close());
  const { paths, sync: started } = start(undefined, auth);
  const relay = (method: 'resumeForBrain' | 'retryFolder') =>
    started.handlers.folder?.(
      { method, args: [brainUrl] },
      { id: 1, client: 'app', topics: new Set(), ask: async () => undefined },
      () => undefined,
    );
  await started.start();
  expect(reads).toBe(1);
  await relay('resumeForBrain');
  expect(reads).toBe(1);
  await relay('retryFolder');
  expect(reads).toBe(2);
  expect(readRegistry(paths).bindings).toMatchObject([{ projectUrl: brainUrl, folder }]);
  expect(readFileSync(pending, 'utf8')).toBe('local change');
});

const MISSING_BRAIN = 'https://cloud.example.com/brains/11111111-2222-3333-4444-555555555555';
const EXPECTATION = { bindingId: 'binding-1', generation: 0 };

test.for([
  { method: 'bind', args: [MISSING_BRAIN, 'Notes'] },
  { method: 'suggestFolder', args: [MISSING_BRAIN, 'Notes'] },
  {
    method: 'bindPrepared',
    args: [MISSING_BRAIN, 'Notes', '/tmp/notes', { attemptId: 'attempt-1', projectDir: '/tmp' }],
  },
  { method: 'change', args: [MISSING_BRAIN, 'Notes'] },
  { method: 'reenableFolder', args: [MISSING_BRAIN, EXPECTATION] },
  { method: 'reconnectRoot', args: [MISSING_BRAIN, EXPECTATION] },
  { method: 'confirmRootReplacement', args: [MISSING_BRAIN, EXPECTATION] },
  { method: 'endUploadsForSignOut', args: [MISSING_BRAIN, 'discard'] },
])(
  'a user-started $method reads a missing brain at once while background folder calls wait',
  async ({ method, args }) => {
    let reads = 0;
    const auth = createHostBrainCredentials({
      frontDoor: {
        apiToken: async () => ({
          kind: 'token',
          token: {
            accessToken: 'token',
            expiresAt: Date.now() + 3_600_000,
            clientId: 'c',
            issuer: 'i',
          },
        }),
      },
      fetch: async () => {
        reads++;
        return Response.json({ code: 'NOT_FOUND', message: 'Brain not found' }, { status: 404 });
      },
    });
    onTestFinished(() => auth.close());
    const { sync: started } = start(undefined, auth);
    await started.start();
    const relay = (relayed: string, relayedArgs: unknown[]) =>
      started.handlers.folder?.(
        { method: relayed, args: relayedArgs },
        { id: 1, client: 'app', topics: new Set(), ask: async () => undefined },
        () => undefined,
      );
    await auth.ensure(MISSING_BRAIN);
    expect(reads).toBe(1);
    await relay('resumeForBrain', [MISSING_BRAIN]);
    await relay('localCopies', [MISSING_BRAIN]);
    await relay('ensureStaging', [MISSING_BRAIN]);
    expect(reads).toBe(1);
    await relay(method, args);
    expect(reads).toBe(2);
  },
);

test('a manual retry reads again after a failed renewal even while the old credential is held', async () => {
  const brainUrl = 'https://cloud.example.com/brains/held';
  const { sync: started } = start(undefined, {
    ...credentials,
    currentCredential: () => ({
      mode: 'bearer',
      accessToken: 'held',
      expiresAt: Date.now() + 600_000,
    }),
    refreshFailed: () => true,
  });
  await started.start();
  const relay = (method: string) =>
    started.handlers.folder?.(
      { method, args: [brainUrl] },
      { id: 1, client: 'app', topics: new Set(), ask: async () => undefined },
      () => undefined,
    );
  await relay('resumeForBrain');
  expect(ensured).not.toContain(brainUrl);
  await relay('retryFolder');
  expect(ensured).toContain(brainUrl);
});

test('a folder request for a brain whose sign-in is already loaded fetches no new token', async () => {
  const signedIn = 'https://cloud.example.com/brains/signed-in';
  const targetDir = join(home, 'Notes');
  mkdirSync(targetDir);
  const original = credentials.currentCredential;
  credentials.currentCredential = (brainUrl) =>
    brainUrl === signedIn
      ? { mode: 'bearer', accessToken: 't', expiresAt: Date.now() + 60_000 }
      : null;
  try {
    const { sync: started } = start();
    await started.start();
    const bindingTarget = vi.spyOn(started.manager, 'bindingTarget');
    onTestFinished(() => bindingTarget.mockRestore());
    const folder = started.handlers.folder;
    assert(folder);
    await folder(
      { method: 'bindingTarget', args: [signedIn, targetDir] },
      cliConnection(),
      () => {},
    );
    expect(bindingTarget.mock.calls).toEqual([[signedIn, targetDir]]);
    expect(ensured).not.toContain(signedIn);
  } finally {
    credentials.currentCredential = original;
  }
});

test('a corrupt host registry is kept aside and logged, and the app bindings are imported again', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(join(paths.dataDir, 'folder-bindings.json'), '{"version":1,"bindings":[');
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  const logged: string[] = [];
  sync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: (message) => logged.push(message),
    credentials,
    appConnection: () => undefined,
    publish: () => undefined,
  });
  const offered = {
    bindings: [{ projectUrl: 'https://cloud.example.com/brains/p1', folder, principalId: null }],
  };
  expect(await sync.handlers['import-bindings']?.(offered, cliConnection(), () => {})).toEqual({
    imported: 1,
    carried: true,
  });
  expect(logged.some((line) => line.includes('folder-bindings.json'))).toBe(true);
  const kept = readdirSync(paths.dataDir).filter((name) =>
    name.startsWith('folder-bindings.json.'),
  );
  expect(kept).toHaveLength(1);
  expect(readFileSync(join(paths.dataDir, kept[0] ?? ''), 'utf8')).toBe(
    '{"version":1,"bindings":[',
  );
});

test('malformed cleanup data is kept aside without losing valid links or preventing host startup', () => {
  const paths = hostPaths();
  const folder = join(home, 'Linked');
  const projectUrl = 'https://cloud.example.com/brains/p1';
  seed([{ projectUrl, folder }]);
  const path = join(paths.dataDir, 'folder-bindings.json');
  const original = JSON.stringify({
    ...JSON.parse(readFileSync(path, 'utf8')),
    pendingLinks: [{ folder, projectUrl }, { unsupported: true }],
  });
  writeFileSync(path, original);
  const pending = pendingFolderBrains(paths.dataDir);
  pending.put({
    folder,
    origin: 'https://cloud.example.com',
    brainId: 'p1',
    workspaceId: 'ws',
    workspaceAlias: 'team',
    name: 'Notes',
    alias: 'notes',
    idempotencyKey: 'earlier',
  });

  const { sync: started } = start();
  expect(started.bindings()).toMatchObject([{ folder, projectUrl }]);
  expect(pending.get(folder)).toBeNull();
  const saved = readdirSync(paths.dataDir).find((name) => name.startsWith('folder-bindings.json.'));
  expect(readFileSync(join(paths.dataDir, saved ?? ''), 'utf8')).toBe(original);
});

test('a registry entry that is not a binding is logged and the original file is kept aside', () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.dataDir, { recursive: true });
  const original = JSON.stringify({
    version: 1,
    imported: true,
    bindings: [
      {
        projectUrl: 'https://cloud.example.com/brains/p1',
        folder: join(home, 'Wine'),
        principalId: null,
      },
      { projectUrl: 'https://cloud.example.com/brains/p2' },
    ],
  });
  writeFileSync(join(paths.dataDir, 'folder-bindings.json'), original);
  const logged: string[] = [];
  const registry = readRegistry(paths, (message) => logged.push(message));
  expect(registry.bindings.map((binding) => binding.projectUrl)).toEqual([
    'https://cloud.example.com/brains/p1',
  ]);
  expect(logged.some((line) => line.includes('1 entry that is not a folder binding'))).toBe(true);
  const kept = readdirSync(paths.dataDir).filter((name) =>
    name.startsWith('folder-bindings.json.'),
  );
  expect(kept).toHaveLength(1);
  expect(readFileSync(join(paths.dataDir, kept[0] ?? ''), 'utf8')).toBe(original);
});

test('a registry that dropped an entry takes the app offer for it and keeps its own valid entries', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.dataDir, { recursive: true });
  const wine = join(home, 'Wine');
  const beer = join(home, 'Beer');
  mkdirSync(wine);
  mkdirSync(beer);
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      bindings: [
        { projectUrl: 'https://cloud.example.com/brains/p1', folder: wine, principalId: null },
        { projectUrl: 'https://cloud.example.com/brains/p2' },
      ],
    }),
  );
  sync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => undefined,
    credentials,
    appConnection: () => undefined,
    publish: () => undefined,
  });
  expect(
    await sync.handlers['import-bindings']?.(
      {
        bindings: [
          { projectUrl: 'https://cloud.example.com/brains/p1', folder: beer, principalId: null },
          { projectUrl: 'https://cloud.example.com/brains/p2', folder: beer, principalId: null },
        ],
      },
      cliConnection(),
      () => {},
    ),
  ).toEqual({ imported: 1, carried: true });
  expect(
    Object.fromEntries(sync.bindings().map((binding) => [binding.projectUrl, binding.folder])),
  ).toEqual({
    'https://cloud.example.com/brains/p1': wine,
    'https://cloud.example.com/brains/p2': beer,
  });
});

test('a binding that fails to resume is logged with its brain and error code', async () => {
  seed([{ projectUrl: 'https://cloud.example.com/brains/p1', folder: join(home, 'notes') }]);
  const logged: string[] = [];
  sync = startHostSync({
    paths: backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home),
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: (message) => logged.push(message),
    credentials: {
      ...credentials,
      ensure: async () => {
        throw Object.assign(new Error('Cloud did not answer'), { code: 'cloud-unreachable' });
      },
    },
    appConnection: () => undefined,
    publish: () => undefined,
  });
  await sync.start();
  expect(sync.manager.getState(P1)?.phase).toBe('paused');
  expect(logged).toContainEqual(
    'sync error folder resume failed {"projectUrl":"https://cloud.example.com/brains/p1","err":{"message":"Cloud did not answer","code":"cloud-unreachable"}}',
  );
});

const P1 = 'https://cloud.example.com/brains/p1';
const P2 = 'https://cloud.example.com/brains/p2';
const HANDOFF_FILE: Omit<UploadNowHandoff, 'pagePath'> = {
  relPath: 'a.png',
  sha256: 'a'.repeat(64),
  size: 1,
  mtimeMs: 1,
  inode: '1',
};
const HANDOFF = { ...HANDOFF_FILE, pagePath: null };
const STORED_HANDOFF = { ...HANDOFF_FILE, pageDocName: null };
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function hostPaths() {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  return paths;
}

function withDirectoryAtFile(path: string, run: () => void): void {
  const saved = `${path}.saved`;
  const hadFile = existsSync(path);
  if (hadFile) renameSync(path, saved);
  try {
    mkdirSync(path);
    try {
      run();
    } finally {
      rmdirSync(path);
    }
  } finally {
    if (hadFile) renameSync(saved, path);
  }
}

function writeHandoffs(content: string) {
  const paths = hostPaths();
  writeFileSync(join(paths.dataDir, 'asset-handoffs.json'), content);
  return paths;
}

test('an undrained mark that cannot be written is logged with its brain and path, is not held in memory, and is written on the next report', () => {
  const folder = join(home, 'Wine');
  seed([{ projectUrl: P1, folder }]);
  const paths = hostPaths();
  const logged: string[] = [];
  const registry = createHostRegistry(paths, (message) => logged.push(message));
  withDirectoryAtFile(join(paths.dataDir, 'folder-bindings.json'), () => {
    expect(() => registry.markUndrained(P1, folder, true)).not.toThrow();
  });
  expect(
    logged.some(
      (line) => line.includes(P1) && line.includes(join(paths.dataDir, 'folder-bindings.json')),
    ),
  ).toBe(true);
  expect(registry.current().bindings[0]?.undrained).toBeUndefined();
  registry.markUndrained(P1, folder, true);
  expect(readRegistry(paths).bindings[0]?.undrained).toBe(true);
});

test('a hand-off acknowledgement that cannot be written is logged and written on the next lookup', () => {
  const paths = hostPaths();
  const logged: string[] = [];
  const handoffs = createHostHandoffs(paths, (message) => logged.push(message), silentLogger);
  const root = { kind: 'staging', folder: join(home, 'staged') } as const;
  handoffs.queue.hold(P1, root, HANDOFF);
  withDirectoryAtFile(join(paths.dataDir, 'asset-handoffs.json'), () => {
    expect(() => handoffs.queue.delivered(P1, root, HANDOFF)).not.toThrow();
  });
  expect(
    logged.some(
      (line) => line.includes(P1) && line.includes(join(paths.dataDir, 'asset-handoffs.json')),
    ),
  ).toBe(true);
  expect(handoffs.queue.pending(P1, root)).toEqual([]);
  expect(JSON.parse(readFileSync(join(paths.dataDir, 'asset-handoffs.json'), 'utf8'))).toEqual({});
});

test('a new hand-off that cannot be written stays held in memory and is written once the file is writable', () => {
  const paths = hostPaths();
  const handoffs = createHostHandoffs(paths, () => undefined, silentLogger);
  const root = { kind: 'staging', folder: join(home, 'staged') } as const;
  withDirectoryAtFile(join(paths.dataDir, 'asset-handoffs.json'), () => {
    handoffs.queue.hold(P1, root, HANDOFF);
    expect(handoffs.queue.pending(P1, root)).toEqual([HANDOFF]);
  });
  expect(existsSync(join(paths.dataDir, 'asset-handoffs.json'))).toBe(false);
  expect(handoffs.queue.pending(P1, root)).toEqual([HANDOFF]);
  expect(
    JSON.parse(readFileSync(join(paths.dataDir, 'asset-handoffs.json'), 'utf8'))[P1],
  ).toHaveLength(1);
});

test('a hand-off that cannot be written is written by the timed retry without further queue traffic', () => {
  vi.useFakeTimers();
  try {
    const paths = hostPaths();
    const handoffs = createHostHandoffs(paths, () => undefined, silentLogger);
    const root = { kind: 'staging', folder: join(home, 'staged') } as const;
    withDirectoryAtFile(join(paths.dataDir, 'asset-handoffs.json'), () => {
      handoffs.queue.hold(P1, root, HANDOFF);
    });
    expect(existsSync(join(paths.dataDir, 'asset-handoffs.json'))).toBe(false);
    vi.advanceTimersByTime(HANDOFF_RETRY_MS);
    expect(
      JSON.parse(readFileSync(join(paths.dataDir, 'asset-handoffs.json'), 'utf8'))[P1],
    ).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test('a hand-off lookup whose retried write fails is logged', () => {
  const paths = hostPaths();
  const logged: string[] = [];
  const handoffs = createHostHandoffs(paths, (message) => logged.push(message), silentLogger);
  const root = { kind: 'staging', folder: join(home, 'staged') } as const;
  try {
    withDirectoryAtFile(join(paths.dataDir, 'asset-handoffs.json'), () => {
      handoffs.queue.hold(P1, root, HANDOFF);
      logged.length = 0;
      handoffs.queue.pending(P1, root);
    });
  } finally {
    handoffs.close();
  }
  expect(logged.some((line) => line.includes(P1) && line.includes('on lookup'))).toBe(true);
});

test('closing writes unwritten hand-offs once, and logs the brains whose hand-offs it could not write', () => {
  const paths = hostPaths();
  const root = { kind: 'staging', folder: join(home, 'staged') } as const;
  const written = createHostHandoffs(paths, () => undefined, silentLogger);
  withDirectoryAtFile(join(paths.dataDir, 'asset-handoffs.json'), () => {
    written.queue.hold(P1, root, HANDOFF);
  });
  written.close();
  expect(
    JSON.parse(readFileSync(join(paths.dataDir, 'asset-handoffs.json'), 'utf8'))[P1],
  ).toHaveLength(1);

  const logged: string[] = [];
  const lost = createHostHandoffs(paths, (message) => logged.push(message), silentLogger);
  withDirectoryAtFile(join(paths.dataDir, 'asset-handoffs.json'), () => {
    lost.queue.hold(P2, root, HANDOFF);
    logged.length = 0;
    lost.close();
  });
  expect(logged).toEqual([expect.stringContaining(P2)]);
  expect(logged[0]).toContain('before the host stopped');
});

test('a hand-off held after closing that cannot be written is refused and logged as lost, with no retry', () => {
  vi.useFakeTimers();
  try {
    const paths = hostPaths();
    const logged: string[] = [];
    const handoffs = createHostHandoffs(paths, (message) => logged.push(message), silentLogger);
    const root = { kind: 'staging', folder: join(home, 'staged') } as const;
    handoffs.close();
    withDirectoryAtFile(join(paths.dataDir, 'asset-handoffs.json'), () => {
      expect(() => handoffs.queue.hold(P1, root, HANDOFF)).toThrow();
    });
    expect(logged).toEqual([expect.stringContaining(P1)]);
    expect(logged[0]).toContain('are lost');
    expect(logged[0]).not.toContain('again');
    expect(vi.getTimerCount()).toBe(0);
    expect(existsSync(join(paths.dataDir, 'asset-handoffs.json'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test.skipIf(process.platform === 'win32')('the hand-off file is written owner-only', () => {
  const paths = hostPaths();
  const handoffs = createHostHandoffs(paths, () => undefined, silentLogger);
  handoffs.queue.hold(P1, { kind: 'folder', folder: join(home, 'Wine') }, HANDOFF);
  expect(statSync(join(paths.dataDir, 'asset-handoffs.json')).mode & 0o777).toBe(0o600);
});

test('an unreadable hand-off file is kept aside and logged, and reads as no hand-offs', () => {
  const paths = writeHandoffs('{"p1":[');
  const logged: string[] = [];
  const handoffs = createHostHandoffs(paths, (message) => logged.push(message), silentLogger);
  expect(handoffs.brains()).toEqual([]);
  expect(logged.some((line) => line.includes(join(paths.dataDir, 'asset-handoffs.json')))).toBe(
    true,
  );
  const kept = readdirSync(paths.dataDir).filter((name) => name.startsWith('asset-handoffs.json.'));
  expect(kept).toHaveLength(1);
  expect(readFileSync(join(paths.dataDir, kept[0] ?? ''), 'utf8')).toBe('{"p1":[');
});

test('hand-off records that are not hand-offs are logged and the original file is kept aside', () => {
  const folder = join(home, 'Wine');
  const original = JSON.stringify({
    [P1]: [{ root: 'folder', folder, heldMs: 1, ...STORED_HANDOFF }, { root: 'folder' }],
  });
  const paths = writeHandoffs(original);
  const logged: string[] = [];
  const handoffs = createHostHandoffs(paths, (message) => logged.push(message), silentLogger);
  expect(handoffs.queue.pending(P1, { kind: 'folder', folder })).toEqual([HANDOFF]);
  expect(logged.some((line) => line.includes('1 entry that is not an upload hand-off'))).toBe(true);
  const kept = readdirSync(paths.dataDir).filter((name) => name.startsWith('asset-handoffs.json.'));
  expect(kept).toHaveLength(1);
  expect(readFileSync(join(paths.dataDir, kept[0] ?? ''), 'utf8')).toBe(original);
});

test('starting folder sync resumes a staged brain and a brain with held hand-offs, neither with a bound folder', async () => {
  const paths = hostPaths();
  createStagingRoots(join(paths.dataDir, STAGING_ROOTS_DIR)).record(
    stagingRootFor(join(paths.dataDir, STAGING_ROOTS_DIR), P1, 'principal-a'),
  );
  writeFileSync(
    join(paths.dataDir, 'asset-handoffs.json'),
    JSON.stringify({
      [P2]: [{ root: 'folder', folder: join(home, 'Beer'), heldMs: 1, ...STORED_HANDOFF }],
    }),
  );
  const { sync: started } = start();
  await started.start();
  expect(ensured.sort()).toEqual([P1, P2]);
});

test('a Cloud brain a window report first lists is resumed as a folder call resumes it when it has a binding, a turned-off folder, staged uploads or a held hand-off, and a listed brain with none of them, like a brain that is not listed, is asked for nothing', async () => {
  vi.stubEnv('HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const origin = 'https://cloud.example.com';
  const brain = (n: number) => `6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4${n}`;
  const address = (n: number) => `${origin}/projects/${brain(n)}`;
  const current = (n: number) => `${origin}/brains/${brain(n)}`;
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  const paths = hostPaths();
  const registry = createHostRegistry(paths, () => undefined);
  registry.bind({ projectUrl: address(1), folder, principalId: null });
  registry.bind({ projectUrl: address(6), folder: join(home, 'Mead'), principalId: null });
  registry.retire({
    projectUrl: address(2),
    folder: join(home, 'Beer'),
    principalId: 'principal-a',
    stateDir: join(home, 'state', 'beer'),
    workspaceId: 'w-beer',
    retiredAt: 5,
    cause: 'changed-folder',
  });
  createStagingRoots(join(paths.dataDir, STAGING_ROOTS_DIR)).record(
    stagingRootFor(join(paths.dataDir, STAGING_ROOTS_DIR), address(3), 'principal-a'),
  );
  writeFileSync(
    join(paths.dataDir, 'asset-handoffs.json'),
    JSON.stringify({
      [address(4)]: [{ root: 'folder', folder: join(home, 'Cider'), heldMs: 1, ...STORED_HANDOFF }],
    }),
  );
  const { sync: started } = start();
  expect(started.manager.getState(current(1))).toMatchObject({ lastError: null });
  await started.start();
  ensured.length = 0;

  await started.resumeBrains(
    [1, 2, 3, 4, 5].map((n) => ({ kind: 'cloud', origin, brainId: brain(n) })),
  );

  expect(ensured.sort()).toEqual([current(1), current(2), current(3), current(4)]);
  expect(started.manager.getState(current(1))).toMatchObject({
    lastError:
      'This folder has no saved sync state. In folder settings, choose Stop syncing, then Choose folder and pick an empty folder.',
  });
});

test('another account binding the same brain in a second folder keeps the first binding and its undrained mark', async () => {
  const wine = join(home, 'Wine');
  const beer = join(home, 'Beer');
  const paths = hostPaths();
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      bindings: [{ projectUrl: P1, folder: wine, principalId: 'principal-a', undrained: true }],
    }),
  );
  const registry = createHostRegistry(paths, () => undefined);
  registry.bind({ projectUrl: P1, folder: beer, principalId: 'principal-b' });
  expect(readRegistry(paths).bindings).toEqual([
    { projectUrl: P1, folder: wine, principalId: 'principal-a', undrained: true },
    { projectUrl: P1, folder: beer, principalId: 'principal-b' },
  ]);
  registry.bind({ projectUrl: P1, folder: join(home, 'Cider'), principalId: 'principal-b' });
  expect(readRegistry(paths).bindings.map((binding) => binding.folder)).toEqual([
    wine,
    join(home, 'Cider'),
  ]);
});

test('an app import keeps bindings of one brain held by two accounts', async () => {
  const wine = join(home, 'Wine');
  const beer = join(home, 'Beer');
  mkdirSync(wine);
  mkdirSync(beer);
  const { paths, sync: started } = start();
  await started.handlers['import-bindings']?.(
    {
      bindings: [
        { projectUrl: P1, folder: wine, principalId: 'principal-a', undrained: true },
        { projectUrl: P1, folder: beer, principalId: 'principal-b' },
      ],
    },
    cliConnection(),
    () => {},
  );
  expect(readRegistry(paths).bindings).toEqual([
    { projectUrl: P1, folder: wine, principalId: 'principal-a', undrained: true },
    { projectUrl: P1, folder: beer, principalId: 'principal-b' },
  ]);
});

test('the first app import carries the app staging roots and held hand-offs into the host, once', async () => {
  const appStaging = join(home, 'userData', STAGING_ROOTS_DIR);
  const appRoot = stagingRootFor(appStaging, P1, 'principal-a');
  createStagingRoots(appStaging).record(appRoot);
  writeFileSync(join(appRoot.folder, 'a.png'), 'png');
  const wine = join(home, 'Wine');
  const { paths, sync: started } = start();
  await started.start();
  await started.handlers['import-bindings']?.(
    {
      bindings: [],
      stagingBase: appStaging,
      handoffs: {
        [P1]: [{ root: 'staging', folder: appRoot.folder, heldMs: 1, ...STORED_HANDOFF }],
        [P2]: [{ root: 'folder', folder: wine, heldMs: 1, ...STORED_HANDOFF }],
      },
    },
    cliConnection(),
    () => {},
  );
  const hostBase = join(paths.dataDir, STAGING_ROOTS_DIR);
  const hostRoot = stagingRootFor(hostBase, P1, 'principal-a');
  expect(
    createStagingRoots(hostBase)
      .list()
      .map((root) => root.projectUrl),
  ).toEqual([P1]);
  expect(readFileSync(join(hostRoot.folder, 'a.png'), 'utf8')).toBe('png');
  expect(existsSync(appRoot.root)).toBe(false);
  expect(JSON.parse(readFileSync(join(paths.dataDir, 'asset-handoffs.json'), 'utf8'))).toEqual({
    [P1]: [{ root: 'staging', folder: hostRoot.folder, heldMs: 1, ...STORED_HANDOFF }],
    [P2]: [{ root: 'folder', folder: wine, heldMs: 1, ...STORED_HANDOFF }],
  });
  expect(ensured.sort()).toEqual([P1, P2]);
});

test('an app carry whose staging move fails is not marked done, and the next connection finishes it', async () => {
  const appStaging = join(home, 'userData', STAGING_ROOTS_DIR);
  const appRoot = stagingRootFor(appStaging, P1, 'principal-a');
  createStagingRoots(appStaging).record(appRoot);
  writeFileSync(join(appRoot.folder, 'a.png'), 'png');
  const wine = join(home, 'Wine');
  const { paths, sync: started } = start();
  createHostRegistry(paths, () => undefined).bind({
    projectUrl: P2,
    folder: wine,
    principalId: null,
  });
  const offered = {
    bindings: [],
    stagingBase: appStaging,
    handoffs: {
      [P1]: [{ root: 'staging', folder: appRoot.folder, heldMs: 1, ...STORED_HANDOFF }],
      [P2]: [{ root: 'folder', folder: wine, heldMs: 1, ...STORED_HANDOFF }],
    },
  };
  const hostBase = join(paths.dataDir, STAGING_ROOTS_DIR);
  mkdirSync(hostBase, { recursive: true, mode: 0o700 });
  const accountDirectory = join(hostBase, appRoot.account);
  writeFileSync(accountDirectory, '');
  try {
    expect(await started.handlers['import-bindings']?.(offered, cliConnection(), () => {})).toEqual(
      {
        imported: 0,
        carried: false,
      },
    );
  } finally {
    rmSync(accountDirectory);
  }
  expect(existsSync(appRoot.root)).toBe(true);
  expect(existsSync(join(paths.dataDir, 'asset-handoffs.json'))).toBe(false);
  expect(await started.handlers['import-bindings']?.(offered, cliConnection(), () => {})).toEqual({
    imported: 0,
    carried: true,
  });
  expect(await started.handlers['import-bindings']?.(offered, cliConnection(), () => {})).toEqual({
    imported: 0,
    carried: true,
  });
  const hostRoot = stagingRootFor(hostBase, P1, 'principal-a');
  expect(readFileSync(join(hostRoot.folder, 'a.png'), 'utf8')).toBe('png');
  expect(JSON.parse(readFileSync(join(paths.dataDir, 'asset-handoffs.json'), 'utf8'))).toEqual({
    [P1]: [{ root: 'staging', folder: hostRoot.folder, heldMs: 1, ...STORED_HANDOFF }],
    [P2]: [{ root: 'folder', folder: wine, heldMs: 1, ...STORED_HANDOFF }],
  });
  expect(readRegistry(paths).carried).toBe(true);
});

test('an app carry whose hand-offs were written but whose done mark failed carries again with one hand-off per slot', async () => {
  const appStaging = join(home, 'userData', STAGING_ROOTS_DIR);
  const appRoot = stagingRootFor(appStaging, P1, 'principal-a');
  createStagingRoots(appStaging).record(appRoot);
  writeFileSync(join(appRoot.folder, 'a.png'), 'png');
  const wine = join(home, 'Wine');
  createHostRegistry(hostPaths(), () => undefined).bind({
    projectUrl: P2,
    folder: wine,
    principalId: null,
  });
  const { paths, sync: started } = start();
  const offered = {
    bindings: [],
    stagingBase: appStaging,
    handoffs: {
      [P1]: [{ root: 'staging', folder: appRoot.folder, heldMs: 1, ...STORED_HANDOFF }],
      [P2]: [{ root: 'folder', folder: wine, heldMs: 1, ...STORED_HANDOFF }],
    },
  };
  const registryFile = join(paths.dataDir, 'folder-bindings.json');
  rmSync(registryFile);
  mkdirSync(join(registryFile, 'blocker'), { recursive: true });
  try {
    await started.handlers['import-bindings']?.(offered, cliConnection(), () => {});
  } finally {
    rmSync(registryFile, { recursive: true });
  }
  expect(existsSync(join(paths.dataDir, 'asset-handoffs.json'))).toBe(true);
  expect(existsSync(registryFile)).toBe(false);
  expect(await started.handlers['import-bindings']?.(offered, cliConnection(), () => {})).toEqual({
    imported: 0,
    carried: true,
  });
  const hostRoot = stagingRootFor(join(paths.dataDir, STAGING_ROOTS_DIR), P1, 'principal-a');
  expect(JSON.parse(readFileSync(join(paths.dataDir, 'asset-handoffs.json'), 'utf8'))).toEqual({
    [P1]: [{ root: 'staging', folder: hostRoot.folder, heldMs: 1, ...STORED_HANDOFF }],
    [P2]: [{ root: 'folder', folder: wine, heldMs: 1, ...STORED_HANDOFF }],
  });
  expect(readRegistry(paths).carried).toBe(true);
});

test('the registry keeps a new link when approval cleanup fails and retries before the next setup', () => {
  const paths = hostPaths();
  const original = join(home, 'Original');
  const binding = {
    projectUrl: 'https://cloud.example.com/brains/11111111-1111-4111-8111-111111111111',
    folder: join(home, 'Elsewhere'),
    principalId: null,
  };
  const registry = createHostRegistry(paths, () => undefined);
  const store = registry.pending();
  const record = {
    folder: original,
    origin: 'https://cloud.example.com',
    brainId: '11111111-1111-4111-8111-111111111111',
    workspaceId: 'ws',
    workspaceAlias: 'acme',
    name: 'Notes',
    alias: 'notes',
    idempotencyKey: 'earlier',
  };
  store.put(record);
  const other = { ...record, folder: join(home, 'Other'), origin: 'https://other.example.com' };
  store.put(other);
  const file = pendingFolderBrainsPath(paths.dataDir);
  renameSync(file, `${file}.saved`);
  mkdirSync(file);

  registry.bind(binding);
  expect(readRegistry(paths).bindings).toEqual([binding]);
  expect(registry.pending).toThrow();

  rmSync(file, { recursive: true });
  renameSync(`${file}.saved`, file);
  expect(registry.pending().get(original)).toBeNull();
  expect(registry.pending().get(other.folder)).toEqual(other);
  expect(readRegistry(paths).bindings).toEqual([binding]);
});

test('Stop syncing survives an unreadable approval store and retires the old setup after restart', async () => {
  const paths = hostPaths();
  const folder = join(home, 'Retired notes');
  mkdirSync(folder);
  const binding = { projectUrl: P1, folder, principalId: null };
  seed([binding]);
  const record = {
    folder,
    origin: 'https://cloud.example.com',
    brainId: 'p1',
    workspaceId: 'ws',
    workspaceAlias: 'acme',
    name: 'Notes',
    alias: 'notes',
    idempotencyKey: 'older',
  };
  const pending = pendingFolderBrains(paths.dataDir);
  pending.put(record);
  pending.setDestination({
    ...record,
    nameRequired: false,
    asked: 'last',
    question: { id: 'question', workspaceId: 'ws' },
    namedBrains: [record],
  });
  const file = pendingFolderBrainsPath(paths.dataDir);
  renameSync(file, `${file}.saved`);
  mkdirSync(file);

  const { sync: started } = start();
  await started.manager.unbind(P1);
  expect(readRegistry(paths).bindings).toEqual([]);
  await started.close();
  sync = undefined;
  rmSync(file, { recursive: true });
  renameSync(`${file}.saved`, file);

  const { sync: restarted } = start();
  expect(restarted.bindings()).toEqual([]);
  expect(pending.get(folder)).toBeNull();
  expect(pending.destination(folder)?.question).toBeUndefined();
  expect(pending.destination(folder)?.namedBrains).toHaveLength(1);
});

test('Turn off remembers the account folder across host restart, without changing workspace locations', async () => {
  const paths = hostPaths();
  const folder = join(home, 'Previous notes');
  mkdirSync(folder);
  const registry = createHostRegistry(paths, () => undefined);
  const workspaceKey = JSON.stringify(['https://cloud.example.com', 'workspace-1']);
  registry.save({ ...registry.current(), workspaceLocations: { [workspaceKey]: '/drive/Team' } });
  registry.bind({ projectUrl: P1, folder, principalId: 'principal-a' });
  const signedIn = {
    ...credentials,
    currentCredential: () => ({
      mode: 'bearer' as const,
      accessToken: 'synthetic-test-token',
      expiresAt: Date.now() + 60_000,
    }),
    currentPrincipal: () => 'principal-a',
  };
  const { sync: started } = start(undefined, signedIn);
  await started.manager.unbind(P1);
  expect(readRegistry(paths).bindings).toEqual([]);
  expect(readRegistry(paths).workspaceLocations).toEqual({ [workspaceKey]: '/drive/Team' });
  expect(readRegistry(paths).earlierFolders).toEqual({
    [JSON.stringify([P1, 'principal-a'])]: folder,
  });
  await started.close();
  sync = undefined;
  const { sync: restarted } = start(undefined, signedIn);
  expect(await restarted.manager.suggestFolder(P1, 'Renamed project')).toEqual({
    ok: true,
    folder,
    source: 'earlier',
  });
});

describe('a turn-off that ended with the process halfway', () => {
  function cutShort({ brainDeleted = false } = {}) {
    isolateHome();
    const paths = hostPaths();
    const folder = join(home, 'Notes');
    const theirs = join(home, 'Theirs');
    const stateDir = join(home, 'state', 'p1');
    mkdirSync(folder);
    mkdirSync(theirs);
    const registry = createHostRegistry(paths, () => undefined);
    registry.bind({ projectUrl: P1, folder: theirs, principalId: 'principal-b' });
    registry.bind({ projectUrl: P1, folder, principalId: 'principal-a' });
    registry.retire({
      projectUrl: P1,
      folder,
      principalId: 'principal-a',
      stateDir,
      workspaceId: 'p1',
      retiredAt: 5,
      cause: 'turned-off',
    });
    if (brainDeleted) registry.markDeleted(P1);
    createHostHandoffs(paths, () => undefined, silentLogger).queue.hold(
      P1,
      { kind: 'folder', folder },
      HANDOFF,
    );
    return { paths, folder, theirs, stateDir };
  }

  test('is finished at the next start, so another brain can sync the folder', async () => {
    const { paths, folder, theirs } = cutShort();

    const { sync: started } = start();
    await vi.waitFor(
      () =>
        expect(started.bindings()).toEqual([
          { projectUrl: P1, folder: theirs, principalId: 'principal-b' },
        ]),
      { timeout: 10_000 },
    );

    expect(await started.manager.preflightFolder(folder)).toMatchObject({ ok: true, folder });
    expect(readRegistry(paths)).toMatchObject({
      bindings: [{ folder: theirs }],
      retired: [{ projectUrl: P1, folder }],
      earlierFolders: { [JSON.stringify([P1, 'principal-a'])]: folder },
    });
    expect(createHostHandoffs(paths, () => undefined, silentLogger).brains()).toEqual([]);
  });

  test.each([
    ['', {}],
    [', also when its brain was deleted since', { brainDeleted: true }],
  ])(
    'is not finished while the sync process of that folder is still there%s',
    async (_when, since) => {
      const { folder, stateDir } = cutShort(since);
      const lock = FolderLock.acquire({ folder, stateDir });
      onTestFinished(() => lock.release());

      const { sync: started } = start();
      await started.start();
      expect(await started.manager.preflightFolder(folder)).toMatchObject({
        ok: false,
        reason: 'already-bound',
      });

      lock.release();
      await started.resumeBrains([
        { kind: 'cloud', origin: 'https://cloud.example.com', brainId: 'kept' },
      ]);
      expect(await started.manager.preflightFolder(folder)).toMatchObject({ ok: true });
    },
  );
});

test('registry preserves machine-local folder maps through binding and undrained saves', () => {
  const paths = hostPaths();
  const registry = createHostRegistry(paths, () => undefined);
  registry.save({
    ...registry.current(),
    workspaceLocations: { workspace: '/drive/Team' },
    earlierFolders: { project: '/old/Notes' },
  });
  registry.bind({ projectUrl: P1, folder: '/new/Notes', principalId: 'principal-a' });
  registry.markUndrained(P1, '/new/Notes', true);
  expect(readRegistry(paths)).toMatchObject({
    workspaceLocations: { workspace: '/drive/Team' },
    earlierFolders: { project: '/old/Notes' },
  });
});

test('the host learns the Guest workspace from the brain with one authenticated read', async () => {
  const requests: { path: string; authorization: string | null }[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://cloud.example.com');
    requests.push({
      path: url.pathname,
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return Response.json({
      kind: 'cloud',
      workspaceId: 'workspace-1',
      workspaceAlias: 'team',
      workspaceName: 'Team',
      workspaceStanding: 'guest',
    });
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { sync: started } = start(undefined, {
    ...credentials,
    currentCredential: () => ({
      mode: 'bearer',
      accessToken: 'synthetic-test-token',
      expiresAt: Date.now() + 60_000,
    }),
    currentPrincipal: () => 'principal-a',
  });
  const brainUrl = 'https://cloud.example.com/projects/11111111-1111-4111-8111-111111111111';
  const name = `destination-${Date.now()}`;
  expect(await started.manager.suggestFolder(brainUrl, name)).toEqual({
    ok: true,
    folder: join(homedir(), 'OpenKnowledge', 'Team', name),
    source: 'default',
  });
  expect(requests.map((request) => request.path)).toEqual([
    '/v1/brains/11111111-1111-4111-8111-111111111111',
  ]);
  expect(requests.every((request) => request.authorization === 'Bearer synthetic-test-token')).toBe(
    true,
  );
});

test('a missing workspace name on the brain is a bounded unavailable lookup', async () => {
  const logged: string[] = [];
  vi.stubGlobal('fetch', async () =>
    Response.json({ kind: 'cloud', workspaceId: 'missing-workspace' }),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const { sync: started } = start(
    undefined,
    {
      ...credentials,
      currentCredential: () => ({
        mode: 'bearer',
        accessToken: 'synthetic-test-token',
        expiresAt: Date.now() + 60_000,
      }),
      currentPrincipal: () => 'principal-a',
    },
    (message) => logged.push(message),
  );
  const brainUrl = 'https://cloud.example.com/projects/11111111-1111-4111-8111-111111111111';
  expect(await started.manager.suggestFolder(brainUrl, `missing-${basename(home)}`)).toEqual({
    ok: false,
    reason: 'lookup',
  });
  expect(
    logged.some(
      (line) =>
        line.includes('cloud folder suggestion') &&
        line.includes('"reason":"workspace-unavailable"'),
    ),
  ).toBe(true);
});

test('turning a folder off keeps its sync state discoverable in the host registry, writes the off switch into that state, and a restarted host starts no sync for it', async () => {
  vi.stubEnv('HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const folder = join(home, 'Wine');
  mkdirSync(folder);
  const brainUrl = 'https://cloud.example.com/brains/p1';
  const stateDir = bindingStateDir(brainUrl, folder);
  mkdirSync(stateDir, { recursive: true });
  const custody = CustodyStore.open(join(stateDir, 'custody.db'));
  const gate = BindingSafetyGate.load({
    store: custody.safetyFor('p1'),
    folder,
    identity: { serverUrl: brainUrl, workspaceId: 'p1', principalId: null },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });
  gate.dispose();
  custody.close();
  seed([{ projectUrl: brainUrl, folder }]);
  const added: number[] = [];
  const registry = { add: (pid: number) => added.push(pid), remove: () => undefined };
  const { paths, sync: started } = start(registry);

  await started.handlers.folder?.(
    { method: 'unbind', args: [brainUrl] },
    cliConnection(),
    () => {},
  );

  const stored = readRegistry(paths);
  expect(stored.bindings).toEqual([]);
  expect(stored.retired).toEqual([
    {
      projectUrl: brainUrl,
      folder,
      principalId: null,
      stateDir,
      workspaceId: 'p1',
      retiredAt: expect.any(Number),
      cause: 'turned-off',
    },
  ]);
  const reopened = CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    expect(
      reopened
        .safetyFor('p1')
        .holds()
        .map((hold) => hold.kind),
    ).toEqual(['binding-disabled']);
  } finally {
    reopened.close();
  }
  await started.close();
  sync = undefined;

  const { sync: restarted } = start(registry);
  await restarted.start();
  expect(ensured).toContain(brainUrl);
  expect(added).toEqual([]);
  expect(
    await restarted.handlers.folder?.(
      { method: 'retiredFolders', args: [brainUrl] },
      cliConnection(),
      () => {},
    ),
  ).toEqual({
    value: [
      {
        projectUrl: brainUrl,
        folder,
        cause: 'turned-off',
        retiredAt: expect.any(Number),
        sync: 'off',
        recovery: 'access-required',
      },
    ],
  });
});

test('a turned-off entry recorded under the earlier home is read at the same place in the moved home', () => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const record = {
    projectUrl: 'https://cloud.example.com/projects/p1',
    folder: join(home, 'Wine'),
    principalId: 'principal-a',
    stateDir: join(home, '.open-knowledge-cloud', 'folders', 'f1', 'state'),
    workspaceId: 'p1',
    retiredAt: 5,
    cause: 'changed-folder' as const,
  };
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({ version: 1, bindings: [], retired: [record] }),
  );

  expect(readRegistry(paths).retired).toEqual([
    {
      ...record,
      projectUrl: 'https://cloud.example.com/brains/p1',
      stateDir: join(home, '.openknowledge-cloud', 'folders', 'f1', 'state'),
    },
  ]);
});

test('turned-off entries survive the registry writes for bindings, and one that is not a turned-off folder is kept aside', () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const logged: string[] = [];
  const registry = createHostRegistry(paths, (message) => logged.push(message));
  const folder = join(home, 'Wine');
  const record = {
    projectUrl: 'https://cloud.example.com/brains/p1',
    folder,
    principalId: 'principal-a',
    stateDir: join(home, 'state', 'p1'),
    workspaceId: 'p1',
    retiredAt: 5,
    cause: 'changed-folder' as const,
  };
  registry.retire(record);
  registry.bind({ projectUrl: 'https://cloud.example.com/brains/p2', folder, principalId: null });
  registry.markUndrained('https://cloud.example.com/brains/p2', folder, true);
  expect(readRegistry(paths).retired).toEqual([record]);

  const file = join(paths.dataDir, 'folder-bindings.json');
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  expect(raw.retired).toMatchObject([
    { projectUrl: record.projectUrl, brainUrl: record.projectUrl, folder },
  ]);
  writeFileSync(
    file,
    JSON.stringify({ ...raw, retired: [record, { ...record, cause: 'unplugged' }] }),
  );
  expect(readRegistry(paths, (message) => logged.push(message)).retired).toEqual([record]);
  expect(
    logged.some((message) => message.includes('1 entry that is not a turned-off folder')),
  ).toBe(true);

  registry.forgetRetired(record.projectUrl, record.stateDir);
  expect(readRegistry(paths).retired).toEqual([]);
});

test('the folder relay refuses a safety call with malformed arguments as a bad request before the manager sees it', async () => {
  const { sync: started } = start();
  await started.start();
  const brainUrl = 'https://cloud.example.com/brains/p1';
  for (const params of [
    { method: 'reconnectRoot', args: [brainUrl, { bindingId: '', generation: 1 }] },
    { method: 'reenableFolder', args: [brainUrl, { bindingId: 'binding-1', generation: 1.5 }] },
    { method: 'confirmRootReplacement', args: [brainUrl] },
    { method: 'safetyStatus', args: [] },
  ])
    await expect(
      started.handlers.folder?.(params, cliConnection(), () => {}),
    ).rejects.toMatchObject({
      code: 'bad-request',
    });
  expect(ensured).toEqual([]);
  expect(
    await started.handlers.folder?.(
      { method: 'safetyStatus', args: [brainUrl] },
      cliConnection(),
      () => {},
    ),
  ).toEqual({
    value: {
      ok: false,
      reason: 'not-bound',
      message: 'This brain does not keep a local folder.',
      status: null,
    },
  });
});

test('a host registry, hand-offs and sync state an earlier build kept under the /projects/ address all carry over to the /brains/ address', async () => {
  const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const earlierAddress = `https://cloud.example.com/projects/${brainId}`;
  const brainAddress = `https://cloud.example.com/brains/${brainId}`;
  const folder = join(home, 'Notes');
  const previous = join(home, 'Previous notes');
  mkdirSync(folder);
  mkdirSync(previous);
  const paths = hostPaths();
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [{ projectUrl: earlierAddress, folder, principalId: null }],
      earlierFolders: { [JSON.stringify([earlierAddress, 'principal-b'])]: previous },
      retired: [],
    }),
  );
  const staged = { kind: 'staging', folder: join(home, 'staged') } as const;
  writeFileSync(
    join(paths.dataDir, 'asset-handoffs.json'),
    JSON.stringify({
      [earlierAddress]: [{ ...STORED_HANDOFF, root: 'staging', folder: staged.folder, heldMs: 1 }],
    }),
  );
  vi.stubEnv('HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  mkdirSync(bindingStateDir(earlierAddress, folder), { recursive: true });

  const { sync: started } = start(undefined, {
    ...credentials,
    currentPrincipal: () => 'principal-b',
  });
  await started.start();

  expect(ensured).toEqual([brainAddress]);
  expect(await started.handlers['folder-states']?.({}, cliConnection(), () => {})).toEqual([
    expect.objectContaining({ projectUrl: brainAddress, folder }),
  ]);
  expect(await started.manager.suggestFolder(brainAddress, 'Notes')).toEqual({
    ok: true,
    folder: previous,
    source: 'earlier',
  });
  expect(
    createHostHandoffs(paths, () => undefined, silentLogger).queue.pending(brainAddress, staged),
  ).toEqual([HANDOFF]);
  expect(existsSync(bindingStateDir(brainAddress, folder))).toBe(true);
});

test('a folder request or query an older app sends under the /projects/ address reaches the brain the host keeps under /brains/', async () => {
  const brainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const earlierAddress = `https://cloud.example.com/projects/${brainId}`;
  const brainAddress = `https://cloud.example.com/brains/${brainId}`;
  const previous = join(home, 'Previous notes');
  mkdirSync(previous);
  writeFileSync(
    join(hostPaths().dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [],
      earlierFolders: { [JSON.stringify([brainAddress, 'principal-b'])]: previous },
      retired: [],
    }),
  );
  const { sync: started } = start(undefined, {
    ...credentials,
    currentPrincipal: () => 'principal-b',
  });
  await started.start();
  const syncedLocation = vi.spyOn(started.manager, 'syncedLocation');

  expect(
    await started.handlers.folder?.(
      { method: 'suggestFolder', args: [earlierAddress, 'Notes'] },
      cliConnection(),
      () => {},
    ),
  ).toEqual({ value: { ok: true, folder: previous, source: 'earlier' } });
  await started.handlers['folder-query']?.(
    {
      method: 'syncedLocation',
      args: [earlierAddress, { kind: 'document', docName: 'plan' }],
    },
    cliConnection(),
    () => {},
  );

  expect(ensured).toEqual([brainAddress]);
  expect(syncedLocation.mock.calls).toEqual([
    [brainAddress, { kind: 'document', documentPath: 'plan' }],
  ]);
});

test.each([
  { exitCode: 0, afterAcceptance: false },
  { exitCode: 3, afterAcceptance: false },
  { exitCode: 4, afterAcceptance: false },
  { exitCode: 4, afterAcceptance: true },
])(
  'folder launch observes native exit $exitCode, after acceptance $afterAcceptance',
  async ({ exitCode, afterAcceptance }) => {
    const folder = join(home, 'Open this folder');
    const brainUrl = 'https://cloud.example.com/brains/p1';
    mkdirSync(folder);
    seed([{ projectUrl: brainUrl, folder }]);
    const logs: string[] = [];
    const ready = Promise.withResolvers<void>();
    let output = '';
    let held: ReturnType<typeof spawn> | undefined;
    let closed: Promise<void> | undefined;
    let closeStatus: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const actualOpenTarget = openTargets.openTarget;
    const observer = vi.spyOn(openTargets, 'openTarget');
    const release = () => {
      if (held?.stdin !== null && held?.stdin !== undefined && !held.stdin.writableEnded)
        held.stdin.end(String(exitCode));
    };
    onTestFinished(async () => {
      observer.mockRestore();
      release();
      await closed;
    });
    const launch = ((_command: string, _args: readonly string[], options: SpawnOptions) => {
      const child = spawn(
        process.execPath,
        [
          '--eval',
          "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', value => { input += value; }); process.stdin.on('end', () => process.exit(input === '' ? 0 : Number(input))); process.stdout.write('held-launcher-ready\\n');",
        ],
        {
          ...options,
          stdio: 'pipe',
          env: {
            ...options.env,
            NODE_OPTIONS: undefined,
            NODE_PATH: undefined,
            ELECTRON_RUN_AS_NODE: undefined,
          },
        },
      );
      held = child;
      closed = new Promise<void>((resolve) => {
        child.once('close', (code, signal) => {
          closeStatus = { code, signal };
          resolve();
        });
      });
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('\n')) ready.resolve();
      });
      return child;
    }) as typeof spawn;
    observer.mockImplementation((target, options) =>
      actualOpenTarget(target, { ...options, spawn: launch }),
    );
    const { sync: started } = start(undefined, credentials, (message) => logs.push(message));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let resolved = false;
    const opened = started.manager.openFolder(brainUrl).then((result) => {
      resolved = true;
      return result;
    });
    await ready.promise;
    expect(output).toBe('held-launcher-ready\n');
    expect(closeStatus).toBeUndefined();
    const launcherLogs = () =>
      logs.filter((line) => line.includes('"event":"background-host.folder-open.launcher-exit"'));
    expect(launcherLogs()).toEqual([]);
    if (afterAcceptance) {
      vi.runOnlyPendingTimers();
      expect(await opened).toEqual({ ok: true });
      expect(closeStatus).toBeUndefined();
      release();
    } else {
      expect(resolved).toBe(false);
      release();
    }
    await closed;
    expect(closeStatus).toEqual({ code: exitCode, signal: null });
    expect(await opened).toEqual(
      afterAcceptance || exitCode === 0 ? { ok: true } : { ok: false, reason: 'error' },
    );
    if (exitCode === 0) expect(launcherLogs()).toEqual([]);
    else {
      expect(launcherLogs()).toEqual([
        expect.stringContaining(
          JSON.stringify({
            event: 'background-host.folder-open.launcher-exit',
            folder,
            exitCode,
            signal: null,
          }),
        ),
      ]);
      expect(launcherLogs()[0]).toMatch(/^sync warn /);
    }
  },
);
test('a folder open whose launcher is missing logs why it could not open', async () => {
  const folder = join(home, 'Open this folder');
  const brainUrl = 'https://cloud.example.com/brains/p1';
  mkdirSync(folder);
  seed([{ projectUrl: brainUrl, folder }]);
  const logs: string[] = [];
  const missingLauncher = join(home, 'missing-launcher');
  const actualOpenTarget = openTargets.openTarget;
  const observer = vi.spyOn(openTargets, 'openTarget');
  onTestFinished(() => observer.mockRestore());
  observer.mockImplementation((target, options) =>
    actualOpenTarget(target, {
      ...options,
      spawn: ((_command: string, args: readonly string[], spawnOptions: SpawnOptions) =>
        spawn(missingLauncher, [...args], spawnOptions)) as typeof spawn,
    }),
  );
  const { sync: started } = start(undefined, credentials, (message) => logs.push(message));

  expect(await started.manager.openFolder(brainUrl)).toEqual({ ok: false, reason: 'error' });

  const failures = logs.filter((line) =>
    line.includes('"event":"background-host.folder-open.failed"'),
  );
  expect(failures).toEqual([
    expect.stringContaining(
      JSON.stringify({
        event: 'background-host.folder-open.failed',
        folder,
        reason: 'not-installed',
      }),
    ),
  ]);
  expect(failures[0]).toMatch(/^sync warn /);
});
async function startLiveFolderSync(
  using: HostBrainCredentials = {
    ...credentials,
    currentPrincipal: () => 'principal-a',
    currentCredential: () => ({ mode: 'bearer', accessToken: 'test', expiresAt: 0 }),
  },
) {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const cloud = createServer((_request, response) => response.writeHead(503).end());
  await new Promise<void>((resolve) => cloud.listen(0, '127.0.0.1', resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        cloud.close(() => resolve());
        cloud.closeAllConnections();
      }),
  );
  const address = cloud.address();
  if (!address || typeof address === 'string') throw new Error('missing loopback endpoint');
  const brainUrl = `http://127.0.0.1:${address.port}/brains/11111111-1111-4111-8111-111111111111`;
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  mkdirSync(bindingStateDir(brainUrl, folder), { recursive: true, mode: 0o700 });
  seed([{ projectUrl: brainUrl, folder }]);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  let server: ControlServer | undefined;
  const firstReady = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const exited: number[] = [];
  const started: number[] = [];
  const eventOwners = new Set<string | undefined>();
  const states: Extract<FolderRelayEvent, { readonly kind: 'state' }>[] = [];
  sync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => undefined,
    credentials: using,
    registry: { add: (pid) => started.push(pid), remove: (pid) => exited.push(pid) },
    appConnection: () => server?.connections().find((connection) => connection.client === 'app'),
    publish: (event) => {
      if (event.kind === 'daemon') eventOwners.add(event.principalId);
      if (event.kind === 'state') states.push(event);
      if (
        event.kind === 'daemon' &&
        event.projectUrl === brainUrl &&
        event.event.kind === 'safety'
      ) {
        if (started.length === 1) firstReady.resolve();
        if (started.length === 2) resumed.resolve();
      }
    },
  });
  server = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: address.port, version: 'test', host: 'cli' }),
    handlers: sync.handlers,
  });
  const control = server;
  onTestFinished(() => control.close());
  const connect = () =>
    connectControlSocket(paths.controlSocketPath, {
      unprovenForTest: true,
      client: 'app',
      version: 'test',
    });
  const first = await connect();
  onTestFinished(() => first.close());
  await sync.start();
  await firstReady.promise;
  expect(started).toHaveLength(1);
  return {
    sync,
    connect,
    first,
    started,
    exited,
    paths,
    brainUrl,
    folder,
    resumed,
    eventOwners,
    states,
  };
}

test('the app is told which account each event of a running folder sync belongs to', async () => {
  const { eventOwners } = await startLiveFolderSync();
  expect([...eventOwners]).toEqual(['principal-a']);
});

test('the app is told whose folder each state describes, and that a folder set aside for the next account stays linked', async () => {
  let signedIn = 'principal-a';
  let tellAuthState: (state: CloudAuthState) => void = () => undefined;
  const { states, brainUrl, folder, paths } = await startLiveFolderSync({
    ...credentials,
    currentPrincipal: () => signedIn,
    currentCredential: () => ({ mode: 'bearer', accessToken: 'test', expiresAt: 0 }),
    onAuthState: (listener) => {
      tellAuthState = listener;
      return () => undefined;
    },
  });
  expect(states.length).toBeGreaterThan(0);
  expect(new Set(states.map((event) => [event.state?.folder, event.principalId].join()))).toEqual(
    new Set([`${folder},principal-a`]),
  );

  states.length = 0;
  signedIn = 'principal-b';
  tellAuthState({
    projectUrl: brainUrl,
    phase: 'authenticated',
    collaboration: { revision: 1, availability: 'available', principalId: signedIn },
    issuer: null,
    issuerTrusted: false,
    authorizeUrl: null,
    accountEmail: null,
    credentialBackend: null,
    error: null,
  });

  await vi.waitFor(
    () =>
      expect(states.at(-1)).toEqual({
        kind: 'state',
        projectUrl: brainUrl,
        state: null,
        folder,
        principalId: 'principal-a',
        bindingRetained: true,
      }),
    { timeout: 20_000 },
  );
  const departing = states.filter((event) => event.state !== null);
  expect(departing.map((event) => event.state?.pauseReason)).toContain('signed-out');
  expect(
    new Set(departing.map((event) => [event.state?.folder, event.principalId].join())),
  ).toEqual(new Set([`${folder},principal-a`]));
  expect(readRegistry(paths).bindings).toMatchObject([{ folder, principalId: 'principal-a' }]);
});

test('disconnect during removal restores sync and the next removal renames the folder immediately after exit', async () => {
  const { sync, connect, first, started, exited, paths, brainUrl, folder, resumed } =
    await startLiveFolderSync();
  const seen: unknown[] = [];
  first.answer((kind, params) => {
    seen.push([kind, params, [...exited]]);
    first.close();
    return null;
  });
  await expect(
    first.request('folder', { method: 'remove', args: [brainUrl, 'first', folder] }),
  ).rejects.toThrow('closed');
  expect(seen).toEqual([
    ['trash-bound-folder', { projectUrl: brainUrl, folder, requestId: 'first' }, [started[0]]],
  ]);
  await resumed.promise;
  expect(started).toHaveLength(2);
  expect(readRegistry(paths).retired).toEqual([]);
  expect(sync.manager.getState(brainUrl)?.folder).toBe(folder);
  const second = await connect();
  onTestFinished(() => second.close());
  second.answer((kind, params) => {
    expect(kind).toBe('trash-bound-folder');
    expect(params).toEqual({ projectUrl: brainUrl, folder, requestId: 'second' });
    expect(exited).toEqual(started);
    renameSync(folder, join(home, 'Moved'));
    return { ok: true };
  });
  expect(
    await second.request('folder', { method: 'remove', args: [brainUrl, 'second', folder] }),
  ).toEqual({ value: { ok: true } });
  expect(existsSync(join(home, 'Moved'))).toBe(true);
  expect(readRegistry(paths).retired).toMatchObject([{ folder, cause: 'removed' }]);
});

test.each(['original', 'replacement', 'absent'] as const)(
  'deleting a Cloud brain stops sync and checks the %s folder before moving it',
  async (which) => {
    const { sync, started, exited, paths, brainUrl, folder } = await startLiveFolderSync();
    const target = sync.manager.forBrainDeletion(brainUrl, 'principal-a');
    expect(target.folder).toBe(folder);
    const moved = await target.withSyncOff(
      async () => {
        expect(exited).toEqual(started);
        expect(readRegistry(paths).bindings).toEqual([]);
        expect(readRegistry(paths).retired).toMatchObject([{ folder, cause: 'turned-off' }]);
        if (which !== 'original') {
          renameSync(folder, join(home, 'Original'));
          if (which === 'replacement') mkdirSync(folder);
        }
        expect(await target.probe()).toBe(
          { original: 'present', replacement: 'changed', absent: 'missing' }[which],
        );
        return target.moveToTrash(async (path, identity) => {
          const info = statSync(path, { bigint: true });
          expect(identity).toMatchObject({ dev: String(info.dev), ino: String(info.ino) });
          renameSync(path, join(home, 'Trash'));
          return { ok: true };
        });
      },
      new AbortController().signal,
      (reason) => {
        throw new Error(reason);
      },
    );
    if (which !== 'original') {
      expect(moved).toMatchObject({ ok: false, reason: 'folder-missing' });
      expect(existsSync(folder)).toBe(which === 'replacement');
      expect(existsSync(join(home, 'Original'))).toBe(true);
      expect(existsSync(join(home, 'Trash'))).toBe(false);
    } else {
      expect(moved).toEqual({ ok: true });
      expect(existsSync(join(home, 'Trash'))).toBe(true);
      expect(readRegistry(paths).retired).toMatchObject([{ folder, cause: 'removed' }]);
    }
  },
);

test('a prepared folder whose sync process cannot be created is reported as not started, linked and waiting to retry, with the cause in the log', async () => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const workspaceId = '11111111-1111-4111-8111-111111111111';
  const brainUrl = `https://cloud.example.com/brains/${workspaceId}`;
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  const stateDir = bindingStateDir(brainUrl, folder);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, IMPORT_STAMP_FILE),
    JSON.stringify({
      version: 1,
      attemptId: 'attempt-1',
      workspaceId,
      folder,
      seededAt: '2026-10-01T00:00:00.000Z',
      documents: 1,
      assets: 0,
    }),
  );
  const logged: string[] = [];
  const { paths, sync: started } = start(
    undefined,
    {
      ...credentials,
      currentPrincipal: () => 'principal-a',
      currentCredential: () => ({ mode: 'bearer', accessToken: 'test', expiresAt: 0 }),
    },
    (message) => logged.push(message),
  );
  const { execPath } = process;
  onTestFinished(() => {
    process.execPath = execPath;
  });
  await started.start();
  process.execPath = join(home, 'missing-node');
  const pending = pendingFolderBrains(paths.dataDir);
  const named = {
    folder,
    origin: 'https://cloud.example.com',
    brainId: workspaceId,
    workspaceId,
    workspaceAlias: 'acme',
    name: 'Notes',
    alias: 'notes',
  };
  pending.put({ ...named, idempotencyKey: 'setup' });
  pending.setDestination({
    ...named,
    asked: 'upload',
    nameRequired: false,
    question: { id: 'question', workspaceId },
    namedBrains: [named],
  });

  expect(
    await started.manager.bindPrepared(brainUrl, 'Notes', folder, { attemptId: 'attempt-1' }),
  ).toMatchObject({ ok: false, reason: 'not-started', folder });
  expect(started.manager.getState(brainUrl)).toMatchObject({
    folder,
    phase: 'error',
    startRetry: 'waiting',
  });
  expect(readRegistry(paths).bindings).toMatchObject([{ projectUrl: brainUrl, folder }]);
  expect(pending.get(folder)).toBeNull();
  expect(pending.destination(folder)?.question).toBeUndefined();
  expect(pending.destination(folder)?.namedBrains).toEqual([named]);
  await vi.waitFor(() =>
    expect(logged).toContainEqual(expect.stringMatching(/folder sync child failed: .*ENOENT/)),
  );
});

test('a folder removal sent by a control client other than the connected app is refused as a bad request and never asks the app to move the folder', async () => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const workspaceId = '11111111-1111-4111-8111-111111111111';
  const brainUrl = `https://cloud.example.com/brains/${workspaceId}`;
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  const stateDir = bindingStateDir(brainUrl, folder);
  mkdirSync(stateDir, { recursive: true });
  const custody = CustodyStore.open(join(stateDir, 'custody.db'));
  BindingSafetyGate.load({
    store: custody.safetyFor(workspaceId),
    folder,
    identity: { serverUrl: brainUrl, workspaceId, principalId: null },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  }).dispose();
  custody.close();
  seed([{ projectUrl: brainUrl, folder }]);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  let server: ControlServer | undefined;
  sync = startHostSync({
    paths,
    cliEntry: CLI_ENTRY,
    logFd: 'ignore',
    log: () => undefined,
    credentials: {
      ...credentials,
      currentPrincipal: () => 'principal-a',
      currentCredential: () => ({ mode: 'bearer', accessToken: 'test', expiresAt: 0 }),
    },
    appConnection: () => server?.connections().find((connection) => connection.client === 'app'),
    publish: () => undefined,
  });
  server = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: 1, version: 'test', host: 'cli' }),
    handlers: sync.handlers,
  });
  const control = server;
  onTestFinished(() => control.close());
  const app = await connectControlSocket(paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  onTestFinished(() => app.close());
  const asked: unknown[] = [];
  app.answer((kind, params) => {
    asked.push([kind, params]);
    renameSync(folder, join(home, 'Moved'));
    return { ok: true };
  });
  const cli = await connectControlSocket(paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'cli',
    version: 'test',
  });
  onTestFinished(() => cli.close());
  expect(control.connections().map((connection) => connection.client)).toEqual(['app', 'cli']);

  await expect(
    cli.request('folder', { method: 'remove', args: [brainUrl, 'from-cli', folder] }),
  ).rejects.toMatchObject({ code: 'bad-request' });

  expect(asked).toEqual([]);
  expect(ensured).toEqual([]);
  expect(existsSync(folder)).toBe(true);
  expect(readRegistry(paths)).toMatchObject({
    bindings: [{ projectUrl: brainUrl, folder }],
    retired: [],
  });
});

test('the app receives a turn-off refusal as data over the folder control connection', async () => {
  const brainUrl = 'https://cloud.example/brains/folder';
  const { paths, sync: started } = start();
  await started.start();
  const refusal = {
    ok: false,
    reason: 'stop-refused',
    message: 'Restore storage access.',
  } as const;
  const turnOff = vi.spyOn(started.manager, 'turnOff').mockResolvedValueOnce(refusal);
  onTestFinished(() => turnOff.mockRestore());
  const server = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: 0, version: 'test', host: 'cli' }),
    handlers: started.handlers,
  });
  try {
    const app = await connectControlSocket(paths.controlSocketPath, {
      unprovenForTest: true,
      client: 'app',
      version: 'test',
    });
    try {
      expect(await app.request('folder', { method: 'turnOff', args: [brainUrl] })).toEqual({
        value: refusal,
      });
    } finally {
      app.close();
    }
  } finally {
    await server.close();
  }
});

const ONE_HOUR_MS = 3_600_000;

function missingBrain(data?: { readonly deletedAt: string }): Response {
  const envelope = publicApiErrorEnvelope(
    'NOT_FOUND',
    PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE,
    undefined,
    data,
  );
  return new Response(envelope.body, envelope);
}

const deletedBrain = () => missingBrain({ deletedAt: '2026-12-18T17:00:00.000Z' });

const openBrain = (id: string) =>
  Response.json({ kind: 'cloud', id, name: 'notes', status: 'ready', role: 'editor' });

function accessTokenFor(principal: string) {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ sub: principal })}.signature`;
}

function cloudAccount(
  answer: (brainId: string) => Response,
  accountAnswers: () => boolean = () => true,
) {
  const accessToken = accessTokenFor('principal-a');
  const asked: string[] = [];
  return {
    asked,
    signIn() {
      const auth = createHostBrainCredentials({
        frontDoor: {
          apiToken: async () =>
            accountAnswers()
              ? {
                  kind: 'token',
                  token: {
                    accessToken,
                    expiresAt: Date.now() + ONE_HOUR_MS,
                    clientId: 'c',
                    issuer: 'i',
                  },
                }
              : { kind: 'timeout' },
        },
        fetch: async (input) => {
          const brainId = new URL(String(input)).pathname.split('/').at(-1) ?? '';
          asked.push(brainId);
          return answer(brainId);
        },
      });
      onTestFinished(() => auth.close());
      return auth;
    },
  };
}

function isolateHome(): void {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

function controlTime(): void {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const turnedOff = (brainUrl: string, name: string, cause = 'turned-off') => ({
  projectUrl: brainUrl,
  folder: join(home, name),
  principalId: 'principal-a',
  stateDir: join(home, 'state', name),
  workspaceId: name,
  retiredAt: 5,
  cause,
});

const cloudBrain = (id: string) => `https://cloud.example.com/brains/${id}`;

function writeEarlierRegistry(fields: Record<string, unknown>) {
  const paths = hostPaths();
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({ version: 1, imported: true, carried: true, bindings: [], ...fields }),
  );
  return paths;
}

function seedWhatAnEarlierBuildLeaves() {
  const paths = writeEarlierRegistry({
    retired: [
      turnedOff(cloudBrain('off'), 'off'),
      turnedOff(cloudBrain('removed'), 'removed', 'removed'),
    ],
  });
  const stagingBase = join(paths.dataDir, STAGING_ROOTS_DIR);
  createStagingRoots(stagingBase).record(
    stagingRootFor(stagingBase, cloudBrain('staged'), 'principal-a'),
  );
  writeFileSync(
    join(paths.dataDir, 'asset-handoffs.json'),
    JSON.stringify({
      [cloudBrain('handed-off')]: [
        { root: 'folder', folder: join(home, 'Beer'), heldMs: 1, ...STORED_HANDOFF },
      ],
    }),
  );
  return { paths, brainIds: ['handed-off', 'off', 'removed', 'staged'] };
}

test('the app moves the folder of a brain it just deleted to the Trash, though nobody can sign in to that brain any more', async () => {
  const auth = cloudAccount(openBrain).signIn();
  const { first: app, brainUrl, folder, paths } = await startLiveFolderSync(auth);
  expect(await app.request('folder', { method: 'turnOff', args: [brainUrl] })).toEqual({
    value: { ok: true },
  });
  auth.brainDeleted(brainUrl);
  expect(auth.currentPrincipal(brainUrl)).toBeNull();
  app.answer((_kind, params) => {
    expect(params).toEqual({ projectUrl: brainUrl, folder, requestId: 'trash' });
    renameSync(folder, join(home, 'Moved'));
    return { ok: true };
  });

  expect(
    await app.request('folder', { method: 'remove', args: [brainUrl, 'trash', folder] }),
  ).toEqual({ value: { ok: true } });

  expect(existsSync(join(home, 'Moved'))).toBe(true);
  expect(readRegistry(paths).retired).toMatchObject([{ folder, cause: 'removed' }]);
});

test('brains an earlier build left behind are each asked about once, and once Cloud confirms them deleted this computer never asks again, also after a restart', async () => {
  isolateHome();
  controlTime();
  const { paths, brainIds } = seedWhatAnEarlierBuildLeaves();
  const cloud = cloudAccount(deletedBrain);
  const { sync: first } = start(undefined, cloud.signIn());
  await first.start();
  expect(cloud.asked.toSorted()).toEqual(brainIds);
  await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
  expect(cloud.asked).toHaveLength(4);
  expect(readRegistry(paths).deletedBrains.toSorted()).toEqual(brainIds.map(cloudBrain));
  expect(readRegistry(paths).retired.map((record) => record.cause)).toEqual([
    'turned-off',
    'removed',
  ]);
  await first.close();

  const { sync: restarted } = start(undefined, cloud.signIn());
  await restarted.start();
  await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
  for (const id of brainIds)
    for (const method of ['resumeForBrain', 'retryFolder'])
      await restarted.handlers.folder?.(
        { method, args: [cloudBrain(id)] },
        cliConnection(),
        () => {},
      );
  expect(cloud.asked).toHaveLength(4);
});

test('brains an earlier build left behind that Cloud only calls missing keep being asked about, and sign in again when access returns', async () => {
  isolateHome();
  controlTime();
  const { paths, brainIds } = seedWhatAnEarlierBuildLeaves();
  let open = false;
  const cloud = cloudAccount((id) => (open ? openBrain(id) : missingBrain()));
  const { sync: first } = start(undefined, cloud.signIn());
  await first.start();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(cloud.asked).toHaveLength(8);
  expect(readRegistry(paths).deletedBrains).toEqual([]);
  await first.close();

  open = true;
  const auth = cloud.signIn();
  const { sync: restarted } = start(undefined, auth);
  await restarted.start();
  expect(cloud.asked.slice(8).toSorted()).toEqual(brainIds);
  expect(brainIds.map((id) => auth.currentPrincipal(cloudBrain(id)))).toEqual(
    brainIds.map(() => 'principal-a'),
  );
});

test('a brain deleted from this computer after its folder was turned off is not asked about again, now or after a restart', async () => {
  isolateHome();
  controlTime();
  const brainUrl = cloudBrain('off');
  const paths = writeEarlierRegistry({ retired: [turnedOff(brainUrl, 'off')] });
  const cloud = cloudAccount(() => missingBrain());
  const auth = cloud.signIn();
  const { sync: first } = start(undefined, auth);
  await first.start();
  expect(cloud.asked).toEqual(['off']);
  auth.brainDeleted(brainUrl);
  await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
  expect(readRegistry(paths).deletedBrains).toEqual([brainUrl]);
  await first.close();
  const { sync: restarted } = start(undefined, cloud.signIn());
  await restarted.start();
  await vi.advanceTimersByTimeAsync(ONE_HOUR_MS);
  expect(cloud.asked).toEqual(['off']);
});

test('a host that stopped between recording a deletion and turning its folders off finishes at the next start, for every account, and resumes the rest', async () => {
  const gone = cloudBrain('gone');
  const kept = cloudBrain('kept');
  const paths = writeEarlierRegistry({
    deletedBrains: [gone],
    bindings: [
      { projectUrl: gone, folder: join(home, 'Mine'), principalId: 'principal-a' },
      { projectUrl: gone, folder: join(home, 'Theirs'), principalId: 'principal-b' },
      { projectUrl: kept, folder: join(home, 'Kept'), principalId: 'principal-a' },
    ],
  });
  isolateHome();
  const { sync: started } = start();
  await started.start();
  const stored = readRegistry(paths);
  expect(stored.bindings.map((binding) => binding.projectUrl)).toEqual([kept]);
  expect(stored.retired.map(({ folder, cause }) => ({ folder, cause }))).toEqual([
    { folder: join(home, 'Mine'), cause: 'turned-off' },
    { folder: join(home, 'Theirs'), cause: 'turned-off' },
  ]);
  expect(ensured).toEqual([kept]);
});

test('a deleted brain whose folder could not be turned off at start is turned off when the app next opens a brain', async () => {
  isolateHome();
  const gone = cloudBrain('gone');
  const folder = join(home, 'Gone');
  const paths = writeEarlierRegistry({
    deletedBrains: [gone],
    bindings: [{ projectUrl: gone, folder, principalId: 'principal-a' }],
  });
  const { sync: started } = start();
  const file = join(paths.dataDir, 'folder-bindings.json');
  renameSync(file, `${file}.saved`);
  mkdirSync(file);
  await started.start();
  rmdirSync(file);
  renameSync(`${file}.saved`, file);
  expect(readRegistry(paths).bindings).toMatchObject([{ projectUrl: gone }]);
  await started.resumeBrains([
    { kind: 'cloud', origin: 'https://cloud.example.com', brainId: 'kept' },
  ]);
  expect(readRegistry(paths).bindings).toEqual([]);
  expect(readRegistry(paths).retired).toMatchObject([{ projectUrl: gone, folder }]);
});

test('a folder the app hands over for a brain already known to be deleted is turned off instead of resumed', async () => {
  isolateHome();
  const gone = cloudBrain('gone');
  const folder = join(home, 'Wine');
  const paths = writeEarlierRegistry({ imported: false, deletedBrains: [gone] });
  const { sync: started } = start();
  await started.start();
  expect(
    await started.handlers['import-bindings']?.(
      { bindings: [{ projectUrl: gone, folder, principalId: null }] },
      cliConnection(),
      () => {},
    ),
  ).toEqual({ imported: 1, carried: true });
  expect(readRegistry(paths).bindings).toEqual([]);
  expect(readRegistry(paths).retired).toMatchObject([{ projectUrl: gone, folder }]);
  expect(ensured).toEqual([]);
});

test('deleted brains are read under their current address, survive other registry writes, and malformed ones are dropped', () => {
  const folder = join(home, 'Wine');
  const paths = writeEarlierRegistry({
    deletedBrains: ['https://cloud.example.com/projects/p1', 7, 'not an address', null],
  });
  const registry = createHostRegistry(paths, () => undefined);
  expect(registry.current().deletedBrains).toEqual([P1]);
  registry.bind({ projectUrl: P2, folder, principalId: null });
  registry.markDeleted(P2);
  registry.markDeleted(P2);
  registry.markUndrained(P2, folder, true);
  expect(readRegistry(paths).deletedBrains).toEqual([P1, P2]);
  writeEarlierRegistry({ deletedBrains: 'p1' });
  expect(readRegistry(paths).deletedBrains).toEqual([]);
  writeEarlierRegistry({});
  expect(readRegistry(paths).deletedBrains).toEqual([]);
});

test('a deletion that could not be written down is finished and recorded when the app next opens a brain, without asking again', async () => {
  isolateHome();
  const brainUrl = cloudBrain('gone');
  const folder = join(home, 'Gone');
  const paths = writeEarlierRegistry({
    bindings: [{ projectUrl: brainUrl, folder, principalId: 'principal-a' }],
  });
  const cloud = cloudAccount(deletedBrain);
  const logged: string[] = [];
  const { sync: first } = start(undefined, cloud.signIn(), (line) => logged.push(line));
  const file = join(paths.dataDir, 'folder-bindings.json');
  renameSync(file, `${file}.saved`);
  mkdirSync(file);
  await first.start();
  await vi.waitFor(() =>
    expect(logged.filter((line) => line.includes('could not be turned off'))).toHaveLength(1),
  );
  rmdirSync(file);
  renameSync(`${file}.saved`, file);
  expect(readRegistry(paths)).toMatchObject({ deletedBrains: [], retired: [] });
  await first.resumeBrains([
    { kind: 'cloud', origin: 'https://cloud.example.com', brainId: 'kept' },
  ]);
  expect(readRegistry(paths)).toMatchObject({
    bindings: [],
    deletedBrains: [brainUrl],
    retired: [{ projectUrl: brainUrl, folder, cause: 'turned-off' }],
  });
  await first.close();
  const { sync: restarted } = start(undefined, cloud.signIn());
  await restarted.start();
  expect(cloud.asked).toEqual(['gone']);
});

const FAKE_WORKER = `
const folders = new Map();
const reconciled = new Map();
process.on('disconnect', () => process.exit(0));
process.on('message', (message) => {
  const send = (reply) => process.send({ ...reply, channel: message.channel });
  const report = (event) => send({ type: 'event', event });
  if (message.type === 'init') {
    folders.set(message.channel, message.workspaceId);
    send({ type: 'ready' });
    report({ kind: 'server-index', total: 0 });
  }
  if (message.type === 'command') {
    const { kind, docName } = message.command;
    if (kind === 'retry-doc' && docName === 'crash') process.exit(1);
    if (kind === 'retry-doc' && docName === 'hold-edit') send({type:'shutdown-pending'});
    if (kind === 'reconcile') reconciled.set(message.channel, [...(reconciled.get(message.channel) ?? []), { incidentId: 'reconciled' }]);
    if (kind === 'history')
      return send({ type: 'command-result', id: message.id, ok: true, result: [{ incidentId: folders.get(message.channel) }, ...(reconciled.get(message.channel) ?? [])] });
    if (kind === 'retry-doc') report({ kind: 'reachability', reachable: docName === 'online', detail: null });
    send({ type: 'command-result', id: message.id, ok: true, result: { ok: true } });
  }
  if (message.type === 'shutdown') {
    if (folders.get(message.channel)?.startsWith('Stuck')) return;
    folders.delete(message.channel);
    send({ type: 'stopped' });
    send({ type: 'folder-exit', code: 0 });
  }
});
`;

function startWithFakeWorkers(
  auth: HostBrainCredentials,
  names: readonly string[],
  health: typeof fetch = async () => new Response('ok\n'),
) {
  isolateHome();
  vi.stubGlobal('fetch', health);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const cliEntry = join(home, 'fake-worker.mjs');
  writeFileSync(cliEntry, FAKE_WORKER);
  for (const name of names) {
    mkdirSync(join(home, name));
    mkdirSync(bindingStateDir(cloudBrain(name), join(home, name)), { recursive: true });
  }
  const paths = writeEarlierRegistry({
    bindings: names.map((name) => ({
      projectUrl: cloudBrain(name),
      folder: join(home, name),
      principalId: 'principal-a',
    })),
  });
  const forked: number[] = [];
  const running = new Set<number>();
  const deletedAtTurnOff: (readonly string[])[] = [];
  const onNetworkUp = vi.fn();
  const started = startHostSync({
    paths,
    cliEntry,
    logFd: 'ignore',
    log: () => undefined,
    credentials: auth,
    registry: {
      add: (pid) => {
        forked.push(pid);
        running.add(pid);
      },
      remove: (pid) => running.delete(pid),
    },
    onBindingsChanged: () => deletedAtTurnOff.push(readRegistry(paths).deletedBrains),
    onNetworkUp,
    appConnection: () => undefined,
    publish: () => undefined,
  });
  sync = started;
  return {
    started,
    paths,
    forked,
    running,
    deletedAtTurnOff,
    onNetworkUp,
    syncing: () =>
      vi.waitFor(
        () =>
          expect(names.map((name) => started.manager.getState(cloudBrain(name))?.phase)).toEqual(
            names.map(() => 'up-to-date'),
          ),
        { timeout: 20_000 },
      ),
    reports: async (name: string, reach: 'online' | 'offline') =>
      expect(await started.manager.retryDoc(cloudBrain(name), reach)).toEqual({ ok: true }),
  };
}

test.each(['slow', 'held'])(
  'release reports a %s stop until the worker actually exits',
  async (reason) => {
    const cloud = cloudAccount(openBrain);
    const { started, syncing } = startWithFakeWorkers(cloud.signIn(), ['Notes']);
    await started.start();
    await syncing();
    const drained = Promise.withResolvers<void>();
    const stopAll = vi.spyOn(started.manager, 'stopAll').mockReturnValueOnce(drained.promise);
    onTestFinished(() => stopAll.mockRestore());
    const release = async () =>
      started.handlers[FOLDER_SYNC_RELEASE_REQUEST]?.({}, cliConnection(9), () => {});
    if (reason === 'held') await started.manager.retryDoc(cloudBrain('Notes'), 'hold-edit');
    const stopping = started.stop();
    const releasing = release();
    drained.reject(
      reason === 'held' ? new FolderShutdownHeldError() : new FolderShutdownTimeoutError(),
    );
    const check = async (answer: Promise<unknown>) => {
      if (reason === 'held') expect(await answer).toEqual({ syncing: false, released: false });
      else await expect(answer).rejects.toBeInstanceOf(FolderShutdownTimeoutError);
    };
    await check(releasing);
    await stopping;
    await check(release());
    await started.manager.stopAll();
    expect(await release()).toEqual({ syncing: false, released: true });
  },
);

test('a sync_folder pass waits for the restart requested during a stop', async () => {
  const { started, syncing } = startWithFakeWorkers(cloudAccount(openBrain).signIn(), ['Notes']);
  await started.start();
  await syncing();
  await started.manager.stopAll();
  const stopping = started.stop();
  const changes = observeStates(started);
  const restarting = started.start();
  expect(changes.at(-1)?.state?.phase).toBe('starting');
  const pass = settleFolderPass(started.manager, cloudBrain('Notes'), {
    deadline: Date.now() + 10_000,
    signal: new AbortController().signal,
    quietMs: 0,
  });
  await Promise.all([stopping, restarting]);
  expect((await pass).outcome).toEqual({ kind: 'settled' });
});

test('a watcher releasing a slow stop sees that the app resumed sync', async () => {
  const { sync: started } = start();
  await started.start();
  const stopped = Promise.withResolvers<void>();
  const stopAll = vi.spyOn(started.manager, 'stopAll').mockReturnValueOnce(stopped.promise);
  onTestFinished(() => stopAll.mockRestore());
  const stopping = started.stop();
  const releasing = started.handlers[FOLDER_SYNC_RELEASE_REQUEST]?.({}, cliConnection(9), () => {});
  await started.start();
  stopped.reject(new FolderShutdownTimeoutError());
  expect(await releasing).toEqual({ syncing: true, released: false });
  await stopping;
});

test('quiet folders share at most two processes and a command still reaches its folder', async () => {
  const names = Array.from({ length: 8 }, (_, i) => `Notes${i}`);
  const cloud = cloudAccount(openBrain);
  const { started, running, syncing } = startWithFakeWorkers(cloud.signIn(), names);
  await started.start();
  await syncing();
  expect(running.size).toBe(2);
  await Promise.all(
    names.map(async (name) => {
      expect(await started.manager.history(cloudBrain(name))).toEqual([{ incidentId: name }]);
    }),
  );
  await started.close();
  sync = undefined;
  await vi.waitFor(() => expect(running.size).toBe(0));
});

test('quit completes when every folder in a shared worker has timed out', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const names = ['Stuck1', 'Stuck2', 'Stuck3', 'Stuck4'];
  const { started, syncing, running } = startWithFakeWorkers(
    cloudAccount(openBrain).signIn(),
    names,
  );
  await started.start();
  await syncing();
  const stopped = started.manager.stopAll().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(5_001);
  await vi.waitFor(() => expect(running.size).toBe(0), { timeout: 10_000 });
  expect(await stopped).toBeUndefined();
});

test('losing a shared process twice does not pause healthy folders as crashed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const names = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'];
  const { started, syncing, forked, running } = startWithFakeWorkers(
    cloudAccount(openBrain).signIn(),
    names,
  );
  await started.start();
  await syncing();
  for (const index of [0, 2]) {
    const pid = forked[index];
    if (!pid || !running.has(pid)) throw new Error('missing shared worker');
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(running.has(pid)).toBe(false));
    await vi.advanceTimersByTimeAsync(index === 0 ? 500 : 1_300);
    expect(forked).toHaveLength(index === 0 ? 2 : 3);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(
      names.map((name) => started.manager.getState(cloudBrain(name))?.pauseReason),
    ).not.toContain('crashed');
    await syncing();
  }
  expect(running.size).toBe(2);
  vi.useRealTimers();
});

test('repeated crashes isolate the failing folder and leave the others syncing', {
  timeout: 150_000,
}, async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const names = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'];
  const { started, syncing, running } = startWithFakeWorkers(
    cloudAccount(openBrain).signIn(),
    names,
  );
  await started.start();
  await syncing();
  const failed = cloudBrain('Seven');
  for (let attempt = 0; attempt < 5; attempt++) {
    await started.manager.retryDoc(failed, 'crash');
    await vi.advanceTimersByTimeAsync(10_000);
    if (started.manager.getState(failed)?.pauseReason === 'crashed') break;
    await syncing();
    expect(running.size).toBeLessThanOrEqual(2);
  }
  expect(started.manager.getState(failed)?.pauseReason).toBe('crashed');
  await vi.waitFor(
    () => {
      for (const name of names.filter((name) => name !== 'Seven'))
        expect(started.manager.getState(cloudBrain(name))?.phase).toBe('up-to-date');
    },
    { timeout: 20_000 },
  );
});

test('a folder that loses Cloud because its brain was deleted is asked about once, turned off with its files kept, and another folder keeps syncing', async () => {
  const gone = cloudBrain('Gone');
  const folder = join(home, 'Gone');
  let deleted = false;
  const cloud = cloudAccount((id) => (id === 'Gone' && deleted ? deletedBrain() : openBrain(id)));
  const { started, paths, forked, running, deletedAtTurnOff, syncing, reports } =
    startWithFakeWorkers(cloud.signIn(), ['Gone', 'Kept']);
  writeFileSync(join(folder, 'draft.md'), 'not uploaded');
  const pending = join(bindingStateDir(gone, folder), 'pending');
  writeFileSync(pending, 'not uploaded');
  const stagingBase = join(paths.dataDir, STAGING_ROOTS_DIR);
  const staged = stagingRootFor(stagingBase, gone, 'principal-a');
  createStagingRoots(stagingBase).record(staged);
  writeFileSync(join(staged.folder, 'photo.png'), 'not uploaded');
  await started.start();
  await syncing();
  await vi.waitFor(() => expect(forked).toHaveLength(2));
  expect(cloud.asked.toSorted()).toEqual(['Gone', 'Kept']);
  deleted = true;
  await reports('Gone', 'offline');
  await vi.waitFor(() => expect(readRegistry(paths).bindings).toHaveLength(1), {
    timeout: 20_000,
  });
  expect(cloud.asked.toSorted()).toEqual(['Gone', 'Gone', 'Kept']);
  expect(readRegistry(paths)).toMatchObject({
    deletedBrains: [gone],
    bindings: [{ projectUrl: cloudBrain('Kept') }],
    retired: [{ projectUrl: gone, folder, cause: 'turned-off' }],
  });
  expect(deletedAtTurnOff).toEqual([[gone]]);
  await vi.waitFor(() => expect(running.size).toBe(1));
  expect(forked).toHaveLength(2);
  await reports('Kept', 'online');
  expect(readFileSync(join(folder, 'draft.md'), 'utf8')).toBe('not uploaded');
  expect(readFileSync(pending, 'utf8')).toBe('not uploaded');
  expect(readFileSync(join(staged.folder, 'photo.png'), 'utf8')).toBe('not uploaded');
  expect(createStagingRoots(stagingBase).list()).toEqual([staged]);
  expect(started.manager.getState(gone)).toBeNull();
  expect(started.manager.getState(cloudBrain('Kept'))?.phase).toBe('up-to-date');
});

function stageFile(dataDir: string, brain: string) {
  const base = join(dataDir, STAGING_ROOTS_DIR);
  const root = stagingRootFor(base, brain, 'principal-a');
  createStagingRoots(base).record(root);
  writeFileSync(join(root.folder, HANDOFF.relPath), 'x');
  return root.folder;
}

function timedCloud(answer: (id: string) => Response, folders: string[] = []) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const start = Date.now();
  const reads: number[] = [];
  const auth = cloudAccount((id) => {
    reads.push(Date.now() - start);
    return answer(id);
  }).signIn();
  const health = vi.fn(async () => new Response('ok\n'));
  const host = startWithFakeWorkers(auth, folders, health);
  return { ...host, auth, reads, health };
}

test.each(['staged file', 'synced folder', 'held handoff'])(
  'Cloud recovery starts a worker for an offline %s without a prior disconnect',
  async (source) => {
    let offline = true;
    const { started, paths, forked, auth, reads, health } = timedCloud(
      (id) => {
        if (offline) throw new TypeError('fetch failed');
        return openBrain(id);
      },
      source === 'synced folder' ? ['p1'] : [],
    );
    health.mockRejectedValue(new TypeError('fetch failed'));
    if (source === 'staged file') stageFile(paths.dataDir, P1);
    await started.start();
    if (source === 'held handoff') {
      const folder = stageFile(paths.dataDir, P1);
      await auth.ensure(P1);
      const delivery = await started.manager.uploadNow(
        P1,
        HANDOFF,
        { kind: 'staging', folder },
        'principal-a',
      );
      expect(delivery).toBe('queued');
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toEqual([0]);
    expect(forked).toHaveLength(0);
    offline = false;
    health.mockImplementation(async () => new Response('ok\n'));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(forked).toHaveLength(1);
    expect(reads).toEqual([0, 3_000]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(reads).toEqual([0, 3_000]);
    expect(forked).toHaveLength(1);
  },
);

test('a failed recovery read keeps the original thirty-second retry', async () => {
  let failing = true;
  const { started, paths, reads, forked } = timedCloud((id) => {
    if (failing) throw new TypeError('fetch failed');
    return openBrain(id);
  });
  stageFile(paths.dataDir, P1);
  await started.start();
  await vi.advanceTimersByTimeAsync(5_000);
  failing = false;
  await vi.advanceTimersByTimeAsync(24_999);
  expect(reads).toEqual([0, 1_000]);
  expect(forked).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toEqual([0, 1_000, 30_000]);
  expect(forked).toHaveLength(1);
});

test('thirty unreachable brains share a probe and get at most one wake per retry', async () => {
  const { started, paths, reads, health } = timedCloud(() => {
    throw new TypeError('fetch failed');
  });
  for (let i = 0; i < 30; i++) stageFile(paths.dataDir, cloudBrain(`s${i}`));
  await started.start();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(health).toHaveBeenCalledTimes(7);
  expect(reads).toHaveLength(420);
});

test.each([401, 403, 429, 503])(
  'HTTP %i keeps the ordinary retry schedule without probing Cloud',
  async (status) => {
    const { started, paths, reads, health } = timedCloud(() => new Response(null, { status }));
    stageFile(paths.dataDir, P1);
    await started.start();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(health).not.toHaveBeenCalled();
    expect(reads).toEqual([0, 30_000, 90_000, 210_000, 450_000, 930_000, 1_530_000]);
  },
);

function offlineAccount() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const online = new Set<string>();
  const changes = new Set<(origin: string, signedIn: boolean) => void>();
  const lookups: string[] = [];
  const reads: string[] = [];
  let principal: string | null = 'principal-a';
  const hold = Promise.withResolvers<void>();
  const auth = createHostBrainCredentials({
    frontDoor: {
      apiToken: async (origin) => {
        lookups.push(origin);
        if (online.has(origin) === false) return { kind: 'timeout' };
        if (principal === null) return { kind: 'signed-out' };
        const accessToken = accessTokenFor(principal);
        await hold.promise;
        return {
          kind: 'token',
          token: {
            accessToken,
            expiresAt: Date.now() + ONE_HOUR_MS,
            clientId: 'c',
            issuer: origin,
          },
        };
      },
      onAccountChange: (listener) => {
        changes.add(listener);
        return () => changes.delete(listener);
      },
    },
    fetch: async (input) => {
      const url = new URL(String(input));
      reads.push(url.origin);
      return openBrain(basename(url.pathname));
    },
  });
  onTestFinished(() => auth.close());
  const host = startWithFakeWorkers(auth, [], async (input) => {
    if (online.has(new URL(String(input)).origin) === false) throw new TypeError('fetch failed');
    return new Response('ok\n');
  });
  const changeAccount = (next: string | null) => {
    principal = next;
    for (const listener of changes) listener(new URL(P1).origin, next !== null);
  };
  return { ...host, online, auth, reads, lookups, changeAccount, release: hold.resolve };
}

test.each([0, 15_000])(
  'two Cloud origins recovering %i ms apart each wake their own staged upload',
  async (gap) => {
    const { started, paths, online, reads, lookups, forked, release } = offlineAccount();
    const first = new URL(P1).origin;
    const second = 'https://other.example.com';
    stageFile(paths.dataDir, P1);
    stageFile(paths.dataDir, `${second}/brains/p2`);
    release();
    await started.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(lookups.toSorted()).toEqual([first, second]);
    online.add(first);
    if (gap > 0) {
      await vi.advanceTimersByTimeAsync(gap);
      expect(reads).toEqual([first]);
      expect(lookups.filter((origin) => origin === second)).toHaveLength(1);
      expect(forked).toHaveLength(1);
    }
    online.add(second);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(reads.toSorted()).toEqual([first, second]);
    expect(forked).toHaveLength(2);
  },
);

test.each(['sign-out', 'member switch', 'deletion', 'sync stop', 'host close'])(
  '%s during a recovery lookup leaves the original staged bytes without starting a worker',
  async (event) => {
    const { started, paths, online, auth, lookups, changeAccount, release, forked } =
      offlineAccount();
    const folder = stageFile(paths.dataDir, P1);
    const origin = new URL(P1).origin;
    await started.start();
    online.add(origin);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lookups).toEqual([origin, origin]);
    if (event === 'sign-out' || event === 'member switch') changeAccount(null);
    if (event === 'member switch') changeAccount('principal-b');
    if (event === 'deletion') auth.brainDeleted(P1);
    if (event === 'sync stop') await started.stop();
    if (event === 'host close') {
      auth.close();
      await started.close();
      sync = undefined;
    }
    release();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(forked).toHaveLength(0);
    expect(readFileSync(join(folder, HANDOFF.relPath), 'utf8')).toBe('x');
    if (event === 'member switch') expect(auth.currentPrincipal(P1)).toBe('principal-b');
  },
);

test('an account outage reconciles no running folder until one of them loses Cloud', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const names = ['Notes', 'Work'];
  let accountDown = false;
  const auth = cloudAccount(openBrain, () => !accountDown).signIn();
  const health = vi.fn(async () => new Response('ok\n'));
  const { started, syncing, reports } = startWithFakeWorkers(auth, names, health);
  const history = () => Promise.all(names.map((name) => started.manager.history(cloudBrain(name))));
  await started.start();
  await syncing();
  const before = await history();
  accountDown = true;
  await Promise.all(names.map((name) => auth.ensure(cloudBrain(name))));
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(health).toHaveBeenCalled();
  expect(await history()).toEqual(before);
  await reports('Notes', 'offline');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await history()).toEqual(before.map((rows) => [...rows, { incidentId: 'reconciled' }]));
});

test('a disconnected folder retries a failed credential read as soon as Cloud answers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  let offline = false;
  const cloud = cloudAccount((id) =>
    offline ? new Response(null, { status: 503 }) : openBrain(id),
  );
  const auth = cloud.signIn();
  const { started, syncing, reports, onNetworkUp } = startWithFakeWorkers(auth, ['Notes']);
  await started.start();
  await syncing();

  offline = true;
  vi.setSystemTime(Date.now() + ONE_HOUR_MS);
  const brain = cloudBrain('Notes');
  await auth.ensure(brain);
  expect(auth.currentCredential(brain)).toBeNull();
  expect(auth.refreshFailed(brain)).toBe(true);
  await reports('Notes', 'offline');
  expect(onNetworkUp).not.toHaveBeenCalled();

  offline = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(auth.currentPrincipal(brain)).toBe('principal-a');
  expect(onNetworkUp).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(cloud.asked).toHaveLength(3);
});

test('each disconnection is checked once: not again when Cloud next answers, and not for a folder that came back', async () => {
  const cloud = cloudAccount(openBrain);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { started, syncing, reports } = startWithFakeWorkers(cloud.signIn(), [
    'Back',
    'Later',
    'Lost',
  ]);
  await started.start();
  await syncing();
  expect(cloud.asked.toSorted()).toEqual(['Back', 'Later', 'Lost']);
  await reports('Lost', 'offline');
  await reports('Back', 'offline');
  await reports('Back', 'online');
  await vi.waitFor(() => expect(cloud.asked).toHaveLength(4));
  expect(cloud.asked.at(-1)).toBe('Lost');
  await reports('Later', 'offline');
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(cloud.asked.length).toBeGreaterThan(4));
  expect(cloud.asked.slice(4)).toEqual(['Later']);
});
