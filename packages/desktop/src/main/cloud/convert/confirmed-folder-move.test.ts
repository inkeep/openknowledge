import { EventEmitter } from 'node:events';
import { mkdir, mkdtempDisposable, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_RELEASE_PATH } from '@inkeep/openknowledge-core/cloud-constants';
import type { CloudConvertStartInput } from '@inkeep/openknowledge-core/desktop-bridge';
import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { localStateRootFor } from '@inkeep/openknowledge-core/server';
import * as daemon from '@inkeep/openknowledge-daemon';
import * as local from '@inkeep/openknowledge-local-brain';
import * as named from '@inkeep/openknowledge-node-sqlite-host/cloud-conversion';
import * as receipt from '@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt';
import * as records from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import { migrations } from '@inkeep/openknowledge-sqlite-storage/db/migrations.generated';
import * as binding from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import type { IpcMainInvokeEvent } from 'electron';
import { expect, onTestFinished, test, vi } from 'vitest';
import { probeCaseInsensitiveTmp } from '../../../../../local-brain/src/case-insensitive-tmp.test-helper.ts';
import type { ConvertHostIncoming } from '../../../shared/convert-host-protocol.ts';
import { setupConvertHost } from '../../../utility/convert-host.ts';
import { createDesktopConvertCoordinator, createFileConversionJournal } from './desktop-convert.ts';
import type { ConvertHostProcess } from './host-client.ts';

const input: CloudConvertStartInput = {
  workspaceId: 'ws-1',
  name: 'Notes',
  alias: 'notes',
  audience: 'team',
  include: { history: true, comments: true, attachments: true, settings: true },
  maxFileBytes: 20 * 1024 * 1024,
};
const event = { sender: { id: 41 } } as IpcMainInvokeEvent;
const cloudId = '22222222-2222-4222-8222-222222222222';
const cloudUrl = `https://cloud.example/brains/${cloudId}`;
const createPath = '/v1/workspaces/ws-1/brains';
const POLL_REPORTING_RESERVE_MS = 2_000;

type PollWithin = (waitingFor: string) => { timeout: number };

function testDeadline(timeoutMs: number): PollWithin {
  const endsAt = Date.now() + timeoutMs;
  return (waitingFor) => {
    const left = endsAt - Date.now();
    const timeout = left - POLL_REPORTING_RESERVE_MS;
    if (timeout <= 0) {
      throw new Error(
        `not started: waiting for ${waitingFor}, the test's ${timeoutMs} ms deadline left ${left} ms, within its ${POLL_REPORTING_RESERVE_MS} ms reporting reserve`,
      );
    }
    return { timeout };
  };
}

function forkInProcess(): ConvertHostProcess {
  const inbound = new EventEmitter();
  const outbound = new EventEmitter();
  setupConvertHost({
    parentPort: {
      on: (name, listener) => inbound.on(name, listener),
      postMessage: (reply) => outbound.emit('message', structuredClone(reply)),
    },
    loadModules: async () => ({ local, named, daemon, receipt, records, binding }),
    nativeBindingRoot: undefined,
    exit: (code) => outbound.emit('exit', code),
  });
  return {
    on: outbound.on.bind(outbound),
    postMessage: (message: ConvertHostIncoming) =>
      inbound.emit('message', { data: structuredClone(message) }),
    kill: () => {
      throw new Error('unexpected forced shutdown');
    },
  };
}

async function openFolder() {
  const scratch = await mkdtempDisposable(join(tmpdir(), 'ok-confirm-folder-'));
  onTestFinished(() => scratch.remove());
  const root = await realpath(scratch.path);
  const folder = join(root, 'notes');
  await mkdir(folder);
  await writeFile(join(folder, 'note.md'), '# Note\n');
  const open = () =>
    local.openLocalBrainRuntime({
      folder,
      projectDir: folder,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (err) => {
        throw err;
      },
    });
  const runtime = await open();
  await runtime.close();
  const brainId = DeviceBrainIdSchema.parse(runtime.project.projectId);
  const holdForDeletion = () =>
    daemon.FolderLock.holdBrainLifecycle({
      projectId: brainId,
      stateDir: localStateRootFor(folder, process.env),
    });
  const canDelete = () => {
    const hold = holdForDeletion();
    if ('heldBy' in hold) return false;
    hold.release();
    return true;
  };
  const canDeleteAtCreate: boolean[] = [];
  const forks = vi.fn(forkInProcess);
  const requests: string[] = [];
  const helpersAtCreate: number[] = [];
  let accountStatus = 200;
  const fetch = vi.spyOn(globalThis, 'fetch');
  onTestFinished(() => fetch.mockRestore());
  fetch.mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    const request = `${init?.method ?? 'GET'} ${path}`;
    requests.push(request);
    if (request === `GET /v1/brains/${cloudId}`)
      return Response.json({
        kind: 'cloud',
        id: cloudId,
        brainId: cloudId,
        workspaceId: input.workspaceId,
        name: input.name,
        alias: input.alias,
        status: 'ready',
        origin: cloudUrl,
      });
    if (request === `GET ${CLOUD_RELEASE_PATH}`)
      return Response.json({ migrationHashes: migrations.map(({ hash }) => hash) });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic');
    if (request === 'GET /v1/me' && accountStatus === 200)
      return Response.json({ id: 'Owner', email: 'owner@example.com' });
    if (request === 'GET /v1/me')
      return Response.json(
        { code: 'UNAUTHORIZED', message: 'Sign in again' },
        { status: accountStatus },
      );
    if (request === 'GET /v1/workspaces')
      return Response.json({
        items: [
          {
            id: input.workspaceId,
            alias: 'team',
            name: 'Team',
            capabilities: workspaceCapabilities(
              workspaceCapabilityInputs({
                workspaceReadOnly: false,
                permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
              }),
            ).capabilities,
          },
        ],
        nextCursor: null,
      });
    if (request === `POST ${createPath}`) {
      helpersAtCreate.push(forks.mock.calls.length);
      canDeleteAtCreate.push(canDelete());
      return Response.json(
        {
          code: 'CONFLICT',
          message: 'Address taken',
          data: { requestId: 'create' },
        },
        { status: 409 },
      );
    }
    throw new Error(`Unexpected request: ${request}`);
  });
  const showRecoveredBrain = vi.fn();
  const makeCoordinator = () =>
    createDesktopConvertCoordinator({
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      frontDoor: {
        apiToken: async () => ({
          kind: 'token',
          token: {
            accessToken: 'synthetic',
            expiresAt: Number.MAX_SAFE_INTEGER,
            clientId: 'desktop',
            issuer: 'https://issuer.example',
          },
        }),
        ensure: vi.fn(),
        accountTokenResult: vi.fn(),
        accountStatus: vi.fn(),
        rejectToken: vi.fn(),
        signOut: vi.fn(),
        resumePendingRevocations: vi.fn(),
        close: vi.fn(),
      },
      cloudOrigin: () => 'https://cloud.example',
      atHome: () => false,
      framesShowing: () => [],
      localWindow: () => ({ projectPath: folder, brainId }),
      readServerLock: () => null,
      boundFolders: () => [],
      otherAppSyncing: () => undefined,
      openCloudBrain: vi.fn(),
      showRecoveredBrain,
      bindingTarget: vi.fn(),
      bindPrepared: vi.fn(),
      closeWindow: vi.fn(),
      openLocalBrain: vi.fn(),
      forgetLocalRecent: vi.fn(),
      userDataDir: root,
      forkHost: forks,
    });
  const coordinator = makeCoordinator();
  async function review() {
    const preview = await coordinator.preview(event, false);
    expect(preview).toMatchObject({
      ok: true,
      blockers: [],
      moves: expect.arrayContaining([{ key: 'documents', count: 1 }]),
      workspaces: [expect.objectContaining({ canCreate: true })],
    });
    forks.mockClear();
    requests.length = 0;
  }
  return {
    folder,
    brainId,
    open,
    showRecoveredBrain,
    journal: createFileConversionJournal(join(root, 'cloud-conversions.json')),
    databaseFile: runtime.project.db.file,
    forks,
    review,
    coordinator,
    makeCoordinator,
    helpersAtCreate,
    holdForDeletion,
    canDelete,
    canDeleteAtCreate,
    requests,
    revokeAccount: () => {
      accountStatus = 401;
    },
  };
}

async function confirmToCreate(rig: Awaited<ReturnType<typeof openFolder>>, within: PollWithin) {
  expect(await rig.coordinator.start(event, input)).toMatchObject({ ok: true });
  await expect
    .poll(() => rig.coordinator.status(event)?.stage, within('the move to stop at create'))
    .toBe('failed');
  const status = rig.coordinator.status(event);
  expect(status).toMatchObject({ stage: 'failed', problem: 'create-conflict' });
  expect(rig.requests).toEqual([`GET ${CLOUD_RELEASE_PATH}`, 'GET /v1/me', `POST ${createPath}`]);
}

test('relaunch after seal finishes the moved marker and offers the cloud brain from the on-disk journal', async () => {
  const rig = await openFolder();
  const { folder, journal, coordinator, showRecoveredBrain } = rig;
  const destination = {
    attemptId: 'interrupted',
    projectUrl: cloudUrl,
    cloudProjectId: cloudId,
  };
  await local.markBrainConverting(folder, { ...destination, localBrainId: rig.brainId });
  journal.upsert({
    ...destination,
    state: 'sealed',
    projectPath: folder,
    project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'notes' },
    projectName: input.name,
    at: 1,
  });

  await coordinator.recover();

  expect(await local.readBrainConversion(folder)).toMatchObject({
    ...destination,
    state: 'converted',
  });
  expect(showRecoveredBrain).toHaveBeenCalledExactlyOnceWith({
    projectUrl: cloudUrl,
    projectName: input.name,
  });
  expect(journal.list()).toMatchObject([
    { ...destination, state: 'converted', move: { owner: { localBrainId: rig.brainId } } },
  ]);
  expect(rig.requests).toEqual([`GET /v1/brains/${cloudId}`]);
});

test('a displaced folder keeps its own release through replacement, restart and its return', async () => {
  const { folder, brainId, open, makeCoordinator, journal } = await openFolder();
  const destination = { attemptId: 'first', projectUrl: cloudUrl, cloudProjectId: cloudId };
  const original = { ...destination, localBrainId: brainId };
  await local.markBrainConverting(folder, original);
  await local.markBrainConverted(folder, original);
  const entry = {
    ...destination,
    state: 'converted',
    projectPath: folder,
    projectName: input.name,
    at: 1,
    project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'notes' },
    move: { owner: { localBrainId: brainId }, local: 'held', upload: 'unknown' },
  } as const;
  journal.upsert(entry);
  const elsewhere = join(folder, '..', 'displaced');
  await rename(folder, elsewhere);
  await mkdir(folder);
  await writeFile(join(folder, 'replacement.md'), '# Replacement');
  expect(await makeCoordinator().release(cloudUrl)).toMatchObject({
    ok: false,
    reason: 'unavailable',
  });
  const second = await open();
  const otherId = second.project.projectId;
  await second.close();
  expect(otherId).not.toBe(brainId);
  const otherCloudId = '33333333-3333-4333-8333-333333333333';
  const other = {
    attemptId: 'second',
    cloudProjectId: otherCloudId,
    projectUrl: `https://cloud.example/brains/${otherCloudId}`,
  };
  const replacement = { ...other, localBrainId: otherId };
  await local.markBrainConverting(folder, replacement);
  await local.markBrainConverted(folder, replacement);
  journal.upsert({ ...entry, ...other, move: { ...entry.move, owner: { localBrainId: otherId } } });
  await makeCoordinator().recover();
  expect(await local.readBrainConversion(folder)).toMatchObject(other);
  expect(journal.list()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...destination, state: 'clearing' }),
      expect.objectContaining({ ...other, state: 'converted' }),
    ]),
  );
  expect(await makeCoordinator().release(other.projectUrl)).toEqual({ ok: true, folder });
  const reopened = await open();
  expect(reopened.project.projectId).toBe(otherId);
  await reopened.close();
  expect(await readFile(join(folder, 'replacement.md'), 'utf8')).toBe('# Replacement');
  await rename(folder, join(folder, '..', 'other'));
  await rename(elsewhere, folder);
  await expect(open()).rejects.toMatchObject({ conversion: destination });
  await makeCoordinator().recover();
  await makeCoordinator().recover();
  expect(journal.list()).toEqual([]);
  const back = await open();
  expect(back.project.projectId).toBe(brainId);
  await back.close();
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Note\n');
});

test('a confirmed folder move reaches create with one conversion helper', async ({ task }) => {
  const within = testDeadline(task.timeout);
  const rig = await openFolder();
  await rig.review();
  await confirmToCreate(rig, within);
  expect(rig.helpersAtCreate).toEqual([1]);
  expect(rig.canDeleteAtCreate).toEqual([false]);
  await expect.poll(rig.canDelete, within('the failed move to release the brain')).toBe(true);
});

test('a deletion already under way blocks a move to Cloud', async () => {
  const rig = await openFolder();
  await rig.review();
  const hold = rig.holdForDeletion();
  if ('heldBy' in hold) throw new Error('The deletion could not reserve the brain.');
  try {
    expect(await rig.coordinator.start(event, input)).toEqual({ ok: false, reason: 'busy' });
    expect(rig.forks).not.toHaveBeenCalled();
    expect(rig.requests).toEqual([]);
  } finally {
    hold.release();
  }
});

test('an account refused after review stops the confirmed move before create', async ({ task }) => {
  const within = testDeadline(task.timeout);
  const rig = await openFolder();
  await rig.review();
  rig.revokeAccount();
  expect(await rig.coordinator.start(event, input)).toMatchObject({ ok: true });
  await expect
    .poll(() => rig.coordinator.status(event), within('the move to stop at sign-in'))
    .toMatchObject({ stage: 'failed', problem: 'sign-in-required' });
  expect(rig.requests).toEqual([`GET ${CLOUD_RELEASE_PATH}`, 'GET /v1/me']);
});

test.skipIf(probeCaseInsensitiveTmp())(
  'a name collision with a file the brain does not hold, introduced after review, waits instead of refusing, so the confirmed move goes on to create',
  async ({ task }) => {
    const within = testDeadline(task.timeout);
    const rig = await openFolder();
    await rig.review();
    await writeFile(join(rig.folder, 'NOTE.md'), '# Collision\n');
    await confirmToCreate(rig, within);
  },
);

test('a failed folder read at confirmation releases the helper and creates nothing', async ({
  task,
}) => {
  const within = testDeadline(task.timeout);
  const rig = await openFolder();
  await rig.review();
  const db = openNodeSqliteDb(rig.databaseFile, { fileMustExist: true });
  try {
    const { rows } = await db.query<{ total_bytes: number }>('SELECT total_bytes FROM doc_updates');
    const [page] = rows;
    if (rows.length !== 1 || !page) throw new Error('Expected one imported page update');
    const unreadableUpdate = new Uint8Array(page.total_bytes).fill(0xff);
    await db.query('UPDATE doc_updates SET bytes0 = ?', [unreadableUpdate]);
  } finally {
    db.close();
  }
  const exited = vi.fn();
  rig.forks.mockImplementationOnce(() => {
    const helper = forkInProcess();
    helper.on('exit', exited);
    return helper;
  });
  expect(await rig.coordinator.start(event, input)).toMatchObject({
    ok: false,
    reason: 'blocked',
  });
  expect(rig.requests).not.toContain(`POST ${createPath}`);
  expect(rig.canDelete()).toBe(true);
  await expect.poll(() => exited.mock.calls, within('the helper to exit')).toEqual([[0]]);
});
