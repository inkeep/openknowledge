import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  seedUploadBeforeAgentFields,
  UPLOAD_BEFORE_AGENT_FIELDS,
} from '../../db/agent-upload-fields-scenario.test-helper.ts';
import type { BrainTransaction, WriteEntity } from '../../db/contract.ts';
import { applyLocalBrainMigrations } from '../../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../../db/open.ts';
import { RELEASED_STORED_OBJECT_GRACE_MS } from '../../doclog/object-deletes.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from '../registry.ts';
import type { UploadPartTokenRecord } from './upload-records.ts';
import { sqlReleaseStagedPart, sqlSettleObjectRelease } from './upload-statements.ts';

let directory: string;
let db: NodeBrainDb;
let brainId: string;
let registry: SqliteDocRegistry;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ok-upload-part-token-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  registry = await createSqliteDocRegistry({ db, brainId });
  await seedUploadBeforeAgentFields(db, brainId);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test.each([
  ['an account-scoped token with no grant', {}],
  ['a token issued under a grant', { grantId: 'grant-1' }],
] as const)('%s round-trips through the upload record', async (_, grant) => {
  const token: UploadPartTokenRecord = {
    hash: 'h'.repeat(64),
    expiresAt: 1_900_000_000_000,
    subject: 'agent-subject',
    ownerId: 'principal',
    ...grant,
  };

  const issued = await registry.replaceUploadPartToken(UPLOAD_BEFORE_AGENT_FIELDS.upload_id, token);

  expect(issued.kind).toBe('issued');
  expect((await registry.readUploadByPartTokenHash(token.hash))?.partToken).toEqual(token);
  expect((await registry.readUpload(UPLOAD_BEFORE_AGENT_FIELDS.upload_id))?.partToken).toEqual(
    token,
  );
});

test('sqlReleaseStagedPart uses the uploads primary key, guards owned/referenced keys, and schedules uncharged deletes without reporting a stored file change', async () => {
  const now = 1_900_000_000_000;
  const uploadId = UPLOAD_BEFORE_AGENT_FIELDS.upload_id;
  const storedKey = `assets/upload-${uploadId}.png`;

  const statements: { readonly text: string; readonly params: readonly unknown[] }[] = [];
  await db.transaction((conn) => {
    conn.query(`UPDATE uploads SET stored_key = $1, abort_after = NULL WHERE upload_id = $2`, [
      storedKey,
      uploadId,
    ]);
    const recording: BrainTransaction = {
      ...conn,
      query: (text, params = []) => {
        statements.push({ text, params });
        return conn.query(text, params);
      },
    };
    sqlReleaseStagedPart(recording, brainId, { storedKey, byteLength: 200 }, now);
    sqlReleaseStagedPart(
      conn,
      brainId,
      { storedKey: 'assets/sha256-bad.png', byteLength: 200 },
      now,
    );
  });
  expect((await db.query('SELECT stored_key FROM stored_object_deletes')).rows).toEqual([]);
  const ownerLookups = statements.filter(({ text }) => text.includes('FROM uploads'));
  expect(ownerLookups).toHaveLength(1);
  for (const { text, params } of ownerLookups) {
    const plan = await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${text}`, params);
    expect(plan.rows.map((row) => row.detail).join(' ')).toContain(
      'USING INDEX sqlite_autoindex_uploads_1 (upload_id=?)',
    );
  }

  await db.transaction((conn) => {
    conn.query(`UPDATE uploads SET state = 'discarded', abort_after = $1 WHERE upload_id = $2`, [
      now + 60_000,
      uploadId,
    ]);
    sqlReleaseStagedPart(conn, brainId, { storedKey, byteLength: 200 }, now);
  });
  expect((await db.query('SELECT stored_key FROM stored_object_deletes')).rows).toEqual([]);

  const reported = new Set<WriteEntity>();
  db.onWrites((written) => {
    for (const entity of written) reported.add(entity);
  });
  await db.transaction((conn) => {
    sqlSettleObjectRelease(
      conn,
      brainId,
      uploadId,
      { r2UploadId: null, storedKey },
      { kind: 'released', stagedSingleDeletedAt: now },
      now,
    );
    sqlSettleObjectRelease(
      conn,
      brainId,
      uploadId,
      { r2UploadId: null, storedKey },
      { kind: 'released', stagedSingleDeletedAt: now + 5_000 },
      now + 5_000,
    );
  });
  const [{ declared_size: declaredSize } = { declared_size: 0 }] = (
    await db.query<{ declared_size: number }>(
      'SELECT declared_size FROM uploads WHERE upload_id = $1',
      [uploadId],
    )
  ).rows;
  expect(
    (
      await db.query<{ stored_key: string; byte_length: number; retry_at: number }>(
        'SELECT stored_key, byte_length, retry_at FROM stored_object_deletes',
      )
    ).rows,
  ).toEqual([
    {
      stored_key: storedKey,
      byte_length: Number(declaredSize),
      retry_at: now + RELEASED_STORED_OBJECT_GRACE_MS,
    },
  ]);

  await registry.releaseStagedPart({ storedKey, byteLength: 1 }, now + 10_000);
  expect((await db.query('SELECT stored_key, retry_at FROM stored_object_deletes')).rows).toEqual([
    { stored_key: storedKey, retry_at: now + 10_000 + RELEASED_STORED_OBJECT_GRACE_MS },
  ]);
  expect([...reported]).toEqual(['upload']);
  expect((await db.query('SELECT stored_key FROM stored_objects')).rows).toEqual([]);

  await db.transaction((conn) => {
    conn.query('DELETE FROM stored_object_deletes');
    conn.query(
      'INSERT INTO stored_objects (brain_id, stored_key, byte_length) VALUES ($1, $2, $3)',
      [brainId, storedKey, 200],
    );
    sqlReleaseStagedPart(conn, brainId, { storedKey, byteLength: 200 }, now);
  });
  expect((await db.query('SELECT stored_key FROM stored_object_deletes')).rows).toEqual([]);
});
