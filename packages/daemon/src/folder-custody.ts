import { posix } from 'node:path';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { FolderSyncReceipt } from '@inkeep/openknowledge-core/public-api';
import { cloudNameFold } from './asset-model.ts';

export interface FolderCustodyRecord {
  readonly relPath: string;
  readonly folderId: string | null;
}

interface Statement {
  get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[];
  run(...params: SQLInputValue[]): unknown;
}

export class FolderCustody {
  readonly #prepare: (sql: string) => Statement;

  constructor(prepare: (sql: string) => Statement) {
    this.#prepare = prepare;
  }

  list(workspaceId: string): FolderCustodyRecord[] {
    return this.#prepare(
      'SELECT rel_path, folder_id FROM folder_custody WHERE workspace_id = ? ORDER BY rel_path',
    )
      .all(workspaceId)
      .map(decode);
  }

  read(workspaceId: string, relPath: string): FolderCustodyRecord | null {
    const row = this.#prepare(
      'SELECT rel_path, folder_id FROM folder_custody WHERE workspace_id = ? AND name_fold = ?',
    ).get(workspaceId, cloudNameFold(relPath));
    return row === undefined ? null : decode(row);
  }

  mirror(workspaceId: string, relPath: string, folderId: string): void {
    if (this.read(workspaceId, relPath)?.folderId === folderId) return;
    this.#write(workspaceId, relPath, folderId);
  }

  keepLocal(workspaceId: string, relPath: string): void {
    this.#write(workspaceId, relPath, null);
  }

  keepLocalUnlessKnown(workspaceId: string, relPath: string): void {
    this.#prepare(
      `INSERT INTO folder_custody (workspace_id, name_fold, rel_path, folder_id)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT(workspace_id, name_fold) DO NOTHING`,
    ).run(workspaceId, cloudNameFold(relPath), relPath);
  }

  recordReceipt(
    workspaceId: string,
    { item, result, produced }: Pick<FolderSyncReceipt, 'item' | 'result' | 'produced'>,
  ): void {
    if (item.kind === 'folder' && result.state === 'tombstone') {
      if (this.read(workspaceId, result.path)?.folderId === item.itemId)
        this.forget(workspaceId, result.path);
      return;
    }
    for (const { resource } of produced)
      if (resource.kind === 'path' && resource.parent.kind === 'folder')
        this.mirror(workspaceId, posix.dirname(resource.path), resource.parent.folderId);
    if (item.kind === 'folder') this.mirror(workspaceId, result.path, item.itemId);
  }

  forget(workspaceId: string, relPath: string): void {
    this.#prepare('DELETE FROM folder_custody WHERE workspace_id = ? AND name_fold = ?').run(
      workspaceId,
      cloudNameFold(relPath),
    );
  }

  #write(workspaceId: string, relPath: string, folderId: string | null): void {
    this.#prepare(
      `INSERT INTO folder_custody (workspace_id, name_fold, rel_path, folder_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, name_fold) DO UPDATE SET
         rel_path = excluded.rel_path, folder_id = excluded.folder_id`,
    ).run(workspaceId, cloudNameFold(relPath), relPath, folderId);
  }
}

function decode(row: Record<string, SQLOutputValue>): FolderCustodyRecord {
  const { rel_path: relPath, folder_id: folderId } = row;
  if (typeof relPath !== 'string')
    throw new TypeError(`folder custody: expected a path, got ${typeof relPath}`);
  if (folderId !== null && typeof folderId !== 'string')
    throw new TypeError(`folder custody: expected a folder ID, got ${typeof folderId}`);
  return { relPath, folderId };
}
