import { IMPORT_BATCH_MAX_RECORDS } from '@inkeep/openknowledge-core/public-api/import-records';
import { expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { brainImportCatalogEntries, ImportBatchWriter } from './export.ts';

test('exports 130000 siblings in folder ID order after both root folders', async ({
  onTestFinished,
}) => {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('brain', 'Brain')");
  await db.query(`INSERT INTO folders (folder_id, brain_id, name)
    VALUES ('parent', 'brain', 'Parent'), ('other', 'brain', 'Other')`);
  await db.query(`WITH RECURSIVE children(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM children WHERE n < 130000
  ) INSERT INTO folders (folder_id, brain_id, parent_folder_id, name)
    SELECT printf('%06d', n), 'brain', 'parent', 'child-' || n FROM children`);

  const names = [];
  for await (const { table, row } of brainImportCatalogEntries(db)) {
    if (table === 'folders') names.push(row.name);
  }

  expect(names).toEqual([
    'Other',
    'Parent',
    ...Array.from({ length: 130_000 }, (_, i) => `child-${i + 1}`),
  ]);
});

test('starts another batch when the next row would pass the record limit of an import', () => {
  const writer = new ImportBatchWriter(Number.MAX_SAFE_INTEGER);
  const batches = [];
  for (let n = 0; n <= IMPORT_BATCH_MAX_RECORDS; n++)
    batches.push(...writer.push('folders', { folder_id: `folder-${n}` }));
  batches.push(...writer.flush());
  expect(batches.map(({ rows }) => rows.length)).toEqual([IMPORT_BATCH_MAX_RECORDS, 1]);
});
