import { resolve } from 'node:path';
import type {
  CloudConvertInclude,
  CloudConvertWaiting,
  CloudConvertWaitingCause,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainSettingsFile, LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import { getLogger, readSkillBaseline } from '@inkeep/openknowledge-server';
import type {
  BrainImportBatch,
  BrainImportManifest,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { isImportablePath } from '@inkeep/openknowledge-sqlite-storage/brain-import/names';
import {
  bindingWorkspaceId,
  cloudExclusions,
  docMappings,
  excludedCloudFolder,
  keptDocuments,
  type LiveFolder,
  liveDocuments,
  liveFolders,
  type NativeBindingChoice,
  openBrainDatabaseForReading,
  planCloudImport,
  unresolvedCustodyRows,
} from './cloud-database.ts';
import { fileMayBeAt, pageFileReader, syncedBase } from './cloud-page-files.ts';
import {
  type CloudConversionSettings,
  type CloudExportAttachment,
  type CloudFolderSyncFile,
  chosenBrainSettings,
  cloudFold,
  cloudUploadScope,
  describeAttachments,
  isOversizedPageFile,
  pageFilesOffTheFileLane,
  scanFolderForCloud,
} from './cloud-scan.ts';
import {
  heldDocumentCause,
  heldFilePaths,
  moveNameClashes,
  type PageFileObservation,
  pageHolds,
  stillWaitingAfterMove,
  type WaitingRow,
  waitingPages,
} from './cloud-waiting.ts';
import type { BrainConversionOwner } from './conversion.ts';
import { identifyRoot } from './inventory.ts';
import { readBrainLocator } from './locator.ts';
import { openLocalBrainRuntime } from './runtime.ts';
import { brainDatabasePath, folderStateRoot } from './state-root.ts';

export interface ExportLocalBrainOptions extends NativeBindingChoice {
  readonly conversionOwner?: BrainConversionOwner;
  readonly contentDir: string;
  readonly projectDir: string;
  readonly stateRoot?: string;
  readonly ownerLocalIds: readonly string[];
  readonly include: CloudConvertInclude;
  readonly maxFileBytes: number;
}

export interface CloudExportSeed<Bytes = Uint8Array> {
  readonly relPath: string;
  readonly documentPath: string;
  readonly docId: string;
  readonly replicaUpdate: Bytes;
  readonly baseBytes: Bytes;
  readonly hold?: CloudConvertWaitingCause;
  readonly deletedOnDisk?: boolean;
}

export interface CloudExportLink {
  readonly relPath: string;
  readonly target: string;
}

export interface CloudExportStranded {
  readonly relPath: string;
  readonly hold: CloudConvertWaitingCause;
}

export interface CloudExportWriter<Batch, Bytes> {
  readonly onProgress?: ((done: number, total: number) => void) | undefined;
  readonly writeBatch: (batch: BrainImportBatch) => Promise<Batch>;
  readonly writeBytes: (bytes: Uint8Array) => Promise<Bytes>;
}

export interface CloudConversionExport<Batch = BrainImportBatch, Bytes = Uint8Array> {
  readonly localProjectId: string;
  readonly documentStorage: number;
  readonly manifest: BrainImportManifest;
  readonly batches: readonly Batch[];
  readonly attachments: readonly CloudExportAttachment[];
  readonly folderSyncFiles: readonly CloudFolderSyncFile[];
  readonly localOnlyAttachments: readonly string[];
  readonly keptAttachments: readonly string[];
  readonly seeds: readonly CloudExportSeed<Bytes>[];
  readonly stranded: readonly CloudExportStranded[];
  readonly links: readonly CloudExportLink[];
  readonly settings: CloudConversionSettings;
  readonly waiting: CloudConvertWaiting;
}

function exportedLinks(
  batches: readonly BrainImportBatch[],
  folders: readonly LiveFolder[],
): CloudExportLink[] {
  const folderPaths = new Map(folders.map((folder) => [folder.folderId, folder.path]));
  return batches
    .filter((batch) => batch.table === 'symlinks')
    .flatMap((batch) => batch.rows)
    .map((row) => {
      const parent = typeof row.parent_folder_id === 'string' ? row.parent_folder_id : null;
      const name = String(row.name);
      return {
        relPath: parent === null ? name : `${folderPaths.get(parent)}/${name}`,
        target: String(row.target),
      };
    })
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

interface StagedPage<Bytes> {
  readonly file: PageFileObservation;
  readonly documentPath: string;
  readonly replicaUpdate: Bytes;
  readonly source: Bytes;
  readonly synced: Bytes | undefined;
}

function seedsFor<Bytes>(
  staged: readonly StagedPage<Bytes>[],
  holds: ReadonlyMap<string, CloudConvertWaitingCause>,
): CloudExportSeed<Bytes>[] {
  const seeds: CloudExportSeed<Bytes>[] = [];
  for (const { file, documentPath, replicaUpdate, source, synced } of staged) {
    const seed = { relPath: file.path, documentPath, docId: file.docId, replicaUpdate };
    const hold = holds.get(file.docId);
    if (hold !== undefined)
      seeds.push({
        ...seed,
        baseBytes: source,
        hold,
        ...(file.onDisk.kind === 'missing' ? { deletedOnDisk: true } : {}),
      });
    else if (file.onDisk.kind === 'file') seeds.push({ ...seed, baseBytes: synced ?? source });
  }
  return seeds.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

async function documentsHeldBeforeTheMove(
  options: ExportLocalBrainOptions,
): Promise<ReadonlySet<string>> {
  const root = await identifyRoot(options.contentDir);
  const locator = await readBrainLocator(root, LOCATOR_VERSION_CEILING);
  if (locator === null) return new Set();
  const db = await openBrainDatabaseForReading(
    brainDatabasePath(resolve(options.stateRoot ?? folderStateRoot(root.path)), locator.projectId),
    options,
  );
  try {
    const rows = await unresolvedCustodyRows(db, locator.projectId, await liveDocuments(db));
    return new Set(rows.map((row) => row.docId));
  } finally {
    db.close();
  }
}

async function strandedFiles(
  folder: string,
  held: ReadonlySet<string>,
  mapped: ReadonlyMap<string, string>,
  pageFiles: readonly PageFileObservation[],
  leftOut: ReadonlySet<string>,
  rows: readonly WaitingRow[],
  pageAt: ReadonlyMap<string, string>,
): Promise<CloudExportStranded[]> {
  const observedAt = new Map(pageFiles.map((file) => [file.docId, file]));
  const pagePaths = new Set(pageFiles.map((file) => file.path));
  const stranded: CloudExportStranded[] = [];
  for (const docId of held) {
    const relPath = mapped.get(docId);
    const pageHold = heldDocumentCause(rows, docId);
    if (relPath === undefined || pageHold === null) continue;
    const hold =
      pageAt.get(docId)?.normalize('NFC') === relPath.normalize('NFC')
        ? pageHold
        : 'left-at-old-name';
    const observed = observedAt.get(docId);
    if (
      observed !== undefined &&
      cloudFold(observed.path) === cloudFold(relPath) &&
      (observed.mapped || observed.onDisk.kind !== 'missing')
    )
      continue;
    if (pagePaths.has(relPath) || leftOut.has(relPath)) continue;
    if (await fileMayBeAt(folder, relPath)) stranded.push({ relPath, hold });
  }
  return stranded.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

export async function exportLocalBrainForCloud<Batch, Bytes>(
  options: ExportLocalBrainOptions,
  writer: CloudExportWriter<Batch, Bytes>,
): Promise<CloudConversionExport<Batch, Bytes>> {
  const brainDir = resolve(options.projectDir);
  const failures: unknown[] = [];
  const held = await documentsHeldBeforeTheMove(options);
  const runtime = await openLocalBrainRuntime({
    folder: options.contentDir,
    projectDir: brainDir,
    ...(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}),
    ...(options.nativeBinding !== undefined ? { nativeBinding: options.nativeBinding } : {}),
    ...(options.nativeBindingRoot !== undefined
      ? { nativeBindingRoot: options.nativeBindingRoot }
      : {}),
    allowConverting: true,
    ...(options.conversionOwner ? { conversionOwner: options.conversionOwner } : {}),
    holdDocument: (docId) => held.has(docId),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => failures.push(error),
  });
  try {
    const uploadScope = cloudUploadScope(runtime.project.folder, { projectDir: brainDir });
    const tolerate = (path: string): boolean => {
      if (excludedCloudFolder(path, uploadScope)) return true;
      return (
        /\.mdx?$/i.test(path) &&
        (!uploadScope.admitsDocument(path) || uploadScope.route(path).route === 'file')
      );
    };
    return await runtime.files.withSettlePass(
      async (pass): Promise<CloudConversionExport<Batch, Bytes>> => {
        if (failures.length > 0) throw failures[0];
        const db = runtime.project.db;
        const folder = runtime.project.folder;
        const scope = cloudUploadScope(folder, { projectDir: brainDir });
        const scan = await scanFolderForCloud(folder, {
          projectDir: brainDir,
          maxFileBytes: options.maxFileBytes,
        });
        const allDocuments = await liveDocuments(db);
        const folders = await liveFolders(db);
        const workspaceId = await bindingWorkspaceId(db, runtime.project.bindingId);
        const mapped = await docMappings(db, workspaceId);
        const heldFiles = heldFilePaths(held, mapped, allDocuments);
        const offTheFileLane = await pageFilesOffTheFileLane(
          folder,
          scan.attachments,
          new Set(allDocuments.map((doc) => doc.path)),
        );
        const pageLane = new Set([...offTheFileLane.nonUtf8, ...offTheFileLane.unavailable]);
        const files = scan.attachments.filter(
          (attachment) => !pageLane.has(attachment.relPath) && !heldFiles.has(attachment.relPath),
        );
        const movingFiles = files.filter(
          (attachment) => options.include.attachments || isOversizedPageFile(attachment, scope),
        );
        const keptAttachments = files
          .filter((attachment) => !movingFiles.includes(attachment))
          .map((attachment) => attachment.relPath);
        const notHeld = (relPath: string): boolean => !heldFiles.has(relPath);
        const localOnlyAttachments = [
          ...scan.tooLarge.filter(notHeld),
          ...scan.unstorableNames,
        ].sort();
        const exclusions = await cloudExclusions(db, allDocuments, folders, scope, {
          kept: movingFiles.map((attachment) => attachment.relPath).concat(scan.skillLinks),
          local: [...localOnlyAttachments.filter(notHeld), ...keptAttachments],
        });
        const leftOut = [...exclusions.documentPaths, ...exclusions.unstorableNames];
        const pageFiles: PageFileObservation[] = [];
        const staged: StagedPage<Bytes>[] = [];
        const readPage = pageFileReader(folder, mapped);
        const links: BrainImportBatch[] = [];
        const plan = await planCloudImport(db, {
          onProgress: writer.onProgress,
          includeBaseline: async (baselineRef, folders) => {
            const baseline = await readSkillBaseline(runtime.storage.historyStore, {
              baselineRef,
            }).catch((err: unknown) => {
              getLogger('local-brain').warn(
                { err, outcome: 'skill-version-stays-local', baselineRef, folders },
                'Could not read the stored skill version. The skill will move to Cloud without Revert.',
              );
            });
            if (baseline?.ok !== true) return false;
            const { path: recordedIn, files: stored } = baseline;
            return (
              !stored.some(({ path }) => scope.isIgnoredByRules(`${recordedIn}/${path}`, 'file')) &&
              folders.every((folder) =>
                stored.every(
                  ({ path, bytes }) =>
                    isImportablePath(`${folder}/${path}`, 'other') &&
                    scope.route(`${folder}/${path}`, bytes).route !== 'out-of-scope',
                ),
              )
            );
          },
          writeBatch: async (batch) => {
            if (batch.table === 'symlinks') links.push(batch);
            return writer.writeBatch(batch);
          },
          onDocument: async (page) => {
            if (page.disposition === 'attachment') return;
            const { observation: file, bytes } = await readPage(page);
            pageFiles.push(file);
            if (file.onDisk.kind === 'symlink' || file.onDisk.kind === 'other') return;
            const synced = await syncedBase(db, workspaceId, file, bytes);
            staged.push({
              file,
              documentPath: page.document.path,
              replicaUpdate: await writer.writeBytes(page.update),
              source: await writer.writeBytes(new TextEncoder().encode(page.source)),
              synced: synced === undefined ? undefined : await writer.writeBytes(synced),
            });
          },
          documents: keptDocuments(allDocuments, exclusions),
          exclusions,
          ownerLocalIds: options.ownerLocalIds,
          include: options.include,
        });
        const unavailable = new Set([...scan.unavailableDocuments, ...offTheFileLane.unavailable]);
        const sentReadOnlyPages = plan.readOnlyPages
          .filter(
            ({ document, sourceBytes }) =>
              !held.has(document.docId) &&
              !unavailable.has(document.path) &&
              sourceBytes <= options.maxFileBytes,
          )
          .map(({ document }) => document.path);
        const pagePaths = new Map(allDocuments.map((doc) => [doc.docId, doc.path]));
        const rows = await unresolvedCustodyRows(db, runtime.project.bindingId, allDocuments);
        const clashes = moveNameClashes(
          {
            documents: plan.pages.map(({ document }) => document.path),
            attachments: [
              ...movingFiles.map((attachment) => attachment.relPath),
              ...sentReadOnlyPages,
            ],
          },
          scan.nameCollisions,
        );
        const waiting = waitingPages({
          rows,
          scan: {
            unreadableDocuments: [...scan.unreadableDocuments, ...offTheFileLane.nonUtf8],
            unavailableDocuments: [...scan.unavailableDocuments, ...offTheFileLane.unavailable],
            unsentNameClashes: clashes.unsent,
          },
          leftOut,
          settled: {
            pass,
            pathOf: (docId) => pagePaths.get(docId) ?? mapped.get(docId) ?? docId,
            tolerate,
          },
          pageFiles,
        });
        const holds = pageHolds(waiting, pageFiles, rows);
        const seeds = seedsFor(staged, holds);
        const described = await describeAttachments(
          folder,
          [...movingFiles, ...sentReadOnlyPages.map((relPath) => ({ relPath }))].sort((a, b) =>
            a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
          ),
          { projectDir: brainDir },
        );
        const settings = options.include.settings
          ? await chosenBrainSettings(brainSettingsFile(brainDir))
          : {};
        return {
          localProjectId: runtime.project.projectId,
          documentStorage: plan.documentStorage,
          manifest: plan.manifest,
          batches: plan.batches,
          attachments: described.imported,
          folderSyncFiles: described.folderSync,
          localOnlyAttachments,
          keptAttachments,
          seeds,
          stranded: await strandedFiles(
            folder,
            held,
            mapped,
            pageFiles,
            new Set([...leftOut, ...scan.unstorableNames]),
            rows,
            pagePaths,
          ),
          links: exportedLinks(links, folders),
          settings,
          waiting: stillWaitingAfterMove(
            waiting,
            new Map(
              seeds.flatMap((seed) =>
                seed.hold === undefined ? [] : [[seed.relPath, seed.hold] as const],
              ),
            ),
          ),
        };
      },
      { tolerate, action: 'Moving this brain to the cloud' },
    );
  } finally {
    await runtime.close();
  }
}
