import { type BigIntStats, constants } from 'node:fs';
import { chmod, type FileHandle, lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  atomicTempPath,
  filesystemIdentity,
  isAtomicTempOf,
} from '@inkeep/openknowledge-core/server';
import {
  createNewFile,
  isDatalessFile,
  type PlacedFileVersion,
  verifyPlacedCopy,
} from '@inkeep/openknowledge-native-config';
import {
  AttachmentPutBackError,
  ContentTrashPutError,
  ContentTrashUnsettledError,
  getLogger,
  parseDocId,
  tracedCp,
  tracedFlush,
  tracedLink,
  tracedMkdir,
  tracedRename,
  tracedRm,
} from '@inkeep/openknowledge-server';
import type {
  AssetRecordDeleteResult,
  CatalogTrash,
  DocTombstone,
  TrashEntryRestoreRequest,
  TrashEntryRestoreResult,
} from '@inkeep/openknowledge-server/storage-runtime';
import {
  type BoundJournalRecord,
  type ByteJournalRecord,
  type HeldJournalRecord,
  isBound,
  type MovingJournalRecord,
  SqliteByteJournalRecords,
} from '@inkeep/openknowledge-sqlite-storage/byte-journal-records';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import {
  parseTrashEntryId,
  type TrashRowRef,
  trashEntryId,
} from '@inkeep/openknowledge-sqlite-storage/registry/catalog/trash';
import type { LocalAssetLane } from './asset-lane.ts';
import { LocalFilesUnsettledError } from './file-sync.ts';
import { isMissingPathError } from './locator.ts';
import { type OsTrash, PLATFORM_OS_TRASH, systemOsTrash } from './os-trash.ts';
import type { HeldName } from './projector.ts';

const REMOVE_TREE = { recursive: true, force: true } as const;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const log = getLogger('byte-journal');

export interface ByteJournalFileOps {
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly link: (from: string, to: string) => Promise<void>;
  readonly stage: (from: string, to: string) => Promise<void>;
  readonly copy: (
    from: string,
    to: string,
    opened: (identity: string) => Promise<void>,
  ) => Promise<void>;
  readonly flush: (path: string, root: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
}

const SYSTEM_FILE_OPS: ByteJournalFileOps = {
  rename: tracedRename,
  link: tracedLink,
  copy: async (from, to, opened) => {
    await using input = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const source = await input.stat();
    await using draft = await open(to, 'wx', 0o600);
    await opened(filesystemIdentity(await draft.stat({ bigint: true })));
    await draft.writeFile(input.createReadStream({ autoClose: false }));
    await draft.utimes(source.atime, source.mtime);
  },
  stage: async (from, to) => {
    await tracedCp(from, to, {
      errorOnExist: true,
      force: false,
      mode: constants.COPYFILE_EXCL,
      preserveTimestamps: true,
    });
  },
  flush: (path, root) => tracedFlush(path, () => flushToDrive(path, root)),
  unlink: tracedRm,
};

export interface ByteJournalFiles {
  withFilesSettled<T>(
    operation: () => Promise<T>,
    options?: {
      readonly tolerate?: (relPath: string) => boolean;
      readonly admitHeld?: (held: HeldName) => boolean;
      readonly action?: string;
    },
  ): Promise<T>;
}

export interface LocalByteJournalOptions {
  readonly db: BrainDb;
  readonly projectId: string;
  readonly folder: string;
  readonly stateDirectory: string;
  readonly files: ByteJournalFiles;
  readonly assets: Pick<LocalAssetLane, 'hold'>;
  readonly osTrash?: OsTrash;
  readonly fileOps?: Partial<ByteJournalFileOps>;
  readonly assertRestoreTarget: (path: string) => void;
  readonly assertDeleteSourceAtMove: (path: string) => void;
  readonly pauseAfterCatalogRestore?: () => void | Promise<void>;
  readonly onEntriesEnded?: () => void;
}

export interface ByteJournalLinkRefusal {
  readonly refuseSymlinkedRestore: (tombstone: DocTombstone) => Promise<void>;
  readonly assertPlacement: (path: string) => void;
  readonly refuseUnfollowedLink: (path: string) => void;
}

type Relocation = 'renamed' | 'copied';

type Placement = 'returned' | 'missing' | 'blocked';

type RowOutcome = Placement | 'gone' | 'abandoned' | 'kept' | 'handed-off' | 'deferred' | 'failed';

type HandoffReason = 'moved' | 'unavailable' | 'failed' | 'timed-out' | 'no-helper';

interface HandoffPass {
  readonly osTrash: OsTrash | undefined;
  systemTrash: 'ready' | 'unavailable' | 'timed-out';
}

type HeldBoundRecord = HeldJournalRecord & { readonly deletedAt: number };

type PassHandoffs = 'hand-off' | 'defer';

class RestoreConflict extends Error {
  readonly reason: 'occupied' | 'unverified';

  constructor(reason: 'occupied' | 'unverified') {
    super(
      reason === 'occupied'
        ? 'Returning the file would overwrite a file the journal does not know'
        : 'The returned copy of the file could not be verified against the journal',
    );
    this.name = 'RestoreConflict';
    this.reason = reason;
  }
}

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export function failureOf(error: unknown) {
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    errorCode: errnoOf(error),
  };
}

async function lstatOf(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  return (await lstatOf(path)) !== undefined;
}

async function flushToDrive(path: string, root: string): Promise<void> {
  if (process.platform === 'win32') return flushWindowsFile(path);
  for (let at = path; ; at = dirname(at)) {
    await using handle = await open(at, constants.O_RDONLY);
    await handle.sync();
    if (at === root) return;
  }
}

async function flushWindowsFile(path: string): Promise<void> {
  const { mode } = await lstat(path);
  const writable = mode | constants.S_IWUSR;
  if (mode !== writable) await chmod(path, writable);
  try {
    await using handle = await open(path, constants.O_RDWR);
    await handle.sync();
  } finally {
    if (mode !== writable) await chmod(path, mode);
  }
}

function sameFileVersion(expected: PlacedFileVersion, actual: BigIntStats | undefined): boolean {
  return (
    actual?.isFile() === true &&
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.size === actual.size &&
    expected.mtimeNs === actual.mtimeNs &&
    expected.ctimeNs === actual.ctimeNs
  );
}

async function readBlock(handle: FileHandle, buffer: Buffer, length: number): Promise<boolean> {
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, null);
    if (bytesRead === 0) return false;
    filled += bytesRead;
  }
  return true;
}

async function filesOfOneSize(from: string, to: string) {
  const [source, copy] = await Promise.all([lstatOf(from), lstatOf(to)]);
  return source?.isFile() === true && copy?.isFile() === true && source.size === copy.size
    ? { source, copy }
    : undefined;
}

async function pathsStillLeadTo(
  files: { readonly source: BigIntStats; readonly copy: BigIntStats },
  from: string,
  to: string,
): Promise<boolean> {
  return (
    sameFileVersion(files.source, await lstatOf(from)) &&
    sameFileVersion(files.copy, await lstatOf(to))
  );
}

async function holdSameBytes(
  from: string,
  to: string,
  source: BigIntStats,
  copy: BigIntStats,
): Promise<boolean> {
  if (process.platform === 'win32')
    return (
      (await verifyPlacedCopy({ path: from, version: source }, { path: to, version: copy })) !==
      null
    );
  return matchesStoredPrefix(from, to, source, copy);
}

async function matchesStoredPrefix(
  from: string,
  to: string,
  source: BigIntStats,
  copy: BigIntStats,
): Promise<boolean> {
  if (process.platform !== 'win32' && !constants.O_NOFOLLOW)
    throw new Error('Non-following file reads are unavailable');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  await using original = await open(from, flags);
  await using placed = await open(to, flags);
  const unchanged = async () =>
    sameFileVersion(source, await original.stat({ bigint: true })) &&
    sameFileVersion(copy, await placed.stat({ bigint: true }));
  if (!(await unchanged())) return false;

  const left = Buffer.allocUnsafe(64 * 1024);
  const right = Buffer.allocUnsafe(left.length);
  for (let remaining = copy.size; remaining > 0n; ) {
    const length = remaining < BigInt(left.length) ? Number(remaining) : left.length;
    if (
      !(await readBlock(original, left, length)) ||
      !(await readBlock(placed, right, length)) ||
      !left.subarray(0, length).equals(right.subarray(0, length))
    )
      return false;
    remaining -= BigInt(length);
  }
  return (
    (copy.size < source.size || (await original.read(left, 0, 1, null)).bytesRead === 0) &&
    (await placed.read(right, 0, 1, null)).bytesRead === 0 &&
    (await unchanged())
  );
}

async function removeDraft(from: string, source: BigIntStats, path: string, identity: string) {
  const copy = await lstatOf(path);
  if (
    copy?.isFile() &&
    filesystemIdentity(copy) === identity &&
    (await matchesStoredPrefix(from, path, source, copy)) &&
    (await pathsStillLeadTo({ source, copy }, from, path))
  )
    await tracedRm(path);
}

async function measure(
  path: string,
): Promise<{ readonly identity: string; readonly bytes: number } | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (stat.isDirectory()) return undefined;
    return { identity: filesystemIdentity(stat), bytes: Number(stat.size) };
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

async function identityOf(path: string): Promise<string | undefined> {
  return (await measure(path))?.identity;
}

function nothingDeleted(cause: unknown): never {
  if (cause instanceof ContentTrashPutError || cause instanceof AttachmentPutBackError) throw cause;
  throw new ContentTrashPutError(cause);
}

function tombstoneOf(ref: TrashRowRef): DocTombstone | undefined {
  if (ref.kind === 'doc') return { scope: 'doc', id: parseDocId(ref.id), deletedAt: ref.deletedAt };
  if (ref.kind === 'folder')
    return { scope: 'subtree', folderId: ref.id, deletedAt: ref.deletedAt };
  return undefined;
}

export class LocalByteJournal {
  readonly #options: LocalByteJournalOptions;
  readonly #records: SqliteByteJournalRecords;
  readonly #fileOps: ByteJournalFileOps;
  readonly #folder: string;
  readonly #stateDirectory: string;
  readonly #root: string;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #passes = new Set<Promise<unknown>>();
  #links: ByteJournalLinkRefusal | undefined;
  readonly #blocked = new Map<string, () => void>();
  #removals: HandoffPass | undefined;
  #sweep: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: LocalByteJournalOptions) {
    this.#options = options;
    this.#records = new SqliteByteJournalRecords(options.db, options.projectId);
    this.#fileOps = { ...SYSTEM_FILE_OPS, ...options.fileOps };
    this.#folder = resolve(options.folder);
    this.#stateDirectory = resolve(options.stateDirectory);
    this.#root = join(this.#stateDirectory, 'trash');
  }

  async start(): Promise<void> {
    await this.#reconcile('defer');
    this.#inBackground();
    if (this.#closed || this.#sweep !== undefined) return;
    this.#sweep = setInterval(() => this.#inBackground(), SWEEP_INTERVAL_MS);
    this.#sweep.unref?.();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#sweep);
    this.#sweep = undefined;
    await Promise.allSettled(this.#passes);
    for (const release of this.#blocked.values()) release();
    this.#blocked.clear();
  }

  async reconcile(): Promise<void> {
    await this.#reconcile();
  }

  #inBackground(): void {
    if (this.#closed) return;
    this.#reconcile().catch((error: unknown) => {
      log.warn(failureOf(error), 'Could not run a byte journal pass; the hourly sweep tries again');
    });
  }

  decorate(inner: CatalogTrash, links?: ByteJournalLinkRefusal): CatalogTrash {
    this.#links = links;
    return {
      lifetimeMs: inner.lifetimeMs,
      list: async () => {
        const [entries, rows] = await Promise.all([inner.list(), this.#records.list()]);
        const sizes = new Map<string, number>();
        for (const row of rows)
          if (row.deletedAt !== null)
            sizes.set(
              trashEntryId({ kind: 'asset', id: row.assetId, deletedAt: row.deletedAt }),
              row.byteLength,
            );
        return entries.map((entry) => {
          const bytes = sizes.get(entry.id);
          return bytes === undefined ? entry : { ...entry, bytes };
        });
      },
      restore: (request) => this.#restore(inner, request),
      deleteForGood: async (request) => {
        const result = await inner.deleteForGood(request);
        this.#options.onEntriesEnded?.();
        await this.#reconcile();
        return result;
      },
      empty: async (request) => {
        const result = await inner.empty(request);
        this.#options.onEntriesEnded?.();
        await this.#reconcile();
        return result;
      },
    };
  }

  async deleteAsset(
    path: string,
    assetId: string,
    run: () => Promise<AssetRecordDeleteResult>,
    assertAtMove?: () => void,
  ): Promise<AssetRecordDeleteResult> {
    const release = await this.#options.assets.hold(path);
    try {
      return await this.#exclusive(assetId, async () => {
        for (const pending of await this.#records.forAsset(assetId))
          if (pending.deletedAt === null) await this.#settle(pending.journalId, this.#pass());
        const unlanded: ByteJournalRecord[] = [];
        for (const row of await this.#records.forAsset(assetId))
          if (await this.#stillStored(row).catch(nothingDeleted)) unlanded.push(row);
        if (unlanded.length > 0) {
          const result = await run();
          if (result.ok)
            for (const row of unlanded) await this.#settle(row.journalId, this.#pass());
          return result;
        }
        const held = isDatalessFile(this.#contentPath(path))
          ? undefined
          : await this.#moveInAsset(assetId, null, path, assertAtMove).catch(nothingDeleted);
        if (held === undefined) return run();
        let result: AssetRecordDeleteResult;
        try {
          result = await run();
        } catch (error) {
          await this.#putBack(held, error);
          throw error;
        }
        if (!result.ok) {
          await this.#putBack(held, result);
          return result;
        }
        const ref =
          result.trashEntryId === undefined ? undefined : parseTrashEntryId(result.trashEntryId);
        if (ref !== undefined) await this.#records.bind(held.journalId, ref.deletedAt);
        await this.#settle(held.journalId, this.#pass());
        return result;
      });
    } finally {
      release();
    }
  }

  async attachmentsPending(entryId: string): Promise<number> {
    const ref = parseTrashEntryId(entryId);
    return ref?.kind === 'folder' ? this.#records.awaitingRemovalUnder(ref.id, ref.deletedAt) : 0;
  }

  takeRemoved(entry: {
    readonly assetId: string;
    readonly relPath: string;
  }): Promise<'taken' | 'left'> {
    return this.#exclusive(entry.assetId, async () => {
      const state = await this.#records.removedState(entry.assetId, this.#now());
      if (state.kind === 'live') return 'left';
      const deletedAt = state.kind === 'deleted' ? state.deletedAt : null;
      const found =
        deletedAt === null ? undefined : await this.#records.entry(entry.assetId, deletedAt);
      const existing = found?.stage === 'moving' ? await this.#recoverMove(found) : found;
      if (existing !== undefined && (await this.#stillStored(existing))) {
        await this.#clearCopied(entry.relPath, this.#storedPath(existing));
        return 'taken';
      }
      const held = await this.#moveInAsset(entry.assetId, deletedAt, entry.relPath);
      if (held === undefined) return 'left';
      if (state.kind === 'erased' || !state.restorable) {
        this.#removals ??= this.#pass();
        await this.#settle(held.journalId, this.#removals);
      }
      return 'taken';
    });
  }

  async #moveInAsset(
    assetId: string,
    deletedAt: number | null,
    relPath: string,
    assertAtMove?: () => void,
  ): Promise<HeldJournalRecord | undefined> {
    const source = this.#contentPath(relPath);
    const measured = await measure(source);
    if (measured === undefined) return undefined;
    const record: MovingJournalRecord = {
      journalId: generateResourceId('trashEntry'),
      assetId,
      deletedAt,
      originPath: relPath,
      stage: 'moving',
      storedLeaf: basename(source),
      sourceIdentity: measured.identity,
      restoreIdentity: null,
      byteLength: measured.bytes,
      movedAt: this.#now(),
    };
    return this.#moveIn(record, source, assertAtMove);
  }

  #now(): number {
    return this.#options.db.now();
  }

  #pass(): HandoffPass {
    const osTrash =
      this.#options.osTrash ??
      (PLATFORM_OS_TRASH[process.platform] === undefined ? undefined : systemOsTrash);
    return { osTrash, systemTrash: 'ready' };
  }

  async #exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const run = (this.#locks.get(key) ?? Promise.resolve()).then(operation);
    const released = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(key, released);
    try {
      return await run;
    } finally {
      if (this.#locks.get(key) === released) this.#locks.delete(key);
    }
  }

  #contentPath(path: string): string {
    const absolute = resolve(this.#folder, path);
    const within = relative(this.#folder, absolute);
    if (within === '' || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within))
      throw new Error('Journal path escapes the project folder');
    return absolute;
  }

  #entryDirectory(journalId: string): string {
    return join(this.#root, journalId);
  }

  #stagingPath(journalId: string): string {
    return join(this.#root, `.staging-${journalId}`);
  }

  #storedPath(record: ByteJournalRecord): string {
    return join(this.#entryDirectory(record.journalId), record.storedLeaf);
  }

  #reconcile(handoffs: PassHandoffs = 'hand-off'): Promise<ReadonlyMap<string, RowOutcome>> {
    const running = (async () => {
      const outcomes = new Map<string, RowOutcome>();
      const pass = this.#pass();
      if (handoffs === 'defer') pass.systemTrash = 'timed-out';
      else this.#removals = pass;
      for (const record of await this.#records.list()) {
        if (this.#closed) break;
        const outcome = await this.#exclusive(record.assetId, () =>
          this.#settle(record.journalId, pass),
        ).catch((error: unknown): RowOutcome => {
          log.warn(
            failureOf(error),
            'Could not settle a byte journal row; the next pass tries again',
          );
          return 'failed';
        });
        outcomes.set(record.journalId, outcome);
      }
      return outcomes;
    })();
    this.#passes.add(running);
    void running.finally(() => this.#passes.delete(running)).catch(() => undefined);
    return running;
  }

  async #settle(journalId: string, pass: HandoffPass): Promise<RowOutcome> {
    const found = await this.#records.get(journalId);
    if (found === undefined) return 'gone';
    const record = found.stage === 'moving' ? await this.#recoverMove(found) : found;
    if (record === undefined) return 'abandoned';
    if (isBound(record)) return this.#settleBound(record, pass);
    const state = await this.#records.unboundCatalogState(record);
    if (state.kind === 'erased') return this.#handOff(record, pass);
    if (state.kind !== 'deleted') return this.#place(record, record.originPath);
    await this.#records.bind(record.journalId, state.deletedAt);
    this.#release(record.journalId);
    return this.#settleBound({ ...record, deletedAt: state.deletedAt }, pass);
  }

  async #settleBound(record: HeldBoundRecord, pass: HandoffPass): Promise<RowOutcome> {
    const state = await this.#records.catalogState(record, this.#now());
    switch (state.kind) {
      case 'restorable':
        return 'kept';
      case 'live':
        return this.#place(record, state.path);
      case 'redeleted':
        if (!(await this.#stillStored(record))) return 'gone';
        await this.#records.rebind(record.journalId, record.deletedAt, state.deletedAt);
        this.#release(record.journalId);
        return this.#settleBound({ ...record, deletedAt: state.deletedAt }, pass);
      case 'due':
      case 'erased':
        return this.#handOff(record, pass);
      default:
        throw new Error(`unhandled catalog state: ${String(state satisfies never)}`);
    }
  }

  async #recoverMove(record: MovingJournalRecord): Promise<HeldJournalRecord | undefined> {
    await tracedRm(this.#stagingPath(record.journalId), REMOVE_TREE);
    if (!(await this.#stillStored(record))) return undefined;
    await this.#clearInterruptedSource(record, this.#storedPath(record));
    await this.#records.markHeld(record.journalId);
    log.warn({}, 'Finished a move whose file had reached the journal');
    return { ...record, stage: 'held', sourceIdentity: null };
  }

  async #stillStored(record: ByteJournalRecord): Promise<boolean> {
    if (await exists(this.#storedPath(record))) return true;
    await this.#forget(record);
    log.warn({}, 'Dropped a journal row that no longer holds a file');
    return false;
  }

  async #moveIn(
    record: MovingJournalRecord,
    source: string,
    assertAtMove?: () => void,
  ): Promise<HeldJournalRecord> {
    await this.#records.insert(record);
    const stored = this.#storedPath(record);
    let relocation: Relocation;
    try {
      await tracedMkdir(this.#entryDirectory(record.journalId), { recursive: true, mode: 0o700 });
      if ((await identityOf(source)) !== record.sourceIdentity)
        throw new Error('The item changed after the journal measured it, so it was not moved');
      assertAtMove?.();
      this.#options.assertDeleteSourceAtMove(record.originPath);
      relocation = await this.#relocate(source, stored, this.#stagingPath(record.journalId));
    } catch (error) {
      await this.#forget(record);
      throw error;
    }
    if (relocation === 'copied') {
      try {
        await this.#fileOps.flush(stored, this.#stateDirectory);
        if (!(await this.#clearCopied(record.originPath, stored)))
          log.warn(
            {},
            'A cross-volume move left the file in place because it changed after the copy',
          );
      } catch (error) {
        if (await exists(source)) {
          await this.#forget(record);
          throw error;
        }
        await this.#putBack(await this.#markHeld(record, source), error);
        throw error;
      }
    }
    return this.#markHeld(record, source);
  }

  async #markHeld(record: MovingJournalRecord, source: string): Promise<HeldJournalRecord> {
    try {
      await this.#records.markHeld(record.journalId);
    } catch (error) {
      throw (await exists(source)) ? error : new AttachmentPutBackError(error);
    }
    return { ...record, stage: 'held', sourceIdentity: null };
  }

  async #putBack(record: HeldJournalRecord, cause: unknown): Promise<void> {
    let placed: Placement;
    try {
      placed = await this.#place(record, record.originPath);
    } catch (error) {
      log.error(
        failureOf(error),
        'Could not put back an attachment whose delete failed; the journal keeps it',
      );
      throw new AttachmentPutBackError(cause);
    }
    if (placed !== 'returned') throw new AttachmentPutBackError(cause);
  }

  async #relocate(from: string, to: string, staging: string): Promise<Relocation> {
    try {
      await this.#fileOps.rename(from, to);
      return 'renamed';
    } catch (error) {
      if (errnoOf(error) !== 'EXDEV') throw error;
    }
    await tracedRm(staging, REMOVE_TREE);
    try {
      await this.#fileOps.stage(from, staging);
      await this.#fileOps.flush(staging, this.#stateDirectory);
      await this.#fileOps.rename(staging, to);
    } finally {
      await tracedRm(staging, REMOVE_TREE);
    }
    return 'copied';
  }

  async #safelyHeldAt(from: string, to: string, root: string, identity: string | null = null) {
    const pair = await filesOfOneSize(from, to);
    if (pair === undefined) return undefined;
    if (identity === filesystemIdentity(pair.copy) && pair.source.mode !== pair.copy.mode) {
      await using copy = await open(to, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (!sameFileVersion(pair.copy, await copy.stat({ bigint: true }))) return undefined;
      await copy.chmod(Number(pair.source.mode & 0o777n));
    }
    await this.#fileOps.flush(to, root);
    const files = await filesOfOneSize(from, to);
    return files !== undefined && (await holdSameBytes(from, to, files.source, files.copy))
      ? files
      : undefined;
  }

  async #clearCopied(relPath: string, stored: string): Promise<boolean> {
    const source = this.#contentPath(relPath);
    const held = await this.#safelyHeldAt(source, stored, this.#stateDirectory);
    if (held === undefined || !(await pathsStillLeadTo(held, source, stored)))
      return !(await exists(source));
    this.#options.assertDeleteSourceAtMove(relPath);
    try {
      await this.#fileOps.unlink(source);
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw error;
    }
    return true;
  }

  async #clearInterruptedSource(record: MovingJournalRecord, stored: string): Promise<void> {
    if (record.sourceIdentity === null) return;
    try {
      if ((await identityOf(this.#contentPath(record.originPath))) !== record.sourceIdentity)
        return;
      const cleared = await this.#clearCopied(record.originPath, stored);
      log.warn(
        { cleared },
        'Removed the copied original file of a cross-volume move that stopped before removing it',
      );
    } catch (error) {
      log.warn(
        failureOf(error),
        'Could not remove the original file of an interrupted cross-volume move; it stays in the brain beside the copy in the journal',
      );
    }
  }

  async #place(record: HeldJournalRecord, destinationPath: string): Promise<Placement> {
    const destination = this.#contentPath(destinationPath);
    const stored = this.#storedPath(record);
    if (!(await exists(stored))) {
      const returned =
        record.restoreIdentity !== null &&
        (await identityOf(destination)) === record.restoreIdentity;
      await this.#forgetSettled(record);
      return returned ? 'returned' : 'missing';
    }
    this.#options.assertRestoreTarget(destinationPath);
    this.#links?.assertPlacement(destinationPath);
    await tracedMkdir(dirname(destination), { recursive: true });
    try {
      await this.#mergeInto(stored, destination, record);
    } catch (error) {
      if (!(error instanceof RestoreConflict)) throw error;
      log.warn(
        {},
        error.reason === 'occupied'
          ? 'Kept a file in the journal because a file the journal does not know sits where it belongs'
          : 'Kept a file in the journal because its returned copy could not be verified',
      );
      if (!this.#blocked.has(record.journalId))
        this.#blocked.set(record.journalId, await this.#options.assets.hold(destinationPath));
      return 'blocked';
    }
    await this.#forgetSettled(record);
    return 'returned';
  }

  async #mergeInto(from: string, to: string, record: HeldJournalRecord): Promise<void> {
    const source = await lstat(from, { bigint: true });
    const stem = `.ok-restore-${record.journalId}`;
    if (record.restoreIdentity !== null && record.restoreIdentity !== filesystemIdentity(source)) {
      for (const name of await readdir(dirname(to))) {
        if (!isAtomicTempOf(name, stem)) continue;
        await removeDraft(from, source, join(dirname(to), name), record.restoreIdentity);
      }
    }
    let identity = record.restoreIdentity;
    const found = await lstatOf(to);
    if (found === undefined) {
      await this.#records.expectRestoreIdentity(record.journalId, filesystemIdentity(source));
      const created = await this.#create(from, to, source, record.journalId, stem);
      if (created === 'placed') {
        if (source.isFile()) await this.#fileOps.flush(to, this.#folder);
        return;
      }
      identity = created.identity;
    }
    const arrived = await this.#safelyHeldAt(from, to, this.#folder, identity);
    if (arrived !== undefined) {
      await this.#records.expectRestoreIdentity(record.journalId, filesystemIdentity(arrived.copy));
      if (await pathsStillLeadTo(arrived, from, to)) return;
    }
    const ours =
      found === undefined ||
      (record.restoreIdentity === filesystemIdentity(found) &&
        record.restoreIdentity !== filesystemIdentity(source));
    throw new RestoreConflict(ours ? 'unverified' : 'occupied');
  }

  async #create(
    from: string,
    to: string,
    source: BigIntStats,
    journalId: string,
    stem: string,
  ): Promise<'placed' | { identity: string }> {
    try {
      await (source.isFile() ? this.#fileOps.link : this.#fileOps.rename)(from, to);
      return 'placed';
    } catch (error) {
      if (errnoOf(error) === 'EEXIST') throw new RestoreConflict('occupied');
      if (!source.isFile()) throw error;
    }
    const draft = atomicTempPath(join(dirname(to), stem));
    let identity: string | undefined;
    try {
      await this.#fileOps.copy(from, draft, async (created) => {
        identity = created;
        await this.#records.expectRestoreIdentity(journalId, created);
      });
      await this.#fileOps.flush(draft, this.#folder);
      if (identity === undefined || (await identityOf(draft)) !== identity)
        throw new RestoreConflict('unverified');
      await tracedRename(draft, to, async () => {
        if (!createNewFile(draft, to)) throw new RestoreConflict('occupied');
      });
      return { identity };
    } catch (error) {
      if (identity !== undefined)
        await removeDraft(from, source, draft, identity).catch((cleanupError: unknown) => {
          log.warn(failureOf(cleanupError), 'Could not remove a failed attachment restore draft');
        });
      throw error;
    }
  }

  async #handOff(record: ByteJournalRecord, pass: HandoffPass): Promise<RowOutcome> {
    if (pass.systemTrash === 'timed-out') return 'deferred';
    const stored = this.#storedPath(record);
    const held = await exists(stored);
    const { fate, reason } = held
      ? await this.#toSystemTrash(stored, pass)
      : ({ fate: 'deleted', reason: 'unavailable' } as const);
    await this.#forget(record);
    log.info(
      { event: 'byte-journal.erase', fate, reason, bytes: held ? record.byteLength : 0 },
      'A trash entry ended and its stored file left the journal',
    );
    return 'handed-off';
  }

  async #toSystemTrash(
    stored: string,
    pass: HandoffPass,
  ): Promise<{ readonly fate: 'system-trash' | 'deleted'; readonly reason: HandoffReason }> {
    if (pass.osTrash === undefined) return { fate: 'deleted', reason: 'no-helper' };
    if (pass.systemTrash !== 'ready') return { fate: 'deleted', reason: pass.systemTrash };
    const outcome = await pass.osTrash(stored);
    if (outcome.kind === 'moved') return { fate: 'system-trash', reason: 'moved' };
    if (outcome.kind !== 'failed') pass.systemTrash = outcome.kind;
    if (outcome.kind !== 'unavailable')
      log.warn(
        { helper: outcome.helper, ...failureOf(outcome.error) },
        outcome.kind === 'failed'
          ? 'Could not move an ended trash entry to the system trash; deleting it'
          : 'The system trash timed out on an ended trash entry; deleting it',
      );
    return { fate: 'deleted', reason: outcome.kind };
  }

  #release(journalId: string): void {
    this.#blocked.get(journalId)?.();
    this.#blocked.delete(journalId);
  }

  async #forget(record: ByteJournalRecord): Promise<void> {
    this.#release(record.journalId);
    await tracedRm(this.#entryDirectory(record.journalId), REMOVE_TREE);
    await tracedRm(this.#stagingPath(record.journalId), REMOVE_TREE);
    await this.#records.remove(record.journalId);
  }

  async #forgetSettled(record: ByteJournalRecord): Promise<void> {
    try {
      await this.#forget(record);
    } catch (error) {
      log.warn(
        failureOf(error),
        'Could not clear the journal row of a settled file; the next pass tries again',
      );
    }
  }

  async #entryRows(ref: TrashRowRef | undefined): Promise<readonly BoundJournalRecord[]> {
    if (ref === undefined || ref.kind === 'doc') return [];
    if (ref.kind === 'folder') return this.#records.deletedUnder(ref.id, ref.deletedAt);
    const row = await this.#records.entry(ref.id, ref.deletedAt);
    return row === undefined ? [] : [row];
  }

  async #restore(
    inner: CatalogTrash,
    request: TrashEntryRestoreRequest,
  ): Promise<TrashEntryRestoreResult> {
    const ref = parseTrashEntryId(request.entryId);
    const tombstone = ref === undefined ? undefined : tombstoneOf(ref);
    const refuseSymlinked = this.#links?.refuseSymlinkedRestore;
    if (tombstone !== undefined && refuseSymlinked !== undefined) await refuseSymlinked(tombstone);
    return this.#options.files
      .withFilesSettled<TrashEntryRestoreResult>(
        async () => {
          const rows = await this.#entryRows(ref);
          if (ref?.kind === 'asset')
            for (const row of rows) this.#links?.refuseUnfollowedLink(row.originPath);
          const result = await inner.restore(request);
          if (!result.ok) return result;
          await this.#options.pauseAfterCatalogRestore?.();
          const outcomes = await this.#reconcile('defer');
          for (const row of rows) {
            const outcome = outcomes.get(row.journalId);
            if (outcome === 'returned') continue;
            if (outcome === 'missing' || (await this.#records.get(row.journalId)) !== undefined)
              return { ...result, bytesMissing: true };
            if (ref?.kind === 'folder') {
              const state = await this.#records.catalogState(row, this.#now());
              if (
                state.kind === 'live' &&
                (await measure(this.#contentPath(state.path))) === undefined
              )
                return { ...result, bytesMissing: true };
            }
          }
          const fileMissing =
            ref?.kind === 'asset' &&
            (await measure(this.#contentPath(result.restoredPath))) === undefined;
          return fileMissing ? { ...result, bytesMissing: true } : result;
        },
        {
          action: 'Restoring from the trash',
          ...(refuseSymlinked === undefined
            ? {}
            : { admitHeld: (held: HeldName) => held.hazard === 'symlink' }),
        },
      )
      .then(
        (result) => {
          if (result.ok) this.#inBackground();
          return result;
        },
        (error: unknown) => {
          throw error instanceof LocalFilesUnsettledError
            ? new ContentTrashUnsettledError(error.reason)
            : error;
        },
      );
  }
}
