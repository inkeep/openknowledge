import { createHash, randomUUID } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isBrainOpenRefusedError } from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { readBrainDirectoryIdentity } from './brain-directory-identity.ts';
import { recordImportedBrain } from './brain-metadata.ts';
import {
  BrainConvertedError,
  clearBrainConversion,
  markBrainConverted,
  markBrainConverting,
  readBrainConversion,
} from './conversion.ts';
import {
  brainConversionRecordPath,
  conversionRecordPath,
  recordedBrainConversion,
  UnreadableCloudMoveError,
} from './conversion-read.ts';
import { backfillLocalBrainMetadata, discoverLocalBrains } from './discovery.ts';
import { hasBirthTimeSample } from './file-birth.test-helper.ts';
import { identifyRoot } from './inventory.ts';
import { brainLocatorPath, NewerBrainLocatorError, readBrainLocator } from './locator.ts';
import { openLocalBrain } from './open.ts';
import { brainDatabasePath } from './state-root.ts';
import { refreshBrainSummary } from './write-brain-summary.ts';

const target = {
  projectUrl: 'https://openknowledge.ai/p/acme/handbook',
  cloudProjectId: 'cloud-project-1',
  attemptId: 'attempt-1',
};

let base: string;
let folder: string;
let stateRoot: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-conversion-')));
  folder = join(base, 'handbook');
  stateRoot = join(base, 'state');
  await mkdir(folder);
  await mkdir(stateRoot);
  await writeFile(join(folder, 'note.md'), '# Note\n');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function importFolder(path = folder): Promise<string> {
  const brain = await openLocalBrain({ projectDir: path, folder: path, stateRoot });
  const brainId = brain.projectId;
  brain.close();
  return brainId;
}

async function bindingState(brainId: string): Promise<string | undefined> {
  const brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    allowConverting: true,
  });
  try {
    return (
      await brain.db.query<{ state: string }>(
        'SELECT state FROM local_projection_bindings WHERE binding_id = ?',
        [brainId],
      )
    ).rows[0]?.state;
  } finally {
    brain.close();
  }
}

test('a converting folder refuses ordinary opens but admits the coordinator snapshot', async () => {
  const brainId = await importFolder();
  const record = await markBrainConverting(folder, { ...target, stateRoot, localBrainId: brainId });

  const recordPath = join(
    stateRoot,
    'converted',
    `brain-${createHash('sha256').update(brainId).digest('hex')}.json`,
  );
  expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual({
    version: 1,
    generation: expect.any(String),
    state: 'converting',
    ...target,
    at: record.at,
    root: folder,
    device: expect.any(String),
    inode: expect.any(String),
    localProjectId: brainId,
  });
  const locator = JSON.parse(await readFile(join(brainLockDir(folder), 'brain.json'), 'utf8'));
  expect(locator).toMatchObject({
    formatVersion: 2,
    projectId: brainId,
    conversion: { state: 'converting', ...target },
  });
  expect((await readBrainLocator(await identifyRoot(folder), 2))?.conversion?.state).toBe(
    'converting',
  );

  const refused = await openLocalBrain({ projectDir: folder, folder, stateRoot }).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(BrainConvertedError);
  expect(refused).toMatchObject({ code: 'brain-converted', conversion: target });

  expect(await bindingState(brainId)).toBe('active');
});

test('a converted folder pauses its binding, is listed as converted, and the way back restores it', async () => {
  const brainId = await importFolder();
  await recordImportedBrain({
    projectsRoot: join(stateRoot, 'brains'),
    projectId: brainId,
    contentRoot: folder,
  });
  await markBrainConverting(folder, { ...target, stateRoot, localBrainId: brainId });
  await markBrainConverted(folder, { ...target, stateRoot, localBrainId: brainId });
  const summaryPath = join(stateRoot, 'brains', brainId, 'summary.json');
  expect(JSON.parse(await readFile(summaryPath, 'utf8'))).toMatchObject({
    brainId: brainId,
    state: 'paused',
  });

  await expect(
    openLocalBrain({ projectDir: folder, folder, stateRoot, allowConverting: true }),
  ).rejects.toBeInstanceOf(BrainConvertedError);
  expect(await readBrainConversion(folder, { stateRoot })).toMatchObject({
    state: 'converted',
    projectUrl: target.projectUrl,
    localProjectId: brainId,
    source: 'record',
  });
  expect(discoverLocalBrains({ stateRoot })).toEqual([
    expect.objectContaining({
      kind: 'unavailable',
      reason: 'converted',
      projectId: brainId,
      projectUrl: target.projectUrl,
      conversionState: 'converted',
    }),
  ]);

  expect(await clearBrainConversion(folder, { ...target, stateRoot, localBrainId: brainId })).toBe(
    'cleared',
  );
  expect(JSON.parse(await readFile(summaryPath, 'utf8'))).toMatchObject({
    brainId: brainId,
    state: 'active',
  });
  expect(await readBrainConversion(folder, { stateRoot })).toBeNull();
  expect(JSON.parse(await readFile(join(brainLockDir(folder), 'brain.json'), 'utf8'))).toEqual({
    formatVersion: 1,
    projectId: brainId,
    generation: expect.any(String),
  });
  expect(await bindingState(brainId)).toBe('active');
  expect(discoverLocalBrains({ stateRoot })).toEqual([
    expect.objectContaining({ kind: 'imported', projectId: brainId }),
  ]);
});

test('a converted folder moved on the same volume is still recognized by its record', async () => {
  const brainId = await importFolder();
  await markBrainConverting(folder, { ...target, stateRoot, localBrainId: brainId });
  await markBrainConverted(folder, { ...target, stateRoot, localBrainId: brainId });
  const moved = join(base, 'moved-handbook');
  await rename(folder, moved);
  const locator = JSON.parse(await readFile(brainLocatorPath(folder), 'utf8'));
  const locatorPath = brainLocatorPath(moved);
  await mkdir(brainLockDir(moved), { recursive: true });
  await writeFile(
    locatorPath,
    JSON.stringify({ formatVersion: 1, projectId: brainId, generation: locator.generation }),
  );

  expect(await readBrainConversion(moved, { stateRoot })).toMatchObject({
    state: 'converted',
    source: 'record',
    root: moved,
    localProjectId: brainId,
  });
  await expect(
    openLocalBrain({ projectDir: moved, folder: moved, stateRoot }),
  ).rejects.toBeInstanceOf(BrainConvertedError);
});

test('a different attempt cannot replace or clear the hold, including after a retry', async () => {
  const localBrainId = await importFolder();
  const first = { ...target, stateRoot, localBrainId };
  const next = { ...first, attemptId: 'attempt-2' };
  await markBrainConverting(folder, first);
  await expect(markBrainConverting(folder, next)).rejects.toBeInstanceOf(BrainConvertedError);
  await expect(markBrainConverted(folder, next)).rejects.toBeInstanceOf(BrainConvertedError);
  expect(await clearBrainConversion(folder, next)).toBe('pending');
  expect(await clearBrainConversion(folder, { ...first, cloudProjectId: 'other' })).toBe('pending');
  expect(await clearBrainConversion(folder, first)).toBe('cleared');
  expect(await clearBrainConversion(folder, first)).toBe('cleared');
  await expect(markBrainConverted(folder, first)).rejects.toThrow();
  await markBrainConverting(folder, next);
  await markBrainConverted(folder, next);
  expect(await clearBrainConversion(folder, first)).toBe('pending');
  expect(recordedBrainConversion(stateRoot, localBrainId)).toMatchObject({
    state: 'converted',
    attemptId: next.attemptId,
  });
  await expect(openLocalBrain({ projectDir: folder, folder, stateRoot })).rejects.toMatchObject({
    conversion: { attemptId: next.attemptId },
  });
});

test('two brains at the same path release independently and both open under their original IDs', async () => {
  const first = { ...target, stateRoot, localBrainId: await importFolder() };
  await markBrainConverting(folder, first);
  await markBrainConverted(folder, first);
  const displaced = join(base, 'displaced');
  const locator = brainLocatorPath(folder);
  const original = await readFile(locator);
  await rename(folder, displaced);
  await mkdir(folder);
  await writeFile(join(folder, 'replacement.md'), '# Replacement\n');
  expect(await clearBrainConversion(folder, first)).toBe('pending');
  await rm(locator, { force: true });
  const second = {
    stateRoot,
    localBrainId: await importFolder(),
    attemptId: 'attempt-2',
    projectUrl: 'https://openknowledge.ai/p/acme/replacement',
    cloudProjectId: 'cloud-project-2',
  };
  expect(await clearBrainConversion(folder, first)).toBe('pending');
  await expect(markBrainConverting(folder, first)).rejects.toThrow();
  await markBrainConverting(folder, second);
  await markBrainConverted(folder, second);
  expect(await clearBrainConversion(folder, first)).toBe('pending');
  expect(await readBrainConversion(folder, { stateRoot })).toMatchObject({
    projectUrl: second.projectUrl,
  });
  expect(recordedBrainConversion(stateRoot, first.localBrainId)).toMatchObject(target);
  expect(recordedBrainConversion(stateRoot, second.localBrainId)).toMatchObject({
    projectUrl: second.projectUrl,
  });
  expect(await clearBrainConversion(folder, second)).toBe('cleared');
  expect(await importFolder()).toBe(second.localBrainId);
  expect(await readFile(join(folder, 'replacement.md'), 'utf8')).toBe('# Replacement\n');
  await rename(folder, join(base, 'second'));
  await rename(displaced, folder);
  await writeFile(locator, original);
  expect(await clearBrainConversion(folder, first)).toBe('cleared');
  expect(await clearBrainConversion(folder, first)).toBe('cleared');
  expect(await importFolder()).toBe(first.localBrainId);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Note\n');
});

test('a shipped hold can only be adopted with matching local and Cloud evidence', async () => {
  const localBrainId = await importFolder();
  const owner = { ...target, stateRoot, localBrainId };
  const { generation, ...legacy } = await markBrainConverting(folder, owner);
  const path = conversionRecordPath(stateRoot, folder);
  await writeFile(path, JSON.stringify(legacy));
  await rm(brainConversionRecordPath(stateRoot, localBrainId));
  const unknown = { ...owner, localBrainId: null };
  expect(await clearBrainConversion(folder, { ...unknown, attemptId: 'wrong' })).toBe('pending');
  expect(await clearBrainConversion(folder, { ...unknown, cloudProjectId: 'wrong' })).toBe(
    'pending',
  );
  expect(recordedBrainConversion(stateRoot, localBrainId)).toMatchObject(target);
  const locatorPath = brainLocatorPath(folder);
  const locator = await readFile(locatorPath);
  await rm(locatorPath);
  expect(await readBrainConversion(folder, { stateRoot })).toMatchObject(target);
  expect(await clearBrainConversion(folder, unknown)).toBe('pending');
  await writeFile(
    locatorPath,
    JSON.stringify({
      formatVersion: 1,
      projectId: localBrainId,
      generation: randomUUID(),
    }),
  );
  expect(await clearBrainConversion(folder, owner)).toBe('pending');
  await writeFile(locatorPath, locator);
  expect((await readBrainLocator(await identifyRoot(folder), 2))?.generation).toBe(generation);
  expect(await clearBrainConversion(folder, unknown)).toBe('cleared');
  expect(await clearBrainConversion(folder, unknown)).toBe('pending');
  expect(recordedBrainConversion(stateRoot, localBrainId)).toBeNull();
  expect(await importFolder()).toBe(localBrainId);
});

test('a stale duplicate cannot override or release a newer hold', async () => {
  const localBrainId = await importFolder();
  const owner = { ...target, stateRoot, localBrainId };
  const moving = await markBrainConverting(folder, owner);
  await markBrainConverted(folder, owner);
  const legacy = conversionRecordPath(stateRoot, folder);
  await writeFile(legacy, JSON.stringify({ ...moving, attemptId: 'older' }));
  expect(await readBrainConversion(folder, { stateRoot })).toMatchObject({
    ...target,
    state: 'converted',
  });
  expect(await clearBrainConversion(folder, owner)).toBe('pending');
  expect(await clearBrainConversion(folder, { ...owner, attemptId: 'older' })).toBe('pending');
  expect(recordedBrainConversion(stateRoot, localBrainId)).toMatchObject({
    ...target,
    state: 'converted',
  });
  await writeFile(legacy, JSON.stringify(moving));
  expect(await clearBrainConversion(folder, owner)).toBe('cleared');
  expect(recordedBrainConversion(stateRoot, localBrainId)).toBeNull();
  expect(await importFolder()).toBe(localBrainId);
});

async function rebindDirectory(
  brainId: string,
  changes: { device?: string; inode?: string; volumeUuid?: string; birth?: string },
): Promise<void> {
  const db = openNodeSqliteDb(brainDatabasePath(stateRoot, brainId), { fileMustExist: true });
  try {
    await db.query(
      `UPDATE local_import_manifests SET root_device = COALESCE(?, root_device),
       root_inode = COALESCE(?, root_inode),
       root_volume_uuid = COALESCE(?, root_volume_uuid), root_birth_ns = COALESCE(?, root_birth_ns)`,
      [
        changes.device ?? null,
        changes.inode ?? null,
        changes.volumeUuid ?? null,
        changes.birth ?? null,
      ],
    );
    await refreshBrainSummary(db, brainId);
  } finally {
    db.close();
  }
}

test('a move cannot clear a different drive with the same inode, or a replaced binding generation', async ({
  skip,
}) => {
  const localBrainId = await importFolder();
  if (
    process.platform === 'linux' &&
    (statSync(folder, { bigint: true }).birthtimeNs <= 0n || !hasBirthTimeSample())
  )
    skip();
  expect(await directoryHasSecondPart()).toBe(true);
  const owner = { ...target, stateRoot, localBrainId };
  const mark = await markBrainConverting(folder, owner);
  const path = brainConversionRecordPath(stateRoot, localBrainId);
  const locator = brainLocatorPath(folder);
  const original = await readFile(locator);
  const database = brainDatabasePath(stateRoot, localBrainId);
  const bound = await readFile(database);
  const device = String(BigInt(mark.device) + 1n);
  await writeFile(path, JSON.stringify({ ...mark, device }));
  await rebindDirectory(localBrainId, { device, volumeUuid: randomUUID(), birth: '1' });
  expect(await readBrainConversion(folder, { stateRoot })).toBeNull();
  expect(await clearBrainConversion(folder, owner)).toBe('pending');
  await writeFile(database, bound);
  await writeFile(path, JSON.stringify({ ...mark, generation: randomUUID() }));
  expect(await clearBrainConversion(folder, owner)).toBe('pending');
  expect(await readFile(locator)).toEqual(original);
  await writeFile(path, JSON.stringify(mark));
  expect(await clearBrainConversion(folder, owner)).toBe('cleared');
  expect(await importFolder()).toBe(localBrainId);
});

test.for(['missing', 'stale'] as const)(
  'a renamed folder stays held when its summary is %s',
  async (summary, { skip }) => {
    const localBrainId = await importFolder();
    if (
      process.platform === 'linux' &&
      (statSync(folder, { bigint: true }).birthtimeNs <= 0n || !hasBirthTimeSample())
    )
      skip();
    expect(await directoryHasSecondPart()).toBe(true);
    const owner = { ...target, stateRoot, localBrainId };
    await markBrainConverting(folder, owner);
    const cache = join(stateRoot, 'brains', localBrainId, 'summary.json');
    if (summary === 'missing') await rm(cache);
    else {
      const stale = JSON.parse(await readFile(cache, 'utf8'));
      stale.rootIdentity.volumeUuid = randomUUID();
      stale.rootIdentity.birthNs = '1';
      await writeFile(cache, JSON.stringify(stale));
    }
    const moved = join(base, 'moved');
    await rename(folder, moved);
    await expect(importFolder(moved)).rejects.toMatchObject({
      conversion: { ...target, state: 'converting' },
    });
    expect(await readBrainConversion(moved, { stateRoot })).toMatchObject({
      localProjectId: localBrainId,
      source: 'record',
    });
    await rename(moved, folder);
    expect(await clearBrainConversion(folder, owner)).toBe('cleared');
    expect(await importFolder()).toBe(localBrainId);
  },
);

test('a newer database reports its version refusal before installing a folder hold', async () => {
  const localBrainId = await importFolder();
  const db = openNodeSqliteDb(brainDatabasePath(stateRoot, localBrainId));
  try {
    await db.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)', [
      'future',
      Number.MAX_SAFE_INTEGER,
    ]);
  } finally {
    db.close();
  }
  await expect(markBrainConverting(folder, { ...target, stateRoot, localBrainId })).rejects.toThrow(
    /newer OpenKnowledge version/,
  );
  expect(recordedBrainConversion(stateRoot, localBrainId)).toBeNull();
});

test('a missing binding keeps a possible rename pending without holding unrelated folders', async () => {
  const localBrainId = await importFolder();
  await markBrainConverting(folder, { ...target, stateRoot, localBrainId });
  const moved = join(base, 'moved');
  await rename(folder, moved);
  const database = brainDatabasePath(stateRoot, localBrainId);
  const away = join(base, 'away.sqlite');
  await rename(database, away);
  const refused = importFolder(moved);
  await expect(refused).rejects.toBeInstanceOf(UnreadableCloudMoveError);
  await expect(refused).rejects.toSatisfy(isBrainOpenRefusedError);
  const unrelated = join(base, 'unrelated');
  await mkdir(unrelated);
  await writeFile(join(unrelated, 'other.md'), '# Other\n');
  expect(await importFolder(unrelated)).not.toBe(localBrainId);
  await rename(away, database);
  await rename(moved, folder);
  await expect(importFolder()).rejects.toMatchObject({ conversion: target });
});

test.skipIf(process.platform === 'win32').for(['converting', 'converted'] as const)(
  'the original drive still holds and releases its %s move after its device number changes',
  async (state, { skip }) => {
    const localBrainId = await importFolder();
    if (
      process.platform === 'linux' &&
      (statSync(folder, { bigint: true }).birthtimeNs <= 0n || !hasBirthTimeSample())
    )
      skip();
    expect(await directoryHasSecondPart()).toBe(true);
    const owner = { ...target, stateRoot, localBrainId };
    const moving = await markBrainConverting(folder, owner);
    const mark = state === 'converted' ? await markBrainConverted(folder, owner) : moving;
    const path = brainConversionRecordPath(stateRoot, localBrainId);
    const device = String(BigInt(mark.device) + 1n);
    await writeFile(path, JSON.stringify({ ...mark, device }));
    await rebindDirectory(localBrainId, { device });
    if (state === 'converting') await rm(join(stateRoot, 'brains', localBrainId, 'summary.json'));
    expect(await readBrainConversion(folder, { stateRoot })).toMatchObject({
      ...target,
      state,
    });
    await expect(importFolder()).rejects.toBeInstanceOf(BrainConvertedError);
    expect(await clearBrainConversion(folder, owner)).toBe('cleared');
    expect(await importFolder()).toBe(localBrainId);
  },
);

async function directoryHasSecondPart(): Promise<boolean> {
  const { device, volumeUuid, birth } = readBrainDirectoryIdentity(await identifyRoot(folder));
  if (process.platform === 'win32') return device !== '0';
  return process.platform === 'darwin' ? volumeUuid !== null : birth !== null;
}

test('a new folder that reuses the inode of a moved folder opens as its own brain', async () => {
  const localBrainId = await importFolder();
  const owner = { ...target, stateRoot, localBrainId };
  await markBrainConverting(folder, owner);
  const mark = await markBrainConverted(folder, owner);
  const replacement = join(base, 'replacement');
  await mkdir(replacement);
  await writeFile(join(replacement, 'replacement.md'), '# Replacement\n');
  const current = await identifyRoot(replacement);
  const inode = current.inode;
  const device =
    process.platform === 'win32' ? String(BigInt(current.device) + 1n) : current.device;
  await rebindDirectory(localBrainId, { inode, device, volumeUuid: randomUUID(), birth: '1' });
  await writeFile(
    brainConversionRecordPath(stateRoot, localBrainId),
    JSON.stringify({ ...mark, inode, device }),
  );

  expect(await readBrainConversion(replacement, { stateRoot })).toBeNull();
  expect(await importFolder(replacement)).not.toBe(localBrainId);
  expect(recordedBrainConversion(stateRoot, localBrainId)).toMatchObject(target);
});

test.each(['converting', 'converted'] as const)(
  'a %s folder stays held at its own path while its locator is missing',
  async (state) => {
    const localBrainId = await importFolder();
    const owner = { ...target, stateRoot, localBrainId };
    await markBrainConverting(folder, owner);
    if (state === 'converted') await markBrainConverted(folder, owner);
    const locator = brainLocatorPath(folder);
    const original = await readFile(locator);
    await rm(locator);
    expect(await readBrainConversion(folder, { stateRoot })).toMatchObject({
      state,
      localProjectId: localBrainId,
    });
    await expect(importFolder()).rejects.toBeInstanceOf(BrainConvertedError);
    expect(await clearBrainConversion(folder, owner)).toBe('pending');
    await writeFile(locator, original);
    expect(await clearBrainConversion(folder, owner)).toBe('cleared');
    expect(await importFolder()).toBe(localBrainId);
  },
);

test('a converted folder does not open as a local brain again when its locator and the record of the move are both gone', async () => {
  const localBrainId = await importFolder();
  const owner = { ...target, stateRoot, localBrainId };
  await markBrainConverting(folder, owner);
  await markBrainConverted(folder, owner);
  await rm(brainLocatorPath(folder));
  await rm(join(stateRoot, 'converted'), { recursive: true });
  expect(await readBrainConversion(folder, { stateRoot })).toBeNull();

  await expect(importFolder()).rejects.toThrow('Import binding identity does not match');

  await expect(readFile(brainLocatorPath(folder))).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each([
  { state: 'converting', record: 'intact' },
  { state: 'converted', record: 'intact' },
  { state: 'converting', record: 'missing' },
  { state: 'converting', record: 'unreadable' },
] as const)(
  'a $state folder that returns after its replacement opened stays held when its record is $record',
  async ({ state, record }) => {
    const localBrainId = await importFolder();
    const owner = { ...target, stateRoot, localBrainId };
    await markBrainConverting(folder, owner);
    if (state === 'converted') await markBrainConverted(folder, owner);
    const displaced = join(base, 'displaced');
    await rename(folder, displaced);
    await mkdir(folder);
    await writeFile(join(folder, 'replacement.md'), '# Replacement\n');
    const otherId = await importFolder();
    expect(otherId).not.toBe(localBrainId);
    expect(await clearBrainConversion(folder, owner)).toBe('pending');
    expect(await importFolder()).toBe(otherId);
    const other = join(base, 'other');
    await rename(folder, other);
    await rename(displaced, folder);

    const path = brainConversionRecordPath(stateRoot, localBrainId);
    const saved = await readFile(path);
    if (record === 'missing') await rm(path);
    if (record === 'unreadable') await writeFile(path, '{');
    await expect(importFolder()).rejects.toMatchObject({ conversion: { ...target, state } });
    if (record !== 'intact') {
      expect(await readBrainConversion(folder, { stateRoot })).toMatchObject({
        ...target,
        source: 'locator',
        localProjectId: localBrainId,
      });
      if (record === 'unreadable') {
        expect(await clearBrainConversion(folder, owner)).toBe('pending');
        expect(await readFile(path, 'utf8')).toBe('{');
        await writeFile(path, saved);
      }
      const snapshot = await openLocalBrain({
        folder,
        projectDir: folder,
        stateRoot,
        conversionOwner: owner,
        allowConverting: true,
      });
      snapshot.close();
      expect(snapshot.projectId).toBe(localBrainId);
    }
    expect(await clearBrainConversion(folder, owner)).toBe('cleared');
    expect(await importFolder()).toBe(localBrainId);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Note\n');

    await rename(folder, displaced);
    await rename(other, folder);
    expect(await importFolder()).toBe(otherId);
  },
);

test('an open that checked the folder just before a move took it is refused once it holds the lock', async () => {
  const localBrainId = await importFolder();
  const owner = { ...target, stateRoot, localBrainId };
  await markBrainConverting(folder, owner);
  const path = brainConversionRecordPath(stateRoot, localBrainId);
  const record = await readFile(path);
  expect(await clearBrainConversion(folder, owner)).toBe('cleared');
  const acquire = FolderLock.acquire.bind(FolderLock);
  const locking = vi.spyOn(FolderLock, 'acquire').mockImplementationOnce((options) => {
    writeFileSync(path, record);
    return acquire(options);
  });
  onTestFinished(() => locking.mockRestore());
  await expect(importFolder()).rejects.toBeInstanceOf(BrainConvertedError);
  expect(await clearBrainConversion(folder, owner)).toBe('cleared');
  expect(await importFolder()).toBe(localBrainId);
});

test('an unreadable earlier record blocks only the folder it was written for', async () => {
  const localBrainId = await importFolder();
  const owner = { ...target, stateRoot, localBrainId };
  await markBrainConverting(folder, owner);
  await writeFile(conversionRecordPath(stateRoot, join(base, 'unrelated')), '{');
  const own = conversionRecordPath(stateRoot, folder);
  await writeFile(own, '{');
  expect(await clearBrainConversion(folder, owner)).toBe('pending');
  await rm(own);
  expect(await clearBrainConversion(folder, owner)).toBe('cleared');
  expect(await importFolder()).toBe(localBrainId);
});

test('a brain whose release was interrupted is not listed as available while its record is unreadable', async () => {
  const localBrainId = await importFolder();
  await backfillLocalBrainMetadata({ stateRoot });
  const owner = { ...target, stateRoot, localBrainId };
  const locator = brainLocatorPath(folder);
  const original = await readFile(locator);
  await markBrainConverting(folder, owner);
  await writeFile(locator, original);
  const path = brainConversionRecordPath(stateRoot, localBrainId);
  const record = await readFile(path);
  await writeFile(path, '{');
  await expect(importFolder()).rejects.toThrow('Cannot read the local Cloud move');
  await expect(readBrainConversion(folder, { stateRoot, localBrainId })).rejects.toThrow(
    'Cannot read the local Cloud move',
  );
  expect(discoverLocalBrains({ stateRoot })).toEqual([
    expect.objectContaining({
      projectId: localBrainId,
      kind: 'unavailable',
      reason: 'marker-unreadable',
    }),
  ]);
  await writeFile(path, record);
  expect(await clearBrainConversion(folder, owner)).toBe('cleared');
  expect(await importFolder()).toBe(localBrainId);
});

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'restricted access',
  () => {
    test('a denied listing or record read preserves recovery until both work again', async () => {
      const localBrainId = await importFolder();
      const owner = { ...target, stateRoot, localBrainId };
      await markBrainConverting(folder, owner);
      await markBrainConverted(folder, owner);
      const path = brainConversionRecordPath(stateRoot, localBrainId);
      const bytes = await readFile(path);
      const locator = await readFile(brainLocatorPath(folder));
      for (const denied of [dirname(path), path]) {
        const listing = denied === dirname(path);
        await chmod(denied, listing ? 0o300 : 0o000);
        try {
          await expect(listing ? readdir(denied) : readFile(denied)).rejects.toMatchObject({
            code: 'EACCES',
          });
          expect(await clearBrainConversion(folder, owner)).toBe('pending');
        } finally {
          await chmod(denied, listing ? 0o700 : 0o600);
        }
        expect(await readFile(path)).toEqual(bytes);
        expect(await readFile(brainLocatorPath(folder))).toEqual(locator);
      }
      expect(await clearBrainConversion(folder, owner)).toBe('cleared');
      expect(await importFolder()).toBe(localBrainId);
    });

    test('an interrupted release keeps its intent after the binding was reactivated', async () => {
      const localBrainId = await importFolder();
      const owner = { ...target, stateRoot, localBrainId };
      await markBrainConverting(folder, owner);
      await markBrainConverted(folder, owner);
      const directory = dirname(brainLocatorPath(folder));
      await chmod(directory, 0o500);
      try {
        expect(await clearBrainConversion(folder, owner)).toBe('pending');
      } finally {
        await chmod(directory, 0o700);
      }
      const summary = JSON.parse(
        await readFile(join(stateRoot, 'brains', localBrainId, 'summary.json'), 'utf8'),
      );
      expect(summary.state).toBe('active');
      expect(recordedBrainConversion(stateRoot, localBrainId)).toMatchObject(target);
      await expect(markBrainConverted(folder, owner)).rejects.toBeInstanceOf(BrainConvertedError);
      await expect(importFolder()).rejects.toBeInstanceOf(BrainConvertedError);
      const path = brainConversionRecordPath(stateRoot, localBrainId);
      const releasing = await readFile(path);
      expect(await clearBrainConversion(folder, owner)).toBe('cleared');
      await writeFile(path, releasing);
      await expect(importFolder()).rejects.toBeInstanceOf(BrainConvertedError);
      await chmod(path, 0o000);
      try {
        await expect(importFolder()).rejects.toThrow('Cannot read the local Cloud move');
        expect(await clearBrainConversion(folder, owner)).toBe('pending');
      } finally {
        await chmod(path, 0o600);
      }
      expect(await clearBrainConversion(folder, owner)).toBe('cleared');
      expect(await importFolder()).toBe(localBrainId);
    });
  },
);

describe('format 3 locators', () => {
  async function writeConvergedLocator(path: string, brainId: string): Promise<string> {
    const locatorPath = brainLocatorPath(path);
    const { generation } = JSON.parse(await readFile(locatorPath, 'utf8'));
    await writeFile(
      locatorPath,
      JSON.stringify({ formatVersion: 3, projectId: brainId, generation }),
    );
    return generation;
  }

  async function unsandboxedFolderWithLocator(formatVersion: number): Promise<string> {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-conversion-outside-')));
    onTestFinished(() => rm(outside, { recursive: true, force: true }));
    const path = join(outside, 'converged');
    await mkdir(path);
    await mkdir(brainLockDir(path), { recursive: true });
    await writeFile(
      brainLocatorPath(path),
      JSON.stringify({ formatVersion, projectId: randomUUID(), generation: randomUUID() }),
    );
    return path;
  }

  test('a Cloud conversion started and cleared on a format 3 folder leaves it at format 3', async () => {
    const brainId = await importFolder();
    const generation = await writeConvergedLocator(folder, brainId);

    await markBrainConverting(folder, { ...target, stateRoot, localBrainId: brainId });
    expect(JSON.parse(await readFile(brainLocatorPath(folder), 'utf8'))).toEqual({
      formatVersion: 3,
      projectId: brainId,
      generation,
      conversion: { state: 'converting', ...target, at: expect.any(String) },
    });

    expect(
      await clearBrainConversion(folder, { ...target, stateRoot, localBrainId: brainId }),
    ).toBe('cleared');
    expect(JSON.parse(await readFile(brainLocatorPath(folder), 'utf8'))).toEqual({
      formatVersion: 3,
      projectId: brainId,
      generation,
    });
  });

  test('the conversion of a format 3 folder outside any test sandbox reads as not converted', async () => {
    const converged = await unsandboxedFolderWithLocator(3);
    expect(
      await readBrainConversion(converged, { stateRoot: join(converged, '..', 'state') }),
    ).toBeNull();
  });

  test('reading the conversion of a folder a newer format opened is a refusal, not an absent locator', async () => {
    const newer = await unsandboxedFolderWithLocator(4);
    await expect(
      readBrainConversion(newer, { stateRoot: join(newer, '..', 'state') }),
    ).rejects.toBeInstanceOf(NewerBrainLocatorError);
  });
});
