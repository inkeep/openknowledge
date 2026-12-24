import type { FolderSyncOperationRefusalReason } from '@inkeep/openknowledge-core/public-api';

const PATH_REFUSALS: ReadonlySet<FolderSyncOperationRefusalReason> = new Set([
  'invalid_name',
  'symlink_outside_brain',
  'symlink_reserved_path',
]);

export function refusesThePath(reason: FolderSyncOperationRefusalReason): boolean {
  return PATH_REFUSALS.has(reason);
}
