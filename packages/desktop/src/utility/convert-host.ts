import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type CloudConvertWaiting,
  mergeCloudConvertWaiting,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import type {
  BrainImportBatch,
  BrainImportManifest,
} from '@inkeep/openknowledge-sqlite-storage/brain-import/format';
import { readExportText, writeCompressed } from '../shared/convert-files.ts';
import type {
  ConvertBrainRef,
  ConvertExportSummary,
  ConvertHostError,
  ConvertHostIncoming,
  ConvertHostOutgoing,
  ConvertHostRequest,
  ConvertHostResults,
  ConvertInventory,
  ConvertReceipt,
} from '../shared/convert-host-protocol.ts';
import { readSeed, type StagedFolder, seedWriter, writeSeed } from './convert-seed.ts';

interface ConvertHostParentPort {
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
  postMessage(value: ConvertHostOutgoing): void;
}

export interface ConvertHostModules {
  readonly local: typeof import('@inkeep/openknowledge-local-brain');
  readonly named: typeof import('@inkeep/openknowledge-node-sqlite-host/cloud-conversion');
  readonly daemon: typeof import('@inkeep/openknowledge-daemon');
  readonly receipt: typeof import('@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt');
  readonly records: typeof import('@inkeep/openknowledge-sqlite-storage/brain-import/records');
  readonly binding: typeof import('@inkeep/openknowledge-sqlite-storage/db/native-binding');
}

export interface ConvertHostContext {
  readonly onProgress?: ((done: number, total: number) => void) | undefined;
  readonly modules: ConvertHostModules;
  readonly nativeBindingRoot: string | undefined;
  readonly stateRoot?: string;
}

function folderOf(brain: ConvertBrainRef): string {
  if (brain.contentDir === null) throw new Error('This brain has no folder');
  return brain.contentDir;
}

function namedLocation(brain: ConvertBrainRef): { name: string; brainsRoot: string } {
  return {
    name: brain.name || basename(brain.projectDir),
    brainsRoot: dirname(brain.projectDir),
  };
}

function binding(context: ConvertHostContext): {
  nativeBindingRoot?: string;
  stateRoot?: string;
} {
  return {
    ...(context.nativeBindingRoot === undefined
      ? {}
      : { nativeBindingRoot: context.nativeBindingRoot }),
    ...(context.stateRoot === undefined ? {} : { stateRoot: context.stateRoot }),
  };
}

function nativeOnly(context: ConvertHostContext): { nativeBindingRoot?: string } {
  return context.nativeBindingRoot === undefined
    ? {}
    : { nativeBindingRoot: context.nativeBindingRoot };
}

function resolvedNativeBinding(context: ConvertHostContext): { nativeBinding?: string } {
  return context.nativeBindingRoot === undefined
    ? {}
    : {
        nativeBinding: context.modules.binding.resolveCurrentNativeBinding(
          context.nativeBindingRoot,
        ),
      };
}

async function inventory(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'inventory' }>,
): Promise<ConvertInventory> {
  const { project: brain } = request;
  if (brain.kind === 'folder') {
    const result = await context.modules.local.inventoryLocalBrainForCloud({
      contentDir: folderOf(brain),
      projectDir: brain.projectDir,
      maxFileBytes: request.maxFileBytes,
      ...binding(context),
    });
    return {
      ...inventorySummary(result),
      localBrainId: result.localProjectId,
      waiting: result.waiting,
      settings: result.settings,
    };
  }
  const result = await context.modules.named.inventoryNamedBrainForCloud({
    ...namedLocation(brain),
    ...nativeOnly(context),
  });
  return {
    ...inventorySummary(result),
    localBrainId: result.localBrainId,
    waiting: [],
    settings: result.settings,
  };
}

type InventorySummary = Omit<ConvertInventory, 'settings' | 'waiting' | 'localBrainId'>;

function inventorySummary(result: InventorySummary): InventorySummary {
  return {
    latestSpaceBytes: result.latestSpaceBytes,
    historySpaceBytes: result.historySpaceBytes,
    projectName: result.projectName,
    projectDescription: result.projectDescription,
    counts: result.counts,
    privateCommentsFromOthers: result.privateCommentsFromOthers,
    readOnlyPages: result.readOnlyPages,
    staysLocal: result.staysLocal,
    blockers: result.blockers,
  };
}

interface ExportedBrain {
  readonly documentStorage: number;
  readonly manifest: BrainImportManifest;
  readonly batches: readonly string[];
  readonly settings: ConvertExportSummary['settings'];
  readonly attachments: ConvertExportSummary['attachments'];
  readonly waiting: CloudConvertWaiting;
  readonly folder: StagedFolder | null;
}

async function* readBatches(context: ConvertHostContext, files: readonly string[]) {
  for (const file of files)
    yield context.modules.records.ImportBatchCodec.parse(JSON.parse(await readExportText(file)));
}

async function exportFromSource(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'export' }>,
): Promise<ExportedBrain> {
  const { project: brain, localBrainId, attemptId, cloudProjectId } = request;
  const conversionOwner = { localBrainId, attemptId, cloudProjectId };
  const { outDir } = request;
  let batchNumber = 0;
  let prepared = false;
  async function prepare() {
    if (prepared) return;
    await mkdir(outDir, { recursive: true });
    prepared = true;
  }
  async function writeBatch(batch: BrainImportBatch) {
    await prepare();
    const file = join(outDir, `batch-${String(++batchNumber).padStart(6, '0')}.json.zst`);
    await writeCompressed(
      file,
      JSON.stringify(context.modules.records.ImportBatchCodec.encode(batch)),
    );
    return file;
  }
  const stage = seedWriter(outDir);
  if (brain.kind === 'folder') {
    const exported = await context.modules.local.exportLocalBrainForCloud(
      {
        contentDir: folderOf(brain),
        projectDir: brain.projectDir,
        conversionOwner,
        ownerLocalIds: request.ownerLocalIds,
        include: request.include,
        maxFileBytes: request.maxFileBytes,
        ...binding(context),
      },
      {
        onProgress: context.onProgress,
        writeBatch,
        writeBytes: async (bytes) => {
          await prepare();
          return stage(bytes);
        },
      },
    );
    if (exported.localProjectId !== request.localBrainId)
      throw new Error('The local brain changed during export');
    return {
      documentStorage: exported.documentStorage,
      manifest: exported.manifest,
      batches: exported.batches,
      settings: exported.settings,
      attachments: exported.attachments,
      waiting: exported.waiting,
      folder: exported,
    };
  }
  let attachmentIndex = 0;
  const exported = await context.modules.named.exportNamedBrainForCloud(
    {
      ...namedLocation(brain),
      conversionOwner,
      ownerLocalIds: request.ownerLocalIds,
      include: request.include,
      ...nativeOnly(context),
    },
    {
      onProgress: context.onProgress,
      writeBatch,
      writeAttachment: async ({ relPath, bytes, sha256, contentType }) => {
        const directory = join(outDir, 'attachments');
        await mkdir(directory, { recursive: true });
        const absPath = join(directory, String(attachmentIndex++).padStart(6, '0'));
        await writeFile(absPath, bytes, { mode: 0o600 });
        return { relPath, absPath, size: bytes.byteLength, sha256, contentType };
      },
    },
  );
  if (exported.localBrainId !== request.localBrainId)
    throw new Error('The local brain changed during export');
  return {
    documentStorage: exported.documentStorage,
    manifest: exported.manifest,
    batches: exported.batches,
    settings: exported.settings,
    attachments: exported.attachments,
    waiting: [],
    folder: null,
  };
}

function assetBytes(
  attachments: ConvertExportSummary['attachments'],
  folderSyncFiles: ConvertExportSummary['folderSyncFiles'],
): number {
  const sizes = new Map(attachments.map((attachment) => [attachment.sha256, attachment.size]));
  let total = 0;
  for (const size of sizes.values()) total += size;
  for (const file of folderSyncFiles) total += file.size;
  return total;
}

async function exportBrain(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'export' }>,
): Promise<ConvertExportSummary> {
  const exported = await exportFromSource(context, request);
  const { records } = context.modules;
  const storageBytes = {
    documentStorage: exported.documentStorage,
    assetStorage: assetBytes(exported.attachments, exported.folder?.folderSyncFiles ?? []),
  };
  await mkdir(request.outDir, { recursive: true });
  const manifestFile = join(request.outDir, 'manifest.json');
  await writeFile(
    manifestFile,
    JSON.stringify(records.ImportManifestCodec.encode(exported.manifest)),
    { mode: 0o600 },
  );
  const batchFiles = exported.batches;
  const folder = exported.folder;
  const seedFile = folder === null ? null : await writeSeed(request.outDir, folder);
  return {
    manifestFile,
    batchFiles,
    attachments: exported.attachments,
    folderSyncFiles: folder?.folderSyncFiles ?? [],
    localOnlyAttachments: folder?.localOnlyAttachments ?? [],
    keptAttachments: folder?.keptAttachments ?? [],
    seedFile,
    seedDocuments: folder?.seeds.length ?? 0,
    settings: exported.settings,
    waiting: exported.waiting,
    storageBytes,
  };
}

async function expectedReceipt(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'expected-receipt' }>,
): Promise<ConvertReceipt> {
  const { records, receipt } = context.modules;
  const manifest = records.ImportManifestCodec.parse(
    JSON.parse(await readFile(request.manifestFile, 'utf8')),
  );
  return receipt.computeExpectedImportReceipt(manifest, readBatches(context, request.batchFiles), {
    ownerSubject: request.ownerSubject,
    ...resolvedNativeBinding(context),
  });
}

async function seed(
  context: ConvertHostContext,
  request: Extract<ConvertHostRequest, { kind: 'seed' }>,
): Promise<ConvertHostResults['seed']> {
  const parsed = await readSeed(request.seedFile, context.onProgress);
  const result = await context.modules.local.withConvertedFolder(
    request.folder,
    {
      ...binding(context),
      localBrainId: request.localBrainId,
      cloudProjectId: request.cloudProjectId,
      attemptId: request.attemptId,
    },
    () =>
      context.modules.daemon.seedImportedBinding({
        stateDir: request.stateDir,
        workspaceId: request.workspaceId,
        folder: request.folder,
        attemptId: request.attemptId,
        documents: parsed.documents,
        assets: request.assets.map((asset) => ({
          relPath: asset.relPath,
          sha256: asset.sha256,
          byteLength: asset.byteLength,
          ...(asset.assetId === null ? {} : { assetId: asset.assetId }),
        })),
        links: parsed.links,
        stranded: parsed.stranded,
        localOnly: request.localOnly,
        keptAttachments: request.keptAttachments,
      }),
  );
  const protectedPaths = new Set(result.stranded);
  const held = new Set(result.documents.held);
  return {
    seededDocuments: result.documents.seeded.length,
    seededAssets: result.assets.seeded.length,
    changedDocuments: result.documents.changedSinceSnapshot.length,
    held: result.documents.held,
    holdsNotCarried: parsed.held.filter((path) => !held.has(path)),
    notConnected: context.modules.local.notConnectedBySeed(result.documents),
    stranded: mergeCloudConvertWaiting(
      [],
      parsed.stranded
        .filter((file) => protectedPaths.has(file.relPath))
        .map((file) => ({ cause: file.hold, paths: [file.relPath] })),
    ),
  };
}

export async function handleConvertHostRequest(
  context: ConvertHostContext,
  request: ConvertHostRequest,
): Promise<unknown> {
  const { local, named } = context.modules;
  switch (request.kind) {
    case 'inventory':
      return inventory(context, request);
    case 'owner-ids': {
      const { project: brain } = request;
      const owner =
        brain.kind === 'folder'
          ? await local.readOwnerLocalIdsForCloud({
              projectDir: brain.projectDir,
              contentDir: folderOf(brain),
            })
          : await named.readNamedBrainOwnerLocalIdsForCloud(namedLocation(brain));
      return { ids: [...owner.ids] };
    }
    case 'mark': {
      const target = {
        localBrainId: request.localBrainId,
        projectUrl: request.projectUrl,
        cloudProjectId: request.cloudProjectId,
        attemptId: request.attemptId,
      };
      const { project: brain } = request;
      if (brain.kind === 'folder') {
        const options = { ...target, ...binding(context) };
        if (request.state === 'converting')
          await local.markBrainConverting(folderOf(brain), options);
        else await local.markBrainConverted(folderOf(brain), options);
      } else {
        const location = namedLocation(brain);
        const options = { brainsRoot: location.brainsRoot, ...target };
        if (request.state === 'converting')
          await named.markNamedBrainConverting(location.name, options);
        else await named.markNamedBrainConverted(location.name, options);
      }
      return null;
    }
    case 'clear': {
      const { project: brain, localBrainId, attemptId, cloudProjectId } = request;
      const owner = { localBrainId, attemptId, cloudProjectId };
      if (brain.kind === 'folder')
        return local.clearBrainConversion(folderOf(brain), { ...binding(context), ...owner });
      const location = namedLocation(brain);
      return named.clearNamedBrainConversion(location.name, {
        brainsRoot: location.brainsRoot,
        ...owner,
      });
    }
    case 'read-conversion': {
      const { project: brain } = request;
      const conversion =
        brain.kind === 'folder'
          ? await local.readBrainConversion(folderOf(brain), binding(context))
          : await named.readNamedBrainConversionStatus(namedLocation(brain).name, {
              brainsRoot: namedLocation(brain).brainsRoot,
            });
      if (conversion === null) return null;
      const localBrainId =
        'localProjectId' in conversion ? conversion.localProjectId : conversion.localBrainId;
      if (localBrainId === null) return null;
      return {
        localBrainId,
        state: conversion.state,
        projectUrl: conversion.projectUrl,
        cloudProjectId: conversion.cloudProjectId,
        attemptId: conversion.attemptId,
      };
    }
    case 'export':
      return exportBrain(context, request);
    case 'expected-receipt':
      return expectedReceipt(context, request);
    case 'seed':
      return seed(context, request);
  }
}

function describeError(err: unknown): ConvertHostError {
  if (err instanceof Error) {
    const code = 'code' in err ? err.code : null;
    if (
      code === 'ERR_SQLITE_ERROR' &&
      'errcode' in err &&
      typeof err.errcode === 'number' &&
      (err.errcode & 0xff) === 13
    )
      return { name: err.name, message: err.message, code: 'SQLITE_FULL' };
    return {
      name: err.name,
      message: err.message,
      code: typeof code === 'string' ? code : null,
      ...('gitFolder' in err && typeof err.gitFolder === 'string' && { gitFolder: err.gitFolder }),
    };
  }
  return { name: 'Error', message: String(err), code: null };
}

export function setupConvertHost(deps: {
  readonly parentPort: ConvertHostParentPort;
  readonly loadModules: () => Promise<ConvertHostModules>;
  readonly nativeBindingRoot: string | undefined;
  readonly exit: (code: number) => void;
}): void {
  let modules: Promise<ConvertHostModules> | null = null;
  let running = 0;
  let shutdownRequested = false;
  const finishIfIdle = () => {
    if (shutdownRequested && running === 0) deps.exit(0);
  };
  deps.parentPort.on('message', (event) => {
    const message = event.data as ConvertHostIncoming;
    if (message?.type === 'shutdown') {
      shutdownRequested = true;
      finishIfIdle();
      return;
    }
    if (message?.type !== 'request') return;
    running++;
    let lastPercent = -1;
    modules ??= deps.loadModules();
    void modules
      .then((loaded) =>
        handleConvertHostRequest(
          {
            modules: loaded,
            onProgress(done, total) {
              const percent = Math.floor((done * 100) / total);
              if (percent === lastPercent) return;
              lastPercent = percent;
              deps.parentPort.postMessage({ type: 'progress', id: message.id, done, total });
            },
            nativeBindingRoot: message.nativeBindingRoot ?? deps.nativeBindingRoot,
          },
          message.request,
        ),
      )
      .then(
        (result) =>
          deps.parentPort.postMessage({ type: 'response', id: message.id, ok: true, result }),
        (err: unknown) =>
          deps.parentPort.postMessage({
            type: 'response',
            id: message.id,
            ok: false,
            error: describeError(err),
          }),
      )
      .finally(() => {
        running--;
        finishIfIdle();
      });
  });
}

function electronNativeBindingRoot(): string | undefined {
  if (!process.versions.electron) return undefined;
  const require = createRequire(import.meta.url);
  return resolve(
    dirname(require.resolve('@inkeep/openknowledge-sqlite-storage/db/native-binding')),
    '../../native',
  );
}

if ((process as NodeJS.Process & { parentPort?: unknown }).parentPort) {
  excludeWorkingDirectoryFromProgramLookup();
  setupConvertHost({
    parentPort: (process as NodeJS.Process & { parentPort: ConvertHostParentPort }).parentPort,
    loadModules: async () => ({
      local: await import('@inkeep/openknowledge-local-brain'),
      named: await import('@inkeep/openknowledge-node-sqlite-host/cloud-conversion'),
      daemon: await import('@inkeep/openknowledge-daemon'),
      receipt: await import('@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt'),
      records: await import('@inkeep/openknowledge-sqlite-storage/brain-import/records'),
      binding: await import('@inkeep/openknowledge-sqlite-storage/db/native-binding'),
    }),
    nativeBindingRoot: electronNativeBindingRoot(),
    exit: (code) => process.exit(code),
  });
}
