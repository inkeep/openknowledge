import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { type DocumentPath, LOCAL_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { ManagedCopyPaths } from '@inkeep/openknowledge-daemon';
import { isDatalessFile } from '@inkeep/openknowledge-native-config';
import {
  applyCommittedPublication,
  type BrainAssetInventory,
  contentPathAdmission,
  createBrainAssetInventory,
  excludedRootOf,
  type FileIntakeDeriveLossObserver,
  type FolderBranchCheck,
  getLogger,
  isContainmentRejection,
  loadPrincipal,
  NestedBrainScopeError,
  OBSERVER_SYNC_ORIGIN,
  type Principal,
  pairedStagedWritePublisher,
  principalNamed,
  type ResidentRemoval,
  scopedDeleteSourceAtMove,
  scopedRestoreTarget,
  snapshotServerContentScope,
  sourceRendersAsBaseline,
  storeKeepsBaseline,
} from '@inkeep/openknowledge-server';
import { type DocLifetime, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { WatcherDecisionRecorder } from '@inkeep/openknowledge-server/watcher-decisions';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  type BrainStorageBundle,
  createBrainStorageProviders,
} from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { LOCAL_HISTORY_LINEAGE } from '@inkeep/openknowledge-sqlite-storage/history/lineage-policy';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import * as Y from 'yjs';
import { LocalAssetLane, mayTakeFileNamed } from './asset-lane.ts';
import { BrainSettingsCopy, isBrainSettingsFile } from './brain-settings-copy.ts';
import { LocalByteJournal } from './byte-journal.ts';
import { layBackClearedFolders } from './cleared-folders.ts';
import { type LocalBrainComments, openLocalBrainComments } from './comments.ts';
import { diskIntakeWriter } from './disk-intake-writer.ts';
import { documentPathOfFile, lexicalDocClass } from './document-class.ts';
import { type LocalEraseHooks, LocalEraseRunner } from './erase-runner.ts';
import {
  type AttributeDiskChange,
  type BaselinePredicate,
  embedResolverFor,
} from './file-intake.ts';
import {
  failedToWrite,
  LocalFileSync,
  type LocalFileSyncPass,
  type LocalNamespaceChange,
  type PendingResidentRetirements,
} from './file-sync.ts';
import { folderDeleteHold } from './folder-delete-hold.ts';
import {
  type BranchSwitchExpectation,
  type BranchSwitchResult,
  branchLockStore,
  folderBranchCheck,
  gitFenceClearsByItself,
  LocalGitFence,
} from './git-fence.ts';
import type { ImportedPageIdentity, LocalImportProgressListener } from './import.ts';
import type { BrainFolderGone, UnchangedLocalFile } from './inventory.ts';
import { identifyRoot, LOCAL_DISK_NAME_RULES } from './inventory.ts';
import { loadManagedCopies } from './local-links.ts';
import { movedReferenceRewriter } from './moved-references.ts';
import { type OpenLocalBrain, type OpenLocalBrainOptions, openLocalBrain } from './open.ts';
import type { OsTrash } from './os-trash.ts';
import { OutsideWrites, type OutsideWriteWaits } from './outside-writes.ts';
import { pendingProjectionDocs } from './projection-namespace.ts';
import { LocalProjector, type LocalProjectorOptions, lastPendingOperation } from './projector.ts';
import { watcherReportsSavedFolders } from './saved-folder-reports.ts';
import { folderStateRoot } from './state-root.ts';

export type LocalBrainRuntimeOptions = OpenLocalBrainOptions & {
  readonly loadPrincipal?: never;
  readonly projectDir: string;
  readonly personName?: string | undefined;
  readonly resident: (path: DocumentPath) => Promise<Y.Doc | undefined>;
  readonly residentDocuments?: () => ReadonlyMap<string, Y.Doc> | undefined;
  readonly openPages?: () => readonly DocumentPath[];
  readonly adoptHostPersistedFile?: (path: DocumentPath) => Promise<boolean>;
  readonly invalidateResident: (
    path: DocumentPath,
    removal?: ResidentRemoval,
    removed?: DocLifetime,
  ) => Promise<void>;
  readonly onNamespaceChange?: (change: LocalNamespaceChange) => void;
  readonly onFolderGone?: (gone: BrainFolderGone) => void;
  readonly onFailedWrites?: (pages: ReadonlyMap<string, DocumentPath>) => Promise<void>;
  readonly onFileSyncPass?: (pass: LocalFileSyncPass) => Promise<void> | void;
  readonly onDocumentNotice?: () => void;
  readonly onError: (error: unknown) => void;
  readonly onDiskEdit?: (path: DocumentPath) => void;
  readonly onDiskAck?: (
    path: DocumentPath,
    stateVector: Uint8Array,
    docId: string,
  ) => Promise<void> | void;
  readonly recordWatcherDecision?: WatcherDecisionRecorder;
  readonly onUntrackedFileChange?: (relPaths: readonly string[]) => void;
  readonly holdPublication?: LocalProjectorOptions['holdPublication'];
  readonly diskLinkFs?: LocalProjectorOptions['diskLinkFs'];
  readonly verifyNameClashes?: LocalProjectorOptions['verifyNameClashes'];
  readonly holdIntake?: (relPath: string) => boolean;
  readonly attributeChange?: AttributeDiskChange;
  readonly holdDocument?: (docId: string) => boolean;
  readonly observeResidentPublish?: (
    path: DocumentPath,
    document: Y.Doc,
  ) => FileIntakeDeriveLossObserver | undefined;
  readonly yieldToWrites?: () => Promise<number>;
  readonly retirePendingResidents?: () => Promise<PendingResidentRetirements>;
  readonly pendingResidentRetirements?: () => PendingResidentRetirements;
  readonly gitSettleMs?: number;
  readonly outsideWriteWaits?: OutsideWriteWaits;
  readonly trashLifetimeMs?: number;
  readonly removedDocs?: { forget(path: DocumentPath): void };
  readonly eraseHooks?: LocalEraseHooks & {
    readonly pauseAfterCatalogRestore?: () => void | Promise<void>;
  };
  readonly osTrash?: OsTrash;
} & (
    | {
        readonly residentLifetimes: true;
        readonly invalidateUnboundResident: (path: DocumentPath) => Promise<void>;
      }
    | {
        readonly residentLifetimes?: undefined;
        readonly invalidateUnboundResident?: (path: DocumentPath) => Promise<void>;
      }
  );

export interface LocalBrainRuntime {
  readonly project: OpenLocalBrain;
  readonly storage: BrainStorageBundle;
  readonly files: LocalFileSync;
  readonly eraser: Pick<LocalEraseRunner, 'wake' | 'idle'>;
  readonly byteJournal: Pick<
    LocalByteJournal,
    'decorate' | 'deleteAsset' | 'reconcile' | 'attachmentsPending'
  >;
  readonly holdFolderDelete: (path: string) => Promise<() => void>;
  readonly assets: LocalAssetLane;
  readonly assetInventory: BrainAssetInventory;
  readonly comments: LocalBrainComments;
  readonly principal: Principal | undefined;
  readonly gitFence: Pick<
    LocalGitFence,
    | 'syncedBranch'
    | 'currentLock'
    | 'pauseReasons'
    | 'onChange'
    | 'folderSync'
    | 'observe'
    | 'persisted'
  >;
  switchBranch(expected?: BranchSwitchExpectation): Promise<LocalBranchSwitch>;
  readonly folderBranch: FolderBranchCheck;
  refreshBrainSettingsWhileSyncing(): void;
  watchPageEdits(documentName: string, document: Y.Doc): void;
  readonly firstImportCheck?: LocalRuntimeFirstImportCheck;
  close(): Promise<void>;
}

export type LocalBranchSwitch =
  | { readonly kind: 'switched'; readonly pass: LocalFileSyncPass }
  | Exclude<BranchSwitchResult, { readonly kind: 'switched' }>;

interface LocalRuntimeFirstImportCheck {
  takeImportedPages(): ReadonlyMap<string, ImportedPageIdentity>;
  finish(onProgress?: LocalImportProgressListener): Promise<void>;
}

const APPEND_PROJECTION_DELAY_MS = 250;
const NO_RESIDENTS: ReadonlyMap<string, Y.Doc> = new Map();
const log = getLogger('local-brain-runtime');

function localSyncTrashDir(stateDirectory: string): string {
  return join(stateDirectory, 'sync-trash');
}

function holdsUpdate(replicaUpdate: Uint8Array, update: Uint8Array): boolean {
  const replica = new Y.Doc();
  Y.applyUpdate(replica, replicaUpdate);
  return Y.snapshotContainsUpdate(Y.snapshot(replica), update);
}

export async function openLocalBrainRuntime(
  options: LocalBrainRuntimeOptions,
): Promise<LocalBrainRuntime> {
  let principalLoad: ReturnType<typeof loadPrincipal> | undefined;
  const loadLocalPrincipal = (): ReturnType<typeof loadPrincipal> => {
    principalLoad ??= loadPrincipal(options.projectDir);
    return principalLoad;
  };
  const scope =
    options.scope ??
    snapshotServerContentScope(
      options.folder,
      options.singleDocRelPath,
      options.stateRoot ?? folderStateRoot(options.folder),
    );
  const brain = await openLocalBrain({ ...options, scope, loadPrincipal: loadLocalPrincipal });
  let storage: BrainStorageBundle | undefined;
  let lease: Awaited<ReturnType<BrainStorageBundle['lease']['acquire']>> | undefined;
  let files: LocalFileSync | undefined;
  let stopAssetInventory: (() => void) | undefined;
  let eraser: LocalEraseRunner | undefined;
  let byteJournal: LocalByteJournal | undefined;
  try {
    const loadingPrincipal = loadLocalPrincipal();
    const comments = await openLocalBrainComments(
      brain,
      loadingPrincipal.then((own) => principalNamed(own, options.personName)),
    );
    const principal = await loadingPrincipal.catch(() => undefined);
    const writerField =
      principal === undefined ? {} : { writer: diskIntakeWriter(principal.id, brain.bindingId) };
    let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
    const nudgeProjection = (): void => {
      if (nudgeTimer !== undefined) return;
      nudgeTimer = setTimeout(() => {
        nudgeTimer = undefined;
        files?.requestProjection();
      }, APPEND_PROJECTION_DELAY_MS);
      nudgeTimer.unref?.();
    };
    let publishStagedWrite: ReturnType<typeof pairedStagedWritePublisher> | undefined;
    const managedCopies = new ManagedCopyPaths();
    storage = await createBrainStorageProviders({
      onlineFileRefusal(path, tx) {
        const absolute = join(brain.folder, path);
        const online = isDatalessFile(absolute);
        if (!online && !files?.wasOnlineOnly(path)) return;
        const keepsLocal = (name: string) => managedCopies.covers(name);
        if (!mayTakeFileNamed(brain.filter, brain.folder, path, keepsLocal)) return;
        const file = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
        if (tx !== undefined && files?.recordsFileAt(tx, path, file)) return;
        if (online) return 'It is only online on this computer.';
        if (file?.isFile()) return 'This computer has not finished importing it.';
      },
      archive: ARCHIVE_OFF,
      db: brain.db,
      brainId: brain.projectId,
      holderId: randomUUID(),
      leaseTakeover: true,
      appendedConsumers: [{ recordAppend: async () => nudgeProjection() }],
      ...(options.residentLifetimes === true ? { residentLifetimes: true } : {}),
      stagedWritePublisher: (document, name, writer) =>
        publishStagedWrite?.(document, name, writer),
      headMirrorSweepConcurrency: 1,
      ...(options.yieldToWrites === undefined ? {} : { yieldToWrites: options.yieldToWrites }),
      historyLineage: LOCAL_HISTORY_LINEAGE,
      trashLifetimeMs: options.trashLifetimeMs ?? LOCAL_TRASH_LIFETIME_MS,
      deletedDocCleanup: true,
    });
    lease = await storage.lease.acquire();
    const activeStorage = storage;
    const openingOperation =
      scope.kind === 'tree' && scope.excluded.length > 0
        ? await lastPendingOperation(brain.db, brain.bindingId)
        : 0;
    await loadManagedCopies(
      { transact: storage.transactCanonical, bindingId: brain.bindingId },
      managedCopies,
    );
    const intakeFilter = withholdingManagedCopies(brain.intakeFilter, managedCopies);
    const assetInventory = createBrainAssetInventory({
      folderGraph: () => activeStorage.docRegistry.folderGraph(),
      onChange: (listener) => activeStorage.docRegistry.onChange(listener),
    });
    const linkSet = (): string =>
      JSON.stringify(
        activeStorage.docRegistry.listSymlinks().map(({ path, target }) => [path, target]),
      );
    let links = linkSet();
    const stopLinkNudges = activeStorage.docRegistry.onChange(() => {
      const current = linkSet();
      if (current === links) return;
      links = current;
      nudgeProjection();
    });
    stopAssetInventory = () => {
      stopLinkNudges();
      assetInventory.close();
    };
    publishStagedWrite = pairedStagedWritePublisher(assetInventory);
    const gitFence = new LocalGitFence(brain.folder, {
      store: branchLockStore(activeStorage.transactCanonical, brain.bindingId),
      ...(options.gitSettleMs === undefined ? {} : { settleMs: options.gitSettleMs }),
    });
    await gitFence.load();
    gitFence.observe();
    const folderBranch = folderBranchCheck(gitFence);
    const brainSettings = new BrainSettingsCopy(options.projectDir);
    const copyBrainSettings = (copy: () => void): void => {
      try {
        copy();
      } catch (error) {
        log.warn(
          { err: error, outcome: 'brain-settings-copy-failed' },
          'The brain settings file could not be copied into its saved state',
        );
      }
    };
    const refreshBrainSettings = (): void => copyBrainSettings(() => brainSettings.refresh());
    const refreshBrainSettingsWhileSyncing = (): void => {
      if (gitFence.observe().kind !== 'busy') refreshBrainSettings();
    };
    const rewriteReferences = movedReferenceRewriter({
      createWalkSnapshot: intakeFilter.createWalkSnapshot,
      db: brain.db,
      storage,
      bindingId: brain.bindingId,
      ...writerField,
      residents: () => options.residentDocuments?.() ?? NO_RESIDENTS,
      unloadResident: options.invalidateResident,
      ...(options.holdDocument === undefined ? {} : { holdDocument: options.holdDocument }),
    });
    const assets = new LocalAssetLane({
      bindingId: brain.bindingId,
      ...writerField,
      root: brain.folder,
      storage,
      filter: intakeFilter,
      gitFence,
      requestPass: () => files?.nudge(),
      downloadAssets: (assets) => files?.downloadAssets(assets),
      takeRemoved: (entry) =>
        byteJournal?.takeRemoved(entry) ??
        Promise.reject(new Error('The byte journal took a removal before it opened')),
      rewriteReferences,
    });
    const unsavedEdits = new Map<string | undefined, Uint8Array>();
    const markdownBaseline = (
      rule: typeof sourceRendersAsBaseline,
    ): BaselinePredicate | undefined =>
      options.singleDocRelPath === undefined
        ? undefined
        : (relPath, baseline, source) =>
            lexicalDocClass(relPath) === 'markdown' &&
            !unsavedEdits.has(activeStorage.docRegistry.idForPath(documentPathOfFile(relPath))) &&
            rule(baseline, source, {
              documentName: documentPathOfFile(relPath),
              parseOptions: embedResolverFor(assetInventory, relPath),
            });
    const keepsBaseline = markdownBaseline(
      (baseline, source, parse) =>
        storeKeepsBaseline(baseline, source, parse) &&
        sourceRendersAsBaseline(baseline, source, parse),
    );
    const rendersAsBaseline = markdownBaseline(sourceRendersAsBaseline);
    const outsideWrites = new OutsideWrites(options.outsideWriteWaits);
    const reportFailedWrites = async (failed?: (docId: string, path: DocumentPath) => boolean) => {
      try {
        const pages = new Map<string, DocumentPath>();
        const pending = (tx: BrainTransaction) => pendingProjectionDocs(tx, brain.bindingId);
        const waiting = failed && (await brain.db.transaction(pending, { mode: 'deferred' }));
        for (const docId of waiting ?? []) {
          const path = activeStorage.docRegistry.pathForId(parseDocId(docId));
          if (path !== undefined && failed?.(docId, path)) pages.set(docId, path);
        }
        await options.onFailedWrites?.(pages);
      } catch (error) {
        log.warn({ err: error }, 'The pages that could not be written were not reported');
      }
    };
    const admit = contentPathAdmission(scope, brain.folder);
    const mayMoveFolder = (path: string): boolean => {
      try {
        admit(path, 'subtree-source');
        return true;
      } catch (error) {
        return !(error instanceof NestedBrainScopeError || isContainmentRejection(error));
      }
    };
    files = new LocalFileSync({
      outsideWrites,
      ...(options.singleDocRelPath === undefined
        ? {}
        : { singleDocument: documentPathOfFile(options.singleDocRelPath) }),
      db: brain.db,
      nameRules: LOCAL_DISK_NAME_RULES,
      storage,
      bindingId: brain.bindingId,
      ...writerField,
      root: await identifyRoot(brain.folder),
      filter: intakeFilter,
      invalidateResident: options.invalidateResident,
      ...(options.openPages === undefined ? {} : { openPages: options.openPages }),
      ...(options.invalidateUnboundResident === undefined
        ? {}
        : { invalidateUnboundResident: options.invalidateUnboundResident }),
      ...(options.onNamespaceChange === undefined
        ? {}
        : { onNamespaceChange: options.onNamespaceChange }),
      ...(options.onFolderGone === undefined ? {} : { onFolderGone: options.onFolderGone }),
      onFailedPass: () => reportFailedWrites(() => true),
      onPass: async (pass) => {
        eraser?.wake();
        if (pass.fenced === undefined) refreshBrainSettings();
        else if (gitFence.pauseReasons().every(({ kind }) => kind === 'submodule'))
          copyBrainSettings(() => brainSettings.seedIfMissing());
        await options.onFileSyncPass?.(pass);
        const { stopped, fenced, failedPublications, heldFolders } = pass.projection;
        if (pass.fenced !== undefined || stopped || fenced) return;
        await reportFailedWrites(
          failedPublications || heldFolders || pass.heldNames
            ? (docId, path) => failedToWrite(pass, docId, path)
            : undefined,
        );
      },
      onWatchedPaths: (paths) => {
        if (paths.some(isBrainSettingsFile)) refreshBrainSettingsWhileSyncing();
      },
      embeds: assetInventory,
      ...(rendersAsBaseline === undefined ? {} : { rendersAsBaseline }),
      ...(options.retirePendingResidents === undefined
        ? {}
        : { retirePendingResidents: options.retirePendingResidents }),
      ...(options.pendingResidentRetirements === undefined
        ? {}
        : { pendingResidentRetirements: options.pendingResidentRetirements }),
      gitFence,
      ...(storage.collaborationPersistence.settleDocument === undefined
        ? {}
        : { settleDocument: storage.collaborationPersistence.settleDocument }),
      ...(options.holdIntake === undefined ? {} : { holdIntake: options.holdIntake }),
      ...(options.attributeChange === undefined
        ? {}
        : { attributeChange: options.attributeChange }),
      ...(options.holdDocument === undefined ? {} : { holdDocument: options.holdDocument }),
      stageFileContents: options.allowConverting === true,
      syncTrashDir: localSyncTrashDir(brain.stateDirectory),
      managedCopies,
      rewriteReferences,
      retireAssetForDocument: (relPath) => assets.retireForDocument(relPath),
      reconcileAssets: (skip) =>
        assets.reconcile((path) => skip(path) || options.holdPublication?.(path) === true),
      retireAssetForFolder: (relPath) => assets.retireForFolder(relPath),
      ...(options.recordWatcherDecision === undefined
        ? {}
        : { recordWatcherDecision: options.recordWatcherDecision }),
      ...(options.onUntrackedFileChange === undefined
        ? {}
        : { onUntrackedFileChange: options.onUntrackedFileChange }),
      projector: new LocalProjector({
        maySaveNestedPage: ({ operationId, relPath }) =>
          operationId <= openingOperation ||
          excludedRootOf(scope, join(scope.path, relPath)) === undefined,
        mayMoveFolder,
        createWalkSnapshot: intakeFilter.createWalkSnapshot,
        outsideWrites,
        transactCanonical: storage.transactCanonical,
        nameRules: LOCAL_DISK_NAME_RULES,
        db: brain.db,
        bindingId: brain.bindingId,
        folder: brain.folder,
        syncTrashDir: localSyncTrashDir(brain.stateDirectory),
        managedCopies,
        assets,
        ...(options.holdPublication === undefined
          ? {}
          : { holdPublication: options.holdPublication }),
        ...(options.diskLinkFs === undefined ? {} : { diskLinkFs: options.diskLinkFs }),
        ...(options.verifyNameClashes === undefined
          ? {}
          : { verifyNameClashes: options.verifyNameClashes }),
        gitFence,
        ...(keepsBaseline === undefined ? {} : { keepsBaseline }),
        ...(rendersAsBaseline === undefined ? {} : { rendersAsBaseline }),
        ...(watcherReportsSavedFolders()
          ? { onFileWritten: (relPath: string) => files?.noteSavedPage(relPath) }
          : {}),
        onPublished: async (ticket, replicaUpdate) => {
          const status = await LocalProjectionJournal.status(
            brain.db,
            brain.bindingId,
            ticket.docId,
          );
          if (status.state !== 'settled' || status.revision?.operationId !== ticket.operationId)
            return;
          const path = activeStorage.docRegistry.pathForId(parseDocId(ticket.docId));
          const edit = unsavedEdits.get(ticket.docId);
          if (edit && holdsUpdate(replicaUpdate, edit)) unsavedEdits.delete(ticket.docId);
          if (path !== undefined)
            await options.onDiskAck?.(
              path,
              Y.encodeStateVectorFromUpdate(replicaUpdate),
              ticket.docId,
            );
        },
      }),
      publishResident: async (docId, decision) => {
        decision.kept.report();
        if (decision.kept.mergeOutcome === 'both-kept') options.onDocumentNotice?.();
        const path = activeStorage.docRegistry.pathForId(parseDocId(docId));
        if (path === undefined) throw new Error('Committed file no longer has a catalog path');
        options.onDiskEdit?.(path);
        if (await options.adoptHostPersistedFile?.(path)) return;
        const resident = await options.resident(path);
        if (!resident) return;
        const observer = options.observeResidentPublish?.(path, resident);
        try {
          await activeStorage.collaborationPersistence.publishCommittedRevision(
            resident,
            path,
            { epoch: decision.epoch, seq: decision.seq },
            {
              ...(observer === undefined ? {} : { observe: (apply) => observer.observe(apply) }),
              applyUpdate: (document, update) =>
                applyCommittedPublication(document, path, update, assetInventory),
            },
          );
        } catch (error) {
          observer?.settle();
          await options.invalidateResident(path);
          throw error;
        }
        observer?.settle();
      },
    });
    const activeFiles = files;
    const activeLease = lease;
    const { pauseAfterCatalogRestore, ...eraseHooks } = options.eraseHooks ?? {};
    byteJournal = new LocalByteJournal({
      db: brain.db,
      projectId: brain.projectId,
      folder: brain.folder,
      stateDirectory: brain.stateDirectory,
      files,
      assets,
      assertRestoreTarget: scopedRestoreTarget(scope, brain.folder),
      assertDeleteSourceAtMove: scopedDeleteSourceAtMove(scope, brain.folder),
      ...(options.osTrash === undefined ? {} : { osTrash: options.osTrash }),
      ...(pauseAfterCatalogRestore === undefined ? {} : { pauseAfterCatalogRestore }),
      onEntriesEnded: () => eraser?.wake(),
    });
    const activeJournal = byteJournal;
    eraser = new LocalEraseRunner({
      db: brain.db,
      projectId: brain.projectId,
      leaseKey: brain.projectId,
      ...(options.removedDocs === undefined ? {} : { removedDocs: options.removedDocs }),
      reconcileBytes: () => activeJournal.reconcile(),
      ...eraseHooks,
    });
    const activeEraser = eraser;
    const stopEraseWakes = activeStorage.docRegistry.onChange(() => activeEraser.wake());
    const startSync = async (unchanged: readonly UnchangedLocalFile[] | undefined) => {
      const git = gitFence.observe();
      if (git.kind !== 'busy') {
        gitFence.accept(git);
        await layBackClearedFolders({
          mayMoveFolder,
          transact: activeStorage.transactCanonical,
          bindingId: brain.bindingId,
          folder: brain.folder,
          trashDir: localSyncTrashDir(brain.stateDirectory),
          assertLanding: () => gitFence.assertUnchanged(),
        });
      }
      await activeFiles.start(options.onError, unchanged === undefined ? {} : { unchanged });
      await activeJournal.start();
      activeEraser.start();
    };
    const check = brain.firstImportCheck;
    const closingCheck = new AbortController();
    let checking: Promise<void> | undefined;
    if (check === undefined) await startSync(brain.importedUnchanged);
    let closing: Promise<void> | undefined;
    return {
      project: brain,
      storage: { ...storage, lease: { acquire: async () => activeLease } },
      files,
      eraser,
      byteJournal,
      holdFolderDelete: folderDeleteHold({
        db: brain.db,
        projectId: brain.projectId,
        bindingId: brain.bindingId,
        files: activeFiles,
        assets,
      }),
      assets,
      assetInventory,
      comments,
      principal,
      gitFence,
      async switchBranch(expected) {
        const ran = await activeFiles.reconcileUnlessRefused(() => {
          const result = gitFence.switchToCheckedOut(expected);
          if (result.kind !== 'switched') return result;
          try {
            brainSettings.restoreIfMissing();
          } catch (error) {
            log.warn(
              { err: error, outcome: 'brain-settings-restore-failed' },
              'The brain settings file could not be written back into the folder after a switch',
            );
          }
          return undefined;
        });
        if ('refusal' in ran) return ran.refusal;
        const held = ran.pass.fenced?.reasons;
        if (held === undefined || !gitFenceClearsByItself(held)) {
          return { kind: 'switched', pass: ran.pass };
        }
        return { kind: 'switched', pass: await activeFiles.reconcileSettled() };
      },
      folderBranch,
      refreshBrainSettingsWhileSyncing,
      watchPageEdits(documentName, document) {
        if (options.singleDocRelPath === undefined) return;
        const path = documentPathOfFile(documentName);
        const source = document.getText('source');
        document.on('update', (update, origin, _document, transaction) => {
          if (
            origin === OBSERVER_SYNC_ORIGIN &&
            new Set<unknown>(transaction.changed.keys()).has(source)
          )
            unsavedEdits.set(activeStorage.docRegistry.idForPath(path), update);
        });
      },
      ...(check === undefined
        ? {}
        : {
            firstImportCheck: {
              takeImportedPages: () => check.takeImportedPages(),
              finish: (onProgress) => {
                checking ??= (async () => {
                  const unchanged = await check.finish(onProgress, closingCheck.signal);
                  closingCheck.signal.throwIfAborted();
                  await startSync(unchanged.length === 0 ? undefined : unchanged);
                })();
                return checking;
              },
            },
          }),
      close() {
        closing ??= (async () => {
          closingCheck.abort(
            new Error('The local project closed before its first import check finished'),
          );
          await checking?.catch(() => undefined);
          stopEraseWakes();
          assets.close();
          await activeEraser.close();
          await activeJournal.close();
          await activeFiles.close();
          try {
            await activeStorage.collaborationPersistence.drain?.(5000);
          } finally {
            try {
              await activeLease.release();
            } finally {
              try {
                stopAssetInventory?.();
              } finally {
                brain.close();
              }
            }
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    await eraser?.close();
    await byteJournal?.close();
    await files?.close();
    try {
      await storage?.collaborationPersistence.drain?.(5000);
    } finally {
      try {
        await lease?.release();
      } finally {
        try {
          stopAssetInventory?.();
        } catch (closeError) {
          log.error(
            { err: closeError },
            'The asset inventory was not closed after the local project failed to open',
          );
        } finally {
          brain.close();
        }
      }
    }
    throw error;
  }
}

type IntakeFilter = OpenLocalBrain['intakeFilter'];
type IntakeView = ReturnType<IntakeFilter['createWalkSnapshot']>;

function withholding(view: IntakeView, copies: ManagedCopyPaths): IntakeView {
  return {
    ...view,
    isExcluded: (relPath, options) => copies.covers(relPath) || view.isExcluded(relPath, options),
    isDirExcluded: (relPath, options) =>
      copies.covers(relPath) || view.isDirExcluded(relPath, options),
    isPathIgnored: (relPath, options) =>
      copies.covers(relPath) || view.isPathIgnored(relPath, options),
    isSkillFolderFile: (relPath, options) =>
      !copies.covers(relPath) && view.isSkillFolderFile(relPath, options),
    isSkillFolderFileAsync: async (relPath) =>
      !copies.covers(relPath) && (await view.isSkillFolderFileAsync(relPath)),
  };
}

function withholdingManagedCopies(filter: IntakeFilter, copies: ManagedCopyPaths): IntakeFilter {
  return {
    ...filter,
    ...withholding(filter, copies),
    createWalkSnapshot: () => withholding(filter.createWalkSnapshot(), copies),
  };
}
