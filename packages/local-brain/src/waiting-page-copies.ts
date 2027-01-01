import { Buffer } from 'node:buffer';
import { statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { graphemePrefix, localIsoDate } from '@inkeep/openknowledge-core';
import {
  type HostNameRules,
  localDiskSegmentHazard,
  portableFilename,
} from '@inkeep/openknowledge-core/asset-naming';
import { safeFolderName } from '@inkeep/openknowledge-daemon';
import { tracedMkdir, tracedRm, tracedWriteFile } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import {
  BrainDbBusyError,
  dbErrorCode,
  isCorruptDatabase,
} from '@inkeep/openknowledge-sqlite-storage/db/errors';
import type { NodeBrainDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import { readStoredHeadInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/stored-head-read';
import {
  bindingWorkspaceId,
  docMappings,
  type LiveDocument,
  liveDocuments,
  type NativeBindingChoice,
  openBrainDatabaseForReading,
} from './cloud-database.ts';
import { pageFileReader } from './cloud-page-files.ts';
import { LOCAL_DISK_NAME_RULES } from './inventory.ts';
import { pendingProjectionDocs } from './projection-namespace.ts';
import { brainDatabasePath, deletedBrainCopiesDirectory } from './state-root.ts';

const PRIVATE_FOLDER = 0o700;
const PRIVATE_FILE = 0o600;
const NAME_MAX_BYTES = 255;
const BRAIN_NAME_UNITS = 60;

export interface SaveWaitingPagesOptions extends NativeBindingChoice {
  readonly brainId: string;
  readonly stateRoot: string;
  readonly at?: Date;
  readonly nameRules?: HostNameRules;
}

export type WaitingPagesSave =
  | {
      readonly kind: 'checked';
      readonly saved: { readonly folder: string; readonly pages: number } | null;
      readonly unread: string | null;
    }
  | { readonly kind: 'not-saved'; readonly detail: string };

interface WaitingPages {
  readonly folder: string;
  readonly brainName: string;
  readonly documents: readonly LiveDocument[];
  readonly folderHas: (document: LiveDocument, source: string) => Promise<boolean>;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const notSaved = (error: unknown): WaitingPagesSave => ({
  kind: 'not-saved',
  detail: errorDetail(error),
});

const unreadable = (error: unknown): WaitingPagesSave => ({
  kind: 'checked',
  saved: null,
  unread: errorDetail(error),
});

function mayBeReadLater(error: unknown): boolean {
  const code = dbErrorCode(error);
  return (
    error instanceof BrainDbBusyError ||
    (code !== undefined && code !== 'SQLITE_ERROR' && !isCorruptDatabase(error))
  );
}

async function waitingPagesOf(db: BrainDb, brainId: string): Promise<WaitingPages | null> {
  const waiting = new Set(
    await db.transaction((tx) => pendingProjectionDocs(tx, brainId), { mode: 'deferred' }),
  );
  if (waiting.size === 0) return null;
  const names = await readStoredBrainNames(db);
  const { rows } = await db.query<{ name: string; root_path: string }>(
    `SELECT b.name, l.root_path FROM ${names.brains} b
     JOIN local_projection_bindings l ON l.binding_id = b.${names.brainId}
     WHERE b.${names.brainId} = ?`,
    [brainId],
  );
  const { name, root_path: folder } = rows[0];
  const readFile = pageFileReader(
    folder,
    await docMappings(db, await bindingWorkspaceId(db, brainId)),
  );
  return {
    folder,
    brainName: name,
    documents: (await liveDocuments(db))
      .filter(({ docId }) => waiting.has(docId))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
    async folderHas(document, source) {
      const { onDisk } = (await readFile({ document, source })).observation;
      return onDisk.kind === 'file' && onDisk.content === 'same';
    },
  };
}

function readPage(db: BrainDb, { docId, epoch }: LiveDocument): Promise<string> {
  return db.transaction(
    (tx) =>
      readStoredHeadInTransaction(tx, parseDocId(docId), epoch, undefined, db.rebuildGuard).content,
    { mode: 'deferred' },
  );
}

async function takeFreeName(
  nameOf: (copy: number) => string,
  take: (path: string) => Promise<unknown>,
): Promise<string> {
  for (let copy = 1; ; copy += 1) {
    const path = nameOf(copy);
    try {
      await take(path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

function numbered(path: string, copy: number): string {
  if (copy === 1) return path;
  const extension = extname(path);
  return `${path.slice(0, path.length - extension.length)} ${copy}${extension}`;
}

function writableName(name: string, rules: HostNameRules): string {
  return localDiskSegmentHazard(name, rules) === null && Buffer.byteLength(name) <= NAME_MAX_BYTES
    ? name
    : safeFolderName(portableFilename(name));
}

function copiesFolder(stateRoot: string, { brainName, folder }: WaitingPages, at: Date) {
  const named = brainName.trim() === '' ? basename(folder) : brainName;
  return join(
    deletedBrainCopiesDirectory(stateRoot),
    `${graphemePrefix(safeFolderName(named), BRAIN_NAME_UNITS).trimEnd()} ${localIsoDate(at)}`,
  );
}

async function makeCopiesFolder(path: string): Promise<string> {
  await tracedMkdir(dirname(path), { recursive: true, mode: PRIVATE_FOLDER });
  return takeFreeName(
    (copy) => (copy === 1 ? path : `${path} ${copy}`),
    (free) => tracedMkdir(free, { mode: PRIVATE_FOLDER }),
  );
}

async function writeCopy(path: string, source: string): Promise<void> {
  await tracedMkdir(dirname(path), { recursive: true, mode: PRIVATE_FOLDER });
  await takeFreeName(
    (copy) => numbered(path, copy),
    (free) => tracedWriteFile(free, source, { flag: 'wx', mode: PRIVATE_FILE, flush: true }),
  );
}

async function copyPages(
  db: BrainDb,
  waiting: WaitingPages,
  copies: string,
  nameRules: HostNameRules,
): Promise<WaitingPagesSave> {
  let folder: string | undefined;
  let pages = 0;
  let unread: string | null = null;
  try {
    for (const document of waiting.documents) {
      let source: string;
      try {
        source = await readPage(db, document);
      } catch (error) {
        if (mayBeReadLater(error)) throw error;
        unread ??= errorDetail(error);
        continue;
      }
      if (await waiting.folderHas(document, source)) continue;
      folder ??= await makeCopiesFolder(copies);
      const names = document.path.split('/').map((name) => writableName(name, nameRules));
      await writeCopy(join(folder, ...names), source);
      pages += 1;
    }
  } catch (error) {
    if (folder !== undefined)
      await tracedRm(folder, { recursive: true, force: true }).catch(() => undefined);
    return notSaved(error);
  }
  return { kind: 'checked', saved: folder === undefined ? null : { folder, pages }, unread };
}

export async function saveWaitingPages({
  brainId,
  stateRoot,
  at = new Date(),
  nameRules = LOCAL_DISK_NAME_RULES,
  ...binding
}: SaveWaitingPagesOptions): Promise<WaitingPagesSave> {
  const database = brainDatabasePath(stateRoot, brainId);
  let db: NodeBrainDb;
  try {
    if (statSync(database, { throwIfNoEntry: false }) === undefined)
      return { kind: 'checked', saved: null, unread: 'The brain’s database is missing.' };
    db = await openBrainDatabaseForReading(database, binding);
  } catch (error) {
    return isCorruptDatabase(error) ? unreadable(error) : notSaved(error);
  }
  try {
    const waiting = await waitingPagesOf(db, brainId);
    return waiting === null
      ? { kind: 'checked', saved: null, unread: null }
      : await copyPages(db, waiting, copiesFolder(stateRoot, waiting, at), nameRules);
  } catch (error) {
    return mayBeReadLater(error) ? notSaved(error) : unreadable(error);
  } finally {
    db.close();
  }
}
