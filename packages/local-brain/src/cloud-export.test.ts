import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CustodyStore, seedImportedBinding } from '@inkeep/openknowledge-daemon';
import { acquireServerLock, getLogger, releaseServerLock } from '@inkeep/openknowledge-server';
import { carryOverSkillsLock } from '@inkeep/openknowledge-server/skill-provenance';
import {
  encodeEpochCarrier,
  MAX_DOCUMENT_STATE_BYTES,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  type BrainImportBatch,
  BrainImportBatchSchema,
  type BrainImportManifest,
  BrainImportManifestSchema,
  computeBrainImportReceipt,
  decodeImportValue,
  documentIdsByName,
  normalizeOwnerLocalIds,
  sealBrainImport,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { measureImportedDocumentBytes } from '@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt';
import { ImportBatchCodec } from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { decodeArtifactVersionId } from '@inkeep/openknowledge-sqlite-storage/history/version-id';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { TEXT_BYTES_FIXTURES } from '../../core/src/text-bytes-oracle.test-helper.ts';
import { insertUpdateFixture } from '../../sqlite-storage/src/doclog/append.test-helper.ts';
import { collectCloudExport as exportLocalBrainForCloud } from './cloud-export.test-helper.ts';
import { inventoryLocalBrainForCloud } from './cloud-inventory.ts';
import { readOwnerLocalIdsForCloud } from './cloud-owner.ts';
import { findCloudNameCollisions, scanFolderForCloud } from './cloud-scan.ts';
import { BrainConvertedError, markBrainConverted, markBrainConverting } from './conversion.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';
import { brainDatabasePath } from './state-root.ts';

const OWNER = 'local-11111111-1111-4111-8111-111111111111';
const MOVE_LIMIT_BYTES = 20 * 1024 * 1024;
const OWNER_SUBJECT = 'CloudOwner000000000000000000AbCd';
const THREAD = '7d1f1a52-6a4b-4b65-9c36-2d6c1f4f0a11';
const V1_THREAD = '0b5c4e1d-3f0a-4c2e-9d6b-8a7f1e2d3c4b';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let base: string;
let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-export-')));
  folder = join(base, 'handbook');
  stateRoot = join(base, 'state');
  await mkdir(stateRoot);
  await mkdir(join(folder, 'guides/.openknowledge'), { recursive: true });
  await mkdir(join(folder, 'media'), { recursive: true });
  await mkdir(join(folder, '.openknowledge/skills/demo'), { recursive: true });
  await mkdir(join(folder, '.openknowledge/local/comments'), { recursive: true });
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'guides/setup.md'), '# Setup\n');
  await writeFile(join(folder, 'guides/.openknowledge/frontmatter.yml'), 'status: draft\n');
  await writeFile(join(folder, 'media/pic.png'), PNG);
  await writeFile(join(folder, 'data.json'), '{}\n');
  await writeFile(join(folder, '.env'), 'SECRET=1\n');
  await writeFile(join(folder, '.openknowledge/skills/demo/SKILL.md'), '# Legacy skill\n');
  await writeFile(
    join(folder, '.openknowledge/config.yml'),
    'content:\n  attachmentFolderPath: ./assets\nvalidation:\n  links: off\neditor:\n  wordWrap: false\n',
  );
  const big = await open(join(folder, 'media/huge.zip'), 'w');
  await big.truncate(21 * 1024 * 1024);
  await big.close();
  await writeFile(
    join(folder, `.openknowledge/local/comments/${THREAD}.meta.json`),
    JSON.stringify({
      threadId: THREAD,
      documentPath: 'note',
      target: { kind: 'body' },
      anchor: null,
      state: 'anchored',
      queued: false,
      latestComment: 'Looks good',
      createdBy: OWNER,
      createdAt: 1_700_000_000_000,
    }),
  );
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(base, { recursive: true, force: true });
});

async function startRuntime(): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  return runtime;
}

async function seedV1Comment(active: LocalBrainRuntime, relPath = 'note.md'): Promise<void> {
  const db = active.project.db;
  const docId = (await documentIdsByName(db)).get(relPath);
  if (docId === undefined) throw new Error(`${relPath} was not imported`);
  await db.query(
    "INSERT OR IGNORE INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Me', NULL, 'git-config')",
    [OWNER],
  );
  await db.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
     VALUES (?, ?, '{"kind":"document"}', 'shared', ?, 'open', 1700000000000, NULL)`,
    [V1_THREAD, docId, OWNER],
  );
  await db.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at)
     VALUES (?, ?, ?, 'Looks good', 1700000000000, NULL)`,
    [V1_THREAD, V1_THREAD, OWNER],
  );
}

async function stopRuntime(): Promise<void> {
  await runtime?.close();
  runtime = undefined;
}

async function applyIntoScratch(
  manifest: BrainImportManifest,
  batches: readonly BrainImportBatch[],
) {
  BrainImportManifestSchema.parse(manifest);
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
    for (const batch of batches) {
      BrainImportBatchSchema.parse(batch);
      await db.transaction((tx) => applyBrainImportBatch(tx, batch, context));
    }
    await db.transaction((tx) => sealBrainImport(tx, { brainId, now: Date.now() }), {
      alarmScheduling: true,
    });
    const receipt = await db.transaction((tx) => computeBrainImportReceipt(tx));
    const updates = (
      await db.query<{
        doc_id: string;
        seq: number;
        bytes0: Uint8Array;
        principal_id: string | null;
        actor_connection_type: string | null;
      }>(
        'SELECT doc_id, seq, bytes0, principal_id, actor_connection_type FROM doc_updates ORDER BY doc_id, seq',
      )
    ).rows;
    const threads = (
      await db.query<{
        thread_id: string;
        doc_id: string;
        visibility: string;
        created_by: string;
      }>('SELECT thread_id, doc_id, visibility, created_by FROM comment_threads')
    ).rows;
    const links = (
      await db.query<{ name: string; target: string }>(
        'SELECT name, target FROM symlinks WHERE deleted_at IS NULL ORDER BY name',
      )
    ).rows;
    const skills = (
      await db.query<{ skill_name: string; entry_json: string }>(
        'SELECT skill_name, entry_json FROM skill_imports ORDER BY skill_name',
      )
    ).rows.map((row) => ({ name: row.skill_name, entry: JSON.parse(row.entry_json) }));
    const documentPaths = await documentIdsByName(db);
    return { receipt, updates, threads, links, skills, documentPaths };
  } finally {
    db.close();
  }
}

test('a stored value that cannot be used stays out of the moved settings while a chosen one moves', async () => {
  await writeFile(
    join(folder, '.openknowledge/config.yml'),
    'content:\n  attachmentFolderPath: ./{{name}}.assets\nvalidation:\n  links: off\n',
  );
  await startRuntime();

  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  });

  expect(inventory.settings).toEqual({ 'validation.links': 'off' });
});

test.each(['warning', 'error'])(
  'a folder that saved the Broken internal links level %s before it became on or off moves it to Cloud as on and keeps its file as written',
  async (level) => {
    const settingsFile = join(folder, '.openknowledge/config.yml');
    const text = `validation:\n  links: ${level}\n`;
    await writeFile(settingsFile, text);
    await startRuntime();

    const inventory = await inventoryLocalBrainForCloud({
      maxFileBytes: MOVE_LIMIT_BYTES,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
    });
    await stopRuntime();
    const exported = await exportLocalBrainForCloud({
      maxFileBytes: MOVE_LIMIT_BYTES,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
      include: { history: false, comments: false, attachments: false, settings: true },
    });

    expect(inventory.settings).toEqual({ 'validation.links': 'on' });
    expect(exported.settings).toEqual({ 'validation.links': 'on' });
    expect(await readFile(settingsFile, 'utf8')).toBe(text);
  },
);

test('after the server stopped, the move carries a choice equal to the default and leaves out a setting at its default', async () => {
  await writeFile(join(folder, '.openknowledge/config.yml'), 'validation:\n  links: on\n');
  await startRuntime();
  await stopRuntime();

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: false, comments: false, attachments: false, settings: true },
  });

  expect(exported.settings).toEqual({ 'validation.links': 'on' });
});

test('a settings file that cannot be read leaves with the export as the place of its problem, not as nothing chosen', async () => {
  await startRuntime();
  await stopRuntime();
  await writeFile(join(folder, '.openknowledge/config.yml'), 'validation:\n  links: "off\n: [\n');

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: false, comments: false, attachments: false, settings: true },
  });

  expect(exported.settings).toEqual({
    unreadable: {
      file: join(folder, '.openknowledge/config.yml'),
      line: expect.any(Number),
      column: expect.any(Number),
    },
  });
});

test('Move to cloud offers the stored name and description of a renamed folder brain', async () => {
  const active = await startRuntime();
  await active.project.updateDetails({
    name: 'Field notebook',
    description: 'Bird counts from the north ridge',
  });

  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  });

  expect(inventory.projectName).toBe('Field notebook');
  expect(inventory.projectDescription).toBe('Bird counts from the north ridge');
});

test('inventory reads a folder without changing the brain database', async () => {
  const { projectId: brainId } = (await startRuntime()).project;
  await runtime?.close();
  runtime = undefined;
  const databasePath = brainDatabasePath(stateRoot, brainId);
  const before = await readFile(databasePath);

  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  });

  expect(inventory).toMatchObject({
    projectName: 'handbook',
    kind: 'folder',
    localProjectId: brainId,
    counts: { documents: 3 },
    blockers: [],
  });
  expect(await readFile(databasePath)).toEqual(before);
});

test('inventory of a folder no store-backed host imported is refused as not a local brain, whether no server holds it or one that keeps no store does', async () => {
  const notLocal = { name: 'NotLocalBrainError', code: 'not-local-brain' };
  const inventory = () =>
    inventoryLocalBrainForCloud({
      maxFileBytes: MOVE_LIMIT_BYTES,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [],
    });
  await expect(inventory()).rejects.toMatchObject(notLocal);

  const lockDir = join(folder, '.openknowledge/local');
  acquireServerLock(lockDir, {
    port: 0,
    worktreeRoot: folder,
    capabilities: ['http', 'ws', 'ui'],
  });
  onTestFinished(() => releaseServerLock(lockDir));
  await expect(inventory()).rejects.toMatchObject(notLocal);
});

test('inventory previews moves, stays-local items and blockers while the folder stays open', async () => {
  await seedV1Comment(await startRuntime());
  await writeFile(join(folder, '.openknowledge/local/comments/broken.meta.json'), '{');

  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  });

  expect(inventory).toMatchObject({
    projectName: 'handbook',
    kind: 'folder',
    counts: { documents: 3, comments: 1, attachments: 1 },
    privateCommentsFromOthers: 0,
    settings: { 'validation.links': 'off', 'content.attachmentFolderPath': './assets' },
  });
  expect(inventory.counts.historyEntries).toBeGreaterThanOrEqual(3);
  expect(inventory.staysLocal).toEqual(
    expect.arrayContaining([
      {
        kind: 'too-large-file',
        limitBytes: MOVE_LIMIT_BYTES,
        count: 1,
        examples: ['media/huge.zip'],
        folders: [{ folder: 'media', count: 1 }],
      },
      { kind: 'secret-file', count: 1, examples: ['.env'], folders: [{ folder: '', count: 1 }] },
      {
        kind: 'legacy-skill',
        count: 1,
        examples: ['.openknowledge/skills/demo'],
        folders: [{ folder: '.openknowledge', count: 1 }],
      },
      {
        kind: 'local-only-setting',
        count: 1,
        examples: ['editor.wordWrap'],
        folders: [{ folder: '', count: 1 }],
      },
    ]),
  );
  expect(inventory.staysLocal.map((item) => item.kind)).not.toContain('folder-metadata');
  expect(inventory.blockers).toEqual([]);
  expect(runtime?.project.projectId).toBe(inventory.localProjectId);
});

test.each([
  {
    limit: 100 * 1024 * 1024,
    review: { attachments: 2, tooLarge: [] },
    move: {
      imported: ['media/pic.png'],
      folderSync: [{ relPath: 'media/huge.zip', size: 21 * 1024 * 1024 }],
      localOnly: [],
    },
  },
  {
    limit: MOVE_LIMIT_BYTES,
    review: {
      attachments: 1,
      tooLarge: [{ examples: ['media/huge.zip'], limitBytes: MOVE_LIMIT_BYTES }],
    },
    move: { imported: ['media/pic.png'], folderSync: [], localOnly: ['media/huge.zip'] },
  },
])(
  'with a $limit byte limit, the review and the export agree on a 21 MiB attachment: within the limit folder sync carries it, past it the file stays on this computer',
  async ({ limit, review, move }) => {
    await startRuntime();
    const inventory = await inventoryLocalBrainForCloud({
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
      maxFileBytes: limit,
    });
    await stopRuntime();
    const exported = await exportLocalBrainForCloud({
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
      include: { history: false, comments: false, attachments: true, settings: false },
      maxFileBytes: limit,
    });

    expect({
      attachments: inventory.counts.attachments,
      tooLarge: inventory.staysLocal.flatMap((item) =>
        item.kind === 'too-large-file'
          ? [{ examples: item.examples, limitBytes: item.limitBytes }]
          : [],
      ),
    }).toEqual(review);
    expect({
      imported: exported.attachments.map((attachment) => attachment.relPath),
      folderSync: exported.folderSyncFiles,
      localOnly: exported.localOnlyAttachments,
    }).toEqual(move);
  },
);

test('export after the server stopped captures offline edits and replays into a verified import', async () => {
  const active = await startRuntime();
  await seedV1Comment(active);
  await stopRuntime();
  await writeFile(join(folder, 'note.md'), '# Note\n\nEdited while the app was closed.\n');
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: active.project.projectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: true, settings: true },
  });

  expect(exported.manifest.counts).toMatchObject({
    docs: 3,
    comment_threads: 1,
    comment_messages: 1,
  });
  expect(JSON.stringify(exported.batches)).not.toContain(THREAD);
  expect(exported.attachments).toEqual([
    {
      relPath: 'media/pic.png',
      absPath: join(folder, 'media/pic.png'),
      size: PNG.byteLength,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      contentType: 'image/png',
    },
  ]);
  expect(exported.settings).toEqual({
    'validation.links': 'off',
    'content.attachmentFolderPath': './assets',
  });
  expect(exported.localOnlyAttachments).toEqual(['media/huge.zip']);
  expect(exported.keptAttachments).toEqual([]);
  expect(exported.seeds.map((seed) => [seed.relPath, seed.documentPath])).toEqual([
    ['data.json', 'data.json'],
    ['guides/setup.md', 'guides/setup.md'],
    ['note.md', 'note.md'],
  ]);
  const note = exported.seeds.find((seed) => seed.documentPath === 'note.md');
  expect(new TextDecoder().decode(note?.baseBytes)).toBe(
    '# Note\n\nEdited while the app was closed.\n',
  );
  const replica = new Y.Doc();
  Y.applyUpdate(replica, note?.replicaUpdate ?? new Uint8Array());
  expect(replica.getText('source').toString()).toBe('# Note\n\nEdited while the app was closed.\n');
  replica.destroy();

  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.receipt.counts).toMatchObject({ docs: 3, threads: 1, messages: 1 });
  expect(scratch.threads).toEqual([
    {
      thread_id: V1_THREAD,
      doc_id: scratch.documentPaths.get('note.md'),
      visibility: 'shared',
      created_by: OWNER_SUBJECT,
    },
  ]);
  expect(JSON.parse(JSON.stringify(exported.manifest))).toEqual(exported.manifest);
});

test('exporting the same stopped brain again gives the same bytes, so a resumed move can tell its source is unchanged', async () => {
  const active = await startRuntime();
  await seedV1Comment(active);
  await stopRuntime();
  await writeFile(join(folder, 'note.md'), '# Note\n\nEdited while the app was closed.\n');
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: active.project.projectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });
  const options = {
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: true, settings: true },
  };
  const sent = (exported: Awaited<ReturnType<typeof exportLocalBrainForCloud>>) =>
    createHash('sha256')
      .update(
        JSON.stringify([
          exported.manifest,
          exported.batches.map((batch) => ImportBatchCodec.encode(batch)),
          exported.attachments,
        ]),
      )
      .digest('hex');

  const first = sent(await exportLocalBrainForCloud(options));
  const second = sent(await exportLocalBrainForCloud(options));

  expect(second).toBe(first);
});

test.skipIf(process.platform === 'win32')(
  'the move lists each name the import refuses once and leaves it out, and carries every other name with its comments and history',
  async () => {
    const page = 'Clients/Acme Inc./notes.md';
    await mkdir(join(folder, 'Clients/Acme Inc.'), { recursive: true });
    await writeFile(join(folder, page), '# Acme\n');
    await writeFile(join(folder, 'Clients/Acme Inc./logo.png '), PNG);
    await mkdir(join(folder, 'Vol. 2.'));
    await symlink('guides', join(folder, 'shortcut.'));
    await mkdir(join(folder, 'archive\u0007/empty'), { recursive: true });
    await writeFile(join(folder, 'archive\u0007/page.md'), '# Page\n');
    await writeFile(join(folder, 'bell\u0007.md'), '# Offline\n');
    await writeFile(join(folder, 'CON.md'), '# Device\n');
    await writeFile(join(folder, 'What is X?.md'), '# Question\n');
    await symlink('note.md', join(folder, 'short\\cut'));
    const active = await startRuntime();
    expect((await documentIdsByName(active.project.db)).has('bell\u0007.md')).toBe(true);
    await seedV1Comment(active, page);
    await stopRuntime();
    await appendSummarizedUpdates(active.project.projectId, page, { renewal: 'Added the renewal' });
    await rm(join(folder, 'bell\u0007.md'));

    const options = {
      maxFileBytes: MOVE_LIMIT_BYTES,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
    };
    const inventory = await inventoryLocalBrainForCloud(options);
    expect(inventory.staysLocal).toContainEqual(
      expect.objectContaining({
        kind: 'unstorable-name',
        examples: [
          'archive\u0007',
          'archive\u0007/empty',
          'archive\u0007/page.md',
          'bell\u0007.md',
          'short\\cut',
        ],
      }),
    );
    const exported = await exportLocalBrainForCloud({
      ...options,
      include: { history: true, comments: true, attachments: true, settings: true },
    });
    const scratch = await applyIntoScratch(exported.manifest, exported.batches);
    expect(scratch.receipt.counts.docs).toBe(6);
    expect(exported.seeds.map((seed) => seed.relPath).sort()).toEqual([
      'CON.md',
      page,
      'What is X?.md',
      'data.json',
      'guides/setup.md',
      'note.md',
    ]);
    expect(exported.attachments.map(({ relPath }) => relPath)).toEqual([
      'Clients/Acme Inc./logo.png ',
      'media/pic.png',
    ]);
    const folders = exported.batches
      .filter((batch) => batch.table === 'folders')
      .flatMap((batch) => batch.rows.map((row) => row.name));
    expect(folders.sort()).toEqual(['Acme Inc.', 'Clients', 'Vol. 2.', 'guides', 'media']);
    expect(exported.links).toEqual([{ relPath: 'shortcut.', target: 'guides' }]);
    const commented = scratch.threads.find((thread) => thread.thread_id === V1_THREAD);
    expect(scratch.documentPaths.get(page)).toBe(commented?.doc_id);
    expect(encodedUpdates(exported.batches)).toContainEqual(
      expect.objectContaining({ documentId: commented?.doc_id, summary: 'Added the renewal' }),
    );
  },
);

test('an ignored folder stays local with its empty and file-only children while an empty sibling moves', async () => {
  await mkdir(join(folder, 'archive/vault/hidden-empty'), { recursive: true });
  await mkdir(join(folder, 'archive/vault/hidden-pictures'), { recursive: true });
  await mkdir(join(folder, 'archive/ordinary'), { recursive: true });
  await mkdir(join(folder, 'archive/private-empty'), { recursive: true });
  await writeFile(join(folder, 'archive/vault/hidden-note.md'), '# Local\n');
  await symlink('hidden-note.md', join(folder, 'archive/vault/hidden-link'));
  await writeFile(join(folder, 'archive/vault/hidden-pictures/hidden-file.png'), PNG);
  await startRuntime();
  await stopRuntime();
  await writeFile(join(folder, '.gitignore'), 'archive/vau*/\narchive/priv*/\n');
  const options = {
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  };
  const inventory = await inventoryLocalBrainForCloud(options);
  expect(inventory.blockers).toEqual([]);
  expect(inventory.staysLocal).toContainEqual(
    expect.objectContaining({
      kind: 'ignored-document',
      examples: ['archive/vault/hidden-note.md'],
    }),
  );

  const exported = await exportLocalBrainForCloud({
    ...options,
    include: { history: true, comments: true, attachments: true, settings: true },
  });
  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.receipt.counts.docs).toBe(4);
  expect(JSON.stringify(exported.batches)).not.toMatch(/vault|hidden-|private-empty/);
  expect(exported.attachments.map(({ relPath }) => relPath)).toEqual(['media/pic.png']);
  const rows = (table: string) =>
    exported.batches.filter((batch) => batch.table === table).flatMap((batch) => batch.rows);
  const archive = rows('folders').find((row) => row.name === 'archive');
  expect(archive).toBeDefined();
  expect(rows('folders')).toContainEqual(
    expect.objectContaining({ name: 'ordinary', parent_folder_id: archive?.folder_id }),
  );
  expect(rows('directory_revisions')).toContainEqual(
    expect.objectContaining({ parent_folder_key: archive?.folder_id, child_count: 1 }),
  );
});

test('Move to cloud waits for a nested repository to be readable before exporting its pages', async () => {
  await startRuntime();
  await stopRuntime();
  const guides = join(folder, 'guides');
  git(guides, 'init', '-q');
  const config = join(guides, '.git/config');
  await writeFile(config, '[core\n');
  const options = {
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: false, comments: false, attachments: true, settings: false },
  };
  await expect(exportLocalBrainForCloud(options)).rejects.toThrow(/Git metadata is malformed/);
  await writeFile(config, '[core]\nexcludesFile = .git/private\n');
  await writeFile(join(guides, '.git/private'), '/setup.md\n');
  const exported = await exportLocalBrainForCloud(options);
  const moved = exported.seeds.map((seed) => seed.relPath);
  expect(moved).toContain('note.md');
  expect(moved).not.toContain('guides/setup.md');
});

test('documents ignored after they were imported, and a legacy skill added later, stay local instead of blocking the export', async () => {
  await mkdir(join(folder, '.claude/skills/open-knowledge'), { recursive: true });
  await writeFile(
    join(folder, '.claude/skills/open-knowledge/SKILL.md'),
    '---\nname: open-knowledge\ndescription: A skill.\n---\n\n# open-knowledge\n',
  );
  await startRuntime();
  await stopRuntime();
  await writeFile(join(folder, '.gitignore'), 'guides/\n.claude/skills/open-knowledge/\n');
  await mkdir(join(folder, '.openknowledge/skills/late'), { recursive: true });
  await writeFile(join(folder, '.openknowledge/skills/late/SKILL.md'), '# Added later\n');
  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  });
  expect(inventory.blockers).toEqual([]);
  expect(inventory.staysLocal).toEqual(
    expect.arrayContaining([
      {
        kind: 'ignored-document',
        count: 2,
        examples: ['.claude/skills/open-knowledge/SKILL.md', 'guides/setup.md'],
        folders: [
          { folder: '.claude', count: 1 },
          { folder: 'guides', count: 1 },
        ],
      },
      {
        kind: 'legacy-skill',
        count: 2,
        examples: ['.openknowledge/skills/demo', '.openknowledge/skills/late'],
        folders: [{ folder: '.openknowledge', count: 2 }],
      },
    ]),
  );
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: inventory.localProjectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: true, settings: true },
  });

  const moved = exported.seeds.map((seed) => seed.relPath);
  expect(moved).toContain('note.md');
  expect(moved).not.toContain('guides/setup.md');
  expect(moved.filter((path) => path.includes('/skills/'))).toEqual([]);
  expect(moved).toContain('data.json');
  expect(moved).toContain('.gitignore');
  expect(exported.documentStorage).toBe(
    await measureImportedDocumentBytes(exported.manifest, exported.batches),
  );
  expect(exported.manifest.counts).toMatchObject({ docs: 3 });
});

test("the move carries OpenKnowledge's own skill like any other and leaves out folders whose contents all stay local", async () => {
  for (const name of ['open-knowledge', 'my-skill']) {
    await mkdir(join(folder, `.claude/skills/${name}`), { recursive: true });
    await writeFile(
      join(folder, `.claude/skills/${name}/SKILL.md`),
      `---\nname: ${name}\ndescription: A skill.\n---\n\n# ${name}\n`,
    );
  }
  await mkdir(join(folder, 'scripts'), { recursive: true });
  await writeFile(join(folder, 'scripts/run.sh'), 'echo hi\n');
  await mkdir(join(folder, 'bundles'), { recursive: true });
  const bundle = await open(join(folder, 'bundles/huge.tar'), 'w');
  await bundle.truncate(21 * 1024 * 1024);
  await bundle.close();
  await mkdir(join(folder, 'empty-dir'), { recursive: true });
  const active = await startRuntime();
  await stopRuntime();
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: active.project.projectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: true, settings: true },
  });

  const moved = exported.seeds.map((seed) => seed.relPath);
  expect(moved).toContain('.claude/skills/my-skill/SKILL.md');
  expect(moved).toContain('.claude/skills/open-knowledge/SKILL.md');
  const folderNames = exported.batches
    .filter((batch) => batch.table === 'folders')
    .flatMap((batch) => batch.rows.map((row) => row.name));
  expect(folderNames).toContain('empty-dir');
  expect(folderNames).toContain('my-skill');
  expect(folderNames).toContain('scripts');
  expect(folderNames).not.toContain('bundles');
  expect(folderNames).toContain('open-knowledge');
});

test('a latest-only export keeps one attributed update per document and drops comments', async () => {
  await startRuntime();
  await writeFile(join(folder, 'note.md'), '# Note\n\nSecond edit.\n');
  await runtime?.files.reconcile();
  await stopRuntime();

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: false, comments: false, attachments: false, settings: false },
  });

  expect(exported.documentStorage).toBe(
    await measureImportedDocumentBytes(exported.manifest, exported.batches),
  );
  expect(exported.manifest.counts).toMatchObject({ docs: 3, doc_updates: 3 });
  expect(exported.manifest.counts.comment_threads).toBeUndefined();
  expect(exported.attachments).toEqual([]);
  expect(exported.keptAttachments).toEqual(['media/pic.png']);
  expect(exported.localOnlyAttachments).toEqual(['media/huge.zip']);
  expect(exported.settings).toEqual({});
  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.receipt.counts).toMatchObject({ docs: 3, updates: 3, threads: 0 });
  expect(new Set(scratch.updates.map((row) => row.actor_connection_type))).toEqual(
    new Set(['folder_sync']),
  );
  expect(new Set(scratch.updates.map((row) => row.principal_id)).size).toBe(1);
  expect(scratch.updates.every((row) => row.principal_id !== null)).toBe(true);
  expect(scratch.updates.map((row) => row.seq)).toEqual([1, 1, 1]);
  const note = exported.seeds.find((seed) => seed.documentPath === 'note.md');
  expect(new TextDecoder().decode(note?.baseBytes)).toBe('# Note\n\nSecond edit.\n');
});

test("a brain kept in a tool's folder moves without the tool's sign-in file, which the review lists as staying on this computer", async () => {
  const toolFolder = join(base, 'dotfiles/.codex');
  await mkdir(join(base, 'dotfiles'));
  await rename(folder, toolFolder);
  folder = toolFolder;
  await writeFile(join(folder, 'auth.json'), '{"token":"made-up"}\n');
  await startRuntime();
  await stopRuntime();
  const options = {
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    maxFileBytes: MOVE_LIMIT_BYTES,
  };

  const inventory = await inventoryLocalBrainForCloud(options);
  expect(inventory.staysLocal.find((item) => item.kind === 'secret-file')?.examples).toEqual([
    '.env',
    'auth.json',
  ]);

  const exported = await exportLocalBrainForCloud({
    ...options,
    include: { history: true, comments: false, attachments: true, settings: false },
  });
  const moved = [
    ...exported.seeds.map((seed) => seed.relPath),
    ...exported.attachments.map((attachment) => attachment.relPath),
  ];
  expect(moved).toContain('data.json');
  expect(moved).not.toContain('auth.json');
});

test('export leaves old comment files untouched and refuses converted folders', async () => {
  await startRuntime();
  await stopRuntime();
  const broken = join(folder, '.openknowledge/local/comments/broken.meta.json');
  const old = join(folder, `.openknowledge/local/comments/${THREAD}.meta.json`);
  await writeFile(broken, 'not json');
  const oldBytes = await readFile(old, 'utf8');
  const options = {
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: false, settings: false },
    maxFileBytes: MOVE_LIMIT_BYTES,
  };
  const exported = await exportLocalBrainForCloud(options);
  expect(exported.manifest.counts.comment_threads).toBeUndefined();
  expect(await readFile(broken, 'utf8')).toBe('not json');
  expect(await readFile(old, 'utf8')).toBe(oldBytes);
  const target = {
    stateRoot,
    localBrainId: exported.localProjectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  };
  await markBrainConverting(folder, target);
  await markBrainConverted(folder, target);
  await expect(
    exportLocalBrainForCloud({ ...options, include: { ...options.include, comments: false } }),
  ).rejects.toBeInstanceOf(BrainConvertedError);
});

test('the scan carries an attachment whatever its bytes are and whatever its name claims', async () => {
  const lateTiff = Buffer.alloc(9006);
  lateTiff.set([0x4d, 0x4d, 0x00, 0x2a], 0);
  lateTiff.writeUInt32BE(9000, 4);
  await mkdir(join(folder, 'sniff'), { recursive: true });
  await writeFile(join(folder, 'sniff/real.png'), PNG);
  await writeFile(join(folder, 'sniff/mislabeled.png'), 'This is text pretending to be a PNG.\n');
  await writeFile(
    join(folder, 'sniff/legacy.doc'),
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  );
  await writeFile(join(folder, 'sniff/empty.pdf'), '');
  await writeFile(join(folder, 'sniff/notes.gz'), gzipSync('compressed notes'));
  await writeFile(join(folder, 'sniff/scan.tiff'), lateTiff);

  const scan = await scanFolderForCloud(folder, {
    maxFileBytes: MOVE_LIMIT_BYTES,
    projectDir: folder,
  });
  const inSniff = (paths: readonly string[]) => paths.filter((path) => path.startsWith('sniff/'));

  expect(inSniff(scan.attachments.map((attachment) => attachment.relPath))).toEqual([
    'sniff/empty.pdf',
    'sniff/legacy.doc',
    'sniff/mislabeled.png',
    'sniff/notes.gz',
    'sniff/real.png',
    'sniff/scan.tiff',
  ]);
  expect(inSniff([...scan.tooLarge, ...scan.unstorableNames, ...scan.secrets])).toEqual([]);
});

test('cloud name collisions compare case and Unicode normalization within each namespace', () => {
  expect(
    findCloudNameCollisions({
      documents: ['Guide.md', 'guide.md', 'Notes/a.md', 'x.md', 'x.mdx'],
      attachments: ['notes/pic.png', 'caf\u00e9.png', 'cafe\u0301.png', 'Pic.PNG', 'pic.png'],
    }),
  ).toEqual(
    [
      'Guide.md',
      'guide.md',
      'Notes',
      'notes',
      'caf\u00e9.png',
      'cafe\u0301.png',
      'Pic.PNG',
      'pic.png',
    ].sort(),
  );
});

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

test('owner ids come only from a principal file git neither tracks nor un-ignores', async () => {
  await mkdir(brainLockDir(folder), { recursive: true });
  const principal = (id: string) => JSON.stringify({ id, display_name: 'Me' });
  await writeFile(join(brainLockDir(folder), 'principal.json'), principal(OWNER));
  expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
    ids: [OWNER],
  });

  git(brainStateRoot(folder), 'init', '-q');
  expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
    ids: [],
  });

  await writeFile(join(brainStateRoot(folder), '.gitignore'), '.openknowledge/local/\n');
  expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
    ids: [OWNER],
  });

  git(brainStateRoot(folder), 'add', '-f', '.openknowledge/local/principal.json');
  expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
    ids: [],
  });

  await writeFile(join(brainStateRoot(folder), '.git/index'), 'not an index');
  expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
    ids: [],
  });
  expect(await readFile(join(brainLockDir(folder), 'principal.json'), 'utf8')).toBe(
    principal(OWNER),
  );
});

test('a principal file the brain repository tracks stays unclaimed after its folder moves behind a symlink', async () => {
  await mkdir(brainLockDir(folder), { recursive: true });
  await writeFile(
    join(brainLockDir(folder), 'principal.json'),
    JSON.stringify({ id: OWNER, display_name: 'Me' }),
  );
  git(brainStateRoot(folder), 'init', '-q');
  git(brainStateRoot(folder), 'add', '-f', '.openknowledge/local/principal.json');
  await rename(brainLockDir(folder), join(base, 'moved-local'));
  await symlink(join(base, 'moved-local'), brainLockDir(folder));

  expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
    ids: [],
  });
});

test('a principal file tracked by a repository in its own state folder stays unclaimed', async () => {
  await mkdir(brainLockDir(folder), { recursive: true });
  const local = brainLockDir(folder);
  await writeFile(join(local, 'principal.json'), JSON.stringify({ id: OWNER, display_name: 'Me' }));
  git(local, 'init', '-q');
  git(local, 'add', '-f', 'principal.json');

  expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
    ids: [],
  });
});

test('the owner id is claimed for a brain reached through a link in a repository when the brain sits outside every repository', async () => {
  await mkdir(brainLockDir(folder), { recursive: true });
  await writeFile(
    join(brainLockDir(folder), 'principal.json'),
    JSON.stringify({ id: OWNER, display_name: 'Me' }),
  );
  await mkdir(join(base, 'repo'));
  git(join(base, 'repo'), 'init', '-q');
  const linked = join(base, 'repo', 'handbook');
  await symlink(folder, linked);

  expect(await readOwnerLocalIdsForCloud({ projectDir: linked, contentDir: linked })).toEqual({
    ids: [OWNER],
  });
});

function markdownOfBytes(size: number, title: string): Buffer {
  const head = `# ${title}\n\n`;
  return Buffer.from(`${head}${'x'.repeat(size - Buffer.byteLength(head) - 1)}\n`);
}

const PAGE_LINE = 512 * 1024;
const KEYNOTE = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, 0x08, 0x00]);
const PEM = Buffer.from('-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n');

async function writeEveryKind(): Promise<Record<string, Buffer>> {
  const files: Record<string, Buffer> = {
    'long.md': markdownOfBytes(600 * 1024, 'Long'),
    'exact.md': markdownOfBytes(PAGE_LINE, 'Exact'),
    'src/a.ts': Buffer.from('export const a = 1;\n'),
    Makefile: Buffer.from('all:\n\techo ok\n'),
    'scripts/run.sh': Buffer.from('#!/bin/sh\necho ok\n'),
    'decks/deck.key': KEYNOTE,
    'certs/server.key': PEM,
    '.envrc': Buffer.from('export TOKEN=1\n'),
    '.ssh/id_ed25519': Buffer.from('private\n'),
    '.env.local': Buffer.from('LOCAL=1\n'),
    '.gitignore': Buffer.from('.env.local\n'),
    'con.bin': Buffer.from('reserved on Windows\n'),
    'notes.txt ': Buffer.from('ends in a space\n'),
  };
  for (const [relPath, bytes] of Object.entries(files)) {
    await mkdir(join(folder, relPath, '..'), { recursive: true });
    await writeFile(join(folder, relPath), bytes);
  }
  return files;
}

const LATIN1_MARKDOWN = Buffer.from('# Caf\u00e9 notes\n', 'latin1');

test('a text file that fits moves as a document, every other kind of file moves as a file, Markdown that cannot be a page moves as a read-only file, and what stays is listed by name, size and credential reason', async () => {
  const files = await writeEveryKind();
  await startRuntime();
  await writeFile(join(folder, 'latin1.md'), LATIN1_MARKDOWN);

  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  });

  expect(inventory.blockers).toEqual([]);
  expect(inventory.counts.documents).toBe(8);
  expect(inventory.readOnlyPages).toEqual({ count: 1, examples: ['long.md'] });
  expect(inventory.counts.attachments).toBe(5);
  expect(inventory.staysLocal).toEqual(
    expect.arrayContaining([
      {
        kind: 'too-large-file',
        limitBytes: MOVE_LIMIT_BYTES,
        count: 1,
        examples: ['media/huge.zip'],
        folders: [{ folder: 'media', count: 1 }],
      },
      {
        kind: 'secret-file',
        count: 4,
        examples: ['.env', '.envrc', '.ssh', 'certs/server.key'],
        folders: [
          { folder: '', count: 3 },
          { folder: 'certs', count: 1 },
        ],
      },
    ]),
  );
  expect(inventory.staysLocal.map((item) => item.kind)).not.toContain('unstorable-name');
  const listed = inventory.staysLocal.flatMap((item) => item.examples);
  for (const moving of [
    'data.json',
    'long.md',
    'latin1.md',
    'src/a.ts',
    'decks/deck.key',
    'con.bin',
    'notes.txt ',
  ])
    expect(listed, moving).not.toContain(moving);
  expect(listed).not.toContain('.env.local');

  await stopRuntime();
  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: true, settings: true },
  });

  expect(exported.attachments.map((attachment) => attachment.relPath)).toEqual([
    'con.bin',
    'decks/deck.key',
    'latin1.md',
    'long.md',
    'media/pic.png',
    'notes.txt ',
  ]);
  for (const relPath of ['long.md', 'latin1.md', 'decks/deck.key']) {
    const bytes = files[relPath] ?? LATIN1_MARKDOWN;
    expect(
      exported.attachments.find((attachment) => attachment.relPath === relPath),
      relPath,
    ).toMatchObject({
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  expect(exported.localOnlyAttachments).toEqual(['media/huge.zip']);
  expect(exported.seeds.map((seed) => seed.relPath).sort()).toEqual([
    '.gitignore',
    'Makefile',
    'data.json',
    'exact.md',
    'guides/setup.md',
    'note.md',
    'scripts/run.sh',
    'src/a.ts',
  ]);
  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.receipt.counts).toMatchObject({ docs: 8 });
});

test('every text fixture leaves the local brain with its exact bytes as both its base and its replica, as a page does', async () => {
  const written = new Map<string, Buffer>();
  await mkdir(join(folder, 'src'), { recursive: true });
  for (const fixture of TEXT_BYTES_FIXTURES) {
    const relPath = `src/${fixture.fileName}`;
    const bytes = Buffer.from(fixture.text, 'utf8');
    written.set(relPath, bytes);
    await writeFile(join(folder, relPath), bytes);
  }
  const page = Buffer.from('# Notes\n\nSee [the app](crlf.ts).\n', 'utf8');
  written.set('src/notes.md', page);
  await writeFile(join(folder, 'src/notes.md'), page);
  await startRuntime();
  await stopRuntime();

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: true, settings: true },
  });

  const seeds = new Map(exported.seeds.map((seed) => [seed.relPath, seed]));
  for (const [relPath, bytes] of written) {
    const seed = seeds.get(relPath);
    if (seed === undefined) throw new Error(`${relPath} did not export as a document`);
    expect(Buffer.from(seed.baseBytes).toString('hex'), `${relPath} base`).toBe(
      bytes.toString('hex'),
    );
    const replica = new Y.Doc();
    Y.applyUpdate(replica, seed.replicaUpdate);
    expect(
      Buffer.from(replica.getText('source').toString(), 'utf8').toString('hex'),
      `${relPath} replica`,
    ).toBe(bytes.toString('hex'));
    replica.destroy();
  }
});

async function appendToNote(brainId: string, text: string): Promise<void> {
  const db = openNodeSqliteDb(join(stateRoot, 'brains', brainId, 'project.sqlite'), {
    fileMustExist: true,
  });
  const payload = new Y.Doc();
  try {
    const noteId = (await documentIdsByName(db)).get('note.md');
    const epoch = (
      await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
        noteId,
      ])
    ).rows[0]?.current_epoch;
    if (noteId === undefined || epoch === undefined) throw new Error('note was not imported');
    payload.getText('source').insert(0, text);
    const bytes = Y.encodeStateAsUpdate(payload);
    await db.transaction((tx) => {
      appendLogUpdate(tx, {
        docId: parseDocId(noteId),
        epoch,
        bytes,
        principal: OWNER,
        session: 'app-edit',
        brainId,
        actorTimestamp: 1_700_000_000_000,
      });
    });
  } finally {
    payload.destroy();
    db.close();
  }
}

async function growNoteHistoryPastStateLimit(brainId: string): Promise<string> {
  const db = openNodeSqliteDb(join(stateRoot, 'brains', brainId, 'project.sqlite'), {
    fileMustExist: true,
  });
  const payload = new Y.Doc();
  try {
    const noteId = (await documentIdsByName(db)).get('note.md');
    const epoch = (
      await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
        noteId,
      ])
    ).rows[0]?.current_epoch;
    if (noteId === undefined || epoch === undefined) throw new Error('note was not imported');
    payload.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
    const bytes = Y.encodeStateAsUpdate(payload);
    await db.transaction((tx) => {
      appendLogUpdate(tx, {
        docId: parseDocId(noteId),
        epoch,
        bytes,
        principal: OWNER,
        session: 'heavy-history',
        brainId,
        actorTimestamp: 1_700_000_000_000,
      });
    });
    return noteId;
  } finally {
    payload.destroy();
    db.close();
  }
}

test('a page whose encoded history is over the state limit moves as its current text, and folder sync starts from that same state', async () => {
  const brainId = (await startRuntime()).project.projectId;
  await stopRuntime();
  const noteId = await growNoteHistoryPastStateLimit(brainId);

  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  });
  expect(inventory.blockers).toEqual([]);
  expect(inventory.counts.documents).toBe(3);
  expect(inventory.staysLocal).toContainEqual({
    kind: 'oversized-history',
    count: 1,
    examples: ['note.md'],
    folders: [{ folder: '', count: 1 }],
  });
  const snapshot = () =>
    exportLocalBrainForCloud({
      maxFileBytes: MOVE_LIMIT_BYTES,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
      include: { history: true, comments: true, attachments: true, settings: true },
    });

  const exported = await snapshot();
  const resumed = await snapshot();
  expect(resumed.batches).toEqual(exported.batches);
  expect(resumed.seeds).toEqual(exported.seeds);
  const noteRows = (table: string) =>
    exported.batches.flatMap((batch) =>
      batch.table === table ? batch.rows.filter((row) => row.doc_id === noteId) : [],
    );
  const updates = noteRows('doc_updates');
  expect(updates).toEqual([expect.objectContaining({ seq: 1, chunk_count: 1 })]);
  const seed = exported.seeds.find((entry) => entry.documentPath === 'note.md');
  if (seed === undefined) throw new Error('note was not seeded');
  const head = updates[0]?.bytes0;
  if (typeof head !== 'object' || head === null) throw new Error('missing update bytes');
  expect(Buffer.from(head.b64, 'base64').equals(Buffer.from(seed.replicaUpdate))).toBe(true);
  const replica = new Y.Doc();
  const epoch = updates[0]?.epoch;
  if (typeof epoch !== 'string') throw new Error('missing update epoch');
  Y.applyUpdate(replica, encodeEpochCarrier(noteId, epoch));
  Y.applyUpdate(replica, seed.replicaUpdate);
  const source = replica.getText('source');
  expect(source.toString()).toBe('# Note\n');
  const author = Y.createRelativePositionFromTypeIndex(source, 0).item?.client;
  expect(author).toBeGreaterThan(0xffff_ffff);
  expect(author).toBeLessThan(2 ** 48);
  expect(replica.getMap('metadata').size).toBe(0);
  expect(seed.replicaUpdate.byteLength).toBeLessThan(64 * 1024);
  replica.destroy();
  expect(new TextDecoder().decode(seed.baseBytes)).toBe('# Note\n');
  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.receipt.counts).toMatchObject({ docs: 3 });
});

test('a page over the page line moves as a read-only file even when attachments stay on this computer', async () => {
  const long = markdownOfBytes(600 * 1024, 'Long');
  await writeFile(join(folder, 'long.md'), long);
  await startRuntime();
  await stopRuntime();

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: false, settings: true },
  });

  expect(exported.attachments).toEqual([
    {
      relPath: 'long.md',
      absPath: join(folder, 'long.md'),
      size: long.byteLength,
      sha256: createHash('sha256').update(long).digest('hex'),
      contentType: 'text/markdown',
    },
  ]);
  expect(exported.keptAttachments).toEqual(['media/pic.png']);
  expect(exported.seeds.map((seed) => seed.relPath)).not.toContain('long.md');
  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.receipt.counts).toMatchObject({ docs: 3 });
});

test('a page whose saved text is too large to move as a file stays on this computer by name, while a page over the page line still moves as a read-only file', async () => {
  await writeFile(join(folder, 'long.md'), markdownOfBytes(600 * 1024, 'Long'));
  const brainId = (await startRuntime()).project.projectId;
  await stopRuntime();
  await appendToNote(brainId, 'x'.repeat(CLOUD_INTAKE_MAX_ASSET_BYTES + 1));

  const inventory = await inventoryLocalBrainForCloud({
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    maxFileBytes: MOVE_LIMIT_BYTES,
  });
  expect(inventory.staysLocal).toContainEqual(
    expect.objectContaining({ kind: 'too-large-file', examples: ['media/huge.zip', 'note.md'] }),
  );
  const exported = await exportLocalBrainForCloud({
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: true, attachments: false, settings: true },
    maxFileBytes: MOVE_LIMIT_BYTES,
  });

  expect(exported.attachments.map((attachment) => attachment.relPath)).toEqual(['long.md']);
  expect(exported.localOnlyAttachments).toEqual(['media/huge.zip', 'note.md']);
  expect(exported.seeds.map((seed) => seed.relPath)).not.toContain('note.md');
});

const LOGO_MARKER = 'stored-logo-payload';
const LOGO_BYTES = Buffer.alloc(600 * 1024, LOGO_MARKER);

async function recordSkill(
  active: LocalBrainRuntime,
  name: string,
  path: string,
  logo = 'private-assets/logo.png',
) {
  const recorded = await active.storage.historyStore.recordArtifactVersion({
    subjectKey: `skill-baseline:${path}`,
    path,
    createdBy: OWNER,
    files: [
      { path: 'SKILL.md', bytes: Buffer.from('# Read\n') },
      { path: logo, bytes: LOGO_BYTES },
    ],
  });
  if (!recorded.ok) throw new Error('baseline was not recorded');
  await active.storage.skillImports.change(
    (current) => ({
      ...current,
      [name]: {
        source: 'acme/skills',
        skill: name,
        contentHash: 'c'.repeat(64),
        importedAt: '2026-11-01T00:00:00.000Z',
        importedBy: OWNER,
        baselineRef: recorded.version,
      },
    }),
    undefined,
  );
  expect(
    (await active.project.db.query('SELECT capture_id FROM skill_baseline_chunks')).rows,
  ).not.toHaveLength(0);
  return recorded.version;
}

test.each([
  { kind: 'link', from: '.claude/skills/pdf', rule: '.claude/', action: 'omits' },
  { kind: 'link', from: '.agents/skills/pdf', rule: '.claude/', action: 'keeps' },
  { kind: 'copy', from: '.claude/skills/pdf', rule: '.claude/', action: 'omits' },
  { kind: 'copy', from: '.agents/skills/pdf', rule: '.claude/', action: 'keeps' },
  {
    kind: 'copy',
    from: '.agents/skills/pdf',
    rule: '.claude/skills/pdf/private-assets/',
    action: 'omits',
  },
  {
    kind: 'link',
    from: '.claude/skills/pdf',
    rule: '.agents/skills/pdf/private-assets/logo.png',
    action: 'omits',
  },
  {
    kind: 'link',
    from: '.claude/skills/pdf',
    rule: '.claude/skills/pdf/private-assets/',
    action: 'omits',
  },
  { kind: 'link', from: '.claude/skills/pdf', rule: 'drafts/', action: 'keeps' },
  { kind: 'link', from: '.agents/skills/pdf-before-rename', rule: 'drafts/', action: 'keeps' },
  { kind: 'damaged archive', from: '.agents/skills/pdf', rule: '.claude/', action: 'omits' },
  {
    kind: 'file name the move leaves out',
    from: '.agents/skills/pdf',
    rule: '.claude/',
    action: 'omits',
  },
])(
  'the exported skill $action its version recorded in $from with a $kind and rule $rule',
  async ({ kind, from, rule, action }) => {
    const original = '.claude/skills/pdf';
    const current = '.agents/skills/pdf';
    const manifest = '---\nname: pdf\ndescription: Reads PDFs.\n---\n# PDF\n';
    await mkdir(join(folder, current), { recursive: true });
    await writeFile(join(folder, current, 'SKILL.md'), manifest);
    await mkdir(join(folder, '.claude/skills'), { recursive: true });
    if (kind === 'link') await symlink('../../.agents/skills/pdf', join(folder, original));
    else {
      await mkdir(join(folder, original, 'private-assets'), { recursive: true });
      await writeFile(join(folder, original, 'private-assets/logo.png'), LOGO_BYTES);
      await writeFile(join(folder, original, 'SKILL.md'), `${manifest}Edited.\n`);
    }
    const active = await startRuntime();
    const version = await recordSkill(
      active,
      'pdf',
      from,
      kind === 'file name the move leaves out' ? 'private-assets/lo\u0007go.png' : undefined,
    );
    if (kind === 'damaged archive')
      await active.project.db.query(
        'UPDATE skill_baseline_chunks SET bytes = zeroblob(length(bytes))',
      );
    await stopRuntime();
    await writeFile(join(folder, '.gitignore'), `${rule}\n`);
    const warn = vi.spyOn(getLogger('local-brain'), 'warn');
    onTestFinished(() => warn.mockRestore());
    const exported = await exportLocalBrainForCloud({
      maxFileBytes: MOVE_LIMIT_BYTES,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
      include: { history: false, comments: false, attachments: false, settings: false },
    });
    const scratch = await applyIntoScratch(exported.manifest, exported.batches);
    const copies = kind === 'copy' && rule !== '.claude/' ? [current, original] : [current];
    if (kind === 'damaged archive')
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ folders: [current], err: expect.any(Error) }),
        expect.any(String),
      );
    expect(
      exported.seeds.map((seed) => seed.relPath).filter((path) => path.endsWith('/SKILL.md')),
    ).toEqual(copies.map((path) => `${path}/SKILL.md`));
    expect(scratch.skills).toMatchObject([{ name: 'pdf', entry: { source: 'acme/skills' } }]);
    const keep = action === 'keeps';
    const values = exported.batches.flatMap(({ rows }) => rows.flatMap(Object.values));
    expect(
      values.some((value) => {
        const bytes = decodeImportValue(value);
        return Buffer.isBuffer(bytes) && bytes.includes(LOGO_MARKER);
      }),
    ).toBe(keep);
    if (keep) {
      expect(scratch.skills[0]?.entry).toHaveProperty('baselineRef', version);
      expect(exported.manifest.counts.skill_baselines).toBe(1);
      expect(exported.manifest.counts.skill_baseline_chunks).toBeGreaterThan(0);
    } else {
      expect(scratch.skills[0]?.entry).not.toHaveProperty('baselineRef');
      expect(exported.batches.map(({ table }) => table)).not.toContain('skill_baselines');
      expect(exported.batches.map(({ table }) => table)).not.toContain('skill_baseline_chunks');
    }
  },
);

test('a rule excluding a skill keeps its folder names, import and stored files local', async () => {
  const path = '.claude/skills/private-skill';
  await mkdir(join(folder, path, 'private-assets'), { recursive: true });
  await writeFile(
    join(folder, path, 'SKILL.md'),
    '---\nname: private-skill\ndescription: Read.\n---\n# Read\n',
  );
  await writeFile(join(folder, path, 'private-assets/logo.png'), PNG);
  const deleted = '.claude/skills/private-deleted';
  await mkdir(join(folder, deleted));
  await writeFile(join(folder, deleted, 'SKILL.md'), '# Removed\n');
  await writeFile(join(folder, '.gitignore'), '.claude/skills/private-legacy/\n');
  const active = await startRuntime();
  const legacy = {
    source: 'acme/skills',
    contentHash: 'd'.repeat(64),
    importedAt: '2026-11-01T00:00:00.000Z',
  };
  const lockDir = join(brainStateRoot(folder), '.openknowledge');
  await mkdir(lockDir, { recursive: true });
  await writeFile(
    join(lockDir, 'skills-lock.json'),
    JSON.stringify({ schema: 1, skills: { 'private-legacy': legacy } }),
  );
  expect(await carryOverSkillsLock(folder, active.storage.skillImports)).toBe(1);
  await recordSkill(active, 'private-skill', path);
  await recordSkill(active, 'private-deleted', deleted);
  await rm(join(folder, deleted), { recursive: true });
  await active.files.reconcile();
  await stopRuntime();
  await writeFile(join(folder, '.gitignore'), '.claude/skills/priv*/\n');
  const options = {
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
  };
  const inventory = await inventoryLocalBrainForCloud(options);
  expect(inventory.staysLocal).toContainEqual(
    expect.objectContaining({
      kind: 'ignored-document',
      examples: [`${path}/SKILL.md`],
    }),
  );
  const exported = await exportLocalBrainForCloud({
    ...options,
    include: { history: true, comments: true, attachments: true, settings: true },
  });
  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.skills).toEqual([]);
  expect(exported.batches.map(({ table }) => table)).not.toContain('skill_baselines');
  expect(exported.batches.map(({ table }) => table)).not.toContain('skill_baseline_chunks');
  expect(JSON.stringify(exported.batches)).not.toMatch(/private-skill|private-assets/);
  expect(exported.attachments.map(({ relPath }) => relPath)).toEqual(['media/pic.png']);
});

test.each(['.claude/', '.claude/skills/private-*'])(
  'a skill link cannot bring back a name ignored by %s',
  async (rule) => {
    await mkdir(join(folder, '.claude/skills'), { recursive: true });
    await symlink('../../guides', join(folder, '.claude/skills/private-link'));
    await symlink('../../media', join(folder, '.claude/skills/other'));
    const active = await startRuntime();
    await expect
      .poll(
        async () =>
          (await active.project.db.query('SELECT name FROM symlinks WHERE deleted_at IS NULL'))
            .rows,
      )
      .toHaveLength(2);
    await stopRuntime();
    await writeFile(join(folder, '.gitignore'), `${rule}\n`);
    const exported = await exportLocalBrainForCloud({
      maxFileBytes: MOVE_LIMIT_BYTES,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
      include: { history: true, comments: true, attachments: true, settings: true },
    });
    const scratch = await applyIntoScratch(exported.manifest, exported.batches);
    expect(scratch.links).toEqual(
      rule === '.claude/' ? [] : [{ name: 'other', target: '../../media' }],
    );
    expect(JSON.stringify(exported.batches)).not.toMatch(/private-link|\.\.\/\.\.\/guides/);
    if (rule === '.claude/') expect(JSON.stringify(exported.batches)).not.toContain('.claude');
    else {
      const link = exported.batches.find((batch) => batch.table === 'symlinks')?.rows[0];
      expect(exported.batches.flatMap((batch) => batch.rows)).toContainEqual(
        expect.objectContaining({ parent_folder_key: link?.parent_folder_id, child_count: 1 }),
      );
    }
  },
);

test('a move with history keeps both skill records, only the allowed version and the links already on disk', async () => {
  for (const name of ['pdf', 'slides']) {
    const dir = join(folder, '.agents/skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Read.\n---\n# Read\n`);
  }
  await writeFile(join(folder, '.gitignore'), '.agents/skills/slides/private-assets/\n');
  await mkdir(join(folder, '.claude'));
  await symlink('../.agents/skills', join(folder, '.claude/skills'));
  await symlink('guides', join(folder, 'setup-guides'));
  const active = await startRuntime();
  await expect
    .poll(
      async () =>
        (
          await active.project.db.query<{ name: string }>(
            'SELECT name FROM symlinks WHERE deleted_at IS NULL ORDER BY name',
          )
        ).rows.map((row) => row.name),
      { timeout: 20_000 },
    )
    .toEqual(['setup-guides', 'skills']);
  const version = await recordSkill(active, 'pdf', '.agents/skills/pdf');
  await recordSkill(active, 'slides', '.agents/skills/slides');
  await stopRuntime();
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: active.project.projectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: false, attachments: false, settings: false },
  });

  expect(exported.links).toEqual([
    { relPath: '.claude/skills', target: '../.agents/skills' },
    { relPath: 'setup-guides', target: 'guides' },
  ]);
  expect(exported.manifest.counts).toMatchObject({
    symlinks: 2,
    skill_imports: 2,
    skill_baselines: 1,
  });
  for (const table of ['skill_baselines', 'skill_baseline_chunks']) {
    const rows = exported.batches.filter((batch) => batch.table === table).flatMap((b) => b.rows);
    expect(new Set(rows.map((row) => row.capture_id))).toEqual(
      new Set([decodeArtifactVersionId(version)]),
    );
  }
  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.links).toEqual([
    { name: 'setup-guides', target: 'guides' },
    { name: 'skills', target: '../.agents/skills' },
  ]);
  expect(scratch.skills).toEqual([
    {
      name: 'pdf',
      entry: expect.objectContaining({ baselineRef: version, importedBy: OWNER_SUBJECT }),
    },
    { name: 'slides', entry: expect.objectContaining({ source: 'acme/skills' }) },
  ]);
  expect(scratch.skills[1]?.entry).not.toHaveProperty('baselineRef');

  const daemonState = join(base, 'daemon-state');
  const seeded = await seedImportedBinding({
    stateDir: daemonState,
    workspaceId: 'ws-cloud',
    folder,
    attemptId: 'attempt-1',
    documents: [],
    assets: [],
    links: exported.links,
  });
  expect(seeded.links).toEqual({
    seeded: ['.claude/skills', 'setup-guides'],
    changedSinceSnapshot: [],
    skipped: [],
    held: [],
  });
  const custody = CustodyStore.open(join(daemonState, 'custody.db'));
  try {
    expect(
      custody.symlinks
        .list('ws-cloud')
        .map(({ relPath, target, diskForm }) => ({ relPath, target, diskForm })),
    ).toEqual([
      { relPath: '.claude/skills', target: '../.agents/skills', diskForm: 'symlink' },
      { relPath: 'setup-guides', target: 'guides', diskForm: 'symlink' },
    ]);
  } finally {
    custody.close();
  }
});

test('a skill imported from a private git repository moves to Cloud with its record naming the repository address alone', async () => {
  await mkdir(join(folder, '.agents/skills/pdf'), { recursive: true });
  await writeFile(
    join(folder, '.agents/skills/pdf/SKILL.md'),
    '---\nname: pdf\ndescription: Reads PDFs.\n---\n\n# PDF\n',
  );
  const secret = 'synthetic-secret';
  const active = await startRuntime();
  await active.storage.skillImports.change(
    () => ({
      pdf: {
        source: `https://fixture:${secret}@git.example.com/acme/skills.git`,
        skill: 'pdf',
        contentHash: 'c'.repeat(64),
        importedAt: '2026-11-01T00:00:00.000Z',
        importedBy: OWNER,
      },
    }),
    undefined,
  );
  await stopRuntime();
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: active.project.projectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: false, comments: false, attachments: false, settings: false },
  });

  const scratch = await applyIntoScratch(exported.manifest, exported.batches);
  expect(scratch.skills).toEqual([
    {
      name: 'pdf',
      entry: expect.objectContaining({
        source: 'https://git.example.com/acme/skills.git',
        importedBy: OWNER_SUBJECT,
      }),
    },
  ]);
  expect(JSON.stringify(exported.batches)).not.toContain(secret);
});

async function appendSummarizedUpdates(
  brainId: string,
  relPath: string,
  summaries: Readonly<Record<string, string>>,
): Promise<void> {
  const db = openNodeSqliteDb(join(stateRoot, 'brains', brainId, 'project.sqlite'), {
    fileMustExist: true,
  });
  const empty = new Y.Doc();
  try {
    const docId = (await documentIdsByName(db)).get(relPath);
    const epoch = (
      await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
        docId,
      ])
    ).rows[0]?.current_epoch;
    if (docId === undefined || epoch === undefined) throw new Error(`${relPath} was not imported`);
    const bytes = Y.encodeStateAsUpdate(empty);
    await db.transaction((tx) => {
      for (const [session, summary] of Object.entries(summaries))
        insertUpdateFixture(tx, {
          docId,
          epoch,
          seq: readLogHead(tx, parseDocId(docId), epoch) + 1,
          bytes,
          principal: OWNER,
          session,
          brainId,
          actorTimestamp: 1_700_000_000_000,
          summary,
        });
    });
  } finally {
    empty.destroy();
    db.close();
  }
}

function encodedUpdates(batches: readonly BrainImportBatch[]) {
  return batches.flatMap((batch) => {
    const encoded = ImportBatchCodec.encode(batch);
    return encoded.kind === 'document_update' ? encoded.records : [];
  });
}

test.each([true, false])(
  'a move reports oversized update metadata and exports a usable snapshot (history %s)',
  async (history) => {
    const active = await startRuntime();
    const brainId = active.project.projectId;
    const lineage = active.storage.docRegistry.lookupForLoad(storedDocumentPath('guides/setup.md'));
    if (!lineage) throw new Error('missing setup page');
    const original = new Y.Doc();
    onTestFinished(() => original.destroy());
    await active.project.db.transaction((tx) => {
      replayDocStateInTransaction(tx, original, lineage.id, lineage.epoch);
    });
    const originalState = Y.decodeStateVector(Y.encodeStateVector(original));
    expect(originalState.size).toBeGreaterThan(0);
    await stopRuntime();
    const limit = 'é'.repeat(32 * 1024);
    await appendSummarizedUpdates(brainId, 'note.md', { [`${limit}x`]: 'session too large' });
    await appendSummarizedUpdates(brainId, 'guides/setup.md', {
      setup: `${limit}x`,
      latest: 'fits',
    });
    await appendSummarizedUpdates(brainId, 'data.json', { [limit]: limit });
    const options = {
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [OWNER],
      maxFileBytes: MOVE_LIMIT_BYTES,
    };
    const inventory = await inventoryLocalBrainForCloud(options);
    expect(inventory.staysLocal).toContainEqual(
      expect.objectContaining({
        kind: 'oversized-history',
        count: 2,
        examples: expect.arrayContaining(['note.md', 'guides/setup.md']),
      }),
    );

    const exported = await exportLocalBrainForCloud({
      ...options,
      include: { history, comments: false, attachments: false, settings: false },
    });
    const updates = encodedUpdates(exported.batches);
    expect(inventory.counts.historyEntries).toBe(2);
    expect(updates).toHaveLength(history ? 4 : 3);
    expect(updates).toContainEqual(
      expect.objectContaining({ session: 'local-import', summary: null }),
    );
    const setup = updates.find((row) => row.session === 'latest');
    expect(setup).toMatchObject({ sequence: 1, summary: null });
    expect(updates).toContainEqual(
      expect.objectContaining({ session: limit, summary: history ? limit : null }),
    );
    const scratch = await applyIntoScratch(exported.manifest, exported.batches);
    const snapshot = scratch.updates.find((row) => row.doc_id === setup?.documentId);
    if (!snapshot) throw new Error('missing setup snapshot');
    const restored = new Y.Doc();
    onTestFinished(() => restored.destroy());
    Y.applyUpdate(restored, snapshot.bytes0);
    expect(restored.getText('source').toString()).toBe('# Setup\n');
    expect(Y.decodeStateVector(Y.encodeStateVector(restored))).toEqual(originalState);
  },
);

test('the move measures history summaries after removing credentials', async () => {
  const brainId = (await startRuntime()).project.projectId;
  await stopRuntime();
  await appendSummarizedUpdates(brainId, 'note.md', {
    expanded: `https://u:p@example.com/${'é'.repeat(12000)}`,
  });
  await appendSummarizedUpdates(brainId, 'guides/setup.md', {
    reduced: `https://u:${'x'.repeat(65536)}@example.com/path`,
  });
  const options = {
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    maxFileBytes: MOVE_LIMIT_BYTES,
  };
  const inventory = await inventoryLocalBrainForCloud(options);
  expect(inventory.staysLocal).toContainEqual(
    expect.objectContaining({ kind: 'oversized-history', count: 1, examples: ['note.md'] }),
  );
  const exported = await exportLocalBrainForCloud({
    ...options,
    include: { history: true, comments: false, attachments: false, settings: false },
  });
  const updates = encodedUpdates(exported.batches);
  expect(updates).toContainEqual(expect.objectContaining({ session: 'expanded', summary: null }));
  expect(updates).toContainEqual(
    expect.objectContaining({ session: 'reduced', summary: 'https://example.com/path' }),
  );
});

test('a brain moved to Cloud with its history names a private git repository by its address alone in version summaries', async () => {
  await mkdir(join(folder, '.agents/skills/pdf'), { recursive: true });
  await writeFile(
    join(folder, '.agents/skills/pdf/SKILL.md'),
    '---\nname: pdf\ndescription: Reads PDFs.\n---\n\n# PDF\n',
  );
  const secret = 'synthetic-secret';
  const brainId = (await startRuntime()).project.projectId;
  await stopRuntime();
  const unchanged = 'Tightened the steps for https://git.example.com/acme/skills.git';
  await appendSummarizedUpdates(brainId, '.agents/skills/pdf/SKILL.md', {
    'skill-reimport': `skill-reimport: https://fixture:${secret}@git.example.com/acme/skills.git -> .agents/skills/pdf`,
    'skill-import': `skill-import: https://fixture:${secret}@git.example.com/acme/skills.git -> .agents/skills/pdf/SKILL.md`,
    'agent-edit': unchanged,
  });
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: brainId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: true, comments: false, attachments: false, settings: false },
  });

  const summaries = Object.fromEntries(
    exported.batches
      .filter((batch) => batch.table === 'doc_updates')
      .flatMap((batch) => batch.rows)
      .filter((row) =>
        ['skill-reimport', 'skill-import', 'agent-edit'].includes(String(row.session)),
      )
      .map((row) => [row.session, row.summary]),
  );
  expect(summaries).toEqual({
    'skill-reimport':
      'skill-reimport: https://git.example.com/acme/skills.git -> .agents/skills/pdf',
    'skill-import':
      'skill-import: https://git.example.com/acme/skills.git -> .agents/skills/pdf/SKILL.md',
    'agent-edit': unchanged,
  });
  expect(JSON.stringify(exported.batches)).not.toContain(secret);
  await applyIntoScratch(exported.manifest, exported.batches);
});

test('a brain moved to Cloud without its history names a private git repository by its address alone in the summaries of the pages it created', async () => {
  await mkdir(join(folder, '.agents/skills/pdf'), { recursive: true });
  await writeFile(
    join(folder, '.agents/skills/pdf/SKILL.md'),
    '---\nname: pdf\ndescription: Reads PDFs.\n---\n\n# PDF\n',
  );
  const secret = 'synthetic-secret';
  const unchanged = 'Tightened the steps for https://git.example.com/acme/skills.git';
  const active = await startRuntime();
  const created = {
    'skill-reimport': {
      path: '.agents/skills/pdf/reference.md',
      summary: `skill-reimport: https://fixture:${secret}@git.example.com/acme/skills.git -> .agents/skills/pdf`,
    },
    'agent-edit': { path: 'guides/steps.md', summary: unchanged },
  };
  for (const [session, { path, summary }] of Object.entries(created))
    expect(
      await active.storage.docRegistry.create(storedDocumentPath(path), {
        actor: OWNER,
        session,
        summary,
      }),
    ).toMatchObject({ ok: true });
  await active.files.reconcile();
  await stopRuntime();
  await markBrainConverting(folder, {
    stateRoot,
    localBrainId: active.project.projectId,
    projectUrl: 'https://openknowledge.ai/p/acme/handbook',
    cloudProjectId: 'cloud-1',
    attemptId: 'attempt-1',
  });

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: false, comments: false, attachments: false, settings: false },
  });

  const summaries = Object.fromEntries(
    exported.batches
      .filter((batch) => batch.table === 'catalog_events')
      .flatMap((batch) => batch.rows)
      .filter((row) => row.op === 'create' && String(row.session) in created)
      .map((row) => [row.session, row.summary]),
  );
  expect(summaries).toEqual({
    'skill-reimport':
      'skill-reimport: https://git.example.com/acme/skills.git -> .agents/skills/pdf',
    'agent-edit': unchanged,
  });
  expect(JSON.stringify(exported.batches)).not.toContain(secret);
  await applyIntoScratch(exported.manifest, exported.batches);
});

test('files are left out of the exported folder child count, since Cloud adds moved files when the import seals', async () => {
  await writeFile(join(folder, 'media/page.md'), '# Page\n');
  await startRuntime();
  await stopRuntime();

  const exported = await exportLocalBrainForCloud({
    maxFileBytes: MOVE_LIMIT_BYTES,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { history: false, comments: false, attachments: true, settings: false },
  });

  const rows = (table: string) =>
    exported.batches.filter((batch) => batch.table === table).flatMap((batch) => batch.rows);
  const media = rows('folders').find((row) => row.name === 'media');
  expect(exported.localOnlyAttachments).toEqual(['media/huge.zip']);
  expect(
    rows('directory_revisions').find((row) => row.parent_folder_key === media?.folder_id)
      ?.child_count,
  ).toBe(1);
});
