import { isZipContainerAssetClass } from '@inkeep/openknowledge-core/asset-type';
import type { FolderSyncOperation } from '@inkeep/openknowledge-core/public-api';
import {
  isLegacyImportSecretStoredFile,
  isSecretPath,
  isSecretStoredFile,
  newlyEntersSecretPath,
  pathHasSecretBearingDirSegment,
} from '@inkeep/openknowledge-core/secret-paths';
import type { DocRegistry, LinkTreeChange, SymlinkTargetRefusal } from '../storage/providers.ts';
import type { FolderSyncCommitRefusal } from './document-operations.ts';

export const SYMLINK_TARGET_REFUSALS = {
  'invalid-path': 'invalid_name',
  'parent-not-found': 'parent_changed',
  'name-taken': 'destination_conflict',
  'reserved-path': 'symlink_reserved_path',
  'absolute-target': 'symlink_outside_brain',
  'outside-project': 'symlink_outside_brain',
  loop: 'symlink_loop',
  'into-own-ancestor': 'symlink_into_own_ancestor',
  'kind-mismatch': 'symlink_kind_mismatch',
} as const satisfies Record<SymlinkTargetRefusal, FolderSyncCommitRefusal>;

interface PathEffect {
  readonly secretName: boolean;
  readonly links?: LinkTreeChange;
}

function pathEffectOf(operation: FolderSyncOperation, storedClass: string | undefined): PathEffect {
  const zipContainer = storedClass !== undefined && isZipContainerAssetClass(storedClass);
  switch (operation.kind) {
    case 'document_create':
      return {
        secretName: isSecretPath(operation.path),
        links: { createdPaths: [...operation.effects.createsFolders, operation.path] },
      };
    case 'folder_create':
      return {
        secretName: pathHasSecretBearingDirSegment(operation.path),
        links: { createdPaths: [...operation.effects.createsFolders, operation.path] },
      };
    case 'asset_create':
      return {
        secretName: isSecretStoredFile(operation.path, zipContainer),
        links: { createdPaths: [...operation.effects.createsFolders, operation.path] },
      };
    case 'document_rename':
    case 'asset_rename':
      return {
        secretName: newlyEntersSecretPath(operation.fromPath, operation.toPath),
        links: { createdPaths: [...operation.effects.createsFolders, operation.toPath] },
      };
    case 'symlink_create':
      return {
        secretName: false,
        links: {
          createdPaths: operation.effects.createsFolders,
          createdLink: { path: operation.path, target: operation.target },
        },
      };
    case 'symlink_delete':
      return { secretName: false, links: { removedLink: operation.path } };
    case 'asset_update':
      return { secretName: isLegacyImportSecretStoredFile(operation.path, zipContainer) };
    case 'document_update':
    case 'document_mode':
    case 'document_delete':
    case 'asset_delete':
    case 'folder_delete':
      return { secretName: false };
  }
}

export interface PathRefusal {
  readonly reason: FolderSyncCommitRefusal;
  readonly storedSymlinkId?: string;
}

export function pathRefusal(
  registry: Required<Pick<DocRegistry, 'linkRefusalAfter'>>,
  operation: FolderSyncOperation,
  storedClass: string | undefined,
): PathRefusal | undefined {
  const { secretName, links } = pathEffectOf(operation, storedClass);
  if (secretName) return { reason: 'invalid_name' };
  const refusal = links === undefined ? undefined : registry.linkRefusalAfter(links);
  return refusal && { ...refusal, reason: SYMLINK_TARGET_REFUSALS[refusal.reason] };
}
