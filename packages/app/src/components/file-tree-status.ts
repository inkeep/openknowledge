import type { CloudAssetStatusEntry } from '@inkeep/openknowledge-core/desktop-bridge';
import { useCloudUploadOwnedPaths } from '@/editor/image-upload/cloud-upload-queue';
import { assetFileName } from '@/lib/asset-file-name';
import { useStoppedUploads } from '@/lib/data/upload-progress';
import { type FileStatus, fileStatus } from '@/lib/file-status';
import { fileEntryToTreePath } from './file-tree-adapter';
import {
  daemonUploadStatus,
  isUploadRow,
  type PendingUploadRows,
} from './file-tree-pending-uploads';
import { isAssetEntry } from './file-tree-utils';

export interface FileRowStatus {
  readonly fileName: string;
  readonly states: readonly FileStatus[];
  readonly daemon: CloudAssetStatusEntry | undefined;
}

interface FileTreeStatusSources {
  readonly daemonStatuses: ReadonlyMap<string, CloudAssetStatusEntry>;
  readonly waitingPaths: ReadonlySet<string>;
  readonly retryingPaths?: ReadonlySet<string>;
  readonly busyPaths?: ReadonlySet<string>;
  readonly offlineUnavailable?: ReadonlySet<string>;
}

export function useFileStatusesByTreePath(rows: PendingUploadRows, sources: FileTreeStatusSources) {
  const owned = useCloudUploadOwnedPaths();
  const stopped = useStoppedUploads(
    rows.documents
      .filter(isAssetEntry)
      .filter(
        (entry) =>
          entry.uploadState === 'uploading' &&
          entry.modified !== '' &&
          !owned.has(entry.path) &&
          !rows.daemonPaths.has(fileEntryToTreePath(entry)),
      ),
  );
  return fileStatusesByTreePath(rows, sources, stopped);
}

export function fileStatusesByTreePath(
  rows: PendingUploadRows,
  sources: FileTreeStatusSources,
  stopped?: ReturnType<typeof useStoppedUploads>,
): ReadonlyMap<string, FileRowStatus> {
  const byPath = new Map<string, FileRowStatus>();
  for (const entry of rows.documents) {
    const treePath = fileEntryToTreePath(entry);
    const daemonPath = rows.daemonPaths.get(treePath);
    const asset = isAssetEntry(entry) ? entry : undefined;
    const uploadRow = isUploadRow(rows, entry);
    const states = fileStatus({
      listing: stopped?.get(treePath) ?? asset?.uploadState,
      daemon: daemonPath === undefined ? undefined : sources.daemonStatuses.get(daemonPath),
      retrying: uploadRow && sources.retryingPaths?.has(treePath),
      waiting: uploadRow && sources.waitingPaths.has(treePath),
      busy: sources.busyPaths?.has(treePath),
      notSaved: sources.offlineUnavailable?.has(treePath),
    });
    if (states.length > 0)
      byPath.set(treePath, {
        fileName: assetFileName(asset?.path ?? treePath),
        states,
        daemon: daemonUploadStatus(rows, sources.daemonStatuses, treePath),
      });
  }
  for (const path of sources.busyPaths ?? []) {
    if (!byPath.has(path))
      byPath.set(path, {
        fileName: assetFileName(path),
        states: [{ kind: 'busy' }],
        daemon: undefined,
      });
  }
  return byPath;
}
