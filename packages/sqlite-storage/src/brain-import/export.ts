import { IMPORT_BATCH_MAX_RECORDS } from '@inkeep/openknowledge-core/public-api/import-records';
import { getTableColumns } from 'drizzle-orm';
import type { BrainQueryable } from '../db/contract.ts';
import { docUpdates } from '../db/schema.ts';
import { readStoredDocFileName } from '../db/stored-brain-names.ts';
import {
  BRAIN_IMPORT_FORMAT_VERSION,
  type BrainImportBatch,
  type BrainImportCounts,
  type BrainImportManifest,
  BrainImportRefusedError,
  type BrainImportRow,
  type BrainImportTable,
  currentMigrationTag,
  encodeImportValue,
  importValueBytes,
} from './format.ts';
import { importPage } from './page.ts';

export const DEFAULT_IMPORT_BATCH_BYTES = 3 * 1024 * 1024;

export interface BrainImportExportOptions {
  readonly ownerLocalIds: readonly string[];
  readonly batchBytes?: number;
}

export interface BrainImportTableQuery {
  readonly table: BrainImportTable;
  readonly sql: string;
  readonly keys: readonly string[];
}

export const DOCUMENT_UPDATE_COLUMNS = Object.values(getTableColumns(docUpdates))
  .map((column) => column.name)
  .join(', ');

export const BRAIN_IMPORT_HEAD_QUERIES: readonly BrainImportTableQuery[] = [
  { table: 'principals', keys: ['principal_id'], sql: 'SELECT * FROM principals' },
  {
    table: 'directory_revisions',
    keys: ['parent_folder_key'],
    sql: 'SELECT * FROM directory_revisions',
  },
  { table: 'docs', keys: ['doc_id'], sql: 'SELECT * FROM docs WHERE deleted_at IS NULL' },
  {
    table: 'symlinks',
    keys: ['symlink_id'],
    sql: 'SELECT * FROM symlinks WHERE deleted_at IS NULL',
  },
  {
    table: 'catalog_events',
    keys: ['event_id'],
    sql: `SELECT * FROM catalog_events WHERE asset_id IS NULL
            AND (symlink_id IS NULL OR EXISTS (SELECT 1 FROM symlinks s WHERE s.symlink_id = catalog_events.symlink_id AND s.deleted_at IS NULL))
            AND (doc_id IS NULL OR EXISTS (SELECT 1 FROM docs d WHERE d.doc_id = catalog_events.doc_id AND d.deleted_at IS NULL))
            AND (folder_id IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.folder_id = catalog_events.folder_id AND f.deleted_at IS NULL))`,
  },
];

export function encodeImportRow(raw: Record<string, unknown>): BrainImportRow {
  const row: BrainImportRow = {};
  for (const [column, value] of Object.entries(raw)) row[column] = encodeImportValue(value);
  return row;
}

function rowBytes(row: BrainImportRow): number {
  let bytes = 0;
  for (const value of Object.values(row)) bytes += importValueBytes(value);
  return bytes;
}

export class ImportBatchWriter {
  readonly #budget: number;
  #table: BrainImportTable | undefined;
  #rows: BrainImportRow[] = [];
  #bytes = 0;
  readonly counts: Record<string, number> = {};

  constructor(budget: number) {
    this.#budget = budget;
  }

  *push(table: BrainImportTable, row: BrainImportRow): Generator<BrainImportBatch> {
    const bytes = rowBytes(row);
    if (
      this.#table !== undefined &&
      (this.#table !== table ||
        this.#bytes + bytes > this.#budget ||
        this.#rows.length >= IMPORT_BATCH_MAX_RECORDS)
    )
      yield* this.flush();
    this.#table = table;
    this.#rows.push(row);
    this.#bytes += bytes;
    this.counts[table] = (this.counts[table] ?? 0) + 1;
  }

  *flush(): Generator<BrainImportBatch> {
    if (this.#table === undefined || this.#rows.length === 0) return;
    yield {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      table: this.#table,
      rows: this.#rows,
    };
    this.#table = undefined;
    this.#rows = [];
    this.#bytes = 0;
  }
}

async function liveFoldersParentFirst(db: BrainQueryable): Promise<Record<string, unknown>[]> {
  const rows = (
    await db.query<{ folder_id: string; parent_folder_id: string | null }>(
      'SELECT * FROM folders WHERE deleted_at IS NULL ORDER BY folder_id',
    )
  ).rows;
  const byParent = new Map<string | null, typeof rows>();
  for (const row of rows) {
    const parent = row.parent_folder_id;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(row);
    byParent.set(parent, siblings);
  }
  const ordered = [...(byParent.get(null) ?? [])];
  for (let head = 0; head < ordered.length; head++) {
    for (const child of byParent.get(ordered[head].folder_id) ?? []) ordered.push(child);
  }
  if (ordered.length !== rows.length)
    throw new BrainImportRefusedError(
      'orphaned-folder',
      'A live folder has no live parent in the local brain',
    );
  return ordered;
}

export async function readSourceMigrationTag(
  db: BrainQueryable,
): Promise<{ readonly tag: string; readonly count: number }> {
  const rows = (
    await db.query<{ hash: string }>('SELECT hash FROM __drizzle_migrations ORDER BY created_at')
  ).rows;
  const last = rows.at(-1);
  if (!last)
    throw new BrainImportRefusedError('unreadable-source', 'The local brain has no schema history');
  return { tag: last.hash, count: rows.length };
}

export async function documentIdsByName(db: BrainQueryable): Promise<Map<string, string>> {
  const folderRows = (
    await db.query<{ folder_id: string; parent_folder_id: string | null; name: string }>(
      'SELECT folder_id, parent_folder_id, name FROM folders WHERE deleted_at IS NULL',
    )
  ).rows;
  const folders = new Map(folderRows.map((row) => [row.folder_id, row]));
  const pathCache = new Map<string, string>();
  const folderPath = (id: string | null): string => {
    if (id === null) return '';
    const cached = pathCache.get(id);
    if (cached !== undefined) return cached;
    const folder = folders.get(id);
    if (!folder) return '';
    const parent = folderPath(folder.parent_folder_id);
    const path = parent ? `${parent}/${folder.name}` : folder.name;
    pathCache.set(id, path);
    return path;
  };
  const docRows = (
    await db.query<{ doc_id: string; parent_folder_id: string | null; name: string }>(
      `SELECT doc_id, parent_folder_id, ${await readStoredDocFileName(db)} AS name FROM docs WHERE deleted_at IS NULL`,
    )
  ).rows;
  const byName = new Map<string, string>();
  for (const doc of docRows) {
    const parent = folderPath(doc.parent_folder_id);
    byName.set(parent ? `${parent}/${doc.name}` : doc.name, doc.doc_id);
  }
  return byName;
}

export interface BrainImportEntry {
  readonly table: BrainImportTable;
  readonly row: BrainImportRow;
}

const QUERY_PAGE_ROWS = 32;

export async function* orderedImportRows<Row extends object = Record<string, unknown>>(
  db: BrainQueryable,
  sql: string,
  keys: readonly (keyof NoInfer<Row> & string)[],
  params: readonly unknown[] = [],
) {
  let after: Row | undefined;
  for (;;) {
    const { rows } = await db.query<Row>(...importPage(sql, keys, params, QUERY_PAGE_ROWS, after));
    yield* rows;
    if (rows.length < QUERY_PAGE_ROWS) return;
    after = rows.at(-1);
  }
}

export async function* brainImportCatalogEntries(
  db: BrainQueryable,
): AsyncGenerator<BrainImportEntry, readonly string[]> {
  const liveDocs: string[] = [];
  for (const { table, sql, keys } of BRAIN_IMPORT_HEAD_QUERIES) {
    for await (const row of orderedImportRows(db, sql, keys)) {
      if (table === 'docs') liveDocs.push(String(row.doc_id));
      yield { table, row: encodeImportRow(row) };
    }
    if (table === 'principals')
      for (const row of await liveFoldersParentFirst(db))
        yield { table: 'folders', row: encodeImportRow(row) };
  }
  return liveDocs;
}

export const BRAIN_IMPORT_TRAILING_QUERIES: readonly BrainImportTableQuery[] = [
  {
    table: 'comment_threads',
    keys: ['thread_id'],
    sql: `SELECT * FROM comment_threads WHERE deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM docs d WHERE d.doc_id = comment_threads.doc_id AND d.deleted_at IS NULL)`,
  },
  {
    table: 'comment_messages',
    keys: ['thread_id', 'created_at', 'rowid'],
    sql: `SELECT *, rowid FROM comment_messages WHERE deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM comment_threads t JOIN docs d ON d.doc_id = t.doc_id
            WHERE t.thread_id = comment_messages.thread_id AND t.deleted_at IS NULL AND d.deleted_at IS NULL)`,
  },
  { table: 'skill_imports', keys: ['skill_name'], sql: 'SELECT * FROM skill_imports' },
  {
    table: 'skill_baselines',
    keys: ['capture_id'],
    sql: 'SELECT * FROM skill_baselines',
  },
  {
    table: 'skill_baseline_chunks',
    keys: ['capture_id', 'chunk_index'],
    sql: 'SELECT * FROM skill_baseline_chunks',
  },
];

export async function* brainImportTrailingEntries(
  db: BrainQueryable,
): AsyncGenerator<BrainImportEntry> {
  for (const query of BRAIN_IMPORT_TRAILING_QUERIES)
    for await (const row of orderedImportRows(db, query.sql, query.keys)) {
      const encoded = encodeImportRow(row);
      if (query.table === 'comment_messages') delete encoded.rowid;
      yield { table: query.table, row: encoded };
    }
}

export async function* exportBrainImportBatches(
  db: BrainQueryable,
  options: BrainImportExportOptions,
): AsyncGenerator<BrainImportBatch, BrainImportCounts> {
  const writer = new ImportBatchWriter(options.batchBytes ?? DEFAULT_IMPORT_BATCH_BYTES);
  const catalog = brainImportCatalogEntries(db);
  let entry = await catalog.next();
  while (!entry.done) {
    yield* writer.push(entry.value.table, entry.value.row);
    entry = await catalog.next();
  }
  for (const docId of entry.value) {
    for await (const update of orderedImportRows(
      db,
      `SELECT ${DOCUMENT_UPDATE_COLUMNS} FROM doc_updates WHERE doc_id = ?`,
      ['epoch', 'seq'],
      [docId],
    )) {
      yield* writer.push('doc_updates', encodeImportRow(update));
      if (Number(update.chunk_count) > 1) {
        for await (const chunk of orderedImportRows(
          db,
          'SELECT * FROM doc_update_chunks WHERE doc_id = ? AND epoch = ? AND seq = ?',
          ['chunk_index'],
          [docId, update.epoch, update.seq],
        ))
          yield* writer.push('doc_update_chunks', encodeImportRow(chunk));
      }
    }
  }
  for await (const trailing of brainImportTrailingEntries(db))
    yield* writer.push(trailing.table, trailing.row);
  yield* writer.flush();
  return writer.counts;
}

export interface BrainImportPayload {
  readonly manifest: BrainImportManifest;
  readonly batches: BrainImportBatch[];
}

export async function importSourceVersion(db: BrainQueryable) {
  const source = await readSourceMigrationTag(db);
  const current = currentMigrationTag();
  if (source.tag !== current.tag)
    throw new BrainImportRefusedError(
      source.count > current.count ? 'source-schema-newer' : 'source-schema-older',
      'The local brain database is on a different schema than this app',
    );
  return current;
}

export async function buildBrainImportManifest(
  db: BrainQueryable,
  options: BrainImportExportOptions,
): Promise<BrainImportPayload> {
  const current = await importSourceVersion(db);
  const batches: BrainImportBatch[] = [];
  const iterator = exportBrainImportBatches(db, options);
  let result = await iterator.next();
  while (!result.done) {
    batches.push(result.value);
    result = await iterator.next();
  }
  return {
    manifest: {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      migrationTag: current.tag,
      migrationCount: current.count,
      ownerLocalIds: [...options.ownerLocalIds],
      counts: result.value,
      batches: batches.length,
    },
    batches,
  };
}
