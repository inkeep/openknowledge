import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, test } from 'vitest';
import { catalogSnapshotOf, folderGraphOf } from './namespace-listing.ts';
import {
  type AssetRowInput,
  NamespaceReplica,
  type SymlinkRowInput,
  type UploadRowInput,
} from './namespace-replica.ts';

const PLAN = parseDocId('plan');
const notes = { folderId: 'notes', parentFolderId: null, name: 'notes' };
const plan = { id: PLAN, parentFolderId: 'notes', name: 'plan.md', currentEpoch: 'e1' };
const chart: AssetRowInput = {
  assetId: 'chart',
  parentFolderId: 'notes',
  name: 'chart.png',
  nameFold: 'chart.png',
  ext: 'png',
  sha256: 'a'.repeat(64),
  digestKind: 'sha256',
  partSize: null,
  storedKey: 'stored-chart',
  byteLength: 4,
  contentType: 'image/png',
  executable: false,
  scanVerdict: 'not-scanned',
  updatedAt: 1,
  contentModifiedAt: 1,
};
const scan: UploadRowInput = {
  uploadId: 'upload-scan',
  assetId: 'scan',
  parentFolderId: 'notes',
  name: 'scan.pdf',
  nameFold: 'scan.pdf',
  ext: 'pdf',
  byteLength: 9,
  state: 'uploading',
  updatedAt: 1,
};
const link: SymlinkRowInput = {
  symlinkId: 'link',
  parentFolderId: 'notes',
  name: 'latest.md',
  nameFold: 'latest.md',
  target: 'plan.md',
  targetKind: 'page',
};

const replica = () => NamespaceReplica.fromRows([notes], [plan], [chart], [scan], [link]);

const listed = (of: NamespaceReplica) => ({
  pages: catalogSnapshotOf(of),
  folders: folderGraphOf(of),
});

const atRoot = (name: string) => ({ parentFolderId: null, name, nameFold: name });

test('an unchanged brain hands out the listing it already has', () => {
  const brain = replica();
  const { pages, folders } = listed(brain);

  expect(listed(brain).pages).toBe(pages);
  expect(listed(brain).folders).toBe(folders);
});

test.each<[string, (brain: NamespaceReplica) => void]>([
  ['a new folder', (brain) => brain.addFolder({ ...notes, folderId: 'drafts', name: 'drafts' })],
  ['a new page', (brain) => brain.addDoc({ ...plan, id: parseDocId('idea'), name: 'idea.md' })],
  ['a page made executable', (brain) => brain.setDocExecutable(PLAN, true)],
  ['a moved page', (brain) => brain.moveNode(PLAN, atRoot('plan.md'))],
  ['a renamed folder', (brain) => brain.moveNode('notes', atRoot('archive'))],
  ['a removed page', (brain) => brain.removeNode(PLAN)],
  ['a removed folder', (brain) => brain.removeNode('notes')],
  ['a new file', (brain) => brain.addAsset({ ...chart, assetId: 'map', ...atRoot('map.png') })],
  ['a moved file', (brain) => brain.moveAsset('chart', { ...atRoot('c.png'), updatedAt: 2 })],
  ['a removed file', (brain) => brain.removeAsset('chart')],
  ['a started upload', (brain) => brain.addUpload({ ...scan, assetId: 'b', ...atRoot('b.pdf') })],
  ['a finished upload', (brain) => brain.removeUpload('scan')],
])('%s shows in the next listing', (_change, apply) => {
  const read = replica();
  const unread = replica();
  const before = listed(read);

  apply(read);
  apply(unread);

  expect(listed(read)).toEqual(listed(unread));
  expect(listed(read)).not.toEqual(before);
});

test.each<[string, (brain: NamespaceReplica) => void]>([
  ['a new link', (brain) => brain.addSymlink({ ...link, symlinkId: 'two', ...atRoot('two.md') })],
  ['a moved link', (brain) => brain.moveSymlink('link', atRoot('latest.md'))],
  ['a repointed link', (brain) => brain.repointSymlink('link', 'other.md', 'unknown')],
  ['a removed link', (brain) => brain.removeSymlink('link')],
])('%s counts as a change of the listing', (_change, apply) => {
  const brain = replica();
  const before = brain.version;

  apply(brain);

  expect(brain.version).toBeGreaterThan(before);
});
