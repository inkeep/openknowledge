import { randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { classifyDiskEntry, Trash } from '@inkeep/openknowledge-daemon';
import {
  getLogger,
  tracedCopyFile,
  tracedMkdir,
  tracedRm,
  tracedRmdir,
} from '@inkeep/openknowledge-server';
import type { BrainStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { type FolderIdentity, holdsRecordedFolder } from './folder-identity.ts';
import {
  carryFolderRecords,
  type FolderMove,
  folderIdentityToRecord,
  foldersAwaitingMove,
  movedFolderPath,
  pathCovers,
  resolveFolderTarget,
} from './folder-projector.ts';
import { holdsStoredBytes, linkSnapshot, type StoredBytes, storedUnder } from './local-links.ts';

export interface ClearedFolders {
  readonly transact: BrainStorageBundle['transactCanonical'];
  readonly bindingId: string;
  readonly folder: string;
  readonly trashDir: string;
  readonly assertLanding: () => void;
  readonly mayMoveFolder: (path: string) => boolean;
}

const log = getLogger('local-links');

async function trashedFiles(trashDir: string): Promise<ReadonlyMap<string, readonly string[]>> {
  const found = new Map<string, string[]>();
  if (!existsSync(trashDir)) return found;
  for (const entry of await readdir(trashDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const relPath = relative(trashDir, path).split(sep).slice(1).join('/');
    found.set(relPath, [...(found.get(relPath) ?? []), path]);
  }
  return found;
}

function onDisk(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function recordedUnder(
  tx: BrainTransaction,
  workspaceId: string,
  bindingId: string,
  path: string,
): {
  readonly stored: readonly StoredBytes[];
  readonly folders: readonly { readonly folder_id: string; readonly rel_path: string }[];
} {
  const livePictures = new Set(
    tx
      .query<{ rel_path: string }>(
        `SELECT c.rel_path FROM asset_custody c JOIN assets a ON a.asset_id = c.asset_id
         WHERE c.workspace_id = ? AND a.deleted_at IS NULL`,
        [workspaceId],
      )
      .rows.map(({ rel_path }) => rel_path),
  );
  return {
    stored: storedUnder(tx, workspaceId, path).filter(
      ({ bytes, rel_path }) => bytes !== null || livePictures.has(rel_path),
    ),
    folders: tx
      .query<{ folder_id: string; rel_path: string }>(
        'SELECT folder_id, rel_path FROM local_projected_folders WHERE binding_id = ? ORDER BY rel_path',
        [bindingId],
      )
      .rows.filter(({ rel_path }) => pathCovers(path, rel_path)),
  };
}

async function layBack(
  { transact, bindingId, folder, trashDir, assertLanding }: ClearedFolders,
  workspaceId: string,
  move: FolderMove & FolderIdentity,
  trashed: ReadonlyMap<string, readonly string[]>,
): Promise<{ readonly files: number; readonly withoutCopy: number }> {
  const { kind } = classifyDiskEntry(folder, move.from);
  const stands = holdsRecordedFolder(folderIdentityToRecord(folder, move.from), move);
  if (kind !== 'link' && kind !== 'absent' && !stands) return { files: 0, withoutCopy: 0 };
  const place = { ...move, to: stands ? move.from : move.to };
  const { stored, folders } = await transact((tx) =>
    recordedUnder(tx, workspaceId, bindingId, move.from),
  );
  const missing = stored
    .map((held) => ({
      held,
      relPath: movedFolderPath(place, held.rel_path),
      copy: trashed.get(held.rel_path)?.find((path) => holdsStoredBytes(held, readFileSync(path))),
    }))
    .filter(({ relPath }) => !onDisk(join(folder, relPath)));
  if (kind !== 'link' && !missing.some(({ copy }) => copy !== undefined))
    return { files: 0, withoutCopy: 0 };

  const trash = new Trash({ boundFolder: folder, trashDir });
  const takeBack: Array<() => Promise<void>> = [];
  let files = 0;
  try {
    for (const { rel_path } of folders) {
      const target = resolveFolderTarget(folder, movedFolderPath(place, rel_path));
      if (onDisk(target)) continue;
      assertLanding();
      await tracedMkdir(target, { recursive: true });
      takeBack.push(() => tracedRmdir(target));
    }
    for (const { held, relPath, copy } of missing) {
      const source =
        copy ??
        (held.bytes === null
          ? undefined
          : await trash.preserveBytes(held.rel_path, randomUUID(), held.bytes));
      if (source === undefined) continue;
      const parent = resolveFolderTarget(folder, posix.dirname(relPath));
      const target = join(parent, posix.basename(relPath));
      assertLanding();
      await tracedCopyFile(source, target, constants.COPYFILE_EXCL);
      takeBack.push(async () => {
        if (readFileSync(target).equals(readFileSync(source))) await tracedRm(target);
      });
      files++;
    }
    await transact((tx) => {
      if (!stands) carryFolderRecords(tx, bindingId, workspaceId, folders, move);
      for (const { folder_id, rel_path } of folders) {
        const identity = folderIdentityToRecord(folder, movedFolderPath(place, rel_path));
        if (identity === undefined) throw new Error('A folder laid back is not on disk');
        tx.query(
          'UPDATE local_projected_folders SET device = ?, inode = ?, birth = ? WHERE binding_id = ? AND folder_id = ?',
          [identity.device, identity.inode, identity.birth, bindingId, folder_id],
        );
      }
      assertLanding();
    });
  } catch (error) {
    for (const step of takeBack.reverse())
      await step().catch((err) =>
        log.warn(
          { err, from: move.from, to: move.to },
          'Something laid back could not be taken away again',
        ),
      );
    throw error;
  }
  return { files, withoutCopy: missing.length - files };
}

export async function layBackClearedFolders(cleared: ClearedFolders): Promise<void> {
  const { transact, bindingId, trashDir } = cleared;
  const snapshot = await linkSnapshot({ transact, bindingId });
  if (snapshot === undefined || snapshot.rows.length === 0) return;
  const { workspaceId, brainId, rows } = snapshot;
  const links = new Set(rows.map(({ path }) => path));
  const moves = (await transact((tx) => foldersAwaitingMove(tx, brainId, bindingId))).filter(
    ({ from }) => links.has(from),
  );
  if (moves.length === 0) return;
  const trashed = trashedFiles(trashDir);
  for (const move of moves) {
    const { from, to } = move;
    try {
      if (!cleared.mayMoveFolder(from) || !cleared.mayMoveFolder(to)) continue;
      const { files, withoutCopy } = await layBack(cleared, workspaceId, move, await trashed);
      if (files > 0 || withoutCopy > 0)
        log.info(
          { from, to, files, withoutCopy },
          'Files cleared away for a link were laid back where a copy of them was left',
        );
    } catch (error) {
      log.warn(
        { err: error, from, to },
        'Files cleared away for a link could not be laid back; an opening tries again while the folder waits to move',
      );
    }
  }
}
