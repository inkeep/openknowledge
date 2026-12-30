import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { assert, expect, test } from 'vitest';
import { NULL_ARCHIVE } from '../../archive/archive.ts';
import { createSqliteBrainReadBackend } from '../../brain-reads/store.ts';
import type { BrainDb } from '../../db/contract.ts';
import { applyLocalBrainMigrations } from '../../db/migrate.ts';
import { openNodeSqliteDb } from '../../db/open.ts';
import { ArchivedReadGate } from '../../doclog/archived-reads.ts';
import { createSqlitePersistence } from '../../persistence/persistence.ts';
import { LIVE_FOLDER_PATHS } from '../../space-reader.ts';
import { createSqliteDocRegistry } from '../registry.ts';
import { sqlDeleteSubtree, sqlRenameFolder, sqlRestoreTombstone } from './statements.ts';
import { sqlLiveEntryOf, sqlLiveFilePathsUnder } from './trash.ts';

async function subtreeQueries(source: BrainDb) {
  const queries = new Map<string, readonly unknown[]>();
  const db: BrainDb = {
    ...source,
    transaction(body, options) {
      return source.transaction(
        (tx) =>
          body({
            ...tx,
            query<R>(sql: string, params: readonly unknown[] = []) {
              if (/WITH RECURSIVE (subtree|sub|paths|folder_paths)\b/.test(sql))
                queries.set(sql, params);
              return tx.query<R>(sql, params);
            },
          }),
        options,
      );
    },
  };
  const brainId = 'B';
  const registry = await createSqliteDocRegistry({ db, brainId });
  const persistence = createSqlitePersistence({
    db,
    registry,
    archive: NULL_ARCHIVE,
    archivedReads: new ArchivedReadGate(),
  });
  await createSqliteBrainReadBackend({ db, registry, persistence }).catalog();
  const attribution = { actor: 'tester', session: 'catalog', summary: undefined };
  const created = await registry.create(storedDocumentPath('trip/days/monday.md'), attribution);
  assert(created.ok);
  const moved = await registry.rename({
    scope: 'subtree',
    from: 'trip',
    to: 'moved-trip',
    attribution,
  });
  expect(moved).toMatchObject({
    ok: true,
    renamed: [{ id: created.id, from: 'trip/days/monday.md', to: 'moved-trip/days/monday.md' }],
  });
  const removed = await registry.delete({ scope: 'subtree', path: 'moved-trip', attribution });
  assert(removed.ok);
  assert.isDefined(removed.tombstone);
  expect(await registry.planRestore(removed.tombstone)).toEqual({
    folder: 'moved-trip',
    docs: [{ id: created.id, path: 'moved-trip/days/monday.md' }],
  });
  await db.transaction((tx) => {
    const folderId = 'live';
    const ctx = {
      brainId,
      now: () => 42,
      observer: { docsCataloged() {}, filesCataloged() {} },
    };
    tx.query("INSERT INTO folders(folder_id, brain_id, name) VALUES ('live', 'B', 'live')");
    tx.query(`WITH RECURSIVE ${LIVE_FOLDER_PATHS} SELECT * FROM folder_paths`, [brainId]);
    sqlRenameFolder(ctx, tx, { folderId, name: 'moved', parentFolderId: null, timestamp: 41 });
    sqlDeleteSubtree(ctx, tx, folderId, 'moved', attribution, null);
    const tombstone = { folderId, deletedAt: 42 };
    const restored = sqlRestoreTombstone(
      ctx,
      tx,
      { scope: 'subtree', ...tombstone },
      'moved',
      attribution,
      () => false,
    );
    expect(restored).toMatchObject({ ok: true, state: 'restored' });
    sqlLiveFilePathsUnder(ctx, tx, { folderId, path: 'moved' });
    sqlLiveEntryOf(ctx, tx, { kind: 'folder', id: folderId, deletedAt: 42 }, 'moved', 1000);
  });
  return queries;
}

interface PlanRow {
  id: number;
  parent: number;
  detail: string;
}

test.for(['branching', 'flat'])(
  '%s folder walks seek children by parent before and after ANALYZE',
  async (shape, { onTestFinished }) => {
    const db = openNodeSqliteDb(':memory:');
    onTestFinished(() => db.close());
    await applyLocalBrainMigrations(db);
    const queries = await subtreeQueries(db);
    expect(queries.size).toBeGreaterThanOrEqual(29);
    await db.transaction((tx) => {
      tx.query(
        "INSERT INTO folders(folder_id, brain_id, name, deleted_at) VALUES ('gone', 'B', 'gone', 42)",
      );
      for (const root of ['live', 'gone']) {
        tx.query(
          `WITH RECURSIVE children(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM children WHERE i < 1000)
           INSERT INTO folders(folder_id, brain_id, parent_folder_id, name, deleted_at)
           SELECT $1 || i, 'B', CASE WHEN $2 = 'flat' OR i <= 10 THEN $1 ELSE $1 || ((i - 1) / 10) END,
                  'child' || i, CASE WHEN $1 = 'gone' THEN 42 END FROM children`,
          [root, shape],
        );
      }
      for (const state of ['fresh', 'analyzed']) {
        if (state === 'analyzed') tx.query('ANALYZE');
        for (const [sql, params] of queries) {
          const { rows } = tx.query<PlanRow>(`EXPLAIN QUERY PLAN ${sql}`, params);
          const step = rows.find((row) => row.detail === 'RECURSIVE STEP');
          assert.isDefined(step, sql);
          const accesses = rows.filter((row) => row.parent === step.id).map((row) => row.detail);
          expect
            .soft(accesses, `${state} ${sql}`)
            .toEqual([
              expect.stringMatching(/^SCAN \w+$/),
              expect.stringMatching(/^SEARCH \w+ USING .*\(parent_folder_id=\?\)/),
            ]);
        }
      }
    });
  },
);
