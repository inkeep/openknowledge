import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import { peekStoredLineageEpoch, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { pendingDocumentsRecord } from './pending-document-sync';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { editsAreBeingKept, editsBeingKeptSettled } from './recovery-failure';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';
import { cloudBrainScope } from './stored-names.test-helper';

const eventually = <Value>(check: () => Value) => vi.waitFor(check, { timeout: 10_000 });
const pools: ProviderPool[] = [];
let brain = 0;

beforeEach(() => {
  brain += 1;
  vi.stubGlobal('WebSocket', fakeCollabSockets().Socket);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
});

afterEach(async () => {
  for (const pool of pools.splice(0)) pool.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await editsBeingKeptSettled();
});

const brainId = () => `3f2504e0-4f89-41d3-9a0c-${String(brain).padStart(12, '0')}`;

function openWindow({
  accountId = 'account-a',
  maxSize = 3,
  online = true,
  lifecycle = new CollaborationLifecycle({ graceMs: 0 }),
  copyLookup = Promise.resolve(),
}: {
  accountId?: string;
  maxSize?: number;
  online?: boolean;
  lifecycle?: CollaborationLifecycle;
  copyLookup?: Promise<void>;
} = {}) {
  const pool = new ProviderPool(maxSize, 'ws://127.0.0.1:1/collab', {
    accountId,
    storageNamespace: 'brain',
    storageScope: cloudBrainScope(accountId, brainId()),
    lifecycle,
    peekStoredLineageEpoch: (args) => copyLookup.then(() => peekStoredLineageEpoch(args)),
  });
  pools.push(pool);
  if (online) pool.setExpectedServerInstanceId('server-one');
  return pool;
}

function pageIn(pool: ProviderPool, documentPath: string) {
  const page = pool.entries.get(documentPath);
  if (page?.kind !== 'active') throw new Error(`expected ${documentPath} in this window`);
  return page;
}

function answer(pool: ProviderPool, documentPath: string, page = serverPage(documentPath)): void {
  receivePageFromServer(pageIn(pool, documentPath).provider, page);
}

async function settled<Result>(work: Promise<Result>): Promise<Result> {
  const result = vi.fn();
  void work.then(result);
  await eventually(() => expect(result).toHaveBeenCalled());
  return work;
}

async function download(pool: ProviderPool, documentPath: string) {
  const result = pool.cacheDocumentForOffline(documentPath);
  answer(pool, documentPath);
  return settled(result);
}

async function loadInBackground(pool: ProviderPool, documentPath: string, from = serverPage('')) {
  pool.prewarm(documentPath, true);
  pool.setActivityPaths(new Set([documentPath]));
  answer(pool, documentPath, from);
  const page = pageIn(pool, documentPath);
  await eventually(() => {
    expect(page.persistence?.synced).toBe(true);
    expect(pool.hasPendingReplay()).toBe(false);
  });
  return page;
}

test.each([
  { receipt: 'acknowledged its download', unanswered: 0 },
  { receipt: 'never acknowledged its download', unanswered: 1 },
])(
  'a page downloaded ahead of time is no tab, opens without the server afterwards, and is listed for its own account only (the server $receipt)',
  async ({ unanswered }) => {
    const pool = openWindow();
    const result = pool.cacheDocumentForOffline('notes');
    const savesEdits = result.then(editsAreBeingKept);
    expect(pool.editorEntries.has('notes')).toBe(false);
    answer(pool, 'notes', serverPage('read me on the train'));
    pageIn(pool, 'notes').provider.unsyncedChanges = unanswered;

    await expect(settled(result)).resolves.toBe('cached');

    expect(pool.entries.has('notes')).toBe(false);
    expect(await savesEdits, 'nobody typed anything to save').toBe(false);
    expect([...(await pool.listLocalCopies())]).toEqual(['notes']);
    expect((await openWindow({ accountId: 'account-b' }).listLocalCopies()).size).toBe(0);
    const page = openWindow({ online: false }).open('notes');
    await eventually(() =>
      expect(page?.provider.document.getText('source').toString()).toBe('read me on the train'),
    );
  },
);

const typing = (page: Y.Doc) => page.getText('source').insert(0, 'typed ');

test.each<[string, (page: Y.Doc) => void, 'before' | 'after', string]>([
  ['typed before the server answers', typing, 'before', 'typed saved'],
  ['typed while a later sync is unanswered', typing, 'after', 'typed saved'],
  [
    'typed in the visual editor',
    (page) => {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText('typed')]);
      page.getXmlFragment('default').insert(0, [paragraph]);
    },
    'after',
    'saved<paragraph>typed</paragraph>',
  ],
  ['deleted', (page) => page.getText('source').delete(0, 2), 'after', 'ved'],
])(
  'text %s keeps a page that is being downloaded, and is there when the app starts again',
  async (_, edit, when, expected) => {
    const lookup = Promise.withResolvers<void>();
    const pool = openWindow({ copyLookup: lookup.promise });
    const downloading = pool.cacheDocumentForOffline('notes');
    const { provider } = pageIn(pool, 'notes');
    provider.document.clientID = 1;
    if (when === 'before') edit(provider.document);
    answer(pool, 'notes', serverPage('saved'));
    if (when === 'after') edit(provider.document);
    provider.unsyncedChanges = 1;
    lookup.resolve();

    await expect(settled(downloading)).resolves.toBe('cached');
    expect(pageIn(pool, 'notes').provider).toBe(provider);
    expect(pool.documentPathsWithPendingEdits()).toEqual(['notes']);

    pool.dispose();
    await editsBeingKeptSettled();
    const page = openWindow({ online: false }).open('notes');
    await eventually(() => {
      const document = page?.provider.document;
      expect(`${document?.getText('source')}${document?.getXmlFragment('default')}`).toBe(expected);
    });
  },
);

test('a download that fails before its copy is stored offers nothing when nobody typed, though the server never acknowledged it', async () => {
  const pool = openWindow({ copyLookup: new Promise(() => {}) });
  const downloading = pool.cacheDocumentForOffline('notes', 300);
  answer(pool, 'notes', serverPage('not downloaded'));
  pageIn(pool, 'notes').provider.unsyncedChanges = 1;

  await expect(settled(downloading)).resolves.toBe('failed');

  await editsBeingKeptSettled();
  const storageScope = cloudBrainScope('account-a', brainId());
  expect(await readRecoveredEdits({ namespace: 'brain', storageScope })).toEqual([]);
});

test('pages one window downloads stay listed when another window of the brain downloads some too', async () => {
  const [one, other] = [openWindow(), openWindow()];
  await download(other, 'early');
  await download(one, 'middle');
  await download(one, 'later');
  await download(other, 'last');

  for (const pool of [openWindow(), other])
    expect([...(await pool.listLocalCopies())].sort()).toEqual([
      'early',
      'last',
      'later',
      'middle',
    ]);
});

test('a page open in a tab is not downloaded again, and one opened while it downloads stays open', async () => {
  const pool = openWindow();
  const open = pool.open('open');
  await expect(pool.cacheDocumentForOffline('open')).resolves.toBe('skipped');
  expect(pool.entries.get('open')).toBe(open);

  const result = pool.cacheDocumentForOffline('notes');
  const opened = pool.open('notes');
  pool.setActivityPaths(new Set());
  expect(opened?.provider.isAttached).toBe(true);
  answer(pool, 'notes');

  await expect(settled(result)).resolves.toBe('cached');
  expect(pool.entries.get('notes')).toBe(opened);
  expect(opened?.provider.isAttached).toBe(false);
});

async function leavePagesWaitingForAnAnswer(pool: ProviderPool, words = '') {
  const names = ['one', 'two', 'three'];
  pool.setActivityPaths(new Set(names));
  for (const name of names) {
    const page = pool.open(name);
    answer(pool, name);
    await eventually(() => expect(page?.persistence?.synced).toBe(true));
    await eventually(() => expect(pool.hasPendingReplay()).toBe(false));
    page?.provider.forceSync();
    if (words !== '') page?.provider.document.getText('source').insert(0, words);
  }
  pool.setActivityPaths(new Set());
}

test('a download, and a page opened during it, take the places of pages left while a request was open, and the download keeps its own', async () => {
  const pool = openWindow();
  await leavePagesWaitingForAnAnswer(pool);

  const downloading = pool.cacheDocumentForOffline('notes');
  pageIn(pool, 'notes').provider.forceSync();
  expect([...pool.entries.keys()]).toEqual(['two', 'three', 'notes']);
  pool.open('opened');
  expect([...pool.entries.keys()]).toEqual(['three', 'notes', 'opened']);

  answer(pool, 'notes');
  await expect(settled(downloading)).resolves.toBe('cached');
  expect([...pool.entries.keys()]).toEqual(['three', 'opened']);
  expect([...(await pool.listLocalCopies())]).toContain('notes');
});

test('pages left with words the server has yet to confirm keep their places when another one opens', async () => {
  const pool = openWindow();
  await leavePagesWaitingForAnAnswer(pool, 'typed ');

  pool.open('opened');

  expect([...pool.entries.keys()]).toEqual(['one', 'two', 'three', 'opened']);
});

test('words typed in a page that is now hidden are sent before a download starts', async () => {
  const pool = openWindow();
  const { provider } = await loadInBackground(pool, 'typed-in');
  pool.setActivityPaths(new Set());
  provider.document.getText('source').insert(0, 'typed');

  await expect(pool.cacheDocumentForOffline('notes')).resolves.toBe('deferred');

  expect(provider.isAttached).toBe(true);
  expect(pool.entries.has('notes')).toBe(false);
});

test('a download in progress ends before the words of another page are sent, and before another download starts', async () => {
  const pool = openWindow();
  const { provider } = await loadInBackground(pool, 'typed-in');
  pool.setActivityPaths(new Set());
  const downloading = pool.cacheDocumentForOffline('notes');
  provider.document.getText('source').insert(0, 'typed');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pageIn(pool, 'notes').provider.isAttached).toBe(true);
  expect(provider.isAttached).toBe(false);
  await expect(pool.cacheDocumentForOffline('next')).resolves.toBe('deferred');

  answer(pool, 'notes');
  await expect(settled(downloading)).resolves.toBe('cached');
  await vi.advanceTimersByTimeAsync(0);
  expect(provider.isAttached).toBe(true);
});

test('words waiting in another live window do not keep this one from downloading', async () => {
  const pool = openWindow();
  pendingDocumentsRecord(cloudBrainScope('account-a', brainId()), UNKNOWN_BRANCH_SENTINEL)?.write(
    JSON.stringify({ elsewhere: `${Date.now()}.other-window` }),
  );

  expect(pool.hasUnsavedWork()).toBe(true);
  await expect(download(pool, 'notes')).resolves.toBe('cached');
});

test('a download the server does not answer fails and lets go of its connection, and the next try connects again', async () => {
  const pool = openWindow();
  await expect(settled(pool.cacheDocumentForOffline('notes', 300))).resolves.toBe('failed');
  expect(pool.entries.has('notes')).toBe(false);
  expect((await pool.listLocalCopies()).size).toBe(0);

  const interrupted = pool.cacheDocumentForOffline('notes', 300);
  pageIn(pool, 'notes').provider.forceSync();
  await expect(settled(interrupted)).resolves.toBe('failed');
  expect(pool.entries.has('notes')).toBe(false);

  await expect(download(pool, 'notes')).resolves.toBe('cached');
  expect(pool.entries.has('notes')).toBe(false);
});

test('a hidden window puts a download off, and a window without an account has nothing to download', async () => {
  const lifecycle = new CollaborationLifecycle({ graceMs: 0 });
  lifecycle.setEnabled(true);
  const pool = openWindow({ lifecycle });
  lifecycle.setHidden(true);
  await eventually(() => expect(lifecycle.isSuspended).toBe(true));
  await expect(pool.cacheDocumentForOffline('notes')).resolves.toBe('deferred');

  const onThisComputer = new ProviderPool(3, 'ws://127.0.0.1:1/collab');
  pools.push(onThisComputer);
  await expect(onThisComputer.cacheDocumentForOffline('notes')).resolves.toBe('skipped');
  expect(onThisComputer.entries.size).toBe(0);
});

test('refreshing a page that is connected is done at once, and one that lost its connection waits for the server’s page however slowly it comes', async () => {
  const pool = openWindow();
  const page = serverPage('old text');
  const { provider } = await loadInBackground(pool, 'notes', page);
  await expect(pool.cacheDocumentForOffline('notes', 0)).resolves.toBe('cached');

  await loadInBackground(pool, 'notes', page);
  pool.setActivityPaths(new Set());
  const finished = vi.fn();
  const refresh = pool.cacheDocumentForOffline('notes').then(finished);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(provider.isAttached).toBe(false);
  expect(finished).not.toHaveBeenCalled();

  page.getText('source').insert(0, 'new and ');
  answer(pool, 'notes', page);
  await settled(refresh);
  expect(finished).toHaveBeenCalledWith('cached');
  const saved = openWindow({ online: false }).open('notes');
  await eventually(() =>
    expect(saved?.provider.document.getText('source').toString()).toBe('new and old text'),
  );
});
