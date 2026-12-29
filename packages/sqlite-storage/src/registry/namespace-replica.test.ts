import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, test } from 'vitest';
import { NamespaceReplica } from './namespace-replica.ts';

test('loads 130000 siblings in order under a non-root folder', () => {
  const children = Array.from({ length: 130_000 }, (_, i) => ({
    folderId: String(i),
    parentFolderId: 'parent',
    name: `child-${i}`,
  }));
  const replica = NamespaceReplica.fromRows(
    [...children, { folderId: 'parent', parentFolderId: null, name: 'parent' }],
    [],
  );

  expect(replica.foldersIn('parent').map((folder) => folder.name)).toEqual(
    children.map((child) => child.name),
  );
});

test('every change to the listing gives it a version it never had, and reading it does not', () => {
  const doc = parseDocId('0f1e2d3c-4b5a-4968-8776-655443322110');
  const file = {
    ext: 'png',
    sha256: 'ab'.repeat(32),
    digestKind: 'sha256' as const,
    partSize: null,
    storedKey: 'stored/a',
    byteLength: 1,
    contentType: 'image/png',
    executable: false,
    scanVerdict: 'not-scanned' as const,
    updatedAt: 1,
    contentModifiedAt: 1,
  };
  const replica = NamespaceReplica.fromRows([], []);
  const changes: Record<string, () => void> = {
    addFolder: () => replica.addFolder({ folderId: 'f', parentFolderId: null, name: 'folder' }),
    addDoc: () =>
      replica.addDoc({ id: doc, parentFolderId: null, name: 'page.md', currentEpoch: 'e1' }),
    setDocExecutable: () => replica.setDocExecutable(doc, true),
    moveNode: () => replica.moveNode(doc, { parentFolderId: 'f', name: 'moved.md' }),
    addAsset: () =>
      replica.addAsset({
        ...file,
        assetId: 'a',
        parentFolderId: null,
        name: 'a.png',
        nameFold: 'a.png',
      }),
    moveAsset: () =>
      replica.moveAsset('a', {
        parentFolderId: 'f',
        name: 'b.png',
        nameFold: 'b.png',
        updatedAt: 2,
      }),
    removeAsset: () => replica.removeAsset('a'),
    addUpload: () =>
      replica.addUpload({
        uploadId: 'u',
        assetId: 'b',
        parentFolderId: null,
        name: 'c.png',
        nameFold: 'c.png',
        ext: 'png',
        byteLength: 1,
        state: 'uploading',
        updatedAt: 1,
      }),
    removeUpload: () => replica.removeUpload('b'),
    addSymlink: () =>
      replica.addSymlink({
        symlinkId: 's',
        parentFolderId: null,
        name: 'link',
        nameFold: 'link',
        target: 'folder',
        targetKind: 'folder',
      }),
    moveSymlink: () =>
      replica.moveSymlink('s', { parentFolderId: null, name: 'other', nameFold: 'other' }),
    repointSymlink: () => replica.repointSymlink('s', 'folder/moved.md', 'file'),
    removeSymlink: () => replica.removeSymlink('s'),
    removeNode: () => replica.removeNode(doc),
  };
  const seen = new Set([replica.version]);
  for (const [name, change] of Object.entries(changes)) {
    change();
    const { version } = replica;
    expect([name, seen.has(version)]).toEqual([name, false]);
    seen.add(version);
    replica.symlinks();
    replica.docsIn(null);
    expect(replica.version).toBe(version);
  }
  const reloaded = NamespaceReplica.fromRows(
    [{ folderId: 'f', parentFolderId: null, name: 'folder' }],
    [],
  );
  expect(seen.has(reloaded.version)).toBe(false);
});
