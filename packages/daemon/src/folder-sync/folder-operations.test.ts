import type { FolderSyncOperation } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import type { FolderSyncSnapshotEntry } from './api.ts';
import { FolderSyncFolders } from './folder-operations.ts';
import type { FolderSyncSession } from './session.ts';

const ROOT = { kind: 'root' } as const;

const at = (path: string) =>
  ({
    index: 0,
    subject: { kind: 'path', path },
    path,
    parent: ROOT,
    pathVersion: `ofs1.path-${path}`,
  }) as const;

const folderAt = (path: string, folderId: string): FolderSyncSnapshotEntry => ({
  ...at(path),
  kind: 'folder',
  folderId,
});

function foldersOver(
  entries: readonly FolderSyncSnapshotEntry[],
  refuses: (path: string) => boolean = () => false,
) {
  const turns: string[][] = [];
  const session = {
    offers: () => true,
    exclusive: (body: (identity: never) => Promise<unknown>) => {
      turns.push([]);
      return body({} as never);
    },
    api: {
      snapshot: async () => ({ entries }),
    },
    gate: { require: () => ({}) },
    runAutomatic: async (
      _identity: unknown,
      planned: readonly { readonly operation: FolderSyncOperation }[],
    ) => {
      const receipts = [];
      for (const { operation } of planned) {
        if (!('path' in operation)) throw new Error('only folder operations are planned here');
        turns.at(-1)?.push(operation.path);
        if (refuses(operation.path))
          return {
            kind: 'refused',
            operationId: operation.operationId,
            reason: 'folder_not_empty',
            receipts,
          };
        receipts.push({ item: { itemId: `made-${operation.path}` }, result: operation });
      }
      return { kind: 'applied', receipts };
    },
  };
  return { turns, folders: new FolderSyncFolders(session as unknown as FolderSyncSession) };
}

test('a folder replaced in the cloud after it was listed is not deleted', async () => {
  const { folders, turns } = foldersOver([folderAt('work', 'theirs'), folderAt('mine', 'm')]);
  expect(
    await folders.delete([
      { path: 'work', folderId: 'w' },
      { path: 'mine', folderId: 'm' },
    ]),
  ).toEqual(
    new Map([
      ['work', { kind: 'kept', reason: 'replaced' }],
      ['mine', { kind: 'gone' }],
    ]),
  );
  expect(turns.flat()).toEqual(['mine']);
});

test('a new folder whose parent name a cloud file holds is refused, not dropped', async () => {
  const { folders } = foldersOver([
    { ...at('a'), kind: 'symlink', item: { kind: 'symlink', itemId: 'link' }, target: 'b' },
    { ...at('a/b'), kind: 'absent' },
  ]);
  expect(await folders.create(['a/b'])).toEqual(
    new Map([['a/b', { kind: 'refused', reason: 'occupied' }]]),
  );
});

test('a new folder whose parent the cloud cannot show yet waits, because nothing was refused', async () => {
  const { folders } = foldersOver([
    { ...at('a'), kind: 'unavailable', reason: 'busy' } as never,
    { ...at('a/b'), kind: 'absent' },
  ]);
  expect(await folders.create(['a/b'])).toEqual(new Map([['a/b', { kind: 'waiting' }]]));
});

test('other folder sync work gets a turn after each folder the cloud keeps', async () => {
  const { folders, turns } = foldersOver(
    [folderAt('a', '1'), folderAt('b', '2'), folderAt('c', '3')],
    (path) => path !== 'c',
  );
  const outcomes = await folders.delete([
    { path: 'a', folderId: '1' },
    { path: 'b', folderId: '2' },
    { path: 'c', folderId: '3' },
  ]);
  expect([...outcomes.values()].map(({ kind }) => kind)).toEqual(['kept', 'kept', 'gone']);
  expect(turns).toEqual([['a'], ['b'], ['c']]);
});
