import {
  type FolderSyncAncestorObservation,
  type FolderSyncAssetObservation,
  type FolderSyncDocumentObservation,
  type FolderSyncPathObservation,
  type FolderSyncPathOccupant,
  foldAssetName,
  foldCatalogName,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { type AssetDigestKind, ROOT_PARENT_SENTINEL } from '../db/schema.ts';
import { readLogHead } from '../doclog/log-state.ts';
import { splitPath } from '../registry/catalog/names.ts';

interface DocumentRow {
  readonly doc_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly current_epoch: string;
  readonly path_revision: number;
  readonly deleted_at: number | null;
}

interface AssetRow {
  readonly asset_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly sha256: string;
  readonly digest_kind: AssetDigestKind;
  readonly part_size: number | null;
  readonly byte_length: number;
  readonly content_type: string;
  readonly content_revision: number;
  readonly path_revision: number;
  readonly deleted_at: number | null;
}

function folderPath(
  tx: BrainTransaction,
  brainId: string,
  folderId: string | null,
): { readonly path: string; readonly live: boolean } {
  if (folderId === null) return { path: '', live: true };
  const chain = tx.query<{ name: string; deleted_at: number | null }>(
    `WITH RECURSIVE chain(folder_id, parent_folder_id, name, deleted_at, depth) AS (
       SELECT folder_id, parent_folder_id, name, deleted_at, 0 FROM folders
        WHERE folder_id = ? AND brain_id = ?
       UNION ALL
       SELECT f.folder_id, f.parent_folder_id, f.name, f.deleted_at, c.depth + 1
         FROM folders f JOIN chain c ON f.folder_id = c.parent_folder_id
        WHERE f.brain_id = ?
     )
     SELECT name, deleted_at FROM chain ORDER BY depth DESC`,
    [folderId, brainId, brainId],
  ).rows;
  return {
    path: chain.map((row) => row.name).join('/'),
    live: chain.length > 0 && chain.every((row) => row.deleted_at === null),
  };
}

function joined(parent: string, leaf: string): string {
  return parent === '' ? leaf : `${parent}/${leaf}`;
}

export function observeFolderSyncDocument(
  tx: BrainTransaction,
  brainId: string,
  docId: string,
): FolderSyncDocumentObservation | undefined {
  const row = tx.query<DocumentRow>(
    `SELECT doc_id, parent_folder_id, name, current_epoch, path_revision, deleted_at
       FROM docs WHERE doc_id = ? AND brain_id = ?`,
    [docId, brainId],
  ).rows[0];
  if (row === undefined) return undefined;
  const parent = folderPath(tx, brainId, row.parent_folder_id);
  return {
    docId: row.doc_id,
    epoch: row.current_epoch,
    headSeq: readLogHead(tx, parseDocId(row.doc_id), row.current_epoch),
    pathRevision: Number(row.path_revision),
    deleted: row.deleted_at !== null || !parent.live,
    parentFolderId: row.parent_folder_id,
    path: joined(parent.path, row.name),
  };
}

export function observeFolderSyncAsset(
  tx: BrainTransaction,
  brainId: string,
  assetId: string,
): FolderSyncAssetObservation | undefined {
  const row = tx.query<AssetRow>(
    `SELECT asset_id, parent_folder_id, name, sha256, digest_kind, part_size, byte_length,
            content_type, content_revision, path_revision, deleted_at
       FROM assets WHERE asset_id = ? AND brain_id = ?`,
    [assetId, brainId],
  ).rows[0];
  if (row === undefined) return undefined;
  const parent = folderPath(tx, brainId, row.parent_folder_id);
  return {
    assetId: row.asset_id,
    contentRevision: Number(row.content_revision),
    pathRevision: Number(row.path_revision),
    deleted: row.deleted_at !== null || !parent.live,
    parentFolderId: row.parent_folder_id,
    path: joined(parent.path, row.name),
    sha256: row.sha256,
    digestKind: row.digest_kind,
    partSize: row.part_size === null ? null : Number(row.part_size),
    byteLength: Number(row.byte_length),
    contentType: row.content_type,
  };
}

function sameFold<Row extends { readonly name: string }>(
  rows: readonly Row[],
  fold: string,
): Row[] {
  return rows.filter((row) => foldCatalogName(row.name) === fold);
}

function preferred<Row extends { readonly name: string; readonly name_fold: string | null }>(
  rows: readonly Row[],
  name: string,
  fold: string,
): Row | undefined {
  return (
    rows.find((row) => row.name === name) ?? rows.find((row) => row.name_fold === fold) ?? rows[0]
  );
}

const LIVE_SIBLING = `brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
                      AND parent_folder_id IS ? AND deleted_at IS NULL`;

interface SiblingRow {
  readonly item_id: string;
  readonly name: string;
  readonly name_fold: string | null;
}

function catalogSibling(
  tx: BrainTransaction,
  table: 'folders' | 'docs',
  brainId: string,
  parentFolderId: string | null,
  leaf: string,
): { readonly itemId: string | undefined; readonly contested: boolean } {
  const select =
    table === 'folders'
      ? 'SELECT folder_id AS item_id, name, name_fold FROM folders'
      : 'SELECT doc_id AS item_id, name, name_fold FROM docs';
  const fold = foldCatalogName(leaf);
  const parent = [brainId, parentFolderId ?? ROOT_PARENT_SENTINEL, parentFolderId];
  const siblings = `${select} WHERE ${LIVE_SIBLING}`;
  const rows = sameFold(
    tx.query<SiblingRow>(
      `${siblings} AND name_fold = ? UNION ALL ${siblings} AND name_fold IS NULL`,
      [...parent, fold, ...parent],
    ).rows,
    fold,
  );
  return {
    itemId: preferred(rows, leaf, fold)?.item_id,
    contested: rows.length > 1,
  };
}

function occupantOf(
  tx: BrainTransaction,
  brainId: string,
  parentFolderId: string | null,
  leaf: string,
): Pick<FolderSyncPathObservation, 'occupant' | 'contested'> {
  const folder = catalogSibling(tx, 'folders', brainId, parentFolderId, leaf);
  if (folder.itemId !== undefined)
    return {
      occupant: { kind: 'folder', itemId: folder.itemId },
      ...(folder.contested && { contested: true }),
    };
  const doc = catalogSibling(tx, 'docs', brainId, parentFolderId, leaf);
  if (doc.itemId !== undefined)
    return {
      occupant: { kind: 'document', itemId: doc.itemId },
      ...(doc.contested && { contested: true }),
    };
  const params = [
    brainId,
    parentFolderId ?? ROOT_PARENT_SENTINEL,
    parentFolderId,
    foldAssetName(leaf),
  ];
  const asset = tx.query<{ asset_id: string }>(
    `SELECT asset_id FROM assets WHERE ${LIVE_SIBLING} AND name_fold = ?`,
    params,
  ).rows[0]?.asset_id;
  if (asset !== undefined) return { occupant: { kind: 'asset', itemId: asset } };
  const link = tx.query<{ symlink_id: string; target: string }>(
    `SELECT symlink_id, target FROM symlinks WHERE ${LIVE_SIBLING} AND name_fold = ?`,
    params,
  ).rows[0];
  return {
    occupant:
      link === undefined ? null : { kind: 'symlink', itemId: link.symlink_id, target: link.target },
  };
}

export function folderSyncFolderHolds(
  tx: BrainTransaction,
  brainId: string,
  folderId: string,
): boolean {
  return (
    tx.query<{ held: number }>(
      `SELECT 1 AS held FROM folders
        WHERE +brain_id = ? AND unlikely(parent_folder_id IS ?) AND deleted_at IS NULL
       UNION ALL
       SELECT 1 FROM docs
        WHERE +brain_id = ? AND unlikely(parent_folder_id IS ?) AND deleted_at IS NULL
       UNION ALL
       SELECT 1 FROM assets
        WHERE +brain_id = ? AND unlikely(parent_folder_id IS ?) AND deleted_at IS NULL
       UNION ALL
       SELECT 1 FROM symlinks
        WHERE +brain_id = ? AND unlikely(parent_folder_id IS ?) AND deleted_at IS NULL
       UNION ALL
       SELECT 1 FROM uploads
        WHERE +brain_id = ? AND unlikely(parent_folder_id IS ?)
          AND state IN ('uploading', 'unfinished')
          AND replace_expected_etag IS NULL AND sync_operation_id IS NULL
       LIMIT 1`,
      Array.from({ length: 5 }, () => [brainId, folderId]).flat(),
    ).rows.length > 0
  );
}

export function observeFolderSyncAncestors(
  tx: BrainTransaction,
  brainId: string,
  path: string,
): FolderSyncAncestorObservation[] {
  const { parentPath } = splitPath(path);
  const ancestors: FolderSyncAncestorObservation[] = [];
  let ancestorPath = '';
  let parentFolderId: string | null = null;
  let reached = true;
  for (const segment of parentPath === '' ? [] : parentPath.split('/')) {
    ancestorPath = joined(ancestorPath, segment);
    const occupant: FolderSyncPathOccupant = reached
      ? occupantOf(tx, brainId, parentFolderId, segment).occupant
      : null;
    ancestors.push({ path: ancestorPath, occupant });
    if (occupant?.kind === 'folder') parentFolderId = occupant.itemId;
    else reached = false;
  }
  return ancestors;
}

export function observeFolderSyncPath(
  tx: BrainTransaction,
  brainId: string,
  path: string,
): FolderSyncPathObservation {
  const { parentPath, leaf } = splitPath(path);
  let parentFolderId: string | null = null;
  let parentContested = false;
  for (const segment of parentPath === '' ? [] : parentPath.split('/')) {
    const folder = catalogSibling(tx, 'folders', brainId, parentFolderId, segment);
    parentContested ||= folder.contested;
    if (folder.itemId === undefined)
      return {
        parent: { kind: 'missing' },
        occupant: null,
        ...(parentContested && { contested: true }),
      };
    parentFolderId = folder.itemId;
  }
  return {
    parent:
      parentFolderId === null ? { kind: 'root' } : { kind: 'folder', folderId: parentFolderId },
    ...occupantOf(tx, brainId, parentFolderId, leaf),
    ...(parentContested && { contested: true }),
  };
}
