import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import type { FolderSyncReceipt } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CustodyStore, EMPTY_REPLICA_UPDATE } from '../custody-store.ts';
import { CustodyLocalPhases, type LocalPhaseHost } from './local-phases.ts';
import { documentContentOf, ManifestBuilder, SnapshotIndex } from './manifest.ts';

const WORKSPACE = 'workspace-1';
const FOLDER = '99999999-9999-4999-8999-999999999999';
const DOC = '11111111-1111-4111-8111-111111111111';

let dir: string;
let custody: CustodyStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'local-phases-'));
  custody = CustodyStore.open(join(dir, 'custody.db'));
});

afterEach(() => {
  custody.close();
  rmSync(dir, { recursive: true, force: true });
});

function renameOperation() {
  const builder = new ManifestBuilder(
    new SnapshotIndex([
      {
        index: 0,
        subject: { kind: 'path', path: 'old.md' },
        kind: 'document',
        item: { kind: 'document', itemId: DOC },
        version: 'ofs1.doc-v0',
        path: 'old.md',
        parent: { kind: 'root' },
        pathVersion: 'ofs1.path-doc',
        content: { source: '# Old\n', digest: `sha256:${'a'.repeat(64)}`, length: 6 },
      },
      {
        index: 1,
        subject: { kind: 'path', path: 'moved.md' },
        kind: 'absent',
        path: 'moved.md',
        parent: { kind: 'folder', folderId: FOLDER },
        pathVersion: 'ofs1.absent-moved.md',
      },
    ]),
  );
  builder.rename(
    'document_rename',
    'old.md',
    'moved.md',
    { kind: 'document', itemId: DOC },
    'ofs1.doc-v0',
    null,
  );
  const [operation] = builder.operations();
  if (operation?.kind !== 'document_rename') throw new Error('the builder produced no rename');
  return operation;
}

const renameReceipt: FolderSyncReceipt = {
  item: { kind: 'document', itemId: DOC },
  result: { state: 'present', path: 'moved.md', version: 'ofs1.doc-v1' },
  produced: [],
  commitId: 'commit',
};

const receiptAt = (documentVersion: string): FolderSyncReceipt => ({
  ...renameReceipt,
  result: { state: 'present', path: 'moved.md', version: 'ofs1.doc-v1', documentVersion },
});

function host(refused: string): LocalPhaseHost {
  const unexpected = (name: string) => () => {
    throw new Error(`${name} is not part of a rename's local settlement`);
  };
  return {
    custody,
    workspaceId: WORKSPACE,
    boundFolder: dir,
    assertAdmitted: (relPath) => {
      if (relPath === refused) throw new Error(`${relPath} is outside the synced folder`);
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    nextSeq: () => 2,
    noteAssetCloudChange: unexpected('noteAssetCloudChange'),
    settleRecoveredAsset: unexpected('settleRecoveredAsset'),
    dropBinding: () => undefined,
    clearStuck: unexpected('clearStuck'),
    relocateStuck: () => undefined,
    documentKey: unexpected('documentKey'),
    settleCreatedPage: unexpected('settleCreatedPage'),
    settleDiskLink: unexpected('settleDiskLink'),
  };
}

test('a recovered automatic rename whose destination has left the synced folder does not move the page there', async () => {
  writeFileSync(join(dir, 'moved.md'), '# Old\n');
  custody.commitMapping({ workspaceId: WORKSPACE, docId: DOC }, 1, {
    relPath: 'old.md',
    contentHash: 'hash-of-old',
  });

  await expect(
    new CustodyLocalPhases(host('moved.md')).settleAutomatic(renameOperation(), renameReceipt),
  ).rejects.toThrow('moved.md is outside the synced folder');

  expect(custody.findMappingByPath(WORKSPACE, 'old.md')?.docId).toBe(DOC);
  expect(custody.findMappingByPath(WORKSPACE, 'moved.md')).toBeNull();
});

test('a recovered automatic rename inside the synced folder moves the page to its new name', async () => {
  writeFileSync(join(dir, 'moved.md'), '# Old\n');
  custody.commitMapping({ workspaceId: WORKSPACE, docId: DOC }, 1, {
    relPath: 'old.md',
    contentHash: 'hash-of-old',
  });

  await expect(
    new CustodyLocalPhases(host('elsewhere.md')).settleAutomatic(renameOperation(), renameReceipt),
  ).resolves.toBe('done');

  expect(custody.findMappingByPath(WORKSPACE, 'moved.md')?.docId).toBe(DOC);
  expect(custody.findMappingByPath(WORKSPACE, 'old.md')).toBeNull();
});

const VERSION = '9c694ed0-0151-4e52-a924-25fed9152abe.1';
const OTHER_VERSION = 'e1f0b7a4-5d0c-4f0e-8a55-0d9f3c1f7b21.4';

function copyOf(pageId: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, pageId);
  return Y.encodeStateAsUpdate(doc);
}

test.each([
  { witness: 'its saved copy', replicaUpdate: copyOf('doc_other'), remoteRevision: undefined },
  {
    witness: 'its saved version',
    replicaUpdate: EMPTY_REPLICA_UPDATE,
    remoteRevision: OTHER_VERSION,
  },
])(
  "a recovered rename leaves another page's file at the page's old Cloud name alone, by $witness",
  async ({ replicaUpdate, remoteRevision }) => {
    writeFileSync(join(dir, 'old.md'), '# Other\n');
    custody.commit({
      key: { workspaceId: WORKSPACE, docId: 'other-file' },
      seq: 1,
      replicaUpdate,
      baseBytes: new TextEncoder().encode('# Other\n'),
      mapping: {
        relPath: 'old.md',
        contentHash: 'hash-of-other',
        ...(remoteRevision && { remoteRevision }),
      },
    });

    await expect(
      new CustodyLocalPhases(host('elsewhere.md')).settleAutomatic(
        renameOperation(),
        receiptAt(VERSION),
      ),
    ).resolves.toBe('retained');

    expect(custody.findMappingByPath(WORKSPACE, 'old.md')?.docId).toBe('other-file');
    expect(custody.findMappingByPath(WORKSPACE, 'moved.md')).toBeNull();
  },
);

test.each(['approved', 'recovered'])(
  'a rename that is %s is settled by the version of its file, also when the saved copy is of the page before',
  async (settlement) => {
    writeFileSync(join(dir, 'moved.md'), '# Same\n');
    custody.commit({
      key: { workspaceId: WORKSPACE, docId: DOC },
      seq: 1,
      replicaUpdate: copyOf('doc_before'),
      baseBytes: new TextEncoder().encode('# Same\n'),
      mapping: { relPath: 'old.md', contentHash: 'hash-of-same', remoteRevision: VERSION },
    });
    const phases = new CustodyLocalPhases(host('elsewhere.md'));
    const operation = renameOperation();
    const receipt = receiptAt(VERSION.replace(/1$/, '2'));

    await expect(
      settlement === 'recovered'
        ? phases.settleAutomatic(operation, receipt)
        : phases.settle({
            origin: 'approved',
            operation,
            receipt,
            localPath: null,
            source: null,
            localSource: null,
            assetEtag: null,
            assetByteLength: null,
            uploadId: null,
            uploadedFile: null,
            unrepairedPages: [],
          }),
    ).resolves.toBe('done');

    expect(custody.findMappingByPath(WORKSPACE, 'moved.md')?.docId).toBe(DOC);
  },
);

test('an approved creation records the returned page version before a later scan', async () => {
  const source = '# New\n';
  const path = 'new.md';
  const documentVersion = '9c694ed0-0151-4e52-a924-25fed9152abe.1';
  writeFileSync(join(dir, path), source);
  const builder = new ManifestBuilder(
    new SnapshotIndex([
      {
        index: 0,
        subject: { kind: 'path', path },
        kind: 'absent',
        path,
        parent: { kind: 'root' },
        pathVersion: 'ofs1.absent-new.md',
      },
    ]),
  );
  builder.create('document_create', path, documentContentOf(source));
  const [operation] = builder.operations();
  if (operation?.kind !== 'document_create') throw new Error('Missing creation');
  const phases = new CustodyLocalPhases({ ...host('blocked.md'), documentKey: () => path });
  const outcome = await phases.settle({
    origin: 'approved',
    operation,
    localPath: null,
    source,
    localSource: source,
    assetEtag: null,
    assetByteLength: null,
    uploadId: null,
    uploadedFile: null,
    unrepairedPages: [],
    receipt: {
      ...renameReceipt,
      result: { state: 'present', path, version: 'ofs1.doc-v1', documentVersion },
    },
  });
  expect(outcome).toBe('done');
  expect(custody.findMappingByPath(WORKSPACE, path)?.remoteRevision).toBe(documentVersion);
});
