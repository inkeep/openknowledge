import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { expect, test } from 'vitest';
import { recordFoldersHolding } from './namespace-intake.ts';

test('recordFoldersHolding batches multi-parent lookups into one query while skipping descendants of missing folders', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-namespace-intake-')));
  const statements: string[] = [];
  const db = openNodeSqliteDb(':memory:', {
    interceptor: (text) => statements.push(text),
  });
  try {
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    const bindingId = randomUUID();
    const generation = randomUUID();
    const workspaceId = `${bindingId}:${generation}:1`;
    const now = Date.now();

    await mkdir(join(folder, 'shared', 'a', 'leaf'), { recursive: true });
    await mkdir(join(folder, 'shared', 'b'), { recursive: true });
    await mkdir(join(folder, 'other', 'kept'), { recursive: true });

    await db.transaction((tx) => {
      tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Project']);
      tx.query(
        `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
         VALUES (?, ?, ?, 1, 'active', ?)`,
        [bindingId, brainId, generation, folder],
      );
      const insertFolder = (id: string, parent: string | null, name: string) => {
        tx.query(
          `INSERT INTO folders (folder_id, brain_id, parent_folder_id, name, name_fold, content_modified_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, brainId, parent, name, name.toLowerCase(), now, now, now],
        );
      };
      insertFolder('f-shared', null, 'shared');
      insertFolder('f-a', 'f-shared', 'a');
      insertFolder('f-leaf', 'f-a', 'leaf');
      insertFolder('f-b', 'f-shared', 'b');
      insertFolder('f-missing', null, 'missing');
      insertFolder('f-missing-sub', 'f-missing', 'sub');
      insertFolder('f-other', null, 'other');
      insertFolder('f-kept', 'f-other', 'kept');
    });

    statements.length = 0;
    await db.transaction((tx) => {
      recordFoldersHolding(tx, bindingId, workspaceId, folder, [
        'shared/a/leaf/one.png',
        'shared/b/two.png',
        'missing/sub/gone.png',
        'other/kept/three.png',
      ]);
    });

    const recursiveLookups = statements.filter((sql) => sql.includes('WITH RECURSIVE paths'));
    expect(recursiveLookups).toHaveLength(1);

    const recorded = (
      await db.query<{ rel_path: string }>(
        'SELECT rel_path FROM local_projected_folders WHERE binding_id = ? ORDER BY rel_path',
        [bindingId],
      )
    ).rows.map((row) => row.rel_path);
    expect(recorded).toEqual([
      'other',
      'other/kept',
      'shared',
      'shared/a',
      'shared/a/leaf',
      'shared/b',
    ]);
  } finally {
    db.close();
    await rm(folder, { recursive: true, force: true });
  }
});
