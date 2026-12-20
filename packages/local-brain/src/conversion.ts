import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { currentCloudBrainUrl } from '@inkeep/openknowledge-core';
import { LOCAL_BRAIN_OPEN_ERROR_CODES } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import { publishFile } from '@inkeep/openknowledge-native-config';
import {
  getLogger,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
} from '@inkeep/openknowledge-server';
import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  type BrainConversion,
  type BrainConversionRecord,
  type BrainConversionStatus,
  brainConversionRecordPath,
  brainConversionStatusSync,
  conversionOf,
  recordsDirectory,
  recordsForMutation,
} from './conversion-read.ts';
import {
  type ConversionFolder,
  directoryConversionSync,
  readConversionBinding,
} from './directory-conversion.ts';
import { activeBinding } from './folder-databases.ts';
import { assertRootIdentity, identifyRoot } from './inventory.ts';
import {
  type BrainConversionState,
  type BrainLocator,
  locatorWithConversion,
  readBrainLocator,
  readSetAsideLocator,
  replaceBrainLocator,
  restoreSetAsideLocator,
} from './locator.ts';
import { brainDatabasePath, folderStateRoot } from './state-root.ts';
import { refreshBrainSummary } from './write-brain-summary.ts';

export {
  type BrainConversion,
  type BrainConversionRecord,
  type BrainConversionStatus,
  brainConversionRecordPath,
  conversionRecordPath,
  isConversionOf,
} from './conversion-read.ts';
export type { BrainConversionState } from './locator.ts';

export interface BrainConversionLocation {
  readonly stateRoot?: string;
}

export interface BrainConversionDatabaseAccess extends BrainConversionLocation {
  readonly nativeBinding?: string;
  readonly nativeBindingRoot?: string;
}

export interface BrainConversionReleaseOwner {
  readonly localBrainId: string | null;
  readonly cloudProjectId: string;
  readonly attemptId: string;
}

export interface BrainConversionOwner extends BrainConversionReleaseOwner {
  readonly localBrainId: string;
}

export interface BrainConversionTarget extends BrainConversionOwner {
  readonly projectUrl: string;
}

export type BrainConversionRelease = 'cleared' | 'pending';

export type MarkBrainConversionOptions = BrainConversionDatabaseAccess & BrainConversionTarget;

export class BrainConvertedError extends Error {
  readonly code = LOCAL_BRAIN_OPEN_ERROR_CODES.converted;
  readonly folder: string;
  readonly conversion: BrainConversion;

  constructor(folder: string, conversion: BrainConversion) {
    super(
      conversion.state === 'converted'
        ? `${folder} moved to OpenKnowledge Cloud (${conversion.projectUrl}); it no longer opens as a local brain.`
        : `${folder} is moving to OpenKnowledge Cloud (${conversion.projectUrl}); it cannot open as a local brain until the move finishes or is undone.`,
    );
    this.name = 'BrainConvertedError';
    this.folder = folder;
    this.conversion = conversion;
  }
}

function stateRootFor(root: string, location: BrainConversionLocation): string {
  return resolve(location.stateRoot ?? folderStateRoot(root));
}

function nativeBindingFor(options: BrainConversionDatabaseAccess): string | undefined {
  if (options.nativeBinding && options.nativeBindingRoot)
    throw new Error('Choose one native binding source');
  return options.nativeBindingRoot
    ? resolveCurrentNativeBinding(options.nativeBindingRoot)
    : options.nativeBinding;
}

export async function readBrainConversion(
  root: string,
  location: BrainConversionDatabaseAccess & { readonly localBrainId?: string } = {},
): Promise<BrainConversionStatus | null> {
  const stateRoot = stateRootFor(root, location);
  return location.localBrainId === undefined
    ? directoryConversionSync(root, stateRoot, LOCATOR_VERSION_CEILING, nativeBindingFor(location))
    : brainConversionStatusSync(root, stateRoot, LOCATOR_VERSION_CEILING, location.localBrainId);
}

async function writeRecord(stateRoot: string, record: BrainConversionRecord): Promise<void> {
  const directory = recordsDirectory(stateRoot);
  await tracedMkdir(directory, { recursive: true, mode: 0o700 });
  const target = brainConversionRecordPath(stateRoot, record.localProjectId);
  const temporary = join(directory, `.record-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, `${JSON.stringify(record)}\n`, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  try {
    await tracedRename(temporary, target, async () => {
      publishFile(temporary, target, true);
    });
  } finally {
    await tracedRm(temporary, { force: true });
  }
}

export function ownsBrainConversion(
  owner: BrainConversionReleaseOwner,
  mark: BrainConversion,
): boolean {
  return owner.attemptId === mark.attemptId && owner.cloudProjectId === mark.cloudProjectId;
}

export async function withBrainConversionLock<T>(
  config: { readonly folder: string; readonly stateDir: string; readonly projectId: string },
  work: () => Promise<T>,
): Promise<T> {
  const lock = FolderLock.acquireBrain(config);
  try {
    return await work();
  } finally {
    lock.release();
  }
}

interface ConvertibleRoot extends ConversionFolder {
  readonly locator: BrainLocator;
  readonly databasePath: string;
}

function verifiedBinding(target: ConvertibleRoot) {
  const { identity, locator } = target;
  const binding = readConversionBinding(target, locator.projectId, locator.generation);
  if (binding && !binding.ok) throw new Error(binding.detail);
  if (
    !binding ||
    (binding.comparison !== 'full-match' &&
      (binding.comparison !== 'same-without-second-part' ||
        binding.rootIdentity.device !== identity.device))
  )
    throw new Error('The folder no longer matches the local brain binding');
  return {
    state: binding.state,
    device: binding.rootIdentity.device,
    rootPath: binding.rootIdentity.path,
  };
}

async function setBindingState(target: ConvertibleRoot, state: 'active' | 'paused'): Promise<void> {
  const { databasePath, nativeBinding, locator } = target;
  const db = openNodeSqliteDb(databasePath, { fileMustExist: true, nativeBinding });
  try {
    const { brainId } = await readStoredBrainNames(db);
    await db.transaction((tx) => {
      const { rows } = tx.query(
        `UPDATE local_projection_bindings SET state = ?
         WHERE binding_id = ? AND ${brainId} = ? AND generation = ? AND state IN ('active', 'paused')
         RETURNING binding_id`,
        [state, locator.projectId, locator.projectId, locator.generation],
      );
      if (rows.length !== 1) throw new Error('The local brain binding changed');
    });
    await refreshBrainSummary(db, locator.projectId);
  } finally {
    db.close();
  }
}

interface FolderHold extends ConvertibleRoot {
  readonly mark: BrainConversion | undefined;
  readonly binding: 'active' | 'paused';
  readonly releasing: boolean;
  readonly legacyPaths: readonly string[];
}

function readFolderHold(target: ConvertibleRoot, owner: BrainConversionReleaseOwner): FolderHold {
  const { locator, identity, stateRoot } = target;
  if (owner.localBrainId !== null && locator.projectId !== owner.localBrainId)
    throw new Error('The original local brain is not at this folder');
  const { state: binding, device, rootPath } = verifiedBinding(target);
  const { current, legacy } = recordsForMutation(stateRoot, locator.projectId, [
    identity.path,
    rootPath,
  ]);
  const records = legacy.map(({ record }) => record);
  if (current) records.unshift(current);
  for (const record of records) {
    if (
      record.inode !== identity.inode ||
      (record.generation === undefined
        ? record.device !== identity.device && record.device !== device
        : record.generation !== locator.generation)
    )
      throw new Error('A Cloud move belongs to a different folder binding');
  }
  const marks = locator.conversion ? [...records, locator.conversion] : records;
  const mark = marks.find((item) => item.state === 'converted') ?? marks[0];
  for (const item of marks) {
    if (
      !ownsBrainConversion(owner, item) ||
      currentCloudBrainUrl(item.projectUrl) !== currentCloudBrainUrl(mark.projectUrl)
    )
      throw new BrainConvertedError(identity.path, item);
  }
  if (!mark && owner.localBrainId === null)
    throw new Error('Cannot establish ownership of the local brain hold');
  if (mark?.state !== 'converted' && binding !== 'active')
    throw new Error('The folder binding is paused by another operation');
  return {
    ...target,
    binding,
    mark,
    releasing: current?.releasing === true,
    legacyPaths: legacy.map(({ path }) => path),
  };
}

async function returnLocator(
  { identity, stateRoot, nativeBinding, locator }: ConvertibleRoot,
  occupant: BrainLocator | null,
): Promise<void> {
  const restore = () => restoreSetAsideLocator(identity, locator, LOCATOR_VERSION_CEILING);
  if (!occupant) return restore();
  const { projectId } = occupant;
  await withBrainConversionLock(
    { folder: identity.path, stateDir: stateRoot, projectId },
    async () => {
      const database = brainDatabasePath(stateRoot, projectId);
      const states = ['active', 'paused'] as const;
      if (activeBinding(database, projectId, nativeBinding, identity, states).state !== 'replaced')
        throw new Error('Another local brain is at this folder');
      await restore();
    },
  );
}

async function withFolderHold<T>(
  root: string,
  options: BrainConversionDatabaseAccess & BrainConversionReleaseOwner,
  work: (target: FolderHold) => Promise<T>,
): Promise<T> {
  const nativeBinding = nativeBindingFor(options);
  const stateRoot = stateRootFor(root, options);
  const lock = FolderLock.acquire({ folder: root, stateDir: stateRoot });
  try {
    const identity = await identifyRoot(lock.folder);
    const current = await readBrainLocator(identity, LOCATOR_VERSION_CEILING);
    const setAside =
      options.localBrainId !== null && current?.projectId !== options.localBrainId
        ? await readSetAsideLocator(identity, options.localBrainId, LOCATOR_VERSION_CEILING)
        : null;
    const locator = setAside ?? current;
    if (!locator) throw new Error('The local brain locator is missing');
    const { projectId } = locator;
    const target = {
      identity,
      stateRoot,
      locator,
      databasePath: brainDatabasePath(stateRoot, projectId),
      nativeBinding,
    };
    return await withBrainConversionLock(
      { folder: identity.path, stateDir: stateRoot, projectId },
      async () => {
        const hold = readFolderHold(target, options);
        if (setAside) await returnLocator(target, current);
        return work(hold);
      },
    );
  } finally {
    lock.release();
  }
}

export async function assertConvertingFolder(
  target: ConversionFolder,
  owner: BrainConversionOwner,
): Promise<void> {
  const locator = await readBrainLocator(target.identity, LOCATOR_VERSION_CEILING);
  if (!locator) throw new Error('The local brain locator is missing');
  const databasePath = brainDatabasePath(target.stateRoot, locator.projectId);
  const hold = readFolderHold({ ...target, locator, databasePath }, owner);
  if (
    hold.releasing ||
    hold.mark?.state !== 'converting' ||
    locator.conversion?.state !== 'converting'
  )
    throw new Error('The Cloud move no longer holds this brain');
}

export function withConvertedFolder<T>(
  root: string,
  options: BrainConversionDatabaseAccess & BrainConversionOwner,
  work: () => Promise<T>,
): Promise<T> {
  return withFolderHold(root, options, async (hold) => {
    if (
      hold.releasing ||
      hold.binding !== 'paused' ||
      hold.locator.conversion?.state !== 'converted'
    )
      throw new Error('The Cloud move has not finished on this folder');
    await assertRootIdentity(hold.identity);
    const result = await work();
    await assertRootIdentity(hold.identity);
    return result;
  });
}

async function publishHold(target: FolderHold, conversion: BrainConversion, releasing: boolean) {
  const { identity, locator, stateRoot } = target;
  const record: BrainConversionRecord = {
    version: 1,
    ...conversion,
    root: identity.path,
    device: identity.device,
    inode: identity.inode,
    localProjectId: locator.projectId,
    generation: locator.generation,
    ...(releasing ? { releasing: true } : {}),
  };
  await assertRootIdentity(identity);
  await writeRecord(stateRoot, record);
  for (const path of target.legacyPaths) await tracedRm(path, { force: true });
  return record;
}

async function markBrainConversion(
  root: string,
  state: BrainConversionState,
  options: MarkBrainConversionOptions,
): Promise<BrainConversionRecord> {
  for (const [field, value] of [
    ['projectUrl', options.projectUrl],
    ['cloudProjectId', options.cloudProjectId],
    ['attemptId', options.attemptId],
    ['localBrainId', options.localBrainId],
  ] as const)
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096)
      throw new Error(`A conversion needs a ${field}`);
  return withFolderHold(root, options, async (target) => {
    const { mark, identity, locator } = target;
    if (
      mark &&
      (currentCloudBrainUrl(mark.projectUrl) !== currentCloudBrainUrl(options.projectUrl) ||
        target.releasing ||
        (mark.state === 'converted' && state === 'converting'))
    )
      throw new BrainConvertedError(identity.path, mark);
    if (!mark && state === 'converted')
      throw new Error('The Cloud move no longer holds this brain');
    const record = await publishHold(
      target,
      {
        state,
        projectUrl: options.projectUrl,
        cloudProjectId: options.cloudProjectId,
        attemptId: options.attemptId,
        at: mark?.state === state ? mark.at : new Date().toISOString(),
      },
      false,
    );
    await replaceBrainLocator(
      identity,
      locatorWithConversion(locator, conversionOf(record)),
      LOCATOR_VERSION_CEILING,
    );
    if (state === 'converted') await setBindingState(target, 'paused');
    return record;
  });
}

export function markBrainConverting(
  root: string,
  options: MarkBrainConversionOptions,
): Promise<BrainConversionRecord> {
  return markBrainConversion(root, 'converting', options);
}

export function markBrainConverted(
  root: string,
  options: MarkBrainConversionOptions,
): Promise<BrainConversionRecord> {
  return markBrainConversion(root, 'converted', options);
}

export async function clearBrainConversion(
  root: string,
  options: BrainConversionDatabaseAccess & BrainConversionReleaseOwner,
): Promise<BrainConversionRelease> {
  try {
    return await withFolderHold<BrainConversionRelease>(root, options, async (target) => {
      const { identity, locator, stateRoot, mark } = target;
      if (!mark) return 'cleared';
      await publishHold(target, conversionOf(mark), true);
      await setBindingState(target, 'active');
      if (locator.conversion)
        await replaceBrainLocator(
          identity,
          locatorWithConversion(locator, null),
          LOCATOR_VERSION_CEILING,
        );
      const restored = await readBrainLocator(identity, LOCATOR_VERSION_CEILING);
      if (
        !restored ||
        restored.projectId !== locator.projectId ||
        restored.generation !== locator.generation ||
        restored.conversion ||
        verifiedBinding(target).state !== 'active'
      )
        return 'pending';
      await tracedRm(brainConversionRecordPath(stateRoot, locator.projectId), { force: true });
      const { current, legacy } = recordsForMutation(stateRoot, locator.projectId, [identity.path]);
      return !current && legacy.length === 0 ? 'cleared' : 'pending';
    });
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'cloud-move-release-pending' },
      'Could not restore the original local brain',
    );
    return 'pending';
  }
}
