import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SYNCED_LOCATION_ANSWER_WAIT_MS } from '../../../../desktop/src/main/cloud/synced-item-resolver.ts';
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
  const signIns: string[] = [];
  const hostCredentials = createHostBrainCredentials({
    frontDoor: {
      apiToken: (origin) => {
        signIns.push(origin);
        return signIns.length === 1 ? signIn.promise : new Promise<never>(() => undefined);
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
      'folder-query': (...request) => {
        asked.resolve();
        return query(...request);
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
    signIn,
    signIns,
    credentials: hostCredentials,
    sync: hostSync,
    locate: async () => {
      const located = folderBindings.syncedLocation(BRAIN_URL, ITEM);
      await asked.promise;
      return { located };
    },
  };
}

async function askWhileFolderSyncIsTakenUp() {
  const host = await startHostWithHeldSignIn();
  void host.sync.start();
  await vi.waitFor(() => expect(host.signIns).toEqual([ORIGIN]), { timeout: 5_000 });
  expect(host.credentials.currentCredential(BRAIN_URL)).toBeNull();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { located } = await host.locate();
  return { ...host, located };
}

function syncedIn(folder: string) {
  return { kind: 'synced', folder, relPath: 'notes/plan.md', entry: 'file' };
}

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
