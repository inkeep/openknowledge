import { randomUUID } from 'node:crypto';
import { type HocuspocusProvider, MessageType } from '@hocuspocus/provider';
import { LIFECYCLE_ROOT, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { createMemoryHistory } from '@tanstack/react-router';
import { forceCloseDatabase } from 'fake-indexeddb';
import {
  createEncoder,
  toUint8Array,
  writeVarInt,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import type { ShellRouter } from '../cloud-web/router';
import type { StoredDatabaseName } from '../lib/browser-storage/indexed-db';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import {
  type FakeCollabSocket,
  fakeCollabSockets,
  SYNC_FRAME,
} from '../lib/fake-collab-socket.test-helper';
import { readCopyRows } from './another-tab-copy.test-helper';
import {
  clientPersistenceDbName,
  closingWritesSettled,
  type PeekStoredLineageEpochArgs,
  peekStoredLineageEpoch,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { currentRecoveryFailure, editsBeingKeptSettled } from './recovery-failure';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

const COLLAB_URL = 'ws://localhost:1/collab';
const STORAGE_NAMESPACE = 'https://cloud.example.com/projects/project-b';
const ACCOUNT_ID = 'account-a';

const poolReleases: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const release of poolReleases.splice(0).reverse()) await release();
});

function serverSyncFrame(
  documentAddress: string,
  kind: typeof messageYjsSyncStep1 | typeof messageYjsSyncStep2 | typeof messageYjsUpdate,
  payload: Uint8Array,
): Uint8Array {
  const encoder = createEncoder();
  writeVarString(encoder, documentAddress);
  writeVarUint(encoder, MessageType.Sync);
  writeVarUint(encoder, kind);
  writeVarUint8Array(encoder, payload);
  return toUint8Array(encoder);
}

function serverAcknowledgement(documentAddress: string): Uint8Array {
  const encoder = createEncoder();
  writeVarString(encoder, documentAddress);
  writeVarUint(encoder, MessageType.SyncStatus);
  writeVarInt(encoder, 1);
  return toUint8Array(encoder);
}

function localCopyName(documentPath: string): StoredDatabaseName | undefined {
  return clientPersistenceDbName({
    storageScope: cloudBrainScope(ACCOUNT_ID),
    branch: UNKNOWN_BRANCH_SENTINEL,
    documentPath,
  });
}

function failLocalCopyOpens(failing: string | undefined): void {
  const realOpen = indexedDB.open.bind(indexedDB);
  const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    if (name !== failing) return realOpen(name, version);
    const request = {
      error: new DOMException(
        'Internal error opening backing store for indexedDB.open.',
        'UnknownError',
      ),
      onerror: null as ((event: { target: unknown }) => void) | null,
      onsuccess: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => request.onerror?.({ target: request }));
    return request as unknown as IDBOpenDBRequest;
  });
  onTestFinished(() => openSpy.mockRestore());
}

function captureLocalCopyConnections(documentPath: string): readonly IDBDatabase[] {
  const captured = localCopyName(documentPath);
  const realOpen = indexedDB.open.bind(indexedDB);
  const connections: IDBDatabase[] = [];
  const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    const request = realOpen(name, version);
    if (name === captured)
      request.addEventListener('success', () => connections.push(request.result));
    return request;
  });
  onTestFinished(() => openSpy.mockRestore());
  return connections;
}

function holdNextLocalCopyOpen(documentPath: string): { held: () => boolean; release: () => void } {
  const name = localCopyName(documentPath);
  const realOpen = indexedDB.open.bind(indexedDB);
  const released = Promise.withResolvers<void>();
  let held = false;
  const openSpy = vi.spyOn(indexedDB, 'open').mockImplementation((opened, version) => {
    const real = realOpen(opened, version);
    if (held || opened !== name) return real;
    held = true;
    const late = {
      result: undefined as IDBDatabase | undefined,
      onsuccess: null as (() => void) | null,
    };
    real.addEventListener('success', () => {
      void released.promise.then(() => {
        late.result = real.result;
        late.onsuccess?.();
      });
    });
    return late as unknown as IDBOpenDBRequest;
  });
  onTestFinished(() => {
    released.resolve();
    openSpy.mockRestore();
  });
  return { held: () => held, release: released.resolve };
}

const TURNS_A_DELETE_GETS_TO_READ_THE_COPY = 50;

async function turnsOfTheEventLoop(turns: number): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
}

function watchRelease(provider: HocuspocusProvider): () => boolean {
  let released = false;
  provider.on('destroy', () => {
    released = true;
  });
  return () => released;
}

const SCENARIO_BUDGET_MS = 25_000;

function scenarioDeadline(): number {
  return Date.now() + SCENARIO_BUDGET_MS;
}

function within(deadline: number): { timeout: number } {
  return { timeout: Math.max(deadline - Date.now(), 1) };
}

async function openCloudPageInFirstSync(deadline = scenarioDeadline()) {
  const transport = fakeCollabSockets();
  const session = new CollaborationSession(COLLAB_URL, new CollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: transport.Socket },
  });
  const lookups: PeekStoredLineageEpochArgs[] = [];
  const lookupsInFlight: Promise<string | null>[] = [];
  const storedCopyLookup = Promise.withResolvers<void>();
  const pool = new ProviderPool(3, COLLAB_URL, {
    storageNamespace: STORAGE_NAMESPACE,
    accountId: ACCOUNT_ID,
    session,
    peekStoredLineageEpoch: (args) => {
      lookups.push(args);
      const lookup = storedCopyLookup.promise.then(() => peekStoredLineageEpoch(args));
      lookupsInFlight.push(lookup);
      return lookup;
    },
  });
  poolReleases.push(async () => {
    storedCopyLookup.resolve();
    await Promise.allSettled(lookupsInFlight);
    pool.dispose();
    session.dispose();
    await editsBeingKeptSettled();
  });
  pool.setExpectedServerInstanceId('server-one');

  const path = `never-opened-${randomUUID()}.md`;
  const entry = pool.open(path);
  if (entry?.kind !== 'active') throw new Error('Expected an active page');
  pool.setActive(path);
  await expect.poll(() => transport.sockets.length, within(deadline)).toBeGreaterThan(0);
  transport.latest().open();
  await expect.poll(() => transport.latest().sentKinds(), within(deadline)).toContain(SYNC_FRAME);
  await expect
    .poll(() => lookups.map((lookup) => lookup.documentPath), within(deadline))
    .toEqual([path]);

  return {
    pool,
    entry,
    socket: transport.latest(),
    releaseStoredCopyLookup: () => storedCopyLookup.resolve(),
  };
}

test('a Cloud page whose first sync and stored-copy lookup are both pending can be left when nothing was typed', async () => {
  const { pool, entry } = await openCloudPageInFirstSync();

  expect(entry.provider.unsyncedChanges, 'the first sync has started').toBe(1);
  expect(entry.hasSynced, 'the server has not answered').toBe(false);
  expect(entry.persistence, 'the local copy is not attached yet').toBeNull();
  expect(entry.provider.document.getText('source').toString()).toBe('');

  await expect(
    pool.prepareForNavigation(),
    'nothing was changed on this page, so leaving it saves nothing',
  ).resolves.toBeUndefined();
});

test('a Cloud page whose first sync and stored-copy lookup are both pending still refuses to be left after typing', async () => {
  const { pool, entry } = await openCloudPageInFirstSync();
  entry.provider.document.getText('source').insert(0, 'typed before the server answered');

  expect(entry.hasSynced, 'the server has not answered').toBe(false);
  expect(entry.persistence, 'the local copy is not attached yet').toBeNull();

  await expect(pool.prepareForNavigation()).rejects.toThrow(
    'Pending edits do not have local persistence',
  );
  expect(entry.provider.document.getText('source').toString()).toBe(
    'typed before the server answered',
  );
});

test('a Cloud page whose first sync reply arrived but is not yet acknowledged can be left when nothing was typed', async () => {
  const { pool, entry, socket } = await openCloudPageInFirstSync();
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  const address = entry.provider.effectiveName;
  const syncFramesBeforeReply = socket.sentKinds().filter((kind) => kind === SYNC_FRAME).length;

  socket.receive(serverSyncFrame(address, messageYjsSyncStep2, Y.encodeStateAsUpdate(server)));
  socket.receive(serverSyncFrame(address, messageYjsSyncStep1, Y.encodeStateVector(server)));

  await expect
    .poll(() => entry.hasSynced, { message: 'the server sent its first sync reply' })
    .toBe(true);
  expect(
    socket.sentKinds().filter((kind) => kind === SYNC_FRAME).length,
    'the page answered the server with its own state',
  ).toBeGreaterThan(syncFramesBeforeReply);
  expect(entry.provider.unsyncedChanges, 'the server has not acknowledged that answer').toBe(1);
  expect(entry.persistence, 'the local copy is not attached yet').toBeNull();
  expect(entry.provider.document.getText('source').toString()).toBe('');

  await expect(
    pool.prepareForNavigation(),
    'nothing was changed on this page, so leaving it saves nothing',
  ).resolves.toBeUndefined();
});

test('a Cloud page left while the server has not acknowledged its first sync keeps no recovery copy of the text the server holds', async () => {
  const { pool, entry, socket } = await openCloudPageInFirstSync();
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  server.getText('source').insert(0, 'written on another device');
  const address = entry.provider.effectiveName;

  socket.receive(serverSyncFrame(address, messageYjsSyncStep2, Y.encodeStateAsUpdate(server)));
  socket.receive(serverSyncFrame(address, messageYjsSyncStep1, Y.encodeStateVector(server)));

  await expect
    .poll(() => entry.hasSynced, { message: 'the server sent its first sync reply' })
    .toBe(true);
  expect(entry.provider.unsyncedChanges, 'the server has not acknowledged the reply').toBe(1);
  expect(entry.persistence, 'the local copy is not attached yet').toBeNull();
  expect(entry.provider.document.getText('source').toString()).toBe('written on another device');
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  const kept = await readRecoveredEdits({
    namespace: STORAGE_NAMESPACE,
    accountId: ACCOUNT_ID,
    storageScope: cloudBrainScope(ACCOUNT_ID),
  });
  expect(kept.filter((edit) => edit.documentPath === entry.documentPath)).toEqual([]);
});

test('a Cloud page left while the server has not acknowledged its first sync still keeps text typed after the departure check', async () => {
  const { pool, entry, socket } = await openCloudPageInFirstSync();
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  server.getText('source').insert(0, 'written on another device');
  const address = entry.provider.effectiveName;

  socket.receive(serverSyncFrame(address, messageYjsSyncStep2, Y.encodeStateAsUpdate(server)));
  socket.receive(serverSyncFrame(address, messageYjsSyncStep1, Y.encodeStateVector(server)));
  await expect
    .poll(() => entry.hasSynced, { message: 'the server sent its first sync reply' })
    .toBe(true);
  expect(entry.persistence, 'the local copy is not attached yet').toBeNull();
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  entry.provider.document.getText('source').insert(0, 'typed while leaving ');
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  const kept = await readRecoveredEdits({
    namespace: STORAGE_NAMESPACE,
    accountId: ACCOUNT_ID,
    storageScope: cloudBrainScope(ACCOUNT_ID),
  });
  expect(
    kept.filter((edit) => edit.documentPath === entry.documentPath).map((edit) => edit.markdown),
  ).toEqual(['typed while leaving written on another device']);
});

test('a Cloud page whose local copy cannot open can be left during its first sync when nothing was typed', async () => {
  const { pool, entry, releaseStoredCopyLookup } = await openCloudPageInFirstSync();
  failLocalCopyOpens(localCopyName(entry.documentPath));
  releaseStoredCopyLookup();

  await expect
    .poll(() => entry.persistence, { message: 'the local copy was attached' })
    .not.toBeNull();
  await expect(
    entry.persistence?.whenSynced,
    'the local copy could not open',
  ).rejects.toMatchObject({
    message: expect.stringContaining('Internal error opening backing store'),
  });
  expect(entry.provider.unsyncedChanges, 'the first sync has started').toBe(1);
  expect(entry.hasSynced, 'the server has not answered').toBe(false);
  expect(entry.provider.document.getText('source').toString()).toBe('');

  await expect(
    pool.prepareForNavigation(),
    'nothing was changed on this page, so leaving it saves nothing',
  ).resolves.toBeUndefined();
});

async function openCloudPageWhoseLocalCopyTheBrowserClosed() {
  const { pool, entry, socket, releaseStoredCopyLookup } = await openCloudPageInFirstSync();
  const connections = captureLocalCopyConnections(entry.documentPath);
  releaseStoredCopyLookup();
  await expect
    .poll(() => entry.persistence, { message: 'the local copy was attached' })
    .not.toBeNull();
  await expect(entry.persistence?.whenSynced).resolves.toBe('loaded');
  expect(connections, 'the local copy opened one connection').toHaveLength(1);

  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  server.getText('source').insert(0, 'written on another device');
  const address = entry.provider.effectiveName;
  socket.receive(serverSyncFrame(address, messageYjsSyncStep2, Y.encodeStateAsUpdate(server)));
  socket.receive(serverSyncFrame(address, messageYjsSyncStep1, Y.encodeStateVector(server)));
  await expect
    .poll(() => entry.hasSynced, { message: 'the server sent its first sync reply' })
    .toBe(true);

  await Promise.all(
    connections.map((connection) => {
      const closed = new Promise<void>((resolve) =>
        connection.addEventListener('close', () => resolve(), { once: true }),
      );
      // @ts-expect-error fake-indexeddb 6.2.5 types the parameter as the IDBDatabase constructor, not a connection
      forceCloseDatabase(connection);
      return closed;
    }),
  );
  return { pool, entry };
}

async function openCloudPageWhoseLocalCopyCannotOpen() {
  const { pool, entry, releaseStoredCopyLookup } = await openCloudPageInFirstSync();
  failLocalCopyOpens(localCopyName(entry.documentPath));
  releaseStoredCopyLookup();
  await expect
    .poll(() => entry.persistence, { message: 'the local copy was attached' })
    .not.toBeNull();
  await expect(
    entry.persistence?.whenSynced,
    'the local copy could not open',
  ).rejects.toMatchObject({
    message: expect.stringContaining('Internal error opening backing store'),
  });
  return { pool, entry };
}

async function storedText(documentPath: string): Promise<string> {
  const name = localCopyName(documentPath);
  if (name === undefined) throw new Error('expected a local copy name');
  const stored = new Y.Doc();
  try {
    for (const row of await readCopyRows(name)) Y.applyUpdate(stored, row);
    return stored.getText('source').toString();
  } finally {
    stored.destroy();
  }
}

async function recoveredEditsOf(documentPath: string): Promise<readonly string[]> {
  const kept = await readRecoveredEdits({
    namespace: STORAGE_NAMESPACE,
    accountId: ACCOUNT_ID,
    storageScope: cloudBrainScope(ACCOUNT_ID),
  });
  return kept.filter((edit) => edit.documentPath === documentPath).map((edit) => edit.markdown);
}

test('a Cloud page whose local copy the browser closed can be left before the server acknowledges its first sync when nothing was typed', async () => {
  const { pool, entry } = await openCloudPageWhoseLocalCopyTheBrowserClosed();
  expect(entry.provider.unsyncedChanges, 'the server has not acknowledged the reply').toBe(1);
  expect(entry.provider.document.getText('source').toString()).toBe('written on another device');

  await expect(
    pool.prepareForNavigation(),
    'nothing was changed on this page, so leaving it saves nothing',
  ).resolves.toBeUndefined();
});

test('a Cloud page whose local copy the browser closed closes without a recovery failure after it was left untouched during its first sync', async () => {
  const { pool, entry } = await openCloudPageWhoseLocalCopyTheBrowserClosed();
  expect(entry.provider.unsyncedChanges, 'the server has not acknowledged the reply').toBe(1);
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure(), 'closing the page asks nothing of the person').toBeNull();
  expect(await recoveredEditsOf(entry.documentPath)).toEqual([]);
});

test('a Cloud page whose local copy the browser closed keeps text typed after the departure check during its first sync', async () => {
  const { pool, entry } = await openCloudPageWhoseLocalCopyTheBrowserClosed();
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  entry.provider.document.getText('source').insert(0, 'typed while leaving ');
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure()).toBeNull();
  expect(await recoveredEditsOf(entry.documentPath)).toEqual([
    'typed while leaving written on another device',
  ]);
});

test('a Cloud page whose local copy cannot open closes without a recovery failure after it was left untouched during its first sync', async () => {
  const { pool, entry } = await openCloudPageWhoseLocalCopyCannotOpen();
  expect(entry.provider.unsyncedChanges, 'the first sync has started').toBe(1);
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure(), 'closing the page asks nothing of the person').toBeNull();
  expect(await recoveredEditsOf(entry.documentPath)).toEqual([]);
});

test('a Cloud page whose local copy cannot open keeps text typed after the departure check during its first sync', async () => {
  const { pool, entry } = await openCloudPageWhoseLocalCopyCannotOpen();
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  entry.provider.document.getText('source').insert(0, 'typed while leaving');
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure()).toBeNull();
  expect(await recoveredEditsOf(entry.documentPath)).toEqual(['typed while leaving']);
});

test('a Cloud page left before its local copy attached saves text typed after the local copy attached to that copy when its tab closes', async () => {
  const { pool, entry, releaseStoredCopyLookup } = await openCloudPageInFirstSync();
  expect(entry.persistence, 'the local copy is not attached yet').toBeNull();

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  releaseStoredCopyLookup();
  await expect
    .poll(() => entry.persistence, { message: 'the local copy was attached' })
    .not.toBeNull();
  await expect(entry.persistence?.whenSynced).resolves.toBe('loaded');

  entry.provider.document.getText('source').insert(0, 'typed after the local copy attached');
  const released = watchRelease(entry.provider);
  pool.close(entry.documentPath);
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure()).toBeNull();
  expect(await recoveredEditsOf(entry.documentPath)).toEqual([]);
  expect(await storedText(entry.documentPath)).toBe('typed after the local copy attached');
});

async function openDevicePageInFirstSync() {
  const transport = fakeCollabSockets();
  const session = new CollaborationSession(COLLAB_URL, new CollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: transport.Socket },
  });
  const brainId = randomUUID();
  const storageScope = localBrainScope(brainId);
  const lookups: PeekStoredLineageEpochArgs[] = [];
  const lookupsInFlight: Promise<string | null>[] = [];
  const storedCopyLookup = Promise.withResolvers<void>();
  const pool = new ProviderPool(3, COLLAB_URL, {
    storageScope,
    session,
    peekStoredLineageEpoch: (args) => {
      lookups.push(args);
      const lookup = storedCopyLookup.promise.then(() => peekStoredLineageEpoch(args));
      lookupsInFlight.push(lookup);
      return lookup;
    },
  });
  poolReleases.push(async () => {
    storedCopyLookup.resolve();
    await Promise.allSettled(lookupsInFlight);
    pool.dispose();
    session.dispose();
    await editsBeingKeptSettled();
  });
  pool.setExpectedServerInstanceId('server-one');

  const path = `never-opened-${randomUUID()}.md`;
  const entry = pool.open(path);
  if (entry?.kind !== 'active') throw new Error('Expected an active page');
  pool.setActive(path);
  await expect.poll(() => transport.sockets.length).toBeGreaterThan(0);
  transport.latest().open();
  await expect.poll(() => transport.latest().sentKinds()).toContain(SYNC_FRAME);
  await expect.poll(() => lookups.map((lookup) => lookup.documentPath)).toEqual([path]);
  const copyName = clientPersistenceDbName(lookups[0]);
  if (copyName === undefined) throw new Error('expected a local copy name');

  return {
    pool,
    entry,
    brainId,
    copyName,
    recoveredEdits: async () =>
      (await readRecoveredEdits({ namespace: null, storageScope }))
        .filter((edit) => edit.documentPath === path)
        .map((edit) => edit.markdown),
    releaseStoredCopyLookup: () => storedCopyLookup.resolve(),
  };
}

async function openDevicePageWhoseLocalCopyCannotOpen() {
  const page = await openDevicePageInFirstSync();
  failLocalCopyOpens(page.copyName);
  page.releaseStoredCopyLookup();
  await expect
    .poll(() => page.entry.persistence, { message: 'the local copy was attached' })
    .not.toBeNull();
  await expect(
    page.entry.persistence?.whenSynced,
    'the local copy could not open',
  ).rejects.toMatchObject({
    message: expect.stringContaining('Internal error opening backing store'),
  });
  expect(page.entry.provider.unsyncedChanges, 'the first sync has started').toBe(1);
  expect(page.entry.hasSynced, 'the server has not answered').toBe(false);
  return page;
}

test('a page on this computer whose local copy cannot open can be left during its first sync when nothing was typed', async () => {
  const { pool, entry } = await openDevicePageWhoseLocalCopyCannotOpen();
  expect(entry.provider.document.getText('source').toString()).toBe('');

  await expect(
    pool.prepareForNavigation(),
    'nothing was changed on this page, so leaving it saves nothing',
  ).resolves.toBeUndefined();
});

test('a page on this computer whose local copy cannot open closes without a recovery failure after it was left untouched during its first sync', async () => {
  const { pool, entry, recoveredEdits } = await openDevicePageWhoseLocalCopyCannotOpen();
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure(), 'closing the page asks nothing of the person').toBeNull();
  expect(await recoveredEdits()).toEqual([]);
});

test('a page on this computer whose local copy cannot open keeps text typed after the departure check during its first sync', async () => {
  const { pool, entry, recoveredEdits } = await openDevicePageWhoseLocalCopyCannotOpen();
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  entry.provider.document.getText('source').insert(0, 'typed while leaving');
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure()).toBeNull();
  expect(await recoveredEdits()).toEqual(['typed while leaving']);
});

async function goToThisComputerHomeFrom(
  page: Awaited<ReturnType<typeof openDevicePageInFirstSync>>,
  whileLeaving: () => void,
) {
  const { goToThisComputerHome } = await import(
    '../cloud-web/desktop-window/local-brain-navigation'
  );
  const { resetBrainSwitchForTests } = await import('../cloud-web/brain-switch');
  const { getBrainScope, switchBrainScope } = await import('../lib/brain-scope');
  const { registerBrainSessionRecovery } = await import('../lib/brain-session-ended');
  const brainPath = `/this-device/brn_${page.brainId}`;
  const location = { pathname: brainPath };
  const previous = getBrainScope();
  onTestFinished(() => {
    resetBrainSwitchForTests();
    switchBrainScope(previous);
    vi.unstubAllGlobals();
  });
  vi.stubGlobal(
    'window',
    Object.assign(Object.create(globalThis), {
      location: new URL(brainPath, 'http://localhost'),
      okDesktop: { platform: 'darwin' },
    }),
  );
  switchBrainScope({ brainPath });
  onTestFinished(
    registerBrainSessionRecovery({
      save: (unsent, homeDeparture) =>
        unsent === 'refused'
          ? page.pool.keepRefusedEdits()
          : page.pool.prepareForNavigation(homeDeparture),
      resume: () => page.pool.resumeAccountSession(),
    }),
  );
  const router = {
    history: createMemoryHistory({ initialEntries: [brainPath] }),
    state: { location },
    navigate: async ({ to }) => {
      expect(to).toBe('/this-device/');
      whileLeaving();
      location.pathname = '/this-device/';
      page.pool.session.dispose();
      page.pool.dispose();
    },
  } satisfies {
    history: ShellRouter['history'];
    state: { location: typeof location };
    navigate: ShellRouter['navigate'];
  };
  await goToThisComputerHome(router as ShellRouter);
  return location;
}

test('a page on this computer whose local copy cannot open keeps text typed after Home let it go during its first sync', async () => {
  const page = await openDevicePageWhoseLocalCopyCannotOpen();
  const released = watchRelease(page.entry.provider);

  const location = await goToThisComputerHomeFrom(page, () =>
    page.entry.provider.document.getText('source').insert(0, 'typed while leaving'),
  );
  await editsBeingKeptSettled();

  expect(location.pathname, 'Home was reached').toBe('/this-device/');
  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure()).toBeNull();
  expect(await page.recoveredEdits()).toEqual(['typed while leaving']);
});

test('a Cloud page whose local copy the browser closed does not close silently when its text was deleted after the departure check during its first sync', async () => {
  const { pool, entry } = await openCloudPageWhoseLocalCopyTheBrowserClosed();
  const source = entry.provider.document.getText('source');
  const released = watchRelease(entry.provider);

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  source.delete(0, source.length);
  pool.dispose();
  await editsBeingKeptSettled();

  expect(await recoveredEditsOf(entry.documentPath)).toEqual([]);
  expect(
    currentRecoveryFailure(),
    'the deletion could be kept neither in the local copy nor as a recovered edit',
  ).not.toBeNull();
  expect(released(), 'the page stays open until the retry keeps its text').toBe(false);

  source.insert(0, 'retyped before retrying');
  currentRecoveryFailure()?.keepAgain?.();
  await expect.poll(() => currentRecoveryFailure()).toBeNull();
  expect(released(), 'the page was closed').toBe(true);
  expect(await recoveredEditsOf(entry.documentPath)).toEqual(['retyped before retrying']);
});

test('a Cloud page whose local copy could not open saves text typed after the departure check to that copy once the copy can be written', async () => {
  const { pool, entry } = await openCloudPageWhoseLocalCopyCannotOpen();

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  vi.mocked(indexedDB.open).mockRestore();
  entry.provider.document.getText('source').insert(0, 'typed while leaving');
  const released = watchRelease(entry.provider);
  pool.close(entry.documentPath);
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure()).toBeNull();
  expect(await recoveredEditsOf(entry.documentPath)).toEqual([]);
  expect(await storedText(entry.documentPath)).toBe('typed while leaving');
});

test('a Cloud page left before its local copy attached closes without a recovery failure when the copy that attached cannot open and nothing was typed', async () => {
  const { pool, entry, releaseStoredCopyLookup } = await openCloudPageInFirstSync();
  expect(entry.persistence, 'the local copy is not attached yet').toBeNull();

  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  failLocalCopyOpens(localCopyName(entry.documentPath));
  releaseStoredCopyLookup();
  await expect
    .poll(() => entry.persistence, { message: 'the local copy was attached' })
    .not.toBeNull();
  await expect(
    entry.persistence?.whenSynced,
    'the local copy could not open',
  ).rejects.toMatchObject({
    message: expect.stringContaining('Internal error opening backing store'),
  });
  expect(entry.provider.document.getText('source').toString()).toBe('');
  const released = watchRelease(entry.provider);
  pool.dispose();
  await editsBeingKeptSettled();

  expect(released(), 'the page was closed').toBe(true);
  expect(currentRecoveryFailure(), 'closing the page asks nothing of the person').toBeNull();
  expect(await recoveredEditsOf(entry.documentPath)).toEqual([]);
});

function serverPageWithText(text: string): Y.Doc {
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  server.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, 'lineage-one');
  server.getText('source').insert(0, text);
  return server;
}

function answerFirstSync(socket: FakeCollabSocket, address: string, server: Y.Doc): void {
  socket.receive(serverSyncFrame(address, messageYjsSyncStep2, Y.encodeStateAsUpdate(server)));
  socket.receive(serverSyncFrame(address, messageYjsSyncStep1, Y.encodeStateVector(server)));
  socket.receive(serverAcknowledgement(address));
}

async function openStoredCloudPage() {
  const deadline = scenarioDeadline();
  const { pool, entry, socket, releaseStoredCopyLookup } = await openCloudPageInFirstSync(deadline);
  releaseStoredCopyLookup();
  const server = serverPageWithText('saved text');
  const address = entry.provider.effectiveName;
  answerFirstSync(socket, address, server);
  await expect
    .poll(() => entry.serverCopyStored, {
      message: 'the page is stored on this device',
      ...within(deadline),
    })
    .toBe(true);
  expect(entry.provider.unsyncedChanges, 'the server acknowledged the first sync').toBe(0);
  return {
    pool,
    entry,
    changeElsewhere: (text: string) => {
      const before = Y.encodeStateVector(server);
      server.getText('source').insert(0, text);
      const change = Y.encodeStateAsUpdate(server, before);
      socket.receive(serverSyncFrame(address, messageYjsUpdate, change));
    },
  };
}

async function textOfferedBack(documentPath: string): Promise<string[]> {
  const offered = await readRecoveredEdits({
    namespace: STORAGE_NAMESPACE,
    accountId: ACCOUNT_ID,
    storageScope: cloudBrainScope(ACCOUNT_ID),
  });
  return offered.filter((edit) => edit.documentPath === documentPath).map((edit) => edit.markdown);
}

test('a delete reads the stored copy of a closed Cloud page within the turns the held cases give it', async () => {
  const { pool, entry } = await openStoredCloudPage();
  const { documentPath } = entry;
  const copy = localCopyName(documentPath);
  if (copy === undefined) throw new Error('expected a stored copy');
  pool.close(documentPath);
  await closingWritesSettled(copy);
  const reads = captureLocalCopyConnections(documentPath);

  const deleted = pool.closeAndClearPersistence(documentPath, false, 'document-deleted');
  await turnsOfTheEventLoop(TURNS_A_DELETE_GETS_TO_READ_THE_COPY);

  expect(reads.length).toBeGreaterThan(0);
  await deleted;
});

test('deleting a Cloud page while its closed tab is still being stored offers nothing back when nothing was typed', async () => {
  const { pool, entry, changeElsewhere } = await openStoredCloudPage();
  const { documentPath } = entry;
  const closingWrite = holdNextLocalCopyOpen(documentPath);
  changeElsewhere('changed elsewhere ');
  pool.close(documentPath);
  expect(closingWrite.held(), 'the closing write has started').toBe(true);

  const deleted = pool.closeAndClearPersistence(documentPath, false, 'document-deleted');
  await turnsOfTheEventLoop(TURNS_A_DELETE_GETS_TO_READ_THE_COPY);
  closingWrite.release();
  await deleted;

  expect(await textOfferedBack(documentPath)).toEqual([]);
});

test('deleting a Cloud page while its closed tab is still being stored offers back typing the server never got', async () => {
  const deadline = scenarioDeadline();
  const { pool, entry, socket, releaseStoredCopyLookup } = await openCloudPageInFirstSync(deadline);
  const { documentPath, provider } = entry;
  releaseStoredCopyLookup();
  await expect
    .poll(() => entry.persistence, {
      message: 'the local copy was attached',
      ...within(deadline),
    })
    .not.toBeNull();
  await entry.persistence?.whenSynced;
  const server = serverPageWithText('saved text');
  const closingWrite = holdNextLocalCopyOpen(documentPath);
  answerFirstSync(socket, provider.effectiveName, server);
  expect(entry.hasSynced, 'the server answered the first sync').toBe(true);
  expect(entry.serverCopyStored, 'the page is not stored yet').toBeUndefined();
  provider.document.getText('source').insert(0, 'typed here ');
  pool.close(documentPath);
  expect(closingWrite.held(), 'the closing write has started').toBe(true);

  const deleted = pool.closeAndClearPersistence(documentPath, false, 'document-deleted');
  await turnsOfTheEventLoop(TURNS_A_DELETE_GETS_TO_READ_THE_COPY);
  closingWrite.release();
  await deleted;

  expect(await textOfferedBack(documentPath)).toEqual(['typed here saved text']);
});

test('deleting a Cloud page right after its tab closed still offers back typing the server never got', async () => {
  const { pool, entry, changeElsewhere } = await openStoredCloudPage();
  const { documentPath, provider } = entry;
  changeElsewhere('changed elsewhere ');
  provider.document.getText('source').insert(0, 'typed here ');
  pool.close(documentPath);

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  expect(await textOfferedBack(documentPath)).toEqual(['typed here changed elsewhere saved text']);
});
