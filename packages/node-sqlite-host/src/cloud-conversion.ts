import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CLOUD_INTAKE_MAX_ASSET_BYTES,
  carryLocalPrincipalId,
  currentCloudBrainUrl,
} from '@inkeep/openknowledge-core';
import type {
  CloudConvertBlocker,
  CloudConvertInclude,
  CloudConvertListedBlockerReason,
  CloudConvertPathSample,
  CloudConvertStaysLocalItem,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainConversionOwner,
  type BrainConversionRelease,
  type BrainConversionReleaseOwner,
  type CloudConversionSettings,
  chosenBrainSettings,
  liveDocuments as liveCloudDocuments,
  NO_CLOUD_EXCLUSIONS,
  ownsBrainConversion,
  pathSample,
  planCloudImport,
  preflightDocuments,
  principalFileClaimable,
  type ReplayedDocument,
  staysLocalItem,
  tooLargeFilesItem,
  withBrainConversionLock,
} from '@inkeep/openknowledge-local-brain';
import { getLogger, isProcessAlive, readServerLock } from '@inkeep/openknowledge-server';
import { assetContentTypeForPath } from '@inkeep/openknowledge-server/asset-serving';
import {
  type BrainImportBatch,
  type BrainImportManifest,
  currentMigrationTag,
  readSourceMigrationTag,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { createBrainSettingsStore } from '@inkeep/openknowledge-sqlite-storage/brain-settings-store';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  applyLocalBrainMigrations,
  type NodeBrainDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { writeJsonAtomically } from './json-file.ts';
import { type NamedBrain, type NamedBrainOptions, openNamedBrain } from './named-brain.ts';
import {
  type BrainMetadata,
  brainDirectory,
  type NamedBrainConversion,
  NamedBrainConversionSchema,
  type NamedBrainConversionTarget,
  NamedBrainConvertedError,
  namedBrainsRoot,
  readMetadata,
  readNamedBrainFiles,
} from './named-brain-metadata.ts';
import { type NativeBindingOptions, nativeBindingFor } from './native-binding.ts';

export interface NamedCloudBrainOptions extends NamedBrainOptions, NativeBindingOptions {
  readonly name: string;
}

export interface NamedCloudInventory {
  readonly latestSpaceBytes: number;
  readonly historySpaceBytes: number;
  readonly projectName: string;
  readonly projectDescription: string;
  readonly kind: 'app-only';
  readonly localBrainId: string;
  readonly counts: {
    readonly documents: number;
    readonly historyEntries: number;
    readonly comments: number;
    readonly attachments: number;
  };
  readonly privateCommentsFromOthers: number;
  readonly readOnlyPages: CloudConvertPathSample;
  readonly staysLocal: readonly CloudConvertStaysLocalItem[];
  readonly blockers: readonly CloudConvertBlocker[];
  readonly settings: CloudConversionSettings;
}

export interface NamedCloudAttachment {
  readonly relPath: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly contentType: string;
}

export interface NamedCloudExport<Batch, Attachment> {
  readonly localBrainId: string;
  readonly documentStorage: number;
  readonly manifest: BrainImportManifest;
  readonly batches: readonly Batch[];
  readonly attachments: readonly Attachment[];
  readonly settings: CloudConversionSettings;
}

export interface NamedOwnerLocalIds {
  readonly ids: string[];
}

function readSettings(db: BrainDb, brainId: string): Promise<CloudConversionSettings> {
  return chosenBrainSettings(createBrainSettingsStore({ db, brainId }));
}

async function readSettingsWithoutUpgrade(
  db: BrainDb,
  brainId: string,
): Promise<CloudConversionSettings> {
  const { rows } = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('brain_settings', 'brain_config', 'project_config')",
  );
  const tables = new Set(rows.map((row) => row.name));
  if (tables.has('brain_settings')) return readSettings(db, brainId);
  const names = await readStoredBrainNames(db);
  if (!tables.has(names.brainConfig)) return {};
  const legacy = await db.query<{ value: string }>(
    `SELECT overrides -> '$.validation.links' AS value FROM ${names.brainConfig}
     WHERE ${names.brainId} = $1 AND overrides -> '$.validation.links' IS NOT NULL`,
    [brainId],
  );
  const values = Object.fromEntries(
    legacy.rows.map((row) => ['validation.links', JSON.parse(row.value) as unknown]),
  );
  return chosenBrainSettings({
    async load() {
      return { kind: 'stored', values };
    },
  });
}

async function openForReading(brain: NamedBrain, options: NamedCloudBrainOptions) {
  const db = openNodeSqliteDb(brain.databasePath, {
    fileMustExist: true,
    nativeBinding: nativeBindingFor(options),
  });
  try {
    await db.query('PRAGMA query_only = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function blocker(reason: CloudConvertListedBlockerReason, items: readonly string[]) {
  return items.length > 0 ? [{ reason, items: [...items] }] : [];
}

async function namedOwnerIds(
  brain: NamedBrain,
  ownerLocalIds: readonly string[] | undefined,
): Promise<Set<string>> {
  if (ownerLocalIds) return new Set(ownerLocalIds);
  return new Set((await readNamedBrainOwnerLocalIdsForCloud({ name: brain.name, brain })).ids);
}

export async function inventoryNamedBrainForCloud(
  options: NamedCloudBrainOptions & { readonly ownerLocalIds?: readonly string[] },
): Promise<NamedCloudInventory> {
  const brain = await openNamedBrain(options.name, { ...options, allowConverting: true });
  const owners = await namedOwnerIds(brain, options.ownerLocalIds);
  const db = await openForReading(brain, options);
  try {
    const source = await readSourceMigrationTag(db);
    const current = currentMigrationTag();
    const newerSchema =
      source.tag !== current.tag && source.count > current.count ? [source.tag] : [];
    const pages = await preflightDocuments(
      db,
      await liveCloudDocuments(db),
      owners,
      CLOUD_INTAKE_MAX_ASSET_BYTES,
    );
    return {
      latestSpaceBytes: pages.latestSpaceBytes + pages.readOnlyBytes,
      historySpaceBytes: pages.historySpaceBytes + pages.readOnlyBytes,
      projectName: brain.name,
      projectDescription: '',
      kind: 'app-only',
      localBrainId: brain.brainId,
      counts: {
        documents: pages.stats.documents,
        historyEntries: pages.stats.historyEntries,
        comments: pages.stats.commentThreads,
        attachments: 0,
      },
      privateCommentsFromOthers: pages.stats.privateThreadsFromOthers,
      readOnlyPages: pathSample(pages.readOnlyPages),
      staysLocal: [
        ...tooLargeFilesItem(pages.tooLargePages, CLOUD_INTAKE_MAX_ASSET_BYTES),
        ...staysLocalItem('oversized-history', pages.pagesWithOversizedHistory),
        ...staysLocalItem('oversized-comments', pages.pagesWithOversizedComments),
      ],
      blockers: blocker('schema-mismatch', newerSchema),
      settings: await readSettingsWithoutUpgrade(db, brain.brainId),
    };
  } finally {
    db.close();
  }
}

function readOnlyPageFile(page: ReplayedDocument): NamedCloudAttachment {
  const bytes = new TextEncoder().encode(page.source);
  return {
    relPath: page.document.path,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    contentType: assetContentTypeForPath(page.document.path) ?? 'application/octet-stream',
  };
}

function assertNotServed(brain: NamedBrain): void {
  const lock = readServerLock(brain.lockDir);
  if (lock && lock.pid !== process.pid && isProcessAlive(lock.pid))
    throw new Error(`SQLite brain '${brain.name}' is still being served (pid ${lock.pid})`);
}

interface NamedCloudExportOptions extends NamedCloudBrainOptions {
  readonly ownerLocalIds: readonly string[];
  readonly include: CloudConvertInclude;
  readonly conversionOwner?: BrainConversionOwner;
}

interface NamedExportWriter<Batch, Attachment> {
  readonly onProgress?: ((done: number, total: number) => void) | undefined;
  readonly writeBatch: (batch: BrainImportBatch) => Promise<Batch>;
  readonly writeAttachment: (attachment: NamedCloudAttachment) => Promise<Attachment>;
}

export async function exportNamedBrainForCloud<Batch, Attachment>(
  options: NamedCloudExportOptions,
  writer: NamedExportWriter<Batch, Attachment>,
): Promise<NamedCloudExport<Batch, Attachment>> {
  const { name, conversionOwner } = options;
  if (!conversionOwner)
    return exportNamedBrain(
      await openNamedBrain(name, { ...options, allowConverting: true }),
      options,
      writer,
    );
  return withNamedHold(name, { ...options, ...conversionOwner }, async ({ brain, current }) => {
    if (current?.state !== 'converting')
      throw new Error('The Cloud move no longer holds this brain');
    return exportNamedBrain(brain, options, writer);
  });
}

async function exportNamedBrain<Batch, Attachment>(
  brain: NamedBrain,
  options: NamedCloudExportOptions,
  writer: NamedExportWriter<Batch, Attachment>,
) {
  assertNotServed(brain);
  const db: NodeBrainDb = openNodeSqliteDb(brain.databasePath, {
    fileMustExist: true,
    nativeBinding: nativeBindingFor(options),
  });
  try {
    await applyLocalBrainMigrations(db);
    const attachments: Attachment[] = [];
    const plan = await planCloudImport(db, {
      onProgress: writer.onProgress,
      writeBatch: writer.writeBatch,
      onDocument: async (page) => {
        if (page.disposition === 'attachment' && page.sourceBytes <= CLOUD_INTAKE_MAX_ASSET_BYTES)
          attachments.push(await writer.writeAttachment(readOnlyPageFile(page)));
      },
      documents: await liveCloudDocuments(db),
      exclusions: NO_CLOUD_EXCLUSIONS,
      ownerLocalIds: options.ownerLocalIds,
      include: options.include,
    });
    return {
      localBrainId: brain.brainId,
      documentStorage: plan.documentStorage,
      manifest: plan.manifest,
      batches: plan.batches,
      attachments,
      settings: options.include.settings ? await readSettings(db, brain.brainId) : {},
    };
  } finally {
    db.close();
  }
}

export async function readNamedBrainOwnerLocalIdsForCloud(options: {
  readonly name: string;
  readonly brainsRoot?: string;
  readonly brain?: NamedBrain;
}): Promise<NamedOwnerLocalIds> {
  const brain =
    options.brain ??
    (await openNamedBrain(options.name, {
      ...(options.brainsRoot !== undefined ? { brainsRoot: options.brainsRoot } : {}),
      allowConverting: true,
    }));
  const path = join(brain.lockDir, 'principal.json');
  let id: string | null = null;
  try {
    const stored = JSON.parse(await readFile(path, 'utf8')) as { id?: unknown };
    id = typeof stored.id === 'string' ? carryLocalPrincipalId(stored.id) : null;
  } catch {
    return { ids: [] };
  }
  if (id === null) return { ids: [] };
  return (await principalFileClaimable(brain.directory, path)) ? { ids: [id] } : { ids: [] };
}

export async function readNamedBrainConversionStatus(name: string, options: NamedBrainOptions) {
  const { metadata } = await readMetadata(name, options);
  return metadata.version === 2
    ? { ...metadata.conversion, localBrainId: metadata.projectId }
    : null;
}

async function withNamedHold<T>(
  name: string,
  owner: NamedBrainOptions & BrainConversionReleaseOwner,
  work: (hold: {
    brain: NamedBrain;
    current: NamedBrainConversion | null;
    metadataPath: string;
  }) => Promise<T>,
): Promise<T> {
  const directory = brainDirectory(name, owner);
  const projectId =
    owner.localBrainId === null
      ? (await readMetadata(name, owner)).metadata.projectId
      : owner.localBrainId;
  return withBrainConversionLock(
    { folder: directory, stateDir: join(namedBrainsRoot(owner), '.conversion'), projectId },
    async () => {
      const { metadata, metadataPath } = await readMetadata(name, owner);
      if (metadata.projectId !== projectId)
        throw new Error('The original local brain is no longer here');
      const current = metadata.version === 2 ? metadata.conversion : null;
      if (current && !ownsBrainConversion(owner, current))
        throw new NamedBrainConvertedError(name, directory, current);
      if (!current && owner.localBrainId === null)
        throw new Error('The Cloud move no longer holds this brain');
      return work({ brain: await readNamedBrainFiles(directory, metadata), current, metadataPath });
    },
  );
}

async function changeNamedHold(
  name: string,
  options: NamedBrainOptions & BrainConversionReleaseOwner,
  next: NamedBrainConversion | null,
): Promise<void> {
  await withNamedHold(name, options, async ({ brain, current, metadataPath }) => {
    if (
      current &&
      next &&
      (currentCloudBrainUrl(current.projectUrl) !== currentCloudBrainUrl(next.projectUrl) ||
        (current.state === 'converted' && next.state === 'converting'))
    )
      throw new NamedBrainConvertedError(name, brain.directory, current);
    if (!current && next?.state === 'converted')
      throw new Error('The Cloud move no longer holds this brain');
    if (!current && !next) return;
    const projectId = brain.brainId;
    const updated: BrainMetadata = next
      ? { version: 2, name, projectId, conversion: next }
      : { version: 1, name, projectId };
    await writeJsonAtomically(metadataPath, updated, async () => {
      const latest = await readMetadata(name, options);
      if (latest.metadata.projectId !== projectId)
        throw new Error('The local brain changed during the Cloud move');
    });
    if (!next && (await openNamedBrain(name, options)).brainId !== projectId)
      throw new Error('The local brain changed during release');
  });
}

async function markNamedBrainConversion(
  name: string,
  state: NamedBrainConversion['state'],
  options: NamedBrainOptions & NamedBrainConversionTarget,
): Promise<NamedBrainConversion> {
  const conversion = NamedBrainConversionSchema.parse({
    state,
    projectUrl: options.projectUrl,
    cloudProjectId: options.cloudProjectId,
    attemptId: options.attemptId,
    at: new Date().toISOString(),
  });
  await changeNamedHold(name, options, conversion);
  return conversion;
}

export function markNamedBrainConverting(
  name: string,
  options: NamedBrainOptions & NamedBrainConversionTarget,
): Promise<NamedBrainConversion> {
  return markNamedBrainConversion(name, 'converting', options);
}

export function markNamedBrainConverted(
  name: string,
  options: NamedBrainOptions & NamedBrainConversionTarget,
): Promise<NamedBrainConversion> {
  return markNamedBrainConversion(name, 'converted', options);
}

export async function clearNamedBrainConversion(
  name: string,
  options: NamedBrainOptions & BrainConversionReleaseOwner,
): Promise<BrainConversionRelease> {
  try {
    await changeNamedHold(name, options, null);
    return 'cleared';
  } catch (error) {
    getLogger('named-brain').warn(
      { err: error, outcome: 'cloud-move-release-pending' },
      'Could not restore the original local brain',
    );
    return 'pending';
  }
}

export { readNamedBrainConversion } from './named-brain-metadata.ts';
