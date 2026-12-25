import {
  useCloudUploadRetryingPaths,
  useCloudUploadWaitingPaths,
} from '@/editor/image-upload/cloud-upload-queue';
import { useDroppedUploadRows, useSettledAssetRows } from '@/lib/arriving-asset-links';
import { useAssetUploadStatuses } from '@/lib/asset-upload-status';
import { treePathSignature } from './file-tree-adapter';
import { computeAncestors } from './file-tree-utils';

export function usePendingUploadSources() {
  const statuses = useAssetUploadStatuses();
  const waitingPaths = useCloudUploadWaitingPaths();
  const retryingPaths = useCloudUploadRetryingPaths();
  const settled = useSettledAssetRows();
  const dropped = useDroppedUploadRows();
  return { statuses, waitingPaths, retryingPaths, settled, dropped };
}

export function usePendingUploadFolders(): readonly string[] {
  const { statuses, waitingPaths, settled, dropped } = usePendingUploadSources();
  const folders = new Set(
    [...statuses.keys(), ...waitingPaths, ...settled, ...dropped].flatMap(computeAncestors),
  );
  return foldersInSignature(treePathSignature([...folders]));
}

function foldersInSignature(signature: string): readonly string[] {
  return signature === '' ? [] : signature.split('\0');
}
