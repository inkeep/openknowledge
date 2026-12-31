import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type BrainDb, type BrainTransaction, openNodeSqliteDb } from '../db/open.ts';
import { folderSyncFolderHolds, observeFolderSyncPath } from './observe.ts';

const BRAIN = '12345678-1234-4234-8234-123456789012';
const NFC = 'résumé'.normalize('NFC');
const NFD = 'résumé'.normalize('NFD');
const opened: BrainDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

interface Row {
  readonly id: string;
  readonly name: string;
  readonly fold: string | null;
  readonly extension?: '.mdx' | '.MD' | '.Mdx';
  readonly folder?: string;
}

async function brainWith(
  docs: readonly Row[],
  folders: readonly Omit<Row, 'extension'>[] = [],
): Promise<BrainDb> {
  const db = openNodeSqliteDb(':memory:');
  opened.push(db);
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN, 'Project']);
  for (const folder of folders)
    await db.query(
      `INSERT INTO folders (folder_id, brain_id, parent_folder_id, name, name_fold)
       VALUES (?, ?, ?, ?, ?)`,
      [folder.id, BRAIN, folder.folder ?? null, folder.name, folder.fold],
    );
  for (const doc of docs) {
    const suffix = doc.extension ?? '.md';
    await db.query(
      `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch)
       VALUES (?, ?, ?, ?, ?, 'epoch')`,
      [
        doc.id,
        BRAIN,
        doc.folder ?? null,
        `${doc.name}${suffix}`,
        doc.fold === null ? null : `${doc.fold}${suffix}`,
      ],
    );
  }
  return db;
}

async function observedAt(db: BrainDb, path: string) {
  const { occupant, contested } = await db.transaction((transaction) =>
    observeFolderSyncPath(transaction, BRAIN, path),
  );
  return { occupant, contested };
}

function queryPlan(tx: BrainTransaction, observe: (transaction: BrainTransaction) => void) {
  const details: string[] = [];
  let statements = 0;
  observe({
    ...tx,
    query<R>(sql: string, params?: readonly unknown[]) {
      statements += 1;
      const plan = tx.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params);
      for (const { detail } of plan.rows) {
        if (/^(SEARCH|SCAN) /.test(detail)) details.push(detail);
      }
      return tx.query<R>(sql, params);
    },
  });
  return { statements, details };
}

test('missing paths seek live siblings by brain, parent and fold before and after ANALYZE', async () => {
  const db = await brainWith([]);
  await db.transaction((tx) => {
    const series = 'WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<256)';
    tx.query(
      `${series} INSERT INTO folders(folder_id, brain_id, name, name_fold)
       SELECT 'f'||i, ?, 'f'||i, 'f'||i FROM r`,
      [BRAIN],
    );
    tx.query(
      `${series} INSERT INTO docs(doc_id, brain_id, name, name_fold, current_epoch)
       SELECT 'd'||i, ?, i||'.md', i||'.md', 'epoch' FROM r`,
      [BRAIN],
    );
    for (const state of ['fresh', 'analyzed']) {
      if (state === 'analyzed') tx.query('ANALYZE');
      const { statements, details } = queryPlan(tx, (read) =>
        observeFolderSyncPath(read, BRAIN, 'absent.md'),
      );
      expect.soft(statements, state).toBe(4);
      for (const table of ['folders', 'docs', 'assets', 'symlinks']) {
        const accesses = details.filter((detail) => detail.split(' ')[1] === table);
        expect.soft(accesses, state).toHaveLength(table === 'folders' || table === 'docs' ? 2 : 1);
        for (const detail of accesses)
          expect.soft(detail, state).toContain('(brain_id=? AND <expr>=? AND name_fold=?)');
      }
    }
  });
});

test.each([
  ['decomposed', NFD, NFC],
  ['composed', NFC, NFD],
])(
  'a path names the page spelled exactly that way, and is contested, when the %s legacy twin owns its fold',
  async (_owner, owner, twin) => {
    const db = await brainWith([
      { id: 'doc-owner', name: owner, fold: NFC },
      { id: 'doc-twin', name: twin, fold: null },
      { id: 'doc-plain', name: 'plain', fold: 'plain' },
    ]);

    expect(await observedAt(db, `${NFC}.md`)).toEqual({
      occupant: { kind: 'document', itemId: owner === NFC ? 'doc-owner' : 'doc-twin' },
      contested: true,
    });
    expect(await observedAt(db, 'plain.md')).toEqual({
      occupant: { kind: 'document', itemId: 'doc-plain' },
      contested: undefined,
    });
  },
);

test('folder holds seek all five child kinds by parent before and after ANALYZE', async () => {
  const db = await brainWith(
    [],
    [
      { id: 'empty', name: 'Empty', fold: 'Empty' },
      { id: 'other', name: 'Other', fold: 'Other' },
    ],
  );
  await db.transaction((tx) => {
    const series = 'WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i<256)';
    tx.query(
      `${series} INSERT INTO docs(doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch, deleted_at)
       SELECT 'gone-'||i, ?, 'empty', i||'.md', i||'.md', 'epoch', 42 FROM r`,
      [BRAIN],
    );
    tx.query(
      `${series} INSERT INTO uploads(upload_id, brain_id, asset_id, state, mode, declared_size,
         declared_content_type, declared_ext, parent_folder_id, name, name_fold, part_size,
         part_count, uploaded_by, created_at, last_progress_at, expires_at, hard_expires_at)
       SELECT 'u-'||i, ?, 'a-'||i, 'uploading', 'parts', 1, 'image/png', 'png', 'other',
         i||'.png', i||'.png', 1, 1, 'someone', 0, 0, 0, 0 FROM r`,
      [BRAIN],
    );
    for (const state of ['fresh', 'analyzed']) {
      if (state === 'analyzed') tx.query('ANALYZE');
      const { statements, details } = queryPlan(tx, (read) =>
        folderSyncFolderHolds(read, BRAIN, 'empty'),
      );
      expect.soft(statements, state).toBe(1);
      expect
        .soft(
          details.map((access) => access.split(' ')[1]),
          state,
        )
        .toEqual(['folders', 'docs', 'assets', 'symlinks', 'uploads']);
      for (const access of details)
        expect.soft(access, state).toMatch(/^SEARCH .*_(live|held) \(parent_folder_id=\?\)$/);
    }
  });
});

test.each([
  [
    'folder',
    `INSERT INTO folders (folder_id, brain_id, parent_folder_id, name, name_fold, deleted_at)
     VALUES ('child', ?, 'folder', 'sub', 'sub', ?)`,
  ],
  [
    'document',
    `INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, name_fold, current_epoch, deleted_at)
     VALUES ('child', ?, 'folder', 'a.md', 'a.md', 'epoch', ?)`,
  ],
  [
    'asset',
    `INSERT INTO assets (asset_id, brain_id, parent_folder_id, name, name_fold, ext, sha256,
       byte_length, content_type, uploaded_by, deleted_at)
     VALUES ('child', ?, 'folder', 'a.png', 'a.png', 'png', '${'0'.repeat(64)}', 1, 'image/png', 'someone', ?)`,
  ],
  [
    'symlink',
    `INSERT INTO symlinks (symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind, deleted_at)
     VALUES ('child', ?, 'folder', 'link', 'link', 'a.md', 'page', ?)`,
  ],
] as const)('a folder holding a %s blocks deletion only while live', async (_kind, sql) => {
  for (const [deletedAt, holds] of [
    [null, true],
    [42, false],
  ] as const) {
    const db = await brainWith([], [{ id: 'folder', name: 'inbox', fold: 'inbox' }]);
    await db.query(sql, [BRAIN, deletedAt]);
    expect(
      await db.transaction((transaction) => folderSyncFolderHolds(transaction, BRAIN, 'folder')),
    ).toBe(holds);
  }
});

test.each([
  ['holds', NFC],
  ['does not hold', null],
])(
  'a path names the page stored under its other Unicode spelling when no page has its exact spelling and that page %s the fold',
  async (_holds, fold) => {
    const db = await brainWith([{ id: 'doc-nfd', name: NFD, fold }]);

    expect(await observedAt(db, `${NFC}.md`)).toEqual({
      occupant: { kind: 'document', itemId: 'doc-nfd' },
      contested: undefined,
    });
  },
);

test('a literal ~root folder and the root keep their own live siblings in this brain', async () => {
  const db = await brainWith(
    [
      { id: 'inside', name: NFD, fold: null, folder: '~root' },
      { id: 'outside', name: 'root', fold: 'root' },
    ],
    [{ id: '~root', name: 'Legacy', fold: 'Legacy' }],
  );
  await db.query("INSERT INTO brains (brain_id, name) VALUES ('other', 'Other')");
  await db.query(
    `INSERT INTO docs (doc_id, brain_id, name, name_fold, current_epoch, deleted_at)
     VALUES ('deleted', ?, 'gone.md', 'gone.md', 'epoch', 42),
            ('foreign', 'other', 'other.md', 'other.md', 'epoch', NULL)`,
    [BRAIN],
  );
  expect(await observedAt(db, `Legacy/${NFC}.md`)).toEqual({
    occupant: { kind: 'document', itemId: 'inside' },
    contested: undefined,
  });
  expect((await observedAt(db, 'root.md')).occupant).toEqual({
    kind: 'document',
    itemId: 'outside',
  });
  for (const path of [`${NFC}.md`, 'Legacy/root.md', 'gone.md', 'other.md'])
    expect(await observedAt(db, path), path).toEqual({ occupant: null, contested: undefined });
});

test('a third spelling of unclaimed Unicode twins is contested between them', async () => {
  const twins = [
    { id: 'angstrom', name: '\u212b', fold: null },
    { id: 'ring', name: 'A\u030a', fold: null },
  ];
  const db = await brainWith(twins, twins);
  const itemId = expect.stringMatching(/^(angstrom|ring)$/);
  expect(await observedAt(db, '\u00c5')).toEqual({
    occupant: { kind: 'folder', itemId },
    contested: true,
  });
  expect(await observedAt(db, '\u00c5.md')).toEqual({
    occupant: { kind: 'document', itemId },
    contested: true,
  });
});

test('a page path is not taken by a legacy twin with another page extension, and neither path is contested', async () => {
  const db = await brainWith([
    { id: 'doc-nfd-md', name: NFD, fold: NFC },
    { id: 'doc-nfc-mdx', name: NFC, fold: null, extension: '.mdx' },
  ]);

  expect(await observedAt(db, `${NFC}.md`)).toEqual({
    occupant: { kind: 'document', itemId: 'doc-nfd-md' },
    contested: undefined,
  });
  expect(await observedAt(db, `${NFC}.mdx`)).toEqual({
    occupant: { kind: 'document', itemId: 'doc-nfc-mdx' },
    contested: undefined,
  });
});

test.each([
  ['decomposed', NFD, NFC],
  ['composed', NFC, NFD],
])(
  'a path through twin parent folders is contested when the %s twin owns their fold',
  async (_owner, owner, twin) => {
    const db = await brainWith(
      [
        { id: 'in-owner', name: 'notes', fold: 'notes', folder: 'folder-owner' },
        { id: 'in-twin', name: 'notes', fold: 'notes', folder: 'folder-twin' },
        { id: 'in-plain', name: 'notes', fold: 'notes', folder: 'folder-plain' },
      ],
      [
        { id: 'folder-owner', name: owner, fold: NFC },
        { id: 'folder-twin', name: twin, fold: null },
        { id: 'folder-plain', name: 'plain', fold: 'plain' },
      ],
    );

    expect(await observedAt(db, `${NFC}/notes.md`)).toEqual({
      occupant: { kind: 'document', itemId: owner === NFC ? 'in-owner' : 'in-twin' },
      contested: true,
    });
    expect((await observedAt(db, `${NFC}/absent.md`)).contested).toBe(true);
    expect(await observedAt(db, 'plain/notes.md')).toEqual({
      occupant: { kind: 'document', itemId: 'in-plain' },
      contested: undefined,
    });
  },
);

test.each([
  ['decomposed', NFD, NFC],
  ['composed', NFC, NFD],
])(
  'a path below twin parent folders is contested when its deeper folder exists only under the twin not spelled that way, and the %s twin owns their fold',
  async (_owner, owner, twin) => {
    const db = await brainWith(
      [{ id: 'deep', name: 'notes', fold: 'notes', folder: 'sub-nfd' }],
      [
        { id: 'folder-owner', name: owner, fold: NFC },
        { id: 'folder-twin', name: twin, fold: null },
        {
          id: 'sub-nfd',
          name: 'sub',
          fold: 'sub',
          folder: owner === NFD ? 'folder-owner' : 'folder-twin',
        },
      ],
    );

    expect(await observedAt(db, `${NFC}/sub/notes.md`)).toEqual({
      occupant: null,
      contested: true,
    });
  },
);

test.each([
  ['holds', NFC],
  ['does not hold', null],
])(
  'a path names the page in a folder stored under its other Unicode spelling when no folder has its exact spelling and that folder %s the fold',
  async (_holds, fold) => {
    const db = await brainWith(
      [{ id: 'in-nfd', name: 'notes', fold: 'notes', folder: 'folder-nfd' }],
      [{ id: 'folder-nfd', name: NFD, fold }],
    );

    expect(await observedAt(db, `${NFC}/notes.md`)).toEqual({
      occupant: { kind: 'document', itemId: 'in-nfd' },
      contested: undefined,
    });
  },
);

test.each([
  ['.MD', 'scripts/Guide.MD'],
  ['.Mdx', 'scripts/Guide.Mdx'],
] as const)(
  'a path names the page stored with its extension spelled %s, and does not match another spelling or extension',
  async (extension, path) => {
    const db = await brainWith(
      [{ id: 'doc-guide', name: 'Guide', fold: 'Guide', extension, folder: 'folder-scripts' }],
      [{ id: 'folder-scripts', name: 'scripts', fold: 'scripts' }],
    );

    expect(await observedAt(db, path)).toEqual({
      occupant: { kind: 'document', itemId: 'doc-guide' },
      contested: undefined,
    });
    expect(await observedAt(db, 'scripts/Guide.md')).toEqual({
      occupant: null,
      contested: undefined,
    });
  },
);

test.each([
  ['is running', { state: 'uploading' }, true],
  ['stopped and can be resumed', { state: 'unfinished' }, true],
  ['was discarded', { state: 'discarded' }, false],
  ['only replaces a file stored elsewhere', { state: 'unfinished', etag: 'etag' }, false],
  ['belongs to folder sync, which lists none', { state: 'unfinished', operation: 'op' }, false],
  ['is going to another folder', { state: 'uploading', folder: 'other' }, false],
] as const)(
  'a folder holding nothing but an upload that %s: %o holds something is %s',
  async (_what, upload, holds) => {
    const db = await brainWith(
      [],
      [
        { id: 'folder', name: 'inbox', fold: 'inbox' },
        { id: 'other', name: 'other', fold: 'other' },
      ],
    );
    await db.query(
      `INSERT INTO uploads (upload_id, brain_id, asset_id, state, mode, declared_size,
         declared_content_type, declared_ext, parent_folder_id, name, name_fold, part_size,
         part_count, uploaded_by, created_at, last_progress_at, expires_at, hard_expires_at,
         replace_expected_etag, sync_operation_id)
       VALUES ('upload', ?, 'asset', ?, 'parts', 1, 'image/png', 'png', ?, 'a.png',
         'a.png', 1, 1, 'someone', 0, 0, 0, 0, ?, ?)`,
      [
        BRAIN,
        upload.state,
        'folder' in upload ? upload.folder : 'folder',
        'etag' in upload ? upload.etag : null,
        'operation' in upload ? upload.operation : null,
      ],
    );

    expect(
      await db.transaction((transaction) => folderSyncFolderHolds(transaction, BRAIN, 'folder')),
    ).toBe(holds);
  },
);
