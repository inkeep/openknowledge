import type { HocuspocusProvider } from '@hocuspocus/provider';
import { evictStaleEntries } from '@inkeep/openknowledge-core';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import { UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { pendingDocumentsRecord, savedMarkersRecord } from './pending-document-sync';
import { ProviderPool, TAB_REPLAY_ORIGIN } from './provider-pool.test-helper';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

const eventually = <Value>(check: () => Value) => vi.waitFor(check, { timeout: 10_000 });
const ACCOUNT = 'account-a';
let brains = 0;
let cloud = cloudBrainScope(ACCOUNT);
let pool: ProviderPool;

beforeEach(() => {
  brains += 1;
  cloud = cloudBrainScope(ACCOUNT, `3f2504e0-4f89-41d3-9a0c-${String(brains).padStart(12, '0')}`);
  vi.stubGlobal('WebSocket', fakeCollabSockets().Socket);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});

afterEach(() => {
  pool.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openPool({ onCloud = true, maxSize = 4 } = {}) {
  pool = new ProviderPool(maxSize, 'ws://127.0.0.1:1/collab', {
    storageNamespace: 'brain',
    ...(onCloud
      ? { accountId: ACCOUNT, storageScope: cloud }
      : { storageScope: localBrainScope() }),
  });
  pool.setExpectedServerInstanceId('server-one');
  return pool;
}

async function open(documentPath: string, page = serverPage('')) {
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an open page');
  receivePageFromServer(entry.provider, page);
  await eventually(() => {
    expect(entry.persistence?.synced).toBe(true);
    expect(pool.hasPendingReplay()).toBe(false);
  });
  return entry;
}

function type(entry: Awaited<ReturnType<typeof open>>, text = 'typed') {
  entry.provider.document.getText('source').insert(0, text);
}

function changeWithoutWords({ document }: HocuspocusProvider) {
  document.getMap('agent-flash').set('agent', { type: 'insert', timestamp: Date.now() });
}

function written(scope: ScopedStorageScope, waiting: Record<string, string>) {
  pendingDocumentsRecord(scope, UNKNOWN_BRANCH_SENTINEL)?.write(JSON.stringify(waiting));
}

function changedElsewhere(document: Y.Doc) {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(document));
  copy.getText('source').insert(0, 'changed elsewhere');
  return Y.encodeStateAsUpdate(copy, Y.encodeStateVector(document));
}

const DAY = 86_400_000;

test.each<{ change: string; waits: boolean; make: (document: Y.Doc) => void }>([
  {
    change: 'words typed here',
    waits: true,
    make: (document) => document.getText('source').insert(0, 'typed'),
  },
  {
    change: 'words this window brings back after a restart',
    waits: true,
    make: (document) => Y.applyUpdate(document, changedElsewhere(document), TAB_REPLAY_ORIGIN),
  },
  {
    change: 'words loaded from this device or another person',
    waits: false,
    make: (document) => Y.applyUpdate(document, changedElsewhere(document), 'elsewhere'),
  },
  {
    change: 'an agent’s highlight that ran out',
    waits: false,
    make: (document) => evictStaleEntries(document.getMap('agent-flash')),
  },
])('$change: the page is listed as waiting to be sent: $waits', async ({ waits, make }) => {
  openPool();
  const page = serverPage('');
  page.getMap('agent-flash').set('agent', { type: 'insert', timestamp: Date.now() - DAY });
  const { document } = (await open('notes', page)).provider;
  const changed = vi.fn();
  document.on('update', changed);

  make(document);

  expect(changed).toHaveBeenCalledOnce();
  expect(pool.documentPathsWithPendingEdits()).toEqual(waits ? ['notes'] : []);
});

test('a page under the pointer is loaded without a connection, gets one when it is opened, and loses it when it is left', () => {
  openPool();
  const page = pool.prewarm('notes', true);
  expect(page?.provider.isAttached).toBe(false);
  expect(pool.editorEntries.has('notes')).toBe(false);

  expect(pool.open('notes')).toBe(page);
  expect(page?.provider.isAttached).toBe(true);
  expect(pool.editorEntries.has('notes')).toBe(true);

  pool.setActivityPaths(new Set());
  expect(page?.provider.isAttached).toBe(false);

  pool.setActive('notes');
  expect(page?.provider.isAttached).toBe(true);
  pool.clearActive();
  expect(page?.provider.isAttached).toBe(false);
});

test.each([
  { when: 'while it is connected', refuse: () => {} },
  {
    when: 'while it waits to connect again',
    refuse: (provider: HocuspocusProvider) =>
      provider.permissionDeniedHandler(COLLABORATION_REJECTION.temporarilyUnavailable),
  },
])(
  'a page never holds a reload for a request of the server’s state, and stops holding one for a change without words when it is hidden $when, which the status hears',
  async ({ refuse }) => {
    openPool();
    const { provider } = await open('notes');
    const reported: string[][] = [];
    pool.addUnsyncedWorkListener(() => reported.push(pool.documentPathsUncommitted()));
    pool.resyncOnVisible();
    expect(provider.unsyncedChanges).toBeGreaterThan(0);
    expect(pool.unsavedWorkReport()).toEqual({ sources: [], documentPaths: [] });
    changeWithoutWords(provider);
    expect(pool.unsavedWorkReport()).toEqual({
      sources: ['unacknowledged'],
      documentPaths: ['notes'],
    });
    expect(pool.hasUnsavedWork()).toBe(true);
    refuse(provider);
    expect(reported.at(-1)).toEqual(['notes']);

    pool.setActivityPaths(new Set());

    expect(provider.unsyncedChanges).toBeGreaterThan(0);
    expect(pool.hasUnsavedWork()).toBe(false);
    expect(reported.at(-1)).toEqual([]);
  },
);

test('only pages with words typed here are offered for opening, and only while hidden', async () => {
  openPool();
  const [asked, shown, hidden] = [await open('asked'), await open('shown'), await open('hidden')];
  asked.provider.forceSync();
  type(shown);
  type(hidden);

  pool.setActivityPaths(new Set(['shown']));

  expect(pool.documentPathsWithPendingEdits()).toEqual(['hidden', 'shown']);
  expect(pool.documentPathsToOpenForSaving()).toEqual(['hidden']);
});

test('a hidden page with unsent words that lost its connection is connected again to send them, but not one the server refused because this app is too old', async () => {
  openPool();
  const [refused, lost] = [await open('refused'), await open('lost')];
  emitProviderEvent(refused.provider, 'authenticationFailed', { reason: 'client-outdated' });
  pool.session.detach(lost.provider);
  type(refused);
  type(lost);
  pool.setActivityPaths(new Set());

  await vi.advanceTimersByTimeAsync(1_000);

  expect(lost.provider.isAttached).toBe(true);
  expect(refused.provider.isAttached).toBe(false);
});

test('on this computer a page that lost its connection for good is not connected again to send its words', async () => {
  openPool({ onCloud: false });
  const page = await open('notes');
  pool.session.detach(page.provider);
  type(page);

  await vi.advanceTimersByTimeAsync(1_000);

  expect(pool.isTakingOver('notes')).toBe(true);
  expect(page.provider.isAttached).toBe(false);
});

test('a full window does not close a page with unsent words to send another page’s, and sends those once it has room', async () => {
  openPool({ maxSize: 1 });
  const page = await open('notes');
  written(cloud, { closed: 'left-by-a-closed-window' });
  type(page);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(pool.openPaths()).toEqual(['notes']);

  receivePageFromServer(page.provider, page.provider.document);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pool.openPaths()).toEqual(['closed']);
});

test('an idle window takes over the words another window leaves as soon as the browser tells it', async () => {
  openPool();
  await vi.advanceTimersByTimeAsync(1_000);
  written(cloud, { closed: 'left-by-a-closed-window' });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pool.openPaths()).toEqual([]);

  globalThis.dispatchEvent(
    Object.assign(new Event('storage'), { storageArea: globalThis.localStorage, key: null }),
  );
  await vi.advanceTimersByTimeAsync(100);

  expect(pool.openPaths()).toEqual(['closed']);
  expect(pool.editorEntries.has('closed')).toBe(false);
});

test('while the browser refuses the list of waiting pages, one that may wait in another window still holds a reload, and is told apart from one this window has yet to send', async () => {
  openPool();
  const page = await open('notes');
  written(cloud, { notes: `${Date.now()}.other-window` });
  expect(pool.unsavedWorkReport().sources).toEqual(['pending-sync']);
  const getItem = globalThis.localStorage.getItem.bind(globalThis.localStorage);
  vi.spyOn(globalThis.localStorage, 'getItem').mockImplementation((name) => {
    if (name.includes('pending-documents'))
      throw new DOMException('The operation is insecure.', 'SecurityError');
    return getItem(name);
  });

  const waiting = { documentPaths: ['notes'] };
  expect(pool.unsavedWorkReport()).toEqual({ sources: ['unreadable-record'], ...waiting });
  expect(pool.hasUnsavedWork()).toBe(true);
  expect(pool.documentPathsUncommitted()).toEqual(['notes']);
  expect(pool.documentPathsOnlyUnreadable()).toEqual(['notes']);

  page.provider.forceSync();
  expect(pool.documentPathsOnlyUnreadable()).toEqual(['notes']);
  changeWithoutWords(page.provider);
  expect(pool.unsavedWorkReport()).toEqual({
    sources: ['unacknowledged', 'unreadable-record'],
    ...waiting,
  });
  expect(pool.documentPathsOnlyUnreadable()).toEqual([]);
});

test('a page saved before a reload is not listed as waiting, though the browser kept its mark', () => {
  openPool();
  savedMarkersRecord(cloud, UNKNOWN_BRANCH_SENTINEL)?.write(JSON.stringify({ notes: ['saved'] }));
  written(cloud, { notes: 'saved' });
  pool.dispose();

  openPool();

  expect(pool.documentPathsUncommitted()).toEqual([]);
});

test('a bug report tells a page typed in here while disconnected from one that waits in another window', async () => {
  openPool();
  const page = await open('notes');
  pool.session.detach(page.provider);
  type(page);
  const waiting = pendingDocumentsRecord(cloud, UNKNOWN_BRANCH_SENTINEL)?.read() ?? '{}';
  written(cloud, { ...JSON.parse(waiting), elsewhere: `${Date.now()}.other-window` });

  expect(pool.uncommittedDiagnostics(['notes', 'elsewhere'])).toEqual([
    {
      documentPath: 'notes',
      pending: { storedLease: 'live', editedHere: { agoMs: 0, origin: 'none' } },
      open: true,
      attached: false,
      unsyncedChanges: 1,
      uncommittedEdits: true,
      buffered: false,
    },
    {
      documentPath: 'elsewhere',
      pending: { storedLease: 'live', editedHere: null },
      open: false,
      attached: false,
      unsyncedChanges: 0,
      uncommittedEdits: false,
      buffered: false,
    },
  ]);
});
