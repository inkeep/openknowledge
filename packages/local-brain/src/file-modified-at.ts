import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';

export function fileModifiedAt(modified: number): number {
  const now = Date.now();
  return modified > 0 && modified < now ? modified : now;
}

export function documentFileTime(modifiedNs: string): number {
  return fileModifiedAt(Number(BigInt(modifiedNs) / 1_000_000n));
}

export function setDocumentFileTime(tx: BrainTransaction, docId: DocId, modifiedNs: string): void {
  tx.query('UPDATE docs SET content_modified_at = ? WHERE doc_id = ?', [
    documentFileTime(modifiedNs),
    docId,
  ]);
}
