import type {
  ImportRecordKind,
  ImportRecordOf,
} from '@inkeep/openknowledge-core/public-api/import-records';
import { expect, onTestFinished, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { openNodeSqliteDb } from '../db/open.ts';
import { applyBrainImportBatch, sealBrainImport } from './apply.ts';
import { insertImportedAsset } from './assets.ts';
import { computeBrainImportReceipt } from './receipt.ts';
import { ImportBatchCodec } from './records.ts';

const brainId = 'destination';
const createdAt = '2026-10-01T00:00:00.000Z';
const epoch = '11111111-1111-4111-8111-111111111111';
const entry = {
  parentFolderId: null,
  name: 'Notes.md',
  nameFold: 'Notes.md',
  createdAt,
  updatedAt: createdAt,
};
const folder = {
  ...entry,
  id: 'folder',
  sortKey: null,
  sortUnicodeKey: null,
  sortUpperRank: null,
  sortLowerRank: null,
  contentModifiedAt: createdAt,
};
const page = { ...folder, id: 'page', currentEpoch: epoch, pathRevision: 0, sortExtension: '.md' };
const link = {
  ...entry,
  id: 'link',
  nameFold: 'notes.md',
  target: 'other.md',
  targetKind: 'document',
} satisfies ImportRecordOf<'symlink'>;
const edit = { documentId: page.id, session: 'edit', actedAt: createdAt, summary: null };
const comment = { createdBy: 'person', createdAt, updatedAt: null };
const writers = {
  document_update: { ...edit, epoch, sequence: 1, bytes: 'AAA=', byteLength: 2, chunkCount: 1 },
  catalog_event: {
    ...edit,
    id: 'event',
    folderId: null,
    symlinkId: null,
    operation: 'create',
    fromName: null,
    toName: page.name,
    documentSequence: null,
    createdAt,
  },
  comment_thread: {
    ...comment,
    id: 'thread',
    documentId: page.id,
    target: '{"kind":"document"}',
    visibility: 'shared',
    status: 'open',
  },
  comment_message: { ...comment, id: 'message', threadId: 'thread', body: 'Hello' },
} satisfies {
  [K in
    | 'document_update'
    | 'catalog_event'
    | 'comment_thread'
    | 'comment_message']: ImportRecordOf<K>;
};

async function destination() {
  const db = openNodeSqliteDb(':memory:');
  onTestFinished(() => db.close());
  await applyLocalBrainMigrations(db);
  await db.query("INSERT INTO brains (brain_id, name) VALUES (?, 'Cloud')", [brainId]);
  const principals = { ownerSubject: 'person', ownerLocalIds: new Set<string>() };
  const now = () => Date.parse(createdAt);
  const apply = <K extends ImportRecordKind>(kind: K, record: ImportRecordOf<K>) => {
    const batch = ImportBatchCodec.parse({ kind, records: [record] });
    return db.transaction((tx) => applyBrainImportBatch(tx, batch, { brainId, principals }));
  };
  const seal = () =>
    db.transaction((tx) => sealBrainImport(tx, { brainId, now: now() }), { alarmScheduling: true });
  const attach = (path: string) =>
    db.transaction((tx) =>
      insertImportedAsset(
        tx,
        {
          path,
          sha256: 'a'.repeat(64),
          ext: 'md',
          byteLength: 10,
          contentType: 'text/markdown',
          uploadedBy: 'person',
        },
        { brainId, now },
      ),
    );
  return { db, apply, seal, attach };
}

test.each([
  ['comment_thread', 'openknowledge-service', null, 'principalId'],
  ['comment_message', 'openknowledge-service', 'system', 'principalId'],
  ['comment_thread', 'file-system', 'desktop', 'principalId'],
  ['comment_message', 'git-author-example', null, 'principalId'],
  ['comment_message', 'ok-generator', null, 'principalId'],
  ['comment_thread', 'person', 'system', 'actorConnectionType'],
  ['comment_message', 'person', 'system', 'actorConnectionType'],
  ['document_update', 'person', 'system', 'actorConnectionType'],
  ['catalog_event', 'person', 'system', 'actorConnectionType'],
  ['catalog_event', null, 'system', 'actorConnectionType'],
] as const)(
  'refuses %s with writer %s over %s',
  async (kind, principalId, actorConnectionType, field) => {
    const { apply } = await destination();
    await apply('document', page);
    if (kind === 'comment_message') await apply('comment_thread', writers.comment_thread);
    await expect(
      apply(kind, { ...writers[kind], principalId, actorConnectionType }),
    ).rejects.toMatchObject({
      code: 'invalid-record',
      details: { recordIndex: 0, field },
    });
  },
);

test('a service document update retains its writer and receipt through seal', async () => {
  const { db, apply, seal } = await destination();
  await apply('document', page);
  await apply('document_update', {
    ...writers.document_update,
    principalId: 'openknowledge-service',
    actorConnectionType: 'system',
  });
  await seal();
  expect(
    (await db.query('SELECT principal_id, actor_connection_type FROM doc_updates')).rows,
  ).toEqual([{ principal_id: 'openknowledge-service', actor_connection_type: 'system' }]);
  const receipt = await db.transaction((tx) => computeBrainImportReceipt(tx));
  expect(receipt.digest).toBe('28bd26e76c850ca50a39a9a4822345b2833c31ce416a1c0fe0efa090d5ab618f');
});

test.each([
  ['document', '.md', page],
  ['document', '..md', page],
  ['document', 'a\\b.md', page],
  ['document', 'New\u001fPage.md', page],
  ['document', 'New\u007fPage.md', page],
  ['document', 'New\u0085Page.md', page],
  ['folder', '.', folder],
  ['folder', '..', folder],
  ['folder', 'a\\b', folder],
  ['folder', 'Drafts\u0007', folder],
  ['symlink', '..', link],
  ['symlink', 'a\\b', link],
  ['symlink', 'Shortcut\u0085', link],
] as const)('refuses the imported %s name %j at its full path', async (kind, name, record) => {
  const { apply } = await destination();
  await apply('folder', { ...folder, id: 'parent', name: 'Guides' });
  await expect(apply(kind, { ...record, name, parentFolderId: 'parent' })).rejects.toMatchObject({
    code: 'invalid-record',
    details: { field: 'name', recordIndex: 0, path: `Guides/${name}`, reason: 'invalid-path' },
  });
});

test.each([
  ['document', 'What is X?.md', page],
  ['document', 'A: b.md', page],
  ['document', 'CON.md', page],
  ['document', `${'한'.normalize('NFD').repeat(40)}.md`, page],
  ['document', 'Notes.md.', page],
  ['document', 'Notes.md ', page],
  ['folder', '"a" <b>|c*', folder],
  ['folder', 'Acme Inc.', folder],
  ['folder', 'Drafts ', folder],
  ['symlink', 'aux.txt', link],
  ['symlink', 'Vol. 2.', link],
  ['symlink', 'Shortcut ', link],
] as const)('keeps the imported %s name %j as given', async (kind, name, record) => {
  const { db, apply } = await destination();
  await apply('folder', { ...folder, id: 'parent', name: 'Guides' });
  await apply(kind, { ...record, name, parentFolderId: 'parent' });
  const table = { document: 'docs', folder: 'folders', symlink: 'symlinks' }[kind];
  expect(
    (await db.query(`SELECT name FROM ${table} WHERE parent_folder_id = 'parent'`)).rows,
  ).toEqual([{ name }]);
});

test('lookup names follow the imported spelling and retain legacy null folds', async () => {
  const { db, apply, seal } = await destination();
  await apply('folder', { ...folder, name: 'Cafe\u0301', nameFold: 'old-folder' });
  await apply('document', { ...page, name: 'Re\u0301sume\u0301.md', nameFold: 'old-page' });
  await apply('symlink', { ...link, name: 'Copie\u0301.md', nameFold: 'old-link' });
  await apply('folder', { ...folder, id: 'legacy', name: 'Archive', nameFold: null });
  await apply('document', { ...page, id: 'legacy-page', name: 'Old.md', nameFold: null });
  await seal();
  const { rows } = await db.query(
    `SELECT name, name_fold FROM folders
     UNION ALL SELECT name, name_fold FROM docs
     UNION ALL SELECT name, name_fold FROM symlinks ORDER BY name`,
  );
  expect(rows).toEqual([
    { name: 'Archive', name_fold: null },
    { name: 'Cafe\u0301', name_fold: 'Café' },
    { name: 'Copie\u0301.md', name_fold: 'copié.md' },
    { name: 'Old.md', name_fold: null },
    { name: 'Re\u0301sume\u0301.md', name_fold: 'Résumé.md' },
  ]);
});

test.each(['document', 'symlink', 'attachment'])(
  'seal refuses a folder sharing its name with another entry (%s)',
  async (kind) => {
    const { apply, attach, seal } = await destination();
    if (kind === 'document') await apply('document', page);
    if (kind === 'symlink') await apply('symlink', link);
    if (kind === 'attachment') expect(await attach(page.name)).toMatchObject({ created: true });
    await apply('folder', folder);
    await expect(seal()).rejects.toMatchObject({
      code: 'invalid-record',
      details: { reason: 'name-collision', path: page.name },
    });
  },
);

test('seal refuses a page with the same name as an attachment', async () => {
  const { apply, attach, seal } = await destination();
  expect(await attach(page.name)).toMatchObject({ created: true });
  await apply('document', page);
  await expect(seal()).rejects.toMatchObject({
    code: 'invalid-record',
    details: { reason: 'name-collision', path: page.name },
  });
});

const attachmentClashes = [
  ['document', 'Notes.md', page, 'name-collision', 'Notes.md'],
  ['folder', 'Notes.md', folder, 'name-collision', 'Notes.md'],
  ['symlink', 'Notes.md', link, 'name-collision', 'Notes.md'],
  ['document', 'NOTES.md', { ...page, nameFold: null }, 'case-clash', 'Notes.md'],
  [
    'folder',
    'strasse.md',
    { ...folder, name: 'Straße.md', nameFold: 'Straße.md' },
    'case-clash',
    'Straße.md',
  ],
] as const;

test.each(attachmentClashes)(
  'seal refuses an attachment named like a live %s at %s',
  async (kind, path, record, reason, existing) => {
    const { apply, attach, seal } = await destination();
    await apply(kind, record);
    expect(await attach(path)).toMatchObject({ ok: true, created: true });
    await expect(seal()).rejects.toMatchObject({
      code: 'invalid-record',
      details: { reason, path: existing },
    });
  },
);

test.each(attachmentClashes)(
  'an attachment in another folder may share its name with a live %s at %s',
  async (kind, path, record) => {
    const { apply, attach, seal } = await destination();
    await apply('folder', { ...folder, id: 'other', name: 'other', nameFold: 'other' });
    await apply(kind, record);
    expect(await attach(`other/${path}`)).toMatchObject({
      ok: true,
      created: true,
      path: `other/${path}`,
    });
    await expect(seal()).resolves.toMatchObject({ documents: expect.any(Number) });
  },
);
