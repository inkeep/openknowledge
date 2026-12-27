import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { brainLocatorFileName } from '@inkeep/openknowledge-core/constants/product';
import { carriedHoldDetail } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  LOCAL_HOST_SANDBOX_MARKER,
  OK_TEST_STATE_ROOT_ENV,
} from '@inkeep/openknowledge-core/server';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import * as daemon from '@inkeep/openknowledge-daemon';
import * as local from '@inkeep/openknowledge-local-brain';
import * as named from '@inkeep/openknowledge-node-sqlite-host/cloud-conversion';
import * as receipt from '@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt';
import {
  type BrainImportBatch,
  currentMigrationTag,
} from '@inkeep/openknowledge-sqlite-storage/brain-import/format';
import * as records from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import { resolveInstalledNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/installed-native-binding.test-helper';
import * as binding from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { z } from 'zod';
import { createIgnoreRepository } from '../../../../test-support/ignore-repository.test-helper.ts';
import { classifyConvertError } from '../main/cloud/convert/coordinator.ts';
import { readExportText } from '../shared/convert-files.ts';
import type { ConvertExportSummary, ConvertHostOutgoing } from '../shared/convert-host-protocol.ts';
import { handleConvertHostRequest, setupConvertHost } from './convert-host.ts';

const publication = vi.hoisted((): { refused?: (target: string) => void } => ({}));

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-native-config')>();
  return {
    ...actual,
    publishFile: (...args: Parameters<typeof actual.publishFile>) => {
      try {
        actual.publishFile(...args);
      } catch (error) {
        publication.refused?.(args[1]);
        throw error;
      }
    },
  };
});

async function writeAll<T, U>(values: readonly T[], write: (value: T) => Promise<U>) {
  const results: U[] = [];
  for (const value of values) results.push(await write(value));
  return results;
}

function namedSource(
  exported: named.NamedCloudExport<BrainImportBatch, named.NamedCloudAttachment>,
): typeof named.exportNamedBrainForCloud {
  return async (_, writer) => ({
    ...exported,
    batches: await writeAll(exported.batches, writer.writeBatch),
    attachments: await writeAll(exported.attachments, writer.writeAttachment),
  });
}

function folderSource(
  exported: local.CloudConversionExport,
): typeof local.exportLocalBrainForCloud {
  return async (_, writer) => ({
    ...exported,
    batches: await writeAll(exported.batches, writer.writeBatch),
    seeds: await writeAll(exported.seeds, async (seed) => ({
      ...seed,
      replicaUpdate: await writer.writeBytes(seed.replicaUpdate),
      baseBytes: await writer.writeBytes(seed.baseBytes),
    })),
  });
}

const made: string[] = [];
const move = { attemptId: 'attempt-1', cloudProjectId: 'cloud-1' };
const destination = { ...move, projectUrl: 'https://openknowledge.ai/brains/cloud-1' };

async function movedFolder(root: string, folder: string) {
  const stateRoot = join(root, 'local');
  const brain = await local.openLocalBrain({ projectDir: folder, folder, stateRoot });
  brain.close();
  const owner = { ...destination, stateRoot, localBrainId: brain.projectId };
  await local.markBrainConverting(folder, owner);
  await local.markBrainConverted(folder, owner);
  return owner;
}

afterEach(async () => {
  for (const directory of made.splice(0)) await rm(directory, { recursive: true, force: true });
});

test('inventory names the nested repository it cannot read', async ({ onTestFinished }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-')));
  made.push(root);
  onTestFinished(() => void vi.unstubAllEnvs());
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  vi.stubEnv(OK_TEST_STATE_ROOT_ENV, join(root, 'local'));
  const folder = join(root, 'brain');
  const repo = join(folder, 'docs/notes');
  createIgnoreRepository(repo);
  (await local.openLocalBrain({ projectDir: folder, folder })).close();
  await writeFile(join(repo, '.git/config'), '[core]\nexcludesFile = .git/info\n');
  await writeFile(join(repo, 'draft.md'), '# Draft');
  const project = { kind: 'folder', projectDir: folder, contentDir: folder, name: 'brain' };
  const request = { kind: 'inventory', project, maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize };
  const response = Promise.withResolvers<ConvertHostOutgoing>();
  setupConvertHost({
    parentPort: {
      on: (_, handle) =>
        handle({ data: { type: 'request', id: 'preview', request, nativeBindingRoot: null } }),
      postMessage: response.resolve,
    },
    nativeBindingRoot: undefined,
    exit: () => {},
    loadModules: async () => ({ local, daemon, receipt, records, binding, named }),
  });
  await expect(response.promise).resolves.toMatchObject({
    ok: false,
    error: { name: 'NestedGitIgnoreError', gitFolder: 'docs/notes' },
  });
});

test('the utility posts page progress and reports SQLite disk exhaustion on the same request', async () => {
  const messages: ConvertHostOutgoing[] = [];
  const finished = Promise.withResolvers<void>();
  setupConvertHost({
    parentPort: {
      on(_event, handle) {
        handle({
          data: {
            type: 'request',
            id: 'move',
            nativeBindingRoot: null,
            request: {
              kind: 'export',
              ...move,
              localBrainId: 'notes',
              project: { kind: 'app-only', projectDir: '/notes', contentDir: null, name: 'notes' },
              ownerLocalIds: [],
              include: { history: true, comments: true, attachments: false, settings: true },
              outDir: '/unused',
              maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
            },
          },
        });
      },
      postMessage(message) {
        messages.push(message);
        if (message.type === 'response') finished.resolve();
      },
    },
    nativeBindingRoot: undefined,
    exit: () => {},
    loadModules: async () => ({
      local,
      daemon,
      receipt,
      records,
      binding,
      named: {
        ...named,
        async exportNamedBrainForCloud(_, writer) {
          writer.onProgress?.(1, 2);
          throw Object.assign(new Error('database or disk is full'), {
            code: 'ERR_SQLITE_ERROR',
            errcode: 13,
          });
        },
      },
    }),
  });
  await finished.promise;
  expect(messages).toMatchObject([
    { type: 'progress', id: 'move', done: 1, total: 2 },
    { type: 'response', id: 'move', ok: false, error: { code: 'SQLITE_FULL' } },
  ]);
});

test('an app-only export writes each page that moves as a read-only file into the export folder and lists it for upload', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'ok-convert-host-'));
  made.push(outDir);
  const bytes = new TextEncoder().encode('# Big\n');
  const exported: named.NamedCloudExport<BrainImportBatch, named.NamedCloudAttachment> = {
    localBrainId: 'local-project',
    documentStorage: 0,
    manifest: {
      formatVersion: 1,
      migrationTag: currentMigrationTag().tag,
      migrationCount: currentMigrationTag().count,
      ownerLocalIds: [],
      counts: {},
      batches: 0,
    },
    batches: [],
    attachments: [
      { relPath: 'notes/big.md', bytes, sha256: 'e'.repeat(64), contentType: 'text/markdown' },
    ],
    settings: {},
  };

  const summary = await handleConvertHostRequest(
    {
      modules: {
        local,
        daemon,
        receipt,
        records,
        binding,
        named: { ...named, exportNamedBrainForCloud: namedSource(exported) },
      },
      nativeBindingRoot: undefined,
    },
    {
      kind: 'export',
      ...move,
      localBrainId: exported.localBrainId,
      project: {
        kind: 'app-only',
        projectDir: join(outDir, 'notes'),
        contentDir: null,
        name: 'notes',
      },
      ownerLocalIds: [],
      include: { history: true, comments: true, attachments: false, settings: true },
      outDir,
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    },
  );

  const absPath = join(outDir, 'attachments', '000000');
  expect(summary).toMatchObject({
    attachments: [
      {
        relPath: 'notes/big.md',
        absPath,
        size: bytes.byteLength,
        sha256: 'e'.repeat(64),
        contentType: 'text/markdown',
      },
    ],
    seedFile: null,
  });
  expect(new Uint8Array(await readFile(absPath))).toEqual(bytes);
});

const LOCAL_OWNER = 'local-11111111-1111-4111-8111-111111111111';
const FOLDER_ID = '11111111-1111-4111-8111-111111111111';

test('an export writes its batches as import records to files numbered from 1, in the order they are sent, and the expected receipt reads them back as the brain’s own rows', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'ok-convert-host-'));
  made.push(outDir);
  const batches: BrainImportBatch[] = [
    {
      formatVersion: 1,
      table: 'principals',
      rows: [
        {
          principal_id: LOCAL_OWNER,
          display_name: 'Me',
          display_email: 'me@example.com',
          source: 'git-config',
          created_at: 1,
        },
      ],
    },
    {
      formatVersion: 1,
      table: 'folders',
      rows: [
        {
          folder_id: FOLDER_ID,
          brain_id: 'local-brain',
          parent_folder_id: null,
          name: 'Imported',
          name_fold: 'imported',
          sort_key: { b64: 'AQI=' },
          sort_unicode_key: null,
          sort_upper_rank: 3,
          sort_lower_rank: null,
          content_modified_at: 1_796_117_400_000,
          deleted_at: null,
          restorable_until: null,
          created_at: 1_796_117_400_000,
          updated_at: 1_796_117_460_000,
        },
      ],
    },
  ];
  const migration = currentMigrationTag();
  const manifest = {
    formatVersion: 1 as const,
    migrationTag: migration.tag,
    migrationCount: migration.count,
    ownerLocalIds: [LOCAL_OWNER],
    counts: { principals: 1, folders: 1 },
    batches: batches.length,
  };
  const exported: named.NamedCloudExport<BrainImportBatch, named.NamedCloudAttachment> = {
    localBrainId: 'local-project',
    documentStorage: 0,
    manifest,
    batches,
    attachments: [],
    settings: {},
  };
  const context = {
    modules: {
      local,
      daemon,
      receipt,
      records,
      binding,
      named: { ...named, exportNamedBrainForCloud: namedSource(exported) },
    },
    nativeBindingRoot: undefined,
  };

  const result = await handleConvertHostRequest(context, {
    kind: 'export',
    ...move,
    localBrainId: exported.localBrainId,
    project: {
      kind: 'app-only',
      projectDir: join(outDir, 'notes'),
      contentDir: null,
      name: 'notes',
    },
    ownerLocalIds: [LOCAL_OWNER],
    include: { history: true, comments: true, attachments: false, settings: true },
    outDir,
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  });

  const summary = z
    .object({
      manifestFile: z.string(),
      batchFiles: z.array(z.string()),
    })
    .parse(result);
  expect(summary.batchFiles).toEqual([
    join(outDir, 'batch-000001.json.zst'),
    join(outDir, 'batch-000002.json.zst'),
  ]);
  expect(JSON.parse(await readFile(summary.manifestFile, 'utf8'))).toEqual({
    formatVersion: 4,
    migrationTag: migration.tag,
    migrationCount: migration.count,
    ownerLocalIds: [LOCAL_OWNER],
    counts: { principal: 1, folder: 1 },
    batches: 2,
  });
  expect(
    await Promise.all(
      summary.batchFiles.map(async (file) => JSON.parse(await readExportText(file))),
    ),
  ).toEqual([
    { kind: 'principal', records: [{ id: LOCAL_OWNER, displayName: 'Me' }] },
    {
      kind: 'folder',
      records: [
        {
          id: FOLDER_ID,
          parentFolderId: null,
          name: 'Imported',
          nameFold: 'imported',
          sortKey: 'AQI=',
          sortUnicodeKey: null,
          sortUpperRank: 3,
          sortLowerRank: null,
          contentModifiedAt: '2026-12-01T09:30:00.000Z',
          createdAt: '2026-12-01T09:30:00.000Z',
          updatedAt: '2026-12-01T09:31:00.000Z',
        },
      ],
    },
  ]);

  const ownerSubject = 'CloudOwner000000000000000000AbCd';
  expect(
    await handleConvertHostRequest(context, {
      kind: 'expected-receipt',
      manifestFile: summary.manifestFile,
      batchFiles: summary.batchFiles,
      ownerSubject,
    }),
  ).toEqual(await receipt.computeExpectedImportReceipt(manifest, batches, { ownerSubject }));
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('a folder export reports the bytes its pages take and the bytes of its attachments, counting two attachments with the same content once, and leaves them out of the manifest it sends', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-sizes-')));
  made.push(root);
  const folder = join(root, 'handbook');
  const stateRoot = join(root, 'state');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(join(folder, 'media'));
  await mkdir(stateRoot);
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'guide.md'), '# Guide\n\nRead me.\n');
  await writeFile(join(folder, 'media/first.png'), PNG);
  await writeFile(join(folder, 'media/copy.png'), PNG);
  const runtime = await local.openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  await runtime.close();
  await local.markBrainConverting(folder, {
    stateRoot,
    localBrainId: runtime.project.projectId,
    ...destination,
  });

  const progress: number[][] = [];
  const result = await handleConvertHostRequest(
    {
      onProgress: (done, total) => progress.push([done, total]),
      modules: { local, daemon, receipt, records, binding, named },
      nativeBindingRoot: undefined,
      stateRoot,
    },
    {
      kind: 'export',
      ...move,
      localBrainId: runtime.project.projectId,
      project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
      ownerLocalIds: [],
      include: { history: true, comments: true, attachments: true, settings: true },
      outDir: join(root, 'out'),
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    },
  );

  const summary = z
    .object({
      manifestFile: z.string(),
      attachments: z.array(z.object({ relPath: z.string(), size: z.number() })),
      storageBytes: z.object({ documentStorage: z.number(), assetStorage: z.number() }),
    })
    .parse(result);
  expect(progress).toEqual([
    [1, 2],
    [2, 2],
  ]);
  expect(summary.attachments).toEqual([
    { relPath: 'media/copy.png', size: 70 },
    { relPath: 'media/first.png', size: 70 },
  ]);
  expect(summary.storageBytes).toEqual({ documentStorage: 25, assetStorage: 70 });
  expect(Object.keys(JSON.parse(await readFile(summary.manifestFile, 'utf8')))).toEqual([
    'formatVersion',
    'migrationTag',
    'migrationCount',
    'ownerLocalIds',
    'counts',
    'batches',
  ]);
});

const variedBytes = (label: string, bytes: number) =>
  createHash('shake256', { outputLength: bytes }).update(label).digest();

async function diskBytes(directory: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true }))
    if (entry.isFile())
      bytes += Math.ceil((await stat(join(entry.parentPath, entry.name))).size / 4096) * 4096;
  return bytes;
}

test.each([true, false])(
  'the space a folder move asks for covers its upload and the folder it connects without doubling the larger one, with history %s',
  async (history) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-space-')));
    made.push(root);
    const folder = join(root, 'handbook');
    const stateRoot = join(root, 'state');
    const outDir = join(root, 'out');
    const syncDir = join(root, 'sync');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await mkdir(stateRoot);
    const pages = [
      variedBytes('base64', 150 * 1024).toString('base64'),
      variedBytes('hex', 60 * 1024).toString('hex'),
      ...Array.from({ length: 12 }, (_, index) =>
        `# Plan ${index}\n\n${'The same sentence again. '.repeat(40)}\n\n`.repeat(100),
      ),
      ...Array.from({ length: 40 }, (_, index) => `# Page ${index}\n`),
    ];
    for (const [index, page] of pages.entries())
      await writeFile(join(folder, `page-${index}.md`), page);
    const runtime = await local.openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    await runtime.close();
    const context = {
      modules: { local, daemon, receipt, records, binding, named },
      nativeBindingRoot: undefined,
      stateRoot,
    };
    const project = {
      kind: 'folder',
      projectDir: folder,
      contentDir: folder,
      name: 'handbook',
    } as const;
    const maxFileBytes = CLOUD_UPLOAD_LIMITS.maxSize;
    const inventory = z
      .object({
        latestSpaceBytes: z.number(),
        historySpaceBytes: z.number(),
      })
      .parse(
        await handleConvertHostRequest(context, {
          kind: 'inventory',
          project,
          maxFileBytes,
        }),
      );
    const owner = { stateRoot, localBrainId: runtime.project.projectId, ...destination };
    await local.markBrainConverting(folder, owner);
    const exportResult = await handleConvertHostRequest(context, {
      kind: 'export',
      ...move,
      localBrainId: runtime.project.projectId,
      project,
      ownerLocalIds: [],
      include: { history, comments: true, attachments: true, settings: true },
      outDir,
      maxFileBytes,
    });
    const exported = z
      .object({
        seedFile: z.string(),
        batchFiles: z.array(z.string()),
      })
      .parse(exportResult);
    const uploading = await diskBytes(outDir);
    for (const file of exported.batchFiles) await rm(file);
    await local.markBrainConverted(folder, owner);
    const seeded = await handleConvertHostRequest(context, {
      kind: 'seed',
      folder,
      ...owner,
      stateDir: syncDir,
      workspaceId: 'workspace',
      seedFile: exported.seedFile,
      localOnly: [],
      keptAttachments: [],
      assets: [],
    });

    expect(seeded).toMatchObject({ seededDocuments: pages.length });
    const connecting = (await diskBytes(outDir)) + (await diskBytes(syncDir));
    const written = Math.max(uploading, connecting);
    const asked = history ? inventory.historySpaceBytes : inventory.latestSpaceBytes;
    expect(asked).toBeGreaterThan(written);
    expect(asked).toBeLessThan(written * 2);
  },
);

test.each([
  {
    maxFileBytes: 100 * 1024 * 1024,
    folderSyncFiles: [{ relPath: 'media/film.png', size: 21 * 1024 * 1024 }],
    localOnlyAttachments: [],
    assetStorage: 70 + 21 * 1024 * 1024,
  },
  {
    maxFileBytes: 20 * 1024 * 1024,
    folderSyncFiles: [],
    localOnlyAttachments: ['media/film.png'],
    assetStorage: 70,
  },
])(
  'a folder export with a $maxFileBytes byte limit imports a small attachment, and counts a 21 MiB one in the asset storage it checks only when folder sync carries it',
  async ({ maxFileBytes, ...expected }) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-folder-sync-')));
    made.push(root);
    const folder = join(root, 'handbook');
    const stateRoot = join(root, 'state');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await mkdir(join(folder, 'media'));
    await mkdir(stateRoot);
    await writeFile(join(folder, 'note.md'), '# Note\n');
    await writeFile(join(folder, 'media/still.png'), PNG);
    await writeFile(join(folder, 'media/film.png'), PNG);
    await truncate(join(folder, 'media/film.png'), 21 * 1024 * 1024);
    const runtime = await local.openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    await runtime.close();
    await local.markBrainConverting(folder, {
      stateRoot,
      localBrainId: runtime.project.projectId,
      ...destination,
    });

    const summary = (await handleConvertHostRequest(
      {
        modules: { local, daemon, receipt, records, binding, named },
        nativeBindingRoot: undefined,
        stateRoot,
      },
      {
        kind: 'export',
        ...move,
        localBrainId: runtime.project.projectId,
        project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
        ownerLocalIds: [],
        include: { history: true, comments: true, attachments: true, settings: true },
        outDir: join(root, 'out'),
        maxFileBytes,
      },
    )) as ConvertExportSummary;

    expect({
      attachments: summary.attachments.map(({ relPath }) => relPath),
      folderSyncFiles: summary.folderSyncFiles,
      localOnlyAttachments: summary.localOnlyAttachments,
      assetStorage: summary.storageBytes.assetStorage,
    }).toEqual({ attachments: ['media/still.png'], ...expected });
  },
);

test('a folder export carries its links into the seed, which records each one still on disk as already synced', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-links-')));
  made.push(root);
  const folder = join(root, 'handbook');
  await mkdir(join(folder, '.agents/skills'), { recursive: true });
  await mkdir(join(folder, '.claude'));
  await symlink('../.agents/skills', join(folder, '.claude/skills'));
  const exported: local.CloudConversionExport = {
    localProjectId: (await movedFolder(root, folder)).localBrainId,
    documentStorage: 0,
    manifest: {
      formatVersion: 1,
      migrationTag: currentMigrationTag().tag,
      migrationCount: currentMigrationTag().count,
      ownerLocalIds: [],
      counts: {},
      batches: 0,
    },
    batches: [],
    attachments: [],
    folderSyncFiles: [],
    localOnlyAttachments: [],
    keptAttachments: [],
    seeds: [],
    stranded: [],
    links: [
      { relPath: '.claude/skills', target: '../.agents/skills' },
      { relPath: 'notes', target: 'docs' },
    ],
    settings: {},
    waiting: [],
  };
  const context = {
    modules: {
      local: { ...local, exportLocalBrainForCloud: folderSource(exported) },
      daemon,
      receipt,
      records,
      binding,
      named,
    },
    nativeBindingRoot: undefined,
    stateRoot: join(root, 'local'),
  };
  const summary = (await handleConvertHostRequest(context, {
    kind: 'export',
    ...move,
    localBrainId: exported.localProjectId,
    project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
    ownerLocalIds: [],
    include: { history: true, comments: true, attachments: false, settings: true },
    outDir: join(root, 'out'),
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  })) as { seedFile: string };

  const stateDir = join(root, 'state');
  const seeded = await handleConvertHostRequest(context, {
    kind: 'seed',
    localBrainId: exported.localProjectId,
    cloudProjectId: move.cloudProjectId,
    stateDir,
    workspaceId: 'ws-cloud',
    folder,
    attemptId: 'attempt-1',
    seedFile: summary.seedFile,
    localOnly: [],
    keptAttachments: [],
    assets: [],
  });

  expect(seeded).toEqual({
    seededDocuments: 0,
    seededAssets: 0,
    changedDocuments: 0,
    held: [],
    holdsNotCarried: [],
    notConnected: [],
    stranded: [],
  });
  const custody = daemon.CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    expect(
      custody.symlinks.list('ws-cloud').map(({ relPath, target }) => ({ relPath, target })),
    ).toEqual([{ relPath: '.claude/skills', target: '../.agents/skills' }]);
  } finally {
    custody.close();
  }
});

describe.skipIf(process.platform !== 'win32')('the brain’s files held open on Windows', () => {
  async function brainToMove() {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-held-')));
    made.push(root);
    const folder = join(root, 'source');
    const stateRoot = join(root, 'local');
    await mkdir(folder);
    await writeFile(join(folder, 'source.md'), '# Source\n');
    const open = async () => {
      const brain = await local.openLocalBrain({ projectDir: folder, folder, stateRoot });
      brain.close();
      return brain.projectId;
    };
    const brainId = await open();
    const context = {
      modules: { local, daemon, receipt, records, binding, named },
      nativeBindingRoot: undefined,
      stateRoot,
    };
    const owner = {
      ...move,
      localBrainId: brainId,
      project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'source' },
    } as const;
    return {
      root,
      brainId,
      open,
      mark: (state: 'converting' | 'converted') =>
        handleConvertHostRequest(context, { kind: 'mark', ...destination, ...owner, state }),
      clear: () => handleConvertHostRequest(context, { kind: 'clear', ...owner }),
      locator: join(brainLockDir(folder), brainLocatorFileName()),
      record: local.brainConversionRecordPath(stateRoot, brainId),
    };
  }

  const held = new Map<string, number>();
  const hold = (...paths: string[]) => {
    for (const path of paths) held.set(path, openSync(path, 'r'));
  };
  const letGo = (path: string) => {
    const fd = held.get(path);
    held.delete(path);
    if (fd !== undefined) closeSync(fd);
  };
  afterEach(() => {
    publication.refused = undefined;
    for (const path of held.keys()) letGo(path);
  });

  test('a program that lets go of them stops neither the move, nor its last step, nor its undoing', async () => {
    const { mark, clear, locator, record } = await brainToMove();
    const refused: string[] = [];
    publication.refused = (path) => {
      if (!held.has(path)) return;
      refused.push(path);
      letGo(path);
    };
    hold(locator);
    await mark('converting');
    hold(locator, record);
    await mark('converted');
    hold(locator, record);
    expect(await clear()).toBe('cleared');
    expect(refused).toEqual([locator, record, locator, record, locator]);
  });

  test('one that keeps them open ends the move, which names the file and leaves the brain as it was', async () => {
    const { root, brainId, open, mark, clear, locator } = await brainToMove();
    const before = await readFile(locator, 'utf8');
    hold(locator);
    const failure: unknown = await mark('converting').catch((error: unknown) => error);
    expect(String(failure)).toMatch(/Another program kept the brain's locator open: /);
    expect(String(failure)).not.toContain(root);
    expect(classifyConvertError(failure).problem).toBe('local-busy');
    expect(await readFile(locator, 'utf8')).toBe(before);
    expect(await clear()).toBe('cleared');
    letGo(locator);
    expect(await open()).toBe(brainId);
    await mark('converting');
  });

  test('a read-only file ends the move too, without blaming another program', async () => {
    const { mark, locator } = await brainToMove();
    await chmod(locator, 0o444);
    const failure: unknown = await mark('converting').catch((error: unknown) => error);
    await chmod(locator, 0o600);
    expect(classifyConvertError(failure)).toEqual({
      problem: 'unexpected',
      message: 'Access is denied. (os error 5)',
    });
  });
});

test('a delayed export or folder sync cannot attach to another folder at the same path', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-swap-')));
  made.push(root);
  const folder = join(root, 'source');
  const stateRoot = join(root, 'local');
  const stateDir = join(root, 'cloud');
  await mkdir(folder);
  await writeFile(join(folder, 'source.md'), '# Source\n');
  const brain = await local.openLocalBrain({ projectDir: folder, folder, stateRoot });
  brain.close();
  const context = {
    modules: { local, daemon, receipt, records, binding, named },
    nativeBindingRoot: undefined,
    stateRoot,
  };
  const project = {
    kind: 'folder',
    projectDir: folder,
    contentDir: folder,
    name: 'source',
  } as const;
  const owner = { ...move, localBrainId: brain.projectId };
  await handleConvertHostRequest(context, {
    kind: 'mark',
    ...destination,
    ...owner,
    project,
    state: 'converting',
  });
  const request = {
    kind: 'export',
    project,
    ...owner,
    ownerLocalIds: [],
    include: { history: true, comments: true, attachments: true, settings: true },
    outDir: join(root, 'out'),
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  } as const;
  await expect(
    handleConvertHostRequest(context, { ...request, attemptId: 'stale' }),
  ).rejects.toThrow();
  await rename(folder, join(root, 'away'));
  await mkdir(folder);
  await writeFile(join(folder, 'replacement.md'), '# Other\n');
  const misdirected = join(root, 'misdirected');
  await expect(
    handleConvertHostRequest(context, { ...request, outDir: misdirected }),
  ).rejects.toThrow('The folder no longer matches the local brain binding');
  await expect(stat(misdirected)).rejects.toMatchObject({ code: 'ENOENT' });
  await rename(folder, join(root, 'unrelated'));
  await rename(join(root, 'away'), folder);
  const exported = (await handleConvertHostRequest(context, request)) as ConvertExportSummary;
  await handleConvertHostRequest(context, {
    kind: 'mark',
    ...destination,
    ...owner,
    project,
    state: 'converted',
  });
  const seed = {
    kind: 'seed',
    folder,
    ...owner,
    stateDir,
    workspaceId: 'workspace',
    seedFile: exported.seedFile ?? '',
    localOnly: [],
    keptAttachments: [],
    assets: [],
  } as const;
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const hold = local.brainConversionRecordPath(stateRoot, brain.projectId);
    await chmod(hold, 0o000);
    try {
      await expect(readFile(hold)).rejects.toMatchObject({ code: 'EACCES' });
      await expect(handleConvertHostRequest(context, seed)).rejects.toThrow();
      expect(daemon.readImportStamp(stateDir)).toBeNull();
      expect(await handleConvertHostRequest(context, { kind: 'clear', project, ...owner })).toBe(
        'pending',
      );
    } finally {
      await chmod(hold, 0o600);
    }
  }
  await rename(folder, join(root, 'away'));
  await mkdir(folder);
  await writeFile(join(folder, 'replacement.md'), '# Other\n');
  await expect(handleConvertHostRequest(context, seed)).rejects.toThrow();
  expect(daemon.readImportStamp(stateDir)).toBeNull();
  expect(await handleConvertHostRequest(context, { kind: 'clear', project, ...owner })).toBe(
    'pending',
  );
  await rename(folder, join(root, 'other'));
  await rename(join(root, 'away'), folder);
  await handleConvertHostRequest(context, seed);
  expect(daemon.readImportStamp(stateDir)).toMatchObject({ attemptId: move.attemptId, folder });
  expect(await handleConvertHostRequest(context, { kind: 'clear', project, ...owner })).toBe(
    'cleared',
  );
});

function pageUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, text);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

test('a folder export lists what waits and writes each hold and each stranded file into the seed, and the seed carries them to folder sync, reporting the held paths, the holds it could not carry because their files went away, and, by cause, what it could not connect and which stranded files it kept off folder sync', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-holds-')));
  made.push(root);
  const folder = join(root, 'handbook');
  await mkdir(folder);
  const pageText = '# Plan\n\nThe page as the brain saved it.\n';
  await writeFile(join(folder, 'plan.md'), '# Plan\n\nThe file on disk says otherwise.\n');
  await writeFile(join(folder, 'kept.md'), pageText);
  const strandedText = '# Plan\n\nThe page as it read before its rename.\n';
  await writeFile(join(folder, 'old-plan.md'), strandedText);
  const encoder = new TextEncoder();
  const seed = (relPath: string, hold?: 'file-changed' | 'disk-change-not-applied') => ({
    relPath,
    documentPath: relPath,
    docId: `doc-${relPath}`,
    replicaUpdate: pageUpdate(pageText),
    baseBytes: encoder.encode(pageText),
    ...(hold === undefined ? {} : { hold }),
  });
  const waiting = [
    { cause: 'disk-change-not-applied', paths: ['gone.md'] },
    { cause: 'file-changed', paths: ['moved-away.md', 'plan.md'] },
    { cause: 'symlink', paths: ['linked.md'] },
  ] as const;
  const exported: local.CloudConversionExport = {
    localProjectId: (await movedFolder(root, folder)).localBrainId,
    documentStorage: 0,
    manifest: {
      formatVersion: 1,
      migrationTag: currentMigrationTag().tag,
      migrationCount: currentMigrationTag().count,
      ownerLocalIds: [],
      counts: {},
      batches: 0,
    },
    batches: [],
    attachments: [],
    folderSyncFiles: [],
    localOnlyAttachments: [],
    keptAttachments: [],
    seeds: [
      { ...seed('gone.md', 'disk-change-not-applied'), deletedOnDisk: true },
      seed('kept.md'),
      seed('moved-away.md', 'file-changed'),
      seed('plan.md', 'file-changed'),
      seed('swapped.md'),
    ],
    stranded: [
      { relPath: 'old-plan.md', hold: 'left-at-old-name' },
      { relPath: 'vanished.md', hold: 'file-changed' },
    ],
    links: [],
    settings: {},
    waiting,
  };
  const context = {
    modules: {
      local: { ...local, exportLocalBrainForCloud: folderSource(exported) },
      daemon,
      receipt,
      records,
      binding,
      named,
    },
    nativeBindingRoot: undefined,
    stateRoot: join(root, 'local'),
  };
  const summary = (await handleConvertHostRequest(context, {
    kind: 'export',
    ...move,
    localBrainId: exported.localProjectId,
    project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
    ownerLocalIds: [],
    include: { history: true, comments: true, attachments: false, settings: true },
    outDir: join(root, 'out'),
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  })) as ConvertExportSummary;
  expect(summary.waiting).toEqual(waiting);
  expect(summary.seedDocuments).toBe(5);
  await mkdir(join(folder, 'swapped.md'));

  const stateDir = join(root, 'state');
  const seeded = await handleConvertHostRequest(context, {
    kind: 'seed',
    localBrainId: exported.localProjectId,
    cloudProjectId: move.cloudProjectId,
    stateDir,
    workspaceId: 'ws-cloud',
    folder,
    attemptId: 'attempt-1',
    seedFile: summary.seedFile ?? '',
    localOnly: [],
    keptAttachments: [],
    assets: [],
  });

  expect(seeded).toEqual({
    seededDocuments: 2,
    seededAssets: 0,
    changedDocuments: 1,
    held: ['gone.md', 'plan.md'],
    holdsNotCarried: ['moved-away.md'],
    notConnected: [{ cause: 'not-a-file', paths: ['swapped.md'] }],
    stranded: [{ cause: 'left-at-old-name', paths: ['old-plan.md'] }],
  });
  const custody = daemon.CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    expect(
      custody
        .allDocStatus('ws-cloud')
        .map(({ relPath, reason, owner, shape, detail }) => ({
          relPath,
          reason,
          owner,
          shape,
          detail,
        }))
        .sort((a, b) => (a.relPath < b.relPath ? -1 : 1)),
    ).toEqual([
      {
        relPath: 'gone.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'delete-modify',
        detail: carriedHoldDetail('disk-change-not-applied'),
      },
      {
        relPath: 'old-plan.md',
        reason: 'conflict',
        owner: 'user',
        shape: expect.any(String),
        detail: carriedHoldDetail('left-at-old-name'),
      },
      {
        relPath: 'plan.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
        detail: carriedHoldDetail('file-changed'),
      },
    ]);
  } finally {
    custody.close();
  }
  expect(await readFile(join(folder, 'plan.md'), 'utf8')).toBe(
    '# Plan\n\nThe file on disk says otherwise.\n',
  );
  expect(await readFile(join(folder, 'old-plan.md'), 'utf8')).toBe(strandedText);
});

test('reading a moved folder uses the packaged SQLite engine even after the summary is gone', async ({
  onTestFinished,
  signal,
}) => {
  const scratch = await mkdtemp(join(tmpdir(), 'ok-move-read-'));
  let worker: Worker | undefined;
  onTestFinished(async () => {
    if (worker) await worker.terminate();
    await rm(scratch, { recursive: true, force: true });
  });
  const root = await realpath(scratch);
  const folder = join(root, 'handbook');
  await mkdir(folder);
  await writeFile(join(folder, 'note.md'), '# Note\n');
  const { stateRoot, localBrainId } = await movedFolder(root, folder);
  await rm(join(stateRoot, 'brains', localBrainId, 'summary.json'));
  const context = {
    modules: { local, named, daemon, receipt, records, binding },
    stateRoot,
    nativeBindingRoot: join(root, 'missing-engine'),
  };
  const request = {
    kind: 'read-conversion',
    project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
  } as const;
  await expect(handleConvertHostRequest(context, request)).rejects.toBeInstanceOf(
    binding.SqliteNativeBindingError,
  );
  const moved = join(root, 'renamed');
  await rename(folder, moved);
  const renamed = {
    ...request,
    project: { ...request.project, projectDir: moved, contentDir: moved },
  };
  const target = binding.currentNativeBindingTarget();
  async function stageBinding(addon: Buffer, name: string) {
    const nativeBindingRoot = join(root, name);
    const directory = join(
      nativeBindingRoot,
      [target.platform, target.arch, target.runtime, target.abi].join('-'),
    );
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'better_sqlite3.node'), addon);
    await writeFile(
      join(directory, 'manifest.json'),
      JSON.stringify({
        ...target,
        target: process.versions.node,
        sha256: createHash('sha256').update(addon).digest('hex'),
      }),
    );
    return nativeBindingRoot;
  }
  const brokenBindingRoot = await stageBinding(Buffer.from('not a native addon'), 'broken');
  const nativeBindingRoot = await stageBinding(
    await readFile(resolveInstalledNativeBinding()),
    'engine',
  );
  signal.throwIfAborted();
  const readWorker = new Worker(new URL('./convert-host-read.test-helper.ts', import.meta.url), {
    execArgv: ['--conditions=development'],
    env: {
      HOME: root,
      USERPROFILE: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      TEMP: root,
      TMP: root,
      TMPDIR: root,
      OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
    },
    workerData: { stateRoot, request: renamed, brokenBindingRoot, nativeBindingRoot },
  });
  worker = readWorker;
  const conversion = await new Promise<unknown>((resolve, reject) => {
    let result: unknown;
    readWorker.once('message', (message: unknown) => {
      result = message;
    });
    readWorker.once('messageerror', reject);
    readWorker.once('error', reject);
    readWorker.once('exit', (code) => {
      if (code === 0) resolve(result);
      else reject(new Error(`Moved folder read worker exited with code ${code}`));
    });
  });
  expect(conversion).toMatchObject({ ...destination, localBrainId, state: 'converted' });
});
