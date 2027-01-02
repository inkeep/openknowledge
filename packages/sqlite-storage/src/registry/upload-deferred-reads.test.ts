import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_BRAIN_STORAGE_QUOTA, type UploadDigest } from '@inkeep/openknowledge-core/uploads';
import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { SqliteNamespaceRepository } from '../namespace/repository.ts';
import { createSqliteDocRegistry } from './registry.ts';

async function openUploadFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ok-upload-deferred-reads-'));
  const file = join(dir, 'project.sqlite');
  const db = openNodeSqliteDb(file, { busyTimeoutMs: 0 });
  onTestFinished(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const registry = await createSqliteDocRegistry({ db, brainId });
  const repository = new SqliteNamespaceRepository(db, brainId, registry);
  const now = 10_000;
  const uploadId = randomUUID();
  const assetId = randomUUID();
  const idempotencyKey = `key-${randomUUID()}`;
  const requestHash = `hash-${randomUUID()}`;
  const reserved = await registry.reserveUpload({
    assertCurrent() {},
    uploadId,
    now,
    expiresAt: now - 1,
    hardExpiresAt: now - 1,
    declaredSize: 10,
    declaredContentType: 'image/png',
    declaredExt: 'png',
    mode: 'single',
    partSize: 10,
    partCount: 1,
    uploadedBy: 'ada',
    uploadedVia: undefined,
    idempotencyKey,
    requestHash,
    caps: { perMember: 9, perBrain: 9 },
    quota: { limitBytes: CLOUD_BRAIN_STORAGE_QUOTA.limitBytes },
    target: { kind: 'create', assetId, folder: 'img', filename: 'a.png', sha256Claim: undefined },
  });
  expect(reserved.kind).toBe('created');
  return {
    file,
    db,
    brainId,
    registry,
    repository,
    now,
    uploadId,
    assetId,
    idempotencyKey,
    requestHash,
  };
}

const DIGEST: UploadDigest = { kind: 'sha256', value: 'a'.repeat(64) };

test('upload and namespace read methods run on a read-only SQLite connection without taking a write lock', async () => {
  const { db, registry, repository, now, uploadId, assetId, idempotencyKey, requestHash } =
    await openUploadFixture();
  await db.query('PRAGMA query_only = ON');

  await registry.load();
  expect((await registry.readUpload(uploadId))?.uploadId).toBe(uploadId);
  expect(await registry.readUploadByPartTokenHash('missing-token')).toBeUndefined();
  expect(await registry.readPrincipalDisplay('ada')).toBeUndefined();
  expect((await registry.listUploadsStartedBy({ uploadedBy: 'ada', limit: 5 })).items).toHaveLength(
    1,
  );
  expect(await registry.countUploadsStartedBy({ uploadedBy: 'ada' })).toBe(1);
  expect(await registry.readUploadParts(uploadId)).toEqual([]);
  expect((await registry.readUploadByKey('ada', idempotencyKey))?.uploadId).toBe(uploadId);
  expect(
    await registry.replayUploadKey({
      uploadedBy: 'ada',
      idempotencyKey,
      requestHash,
      agentHold: false,
      descriptorsRequested: false,
    }),
  ).toMatchObject({ kind: 'replayed', upload: { uploadId } });
  expect(await registry.storedKeyForDigest(DIGEST, 'png')).toBeUndefined();
  expect(await registry.readStorageUsage()).toEqual({ committedBytes: 0, reservedBytes: 10 });
  expect(await registry.dueUploadExpiries(now, 5)).toEqual([uploadId]);
  expect(await registry.dueUploadExpiriesStartedBy({ uploadedBy: 'ada' }, now)).toEqual([uploadId]);
  expect(await registry.dueUploadAborts(now, 5)).toEqual([]);
  expect(await repository.fileById('asset', assetId)).toMatchObject({
    id: assetId,
    path: 'img/a.png',
  });
});

test('upload and namespace reads succeed immediately while another connection holds a write transaction', async () => {
  const { file, brainId, registry, repository, uploadId, assetId } = await openUploadFixture();
  const writer = openNodeSqliteDb(file, { busyTimeoutMs: 0 });
  const peerDb = openNodeSqliteDb(file, { busyTimeoutMs: 0 });
  onTestFinished(() => {
    peerDb.close();
    writer.close();
  });
  const peerRegistry = await createSqliteDocRegistry({ db: peerDb, brainId });

  await writer.exclusive(async (held) => {
    await held.query('BEGIN IMMEDIATE');
    try {
      await peerRegistry.load();
      expect((await registry.readUpload(uploadId))?.uploadId).toBe(uploadId);
      expect(
        (await registry.listUploadsStartedBy({ uploadedBy: 'ada', limit: 5 })).items,
      ).toHaveLength(1);
      expect(await registry.storedKeyForDigest(DIGEST, 'png')).toBeUndefined();
      expect(await repository.fileById('asset', assetId)).toMatchObject({
        id: assetId,
        path: 'img/a.png',
      });
      expect((await peerRegistry.readUpload(uploadId))?.uploadId).toBe(uploadId);
    } finally {
      await held.query('ROLLBACK');
    }
  });
});
