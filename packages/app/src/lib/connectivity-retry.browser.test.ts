import { expect, onTestFinished, test, vi } from 'vitest';
import { __test_deleteAllDatabases } from '../../tests/foundation/browser-storage-lifecycle';

test('storage reset lets an opening connection start its transaction', async () => {
  const opened = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('storage-reset-opening', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('edits');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const read = opened.then((database) => {
    onTestFinished(() => database.close());
    return new Promise<unknown[]>((resolve, reject) => {
      const request = database.transaction('edits').objectStore('edits').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  });
  const results = await Promise.allSettled([read, __test_deleteAllDatabases()]);
  expect(results).toEqual([
    { status: 'fulfilled', value: [] },
    { status: 'fulfilled', value: undefined },
  ]);
});

test.each(['complete', 'abort'] as const)(
  'storage reset waits for a transaction to %s before deleting its database',
  async (ending) => {
    const name = `storage-reset-${ending}`;
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('edits');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    onTestFinished(() => database.close());
    const snapshot = await indexedDB.databases();
    expect(snapshot.some((entry) => entry.name === name)).toBe(true);
    const inventory = vi.spyOn(indexedDB, 'databases').mockResolvedValue(snapshot);
    onTestFinished(() => inventory.mockRestore());
    const deletionStates: boolean[] = [];
    let ended = false;
    const nativeDelete = indexedDB.deleteDatabase.bind(indexedDB);
    const deletion = vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((dbName) => {
      if (dbName === name) deletionStates.push(ended);
      return nativeDelete(dbName);
    });
    onTestFinished(() => deletion.mockRestore());
    const transaction = database.transaction('edits');
    transaction.addEventListener(
      ending,
      () => {
        ended = true;
      },
      { capture: true },
    );
    const finished = Promise.withResolvers<void>();
    const request = transaction.objectStore('edits').getAll();
    request.onsuccess = () => {
      if (ending === 'abort') transaction.abort();
      void __test_deleteAllDatabases().then(finished.resolve, finished.reject);
    };
    const failure = await finished.promise.then(
      () => null,
      (error: unknown) => error,
    );
    expect(deletionStates).not.toContain(false);
    expect(deletionStates).toContain(true);
    expect(failure).toBeNull();
    inventory.mockRestore();
    expect((await indexedDB.databases()).some((entry) => entry.name === name)).toBe(false);
  },
);

test('storage reset reports a connection outside its tracked realm', async () => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const factory = frame.contentWindow?.indexedDB;
  if (factory === undefined) throw new Error('Expected the storage fixture realm');
  const name = 'storage-reset-outside-connection';
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  onTestFinished(() => database.close());
  expect(database.name).toBe(name);
  try {
    await expect(__test_deleteAllDatabases()).rejects.toThrow(
      'a connection the browser storage guard does not track is still open',
    );
  } finally {
    database.close();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }
});
