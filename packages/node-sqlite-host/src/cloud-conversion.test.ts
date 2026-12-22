import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { CLOUD_INTAKE_MAX_ASSET_BYTES, DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { MAX_DOCUMENT_STATE_BYTES } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  type BrainImportBatch,
  type BrainImportManifest,
  computeBrainImportReceipt,
  normalizeOwnerLocalIds,
  sealBrainImport,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { ImportBatchCodec } from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { UNATTRIBUTED } from '@inkeep/openknowledge-sqlite-storage/db/writer-attribution';
import {
  highestLogSeqs,
  lowestLogSeqs,
  storedLogHeads,
} from '@inkeep/openknowledge-sqlite-storage/doclog/log-heads.test-helper';
import {
  createBrainStorageProviders,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { insertUpdateFixture } from '../../sqlite-storage/src/doclog/append.test-helper.ts';
import {
  clearNamedBrainConversion,
  inventoryNamedBrainForCloud,
  markNamedBrainConverted,
  markNamedBrainConverting,
  readNamedBrainOwnerLocalIdsForCloud,
  exportNamedBrainForCloud as streamNamedBrain,
} from './cloud-conversion.ts';
import {
  createNamedBrain,
  type NamedBrain,
  NamedBrainConvertedError,
  openNamedBrain,
  readNamedBrainConversion,
} from './named-brain.ts';

function exportNamedBrainForCloud(options: Parameters<typeof streamNamedBrain>[0]) {
  return streamNamedBrain(options, {
    writeBatch: async (batch) => batch,
    writeAttachment: async (attachment) => attachment,
  });
}

const OTHER = 'local-22222222-2222-4222-8222-222222222222';
const OWNER_SUBJECT = 'CloudOwner000000000000000000AbCd';
const target = {
  projectUrl: 'https://openknowledge.ai/p/acme/notes',
  cloudProjectId: 'cloud-1',
  attemptId: 'attempt-1',
};

let brainsRoot: string;
let brain: NamedBrain;

async function seed(): Promise<void> {
  const db = openNodeSqliteDb(brain.databasePath, { fileMustExist: true });
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId: brain.brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  try {
    const notes = await storage.docRegistry.create(storedDocumentPath('notes.md'));
    const guide = await storage.docRegistry.create(storedDocumentPath('guides/setup.mdx'));
    if (!notes.ok || !guide.ok) throw new Error('fixture create failed');
    const doc = new Y.Doc();
    const write = async (
      docId: string,
      name: DocumentPath,
      seq: number,
      text: string,
      principal: string,
    ) => {
      const before = Y.encodeStateVector(doc);
      doc.getText('source').insert(doc.getText('source').length, text);
      const epoch = storage.docRegistry.currentEpochForPath(name);
      if (!epoch) throw new Error('fixture epoch missing');
      await storage.transactCanonical((tx) => {
        insertUpdateFixture(tx, {
          docId,
          epoch,
          seq,
          bytes: Y.encodeStateAsUpdate(doc, before),
          principal,
          attribution: { ...UNATTRIBUTED, principalId: principal },
          session: `s-${seq}`,
          brainId: brain.brainId,
          actorTimestamp: 1_700_000_000_000 + seq,
        });
        tx.query(
          "UPDATE doc_updates SET principal_id = ?, actor_connection_type = 'desktop' WHERE doc_id = ? AND epoch = ? AND seq = ?",
          [principal, docId, epoch, seq],
        );
      });
    };
    await write(notes.id, storedDocumentPath('notes.md'), 1, '# Notes\n', brain.principal.id);
    await write(notes.id, storedDocumentPath('notes.md'), 2, 'From a teammate.\n', OTHER);
    const guideDoc = new Y.Doc();
    guideDoc.getText('source').insert(0, '# Setup\n');
    const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('guides/setup.mdx'));
    if (!epoch) throw new Error('fixture epoch missing');
    await storage.transactCanonical((tx) =>
      insertUpdateFixture(tx, {
        docId: guide.id,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(guideDoc),
        principal: brain.principal.id,
        session: 's-guide',
        brainId: brain.brainId,
        actorTimestamp: 1_700_000_000_100,
      }),
    );
    for (const principal of [brain.principal.id, OTHER])
      await db.query(
        "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, 'local') ON CONFLICT DO NOTHING",
        [principal],
      );
    for (const [visibility, createdBy] of [
      ['private', OTHER],
      ['shared', brain.principal.id],
    ] as const) {
      const threadId = generateResourceId('commentThread');
      await db.query(
        'INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at) VALUES (?, ?, \'{"kind":"document"}\', ?, ?, \'open\', 1700000000000)',
        [threadId, notes.id, visibility, createdBy],
      );
      await db.query(
        'INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at) VALUES (?, ?, ?, ?, 1700000000000)',
        [generateResourceId('commentMessage'), threadId, createdBy, 'A comment'],
      );
    }
    for (const [name, value] of [
      ['validation.links', 'off'],
      ['content.attachmentFolderPath', './{{name}}.assets'],
    ])
      await db.query('INSERT INTO brain_settings (brain_id, name, value) VALUES (?, ?, ?)', [
        brain.brainId,
        name,
        JSON.stringify(value),
      ]);
    doc.destroy();
    guideDoc.destroy();
  } finally {
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
    db.close();
  }
}

async function applyIntoScratch(
  manifest: BrainImportManifest,
  batches: readonly BrainImportBatch[],
) {
  assertBrainImportManifest(manifest);
  const db = openNodeSqliteDb(':memory:');
  try {
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'scratch']);
    await db.query(
      "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, 'okcloud')",
      [OWNER_SUBJECT],
    );
    const context = {
      brainId,
      principals: {
        ownerSubject: OWNER_SUBJECT,
        ownerLocalIds: normalizeOwnerLocalIds(manifest.ownerLocalIds),
      },
    };
    for (const batch of batches)
      await db.transaction((tx) => applyBrainImportBatch(tx, batch, context));
    await db.transaction((tx) => sealBrainImport(tx, { brainId, now: Date.now() }), {
      alarmScheduling: true,
    });
    const receipt = await db.transaction((tx) => computeBrainImportReceipt(tx));
    const highest = await highestLogSeqs(db);
    expect(await storedLogHeads(db)).toEqual(highest);
    return {
      receipt,
      highest,
      lowest: await lowestLogSeqs(db),
    };
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  brainsRoot = join(await mkdtemp(join(tmpdir(), 'ok-named-cloud-')), 'projects');
  brain = await createNamedBrain('notes', { brainsRoot });
  await seed();
});

afterEach(async () => {
  await rm(join(brainsRoot, '..'), { recursive: true, force: true });
});

test('inventory of an app-only brain counts what moves and flags private comments by others', async () => {
  await writeDocument(storedDocumentPath('large.md'), [
    (doc) => doc.getText('source').insert(0, 'x'.repeat(DOCUMENT_OPEN_BYTE_LIMIT)),
  ]);
  const before = await readFile(brain.databasePath);
  const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
  expect(await readFile(brain.databasePath)).toEqual(before);
  const db = openNodeSqliteDb(brain.databasePath, { fileMustExist: true });
  let longestHistoryBytes = 0;
  try {
    const histories = await db.query<{ bytes: number }>(
      `SELECT SUM(bytes) AS bytes FROM (
         SELECT doc_id, length(bytes0) AS bytes FROM doc_updates
         UNION ALL SELECT doc_id, length(bytes) AS bytes FROM doc_update_chunks
       ) GROUP BY doc_id`,
    );
    longestHistoryBytes = Math.max(...histories.rows.map((row) => Number(row.bytes)));
    expect(longestHistoryBytes).toBeGreaterThan(DOCUMENT_OPEN_BYTE_LIMIT);
  } finally {
    db.close();
  }
  expect(inventory).toEqual({
    latestSpaceBytes: expect.any(Number),
    historySpaceBytes: expect.any(Number),
    projectName: 'notes',
    projectDescription: '',
    kind: 'app-only',
    localBrainId: brain.brainId,
    counts: { documents: 3, historyEntries: 4, comments: 2, attachments: 0 },
    privateCommentsFromOthers: 1,
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [],
    blockers: [],
    settings: { 'validation.links': 'off' },
  });
  expect(inventory.historySpaceBytes).toBeGreaterThanOrEqual(longestHistoryBytes);
  expect(await readNamedBrainOwnerLocalIdsForCloud({ name: 'notes', brainsRoot })).toEqual({
    ids: [brain.principal.id],
  });
});

const variedText = (bytes: number) =>
  createHash('shake256', { outputLength: bytes }).update('varied').digest('base64');

const PAGES_TO_SIZE: Record<string, () => ((doc: Y.Doc) => void)[]> = {
  'typed one character at a time': () =>
    Array.from(variedText(1000), (character, index) => (doc) => {
      doc.getText('source').insert(index % 2 ? 0 : index, character);
    }),
  'whose varied text was replaced': () => [
    (doc) => doc.getText('source').insert(0, variedText(150 * 1024)),
    (doc) => doc.getText('source').delete(0, doc.getText('source').length),
    (doc) => doc.getText('source').insert(0, 'a'.repeat(1000)),
  ],
  'with 3 MiB of repeated data': () => [
    (doc) => doc.getMap('metadata').set('payload', 'y'.repeat(3 * 1024 * 1024)),
  ],
};

test.each(
  Object.keys(PAGES_TO_SIZE).flatMap((page) => [
    { page, history: true },
    { page, history: false },
  ]),
)(
  'the space estimate covers the compressed batches and the largest page of a brain with a page $page, with history $history',
  async ({ page, history }) => {
    await writeDocument(storedDocumentPath('sized.md'), PAGES_TO_SIZE[page]?.() ?? []);

    const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
    const { batches } = await exportNamedBrainForCloud({
      name: 'notes',
      brainsRoot,
      ownerLocalIds: [brain.principal.id],
      include: { history, comments: true, attachments: true, settings: true },
    });

    let staged = 0;
    const held = new Map<unknown, number>();
    for (const batch of batches) {
      if (batch.table !== 'doc_updates' && batch.table !== 'doc_update_chunks') continue;
      staged += zstdCompressSync(JSON.stringify(ImportBatchCodec.encode(batch)), {
        params: { [constants.ZSTD_c_compressionLevel]: 1 },
      }).byteLength;
      if (batch.table === 'doc_updates')
        for (const row of batch.rows)
          held.set(row.doc_id, (held.get(row.doc_id) ?? 0) + Number(row.total_bytes));
    }
    const asked = history ? inventory.historySpaceBytes : inventory.latestSpaceBytes;
    expect(asked).toBeGreaterThan(staged + Math.max(...held.values()));
  },
);

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

test('the owner id is claimed only from a principal file git verifiably neither tracks nor shares', async () => {
  const ownerIds = () => readNamedBrainOwnerLocalIdsForCloud({ name: 'notes', brainsRoot });
  git(brain.directory, 'init', '-q');
  expect(await ownerIds()).toEqual({ ids: [] });

  await writeFile(join(brain.directory, '.gitignore'), 'principal.json\n');
  expect(await ownerIds()).toEqual({ ids: [brain.principal.id] });

  git(brain.directory, 'add', '-f', 'principal.json');
  expect(await ownerIds()).toEqual({ ids: [] });

  await writeFile(join(brain.directory, '.git', 'index'), 'not an index');
  expect(await ownerIds()).toEqual({ ids: [] });
});

test('the owner id is not claimed in a brain folder whose .git link git cannot follow', async () => {
  await symlink(join(brainsRoot, '..', 'missing-git-dir'), join(brain.directory, '.git'));

  expect(await readNamedBrainOwnerLocalIdsForCloud({ name: 'notes', brainsRoot })).toEqual({
    ids: [],
  });
});

test('a full export replays into a matching import and a latest-only export keeps one update per document', async () => {
  const full = await exportNamedBrainForCloud({
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: true, comments: true, attachments: false, settings: true },
  });
  expect(full.manifest.counts).toMatchObject({
    docs: 2,
    doc_updates: 3,
    comment_threads: 2,
    comment_messages: 2,
  });
  expect(full.settings).toEqual({ 'validation.links': 'off' });
  const fullImport = await applyIntoScratch(full.manifest, full.batches);
  expect(fullImport.receipt.counts).toMatchObject({
    docs: 2,
    updates: 3,
    threads: 2,
    messages: 2,
  });

  const latest = await exportNamedBrainForCloud({
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: false, comments: false, attachments: false, settings: false },
  });
  expect(latest.manifest.counts).toMatchObject({ docs: 2, doc_updates: 2 });
  expect(latest.manifest.counts.comment_threads).toBeUndefined();
  expect(latest.settings).toEqual({});
  const notes = latest.batches
    .flatMap((batch) => (batch.table === 'doc_updates' ? batch.rows : []))
    .find((row) => row.principal_id === OTHER);
  expect(notes).toMatchObject({ seq: 1, principal_id: OTHER, actor_connection_type: 'desktop' });
  expect(notes).not.toHaveProperty('principal');
  const imported = await applyIntoScratch(latest.manifest, latest.batches);
  expect(imported.receipt.counts).toMatchObject({ docs: 2, updates: 2, threads: 0 });
  expect(imported.lowest.map(({ head }) => head)).toEqual([1, 1]);
  expect(imported.highest.map(({ head }) => head)).toEqual([1, 1]);
});

test('exporting the same app-only brain again gives the same bytes, so a resumed move can tell its source is unchanged', async () => {
  const options = {
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: true, comments: true, attachments: true, settings: true },
  };
  const sent = (exported: Awaited<ReturnType<typeof exportNamedBrainForCloud>>) =>
    createHash('sha256')
      .update(JSON.stringify([exported.manifest, exported.batches, exported.attachments]))
      .digest('hex');

  const first = sent(await exportNamedBrainForCloud(options));
  const second = sent(await exportNamedBrainForCloud(options));

  expect(second).toBe(first);
});

test('conversion markers gate opening an app-only brain and the way back restores it', async () => {
  await markNamedBrainConverting('notes', { brainsRoot, localBrainId: brain.brainId, ...target });
  await expect(openNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
    NamedBrainConvertedError,
  );
  expect((await openNamedBrain('notes', { brainsRoot, allowConverting: true })).brainId).toBe(
    brain.brainId,
  );
  await markNamedBrainConverted('notes', { brainsRoot, localBrainId: brain.brainId, ...target });
  expect(await readNamedBrainConversion('notes', { brainsRoot })).toMatchObject({
    state: 'converted',
    ...target,
  });
  await expect(
    exportNamedBrainForCloud({
      name: 'notes',
      brainsRoot,
      ownerLocalIds: [],
      include: { history: true, comments: true, attachments: false, settings: true },
    }),
  ).rejects.toMatchObject({ code: 'project-converted' });
  await expect(
    markNamedBrainConverting('notes', { brainsRoot, localBrainId: brain.brainId, ...target }),
  ).rejects.toBeInstanceOf(NamedBrainConvertedError);
  expect(
    await clearNamedBrainConversion('notes', {
      brainsRoot,
      ...target,
      localBrainId: brain.brainId,
    }),
  ).toBe('cleared');
  expect(await readNamedBrainConversion('notes', { brainsRoot })).toBeNull();
  expect((await openNamedBrain('notes', { brainsRoot })).brainId).toBe(brain.brainId);
});

test('only the owning attempt can mark or release an app-only brain', async () => {
  const owner = { brainsRoot, ...target, localBrainId: brain.brainId };
  const stale = { ...owner, attemptId: 'attempt-0' };
  await markNamedBrainConverting('notes', owner);
  const snapshot = {
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: true, comments: true, attachments: false, settings: true },
  };
  await expect(
    exportNamedBrainForCloud({ ...snapshot, conversionOwner: stale }),
  ).rejects.toBeInstanceOf(NamedBrainConvertedError);
  await expect(
    exportNamedBrainForCloud({ ...snapshot, conversionOwner: owner }),
  ).resolves.toMatchObject({
    localBrainId: brain.brainId,
  });
  await expect(markNamedBrainConverted('notes', stale)).rejects.toBeInstanceOf(
    NamedBrainConvertedError,
  );
  await expect(markNamedBrainConverting('notes', stale)).rejects.toBeInstanceOf(
    NamedBrainConvertedError,
  );
  await markNamedBrainConverted('notes', owner);
  expect(await clearNamedBrainConversion('notes', stale)).toBe('pending');
  expect(
    await clearNamedBrainConversion('notes', {
      ...owner,
      localBrainId: generateResourceId('brain'),
    }),
  ).toBe('pending');
  expect(
    await clearNamedBrainConversion('notes', {
      ...owner,
      localBrainId: null,
      cloudProjectId: 'other',
    }),
  ).toBe('pending');
  expect(await readNamedBrainConversion('notes', owner)).toMatchObject({
    state: 'converted',
    ...target,
  });
  expect(await clearNamedBrainConversion('notes', { ...owner, localBrainId: null })).toBe(
    'cleared',
  );
  expect(await clearNamedBrainConversion('notes', owner)).toBe('cleared');
  await expect(markNamedBrainConverted('notes', owner)).rejects.toThrow();
  expect((await openNamedBrain('notes', { brainsRoot })).brainId).toBe(brain.brainId);
});

test('a named brain replacement and two competing claims cannot steal the original move', async () => {
  const owner = { ...target, brainsRoot, localBrainId: brain.brainId };
  await markNamedBrainConverting('notes', owner);
  await rename(brain.directory, join(brainsRoot, 'away'));
  const other = await createNamedBrain('notes', { brainsRoot });
  expect(await clearNamedBrainConversion('notes', owner)).toBe('pending');
  await expect(markNamedBrainConverting('notes', owner)).rejects.toThrow();
  const attempts = ['a', 'b'].map((attemptId) => ({
    ...owner,
    attemptId,
    localBrainId: other.brainId,
  }));
  const claims = await Promise.allSettled(
    attempts.map((move) => markNamedBrainConverting('notes', move)),
  );
  const won = claims.filter((claim) => claim.status === 'fulfilled');
  expect(won).toHaveLength(1);
  expect(await clearNamedBrainConversion('notes', owner)).toBe('pending');
  expect(await readNamedBrainConversion('notes', { brainsRoot })).toEqual(won[0].value);
  await rename(other.directory, join(brainsRoot, 'replacement'));
  await rename(join(brainsRoot, 'away'), brain.directory);
  expect(await clearNamedBrainConversion('notes', owner)).toBe('cleared');
  expect((await openNamedBrain('notes', { brainsRoot })).brainId).toBe(brain.brainId);
});

async function writeDocument(
  name: DocumentPath,
  edits: readonly ((doc: Y.Doc) => void)[],
): Promise<string> {
  const db = openNodeSqliteDb(brain.databasePath, { fileMustExist: true });
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId: brain.brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const doc = new Y.Doc();
  try {
    const created = await storage.docRegistry.create(name);
    const epoch = storage.docRegistry.currentEpochForPath(name);
    if (!created.ok || !epoch) throw new Error('fixture create failed');
    for (const [index, edit] of edits.entries()) {
      const before = Y.encodeStateVector(doc);
      edit(doc);
      const bytes = Y.encodeStateAsUpdate(doc, before);
      await storage.transactCanonical((tx) =>
        insertUpdateFixture(tx, {
          docId: created.id,
          epoch,
          seq: index + 1,
          bytes,
          principal: brain.principal.id,
          session: `${name}-session`,
          brainId: brain.brainId,
          actorTimestamp: 1_700_000_000_000 + index,
        }),
      );
    }
    return created.id;
  } finally {
    doc.destroy();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
    db.close();
  }
}

function exportAll() {
  return exportNamedBrainForCloud({
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: true, comments: true, attachments: true, settings: false },
  });
}

function rowsFor(batches: readonly BrainImportBatch[], table: string, docId: string) {
  return batches.flatMap((batch) =>
    batch.table === table ? batch.rows.filter((row) => row.doc_id === docId) : [],
  );
}

test.each([
  { position: 'at', extra: '', readOnly: false },
  { position: 'over', extra: 'x', readOnly: true },
])(
  'an app-only page whose UTF-8 source is $position the page line exports as a page only when it fits',
  async ({ extra, readOnly }) => {
    const source = `${'é'.repeat(DOCUMENT_OPEN_BYTE_LIMIT / 2)}${extra}`;
    const docId = await writeDocument(storedDocumentPath('boundary.md'), [
      (doc) => doc.getText('source').insert(0, source),
    ]);

    const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
    expect(inventory).toMatchObject({
      counts: { documents: readOnly ? 2 : 3 },
      readOnlyPages: readOnly
        ? { count: 1, examples: ['boundary.md'] }
        : { count: 0, examples: [] },
      staysLocal: [],
      blockers: [],
    });
    const exported = await exportAll();

    const bytes = new TextEncoder().encode(source);
    expect(inventory.latestSpaceBytes).toBeGreaterThanOrEqual(bytes.length);
    expect(exported.attachments).toEqual(
      readOnly
        ? [
            {
              relPath: 'boundary.md',
              bytes,
              sha256: createHash('sha256').update(bytes).digest('hex'),
              contentType: 'text/markdown',
            },
          ]
        : [],
    );
    for (const table of ['docs', 'doc_updates'])
      expect(rowsFor(exported.batches, table, docId).length > 0, table).toBe(!readOnly);
    const imported = await applyIntoScratch(exported.manifest, exported.batches);
    expect(imported.receipt.counts.docs).toBe(readOnly ? 2 : 3);
  },
);

test('an app-only page whose encoded history is over the state limit exports its current text as a fresh page', async () => {
  const docId = await writeDocument(storedDocumentPath('heavy.md'), [
    (doc) => {
      doc.getText('source').insert(0, '# Heavy\n');
      doc.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
    },
    (doc) => doc.getText('source').insert(doc.getText('source').length, 'Still here.\n'),
  ]);

  const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
  expect(inventory).toMatchObject({
    counts: { documents: 3, historyEntries: 3 },
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [
      {
        kind: 'oversized-history',
        count: 1,
        examples: ['heavy.md'],
        folders: [{ folder: '', count: 1 }],
      },
    ],
    blockers: [],
  });
  const exported = await exportAll();

  const updates = rowsFor(exported.batches, 'doc_updates', docId);
  expect(updates).toEqual([expect.objectContaining({ seq: 1, chunk_count: 1 })]);
  expect(rowsFor(exported.batches, 'docs', docId)).toHaveLength(1);
  expect(exported.attachments).toEqual([]);
  const fresh = new Y.Doc();
  const head = updates[0]?.bytes0;
  if (typeof head !== 'object' || head === null) throw new Error('missing update bytes');
  Y.applyUpdate(fresh, Buffer.from(head.b64, 'base64'));
  expect(fresh.getText('source').toString()).toBe('# Heavy\nStill here.\n');
  expect(fresh.getMap('metadata').size).toBe(0);
  expect(Y.encodeStateAsUpdate(fresh).byteLength).toBeLessThan(64 * 1024);
  fresh.destroy();
  const imported = await applyIntoScratch(exported.manifest, exported.batches);
  expect(imported.receipt.counts).toMatchObject({ docs: 3 });
});

test('an app-only page over the page line and too large to move as a file stays on this computer', async () => {
  const docId = await writeDocument(storedDocumentPath('huge.md'), [
    (doc) => doc.getText('source').insert(0, 'x'.repeat(CLOUD_INTAKE_MAX_ASSET_BYTES + 1)),
  ]);

  const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
  expect(inventory).toMatchObject({
    counts: { documents: 2 },
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [
      {
        kind: 'too-large-file',
        limitBytes: CLOUD_INTAKE_MAX_ASSET_BYTES,
        count: 1,
        examples: ['huge.md'],
        folders: [{ folder: '', count: 1 }],
      },
    ],
    blockers: [],
  });
  const exported = await exportAll();
  expect(exported.attachments).toEqual([]);
  expect(rowsFor(exported.batches, 'docs', docId)).toEqual([]);
});
