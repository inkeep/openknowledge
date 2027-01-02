import { createHash } from 'node:crypto';
import {
  carryLocalPrincipalId,
  documentSourceBytes,
  isReservedConfigSegment,
  locateServedSkillPath,
  SkillLockEntrySchema,
} from '@inkeep/openknowledge-core';
import { ARCHIVE_MAX_TEXT_BYTES } from '@inkeep/openknowledge-core/cloud-constants';
import type { CloudConvertInclude } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  IMPORT_COMMENT_TARGET_MAX_BYTES,
  IMPORT_RECORD_SCHEMAS,
} from '@inkeep/openknowledge-core/public-api/import-records';
import { sourceWithoutCredentials } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { seedEmptyFragment, stageFileContentInto } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContentInto } from '@inkeep/openknowledge-server/text-only-write';
import {
  BRAIN_IMPORT_FORMAT_VERSION,
  type BrainImportBatch,
  type BrainImportCounts,
  type BrainImportManifest,
  type BrainImportRow,
  type BrainImportTable,
  currentMigrationTag,
  DEFAULT_IMPORT_BATCH_BYTES,
  documentIdsByName,
  encodeImportValue,
  exportBrainImportBatches,
  ImportBatchWriter,
  type ImportedDocumentDisposition,
  type ImportedDocumentSize,
  importedDocumentDisposition,
  importSourceVersion,
  orderedImportRows,
  readSourceMigrationTag,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import {
  type ImportedNameKind,
  isImportablePath,
} from '@inkeep/openknowledge-sqlite-storage/brain-import/names';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { type NodeBrainDb, openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { ROOT_PARENT_SENTINEL } from '@inkeep/openknowledge-sqlite-storage/db/schema';
import { PAYLOAD_CHUNK_BYTES } from '@inkeep/openknowledge-sqlite-storage/db/storage-limits';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
} from '@inkeep/openknowledge-sqlite-storage/db/writer-attribution';
import { encodeArtifactVersionId } from '@inkeep/openknowledge-sqlite-storage/history/version-id';
import { binaryManifest } from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { documentStorageCounts } from '@inkeep/openknowledge-sqlite-storage/space-reader';
import * as Y from 'yjs';
import { isDocumentLanePath, type UploadScope } from './cloud-scan.ts';
import type { WaitingRow } from './cloud-waiting.ts';
import { lexicalDocClass } from './document-class.ts';
import { packScratchBytes } from './scratch-bytes.ts';

export interface NativeBindingChoice {
  readonly nativeBinding?: string;
  readonly nativeBindingRoot?: string;
}

function resolveNativeBindingChoice(choice: NativeBindingChoice): string | undefined {
  if (choice.nativeBinding && choice.nativeBindingRoot)
    throw new Error('Choose one native binding source');
  return choice.nativeBindingRoot
    ? resolveCurrentNativeBinding(choice.nativeBindingRoot)
    : choice.nativeBinding;
}

export async function openBrainDatabaseForReading(
  path: string,
  choice: NativeBindingChoice,
): Promise<NodeBrainDb> {
  const nativeBinding = resolveNativeBindingChoice(choice);
  const db = openNodeSqliteDb(path, { fileMustExist: true, nativeBinding });
  try {
    await db.query('PRAGMA query_only = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const LIVE_DOCS = 'SELECT doc_id FROM docs WHERE deleted_at IS NULL';

interface StoredHistory {
  readonly entries: number;
  readonly bytes: number;
}

interface BrainDatabaseStats {
  readonly documents: number;
  readonly historyEntries: number;
  readonly history: ReadonlyMap<string, StoredHistory>;
  readonly commentThreads: number;
  readonly privateThreadsFromOthers: number;
}

function isOwnerPrincipal(id: string, ownerLocalIds: ReadonlySet<string>): boolean {
  if (ownerLocalIds.has(id)) return true;
  const carried = carryLocalPrincipalId(id);
  return carried !== null && ownerLocalIds.has(carried);
}

async function hasColumn(db: BrainDb, table: string, column: string): Promise<boolean> {
  const columns = await db.query<{ name: string }>(`PRAGMA table_info(${table})`);
  return columns.rows.some(({ name }) => name === column);
}

async function liveThreadFilter(db: BrainDb): Promise<string> {
  return (await hasColumn(db, 'comment_threads', 'deleted_at')) ? ' AND deleted_at IS NULL' : '';
}

const importedTarget = IMPORT_RECORD_SCHEMAS.comment_thread.shape.target;
const importedBody = IMPORT_RECORD_SCHEMAS.comment_message.shape.body;
const IMPORTED_BODY_MAX_LENGTH = importedBody.maxLength ?? Number.POSITIVE_INFINITY;

export async function commentThreadsOverImportLimits(db: BrainDb): Promise<Map<string, string>> {
  const liveThreads = (await hasColumn(db, 'comment_threads', 'deleted_at'))
    ? 't.deleted_at IS NULL'
    : '1';
  const liveMessages = (await hasColumn(db, 'comment_messages', 'deleted_at'))
    ? 'm.deleted_at IS NULL'
    : '1';
  const rows = orderedImportRows<{
    thread_id: string;
    doc_id: string;
    target: string | null;
    body: string | null;
    kind: number;
    item_id: string;
  }>(
    db,
    `SELECT t.thread_id, t.doc_id, t.target, NULL AS body, 0 AS kind, t.thread_id AS item_id FROM comment_threads t
       WHERE ${liveThreads} AND length(CAST(t.target AS BLOB)) > ?
     UNION ALL
     SELECT t.thread_id, t.doc_id, NULL AS target, m.body, 1 AS kind, m.message_id AS item_id FROM comment_messages m
       JOIN comment_threads t ON t.thread_id = m.thread_id
       WHERE ${liveThreads} AND ${liveMessages} AND length(CAST(m.body AS BLOB)) > ?`,
    ['kind', 'item_id'],
    [IMPORT_COMMENT_TARGET_MAX_BYTES, IMPORTED_BODY_MAX_LENGTH],
  );
  const refused = new Map<string, string>();
  for await (const { thread_id, doc_id, target, body } of rows) {
    const fits =
      target !== null
        ? importedTarget.safeParse(target).success
        : importedBody.safeParse(body).success;
    if (!fits) refused.set(thread_id, doc_id);
  }
  return refused;
}

async function readBrainDatabaseStats(
  db: BrainDb,
  ownerLocalIds: ReadonlySet<string>,
  measured: readonly MeasuredDocument[],
  refusedThreads: ReadonlySet<string>,
): Promise<BrainDatabaseStats> {
  const pages = new Set<string>();
  const withHistory = new Set<string>();
  for (const { document, disposition, keepHistory } of measured) {
    if (disposition !== 'attachment') pages.add(document.docId);
    if (keepHistory) withHistory.add(document.docId);
  }
  const updates = await db.query<{ doc_id: string; entries: number; bytes: number }>(
    `SELECT doc_id, COUNT(*) AS entries, SUM(total_bytes) AS bytes
     FROM doc_updates WHERE doc_id IN (${LIVE_DOCS}) GROUP BY doc_id`,
  );
  let historyEntries = 0;
  const history = new Map<string, StoredHistory>();
  for (const row of updates.rows) {
    if (!withHistory.has(row.doc_id)) continue;
    historyEntries += Number(row.entries);
    history.set(row.doc_id, { entries: Number(row.entries), bytes: Number(row.bytes) });
  }
  const threads = (
    await db.query<{ thread_id: string; doc_id: string; visibility: string; created_by: string }>(
      `SELECT thread_id, doc_id, visibility, created_by FROM comment_threads WHERE doc_id IN (${LIVE_DOCS})${await liveThreadFilter(db)}`,
    )
  ).rows.filter((row) => pages.has(row.doc_id) && !refusedThreads.has(row.thread_id));
  return {
    documents: pages.size,
    historyEntries,
    history,
    commentThreads: threads.length,
    privateThreadsFromOthers: threads.filter(
      (row) => row.visibility === 'private' && !isOwnerPrincipal(row.created_by, ownerLocalIds),
    ).length,
  };
}

export interface LiveDocument {
  readonly docId: string;
  readonly path: string;
  readonly parentFolderId: string | null;
  readonly epoch: string;
  readonly projectId: string;
  readonly updatedAt: number;
}

export interface LiveFolder {
  readonly folderId: string;
  readonly parentFolderId: string | null;
  readonly path: string;
}

async function liveAssetParents(db: BrainDb): Promise<(string | null)[]> {
  return (
    await db.query<{ parent_folder_id: string | null }>(
      'SELECT parent_folder_id FROM assets WHERE deleted_at IS NULL',
    )
  ).rows.map((row) => row.parent_folder_id);
}

export async function liveFolders(db: BrainDb): Promise<LiveFolder[]> {
  const rows = (
    await db.query<{ folder_id: string; parent_folder_id: string | null; name: string }>(
      'SELECT folder_id, parent_folder_id, name FROM folders WHERE deleted_at IS NULL',
    )
  ).rows;
  const byId = new Map(rows.map((row) => [row.folder_id, row]));
  const paths = new Map<string, string>();
  const pathOf = (id: string, depth = 0): string => {
    const cached = paths.get(id);
    if (cached !== undefined) return cached;
    const row = byId.get(id);
    if (!row || depth > 256) return '';
    const parent = row.parent_folder_id === null ? '' : pathOf(row.parent_folder_id, depth + 1);
    const path = parent ? `${parent}/${row.name}` : row.name;
    paths.set(id, path);
    return path;
  };
  return rows.map((row) => ({
    folderId: row.folder_id,
    parentFolderId: row.parent_folder_id,
    path: pathOf(row.folder_id),
  }));
}

export async function liveDocuments(db: BrainDb): Promise<LiveDocument[]> {
  const paths = new Map<string, string>();
  for (const [path, docId] of await documentIdsByName(db)) paths.set(docId, path);
  const { brainId } = await readStoredBrainNames(db);
  const rows = (
    await db.query<{
      doc_id: string;
      parent_folder_id: string | null;
      current_epoch: string;
      brain_id: string;
      updated_at: number;
    }>(
      `SELECT doc_id, parent_folder_id, current_epoch, ${brainId} AS brain_id, updated_at FROM docs WHERE deleted_at IS NULL ORDER BY doc_id`,
    )
  ).rows;
  return rows.flatMap((row) => {
    const path = paths.get(row.doc_id);
    if (path === undefined) return [];
    return [
      {
        docId: row.doc_id,
        path,
        parentFolderId: row.parent_folder_id,
        epoch: row.current_epoch,
        projectId: row.brain_id,
        updatedAt: Number(row.updated_at),
      },
    ];
  });
}

export interface CloudExclusions {
  readonly docIds: ReadonlySet<string>;
  readonly folderIds: ReadonlySet<string>;
  readonly linkIds: ReadonlySet<string>;
  readonly childDecrements: ReadonlyMap<string, number>;
  readonly documentPaths: readonly string[];
  readonly unstorableNames: readonly string[];
}

export interface CloudFolderFiles {
  readonly kept: readonly string[];
  readonly local: readonly string[];
}

function ancestorFolders(paths: readonly string[]): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    const segments = path.split('/');
    for (let depth = 1; depth < segments.length; depth++)
      folders.add(segments.slice(0, depth).join('/'));
  }
  return folders;
}

export function excludedCloudFolder(path: string, scope: UploadScope): boolean {
  const segments = path.split('/');
  return (
    segments.some(isReservedConfigSegment) ||
    segments.some((_, index) => scope.isDirExcluded(segments.slice(0, index + 1).join('/')))
  );
}

export async function cloudExclusions(
  db: BrainDb,
  documents: readonly LiveDocument[],
  folders: readonly LiveFolder[],
  scope: UploadScope,
  files: CloudFolderFiles,
): Promise<CloudExclusions> {
  const docIds = new Set<string>();
  const keptPaths: string[] = [];
  const documentPaths: string[] = [];
  const unstorableNames: string[] = [];
  const recordUnstorable = (path: string, kind: ImportedNameKind): boolean => {
    if (isImportablePath(path, kind)) return false;
    unstorableNames.push(path);
    return true;
  };
  const filePaths = new Set([...files.kept, ...files.local]);
  for (const doc of documents) {
    if (filePaths.has(doc.path)) docIds.add(doc.docId);
    else if (!scope.admitsDocument(doc.path) || !isDocumentLanePath(doc.path, scope)) {
      docIds.add(doc.docId);
      documentPaths.push(doc.path);
    } else if (recordUnstorable(doc.path, 'document')) docIds.add(doc.docId);
    else keptPaths.push(doc.path);
  }
  const holdsLocal = ancestorFolders([...documentPaths, ...unstorableNames, ...files.local]);
  const localFolders: LiveFolder[] = [];
  const folderIds = new Set<string>();
  for (const folder of folders) {
    if (excludedCloudFolder(folder.path, scope)) localFolders.push(folder);
    else if (recordUnstorable(folder.path, 'other')) folderIds.add(folder.folderId);
    else if (holdsLocal.has(folder.path)) localFolders.push(folder);
    else keptPaths.push(folder.path);
  }
  const holdsKept = ancestorFolders([...keptPaths, ...files.kept]);
  for (const folder of localFolders)
    if (!holdsKept.has(folder.path)) folderIds.add(folder.folderId);
  const childDecrements = new Map<string, number>();
  const decrement = (parent: string | null): void => {
    if (parent !== null && folderIds.has(parent)) return;
    const key = parent ?? ROOT_PARENT_SENTINEL;
    childDecrements.set(key, (childDecrements.get(key) ?? 0) + 1);
  };
  for (const doc of documents) if (docIds.has(doc.docId)) decrement(doc.parentFolderId);
  for (const folder of folders)
    if (folderIds.has(folder.folderId)) decrement(folder.parentFolderId);
  for (const parent of await liveAssetParents(db)) decrement(parent);

  const folderPaths = new Map(folders.map((folder) => [folder.folderId, folder.path]));
  const linkIds = new Set<string>();
  const links = await db.query<{
    symlink_id: string;
    parent_folder_id: string | null;
    name: string;
  }>('SELECT symlink_id, parent_folder_id, name FROM symlinks WHERE deleted_at IS NULL');
  for (const { symlink_id, parent_folder_id, name } of links.rows) {
    const path = parent_folder_id === null ? name : `${folderPaths.get(parent_folder_id)}/${name}`;
    if (
      folderIds.has(parent_folder_id ?? '') ||
      scope.isIgnoredByRules(path, 'file') ||
      recordUnstorable(path, 'other')
    ) {
      linkIds.add(symlink_id);
      decrement(parent_folder_id);
    }
  }

  return {
    docIds,
    folderIds,
    linkIds,
    childDecrements,
    documentPaths: documentPaths.sort(),
    unstorableNames,
  };
}

export const NO_CLOUD_EXCLUSIONS: CloudExclusions = {
  docIds: new Set(),
  folderIds: new Set(),
  linkIds: new Set(),
  childDecrements: new Map(),
  documentPaths: [],
  unstorableNames: [],
};

function excludeDocuments(
  exclusions: CloudExclusions,
  documents: readonly LiveDocument[],
): CloudExclusions {
  const docIds = new Set(exclusions.docIds);
  const childDecrements = new Map(exclusions.childDecrements);
  for (const doc of documents) {
    if (docIds.has(doc.docId)) continue;
    docIds.add(doc.docId);
    if (doc.parentFolderId !== null && exclusions.folderIds.has(doc.parentFolderId)) continue;
    const key = doc.parentFolderId ?? ROOT_PARENT_SENTINEL;
    childDecrements.set(key, (childDecrements.get(key) ?? 0) + 1);
  }
  return { ...exclusions, docIds, childDecrements };
}

export function keptDocuments(
  documents: readonly LiveDocument[],
  exclusions: CloudExclusions,
): LiveDocument[] {
  return documents.filter((doc) => !exclusions.docIds.has(doc.docId));
}

export interface PageText {
  readonly document: LiveDocument;
  readonly source: string;
}

interface MeasuredDocument extends ImportedDocumentSize {
  readonly document: LiveDocument;
  readonly disposition: ImportedDocumentDisposition;
  readonly keepHistory: boolean;
}

async function measureDocument(db: BrainDb, document: LiveDocument) {
  const ydoc = new Y.Doc();
  try {
    const oversizedMetadata = await db.transaction(
      (tx) => {
        replayDocStateInTransaction(tx, ydoc, parseDocId(document.docId), document.epoch);
        const candidates = tx.query<{ session: string; summary: string | null }>(
          `SELECT session, summary FROM doc_updates
             WHERE doc_id = ? AND (length(CAST(session AS BLOB)) > ?
                OR length(CAST(summary AS BLOB)) > ? OR instr(summary, '@') > 0)`,
          [document.docId, ARCHIVE_MAX_TEXT_BYTES, ARCHIVE_MAX_TEXT_BYTES],
        );
        return candidates.rows.some(
          ({ session, summary }) =>
            documentSourceBytes(session) > ARCHIVE_MAX_TEXT_BYTES ||
            (summary !== null &&
              documentSourceBytes(exportedSummary(summary)) > ARCHIVE_MAX_TEXT_BYTES),
        );
      },
      { mode: 'deferred' },
    );
    const source = ydoc.getText('source').toString();
    const update = Y.encodeStateAsUpdate(ydoc);
    const size = { sourceBytes: documentSourceBytes(source), stateBytes: update.byteLength };
    const disposition = importedDocumentDisposition(size);
    const keepHistory = disposition === 'page' && !oversizedMetadata;
    return { measured: { document, ...size, disposition, keepHistory }, source, update };
  } finally {
    ydoc.destroy();
  }
}

const DISK_BLOCK_BYTES = 4096;
const SNAPSHOT_FILES_PER_PAGE = 2;
const SNAPSHOT_INDEX_ENTRY_BYTES = 1024;
const SYNC_BLOBS_PER_PAGE = 2;
const PACKED_RECORD_BYTES = 512;
const PACKED_HISTORY_RECORD_BYTES = 64;

function packedBatchBytes(update: Uint8Array): number {
  let bytes = 0;
  for (let offset = 0; offset < update.byteLength; offset += PAYLOAD_CHUNK_BYTES) {
    const chunk = update.subarray(offset, offset + PAYLOAD_CHUNK_BYTES);
    bytes +=
      PACKED_RECORD_BYTES + packScratchBytes(Buffer.from(chunk).toString('base64')).byteLength;
  }
  return bytes;
}

export interface DocumentPreflight {
  readonly latestSpaceBytes: number;
  readonly historySpaceBytes: number;
  readonly folderSnapshotBytes: number;
  readonly folderSyncBytes: number;
  readonly readOnlyBytes: number;
  readonly stats: BrainDatabaseStats;
  readonly pages: readonly MeasuredDocument[];
  readonly readOnlyPages: readonly string[];
  readonly tooLargePages: readonly string[];
  readonly pagesWithOversizedHistory: readonly string[];
  readonly pagesWithOversizedComments: readonly string[];
}

export async function preflightDocuments(
  db: BrainDb,
  documents: readonly LiveDocument[],
  ownerLocalIds: ReadonlySet<string>,
  maxFileBytes: number,
  onPage?: (page: PageText) => Promise<void>,
): Promise<DocumentPreflight> {
  const measured: MeasuredDocument[] = [];
  const staged = new Map<string, { readonly batch: number; readonly update: number }>();
  let folderSnapshotBytes = 0;
  let folderSyncBytes = 0;
  let readOnlyBytes = 0;
  const readOnlyPages: string[] = [];
  const tooLargePages: string[] = [];
  const pagesWithOversizedHistory: string[] = [];
  for (const document of documents) {
    const { measured: page, source, update } = await measureDocument(db, document);
    if (page.disposition !== 'attachment') await onPage?.({ document, source });
    measured.push(page);
    const { disposition, sourceBytes, keepHistory } = page;
    if (disposition === 'attachment') {
      if (sourceBytes > maxFileBytes) tooLargePages.push(document.path);
      else {
        readOnlyPages.push(document.path);
        readOnlyBytes += sourceBytes;
      }
      continue;
    }
    const exported = exportedPageUpdate(page, source, update);
    const batch = packedBatchBytes(exported);
    staged.set(document.docId, { batch, update: exported.byteLength });
    folderSnapshotBytes +=
      batch +
      packScratchBytes(source).byteLength +
      SNAPSHOT_FILES_PER_PAGE * DISK_BLOCK_BYTES +
      SNAPSHOT_INDEX_ENTRY_BYTES;
    folderSyncBytes += exported.byteLength + sourceBytes + SYNC_BLOBS_PER_PAGE * DISK_BLOCK_BYTES;
    if (!keepHistory) pagesWithOversizedHistory.push(document.path);
  }
  const refusedThreads = await commentThreadsOverImportLimits(db);
  const refusedThreadDocs = new Set(refusedThreads.values());
  const pagesWithOversizedComments = measured
    .filter(
      ({ document, disposition }) =>
        disposition !== 'attachment' && refusedThreadDocs.has(document.docId),
    )
    .map(({ document }) => document.path);
  const stats = await readBrainDatabaseStats(
    db,
    ownerLocalIds,
    measured,
    new Set(refusedThreads.keys()),
  );
  let latestSpaceBytes = 0;
  let historySpaceBytes = 0;
  let largestUpdateBytes = 0;
  let largestHistoryBytes = 0;
  for (const [docId, { batch, update }] of staged) {
    const latest = batch + (update > PAYLOAD_CHUNK_BYTES ? PAYLOAD_CHUNK_BYTES : 0);
    latestSpaceBytes += latest;
    largestUpdateBytes = Math.max(largestUpdateBytes, update);
    const history = stats.history.get(docId);
    historySpaceBytes +=
      history === undefined
        ? latest
        : history.entries === 1
          ? batch
          : history.bytes + history.entries * PACKED_HISTORY_RECORD_BYTES;
    largestHistoryBytes = Math.max(largestHistoryBytes, history?.bytes ?? update);
  }
  return {
    latestSpaceBytes: latestSpaceBytes + largestUpdateBytes,
    historySpaceBytes: historySpaceBytes + largestHistoryBytes,
    folderSnapshotBytes,
    folderSyncBytes,
    readOnlyBytes,
    stats,
    pages: measured.filter(({ disposition }) => disposition !== 'attachment'),
    readOnlyPages,
    tooLargePages,
    pagesWithOversizedHistory,
    pagesWithOversizedComments,
  };
}

export async function bindingWorkspaceId(db: BrainDb, bindingId: string): Promise<string | null> {
  const binding = (
    await db.query<{ generation: string; binding_epoch: number }>(
      'SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ?',
      [bindingId],
    )
  ).rows[0];
  return binding ? `${bindingId}:${binding.generation}:${binding.binding_epoch}` : null;
}

export async function newerSchemaBlockers(db: BrainDb): Promise<string[]> {
  const source = await readSourceMigrationTag(db);
  const current = currentMigrationTag();
  return source.tag !== current.tag && source.count > current.count ? [source.tag] : [];
}

export async function unresolvedCustodyRows(
  db: BrainDb,
  bindingId: string,
  documents: readonly LiveDocument[],
): Promise<WaitingRow[]> {
  const workspaceId = await bindingWorkspaceId(db, bindingId);
  if (workspaceId === null) return [];
  const { rows } = await db.query<{ doc_id: string; reason: string }>(
    `SELECT DISTINCT doc_id, reason FROM conflict_record WHERE workspace_id = ? AND resolved_at IS NULL
     UNION SELECT doc_id, 'quarantine' FROM quarantine WHERE workspace_id = ?`,
    [workspaceId, workspaceId],
  );
  if (rows.length === 0) return [];
  const paths = new Map(documents.map((doc) => [doc.docId, doc.path]));
  const mapped = await docMappings(db, workspaceId);
  return rows
    .map((row) => {
      const ownPath = paths.get(row.doc_id);
      const mappedPath = mapped.get(row.doc_id);
      return {
        docId: row.doc_id,
        path: ownPath ?? mappedPath ?? row.doc_id,
        reason: row.reason,
        mappedAtOwnPath: ownPath !== undefined && mappedPath === ownPath,
      };
    })
    .sort((a, b) =>
      a.path === b.path ? (a.reason < b.reason ? -1 : 1) : a.path < b.path ? -1 : 1,
    );
}

export async function docMappings(
  db: BrainDb,
  workspaceId: string | null,
): Promise<ReadonlyMap<string, string>> {
  if (workspaceId === null) return new Map();
  return new Map(
    (
      await db.query<{ doc_id: string; rel_path: string }>(
        'SELECT doc_id, rel_path FROM doc_mapping WHERE workspace_id = ?',
        [workspaceId],
      )
    ).rows.map((row) => [row.doc_id, row.rel_path]),
  );
}

interface LastUpdate extends WriterAttributionRow {
  readonly session: string;
  readonly actor_timestamp: number;
}

const LAST_UPDATE_COLUMNS = `session, actor_timestamp, ${WRITER_ATTRIBUTION_SQL_COLUMNS}`;

export interface ReplayedDocument extends MeasuredDocument {
  readonly source: string;
  readonly update: Uint8Array;
}

const CLOUD_IMPORT_CLIENT_ID_BASE = 2 ** 32;

function freshPageUpdate(doc: LiveDocument, source: string): Uint8Array {
  const fresh = new Y.Doc();
  try {
    const markdown = lexicalDocClass(doc.path) === 'markdown';
    if (markdown) seedEmptyFragment(fresh, { docId: doc.docId, epoch: doc.epoch });
    fresh.clientID =
      CLOUD_IMPORT_CLIENT_ID_BASE +
      createHash('sha256')
        .update(JSON.stringify(['cloud-import', doc.docId, doc.epoch]))
        .update(source)
        .digest()
        .readUInt32BE(0);
    if (markdown) stageFileContentInto(fresh, source);
    else stageTextOnlyContentInto(fresh, source);
    return Y.encodeStateAsUpdate(fresh);
  } finally {
    fresh.destroy();
  }
}

function exportedPageUpdate(
  { document, disposition }: MeasuredDocument,
  source: string,
  update: Uint8Array,
): Uint8Array {
  return disposition === 'fresh-page' ? freshPageUpdate(document, source) : update;
}

async function latestStateRows(db: BrainDb, { document: doc, update: bytes }: ReplayedDocument) {
  const last =
    (
      await db.query<LastUpdate>(
        `SELECT ${LAST_UPDATE_COLUMNS} FROM doc_updates
            WHERE doc_id = ? AND epoch = ? ORDER BY seq DESC LIMIT 1`,
        [doc.docId, doc.epoch],
      )
    ).rows[0] ??
    (
      await db.query<LastUpdate>(
        `SELECT ${LAST_UPDATE_COLUMNS} FROM doc_updates
            WHERE doc_id = ? ORDER BY actor_timestamp DESC, seq DESC LIMIT 1`,
        [doc.docId],
      )
    ).rows[0];
  const manifest = binaryManifest(bytes);
  const update: BrainImportRow = {
    doc_id: doc.docId,
    epoch: doc.epoch,
    seq: 1,
    bytes0: encodeImportValue(manifest.bytes0),
    total_bytes: manifest.totalBytes,
    chunk_count: manifest.chunkCount,
    session:
      last && documentSourceBytes(last.session) <= ARCHIVE_MAX_TEXT_BYTES
        ? last.session
        : 'local-import',
    brain_id: doc.projectId,
    actor_timestamp: last ? Number(last.actor_timestamp) : doc.updatedAt,
    summary: null,
    principal_id: last?.principal_id ?? null,
    actor_client_id: last?.actor_client_id ?? null,
    actor_connection_type: last?.actor_connection_type ?? null,
    actor_session_id: last?.actor_session_id ?? null,
    actor_session_name: last?.actor_session_name ?? null,
  };
  const chunks: BrainImportRow[] = [];
  for (
    let offset = PAYLOAD_CHUNK_BYTES, index = 1;
    offset < bytes.byteLength;
    offset += PAYLOAD_CHUNK_BYTES, index++
  )
    chunks.push({
      doc_id: doc.docId,
      epoch: doc.epoch,
      seq: 1,
      chunk_index: index,
      bytes: encodeImportValue(bytes.subarray(offset, offset + PAYLOAD_CHUNK_BYTES)),
    });
  return { update, chunks };
}

const HISTORY_TABLES: ReadonlySet<BrainImportTable> = new Set(['doc_updates', 'doc_update_chunks']);
const COMMENT_TABLES: ReadonlySet<BrainImportTable> = new Set([
  'comment_threads',
  'comment_messages',
]);

function text(row: BrainImportRow, column: string): string | null {
  const value = row[column];
  return typeof value === 'string' ? value : null;
}

type IncludeBaseline = (baselineRef: string, folders: readonly string[]) => Promise<boolean>;

async function exportSkillImport(
  row: BrainImportRow,
  folders: readonly string[],
  baselineRefs: Set<string>,
  includeBaseline: IncludeBaseline | undefined,
): Promise<BrainImportRow> {
  const entry = SkillLockEntrySchema.safeParse(JSON.parse(text(row, 'entry_json') ?? 'null'));
  if (!entry.success) return row;
  const { baselineRef } = entry.data;
  if (baselineRef !== undefined) {
    if (includeBaseline === undefined || (await includeBaseline(baselineRef, folders)))
      baselineRefs.add(baselineRef);
    else delete entry.data.baselineRef;
  }
  const source = sourceWithoutCredentials(entry.data.source);
  return source === entry.data.source && baselineRef === entry.data.baselineRef
    ? row
    : { ...row, entry_json: JSON.stringify({ ...entry.data, source }) };
}

function exportedSummary(summary: string): string {
  return summary.split(' ').map(sourceWithoutCredentials).join(' ');
}

function summaryWithoutCredentials(row: BrainImportRow): BrainImportRow {
  const summary = text(row, 'summary');
  if (summary === null) return row;
  const cleaned = exportedSummary(summary);
  return cleaned === summary ? row : { ...row, summary: cleaned };
}

function eventSummaryWithinArchiveLimit(row: BrainImportRow): BrainImportRow {
  const summary = text(row, 'summary');
  return summary !== null && documentSourceBytes(summary) > ARCHIVE_MAX_TEXT_BYTES
    ? { ...row, summary: null }
    : row;
}

function rowFilter(
  exclusions: CloudExclusions,
  skills: ReadonlyMap<string, readonly string[]>,
  includeBaseline: IncludeBaseline | undefined,
) {
  const baselineRefs = new Set<string>();
  const excludedThreads = new Set<string>();
  const docExcluded = (row: BrainImportRow): boolean =>
    exclusions.docIds.has(text(row, 'doc_id') ?? '');
  const keep = (
    table: BrainImportTable,
    row: BrainImportRow,
  ): BrainImportRow | Promise<BrainImportRow> | null => {
    switch (table) {
      case 'folders':
        return exclusions.folderIds.has(text(row, 'folder_id') ?? '') ? null : row;
      case 'directory_revisions': {
        const key = text(row, 'parent_folder_key') ?? '';
        if (exclusions.folderIds.has(key)) return null;
        const decrement = exclusions.childDecrements.get(key) ?? 0;
        const childCount = row.child_count;
        return decrement > 0 && typeof childCount === 'number'
          ? { ...row, child_count: Math.max(0, childCount - decrement) }
          : row;
      }
      case 'symlinks':
        return exclusions.linkIds.has(text(row, 'symlink_id') ?? '') ? null : row;
      case 'catalog_events':
        return docExcluded(row) ||
          exclusions.folderIds.has(text(row, 'folder_id') ?? '') ||
          exclusions.linkIds.has(text(row, 'symlink_id') ?? '')
          ? null
          : eventSummaryWithinArchiveLimit(summaryWithoutCredentials(row));
      case 'docs':
      case 'doc_update_chunks':
        return docExcluded(row) ? null : row;
      case 'doc_updates':
        return docExcluded(row) ? null : summaryWithoutCredentials(row);
      case 'comment_threads':
        if (!docExcluded(row)) return row;
        excludedThreads.add(text(row, 'thread_id') ?? '');
        return null;
      case 'comment_messages':
        return excludedThreads.has(text(row, 'thread_id') ?? '') ? null : row;
      case 'skill_imports': {
        const folders = skills.get(text(row, 'skill_name') ?? '');
        return folders ? exportSkillImport(row, folders, baselineRefs, includeBaseline) : null;
      }
      case 'skill_baselines':
      case 'skill_baseline_chunks':
        return baselineRefs.has(encodeArtifactVersionId(text(row, 'capture_id') ?? ''))
          ? row
          : null;
      case 'principals':
        return row;
    }
  };
  return keep;
}

export interface CloudImportPlan<Batch> {
  readonly documentStorage: number;
  readonly manifest: BrainImportManifest;
  readonly batches: readonly Batch[];
  readonly pages: readonly MeasuredDocument[];
  readonly readOnlyPages: readonly MeasuredDocument[];
}

export async function planCloudImport<Batch>(
  db: BrainDb,
  options: {
    readonly documents: readonly LiveDocument[];
    readonly onProgress?: ((done: number, total: number) => void) | undefined;
    readonly exclusions: CloudExclusions;
    readonly includeBaseline?: IncludeBaseline;
    readonly ownerLocalIds: readonly string[];
    readonly include: Pick<CloudConvertInclude, 'history' | 'comments'>;
    readonly writeBatch: (batch: BrainImportBatch) => Promise<Batch>;
    readonly onDocument: (page: ReplayedDocument) => Promise<void>;
  },
): Promise<CloudImportPlan<Batch>> {
  const current = await importSourceVersion(db);
  const pages: MeasuredDocument[] = [];
  const skills = new Map<string, string[]>();
  const readOnlyPages: MeasuredDocument[] = [];
  const latestOnly = new Set<string>();
  const updates = new ImportBatchWriter(DEFAULT_IMPORT_BATCH_BYTES);
  const chunks = new ImportBatchWriter(DEFAULT_IMPORT_BATCH_BYTES);
  type Part = { table: BrainImportTable; count: number; batch: Batch };
  const head: Part[] = [];
  const history: Part[] = [];
  const latestUpdates: Part[] = [];
  const latestChunks: Part[] = [];
  const comments: Part[] = [];
  const write = async (part: Part[], batches: Iterable<BrainImportBatch>) => {
    for (const batch of batches)
      part.push({
        table: batch.table,
        count: batch.rows.length,
        batch: await options.writeBatch(batch),
      });
  };

  for (const document of options.documents) {
    const { measured, source, update } = await measureDocument(db, document);
    const page = {
      ...measured,
      source,
      update: exportedPageUpdate(measured, source, update),
    };
    await options.onDocument(page);
    options.onProgress?.(pages.length + readOnlyPages.length + 1, options.documents.length);
    if (measured.disposition === 'attachment') {
      readOnlyPages.push(measured);
      continue;
    }
    pages.push(measured);
    const skill = locateServedSkillPath(document.path);
    if (skill?.rel === 'SKILL.md')
      skills.set(skill.name, [...(skills.get(skill.name) ?? []), `${skill.root}/${skill.name}`]);
    if (options.include.history && measured.keepHistory) continue;
    latestOnly.add(document.docId);
    const rows = await latestStateRows(db, page);
    await write(latestUpdates, updates.push('doc_updates', rows.update));
    for (const chunk of rows.chunks)
      await write(latestChunks, chunks.push('doc_update_chunks', chunk));
  }
  await write(latestUpdates, updates.flush());
  await write(latestChunks, chunks.flush());

  const keep = rowFilter(
    excludeDocuments(
      options.exclusions,
      readOnlyPages.map(({ document }) => document),
    ),
    skills,
    options.includeBaseline,
  );
  const refusedThreads = options.include.comments
    ? await commentThreadsOverImportLimits(db)
    : new Map<string, string>();
  for await (const batch of exportBrainImportBatches(db, options)) {
    const { table } = batch;
    const isComment = COMMENT_TABLES.has(table);
    if (isComment && !options.include.comments) continue;
    const isHistory = HISTORY_TABLES.has(table);
    const rows: BrainImportRow[] = [];
    for (const row of batch.rows) {
      if (isHistory && latestOnly.has(text(row, 'doc_id') ?? '')) continue;
      if (isComment && refusedThreads.has(text(row, 'thread_id') ?? '')) continue;
      const kept = await keep(table, row);
      if (kept) rows.push(kept);
    }
    if (rows.length)
      await write(isComment ? comments : isHistory ? history : head, [{ ...batch, rows }]);
  }

  const ordered = [...head, ...history, ...latestUpdates, ...latestChunks, ...comments];
  const counts: BrainImportCounts = {};
  for (const { table, count } of ordered) counts[table] = (counts[table] ?? 0) + count;
  return {
    manifest: {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      migrationTag: current.tag,
      migrationCount: current.count,
      ownerLocalIds: [...options.ownerLocalIds],
      counts,
      batches: ordered.length,
    },
    documentStorage: pages.reduce(
      (total, page) => total + (documentStorageCounts(page.document.path) ? page.sourceBytes : 0),
      0,
    ),
    batches: ordered.map(({ batch }) => batch),
    pages,
    readOnlyPages,
  };
}
