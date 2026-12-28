import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ExecCatalogRequest } from '@inkeep/openknowledge-server/storage-runtime';
import { boundFolderIdentityForTest } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { runCleanupPass } from '../doclog/cleanup-pass.ts';
import {
  appendText,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from '../doclog/seal.test-helper.ts';
import { replayContiguous } from '../persistence/replay.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'trash-batch-test', summary: undefined };
const T0 = 1_800_000_000_000;

let directory: string;
let db: NodeBrainDb;
let registry: SqliteDocRegistry;
let now = T0;

beforeEach(async () => {
  now = T0;
  directory = mkdtempSync(join(tmpdir(), 'ok-trash-batch-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'), { now: () => now });
  await applyLocalBrainMigrations(db);
  registry = await createSqliteDocRegistry({
    db,
    brainId: randomUUID(),
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function page(name: DocumentPath): Promise<void> {
  const created = await registry.create(name, attribution);
  if (!created.ok) throw new Error(`create ${name} failed`);
}

async function upload(folder: string, filename: string): Promise<string> {
  const created = await registry.createAsset({
    folder,
    filename,
    ext: '.png',
    sha256: 'ab'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'tester',
    uploadedVia: attribution.session,
    now: new Date(now),
  });
  if (!created.ok) throw new Error(`upload ${filename} failed: ${created.reason}`);
  return created.record.assetId;
}

function commit(
  request: Partial<ExecCatalogRequest>,
  brain: Pick<SealFixture, 'db' | 'registry'> = { db, registry },
): Promise<'committed' | string> {
  return brain.registry.runExecCommit(
    async (plan) => {
      if (!plan.ok) return plan.reason;
      await brain.db.transaction((conn) => plan.sql(conn as never));
      plan.settle();
      return 'committed' as const;
    },
    {
      origin: 'exec',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: [],
      createdDocs: [],
      createdAssets: [],
      attribution,
      ...request,
    },
  );
}

function fileReplacing(document: DocumentPath, path: string) {
  return {
    path,
    sha256: 'ab'.repeat(32),
    ext: '',
    byteLength: 3,
    contentType: 'text/plain',
    replacesDocument: document,
  };
}

async function commentOn({ db }: SealFixture, page: SealDoc, body: string): Promise<void> {
  const threadId = randomUUID();
  await db.query(
    `INSERT INTO principals (principal_id, display_name, display_email, source, created_at)
     VALUES ('tester', 'Tester', NULL, 'local', $1)`,
    [now],
  );
  await db.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
     VALUES ($1, $2, '{}', 'shared', 'tester', 'open', $3, $3)`,
    [threadId, page.docId, now],
  );
  await db.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at)
     VALUES ($1, $2, 'tester', $3, $4, $4)`,
    [randomUUID(), threadId, body, now],
  );
}

async function commentsOn({ db }: SealFixture, page: SealDoc): Promise<string[]> {
  const { rows } = await db.query<{ body: string }>(
    `SELECT m.body FROM comment_messages m JOIN comment_threads t ON t.thread_id = m.thread_id
      WHERE t.doc_id = $1`,
    [page.docId],
  );
  return rows.map((row) => row.body);
}

async function storedEdits({ db }: SealFixture, page: SealDoc): Promise<number> {
  const { rows } = await db.query('SELECT seq FROM doc_updates WHERE doc_id = $1', [page.docId]);
  return rows.length;
}

async function storedText({ db }: SealFixture, page: SealDoc): Promise<string> {
  const doc = new Y.Doc();
  try {
    const replayed = await replayContiguous(db, doc, page.docId, page.epoch);
    if (!replayed.ok) throw new Error('the page did not replay');
    return doc.getText('source').toString();
  } finally {
    doc.destroy();
  }
}

test('a batch that removes a folder and everything in it makes one folder entry', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('trip/days/monday.md'));
  await upload('trip', 'map.png');

  expect(
    await commit({
      deletedDocs: [storedDocumentPath('trip/notes.md'), storedDocumentPath('trip/days/monday.md')],
      deletedAssets: ['trip/map.png'],
      deletedFolders: ['trip'],
    }),
  ).toBe('committed');

  const entries = await registry.listTrash();
  expect(entries.map(({ kind, path, fileCount }) => ({ kind, path, fileCount }))).toEqual([
    { kind: 'folder', path: 'trip', fileCount: 3 },
  ]);
  const [entry] = entries;
  if (entry === undefined) throw new Error('no entry');
  expect(await registry.restoreTrashEntry({ entryId: entry.id, attribution })).toMatchObject({
    ok: true,
    restoredPath: 'trip',
  });
  expect([...registry.list()].sort()).toEqual(['trip/days/monday.md', 'trip/notes.md']);
  expect(registry.resolveAssetPath('trip/map.png')).toBeDefined();
});

test('a batch that removes files on their own puts each in the trash', async () => {
  await page(storedDocumentPath('notes.md'));
  await upload('', 'map.png');

  expect(
    await commit({ deletedDocs: [storedDocumentPath('notes.md')], deletedAssets: ['map.png'] }),
  ).toBe('committed');

  expect(
    (await registry.listTrash()).map(({ kind, path, expiresAt, deletedAt }) => ({
      kind,
      path,
      lifetime: expiresAt - deletedAt,
    })),
  ).toEqual([
    { kind: 'asset', path: 'map.png', lifetime: CLOUD_TRASH_LIFETIME_MS },
    { kind: 'file', path: 'notes.md', lifetime: CLOUD_TRASH_LIFETIME_MS },
  ]);
});

test('a batch that asks for no trash deletes outside it', async () => {
  await page(storedDocumentPath('trip/notes.md'));
  await page(storedDocumentPath('loose.md'));

  const map = await upload('trip', 'map.png');
  const loose = await upload('', 'loose.png');
  const discarded: string[] = [];
  registry.onChange((ids = []) => discarded.push(...ids));
  expect(
    await commit({
      deletes: 'none',
      deletedAssets: ['loose.png'],
      deletedDocs: [storedDocumentPath('trip/notes.md'), storedDocumentPath('loose.md')],
      deletedFolders: ['trip'],
    }),
  ).toBe('committed');

  expect(discarded.sort()).toEqual([map, loose].sort());
  expect(await registry.listTrash()).toEqual([]);
});

test('a page that a staged file replaces keeps its history and comments in the trash, and the file takes its executable bit', async () => {
  const brain = await openSealFixture({
    now: () => now,
    deletedDocCleanup: true,
    trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS,
  });
  onTestFinished(() => brain.close());
  const name = storedDocumentPath('notes.md');
  const page = await createSealDoc(brain, name);
  await appendText(brain, page, ['first words\n', 'later words\n']);
  await commentOn(brain, page, 'keep this remark');
  await brain.registry.setExecutable({
    name,
    executable: true,
    boundFolder: boundFolderIdentityForTest(),
  });

  expect(
    await commit(
      { deletedDocs: [name], importedAssets: [fileReplacing(name, 'notes.bin')] },
      brain,
    ),
  ).toBe('committed');

  const cleanup = await runCleanupPass({
    db: brain.db,
    archive: brain.archive,
    files: { deleteStoredFile: async () => ({ ok: true }) },
    brainId: brain.brainId,
    leaseKey: brain.brainId,
    now: () => now,
  });
  expect(cleanup.run).toEqual({ outcome: 'idle' });
  expect(cleanup.dueAt).toBe(T0 + CLOUD_TRASH_LIFETIME_MS);

  const entries = await brain.registry.listTrash();
  expect(entries.map(({ kind, path, expiresAt }) => ({ kind, path, expiresAt }))).toEqual([
    { kind: 'file', path: 'notes.md', expiresAt: T0 + CLOUD_TRASH_LIFETIME_MS },
  ]);
  expect(
    await brain.registry.restoreTrashEntry({ entryId: entries[0]?.id ?? '', attribution }),
  ).toMatchObject({
    ok: true,
    restoredPath: 'notes.md',
    restoredDocs: [{ id: page.docId, path: 'notes.md' }],
  });
  expect(await storedEdits(brain, page)).toBe(2);
  expect(await storedText(brain, page)).toBe('first words\nlater words\n');
  expect(await commentsOn(brain, page)).toEqual(['keep this remark']);
  expect(brain.registry.resolveAssetPath('notes.bin')).toMatchObject({ executable: true });
});

test('a page whose own name the staged file takes comes back numbered beside it', async () => {
  await page(storedDocumentPath('notes.md'));
  await page(storedDocumentPath('config.json'));

  expect(
    await commit({
      deletedDocs: [storedDocumentPath('config.json'), storedDocumentPath('notes.md')],
      importedAssets: [fileReplacing(storedDocumentPath('config.json'), 'config.json')],
    }),
  ).toBe('committed');

  const entries = await registry.listTrash();
  expect(entries.map((entry) => entry.path).sort()).toEqual(['config.json', 'notes.md']);
  const stored = registry.resolveAssetPath('config.json');
  expect(stored).toBeDefined();

  const replaced = entries.find((entry) => entry.path === 'config.json');
  expect(
    await registry.restoreTrashEntry({ entryId: replaced?.id ?? '', attribution }),
  ).toMatchObject({ ok: true, restoredPath: 'config-1.json' });
  expect([...registry.list()]).toEqual(['config-1.json']);
  expect(registry.resolveAssetPath('config.json')).toEqual(stored);
});

test('a page moved out of a folder as a file stays in the entry of the folder the batch removes', async () => {
  await page(storedDocumentPath('docs/a.md'));
  await page(storedDocumentPath('docs/b.md'));

  expect(
    await commit({
      deletedDocs: [storedDocumentPath('docs/a.md'), storedDocumentPath('docs/b.md')],
      deletedFolders: ['docs'],
      importedAssets: [fileReplacing(storedDocumentPath('docs/a.md'), 'a.bin')],
    }),
  ).toBe('committed');

  const entries = await registry.listTrash();
  expect(entries.map(({ kind, path, fileCount }) => ({ kind, path, fileCount }))).toEqual([
    { kind: 'folder', path: 'docs', fileCount: 2 },
  ]);
  expect(
    await registry.restoreTrashEntry({ entryId: entries[0]?.id ?? '', attribution }),
  ).toMatchObject({ ok: true, restoredPath: 'docs' });
  expect([...registry.list()].sort()).toEqual(['docs/a.md', 'docs/b.md']);
  expect(registry.resolveAssetPath('a.bin')).toBeDefined();
});
