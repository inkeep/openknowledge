import { randomUUID } from 'node:crypto';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { PREFERRED_TRIM_SIZE } from 'y-indexeddb';
import * as Y from 'yjs';
import { readCopyRows, writeRowsAsAnotherTab } from './another-tab-copy.test-helper';
import {
  ClientPersistenceLineageMismatchError,
  createClientPersistence,
  mergeStateVectors,
  peekStoredLineageEpoch,
  SERVER_CONFIRMED_STATE_KEY,
} from './client-persistence';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

function uniquePath(prefix = 'cp-test'): string {
  return `${prefix}-${randomUUID()}`;
}

const TEST_BRANCH = 'main';

const STORAGE_SCOPE = localBrainScope();

function copyName(branch: string, documentPath: string): string {
  return `ok@local/${TEST_LOCAL_BRAIN_ID}:ydoc-v1:${[branch, documentPath].map(encodeURIComponent).join(':')}`;
}

async function storedRows(branch: string, documentPath: string): Promise<Uint8Array[]> {
  const name = copyName(branch, documentPath);
  const databases = await indexedDB.databases();
  return databases.some((database) => database.name === name) ? readCopyRows(name) : [];
}

function openPage(documentPath: string, branch = TEST_BRANCH, doc = new Y.Doc()) {
  const copy = { storageScope: STORAGE_SCOPE, branch, documentPath };
  const persistence = createClientPersistence({ ...copy, doc });
  onTestFinished(async () => {
    await persistence.destroy();
    doc.destroy();
  });
  return { doc, persistence, copy, source: doc.getText('source') };
}

async function openLoadedPage(documentPath: string, branch = TEST_BRANCH) {
  const opened = openPage(documentPath, branch);
  await opened.persistence.whenSynced;
  return opened;
}

const queuedWrites = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function writeThenClose(
  documentPath: string,
  write: (doc: Y.Doc) => void,
  branch = TEST_BRANCH,
): Promise<void> {
  const { doc, persistence } = await openLoadedPage(documentPath, branch);
  write(doc);
  await queuedWrites();
  await persistence.destroy();
}

function openCopy(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readCopyOnceWritten(db: IDBDatabase): Promise<{ text: string; confirmed: boolean }> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['updates', 'custom']);
    const rows = tx.objectStore('updates').getAll();
    const confirmation = tx.objectStore('custom').get(SERVER_CONFIRMED_STATE_KEY);
    tx.onabort = () => reject(tx.error);
    tx.oncomplete = () => {
      const stored = new Y.Doc();
      for (const row of rows.result) Y.applyUpdate(stored, row);
      const text = stored.getText('source').toString();
      const confirmed =
        confirmation.result !== undefined &&
        Y.snapshotContainsUpdate(
          Y.decodeSnapshot(confirmation.result),
          Y.encodeStateAsUpdate(stored),
        );
      stored.destroy();
      resolve({ text, confirmed });
    };
  });
}

describe("a page's copy on this device", () => {
  test('is loaded with everything typed when the page is opened again', async () => {
    const documentPath = uniquePath();
    await writeThenClose(documentPath, (doc) => {
      doc.getText('source').insert(0, 'typed ');
      doc.getText('source').insert(6, 'before closing');
    });

    const written = await storedRows(TEST_BRANCH, documentPath);

    const { persistence, source } = openPage(documentPath);
    expect(persistence.synced).toBe(false);

    await expect(persistence.whenSynced).resolves.toBe('loaded');
    expect(persistence.synced).toBe(true);
    expect(source.toString()).toBe('typed before closing');
    await queuedWrites();
    expect(await storedRows(TEST_BRANCH, documentPath)).toHaveLength(written.length + 1);
  });

  test('is kept apart for each branch and each page', async () => {
    const documentPath = uniquePath('db-name');
    const pages = [
      { branch: 'main', documentPath },
      { branch: 'feature', documentPath },
      { branch: 'main', documentPath: `${documentPath}-other` },
    ];
    for (const page of pages)
      await writeThenClose(
        page.documentPath,
        (doc) => doc.getText('source').insert(0, `${page.branch} ${page.documentPath}`),
        page.branch,
      );

    for (const page of pages)
      expect(await storedSource(page.documentPath, page.branch)).toBe(
        `${page.branch} ${page.documentPath}`,
      );
  });

  test("a page closed at any moment leaves the server's text with the confirmation that covers it", async () => {
    const documentPath = uniquePath('cp-confirmed');
    const { doc, persistence } = await openLoadedPage(documentPath);
    const server = new Y.Doc();
    const db = await openCopy(copyName(TEST_BRANCH, documentPath));
    onTestFinished(() => {
      vi.restoreAllMocks();
      db.close();
      server.destroy();
    });

    const { transaction } = IDBDatabase.prototype;
    const writes: string[][] = [];
    const afterEachWrite: ReturnType<typeof readCopyOnceWritten>[] = [];
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      stores,
      mode,
    ) {
      const started = transaction.call(this, stores, mode);
      if (mode === 'readwrite') {
        writes.push([...started.objectStoreNames]);
        afterEachWrite.push(readCopyOnceWritten(db));
      }
      return started;
    });

    for (const text of ['First. ', 'Second. ']) {
      server.getText('source').insert(0, text);
      const update = Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc));
      void persistence.recordConfirmedServerState?.(Y.encodeSnapshot(Y.snapshot(server)));
      Y.applyUpdate(doc, update);
    }

    expect(await Promise.all(afterEachWrite)).toEqual([
      { text: '', confirmed: true },
      { text: 'First. ', confirmed: true },
      { text: 'First. ', confirmed: true },
      { text: 'Second. First. ', confirmed: true },
    ]);
    expect(writes.every((stores) => stores.includes('updates'))).toBe(true);
  });

  test('stays cleared when the page that cleared it writes again', async () => {
    const documentPath = uniquePath();
    const { doc, persistence, source } = await openLoadedPage(documentPath);
    source.insert(0, 'will be wiped');
    await queuedWrites();
    expect(await storedRows(TEST_BRANCH, documentPath)).not.toEqual([]);

    await persistence.clearData();
    await persistence.storeUpdate(Y.encodeStateAsUpdate(doc));

    expect(await storedRows(TEST_BRANCH, documentPath)).toEqual([]);
  });

  test('is cleared once a tab that holds it open lets go, and the wait is logged', async () => {
    const documentPath = uniquePath('cp-onblocked');
    const dbName = copyName(TEST_BRANCH, documentPath);
    const { persistence, source } = await openLoadedPage(documentPath);
    source.insert(0, 'will-be-cleared');
    await queuedWrites();
    const holder = await openCopy(dbName);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    const clearing = persistence.clearData();
    const cleared = observe(clearing);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'ok-client-persistence-clear-blocked', dbName }),
      ),
    );
    expect(cleared.current).toEqual({ status: 'pending' });

    holder.close();
    await clearing;

    expect(await storedRows(TEST_BRANCH, documentPath)).toEqual([]);
  });
});

describe('looking up which version of a page its copy holds, before opening it', () => {
  const lookUp = (documentPath: string) =>
    peekStoredLineageEpoch({ storageScope: STORAGE_SCOPE, branch: TEST_BRANCH, documentPath });

  test('answers the stored version, or nothing for a copy written before versions, and leaves the copy as it was', async () => {
    const versioned = uniquePath('cp-peek-epoch');
    await writeThenClose(versioned, (doc) =>
      doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'version-one'),
    );
    const older = uniquePath('cp-peek-noepoch');
    await writeThenClose(older, (doc) => doc.getText('source').insert(0, 'no version'));
    const before = await storedRows(TEST_BRANCH, versioned);

    expect(await lookUp(versioned)).toBe('version-one');
    expect(await lookUp(older)).toBeNull();
    const absent = uniquePath('cp-peek-absent');
    expect(await lookUp(absent)).toBeNull();

    expect(await storedRows(TEST_BRANCH, versioned)).toEqual(before);
    expect((await indexedDB.databases()).map(({ name }) => name)).not.toContain(
      copyName(TEST_BRANCH, absent),
    );
  });

  test('in a browser that cannot list its databases, does not break the copy the page then makes', async () => {
    const factory = indexedDB as unknown as Record<string, unknown>;
    const databases = factory.databases;
    const documentPath = uniquePath('cp-peek-nodbs');
    factory.databases = undefined;
    try {
      expect(await lookUp(documentPath)).toBeNull();
      await writeThenClose(documentPath, (doc) => {
        doc.getText('source').insert(0, 'written after the lookup');
        doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'version-one');
      });

      const { source } = await openLoadedPage(documentPath);
      expect(source.toString()).toBe('written after the lookup');
      expect(await lookUp(documentPath)).toBe('version-one');
    } finally {
      factory.databases = databases;
    }
  });
});

describe('saving the whole page at once', () => {
  test('leaves one row that holds all of it, text from before the copy was attached included', async () => {
    const documentPath = uniquePath('cp-flush-durable');
    const arrivedFirst = new Y.Doc();
    arrivedFirst.getText('source').insert(0, 'sent before the copy was attached');
    const { persistence, source } = openPage(documentPath, TEST_BRANCH, arrivedFirst);
    await persistence.whenSynced;
    source.insert(0, 'a ');
    source.insert(2, 'page ');
    const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
    onTestFinished(() => commit.mockRestore());

    await persistence.flushFullState();

    expect(commit, 'a closing tab does not wait for the browser to commit').toHaveBeenCalledOnce();
    expect(await storedRows(TEST_BRANCH, documentPath)).toHaveLength(1);
    expect(await storedSource(documentPath)).toBe('a page sent before the copy was attached');
  });

  test('still works when the page is closed just before it', async () => {
    const documentPath = uniquePath('cp-flush-after-destroy');
    const { doc, persistence, source } = await openLoadedPage(documentPath);
    source.insert(0, 'typed before close');
    doc.destroy();

    await persistence.flushFullState();

    expect(await storedSource(documentPath)).toBe('typed before close');
  });

  test('fails instead of waiting forever when a stored row cannot be read', async () => {
    const documentPath = uniquePath('cp-flush-malformed');
    const { persistence, source } = await openLoadedPage(documentPath);
    source.insert(0, 'healthy');
    await writeRowsAsAnotherTab(copyName(TEST_BRANCH, documentPath), [
      new Uint8Array([255, 255, 255]),
    ]);

    await expect(persistence.flushFullState()).rejects.toThrow();
  });

  test('takes in what another tab wrote instead of deleting it with the old rows', async () => {
    const documentPath = uniquePath('cp-flush-crosstab');
    const { doc, persistence, source } = await openLoadedPage(documentPath);
    source.insert(0, 'this tab');
    const otherTab = new Y.Doc();
    otherTab.getText('other').insert(0, 'the other tab, not yet synced');
    await writeRowsAsAnotherTab(copyName(TEST_BRANCH, documentPath), [
      Y.encodeStateAsUpdate(otherTab),
    ]);
    otherTab.destroy();

    await expect(persistence.flushFullState()).resolves.toBe('loaded-into-document');

    const rows = await storedRows(TEST_BRANCH, documentPath);
    expect(rows).toHaveLength(1);
    const stored = new Y.Doc();
    for (const row of rows) Y.applyUpdate(stored, row);
    for (const page of [stored, doc]) {
      expect(page.getText('source').toString()).toBe('this tab');
      expect(page.getText('other').toString()).toBe('the other tab, not yet synced');
    }
    stored.destroy();
  });
});

test('merging what two saves covered keeps the furthest point of each writer', () => {
  const writer = (text: string) => {
    const doc = new Y.Doc();
    onTestFinished(() => doc.destroy());
    doc.getText('t').insert(0, text);
    return { doc, covered: Y.encodeStateVector(doc) };
  };
  const { doc: first, covered: early } = writer('A');
  first.getText('t').insert(1, 'BC');
  const late = Y.encodeStateVector(first);
  const { doc: second, covered: other } = writer('D');

  for (const [a, b] of [
    [early, late],
    [late, early],
  ] as const)
    expect(mergeStateVectors(a, b)).toEqual(late);
  const both = mergeStateVectors(early, other) ?? expect.unreachable('both sides were given');
  expect(Y.decodeStateVector(both)).toEqual(
    new Map([
      [first.clientID, 1],
      [second.clientID, 1],
    ]),
  );
  expect(mergeStateVectors(null, late)).toBe(late);
  expect(mergeStateVectors(late, null)).toBe(late);
  expect(mergeStateVectors(null, null)).toBeNull();
});

type Observed<T> =
  | { readonly status: 'pending' }
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected'; readonly reason: unknown };

function observe<T>(promise: Promise<T>): { readonly current: Observed<T> } {
  const observed: { current: Observed<T> } = { current: { status: 'pending' } };
  promise.then(
    (value) => {
      observed.current = { status: 'resolved', value };
    },
    (reason: unknown) => {
      observed.current = { status: 'rejected', reason };
    },
  );
  return observed;
}

function afterEarlierWritesTo(dbName: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('updates', 'readwrite');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

async function holdWritesTo(dbName: string): Promise<() => Promise<void>> {
  let released = false;
  const holding = Promise.withResolvers<void>();
  const done = new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('updates', { autoIncrement: true });
      req.result.createObjectStore('custom');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('updates', 'readwrite');
      const store = tx.objectStore('updates');
      const keepHolding = () => {
        if (!released) store.count().onsuccess = keepHolding;
      };
      keepHolding();
      holding.resolve();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
  await holding.promise;
  const release = async () => {
    released = true;
    await done;
  };
  onTestFinished(release);
  return release;
}

function openedAfterEarlierConnections(dbName: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
  });
}

function failingOpenRequest(error: DOMException): IDBOpenDBRequest {
  const request = {
    error,
    onerror: null as ((event: { target: unknown }) => void) | null,
    onsuccess: null,
    onupgradeneeded: null,
    onblocked: null,
  };
  queueMicrotask(() => request.onerror?.({ target: request }));
  return request as unknown as IDBOpenDBRequest;
}

describe('a local copy whose database never loads', () => {
  test('its load ends and a flush writes the page through its own connection when it is destroyed before its database opens', async () => {
    const documentPath = uniquePath('cp-destroyed-before-open');
    const dbName = copyName(TEST_BRANCH, documentPath);
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      documentPath,
      doc,
    });
    doc.getText('source').insert(0, 'unsent line');
    doc.destroy();

    const flushed = observe(provider.flushFullState());
    const loaded = observe(provider.whenSynced);
    await afterEarlierWritesTo(dbName);

    expect.soft(loaded.current).toEqual({ status: 'resolved', value: 'ended-before-load' });
    expect(flushed.current).toEqual({ status: 'resolved', value: 'stored-only' });
    expect(await storedSource(documentPath)).toBe('unsent line');
  });

  test('a caller waiting on its load can still flush the page when it is destroyed while its first read is queued', async () => {
    const documentPath = uniquePath('cp-destroyed-before-first-read');
    const dbName = copyName(TEST_BRANCH, documentPath);
    const releaseWrites = await holdWritesTo(dbName);
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      documentPath,
      doc,
    });
    await openedAfterEarlierConnections(dbName);
    doc.getText('source').insert(0, 'typed while the first read waited');
    doc.destroy();

    const loaded = observe(provider.whenSynced);
    const flushed = observe(provider.whenSynced.then(() => provider.flushFullState()));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await releaseWrites();
    await afterEarlierWritesTo(dbName);

    expect.soft(loaded.current).toEqual({ status: 'resolved', value: 'ended-before-load' });
    expect(flushed.current).toEqual({ status: 'resolved', value: 'stored-only' });
    expect(await storedSource(documentPath)).toBe('typed while the first read waited');
  });

  test('its load ends and a flush refuses to write when it is cleared before its database loads', async () => {
    const documentPath = uniquePath('cp-cleared-before-load');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      documentPath,
      doc,
    });
    doc.getText('source').insert(0, 'discarded with the copy');

    const clearing = provider.clearData();
    const loaded = observe(provider.whenSynced);
    const flushed = observe(provider.flushFullState());
    await clearing;

    expect.soft(loaded.current).toEqual({ status: 'resolved', value: 'ended-before-load' });
    expect(flushed.current).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ name: 'ClientPersistenceClearedError' }),
    });
    doc.destroy();
  });

  test('its load and a flush both report the error when its database fails to open', async () => {
    const documentPath = uniquePath('cp-open-failed');
    const dbName = copyName(TEST_BRANCH, documentPath);
    const openFailure = new DOMException(
      'Internal error opening backing store for indexedDB.open.',
      'UnknownError',
    );
    const realOpen = indexedDB.open.bind(indexedDB);
    const openSpy = vi
      .spyOn(indexedDB, 'open')
      .mockImplementation((name, version) =>
        name === dbName ? failingOpenRequest(openFailure) : realOpen(name, version),
      );
    try {
      const doc = new Y.Doc();
      const provider = createClientPersistence({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        documentPath,
        doc,
      });
      doc.getText('source').insert(0, 'typed while the database failed');

      const loaded = observe(provider.whenSynced);
      const flushed = observe(provider.flushFullState());
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect.soft(loaded.current).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({
          message: expect.stringContaining('Internal error opening backing store'),
        }),
      });
      expect(flushed.current).toEqual({ status: 'rejected', reason: openFailure });

      await provider.destroy();
      doc.destroy();
    } finally {
      openSpy.mockRestore();
    }
  });
});

function pageVersion(epoch: string | null, text: string): Uint8Array {
  const page = new Y.Doc();
  if (epoch !== null) page.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
  page.getText('source').insert(0, text);
  const state = Y.encodeStateAsUpdate(page);
  page.destroy();
  return state;
}

function captureLostWriteReports(): () => Record<string, unknown>[] {
  const warnedBefore = Reflect.get(globalThis, '__okYdbWriteWarned');
  Reflect.deleteProperty(globalThis, '__okYdbWriteWarned');
  onTestFinished(() => {
    Reflect.set(globalThis, '__okYdbWriteWarned', warnedBefore);
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  return () =>
    warn.mock.calls
      .map(([line]: unknown[]) => line)
      .filter((line) => typeof line === 'string' && line.includes('"event":"ok-ydb-write-failed"'))
      .map((line) => JSON.parse(line as string) as Record<string, unknown>);
}

async function storedSource(documentPath: string, branch = TEST_BRANCH): Promise<string> {
  const stored = new Y.Doc();
  try {
    for (const row of await storedRows(branch, documentPath)) Y.applyUpdate(stored, row);
    return stored.getText('source').toString();
  } finally {
    stored.destroy();
  }
}

async function openTwoTabsThenClearInTheOther(prefix: string) {
  const documentPath = uniquePath(prefix);
  const args = {
    storageScope: STORAGE_SCOPE,
    branch: TEST_BRANCH,
    documentPath,
  };
  const doc = new Y.Doc();
  Y.applyUpdate(doc, pageVersion('version-one', 'Saved line.\n'));
  const thisTab = createClientPersistence({ ...args, doc });
  await thisTab.whenSynced;
  const otherDoc = new Y.Doc();
  const otherTab = createClientPersistence({ ...args, doc: otherDoc });
  await otherTab.whenSynced;
  await otherTab.clearData();
  otherDoc.destroy();
  onTestFinished(async () => {
    await thisTab.destroy();
    doc.destroy();
  });
  return {
    documentPath,
    dbName: copyName(TEST_BRANCH, documentPath),
    doc,
    thisTab,
  };
}

function deleteCopyDuringNextWrite(dbName: string): Promise<void> {
  const { transaction } = IDBDatabase.prototype;
  const deleted = Promise.withResolvers<void>();
  const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    const started = transaction.apply(this, args);
    if (args[1] !== 'readwrite') return started;
    spy.mockRestore();
    const request = indexedDB.deleteDatabase(dbName);
    request.onsuccess = () => deleted.resolve();
    request.onerror = () => deleted.reject(request.error);
    return started;
  });
  onTestFinished(() => spy.mockRestore());
  return deleted.promise;
}

describe('a local copy another tab clears', () => {
  test('later edits still reach every update listener and the lost writes are reported once', async () => {
    const documentPath = uniquePath('cp-cleared-elsewhere');
    const args = {
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      documentPath,
    };
    const doc = new Y.Doc();
    const thisTab = createClientPersistence({ ...args, doc });
    await thisTab.whenSynced;
    const otherDoc = new Y.Doc();
    const otherTab = createClientPersistence({ ...args, doc: otherDoc });
    await otherTab.whenSynced;
    const lostWriteReports = captureLostWriteReports();
    const listened: string[] = [];
    doc.on('update', () => listened.push(doc.getText('source').toString()));

    await otherTab.clearData();
    doc.getText('source').insert(0, 'first ');
    doc.getText('source').insert(6, 'second');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(listened).toEqual(['first ', 'first second']);
    expect(lostWriteReports()).toMatchObject([{ cause: 'InvalidStateError' }]);
    await thisTab.destroy();
    doc.destroy();
    otherDoc.destroy();
  });

  test('a trim already scheduled when another tab clears the copy reports the lost write instead of throwing', async () => {
    const documentPath = uniquePath('cp-cleared-elsewhere-trim');
    const args = {
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      documentPath,
    };
    const doc = new Y.Doc();
    const thisTab = createClientPersistence({ ...args, doc });
    await thisTab.whenSynced;
    const otherDoc = new Y.Doc();
    const otherTab = createClientPersistence({ ...args, doc: otherDoc });
    await otherTab.whenSynced;
    const lostWriteReports = captureLostWriteReports();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    for (let i = 0; i < PREFERRED_TRIM_SIZE; i += 1) doc.getText('source').insert(0, 'x');
    expect(vi.getTimerCount()).toBe(1);

    await otherTab.clearData();

    expect(() => vi.runOnlyPendingTimers()).not.toThrow();
    expect(lostWriteReports()).toMatchObject([{ cause: 'InvalidStateError' }]);
    await thisTab.destroy();
    doc.destroy();
    otherDoc.destroy();
  });

  test.each([
    { copy: 'left deleted', rows: [] },
    { copy: 'recreated for the same page version', rows: [pageVersion('version-one', '')] },
    { copy: 'recreated with no page version', rows: [pageVersion(null, '')] },
  ])("a flush writes this tab's page into a copy $copy", async ({ rows }) => {
    const { documentPath, dbName, doc, thisTab } =
      await openTwoTabsThenClearInTheOther('cp-rewrite');
    if (rows.length > 0) await writeRowsAsAnotherTab(dbName, rows);
    doc.getText('source').insert(0, 'Typed here.\n');

    await expect(thisTab.flushFullState()).resolves.toBe('stored-only');

    expect(await storedSource(documentPath)).toBe('Typed here.\nSaved line.\n');
  });

  test('a flush whose copy another tab deletes while it writes saves the page again', async () => {
    const documentPath = uniquePath('cp-overtaken');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, pageVersion('version-one', 'Saved line.\n'));
    const thisTab = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      documentPath,
      doc,
    });
    onTestFinished(async () => {
      await thisTab.destroy();
      doc.destroy();
    });
    await thisTab.whenSynced;
    doc.getText('source').insert(0, 'Typed here.\n');
    const deleted = deleteCopyDuringNextWrite(copyName(TEST_BRANCH, documentPath));

    await thisTab.flushFullState();
    await deleted;

    expect(await storedSource(documentPath)).toBe('Typed here.\nSaved line.\n');
  });

  test('a flush into a cleared copy that another tab deletes again while it writes saves the page again', async () => {
    const { documentPath, dbName, doc, thisTab } =
      await openTwoTabsThenClearInTheOther('cp-overtaken-again');
    doc.getText('source').insert(0, 'Typed here.\n');
    const deleted = deleteCopyDuringNextWrite(dbName);

    await thisTab.flushFullState();
    await deleted;

    expect(await storedSource(documentPath)).toBe('Typed here.\nSaved line.\n');
  });

  test("repeated flushes keep one row that holds this tab's page and another tab's writes", async () => {
    const { documentPath, dbName, doc, thisTab } =
      await openTwoTabsThenClearInTheOther('cp-refold');
    doc.getText('source').insert(0, 'Typed here.\n');
    await thisTab.flushFullState();
    const otherTabNote = new Y.Doc();
    otherTabNote.getText('note').insert(0, 'From the other tab.');
    await writeRowsAsAnotherTab(dbName, [Y.encodeStateAsUpdate(otherTabNote)]);
    otherTabNote.destroy();
    doc.getText('source').insert(0, 'Typed again.\n');

    await thisTab.flushFullState();

    const rows = await readCopyRows(dbName);
    expect(rows).toHaveLength(1);
    const stored = new Y.Doc();
    for (const row of rows) Y.applyUpdate(stored, row);
    expect(stored.getText('source').toString()).toBe('Typed again.\nTyped here.\nSaved line.\n');
    expect(stored.getText('note').toString()).toBe('From the other tab.');
    stored.destroy();
    expect(await storedSource(documentPath)).toBe('Typed again.\nTyped here.\nSaved line.\n');
  });

  test('a flush leaves a copy recreated for another page version untouched', async () => {
    const { documentPath, dbName, doc, thisTab } =
      await openTwoTabsThenClearInTheOther('cp-other-version');
    await writeRowsAsAnotherTab(dbName, [pageVersion('version-two', 'New version.\n')]);
    doc.getText('source').insert(0, 'Typed here.\n');

    await expect(thisTab.flushFullState()).rejects.toMatchObject({
      name: 'ClientPersistenceLineageMismatchError',
      storedEpoch: 'version-two',
      liveEpoch: 'version-one',
    });
    await expect(
      thisTab.storeUpdate(Y.encodeStateAsUpdate(doc), Promise.resolve('server-hash')),
    ).rejects.toBeInstanceOf(ClientPersistenceLineageMismatchError);

    expect(await storedSource(documentPath)).toBe('New version.\n');
  });

  test("recording the server's snapshot resolves after another tab cleared the copy", async () => {
    const { thisTab } = await openTwoTabsThenClearInTheOther('cp-snapshot-after-clear');

    await expect(
      thisTab.recordServerSnapshot?.(pageVersion('version-one', 'Saved line.\n')),
    ).resolves.toBeUndefined();
  });

  test('a flush does not fold rows another tab wrote for an older page version into this page', async () => {
    const documentPath = uniquePath('cp-fold-other-version');
    const dbName = copyName(TEST_BRANCH, documentPath);
    const doc = new Y.Doc();
    const persistence = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      documentPath,
      doc,
    });
    onTestFinished(async () => {
      await persistence.destroy();
      doc.destroy();
    });
    await persistence.whenSynced;
    Y.applyUpdate(doc, pageVersion('version-two', 'New.\n'));
    await writeRowsAsAnotherTab(dbName, [pageVersion('version-one', 'Old.\n')]);

    await expect(persistence.flushFullState()).rejects.toMatchObject({
      name: 'ClientPersistenceLineageMismatchError',
      storedEpoch: 'version-one',
      liveEpoch: 'version-two',
    });

    expect(doc.getText('source').toString()).toBe('New.\n');
  });
});
