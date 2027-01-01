import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_BRAINS_PATH,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LocalBrainsSchema,
  LocalEndpointNoticeSchema,
  type LocalListedBrain,
} from '@inkeep/openknowledge-core/local-api';
import {
  type ControlClient,
  connectControlSocket,
  LOCAL_ENDPOINT_REQUEST,
  LOCAL_HOST_SANDBOX_MARKER,
  LocalEndpointReplySchema,
  type LocalEndpointValue,
  OK_TEST_STATE_ROOT_ENV,
} from '@inkeep/openknowledge-core/server';
import { discoverLocalBrains } from '@inkeep/openknowledge-local-brain';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import type WebSocket from 'ws';
import {
  damageStoredPage,
  TYPED,
  typeWhileTheFolderWaits,
} from '../../../../local-brain/src/waiting-pages.test-helper.ts';
import {
  openPageSession,
  openPageSocket,
  type PageSession,
} from '../endpoint/page-stand-in.test-helper.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';

const SEEN_WITHIN = { timeout: 20_000, interval: 50 };

let hostHome: HostHome;
let hosts: HostProcess[];
let clients: ControlClient[];
let sessions: PageSession[];
let sockets: WebSocket[];

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  hostHome = createHostHome();
  writeFileSync(join(hostHome.home, LOCAL_HOST_SANDBOX_MARKER), '');
  hosts = [];
  clients = [];
  sessions = [];
  sockets = [];
});

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  await Promise.all(sessions.map((session) => session.close()));
  for (const client of clients) client.close();
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await stopHostAndServers(hostHome.paths);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const stateRoot = () => join(hostHome.home, 'test-state');

function temporaryParent(): string {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-prune-scratch-')));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

async function startAppHost(): Promise<LocalEndpointValue> {
  const host = startHostProcess(
    {
      ...hostHome,
      env: {
        ...hostHome.env,
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
        [OK_TEST_STATE_ROOT_ENV]: stateRoot(),
      },
    },
    ['--port', String(await freePort()), '--host-kind', 'app'],
  );
  hosts.push(host);
  const { control } = await host.confirmed();
  control.close();
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    unprovenForTest: true,
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  return LocalEndpointReplySchema.parse(await app.request(LOCAL_ENDPOINT_REQUEST, {}));
}

async function eventStream(value: LocalEndpointValue): Promise<unknown[]> {
  const received: unknown[] = [];
  const opened = await openPageSocket(value, {
    path: LOCAL_ENDPOINT_EVENTS_PATH,
    onMessage: (data) => received.push(JSON.parse(String(data))),
  });
  if (opened.kind !== 'open') throw new Error(`the event stream was refused (${opened.status})`);
  sockets.push(opened.socket);
  return received;
}

async function listed(value: LocalEndpointValue): Promise<readonly LocalListedBrain[]> {
  const session = await openPageSession(value);
  sessions.push(session);
  const answer = await session.request({ method: 'GET', path: LOCAL_BRAINS_PATH });
  expect(answer.status).toBe(200);
  return LocalBrainsSchema.parse(JSON.parse(answer.body)).items;
}

const notices = (received: readonly unknown[]) =>
  received.filter((message) => LocalEndpointNoticeSchema.safeParse(message).success);

test('a brain whose temporary folder is gone is removed and reported once, with the pages that folder never got saved as far as they can be read, while a brain elsewhere whose folder is gone stays listed as missing', async () => {
  const scratch = await createLocalFolderBrain('scratch', {
    stateRoot: stateRoot(),
    folder: join(temporaryParent(), 'scratch'),
    files: { 'damaged.md': '# damaged\n', 'note.md': '# scratch\n' },
  });
  await typeWhileTheFolderWaits(
    { folder: scratch.contentRoot, stateRoot: stateRoot() },
    { waiting: ['damaged.md', 'note.md'] },
  );
  await damageStoredPage({ brainId: scratch.projectId, stateRoot: stateRoot() }, 'damaged.md');
  const kept = await createLocalFolderBrain('kept', { stateRoot: stateRoot() });
  rmSync(scratch.contentRoot, { recursive: true });
  rmSync(kept.contentRoot, { recursive: true });

  const value = await startAppHost();
  const first = await eventStream(value);

  const copies = join(stateRoot(), 'edit-backups', 'deleted-brains');
  const removed = {
    type: 'temporary-brains-removed',
    count: 1,
    savedPages: { folder: copies, count: 1 },
    uncheckedPages: true,
  };
  await expect.poll(() => notices(first), SEEN_WITHIN).toEqual([removed]);
  expect(await listed(value)).toEqual([
    expect.objectContaining({
      id: kept.projectId,
      availability: { kind: 'unavailable', reason: 'folder-missing' },
    }),
  ]);
  expect(
    discoverLocalBrains({ stateRoot: stateRoot() }).map((entry) => entry.projectId),
  ).not.toContain(scratch.projectId);
  const [saved] = readdirSync(copies);
  expect(readFileSync(join(copies, saved, 'note.md'), 'utf8')).toBe(`# scratch\n${TYPED}`);

  const second = await eventStream(value);
  await listed(value);
  expect(notices(second)).toEqual([]);
  expect(notices(first)).toEqual([removed]);
}, 60_000);

test('a connected app receives a deletion when a temporary folder disappears after startup', async () => {
  const value = await startAppHost();
  const receipts: unknown[] = [];
  await clients[0].subscribe(['brain-deleted'], (_, event) => receipts.push(event));
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  vi.stubEnv(OK_TEST_STATE_ROOT_ENV, stateRoot());
  const scratch = await createLocalFolderBrain('scratch', {
    stateRoot: stateRoot(),
    folder: join(temporaryParent(), 'scratch'),
  });
  expect(discoverLocalBrains({ stateRoot: stateRoot() })).toMatchObject([
    { projectId: scratch.projectId, kind: 'imported' },
  ]);
  rmSync(scratch.contentRoot, { recursive: true });
  await listed(value);
  await expect
    .poll(() => receipts, SEEN_WITHIN)
    .toEqual([{ kind: 'brain-deleted', brainId: scratch.projectId }]);
  expect(await listed(value)).toEqual([]);
}, 60_000);
