import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FolderSyncOperationRefusalReason } from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import type { UploadCreateOutcome } from '../asset-http.ts';
import { type AssetId, parseSha256Hex, type RelPath } from '../asset-model.ts';
import type { FolderSyncSnapshotSubject } from './api.ts';
import { FolderSyncAssets } from './asset-operations.ts';
import { FolderSyncDocuments } from './document-operations.ts';
import type { FolderSyncSession } from './session.ts';

const SHA256 = 'ab'.repeat(32);
const ASSET_ID = '33333333-3333-4333-8333-333333333333' as AssetId;
const DOCUMENT_ID = '44444444-4444-4444-8444-444444444444';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function entryFor(subject: FolderSyncSnapshotSubject, index: number) {
  if (subject.kind !== 'path') throw new Error('Only paths are looked up here');
  const at = {
    index,
    subject,
    path: subject.path,
    parent: { kind: 'root' },
    pathVersion: `ofs1.path${index}`,
  };
  if (subject.path === 'old.png')
    return {
      ...at,
      kind: 'asset',
      item: { kind: 'asset', itemId: ASSET_ID },
      version: 'ofs1.asset',
      content: { digest: { kind: 'sha256', value: SHA256 }, length: 1, contentType: 'image/png' },
    };
  if (subject.path === 'old.md')
    return {
      ...at,
      kind: 'document',
      item: { kind: 'document', itemId: DOCUMENT_ID },
      version: 'ofs1.document',
      content: { source: '', digest: `sha256:${SHA256}`, length: 0 },
    };
  return { ...at, kind: 'absent' };
}

function refusingSession(reason: FolderSyncOperationRefusalReason): FolderSyncSession {
  return {
    api: {
      snapshot: async (
        _identity: unknown,
        subjects: readonly FolderSyncSnapshotSubject[],
        renames: readonly { readonly item: unknown }[] = [],
      ) => ({
        entries: subjects.map(entryFor),
        dependencies: renames.map(({ item }) => ({
          kind: 'complete',
          referrers: [],
          references: { resource: { kind: 'references', target: item }, version: 'ofs1.links' },
        })),
      }),
    },
    exclusive: async (body: (identity: unknown) => unknown) => body({}),
    gate: { rootPath: tmpdir(), require: () => ({}) },
    runAutomatic: async (
      _identity: unknown,
      planned: readonly { readonly operation: { readonly operationId: string } }[],
    ) => ({
      kind: 'refused',
      operationId: planned[0]?.operation.operationId,
      reason,
      receipts: [],
    }),
  } as unknown as FolderSyncSession;
}

function assetsOf(session: FolderSyncSession): FolderSyncAssets {
  return new FolderSyncAssets({
    channel: 'desktop_daemon',
    session,
    assertAdmitted: () => {},
    serverUrl: 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111',
    fetch: vi.fn(),
    logger,
  });
}

async function outcomesOf(reason: FolderSyncOperationRefusalReason) {
  const session = refusingSession(reason);
  const digest = parseSha256Hex(SHA256);
  if (digest === null) throw new Error('invalid fixture digest');
  const upload = Promise.withResolvers<UploadCreateOutcome>();
  await assetsOf(session).publishGroup([
    {
      input: {
        name: 'new.png',
        size: 1,
        contentType: 'image/png',
        sha256: digest,
        idempotencyKey: 'upload',
        target: { kind: 'mint', folder: '' },
        localPath: join(tmpdir(), 'new.png'),
      },
      options: {},
      readmit: async () => 'admitted',
      resolve: upload.resolve,
      reject: upload.reject,
    },
  ]);
  return {
    upload: await upload.promise,
    assetRename: await assetsOf(session).rename('old.png' as RelPath, 'new.png' as RelPath, {
      assetId: ASSET_ID,
      path: 'old.png' as RelPath,
      sha256: null,
    }),
    pageRename: await new FolderSyncDocuments(session, logger as never).rename('old.md', 'new.md'),
  };
}

test.each(['invalid_name', 'symlink_outside_brain', 'symlink_reserved_path'] as const)(
  'a file upload, file rename or page rename refused as %s asks for another name',
  async (reason) => {
    expect(await outcomesOf(reason)).toEqual({
      upload: { kind: 'name-refused' },
      assetRename: { kind: 'refused', reason: 'invalid-path' },
      pageRename: { kind: 'name-refused' },
    });
  },
);

test('a file upload, file rename or page rename refused because its folder changed meanwhile is tried again', async () => {
  expect(await outcomesOf('parent_changed')).toEqual({
    upload: { kind: 'transient' },
    assetRename: { kind: 'transient' },
    pageRename: { kind: 'stale' },
  });
});

test('a file rename or page rename refused because the item changed is looked up again', async () => {
  expect(await outcomesOf('stale_version')).toMatchObject({
    assetRename: { kind: 'stale' },
    pageRename: { kind: 'stale' },
  });
});
