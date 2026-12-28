import {
  chmodSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import type { AccountTokenResult } from '@inkeep/openknowledge-core/cloud-auth';
import {
  backgroundHostPaths,
  type ControlClient,
  type ControlServer,
  connectControlSocket,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { bindingStateDir } from '@inkeep/openknowledge-daemon';
import {
  createRemoteFolderBindingManager,
  createStagingRoots,
  STAGING_ROOTS_DIR,
  type SyncedItem,
} from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  createSyncedItemResolver,
  SYNCED_LOCATION_ANSWER_WAIT_MS,
} from '../../../../desktop/src/main/cloud/synced-item-resolver.ts';
import { createHostBrainCredentials, type HostBrainCredentials } from './brain-credentials.ts';
import { type HostSync, startHostSync } from './sync.ts';

const ORIGIN = 'https://cloud.example.com';
const BRAIN_ID = '0b7a3c52-5d8e-4f61-9a2b-3c4d5e6f7a81';
const BRAIN_URL = `${ORIGIN}/brains/${BRAIN_ID}`;
const PRINCIPAL = 'principal-a';
const ITEM: SyncedItem = { kind: 'document', documentPath: 'notes/plan.md' };
const FOLDER_WORKER_STAND_IN = fileURLToPath(
  new URL('../testing/folder-worker-stand-in.test-helper.mjs', import.meta.url),
);
const OTHER_BRAIN_URL = `${ORIGIN}/brains/7d1f0c94-2b6a-4e83-8c57-9a0b1c2d3e4f`;
const ASK_AGAIN_MS = 250;
const OPEN_FILE_WAIT_MS = 15_000;
const UNREACHABLE = `Could not reach ${ORIGIN}. Check your internet connection and try again.`;

let home: string;
let credentials: HostBrainCredentials | undefined;
let sync: HostSync | undefined;
let control: ControlServer | undefined;
let app: ControlClient | undefined;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-host-relay-')));
  chmodSync(home, 0o700);
});

afterEach(async () => {
  vi.useRealTimers();
  app?.close();
  app = undefined;
  await control?.close();
  control = undefined;
  await sync?.close();
  sync = undefined;
  credentials?.close();
  credentials = undefined;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function signedIn(): AccountTokenResult {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return {
    kind: 'token',
    token: {
      accessToken: `${part({ alg: 'none', typ: 'JWT' })}.${part({ sub: PRINCIPAL })}.signature`,
      expiresAt: Date.now() + 3_600_000,
      clientId: 'c',
      issuer: 'i',
    },
  };
}

async function startHostWithHeldSignIn() {
  const signIn = Promise.withResolvers<AccountTokenResult>();
  const nextSignIn = Promise.withResolvers<AccountTokenResult>();
  const signIns: string[] = [];
  const hostCredentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: (origin) => {
        signIns.push(origin);
        return signIns.length === 1 ? signIn.promise : nextSignIn.promise;
      },
    },
    fetch: async () =>
      Response.json({
        kind: 'cloud',
        id: BRAIN_ID,
        name: 'notes',
        status: 'ready',
        role: 'editor',
      }),
    log: () => undefined,
  });
  credentials = hostCredentials;
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const folder = join(home, 'Synced');
  mkdirSync(folder);
  mkdirSync(bindingStateDir(BRAIN_URL, folder), { recursive: true });
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(
    join(paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [{ projectUrl: BRAIN_URL, folder, principalId: null }],
    }),
  );
  const worker = join(home, 'worker');
  mkdirSync(worker);
  writeFileSync(join(worker, 'saved'), '');
  vi.stubEnv('OK_TEST_FOLDER_EDIT_SAVE_DIR', worker);
  const hostSync = startHostSync({
    paths,
    cliEntry: FOLDER_WORKER_STAND_IN,
    logFd: 'ignore',
    log: () => undefined,
    credentials: hostCredentials,
    appConnection: () => undefined,
    publish: () => undefined,
  });
  sync = hostSync;
  const asked = Promise.withResolvers<void>();
  let answered = false;
  const query = hostSync.handlers['folder-query'];
  if (query === undefined) throw new Error('folder sync answers no folder query');
  const socket = {
    home,
    controlSocketPath: join(home, 'control.sock'),
    tokenPath: join(home, 'control.token'),
  };
  control = await serveControlSocket(socket, {
    hello: () => ({ pid: process.pid, port: 0, version: 'test', host: 'app' }),
    handlers: {
      ...hostSync.handlers,
      'folder-query': async (...request) => {
        asked.resolve();
        const answer = await query(...request);
        answered = true;
        return answer;
      },
    },
  });
  const client = await connectControlSocket(socket.controlSocketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  app = client;
  const folderBindings = createRemoteFolderBindingManager({
    request: (kind, params) => client.request(kind, params),
    roots: {
      loadBindings: () => [],
      currentPrincipal: () => PRINCIPAL,
      stagingRoots: createStagingRoots(join(paths.dataDir, STAGING_ROOTS_DIR)),
      realpath: (path) => path,
      logger: { error: () => undefined },
    },
    subscribe: () => () => undefined,
  });
  return {
    folder,
    worker,
    signIn,
    nextSignIn,
    signIns,
    credentials: hostCredentials,
    sync: hostSync,
    answered: () => answered,
    openFile: async (brainUrl = BRAIN_URL) => {
      const resolver = createSyncedItemResolver({
        windows: { cloudWindowSpec: () => null },
        backgroundHost: { status: () => 'running', onStatus: () => () => undefined },
        folderBindings,
        logger: { info: () => undefined, warn: () => undefined },
      });
      const located = resolver.locate(brainUrl, ITEM).finally(resolver.dispose);
      await asked.promise;
      return { located };
    },
    locate: async (purpose?: 'open-file') => {
      const located = folderBindings.syncedLocation(BRAIN_URL, ITEM, purpose);
      await asked.promise;
      return { located };
    },
  };
}

function freezeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
}

async function signInWhileFolderSyncStarts() {
  const host = await startHostWithHeldSignIn();
  const started = host.sync.start();
  await vi.waitFor(() => expect(host.signIns).toEqual([ORIGIN]), { timeout: 5_000 });
  expect(host.credentials.currentCredential(BRAIN_URL)).toBeNull();
  freezeClock();
  return { ...host, started };
}

async function askWhileFolderSyncIsTakenUp() {
  const host = await signInWhileFolderSyncStarts();
  const { located } = await host.locate();
  return { ...host, located };
}

async function stopWithRestartAskedFor() {
  const host = await startHostWithHeldSignIn();
  host.signIn.resolve(signedIn());
  await host.sync.start();
  await host.sync.manager.stopAll();
  const drained = Promise.withResolvers<void>();
  vi.spyOn(host.sync.manager, 'stopAll').mockReturnValueOnce(drained.promise);
  const stopping = host.sync.stop();
  await host.sync.start();
  freezeClock();
  return { ...host, drained, stopping };
}

function workerReady(worker: string) {
  const ready = Promise.withResolvers<void>();
  const watcher = watch(worker, () => {
    if (globSync('ready-*', { cwd: worker }).length > 0) ready.resolve();
  });
  onTestFinished(() => watcher.close());
  return ready.promise;
}

function syncedIn(folder: string) {
  return { kind: 'synced', folder, relPath: 'notes/plan.md', entry: 'file' };
}

test('opening a file while the previous session is stopping follows the requested restart', async () => {
  const { openFile, nextSignIn, drained, stopping, folder } = await stopWithRestartAskedFor();
  const { located } = await openFile();
  nextSignIn.resolve(signedIn());
  drained.resolve();
  await stopping;
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  expect(await located).toEqual(syncedIn(folder));
});

test('opening a file while its folder worker is still shutting down follows the requested restart', async () => {
  const host = await startHostWithHeldSignIn();
  host.signIn.resolve(signedIn());
  await host.sync.start();
  const { manager } = host.sync;
  await manager.syncedLocation(BRAIN_URL, ITEM);
  const firstAnswer = Promise.withResolvers<unknown>();
  const { syncedLocation } = manager;
  vi.spyOn(manager, 'syncedLocation').mockImplementation(async (...asked) => {
    const location = await syncedLocation(...asked);
    firstAnswer.resolve(location);
    return location;
  });
  freezeClock();
  rmSync(join(host.worker, 'saved'));
  const stopping = host.sync.stop();
  await host.sync.start();
  const { located } = await host.openFile();
  expect(await firstAnswer.promise).toEqual({ kind: 'unanswered', reason: 'busy' });
  host.nextSignIn.resolve(signedIn());
  writeFileSync(join(host.worker, 'saved'), '');
  await stopping;
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  expect(await located).toEqual(syncedIn(host.folder));
});

test('opening a file is answered at once when its folder is busy and no start is under way', async () => {
  const host = await startHostWithHeldSignIn();
  host.signIn.resolve(signedIn());
  await host.sync.start();
  vi.spyOn(host.sync.manager, 'syncPassState').mockReturnValue(null);
  vi.spyOn(host.sync.manager, 'syncedLocation').mockResolvedValue({
    kind: 'unanswered',
    reason: 'busy',
  });
  freezeClock();
  const { located } = await host.openFile();
  expect(await located).toEqual({ kind: 'refused', reason: 'busy' });
});

test('opening a file of a brain that syncs with no folder is answered at once while folder sync restarts', async () => {
  const { openFile } = await stopWithRestartAskedFor();
  const { located } = await openFile(OTHER_BRAIN_URL);
  expect(await located).toEqual({ kind: 'refused', reason: 'not-bound' });
});

test('opening a file gets its location even when signing in takes longer than the quick lookup allows', async () => {
  const { openFile, signIn, started, folder } = await signInWhileFolderSyncStarts();
  const { located } = await openFile();
  await vi.advanceTimersByTimeAsync(4_000);
  signIn.resolve(signedIn());
  await started;
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  expect(await located).toEqual(syncedIn(folder));
});

test('opening a file is answered at once when its folder is ready while an earlier folder of the brain is still being recovered', async () => {
  const host = await startHostWithHeldSignIn();
  const folderResumed = Promise.withResolvers<void>();
  const resumeForBrain = host.sync.manager.resumeForBrain;
  vi.spyOn(host.sync.manager, 'resumeForBrain').mockImplementation(async (brainUrl) => {
    await resumeForBrain(brainUrl);
    folderResumed.resolve();
    await new Promise<never>(() => undefined);
  });
  host.signIn.resolve(signedIn());
  void host.sync.start();
  await folderResumed.promise;
  freezeClock();
  const { located } = await host.openFile();
  expect(await located).toEqual(syncedIn(host.folder));
});

test('opening a file follows a folder worker that exits while it starts and is replaced', async () => {
  const host = await signInWhileFolderSyncStarts();
  writeFileSync(join(host.worker, 'exit-at-start'), '');
  const replaced = workerReady(host.worker);
  const { located } = await host.openFile();
  host.signIn.resolve(signedIn());
  await host.started;
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  await replaced;
  expect(existsSync(join(host.worker, 'exit-at-start'))).toBe(false);
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  expect(await located).toEqual(syncedIn(host.folder));
});

test('opening a file falls back when sign-in fails during a slow start', async () => {
  const { openFile, signIn, started, answered } = await signInWhileFolderSyncStarts();
  const { located } = await openFile();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(answered()).toBe(false);
  signIn.reject(new Error(UNREACHABLE));
  await started;
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  expect(await located).toEqual({ kind: 'refused', reason: 'not-bound' });
});

test('folder sync stops looking for an opened file on its own when the sign-in never answers', async () => {
  const { locate, answered } = await signInWhileFolderSyncStarts();
  const { located } = await locate('open-file');
  await vi.advanceTimersByTimeAsync(OPEN_FILE_WAIT_MS - ASK_AGAIN_MS);
  expect(answered()).toBe(false);
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  expect(await located).toEqual({ kind: 'not-bound' });
  expect(vi.getTimerCount()).toBe(0);
});

test('a file asked about while its brain is still signing in is located once the sign-in is through and folder sync runs', async () => {
  const { located, signIn, folder } = await askWhileFolderSyncIsTakenUp();
  await vi.advanceTimersByTimeAsync(1_000);
  signIn.resolve(signedIn());
  expect(await located).toEqual(syncedIn(folder));
});

test('a file asked about while its brain is still signing in is located although a window of that brain is reported before the sign-in is through', async () => {
  const { located, signIn, folder, sync: hostSync } = await askWhileFolderSyncIsTakenUp();
  void hostSync.resumeBrains([{ kind: 'cloud', origin: ORIGIN, brainId: BRAIN_ID }]);
  signIn.resolve(signedIn());
  expect(await located).toEqual(syncedIn(folder));
});

test('a file asked about while its brain is still signing in is answered as soon as the sign-in fails', async () => {
  const { located, signIn } = await askWhileFolderSyncIsTakenUp();
  signIn.reject(new Error(UNREACHABLE));
  expect(await located).toEqual({ kind: 'not-bound' });
});

test('a file asked about while its brain is still signing in is answered before the app stops waiting, though the sign-in never answers', async () => {
  const { located } = await askWhileFolderSyncIsTakenUp();
  await vi.advanceTimersByTimeAsync(SYNCED_LOCATION_ANSWER_WAIT_MS - 1);
  expect(await located).toEqual({ kind: 'not-bound' });
});

test('a file asked about after its brain failed to sign in and before the retry is answered at once', async () => {
  const host = await startHostWithHeldSignIn();
  host.signIn.reject(new Error(UNREACHABLE));
  await host.sync.start();
  expect(host.credentials.refreshFailed(BRAIN_URL)).toBe(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { located } = await host.locate();
  expect(await located).toEqual({ kind: 'not-bound' });
});
