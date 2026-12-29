import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { equalFlat } from 'lib0/array';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';
import {
  canListStoredDatabases,
  deleteStoredDatabase,
  indexedDbAvailable,
  openExistingStoredDatabase,
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseExists,
  storedDatabaseName,
  storedDatabasesWithBase,
  storedDocumentCopy,
} from '@/lib/browser-storage/indexed-db';
import { mark } from '@/lib/perf';
import { isSystemDoc } from './is-system-doc';
import { lineageEpochEntries } from './server-sync-update';

const DOCUMENT_COPY_BASE = 'ydoc-v1';

const UPDATES_STORE_NAME = 'updates';
const CUSTOM_STORE_NAME = 'custom';
export const SERVER_SNAPSHOT_HASH_KEY = 'server-content-sha256';
export const SERVER_CONFIRMED_STATE_KEY = 'server-confirmed-state';

export function documentContentHash(doc: Y.Doc): Promise<string> {
  return sha256Hex(
    new TextEncoder().encode(
      JSON.stringify([
        doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) ?? null,
        doc.getText('source').toString(),
        doc.getXmlFragment('default').toString(),
      ]),
    ),
  );
}

function instrumentationDisabled(): boolean {
  return import.meta.env?.PROD === true;
}

export const UNKNOWN_BRANCH_SENTINEL = '_unknown_';

// precedent #project-scope-as-one-unit app-wide: keyed by the scoped name of the stored copy, and each write must stay awaitable across the switch that closed its page.
const closingWrites = new Map<StoredDatabaseName, Promise<void>>();

function trackClosingWrite(dbName: StoredDatabaseName, write: Promise<unknown>): void {
  const settled = Promise.allSettled([closingWrites.get(dbName), write]).then(() => {
    if (closingWrites.get(dbName) === settled) closingWrites.delete(dbName);
  });
  closingWrites.set(dbName, settled);
}

export function closingWritesSettled(dbName: StoredDatabaseName): Promise<void> {
  return closingWrites.get(dbName) ?? Promise.resolve();
}

export function isClientPersistenceOrigin(origin: unknown): boolean {
  return origin instanceof IndexeddbPersistence;
}

type LocalCopyLoad = 'loaded' | 'ended-before-load';

export type FullStateFlush = 'loaded-into-document' | 'stored-only';

class ClientPersistenceClearedError extends Error {
  constructor(dbName: string) {
    super(`client persistence ${dbName} was cleared, so its local copy is not written`);
    this.name = 'ClientPersistenceClearedError';
  }
}

export class ClientPersistenceClosedByBrowserError extends Error {
  constructor(dbName: string) {
    super(
      `client persistence ${dbName} was closed by the browser, so its local copy is not written`,
    );
    this.name = 'ClientPersistenceClosedByBrowserError';
  }
}

export class ClientPersistenceLineageMismatchError extends Error {
  readonly storedEpoch: string;
  readonly liveEpoch: string;

  constructor(dbName: string, storedEpoch: string, liveEpoch: string) {
    super(
      `client persistence ${dbName} holds lineage ${storedEpoch}, not ${liveEpoch}, so its local copy is not written`,
    );
    this.name = 'ClientPersistenceLineageMismatchError';
    this.storedEpoch = storedEpoch;
    this.liveEpoch = liveEpoch;
  }
}

export class StoredCopyChangedError extends Error {
  constructor(dbName: string) {
    super(`${dbName} was added to after it was read, so it is not deleted`);
    this.name = 'StoredCopyChangedError';
  }
}

export interface ClientPersistenceProvider {
  readonly whenSynced: Promise<LocalCopyLoad>;
  readonly synced: boolean;
  destroy(): Promise<void>;
  clearData(rowsRead?: readonly Uint8Array[]): Promise<void>;
  flushFullState(): Promise<FullStateFlush>;
  storeUpdate(
    update: Uint8Array,
    serverContentHash?: Promise<string>,
    confirmedServerState?: Uint8Array,
  ): Promise<void>;
  recordServerSnapshot?(snapshot: Uint8Array): Promise<void>;
  recordConfirmedServerState?(state: Uint8Array): Promise<void>;
}

interface CreateClientPersistenceArgs extends PeekStoredLineageEpochArgs {
  readonly storageScope: ScopedStorageScope;
  readonly doc: Y.Doc;
  readonly serverSnapshot?: Uint8Array;
}

type DatabaseLoad =
  | { readonly kind: 'loaded' }
  | { readonly kind: 'ended' }
  | { readonly kind: 'failed'; readonly error: unknown };

class ClientPersistenceImpl implements ClientPersistenceProvider {
  private readonly _idb: IndexeddbPersistence;
  private readonly _dbName: StoredDatabaseName;
  private readonly _databaseLoad: Promise<DatabaseLoad>;
  private _cleared = false;
  private _closedByAnotherTab = false;
  private _closedByBrowser = false;
  private _latestConfirmedState: Uint8Array | null = null;
  private _unwrittenConfirmedState: Uint8Array | null = null;
  private _confirmedStateWrites: Promise<void> = Promise.resolve();
  private _latestConfirmedStateWrite: Promise<void> = Promise.resolve();
  readonly whenSynced: Promise<LocalCopyLoad>;

  constructor(args: CreateClientPersistenceArgs) {
    const { documentPath, doc } = args;
    const dbName = clientPersistenceDbName(args);
    if (dbName === undefined)
      throw new Error('createClientPersistence: the storage scope names no brain or file');
    this._dbName = dbName;
    const start = instrumentationDisabled() ? 0 : performance.now();
    doc.on('update', this.confirmBeforeStoring);
    this._idb = storedDocumentCopy(this._dbName, doc);
    void this._idb._db.then(
      (db) => {
        db.addEventListener('versionchange', () => {
          this._closedByAnotherTab = true;
        });
        db.addEventListener('close', () => {
          this._closedByBrowser = true;
        });
      },
      () => undefined,
    );
    this._databaseLoad = this._idb.whenSynced.then(
      (): DatabaseLoad => ({ kind: 'loaded' }),
      (error: unknown): DatabaseLoad =>
        this._idb._destroyed ? { kind: 'ended' } : { kind: 'failed', error },
    );
    this.whenSynced = this._databaseLoad.then(async (load): Promise<LocalCopyLoad> => {
      if (load.kind === 'failed') throw load.error;
      if (load.kind === 'ended') return 'ended-before-load';
      if (args.serverSnapshot !== undefined) {
        await this.recordServerSnapshot(args.serverSnapshot);
      }
      if (!instrumentationDisabled()) {
        const end = performance.now();
        mark(
          'ok/pool/idb-whensynced',
          { documentPath, durationMs: Math.round((end - start) * 1000) / 1000 },
          { startTime: start, duration: end - start },
        );
      }
      return 'loaded';
    });
  }

  get synced(): boolean {
    return this._idb.synced;
  }

  async recordServerSnapshot(snapshot: Uint8Array): Promise<void> {
    const load = await this._databaseLoad;
    if (load.kind === 'failed') throw load.error;
    if (load.kind === 'ended') return;
    const serverDoc = new Y.Doc();
    try {
      Y.applyUpdate(serverDoc, snapshot);
      const confirmed = this.recordConfirmedServerState(Y.encodeSnapshot(Y.snapshot(serverDoc)));
      const hash = await documentContentHash(serverDoc);
      if (!this._idb._destroyed && !this._closedByAnotherTab)
        await this._idb.set(SERVER_SNAPSHOT_HASH_KEY, hash);
      await confirmed;
    } finally {
      serverDoc.destroy();
    }
  }

  recordConfirmedServerState(state: Uint8Array): Promise<void> {
    this._latestConfirmedState = withConfirmedState(this._latestConfirmedState, state);
    this._unwrittenConfirmedState = this._latestConfirmedState;
    const write = this._confirmedStateWrites.then(() => this.writeUnwrittenConfirmedState());
    this._confirmedStateWrites = write.catch(() => undefined);
    return write;
  }

  private readonly confirmBeforeStoring = (_update: Uint8Array, origin: unknown): void => {
    if (origin !== this._idb && this._idb.synced)
      this.writeUnwrittenConfirmedState().catch(() => undefined);
  };

  private writeUnwrittenConfirmedState(): Promise<void> {
    const state = this._unwrittenConfirmedState;
    if (state !== null) {
      this._unwrittenConfirmedState = null;
      this._latestConfirmedStateWrite = this.writeConfirmedState(state);
    }
    return this._latestConfirmedStateWrite;
  }

  private async writeConfirmedState(state: Uint8Array): Promise<void> {
    if (!this._idb.synced && (await this._databaseLoad).kind !== 'loaded') return;
    const db = this._idb.db;
    if (
      db === null ||
      this._cleared ||
      this._idb._destroyed ||
      this._closedByAnotherTab ||
      this._closedByBrowser
    )
      return;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([UPDATES_STORE_NAME, CUSTOM_STORE_NAME], 'readwrite');
      putConfirmedServerState(tx.objectStore(CUSTOM_STORE_NAME), state);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('confirmed server state write failed'));
      tx.onabort = () => reject(tx.error ?? new Error('confirmed server state write aborted'));
    });
  }

  async destroy(): Promise<void> {
    const start = instrumentationDisabled() ? 0 : performance.now();
    this._idb.doc.off('update', this.confirmBeforeStoring);
    try {
      await this._idb.destroy();
    } finally {
      if (!instrumentationDisabled()) {
        const end = performance.now();
        mark(
          'ok/pool/idb-destroy',
          { dbName: this._dbName, durationMs: Math.round((end - start) * 1000) / 1000 },
          { startTime: start, duration: end - start },
        );
      }
    }
  }

  async flushFullState(): Promise<FullStateFlush> {
    if (this._idb.db === null && !this._idb._destroyed) await this._databaseLoad;
    if (this._cleared) throw new ClientPersistenceClearedError(this._dbName);
    const db = this._idb._destroyed || this._closedByAnotherTab ? null : this._idb.db;
    if (db === null) {
      const fullState = Y.encodeStateAsUpdate(this._idb.doc);
      const written = await this.writeThroughOwnConnection(
        (updates, stored) => {
          const folded = updates.add(Y.mergeUpdates([...stored, fullState]));
          folded.onsuccess = () => updates.delete(IDBKeyRange.upperBound(folded.result, true));
        },
        undefined,
        this._latestConfirmedState ?? undefined,
      );
      return written === 'overtaken-by-delete' ? this.flushFullState() : 'stored-only';
    }
    if (this._closedByBrowser) throw new ClientPersistenceClosedByBrowserError(this._dbName);
    const idb = this._idb;
    const confirmedState = this._latestConfirmedState;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([UPDATES_STORE_NAME, CUSTOM_STORE_NAME], 'readwrite');
      const store = tx.objectStore(UPDATES_STORE_NAME);
      const getAllReq = store.getAll();
      getAllReq.onerror = () =>
        reject(getAllReq.error ?? new Error('flushFullState getAll failed'));
      getAllReq.onsuccess = () => {
        try {
          const rows = getAllReq.result as Uint8Array[];
          const conflict = versionConflict(rows, idb.doc);
          if (conflict !== null) {
            reject(
              new ClientPersistenceLineageMismatchError(
                this._dbName,
                conflict.stored,
                conflict.live,
              ),
            );
            tx.abort();
            return;
          }
          Y.transact(
            idb.doc,
            () => {
              for (const row of rows) Y.applyUpdate(idb.doc, row);
            },
            idb,
            false,
          );
          if (confirmedState !== null)
            putConfirmedServerState(tx.objectStore(CUSTOM_STORE_NAME), confirmedState);
          const addReq = store.add(Y.encodeStateAsUpdate(idb.doc));
          addReq.onerror = () => reject(addReq.error ?? new Error('flushFullState add failed'));
          addReq.onsuccess = () => {
            store.delete(IDBKeyRange.upperBound(addReq.result, true));
            if (typeof tx.commit === 'function') tx.commit();
          };
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          try {
            tx.abort();
          } catch {}
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('flushFullState transaction aborted'));
    });
    return this._closedByAnotherTab ? this.flushFullState() : 'loaded-into-document';
  }

  async storeUpdate(
    update: Uint8Array,
    serverContentHash?: Promise<string>,
    confirmedServerState?: Uint8Array,
  ): Promise<void> {
    if (this._cleared) return;
    const write = this.writeThroughOwnConnection(
      (updates) => updates.add(update),
      serverContentHash,
      confirmedServerState,
    );
    trackClosingWrite(this._dbName, write);
    await write;
  }

  private async writeThroughOwnConnection(
    write: (updates: IDBObjectStore, stored: Uint8Array[]) => void,
    serverContentHash?: Promise<string>,
    confirmedServerState?: Uint8Array,
  ): Promise<'written' | 'overtaken-by-delete'> {
    const db = await openStoreDatabase(this._dbName);
    let written: 'written' | 'overtaken-by-delete' = 'written';
    db.addEventListener('versionchange', () => {
      written = 'overtaken-by-delete';
    });
    try {
      const hash = await serverContentHash;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([UPDATES_STORE_NAME, CUSTOM_STORE_NAME], 'readwrite');
        const updates = tx.objectStore(UPDATES_STORE_NAME);
        const stored = updates.getAll();
        stored.onsuccess = () => {
          const rows = stored.result as Uint8Array[];
          const conflict = versionConflict(rows, this._idb.doc);
          if (conflict !== null) {
            reject(
              new ClientPersistenceLineageMismatchError(
                this._dbName,
                conflict.stored,
                conflict.live,
              ),
            );
            tx.abort();
            return;
          }
          write(updates, rows);
          const custom = tx.objectStore(CUSTOM_STORE_NAME);
          putConfirmedServerState(custom, confirmedServerState, (coversStored) => {
            if (coversStored && hash !== undefined) custom.put(hash, SERVER_SNAPSHOT_HASH_KEY);
          });
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('storeUpdate transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('storeUpdate transaction aborted'));
      });
      return written;
    } finally {
      db.close();
    }
  }

  async clearData(rowsRead?: readonly Uint8Array[]): Promise<void> {
    this._cleared = true;
    this._idb.doc.off('update', this.confirmBeforeStoring);
    const start = instrumentationDisabled() ? 0 : performance.now();
    try {
      await this._idb.destroy();
      await deleteCopyDatabase(this._dbName, rowsRead);
    } finally {
      if (!instrumentationDisabled()) {
        const end = performance.now();
        mark(
          'ok/pool/idb-cleardata',
          { dbName: this._dbName, durationMs: Math.round((end - start) * 1000) / 1000 },
          { startTime: start, duration: end - start },
        );
      }
    }
  }
}

function requestStoredCopyDeletion(dbName: StoredDatabaseName): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = deleteStoredDatabase(dbName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      console.warn(JSON.stringify({ event: 'ok-client-persistence-clear-blocked', dbName }));
    };
  });
}

function sameRows(rows: readonly Uint8Array[], others: readonly Uint8Array[]): boolean {
  return (
    rows.length === others.length && rows.every((row, index) => equalFlat(row, others[index] ?? []))
  );
}

export async function deleteCopyDatabase(
  dbName: StoredDatabaseName,
  rowsRead?: readonly Uint8Array[],
): Promise<void> {
  if (rowsRead === undefined) return requestStoredCopyDeletion(dbName);
  const db = await openExistingStoredDatabase(dbName);
  if (db === null) return;
  if (!db.objectStoreNames.contains(UPDATES_STORE_NAME)) {
    db.close();
    return requestStoredCopyDeletion(dbName);
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(UPDATES_STORE_NAME, 'readwrite');
    const rows = tx.objectStore(UPDATES_STORE_NAME).getAll();
    rows.onsuccess = () => {
      if (sameRows(rows.result as Uint8Array[], rowsRead))
        requestStoredCopyDeletion(dbName).then(resolve, reject);
      else reject(new StoredCopyChangedError(dbName));
      db.close();
    };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('checking the stored copy was aborted'));
    };
  });
}

export function createClientPersistence(
  args: CreateClientPersistenceArgs,
): ClientPersistenceProvider {
  return new ClientPersistenceImpl(args);
}

export interface PeekStoredLineageEpochArgs {
  readonly storageScope?: ScopedStorageScope;
  readonly branch: string;
  readonly documentPath: string;
}

export function clientPersistenceDbName(
  args: PeekStoredLineageEpochArgs,
): StoredDatabaseName | undefined {
  if (args.storageScope === undefined) return undefined;
  return storedDatabaseName(DOCUMENT_COPY_BASE, args.storageScope, [
    args.branch,
    args.documentPath,
  ]);
}

export interface AccountBoundCopy {
  readonly storageScope: ScopedStorageScope;
  readonly accountId: string;
  readonly branch: string;
  readonly documentPath: string;
}

function isDocumentCopyTail(tail: readonly string[]): tail is readonly [string, string] {
  return tail.length === 2;
}

export async function listAccountBoundCopies(
  storageScope: ScopedStorageScope,
  accountId: string,
): Promise<readonly AccountBoundCopy[]> {
  return (await storedDatabasesWithBase(DOCUMENT_COPY_BASE, storageScope))
    .flatMap(({ tail }) => {
      if (!isDocumentCopyTail(tail)) return [];
      const [branch, documentPath] = tail;
      return isSystemDoc(documentPath) ? [] : [{ storageScope, accountId, branch, documentPath }];
    })
    .sort(
      (a, b) => a.documentPath.localeCompare(b.documentPath) || a.branch.localeCompare(b.branch),
    );
}

export async function listDocumentCopyNames(
  storageScope: ScopedStorageScope,
  branch: string,
): Promise<readonly string[]> {
  return (await storedDatabasesWithBase(DOCUMENT_COPY_BASE, storageScope)).flatMap(({ tail }) =>
    isDocumentCopyTail(tail) && tail[0] === branch ? [tail[1]] : [],
  );
}

function putConfirmedServerState(
  custom: IDBObjectStore,
  state: Uint8Array | undefined,
  onCoverage?: (coversStored: boolean) => void,
): void {
  const read = custom.get(SERVER_CONFIRMED_STATE_KEY);
  read.onsuccess = () => {
    const storedBytes: Uint8Array | undefined = read.result;
    if (state === undefined) {
      onCoverage?.(storedBytes === undefined);
      return;
    }
    if (storedBytes === undefined) {
      custom.put(state, SERVER_CONFIRMED_STATE_KEY);
      onCoverage?.(true);
      return;
    }
    const writer = Y.decodeSnapshot(state);
    const own = Y.createSnapshot(Y.mergeDeleteSets([writer.ds]), new Map(writer.sv));
    const merged = mergeSnapshots(Y.decodeSnapshot(storedBytes), own);
    custom.put(Y.encodeSnapshot(merged), SERVER_CONFIRMED_STATE_KEY);
    onCoverage?.(Y.equalSnapshots(merged, own));
  };
}

export function mergeSnapshots(known: Y.Snapshot, added: Y.Snapshot): Y.Snapshot {
  const sv = new Map(known.sv);
  for (const [client, clock] of added.sv) sv.set(client, Math.max(clock, sv.get(client) ?? 0));
  return Y.createSnapshot(Y.mergeDeleteSets([known.ds, added.ds]), sv);
}

function withConfirmedState(known: Uint8Array | null, added: Uint8Array): Uint8Array {
  if (known === null) return added;
  return Y.encodeSnapshot(mergeSnapshots(Y.decodeSnapshot(known), Y.decodeSnapshot(added)));
}

function openStoreDatabase(dbName: StoredDatabaseName): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = openStoredDatabase(dbName);
    req.onupgradeneeded = () => {
      const created = req.result;
      if (!created.objectStoreNames.contains(UPDATES_STORE_NAME)) {
        created.createObjectStore(UPDATES_STORE_NAME, { autoIncrement: true });
      }
      if (!created.objectStoreNames.contains(CUSTOM_STORE_NAME)) {
        created.createObjectStore(CUSTOM_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function readBeforeSync(args: PeekStoredLineageEpochArgs) {
  const name = clientPersistenceDbName(args);
  if (name === undefined || !indexedDbAvailable()) return;
  const db = await openStoreDatabase(name);
  try {
    if (!db.objectStoreNames.contains(CUSTOM_STORE_NAME)) return;
    const { rows, state } = await new Promise<{ rows: Uint8Array[]; state: unknown }>(
      (resolve, reject) => {
        const tx = db.transaction([UPDATES_STORE_NAME, CUSTOM_STORE_NAME], 'readonly');
        const rows = tx.objectStore(UPDATES_STORE_NAME).getAll();
        const state = tx.objectStore(CUSTOM_STORE_NAME).get(SERVER_CONFIRMED_STATE_KEY);
        tx.oncomplete = () => resolve({ rows: rows.result, state: state.result });
        tx.onabort = () => reject(tx.error);
      },
    );
    if (!(state instanceof Uint8Array)) return;
    const confirmed = Y.decodeSnapshot(state);
    if (rows.some((row) => !Y.snapshotContainsUpdate(confirmed, row)))
      return { rows, confirmed: confirmed.sv };
  } finally {
    db.close();
  }
}

export async function peekStoredLineageEpoch(
  args: PeekStoredLineageEpochArgs,
): Promise<string | null> {
  const dbName = clientPersistenceDbName(args);
  if (dbName === undefined || !indexedDbAvailable()) return null;
  if (canListStoredDatabases() && !(await storedDatabaseExists(dbName))) return null;
  const db = await openStoreDatabase(dbName);
  try {
    if (!db.objectStoreNames.contains(UPDATES_STORE_NAME)) return null;
    const updates = await new Promise<Uint8Array[]>((resolve, reject) => {
      const tx = db.transaction(UPDATES_STORE_NAME, 'readonly');
      const getAll = tx.objectStore(UPDATES_STORE_NAME).getAll();
      getAll.onsuccess = () => resolve(getAll.result as Uint8Array[]);
      getAll.onerror = () => reject(getAll.error);
    });
    return lineageEpochOfRows(updates);
  } finally {
    db.close();
  }
}

export function lineageEpochOf(doc: Y.Doc): string | null {
  const epoch = doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  return typeof epoch === 'string' && epoch.length > 0 ? epoch : null;
}

function versionConflict(
  rows: readonly Uint8Array[],
  doc: Y.Doc,
): { readonly stored: string; readonly live: string } | null {
  const live = lineageEpochOf(doc);
  if (live === null) return null;
  for (const row of rows) {
    for (const { epoch, id } of lineageEpochEntries(row)) {
      if (epoch === live || Y.getState(doc.store, id.client) > id.clock) continue;
      return { stored: epoch, live };
    }
  }
  return null;
}

function lineageEpochOfRows(rows: readonly Uint8Array[]): string | null {
  if (rows.length === 0) return null;
  const scratch = new Y.Doc();
  try {
    Y.transact(scratch, () => {
      for (const row of rows) Y.applyUpdate(scratch, row);
    });
    return lineageEpochOf(scratch);
  } finally {
    scratch.destroy();
  }
}

export function captureStateVector(doc: Y.Doc): Uint8Array {
  return Y.encodeStateVector(doc);
}

export function computeUnsyncedUpdate(doc: Y.Doc, lastAckedSV: Uint8Array | null): Uint8Array {
  return lastAckedSV === null
    ? Y.encodeStateAsUpdate(doc)
    : Y.encodeStateAsUpdate(doc, lastAckedSV);
}

export function mergeStateVectors(a: Uint8Array | null, b: Uint8Array | null): Uint8Array | null {
  if (a === null) return b;
  if (b === null) return a;
  const mapA = Y.decodeStateVector(a);
  const mapB = Y.decodeStateVector(b);
  const merged = new Map<number, number>();
  for (const [clientID, clock] of mapA) merged.set(clientID, clock);
  for (const [clientID, clock] of mapB) {
    const existing = merged.get(clientID);
    if (existing === undefined || clock > existing) {
      merged.set(clientID, clock);
    }
  }
  return Y.encodeStateVector(merged);
}
