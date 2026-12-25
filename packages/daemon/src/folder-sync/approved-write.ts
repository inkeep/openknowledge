import { FolderSyncOutcomeUnknownError } from '../failure-classes.ts';
import type { JournalBatch, JournalOperation } from './journal.ts';
import { targetPath } from './session.ts';

export interface ApprovedWrite {
  readonly reviewId: string;
  readonly path: string;
  readonly digest: string;
  readonly replaces?: string;
}

type ApprovedBatchWrites = Pick<JournalBatch, 'origin' | 'reviewId'> & {
  readonly operations: readonly Pick<JournalOperation, 'operation' | 'remote'>[];
};

function replacesVersion(operation: JournalOperation['operation'], version: string): boolean {
  return (
    operation.kind === 'document_update' &&
    operation.item.expected.kind === 'snapshot' &&
    operation.item.expected.version === version
  );
}

export function approvedWriteLanded(
  batches: readonly ApprovedBatchWrites[],
  { reviewId, path, digest, replaces }: ApprovedWrite,
): boolean {
  const writes = batches
    .filter((batch) => batch.origin === 'approved' && batch.reviewId === reviewId)
    .flatMap((batch) => batch.operations)
    .filter(
      ({ operation }) =>
        'content' in operation &&
        operation.content.digest === `sha256:${digest}` &&
        targetPath(operation) === path &&
        (replaces === undefined || replacesVersion(operation, replaces)),
    );
  if (writes.some((op) => op.remote === 'applied')) return true;
  if (writes.some((op) => op.remote === 'sent')) throw new FolderSyncOutcomeUnknownError();
  return false;
}
