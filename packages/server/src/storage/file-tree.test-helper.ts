import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  StoredFileLeaf,
  StoredFileListing,
  StoredFileProgress,
  StoredFileRow,
  StoredFileTree,
  StoredListedFileLeaf,
  StoredListedFileRow,
} from './providers.ts';

function leafOf(row: StoredListedFileRow): StoredListedFileLeaf {
  const name = row.path.slice(row.path.lastIndexOf('/') + 1);
  if (row.kind === 'symlink') {
    const { path: _path, resolved: _resolved, ...leaf } = row;
    return { ...leaf, name };
  }
  const { path: _path, ...leaf } = row;
  return { ...leaf, name };
}

export function progressOf(
  rows: readonly StoredListedFileRow[],
  ids: Parameters<StoredFileTree['readProgress']>[0],
): StoredFileProgress {
  return {
    historyBytes: new Map(
      rows.flatMap((row) =>
        row.kind === 'document' && ids.documents.includes(row.id)
          ? [[row.id, row.historyBytes] as const]
          : [],
      ),
    ),
    uploadTimes: new Map(
      rows.flatMap((row) =>
        ids.uploads.includes(row.id) ? [[row.id, row.updatedAt] as const] : [],
      ),
    ),
  };
}

export function fileTreeOf(listing: StoredFileListing): StoredFileTree {
  const children = new Map<string | null, StoredListedFileLeaf[]>();
  const stored = new Map<StoredFileLeaf, StoredFileRow>();
  for (const row of listing.rows) {
    const leaf = leafOf(row);
    stored.set(leaf, row);
    children.set(row.parentFolderId, [...(children.get(row.parentFolderId) ?? []), leaf]);
  }
  return {
    children,
    folderId: listing.folderId,
    folderPath: listing.folderPath,
    folderRevision: listing.folderRevision,
    materialize(leaf, path) {
      const row = stored.get(leaf);
      if (row === undefined) throw new Error(`no stored row for ${leaf.name}`);
      return row.kind === 'document'
        ? { ...row, path: storedDocumentPath(path) }
        : { ...row, path };
    },
    readProgress: async (ids) => progressOf(listing.rows, ids),
  };
}
