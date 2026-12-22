import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { BrainTransaction, Synchronous } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { documentStorageCounts } from '../space-reader.ts';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  assertBrainImportTargetEmpty,
  type BrainImportApplyContext,
  importedFolderPath,
  sealBrainImport,
} from './apply.ts';
import type { BrainImportBatch, BrainImportManifest } from './format.ts';
import { normalizeOwnerLocalIds } from './principals.ts';
import {
  type BrainImportReceipt,
  computeBrainImportReceipt,
  computeDocumentReceipt,
  type DocumentReceipt,
  RECEIPT_DOCUMENT_COLUMNS,
  type ReceiptDocumentRow,
} from './receipt.ts';

export interface ExpectedImportReceiptOptions {
  readonly ownerSubject: string;
  readonly nativeBinding?: string;
  readonly now?: number;
}

type ImportBatches = AsyncIterable<BrainImportBatch> | Iterable<BrainImportBatch>;

const MEASURING_OWNER_SUBJECT = 'ImportMeasure0000000000000000Own';

function contentDocuments(batch: BrainImportBatch): readonly string[] {
  if (batch.table !== 'doc_updates' && batch.table !== 'doc_update_chunks') return [];
  return batch.rows.map((row) => String(row.doc_id));
}

function awaitsChunks(tx: BrainTransaction, documentId: string): boolean {
  return (
    tx.query(
      `SELECT 1 FROM doc_updates u WHERE u.doc_id = ? AND u.chunk_count > 1 AND u.chunk_count - 1 >
         (SELECT COUNT(*) FROM doc_update_chunks c
           WHERE c.doc_id = u.doc_id AND c.epoch = u.epoch AND c.seq = u.seq)
       LIMIT 1`,
      [documentId],
    ).rows.length > 0
  );
}

function verifyAndReleaseDocument(tx: BrainTransaction, documentId: string): DocumentReceipt {
  const document = tx.query<ReceiptDocumentRow>(
    `SELECT ${RECEIPT_DOCUMENT_COLUMNS} FROM docs WHERE doc_id = ?`,
    [documentId],
  ).rows[0];
  if (document === undefined) throw new Error(`Imported document ${documentId} is missing`);
  const receipt = computeDocumentReceipt(
    tx,
    document,
    ({ parent_folder_id, name }) => `${importedFolderPath(tx, parent_folder_id) ?? ''}${name}`,
  );
  tx.query('DELETE FROM doc_updates WHERE doc_id = ?', [documentId]);
  return receipt;
}

class DocumentVerification {
  readonly receipts = new Map<string, DocumentReceipt>();
  #arriving: string | undefined;

  apply(tx: BrainTransaction, batch: BrainImportBatch, context: BrainImportApplyContext): void {
    const documents = contentDocuments(batch);
    const late = documents.find((documentId) => this.receipts.has(documentId));
    if (late !== undefined)
      throw new Error(`Content for document ${late} arrived after the document was verified`);
    applyBrainImportBatch(tx, batch, context);
    const arriving = documents.at(-1);
    if (arriving === undefined) return;
    for (const documentId of new Set([this.#arriving ?? arriving, ...documents]))
      if (documentId !== arriving && !awaitsChunks(tx, documentId))
        this.receipts.set(documentId, verifyAndReleaseDocument(tx, documentId));
    this.#arriving = arriving;
  }
}

async function readSealedImport<T>(
  manifest: BrainImportManifest,
  batches: ImportBatches,
  options: ExpectedImportReceiptOptions,
  read: (
    tx: BrainTransaction,
    verifiedDocuments: ReadonlyMap<string, DocumentReceipt>,
  ) => Synchronous<T>,
): Promise<T> {
  assertBrainImportManifest(manifest);
  const db = openNodeSqliteDb(
    '',
    options.nativeBinding === undefined ? {} : { nativeBinding: options.nativeBinding },
  );
  try {
    await applyLocalBrainMigrations(db);
    const brainId = generateResourceId('brain');
    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'expected']);
      tx.query(
        "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, 'okcloud')",
        [options.ownerSubject],
      );
      assertBrainImportTargetEmpty(tx);
    });
    const context = {
      brainId,
      principals: {
        ownerSubject: options.ownerSubject,
        ownerLocalIds: normalizeOwnerLocalIds(manifest.ownerLocalIds),
      },
    };
    const verification = new DocumentVerification();
    for await (const batch of batches)
      await db.transaction((tx) => verification.apply(tx, batch, context));
    await db.transaction((tx) => sealBrainImport(tx, { brainId, now: options.now ?? Date.now() }), {
      alarmScheduling: true,
    });
    return await db.transaction((tx) => read(tx, verification.receipts));
  } finally {
    db.close();
  }
}

export function computeExpectedImportReceipt(
  manifest: BrainImportManifest,
  batches: ImportBatches,
  options: ExpectedImportReceiptOptions,
): Promise<BrainImportReceipt> {
  return readSealedImport(manifest, batches, options, (tx, verifiedDocuments) =>
    computeBrainImportReceipt(tx, { verifiedDocuments }),
  );
}

export function measureImportedDocumentBytes(
  manifest: BrainImportManifest,
  batches: ImportBatches,
  options: { readonly nativeBinding?: string } = {},
): Promise<number> {
  return readSealedImport(
    manifest,
    batches,
    { ...options, ownerSubject: MEASURING_OWNER_SUBJECT },
    (tx, verifiedDocuments) => {
      let bytes = 0;
      computeBrainImportReceipt(tx, {
        verifiedDocuments,
        onPageBytes: (pageBytes, path) => {
          if (documentStorageCounts(path)) bytes += pageBytes;
        },
      });
      return bytes;
    },
  );
}
