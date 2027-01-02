import type {
  HocuspocusProvider,
  onMessageParameters,
  onStatelessParameters,
} from '@hocuspocus/provider';
import {
  addsBlankLines,
  composeWithSourceHead,
  normalizeBridge,
} from '@inkeep/openknowledge-core/bridge';
import {
  BRAIN_STORAGE_FULL_REASON,
  CLOUD_REQUEST_MAX_BYTES,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  CLOUD_AUTH_ERROR,
  COLLABORATION_REJECTION,
  isReopenedAfterClose,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { MESSAGE_TOO_BIG_CLOSE_CODE } from '@inkeep/openknowledge-core/collaboration-liveness';
import { isManagedArtifactRoom } from '@inkeep/openknowledge-core/constants/cc1';
import { isEditableTextDocFile } from '@inkeep/openknowledge-core/constants/code-languages';
import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  documentSavesRefusedNotice,
  SAVES_REFUSED_STORAGE_FULL_REASON,
} from '@inkeep/openknowledge-core/document-save-notices';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { equalFlat } from 'lib0/array';
import * as Y from 'yjs';
import {
  type DocumentEditorKind,
  snapshotDocumentEditorKind,
} from '../components/document-editor-kind';
import { forgetMovedArrivalPage } from '../lib/arrival-editor-focus';
import { buildAuthToken } from '../lib/auth-token';
import {
  type BrainAccess,
  getBrowserBrainAccess,
  hasLocalBrainMismatch,
  isCloudHost,
} from '../lib/brain-capabilities';
import { brainDirectoryScope } from '../lib/brain-directory-scope';
import { getBrainScopeSignal } from '../lib/brain-scope';
import { checkBeforeDeviceHome, hasReachedDeviceHome } from '../lib/brain-session-ended';
import {
  clearDocRefusedForStorage,
  isDocRefusedForStorage,
  markDocRefusedForStorage,
} from '../lib/brain-storage-store';
import { canListStoredDatabases } from '../lib/browser-storage/indexed-db';
import { localItem, type StoredItem } from '../lib/browser-storage/web-storage';
import type { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import {
  type CollaborationSession,
  isPhysicalCollaborationClose,
} from '../lib/collaboration-session';
import { notifyConnectionRecovered } from '../lib/connectivity-retry';
import { isOpenDoc } from '../lib/deck-source-latches';
import { DeviceReplayPending } from '../lib/device-save-failure';
import type { HeldNewPage, HeldNewPages } from '../lib/held-new-pages';
import {
  createCollaborationProvider,
  destroyCollaborationProvider,
  type ManagedCollaborationProvider,
  manageCollaborationProvider,
} from '../lib/managed-collaboration-provider';
import type { NewPageCreateKey } from '../lib/new-page-create';
import { notePageCreateSettled } from '../lib/page-create-refusals';
import { readNumericOverride } from '../lib/perf/env-override';
import { mark } from '../lib/perf/mark';
import { emitColdMountChild } from '../lib/perf/otel-spans';
import { withResponsiveDeadline } from '../lib/responsive-deadline';
import { subscribeToReturn } from '../lib/return-refresh';
import { offlineWithoutServer } from '../lib/server-reachability';
import { createUnfinishedSteps } from '../lib/unfinished-steps';
import type { UnsavedWorkReport, UnsavedWorkSourceKind } from '../lib/unsaved-work';
import {
  clearAccountBoundCopy,
  readAccountBoundState,
  writeAccountBoundCopy,
} from './account-bound-copy-io';
import { reconcileCacheLoadsThroughSync } from './cache-load-sync';
import {
  ClientPersistenceClosedByBrowserError,
  ClientPersistenceLineageMismatchError,
  type ClientPersistenceProvider,
  captureStateVector,
  clientPersistenceDbName,
  computeUnsyncedUpdate,
  createClientPersistence,
  deleteCopyDatabase,
  documentContentHash,
  lineageEpochOf,
  listDocumentCopyNames,
  mergeSnapshots,
  mergeStateVectors,
  type PeekStoredLineageEpochArgs,
  peekStoredLineageEpoch,
  readBeforeSync,
  StoredCopyChangedError,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import { hasDocumentEditAccess } from './document-access';
import { parseDocumentAuthRejection } from './document-auth-rejection';
import { SyncNotTextError, SyncPageOpenError, SyncPageSizeError } from './document-refusals';
import {
  dismissAllDocumentSaveNotices,
  dismissDocumentSaveNotice,
  showDocumentSaveNotice,
} from './document-save-notices';
import type { EditorTeardownCause } from './editor-teardown';
import { documentLineageId } from './extensions/doc-context';
import { sharedExtensions } from './extensions/shared.ts';
import { resyncWhenDue } from './forced-resync';
import {
  clientsThatWrote,
  dropServerBlankBesideHeldText,
  HELD_PAGE_MOVE_ORIGIN,
  HELD_PAGE_RESTORE_ORIGIN,
  isBlankPage,
  shareChanges,
} from './held-page-first-sync';
import { isSystemDoc } from './is-system-doc';
import { getMountId } from './mount-id-registry';
import { deliverNamedPageDraft, hasOpenDraftPool, pendingDraftWrites } from './named-page-draft';
import { deferUntilPageReleased, isPageHeld } from './page-holds';
import {
  getPageListCache,
  type PageListRefresh,
  pageListRefreshGeneration,
  subscribeDocumentIndex,
  subscribePageListRefreshes,
} from './page-list-cache';
import {
  dropPendingDocumentRecord,
  movePendingDocumentRecord,
  type PendingDocumentDiagnostic,
  PendingDocumentSync,
  pendingDocumentsRecord,
  savedMarkersRecord,
} from './pending-document-sync';
import {
  announceDraftChange,
  beginPendingDraftDiscard,
  beginPendingDraftMove,
  draftChangesDecidedByPendingMoves,
  draftsHeldByPendingMoves,
  draftsLeftByPendingMoves,
  finishPendingDraftDiscard,
  finishPendingDraftMove,
  notePendingDraftCopied,
  type PendingDraftChange,
  PendingDraftCopyKeptError,
  type PendingDraftMove,
  type PendingDraftScope,
  pendingDocumentsOfDrafts,
  recordsPendingDraftMoves,
  settlePendingDraftMoves,
  watchAnnouncedDraftChanges,
  watchPendingDraftMoves,
  withPendingDrafts,
} from './pending-draft-moves';
import { markReadOnlyDocumentProvider, type ReadOnlyDocument } from './read-only-document';
import {
  type HeldPageResume,
  isHeldByServer,
  isServerSnapshot,
  type RecoveredEdit,
  type RecoveredEditReason,
  RecoveryPreservationError,
  type RecoveryScope,
  type ResumableHeldPageCopy,
  readRecoveredEdits,
  readStoredDocument,
  recoveredEditsDatabaseName,
  removeRecoveredEdit,
  resumableHeldPages,
  type StoredDocument,
  saveRecoveredEdit,
} from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import {
  brainInLogs,
  type ClearedPageEdits,
  type CopyAwaitingPage,
  captureRenamedEdits,
  captureReplacedLineage,
  captureRestartEdits,
  clientsWithContentBeyond,
  copyCanHoldAllOf,
  DocumentDeletionReceipts,
  everyEditedFormHasText,
  hasContentChanges,
  hasUnsentDocumentContent,
  liveDeletedShownText,
  markdownForms,
  missingOfflineWords,
  pageHasAllOf,
  preserveDocument,
  preserveReplacedLineage,
  queueUnsentEdits,
  type RecoveryCopySelection,
  type RenameRecoveryInput,
  type ReplacedLineage,
  type RowsRead,
  selectionFromConfirmedState,
  selectionFromDelta,
  sourceBodyHasTextBeyond,
} from './recovered-edits-preservation';
import {
  type RecoveryDocumentCreation,
  registerRecoveryBrain,
  setRecoveryDocumentCreation,
} from './recovered-edits-save';
import {
  clearRecoveryFailure,
  currentRecoveryFailure,
  keepUnkeptEdits,
  noteEditsBeingKept,
  UnkeptEditsError,
} from './recovery-failure';
import {
  consumeReplayOutboxEntry,
  listReplayOutboxNames,
  type ReplayOutboxEntry,
  type ReplayOutboxKey,
  ReplayOutboxTimeoutError,
  readReplayOutboxEntry,
  replayLineageEpoch,
  sameReplayLineage,
  writeReplayOutboxEntry,
} from './replay-outbox';
import {
  encodeSyncStep2Frame,
  readServerSnapshot,
  readServerStateVector,
  readServerSyncUpdate,
} from './server-sync-update';
import {
  type CollaborationError,
  forgetLocalCopy,
  forgetSyncFailure,
  invalidateSyncPromise,
  markAwaitingCreate,
  registerLocalCopy,
  retireSyncPromise,
  SyncAccessError,
  trackSyncFailure,
  unmarkAwaitingCreate,
} from './sync-promise';

export const TAB_REPLAY_ORIGIN = Object.freeze({ kind: 'tab-replay' } as const);

function isLocalDocumentEdit(origin: unknown, transaction: Y.Transaction): boolean {
  if (!transaction.local && origin !== TAB_REPLAY_ORIGIN) return false;
  const agentFlash = transaction.doc.share.get('agent-flash');
  const changedTypes = [...transaction.changedParentTypes.keys()];
  return changedTypes.length === 0 || changedTypes.some((type) => type !== agentFlash);
}

export interface UncommittedDocDiagnostic {
  readonly documentPath: string;
  readonly pending: PendingDocumentDiagnostic | null;
  readonly open: boolean;
  readonly attached: boolean;
  readonly unsyncedChanges: number;
  readonly uncommittedEdits: boolean;
  readonly buffered: boolean;
}

interface BufferedReplayUpdate {
  confirmedServerState?: Y.Snapshot;
  readonly delta: Uint8Array;
  readonly fullState: Uint8Array | null;
  readonly branch: string;
  durable: boolean;
  requireSameLineage?: boolean;
}

export type SyncState = 'connecting' | 'synced' | 'disconnected' | 'suspended';
export type ServerRestartRecoveryState =
  | { kind: 'idle' }
  | {
      kind: 'recovering';
      phase: 'keeping-edits' | 'reconnecting';
      documentPaths: readonly string[];
      failedPaths: readonly string[];
      startedAt: number;
      clearFailureReason?: 'clear-data-failed' | 'clear-data-timeout';
    }
  | {
      kind: 'failed';
      reason: 'clear-data-failed' | 'clear-data-timeout';
      documentPaths: readonly string[];
      failedPaths: readonly string[];
      startedAt: number;
    };

const IDLE_SERVER_RESTART_RECOVERY: ServerRestartRecoveryState = Object.freeze({ kind: 'idle' });

const SERVER_DRIVEN_CLOSE_REAUTH_CEILING = 5;

const STORAGE_FULL_RETRY_MS = 60_000;
const SAVES_REFUSED_RETRY_MS = 5_000;
const SAVES_REFUSED_RETRY_CEILING_MS = 60_000;
const HELD_COPY_REMOVAL_RETRY_MS = 1_000;
const HELD_COPY_REMOVAL_RETRY_CEILING_MS = 60_000;

const FORCED_CLOSE_CODE = 4408;
const FORCED_CLOSE_REASON = 'forced';

const PERMANENT_LIVE_EDIT_REFUSALS: ReadonlySet<string> = new Set([
  COLLABORATION_REJECTION.documentOpenTooLarge,
  COLLABORATION_REJECTION.documentNotText,
  COLLABORATION_REJECTION.editAccessRequired,
]);

interface PoolEntryBase {
  collaborationError?: CollaborationError;
  backgroundOnly?: boolean;
  provider: HocuspocusProvider;
  documentPath: string;
  lastAccessedAt: number;
  poolEventId: string;
  syncState: SyncState;
  hasSynced: boolean;
  lastServerSyncedSV: Uint8Array | null;
  lastDiskAckedSV: Uint8Array | null;
  serverHeldClocks?: Map<number, number>;
  deletionReceipts?: DocumentDeletionReceipts;
  lineageEpochRecordAtOpen: string | null;
  pendingBrainCopy: boolean;
  persistenceBranch: string;
  localLoadedSnapshot?: Y.Snapshot | null;
  editorKind?: DocumentEditorKind;
  editorKindScope?: string;
  closedSaved?: true;
}

interface OfflineEdits {
  start?: number;
  restored?: ReturnType<typeof readBeforeSync>;
  before?: Uint8Array;
}

interface ClockRange {
  readonly client: number;
  readonly start: number;
  readonly end: number;
}

interface ActivePoolEntry extends PoolEntryBase {
  kind: 'active';
  openedAwaitingCreate?: boolean;
  onRedirectUnavailable?: () => void;
  serverSnapshot?: Uint8Array;
  serverSnapshotWrite?: Promise<void>;
  serverContentHash?: Promise<string>;
  replacedLineage?: ReplacedLineage;
  persistence: ClientPersistenceProvider | null;
  pendingRecycleTimer: ReturnType<typeof setTimeout> | null;
  persistenceAttachTask?: Promise<void>;
  replayLookup?: ReturnType<typeof readReplayOutboxEntry>;
  replayAwaitingReceipt?: true;
  retryReplayLookup?: () => void;
  replayQueuedEdits?: () => void;
  serverCopyStored?: boolean;
  reopensOnceCleared?: true;
  serverDrivenCloseReauthInFlight: boolean;
  serverDrivenCloseReauthAttempts: number;
  serverDrivenCloseBackoffStartedAt?: number;
}

interface TearingDownPoolEntry extends PoolEntryBase {
  kind: 'tearing-down';
  persistence: null;
  pendingRecycleTimer: null;
  serverDrivenCloseReauthInFlight: false;
  serverDrivenCloseReauthAttempts: 0;
}

type PoolEntry = ActivePoolEntry | TearingDownPoolEntry;

interface UnremovedCopy {
  readonly copy: RecoveredEdit;
  readonly errorName: string;
}

interface HeldPageCopies {
  kept: readonly RecoveredEdit[];
  final: readonly RecoveredEdit[] | null;
  writing: Promise<void>;
  queued: boolean;
  answered: boolean;
  tabClosed: boolean;
  released: HeldPageResume | null;
  stale: readonly UnremovedCopy[];
  readonly lock: string;
  unlock: (() => void) | null;
}

export type NamedDraftStorage = 'empty' | 'writing' | 'kept' | 'failed' | 'retrying';

const HELD_PAGE_COPY_LOCK_PREFIX = 'ok-held-page-copy:';

export interface ResumedHeldPage {
  readonly documentPath: DocumentPath;
  readonly createKey: NewPageCreateKey;
}

export interface HeldPageResumeHost {
  readonly freeName: (documentPath: string) => DocumentPath;
  readonly keyStillRemembered: (keyFirstSentAt: number) => boolean;
  readonly resumed: (page: ResumedHeldPage) => void;
}

function newHeldPageCopies(lock: string): HeldPageCopies {
  return {
    kept: [],
    final: null,
    writing: Promise.resolve(),
    queued: false,
    answered: false,
    tabClosed: false,
    released: null,
    stale: [],
    lock,
    unlock: null,
  };
}

async function heldPageCopyLocks(): Promise<ReadonlySet<string>> {
  const locks = globalThis.navigator?.locks;
  if (locks === undefined) return new Set();
  const query = await locks.query().then(
    (snapshot) => snapshot,
    (error: unknown) => {
      console.warn('[Recovery] reading which new pages are still held failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return null;
    },
  );
  return new Set(
    (query?.held ?? []).flatMap((lock) => (lock.name === undefined ? [] : [lock.name])),
  );
}

interface AwaitingCreate {
  readonly holdId: string;
  create: 'sending' | 'answered' | 'refused';
  createKey: { readonly key: string; readonly firstSentAt: number; durable: boolean } | null;
  readonly copies: HeldPageCopies;
}

interface MovedPage {
  readonly document: Y.Doc;
  readonly to: string;
  readonly stopSharing: () => void;
}

function heldPageResume(held: AwaitingCreate): HeldPageResume | undefined {
  if (held.create === 'refused') return undefined;
  const create = held.copies.answered ? 'answered' : held.create;
  return held.createKey === null
    ? { create, idempotencyKey: null, keyFirstSentAt: null }
    : { create, idempotencyKey: held.createKey.key, keyFirstSentAt: held.createKey.firstSentAt };
}

function resumeAfterCreate(entry: PoolEntry, copies: HeldPageCopies): HeldPageResume | undefined {
  return entry.persistence === null && copies.released?.idempotencyKey
    ? copies.released
    : undefined;
}

export type DraftChangedElsewhereHandler = (args: {
  fromDocumentPath: string;
  toDocumentPath: string | null;
  wasActive: boolean;
}) => void;

type RenameRedirectHandler = (args: {
  fromDocumentPath: string;
  toDocumentPath: string;
  hadOpenProvider: boolean;
  hadSynced: boolean;
}) => void;

interface QueuedEdits {
  readonly buffered: BufferedReplayUpdate | undefined;
  readonly row: ReplayOutboxEntry | null;
}

interface ClearRequest {
  readonly reason?: RecoveredEditReason;
  readonly replacedLineage?: ReplacedLineage;
  readonly movedLineage?: string | null;
  readonly alreadyKept?: { readonly rowsRead: readonly Uint8Array[] };
}

type PlaceBeforeClear =
  | { readonly storedCopy: 'unreadable' }
  | {
      readonly storedCopy: 'delete' | 'leave';
      readonly rowsRead: readonly Uint8Array[] | undefined;
      readonly toTake: QueuedEdits;
      readonly leavesQueuedEdits: boolean;
    };

function stateVectorRanges(vector: ReadonlyMap<number, number>): ClockRange[] {
  return Array.from(vector, ([client, end]) => ({ client, start: 0, end }));
}

function updateRanges(structs: ReturnType<typeof Y.decodeUpdate>['structs']): ClockRange[] {
  return structs.flatMap((struct) =>
    struct instanceof Y.Skip
      ? []
      : [
          {
            client: struct.id.client,
            start: struct.id.clock,
            end: struct.id.clock + struct.length,
          },
        ],
  );
}

function advanceHeldClocks(clocks: Map<number, number>, ranges: readonly ClockRange[]): void {
  for (const range of ranges) {
    const held = clocks.get(range.client) ?? 0;
    if (range.start <= held) clocks.set(range.client, Math.max(held, range.end));
  }
}

function confirmedServerState(entry: ActivePoolEntry): Uint8Array | null {
  if (entry.serverHeldClocks === undefined) return null;
  const held = new Map(entry.serverHeldClocks);
  if (entry.lastDiskAckedSV !== null) {
    const { document } = entry.provider;
    const written = Y.decodeStateVector(entry.lastDiskAckedSV);
    const withUnwrittenText = clientsWithContentBeyond(document, written);
    for (const [client, clock] of held) {
      const notReceivedHere = clock > Y.getState(document.store, client);
      if (notReceivedHere || withUnwrittenText.has(client))
        held.set(client, Math.min(clock, written.get(client) ?? 0));
    }
  }
  return Y.encodeSnapshot(
    Y.createSnapshot(entry.deletionReceipts?.confirmedDeletions ?? Y.createDeleteSet(), held),
  );
}

function snapshotReaching(snapshot: Y.Snapshot, clocks: ReadonlyMap<number, number>): Y.Snapshot {
  const reached = new Map(snapshot.sv);
  for (const [client, clock] of clocks)
    reached.set(client, Math.max(reached.get(client) ?? 0, clock));
  return Y.createSnapshot(snapshot.ds, reached);
}

function hasUnacknowledgedDiskEdits(
  entry: PoolEntry,
  doc: Y.Doc = entry.provider.document,
): boolean {
  return (
    entry.lastDiskAckedSV !== null &&
    clientsWithContentBeyond(doc, Y.decodeStateVector(entry.lastDiskAckedSV)).size > 0
  );
}

function unsentUpdateFrameBytes(entry: ActivePoolEntry): number {
  return encodeSyncStep2Frame(
    entry.provider.effectiveName,
    computeUnsyncedUpdate(entry.provider.document, recoveryCopySelection(entry).baseline),
  ).byteLength;
}

function recoveryCopySelection(entry: ActivePoolEntry): RecoveryCopySelection {
  return {
    baseline:
      entry.lastDiskAckedSV ??
      (entry.serverHeldClocks === undefined
        ? (entry.lastServerSyncedSV ??
          (entry.localLoadedSnapshot ? Y.encodeStateVector(entry.localLoadedSnapshot.sv) : null))
        : Y.encodeStateVector(entry.serverHeldClocks)),
    unsentDeletions: entry.deletionReceipts?.roots ?? new Set(),
  };
}

function localCopyLoadFailed(
  persistence: ClientPersistenceProvider | null | undefined,
): Promise<boolean> {
  if (persistence === null || persistence === undefined) return Promise.resolve(false);
  return persistence.whenSynced.then(
    () => false,
    () => true,
  );
}

function sameLineageEditorKind(
  pageDoc: Y.Doc | undefined,
  source: Y.Doc,
  editorKind: DocumentEditorKind | undefined,
): DocumentEditorKind | undefined {
  if (pageDoc === undefined) return undefined;
  const epoch = source.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
  return typeof epoch === 'string' &&
    epoch.length > 0 &&
    epoch === pageDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY)
    ? editorKind
    : undefined;
}

type PoolChangeCallback = () => void;

let editorSchema: ReturnType<typeof getSchema> | null = null;

function getEditorSchema(): ReturnType<typeof getSchema> {
  editorSchema ??= getSchema(sharedExtensions);
  return editorSchema;
}

const RECYCLE_DEBOUNCE_MS = 4_000;
const CLEAR_DATA_TIMEOUT_MS = 10_000;

function holdsNoDocumentState(doc: Y.Doc): boolean {
  return (
    doc.store.clients.size === 0 &&
    doc.store.pendingStructs === null &&
    doc.store.pendingDs === null
  );
}

function holdsNothingUnconfirmed(entry: PoolEntry, doc: Y.Doc): boolean {
  if (!entry.hasSynced) return holdsNoDocumentState(doc);
  const { serverHeldClocks, deletionReceipts } = entry;
  if (serverHeldClocks === undefined) return false;
  if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) return false;
  for (const client of doc.store.clients.keys())
    if (Y.getState(doc.store, client) > (serverHeldClocks.get(client) ?? 0)) return false;
  const confirmed = deletionReceipts?.confirmedDeletions ?? Y.createDeleteSet();
  const deletedHere = Y.createDeleteSetFromStructStore(doc.store);
  return Y.equalDeleteSets(Y.mergeDeleteSets([confirmed, deletedHere]), confirmed);
}

export function hasMaterializedLocalContent(doc: Y.Doc): boolean {
  try {
    return doc.getText('source').length > 0 || doc.getXmlFragment('default').length > 0;
  } catch {
    return false;
  }
}

function isEmptyAndNeverWrittenHere(doc: Y.Doc): boolean {
  return !hasMaterializedLocalContent(doc) && Y.getState(doc.store, doc.clientID) === 0;
}

type ClientPersistenceFactory = typeof createClientPersistence;

type PeekStoredLineageEpoch = (args: PeekStoredLineageEpochArgs) => Promise<string | null>;

class ClientPersistenceClearTimeoutError extends Error {
  readonly documentPath: string;
  readonly timeoutMs: number;
  readonly clearing: Promise<void>;
  constructor(documentPath: string, timeoutMs: number, clearing: Promise<void>) {
    super(`client persistence clearData timed out for ${documentPath} after ${timeoutMs}ms`);
    this.documentPath = documentPath;
    this.timeoutMs = timeoutMs;
    this.clearing = clearing;
    this.name = 'ClientPersistenceClearTimeoutError';
  }
}

class StoredEpochPeekTimeoutError extends Error {
  readonly documentPath: string;
  readonly timeoutMs: number;
  constructor(documentPath: string, timeoutMs: number) {
    super(`stored-state epoch peek timed out for ${documentPath} after ${timeoutMs}ms`);
    this.documentPath = documentPath;
    this.timeoutMs = timeoutMs;
    this.name = 'StoredEpochPeekTimeoutError';
  }
}

class StoredCopyReadTimeoutError extends Error {
  constructor(documentPath: string, timeoutMs: number) {
    super(`reading the stored copy of ${documentPath} took longer than ${timeoutMs}ms`);
    this.name = 'StoredCopyReadTimeoutError';
  }
}

const DOC_LINEAGE_EPOCHS_BASE = 'doc-lineage-epochs-v1';

interface LineageRecord {
  readonly epoch: string;
  readonly documentId: string | null;
}

interface PoolStorage {
  readonly scope: ScopedStorageScope;
  readonly docLineageEpochs: StoredItem;
}

function poolStorageOf(scope: ScopedStorageScope | undefined): PoolStorage | undefined {
  if (scope === undefined) return undefined;
  const docLineageEpochs = localItem(DOC_LINEAGE_EPOCHS_BASE, scope);
  return docLineageEpochs === undefined ? undefined : { scope, docLineageEpochs };
}

export const FORCE_SYNC_INTERVAL_MS = 5_000;

const MAX_BUFFER_BYTES = readNumericOverride('MAX_BUFFER_BYTES', 1 * 1024 * 1024);

/**
 * Default pool capacity, coupled to `EditorActivityPool.tsx`'s `ACTIVITY_MOUNT_LIMIT` per
 * precedent #activity-suspense-use-promise(bounded-activity-mounts): this bounds warm providers, that one bounds Activity-mounted editor subtrees.
 * Moving either constant needs the other audited.
 */
export const MAX_POOL = readNumericOverride('MAX_POOL', 10);

export type HeldWriteAttempt = 'taken' | 'still-held';

export interface HeldWriteHandlers {
  readonly write: (provider: HocuspocusProvider) => HeldWriteAttempt;
  readonly pageClosed: () => void;
}

interface HeldWrite {
  readonly handlers: HeldWriteHandlers;
  readonly heldAt: number;
}

type HeldWriteEnd =
  | { readonly outcome: 'dispatched' | 'page-closed' | 'released' }
  | { readonly outcome: 'page-recycled'; readonly replacement: HocuspocusProvider };

function assertNeverHeldWriteEnd(end: never): never {
  throw new Error(`Unhandled held write end: ${JSON.stringify(end)}`);
}

function updateAlreadyIn(doc: Y.Doc, update: Uint8Array): boolean {
  const probe = new Y.Doc();
  try {
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateAsUpdate(probe);
    Y.applyUpdate(probe, update);
    const after = Y.encodeStateAsUpdate(probe);
    return before.length === after.length && before.every((byte, index) => byte === after[index]);
  } finally {
    probe.destroy();
  }
}

function queuedStates({ buffered, row }: QueuedEdits): Uint8Array[] {
  const inMemory = buffered?.fullState ?? null;
  if (row === null) return inMemory === null ? [] : [inMemory];
  if (inMemory === null || equalFlat(inMemory, row.fullState)) return [row.fullState];
  const lineage = replayLineageEpoch(row.fullState);
  return lineage !== null && replayLineageEpoch(inMemory) === lineage
    ? [Y.mergeUpdates([row.fullState, inMemory])]
    : [inMemory, row.fullState];
}

export class ProviderPool {
  private disposed = false;
  get isDisposed(): boolean {
    return this.disposed;
  }
  private readonly _entries = new Map<string, PoolEntry>();
  get entries(): ReadonlyMap<string, PoolEntry> {
    return this._entries;
  }
  get editorEntries(): ReadonlyMap<string, PoolEntry> {
    return new Map([...this._entries].filter(([, entry]) => !entry.backgroundOnly));
  }
  private lruOrder: string[] = [];
  private activePath: string | null = null;
  private visiblePaths = new Set<string>();
  private readonly maxSize: number;
  readonly readOnlyDocument: ReadOnlyDocument | undefined;
  private readonly lifecycle: CollaborationLifecycle;
  readonly session: CollaborationSession;
  private readonly recycleDebounceMs: number;
  private readonly clearDataTimeoutMs: number;
  private readonly unsyncedWorkListeners = new Set<() => void>();
  private readonly commitListeners = new Set<(documentPath: string) => void>();
  private readonly writesAwaitingServer = new Map<HocuspocusProvider, Map<object, HeldWrite>>();
  private readonly disposeListeners = new Set<() => void>();
  private readonly restartRecoveryStartListeners = new Set<
    (documentPaths: readonly string[]) => void
  >();
  private readonly homeDepartures = new Set<AbortSignal>();
  private readonly departuresWithoutLocalSave = new WeakSet<ActivePoolEntry>();
  readonly navigationSaveSteps = createUnfinishedSteps();
  private readonly providersReplaying = new Set<HocuspocusProvider>();
  private readonly replaysThatCanChangeDocument = new Set<HocuspocusProvider>();
  private onChange: PoolChangeCallback | null = null;
  private keepsPageUntilListed: ((documentPath: string) => boolean) | null = null;
  private readonly unregisterRecoveryBrain: () => void;
  private readonly unsubscribePageList: () => void;
  private readonly lineageChangeGenerations = new Map<string, number>();
  private tabIdentity: { principalId: string; tabSessionId: string } | null = null;
  private serverRestartRecoveryState: ServerRestartRecoveryState = IDLE_SERVER_RESTART_RECOVERY;
  private cachedServerInstanceId: string | null = null;
  private pendingServerInstanceKnown: PromiseWithResolvers<string> | null = null;
  private recoveryMismatchStaleClaim: string | undefined;
  private readonly handledStaleClaims = new Set<string>();
  private readonly bufferedUpdates = new Map<string, BufferedReplayUpdate>();
  private readonly copiesAwaitingPage = new Map<string, CopyAwaitingPage>();
  private readonly pendingClears = new Map<string, Promise<void>>();
  private readonly pendingRenames = new Map<string, Promise<void>>();
  private readonly pagesAwaitingCreate = new Map<string, AwaitingCreate>();
  private readonly namedWrites: ReturnType<typeof pendingDraftWrites>;
  private get unkeptNamedDrafts() {
    return this.namedWrites.drafts;
  }
  private readonly pagesMovedAway = new Map<string, MovedPage>();
  private readonly tabsClosedWhileHeld = new Set<string>();
  private readonly pagesCreatedFromHold: HeldNewPage[] = [];
  private readonly copiesOfPagesBeingSaved = new Map<string, HeldPageCopies>();
  private draftChangesInFlight = 0;
  private readonly renameSources = new Map<string, string>();
  private readonly closingForRename = new Set<string>();
  private readonly renamedSourceServerHeld = new WeakMap<PoolEntry, Set<string>>();
  private readonly createdDocumentIds = new WeakMap<Y.Doc, string>();
  private readonly pagesSentHere = new Set<string>();
  private readonly clearFailures = new Map<string, string | null>();
  private readonly persistenceFactory: ClientPersistenceFactory;
  private readonly peekStoredEpoch: PeekStoredLineageEpoch;

  private readonly storage: PoolStorage | undefined;

  private readonly storageNamespace: string | null;
  private readonly accountId: string | undefined;
  private onPrincipalMismatch: (() => void) | null = null;
  private onClientOutdated: (() => void) | null = null;
  private readonly accountMismatchProviders = new Set<HocuspocusProvider>();
  private readonly outdatedClientProviders = new Set<HocuspocusProvider>();
  private readonly redirectCounts = new WeakMap<PoolEntry, number>();
  private readonly pendingDocumentSync: PendingDocumentSync | null;
  private readonly hiddenPagesStayConnected: boolean;
  private activityPaths: ReadonlySet<string> | null = null;
  private offlineCachePath: string | null = null;
  private readonly unregisterPendingSyncLifecycle: (() => void) | undefined;
  private readonly managedProviders = new Map<HocuspocusProvider, ManagedCollaborationProvider>();
  private readonly stopWatchingDrafts: () => void;
  private readonly refreshEditAccess: () => Promise<BrainAccess>;
  private readonly isPendingBrain: (storageNamespace: string) => boolean;

  constructor(
    maxSize: number,
    options: {
      readOnlyDocument?: ReadOnlyDocument;
      recycleDebounceMs?: number;
      clearDataTimeoutMs?: number;
      storageScope?: ScopedStorageScope;
      storageNamespace?: string | null;
      accountId?: string;
      persistenceFactory?: ClientPersistenceFactory;
      peekStoredLineageEpoch?: PeekStoredLineageEpoch;
      session: CollaborationSession;
      hiddenPagesStayConnected?: boolean;
      refreshEditAccess?: () => Promise<BrainAccess>;
      isPendingBrain?: (storageNamespace: string) => boolean;
    },
  ) {
    this.maxSize = maxSize;
    this.isPendingBrain = options.isPendingBrain ?? (() => false);
    this.refreshEditAccess = options.refreshEditAccess ?? (async () => getBrowserBrainAccess());
    this.readOnlyDocument = options.readOnlyDocument;
    this.session = options.session;
    this.lifecycle = this.session.lifecycle;
    this.recycleDebounceMs = options?.recycleDebounceMs ?? RECYCLE_DEBOUNCE_MS;
    this.clearDataTimeoutMs = options?.clearDataTimeoutMs ?? CLEAR_DATA_TIMEOUT_MS;
    this.persistenceFactory = options?.persistenceFactory ?? createClientPersistence;
    this.peekStoredEpoch = options?.peekStoredLineageEpoch ?? peekStoredLineageEpoch;
    this.storage = poolStorageOf(options.storageScope);
    const storageNamespace = options?.storageNamespace ?? null;
    this.storageNamespace = storageNamespace;
    this.accountId = options?.accountId;
    if (this.accountId !== undefined && (!this.accountId || !storageNamespace)) {
      throw new Error('Account-bound persistence requires an account and brain namespace');
    }
    this.unregisterRecoveryBrain =
      this.readOnlyDocument === undefined ? registerRecoveryBrain(this.recoveryScope()) : () => {};
    this.namedWrites = pendingDraftWrites(
      this.readOnlyDocument === undefined
        ? recoveredEditsDatabaseName(this.recoveryScope())
        : undefined,
    );
    const draftSaved = () => this.emitUnsyncedWork();
    this.namedWrites.listeners.add(draftSaved);
    this.disposeListeners.add(() => this.namedWrites.listeners.delete(draftSaved));
    if (this.readOnlyDocument === undefined) {
      const pendingLocks = new Set(
        Array.from(this.unkeptNamedDrafts.keys(), (id) => `${HELD_PAGE_COPY_LOCK_PREFIX}${id}`),
      );
      void readRecoveredEdits(this.recoveryScope())
        .then(async (edits) => [edits, await heldPageCopyLocks()] as const)
        .then(([edits, heldLocks]) => {
          const resumable =
            globalThis.navigator?.locks === undefined ? new Map() : resumableHeldPages(edits);
          for (const edit of edits)
            if (
              edit.heldBy === undefined ||
              (!resumable.has(edit.heldBy) &&
                !heldLocks.has(edit.heldBy) &&
                !pendingLocks.has(edit.heldBy))
            )
              showRecoveredEdit(this.recoveryScope(), edit);
        })
        .catch((error: unknown) => console.warn('[Recovery] read failed', error));
    }
    this.hiddenPagesStayConnected = options.hiddenPagesStayConnected ?? true;
    this.pendingDocumentSync =
      this.readOnlyDocument === undefined
        ? new PendingDocumentSync({
            slot: () => {
              const storage = this.storage;
              if (storage === undefined) return null;
              const branch = UNKNOWN_BRANCH_SENTINEL;
              const record = pendingDocumentsRecord(storage.scope, branch);
              return record === undefined
                ? null
                : { key: branch, record, savedMarkers: savedMarkersRecord(storage.scope, branch) };
            },
            entry: (documentPath) => {
              const entry = this._entries.get(documentPath);
              return entry?.kind === 'active' ? entry : undefined;
            },
            open: (documentPath) => {
              if (isSystemDoc(documentPath)) return null;
              if (this._entries.size >= this.effectiveCapacity() && !this.evictLru()) return null;
              const entry = this.prewarm(documentPath, true);
              return entry?.kind === 'active' ? entry : null;
            },
            isMounted: (documentPath) =>
              !this.lifecycle.isSuspended && this.isShownInEditor(documentPath),
            isShown: (documentPath) => this.isShownInEditor(documentPath),
            blocked: (documentPath, entry) =>
              this.pagesAwaitingCreate.has(documentPath) ||
              this.draftChangesInFlight > 0 ||
              this.draftInUnsettledMove(documentPath) ||
              this.offlineCachePath !== null ||
              this.cachedServerInstanceId === null ||
              this.mismatchInFlight !== null ||
              (entry !== undefined &&
                (this.pendingClears.has(entry.documentPath) ||
                  this.accountMismatchProviders.has(entry.provider) ||
                  this.outdatedClientProviders.has(entry.provider))),
            connect: (entry) => {
              if (this.hiddenPagesStayConnected) return;
              entry.syncState = 'connecting';
              this.session.attach(entry.provider);
              this.managedProviders.get(entry.provider)?.resume();
            },
            suspend: (entry) => {
              if (this.hiddenPagesStayConnected) return;
              entry.syncState = 'suspended';
              this.managedProviders.get(entry.provider)?.suspend();
              this.notify();
            },
            release: (entry) => this.close(entry.documentPath),
            changed: () => this.emitUnsyncedWork(),
            isLocalEdit: isLocalDocumentEdit,
          })
        : null;
    this.settleInterruptedDraftMoves();
    this.stopWatchingDrafts = this.watchDraftsElsewhere();
    this.commitListeners.add((documentPath) => this.endCopiesOnceSaved(documentPath));
    this.unregisterPendingSyncLifecycle = this.pendingDocumentSync
      ? this.lifecycle.register({
          suspend: () => {},
          resume: () => this.pendingDocumentSync?.wake(),
        })
      : undefined;
    this.unsubscribePageList =
      this.readOnlyDocument === undefined
        ? subscribePageListRefreshes((refresh) => this.resolveEditorKinds(refresh))
        : () => {};
  }

  private resolveEditorKinds({ generation, snapshot: listing }: PageListRefresh): void {
    for (const [documentPath, recorded] of this.lineageChangeGenerations)
      if (recorded < generation) this.lineageChangeGenerations.delete(documentPath);
    for (const entry of this.entries.values()) {
      if (entry.kind !== 'active' || this.lineageChangeGenerations.has(entry.documentPath))
        continue;
      const nextKind = snapshotDocumentEditorKind(listing, entry.documentPath);
      const nextScope = listing.scope ?? brainDirectoryScope();
      if (
        entry.editorKind !== undefined &&
        (entry.editorKindScope === undefined || entry.editorKindScope === nextScope)
      )
        continue;
      if (nextKind === undefined && entry.editorKindScope === nextScope) continue;
      entry.editorKind = nextKind;
      entry.editorKindScope = nextScope;
    }
  }

  private listingPostdatesLineage(entry: ActivePoolEntry): boolean {
    const listing = getPageListCache();
    if (listing === null || entry.editorKind === undefined) return false;
    if ((listing.scope ?? brainDirectoryScope()) !== entry.editorKindScope) return false;
    const listedKind = snapshotDocumentEditorKind(listing, entry.documentPath);
    return listedKind !== undefined && listedKind !== entry.editorKind;
  }

  setTabIdentity(identity: { principalId: string; tabSessionId: string }): void {
    if (this.accountId !== undefined && identity.principalId !== this.accountId) {
      throw new Error('Cannot change the account owning this provider pool');
    }
    this.tabIdentity = identity;
  }

  setExpectedServerInstanceId(id: string | null): void {
    const observed = id !== null && id.length > 0 ? id : null;
    const known =
      this.cachedServerInstanceId !== null && this.cachedServerInstanceId.length > 0
        ? this.cachedServerInstanceId
        : null;

    if (known !== null && observed === known) return;

    if (known !== null && observed !== null) dismissAllDocumentSaveNotices();

    if (this.accountId === undefined && known !== null && observed !== null) {
      this.handleServerInstanceMismatch(known);
      this.cachedServerInstanceId = observed;
      this.resolvePendingServerInstanceKnown(observed);
      return;
    }

    this.cachedServerInstanceId = id;
    if (observed === null) return;
    this.resolvePendingServerInstanceKnown(observed);
    this.attachDeferredPersistence();
    this.pendingDocumentSync?.wake();
  }

  private resolvePendingServerInstanceKnown(id: string): void {
    if (this.pendingServerInstanceKnown === null) return;
    const pending = this.pendingServerInstanceKnown;
    this.pendingServerInstanceKnown = null;
    pending.resolve(id);
  }

  whenServerInstanceKnown(): Promise<string> {
    if (this.cachedServerInstanceId !== null && this.cachedServerInstanceId.length > 0) {
      return Promise.resolve(this.cachedServerInstanceId);
    }
    if (this.pendingServerInstanceKnown !== null) {
      return this.pendingServerInstanceKnown.promise;
    }
    this.pendingServerInstanceKnown = Promise.withResolvers<string>();
    return this.pendingServerInstanceKnown.promise;
  }

  private buildPersistence(
    storage: PoolStorage,
    documentPath: string,
    doc: Y.Doc,
    serverSnapshot?: Uint8Array,
  ): ClientPersistenceProvider {
    return this.persistenceFactory({
      branch: UNKNOWN_BRANCH_SENTINEL,
      documentPath,
      doc,
      serverSnapshot,
      storageScope: storage.scope,
    });
  }

  private validateStoredStateThenAttach(entry: ActivePoolEntry): Promise<void> {
    const storage = this.storage;
    if (storage === undefined || this.isAwaitingOrMovedPage(entry.documentPath))
      return Promise.resolve();
    entry.persistenceAttachTask ??= this.runStoredStateValidation(entry, storage);
    return entry.persistenceAttachTask;
  }

  private async runStoredStateValidation(
    entry: ActivePoolEntry,
    storage: PoolStorage,
  ): Promise<void> {
    const documentPath = entry.documentPath;
    const entryIsCurrent = (): boolean =>
      this._entries.get(documentPath) === entry &&
      entry.kind === 'active' &&
      entry.persistence === null &&
      !this.pendingClears.has(documentPath) &&
      !this.clearFailures.has(documentPath);
    if (!entryIsCurrent()) return;
    let storedEpoch: string | null;
    try {
      storedEpoch = await this.withStorageDeadline(
        this.peekStoredEpoch({
          branch: UNKNOWN_BRANCH_SENTINEL,
          documentPath,
          storageScope: storage.scope,
        }),
        () => new StoredEpochPeekTimeoutError(documentPath, this.clearDataTimeoutMs),
      );
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-persistence-attach-failed',
        ...this.recoveryTelemetryBase(documentPath),
        phase: 'peek',
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!entryIsCurrent()) return;
    if (storedEpoch === null) {
      this.attachValidatedPersistence(entry, storage);
      return;
    }
    if (!entry.hasSynced) {
      await this.awaitFirstSyncOrDestroy(entry);
      if (!entryIsCurrent() || !entry.hasSynced) return;
    }
    const liveEpochRaw = entry.provider.document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
    const liveEpoch =
      typeof liveEpochRaw === 'string' && liveEpochRaw.length > 0 ? liveEpochRaw : null;
    if (liveEpoch === storedEpoch) {
      this.attachValidatedPersistence(entry, storage);
      return;
    }
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-doc-lineage-mismatch',
      ...this.recoveryTelemetryBase(documentPath),
      via: 'stored-state-validation',
      staleEpoch: storedEpoch,
      liveEpoch: liveEpoch ?? '<absent>',
    });
    if (entry.openedAwaitingCreate) {
      try {
        await this.clearCopyOfEarlierPage(documentPath);
      } catch (err: unknown) {
        this.clearFailures.set(documentPath, null);
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-client-persistence-attach-failed',
          ...this.recoveryTelemetryBase(documentPath),
          phase: 'clear-earlier-page',
          errorName: err instanceof Error ? err.name : 'non-error-throw',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (entryIsCurrent()) this.attachValidatedPersistence(entry, storage);
      return;
    }
    const wasActive = this.activePath === documentPath;
    await this.clearAndReopen(documentPath, wasActive, entry.backgroundOnly);
  }

  private async clearCopyOfEarlierPage(documentPath: string): Promise<void> {
    const branch = UNKNOWN_BRANCH_SENTINEL;
    const stored = await this.readStoredCopy(documentPath, branch);
    if (stored === null) return;
    try {
      if (!isHeldByServer(stored) && !(await isServerSnapshot(stored.document, stored)))
        await preserveDocument(
          'clear-earlier-page',
          this.recoveryScope(),
          documentPath,
          branch,
          undefined,
          stored.document,
          undefined,
          true,
          'document-deleted',
          selectionFromConfirmedState(stored.document, stored.confirmedServerState),
        );
    } finally {
      stored.document.destroy();
    }
    try {
      await this.withClearDataTimeout(
        documentPath,
        this.deleteStoredCopy(documentPath, branch, stored.rows),
      );
    } catch (error) {
      if (!(error instanceof StoredCopyChangedError)) throw error;
      await this.clearCopyOfEarlierPage(documentPath);
    }
  }

  private attachValidatedPersistence(entry: ActivePoolEntry, storage: PoolStorage): void {
    const documentPath = entry.documentPath;
    try {
      const persistence = this.buildPersistence(
        storage,
        documentPath,
        entry.provider.document,
        entry.serverSnapshot,
      );
      delete entry.serverSnapshot;
      entry.persistence = persistence;
      entry.persistenceBranch = UNKNOWN_BRANCH_SENTINEL;
      this.recordConfirmedServerState(entry);
      this.notify();
      this.lifecycle.retry();
      this.scheduleCacheBackfill(entry, persistence);
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-persistence-attach-failed',
        ...this.recoveryTelemetryBase(documentPath),
        phase: 'attach',
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private scheduleCacheBackfill(
    entry: ActivePoolEntry,
    persistence: ClientPersistenceProvider,
  ): void {
    void this.backfillCacheAfterFirstSync(entry, persistence).catch((err: unknown) => {
      if (
        err instanceof ClientPersistenceLineageMismatchError &&
        this._entries.get(entry.documentPath) === entry &&
        entry.kind === 'active' &&
        entry.persistence === persistence
      ) {
        this.reportCopyOfOtherLineage(entry.documentPath, 'backfill', err);
        void this.clearAndReopen(
          entry.documentPath,
          this.activePath === entry.documentPath,
          entry.backgroundOnly,
        );
        return;
      }
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-persistence-attach-failed',
        ...this.recoveryTelemetryBase(entry.documentPath),
        phase: 'backfill',
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private async backfillCacheAfterFirstSync(
    entry: ActivePoolEntry,
    persistence: ClientPersistenceProvider,
  ): Promise<void> {
    if ((await persistence.whenSynced) !== 'loaded') return;
    if (!entry.hasSynced) {
      await this.awaitFirstSyncOrDestroy(entry);
    }
    if (
      this._entries.get(entry.documentPath) !== entry ||
      entry.kind !== 'active' ||
      entry.persistence !== persistence ||
      !entry.hasSynced
    ) {
      return;
    }
    await persistence.flushFullState();
    if (entry.persistence === persistence) entry.serverCopyStored = true;
  }

  private async awaitFirstSyncOrDestroy(entry: ActivePoolEntry): Promise<void> {
    if (entry.hasSynced) return;
    await new Promise<void>((resolve) => {
      const settle = (): void => {
        entry.provider.off('synced', settle);
        entry.provider.off('destroy', settle);
        resolve();
      };
      entry.provider.on('synced', settle);
      entry.provider.on('destroy', settle);
    });
  }

  private attachDeferredPersistence(): void {
    for (const entry of Array.from(this._entries.values())) {
      if (entry.kind !== 'active') continue;
      if (entry.persistence !== null) continue;
      if (this._entries.get(entry.documentPath) !== entry) continue;
      void this.validateStoredStateThenAttach(entry);
    }
  }

  getServerRestartRecoveryState(): ServerRestartRecoveryState {
    return this.serverRestartRecoveryState;
  }

  onServerRestartRecoveryStart(listener: (documentPaths: readonly string[]) => void): () => void {
    this.restartRecoveryStartListeners.add(listener);
    return () => {
      this.restartRecoveryStartListeners.delete(listener);
    };
  }

  observeDiskAck(documentPath: string, sv: Uint8Array): void {
    const written = mergeStateVectors(this.diskAckedSVs.get(documentPath) ?? null, sv);
    if (written === null) return;
    this.diskAckedSVs.set(documentPath, written);
    void this.settleSavedReplay(documentPath);
    const entry = this.entries.get(documentPath);
    if (entry?.kind !== 'active') return;
    entry.lastDiskAckedSV = written;
    this.recordConfirmedServerState(entry);
  }

  observeDiskAckBatch(svsByPath: Record<string, Uint8Array>): void {
    for (const [documentPath, sv] of Object.entries(svsByPath)) {
      this.observeDiskAck(documentPath, sv);
    }
  }

  private readonly diskAckedSVs = new Map<string, Uint8Array>();

  private withDiskAck(confirmed: Y.Snapshot, documentPath: string): Y.Snapshot {
    const written = this.diskAckedSVs.get(documentPath);
    return written === undefined
      ? confirmed
      : snapshotReaching(confirmed, Y.decodeStateVector(written));
  }

  private async settleSavedReplay(documentPath: string): Promise<void> {
    const buffered = this.bufferedUpdates.get(documentPath);
    if (buffered?.confirmedServerState === undefined || buffered.fullState === null) return;
    const { fullState } = buffered;
    const confirmed = this.withDiskAck(buffered.confirmedServerState, documentPath);
    if (!Y.snapshotContainsUpdate(confirmed, fullState)) return;
    const key = { ...this.recoveryScope(), branch: buffered.branch, documentPath };
    const isCurrent = () => this.bufferedUpdates.get(documentPath) === buffered;
    try {
      let row = await readReplayOutboxEntry(key);
      while (row !== null) {
        if (
          replayLineageEpoch(row.fullState) !== replayLineageEpoch(fullState) ||
          !Y.snapshotContainsUpdate(confirmed, row.fullState)
        )
          return;
        const claimed = await consumeReplayOutboxEntry(key, isCurrent, row);
        row = typeof claimed === 'object' ? claimed : null;
      }
    } catch (error) {
      this.reportOutboxDiscardFailure(documentPath, error);
      return;
    }
    if (!isCurrent()) return;
    this.bufferedUpdates.delete(documentPath);
    this.emitUnsyncedWork();
  }

  private readonly docLineages = new Map<string, LineageRecord>();

  private readStoredLineages(): Map<string, LineageRecord> {
    const lineages = new Map<string, LineageRecord>();
    try {
      const raw = this.storage?.docLineageEpochs.read() ?? null;
      if (raw === null) return lineages;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return lineages;
      const envelope = parsed as {
        branch?: unknown;
        epochs?: unknown;
        documentIds?: unknown;
      };
      if (envelope.branch !== UNKNOWN_BRANCH_SENTINEL) return lineages;
      if (typeof envelope.epochs !== 'object' || envelope.epochs === null) return lineages;
      const documentIds = new Map(
        typeof envelope.documentIds === 'object' && envelope.documentIds !== null
          ? Object.entries(envelope.documentIds as Record<string, unknown>)
          : [],
      );
      for (const [documentPath, epoch] of Object.entries(
        envelope.epochs as Record<string, unknown>,
      )) {
        if (typeof epoch !== 'string' || epoch.length === 0) continue;
        const documentId = documentIds.get(documentPath);
        lineages.set(documentPath, {
          epoch,
          documentId: typeof documentId === 'string' && documentId.length > 0 ? documentId : null,
        });
      }
    } catch (err: unknown) {
      console.warn(
        JSON.stringify({
          event: 'ok-lineage-epoch-envelope-read-error',
          errorName: err instanceof Error ? err.name : typeof err,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return lineages;
  }

  private getRecordedLineage(
    documentPath: string,
    stored?: Map<string, LineageRecord>,
  ): LineageRecord | null {
    return (
      this.docLineages.get(documentPath) ??
      (stored ?? this.readStoredLineages()).get(documentPath) ??
      null
    );
  }

  private persistLineageChange(documentPath: string, lineage: LineageRecord | null): void {
    const lineages = this.readStoredLineages();
    if (lineage === null) {
      if (!lineages.delete(documentPath)) return;
    } else {
      lineages.set(documentPath, lineage);
    }
    const recorded = [...lineages];
    this.storage?.docLineageEpochs.write(
      JSON.stringify({
        branch: UNKNOWN_BRANCH_SENTINEL,
        epochs: Object.fromEntries(recorded.map(([name, { epoch }]) => [name, epoch])),
        documentIds: Object.fromEntries(
          recorded.flatMap(([name, { documentId }]) =>
            documentId === null ? [] : [[name, documentId]],
          ),
        ),
      }),
    );
  }

  private recordLineage(documentPath: string, lineage: LineageRecord): void {
    const known = this.docLineages.get(documentPath);
    if (known?.epoch === lineage.epoch && known.documentId === lineage.documentId) return;
    this.docLineages.set(documentPath, lineage);
    this.persistLineageChange(documentPath, lineage);
  }

  private deleteLineageRecord(documentPath: string): void {
    this.docLineages.delete(documentPath);
    this.persistLineageChange(documentPath, null);
  }

  private forgetOtherLineageAt(documentPath: string, lineage: string | null): void {
    this.docLineages.delete(documentPath);
    if (lineage !== null && this.getRecordedLineage(documentPath)?.epoch !== lineage)
      this.persistLineageChange(documentPath, null);
  }

  private withStorageDeadline<T>(work: Promise<T>, overdue: () => Error): Promise<T> {
    return withResponsiveDeadline(work, this.clearDataTimeoutMs, overdue);
  }

  private withClearDataTimeout(documentPath: string, clear: Promise<void>): Promise<void> {
    return this.withStorageDeadline(
      clear,
      () => new ClientPersistenceClearTimeoutError(documentPath, this.clearDataTimeoutMs, clear),
    );
  }

  private recoveryTelemetryBase(
    documentPath: string,
    staleClaimOverride?: string | undefined,
  ): { documentPath: string; branch: string; serverInstanceId?: string; project?: string } {
    const branch = UNKNOWN_BRANCH_SENTINEL;
    const base: {
      documentPath: string;
      branch: string;
      serverInstanceId?: string;
      project?: string;
    } = {
      documentPath,
      branch,
    };
    const stale =
      staleClaimOverride !== undefined ? staleClaimOverride : this.recoveryMismatchStaleClaim;
    if (stale !== undefined && stale.length > 0) {
      base.serverInstanceId = stale;
    }
    if (this.storageNamespace !== null) {
      base.project = brainInLogs(this.storageNamespace);
    }
    return base;
  }

  private emitStructuredClientRecoveryEvent(parts: Record<string, string | number>): void {
    console.warn(JSON.stringify(parts));
  }

  private awaitsSaveReport(entry: ActivePoolEntry): boolean {
    return (
      this.accountId === undefined &&
      entry.lastDiskAckedSV === null &&
      !isManagedArtifactRoom(entry.documentPath)
    );
  }

  private confirmedServerStateOf(entry: ActivePoolEntry): Uint8Array | null {
    return this.awaitsSaveReport(entry) ? null : confirmedServerState(entry);
  }

  private recordConfirmedServerState(entry: ActivePoolEntry): void {
    const state = this.confirmedServerStateOf(entry);
    if (state === null || entry.persistence === null) return;
    void entry.persistence.recordConfirmedServerState?.(state).catch((error: unknown) => {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-server-snapshot-save-failed',
        ...this.recoveryTelemetryBase(entry.documentPath),
        via: 'confirmed-state',
        errorName: error instanceof Error ? error.name : 'non-error-throw',
      });
    });
  }

  private async returnClaimedReplay(
    key: ReplayOutboxKey,
    claimed: ReplayOutboxEntry,
  ): Promise<'outbox' | 'nothing'> {
    try {
      return (await writeReplayOutboxEntry(key, claimed)) ? 'outbox' : 'nothing';
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-buffer-replay-outbox-return-failed',
        ...this.recoveryTelemetryBase(key.documentPath),
        ...this.outboxFailureFields(err),
      });
      return 'nothing';
    }
  }

  private outboxFailureFields(err: unknown): {
    failureKind: 'timeout' | 'rejected';
    errorName: string;
    errorMessage: string;
  } {
    return {
      failureKind: err instanceof ReplayOutboxTimeoutError ? 'timeout' : 'rejected',
      errorName: err instanceof Error ? err.name : 'non-error-throw',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  private emitStructuredClientBreadcrumb(parts: Record<string, string | number | boolean>): void {
    console.info(JSON.stringify(parts));
  }

  private clearRecoveryMismatchStaleClaimIfTerminal(): void {
    const kind = this.serverRestartRecoveryState.kind;
    if (kind === 'idle' || kind === 'failed') {
      this.recoveryMismatchStaleClaim = undefined;
    }
  }

  private beginServerRestartRecovery(documentPaths: readonly string[], startedAt: number): void {
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-restart-recovery-begin',
      phase: 'keeping-edits',
      docCount: documentPaths.length,
    });
    this.serverRestartRecoveryState = {
      kind: 'recovering',
      phase: 'keeping-edits',
      documentPaths,
      failedPaths: [],
      startedAt,
    };
    for (const listener of this.restartRecoveryStartListeners) listener(documentPaths);
    for (const documentPath of documentPaths) {
      invalidateSyncPromise(documentPath);
    }
    this.notify();
  }

  private enterServerRestartReconnect(
    documentPaths: readonly string[],
    failedPaths: readonly string[],
    startedAt: number,
    failureReason: 'clear-data-failed' | 'clear-data-timeout',
  ): void {
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-restart-recovery-reconnecting',
      docCount: documentPaths.length,
      failedCount: failedPaths.length,
    });
    if (documentPaths.length === 0) {
      this.serverRestartRecoveryState =
        failedPaths.length === 0
          ? IDLE_SERVER_RESTART_RECOVERY
          : {
              kind: 'failed',
              reason: failureReason,
              documentPaths: failedPaths,
              failedPaths,
              startedAt,
            };
      this.clearRecoveryMismatchStaleClaimIfTerminal();
      this.notify();
      return;
    }

    this.serverRestartRecoveryState = {
      kind: 'recovering',
      phase: 'reconnecting',
      documentPaths,
      failedPaths,
      startedAt,
      ...(failedPaths.length > 0 ? { clearFailureReason: failureReason } : {}),
    };
    this.notify();
  }

  private markServerRestartRecoverySynced(documentPath: string): void {
    const state = this.serverRestartRecoveryState;
    if (state.kind !== 'recovering' || state.phase !== 'reconnecting') return;
    if (!state.documentPaths.includes(documentPath)) return;

    const remaining = state.documentPaths.filter((candidate) => candidate !== documentPath);
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-restart-recovery-synced',
      documentPath,
      remaining: remaining.length,
    });
    if (remaining.length > 0) {
      this.serverRestartRecoveryState = { ...state, documentPaths: remaining };
      return;
    }

    if (state.failedPaths.length > 0) {
      this.serverRestartRecoveryState = {
        kind: 'failed',
        reason: state.clearFailureReason ?? 'clear-data-failed',
        documentPaths: state.failedPaths,
        failedPaths: state.failedPaths,
        startedAt: state.startedAt,
      };
      this.clearRecoveryMismatchStaleClaimIfTerminal();
      return;
    }

    this.serverRestartRecoveryState = IDLE_SERVER_RESTART_RECOVERY;
    this.clearRecoveryMismatchStaleClaimIfTerminal();
  }

  setRecoveryDocumentCreation(policy: RecoveryDocumentCreation | undefined): void {
    setRecoveryDocumentCreation(this.recoveryScope(), policy);
  }

  private mismatchInFlight: Promise<void> | null = null;
  private onRenameRedirect: RenameRedirectHandler | null = null;
  private onDocDeleted:
    | ((args: { documentPath: string; hadOpenProvider: boolean }) => void)
    | null = null;
  canFollowListedChange(documentPath: string): boolean {
    return (
      this.entries.get(documentPath)?.kind === 'active' && !this.pendingClears.has(documentPath)
    );
  }

  waitForRedirect(documentPath: string, onUnavailable: () => void): boolean {
    const entry = this.entries.get(documentPath);
    if (entry?.kind !== 'active' || entry.syncState === 'suspended') return false;
    entry.onRedirectUnavailable = onUnavailable;
    return true;
  }

  setOnRenameRedirect(cb: RenameRedirectHandler | null): void {
    this.onRenameRedirect = cb;
  }
  setOnDocDeleted(
    cb: ((args: { documentPath: string; hadOpenProvider: boolean }) => void) | null,
  ): void {
    this.onDocDeleted = cb;
  }

  setOnChange(cb: PoolChangeCallback | null): void {
    this.onChange = cb;
  }

  setKeepsPageUntilListed(keeps: ((documentPath: string) => boolean) | null): void {
    this.keepsPageUntilListed = keeps;
  }

  private notify(): void {
    this.onChange?.();
  }

  private evictListeners = new Set<(documentPath: string, cause: EditorTeardownCause) => void>();

  onEvict(cb: (documentPath: string, cause: EditorTeardownCause) => void): () => void {
    this.evictListeners.add(cb);
    return () => {
      this.evictListeners.delete(cb);
    };
  }

  private fireEvict(documentPath: string): void {
    const cause: EditorTeardownCause = this.closingForRename.has(documentPath)
      ? 'renamed'
      : 'closed';
    for (const listener of this.evictListeners) {
      try {
        listener(documentPath, cause);
      } catch (err) {
        console.warn(`[ProviderPool] evict listener threw for ${documentPath}:`, err);
      }
    }
  }

  private touch(documentPath: string): void {
    const idx = this.lruOrder.indexOf(documentPath);
    if (idx !== -1) this.lruOrder.splice(idx, 1);
    this.lruOrder.push(documentPath);
  }

  setVisiblePaths(names: ReadonlySet<string>): void {
    const next = new Set<string>();
    for (const documentPath of names) {
      if (!isSystemDoc(documentPath)) next.add(documentPath);
    }

    if (
      next.size === this.visiblePaths.size &&
      [...next].every((documentPath) => this.visiblePaths.has(documentPath))
    ) {
      return;
    }

    this.visiblePaths = next;
    this.closeMovedPagesNoLongerShown();
    this.trimToCapacity();
    this.reconcileSubscriptions();
    mark('ok/pool/visible-set', {
      visibleCount: this.visiblePaths.size,
      poolSize: this.entries.size,
    });
  }

  setActivityPaths(names: ReadonlySet<string>): boolean {
    this.activityPaths = names;
    this.closeMovedPagesNoLongerShown();
    const managed = this.reconcileSubscriptions();
    this.pendingDocumentSync?.wake();
    return managed;
  }

  private canResumeDocument(documentPath: string): boolean {
    if (this.isAwaitingOrMovedPage(documentPath)) return false;
    return (
      this.hiddenPagesStayConnected ||
      this.isShownInEditor(documentPath) ||
      this.offlineCachePath === documentPath ||
      this.isTakingOverInBackground(documentPath)
    );
  }

  private reconcileSubscriptions(): boolean {
    if (this.hiddenPagesStayConnected) return false;
    for (const [documentPath, entry] of this._entries) {
      if (entry.kind !== 'active') continue;
      const managed = this.managedProviders.get(entry.provider);
      if (
        this.canResumeDocument(documentPath) &&
        (!this.lifecycle.isSuspended || this.isTakingOverInBackground(documentPath))
      )
        managed?.resume();
      else managed?.suspend();
    }
    return true;
  }

  protected isTakingOverInBackground(documentPath: string): boolean {
    return this.pendingDocumentSync?.isDraining(documentPath) ?? false;
  }

  private isShownInEditor(documentPath: string): boolean {
    return this.isProtected(documentPath) || this.activityPaths?.has(documentPath) === true;
  }

  private isProtected(documentPath: string): boolean {
    return documentPath === this.activePath || this.visiblePaths.has(documentPath);
  }

  private effectiveCapacity(): number {
    const protectedCount =
      this.visiblePaths.size +
      (this.activePath !== null && !this.visiblePaths.has(this.activePath) ? 1 : 0);
    return Math.max(this.maxSize, protectedCount);
  }

  private trimToCapacity(): void {
    while (this.entries.size > this.effectiveCapacity() && this.evictLru()) {}
  }

  private openReadOnly(source: ReadOnlyDocument): PoolEntry {
    const existing = this.entries.get(source.documentPath);
    if (existing) return existing;
    const provider = this.session.createProvider({
      name: source.documentPath,
      token: buildAuthToken('page', null, null),
    });
    markReadOnlyDocumentProvider(provider);
    provider.awareness?.setLocalState(null);
    const entry: ActivePoolEntry = {
      kind: 'active',
      backgroundOnly: false,
      provider,
      documentPath: source.documentPath,
      poolEventId: randomUUID(),
      lastAccessedAt: Date.now(),
      syncState: 'connecting',
      hasSynced: false,
      lastServerSyncedSV: null,
      lastDiskAckedSV: null,
      lineageEpochRecordAtOpen: null,
      pendingBrainCopy: false,
      persistenceBranch: '',
      persistence: null,
      pendingRecycleTimer: null,
      serverDrivenCloseReauthInFlight: false,
      serverDrivenCloseReauthAttempts: 0,
    };
    provider.on('synced', ({ state }: { state: boolean }) => {
      if (!state) return;
      entry.syncState = 'synced';
      entry.hasSynced = true;
      this.notify();
    });
    provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
      if (reason === COLLABORATION_REJECTION.permissionDenied) {
        console.warn(
          JSON.stringify({
            event: 'ok-file-auth-recheck',
            documentPath: source.documentPath,
            reason,
          }),
        );
        this.session.detach(provider);
        source.onRejected(COLLABORATION_REJECTION.permissionDenied);
        return;
      }
      if (
        reason === COLLABORATION_REJECTION.residentLimit ||
        reason === COLLABORATION_REJECTION.documentOpenTooLarge
      ) {
        console.warn(
          JSON.stringify({
            event: 'ok-file-auth-unavailable',
            documentPath: source.documentPath,
            reason,
          }),
        );
        this.session.detach(provider);
        source.onRejected(reason);
        return;
      }
      const rejection = parseDocumentAuthRejection(reason);
      if (rejection === null) {
        console.warn(JSON.stringify({ event: 'ok-auth-failed-unknown-reason', reason }));
        this.session.detach(provider);
        source.onRejected('unknown-rejection');
        return;
      }
      const kind = rejection.kind;
      switch (kind) {
        case COLLABORATION_REJECTION.temporarilyUnavailable:
          return;
        case 'rename-redirect':
          if (rejection.payload === undefined) {
            console.warn(
              JSON.stringify({
                event: 'rename-redirect-missing-payload',
                fromDocumentPath: source.documentPath,
              }),
            );
            return;
          }
          this.session.detach(provider);
          source.onRenameRedirect(rejection.payload);
          return;
        case 'brain-mismatch':
        case 'server-instance-mismatch':
        case 'doc-lineage-mismatch':
        case 'client-outdated':
        case COLLABORATION_REJECTION.projectOpenFailed:
        case CLOUD_AUTH_ERROR.principalMismatch:
        case 'doc-deleted':
        case COLLABORATION_REJECTION.documentNotText:
        case COLLABORATION_REJECTION.editAccessRequired:
          this.session.detach(provider);
          source.onRejected(kind);
          return;
        default: {
          const exhaustive: never = kind;
          return exhaustive;
        }
      }
    });
    provider.on('disconnect', () => {
      entry.syncState = 'disconnected';
      this.notify();
    });
    this._entries.set(source.documentPath, entry);
    this.touch(source.documentPath);
    this.notify();
    return entry;
  }

  open(documentPath: string, backgroundOnly = false, listedDocumentId?: string): PoolEntry | null {
    if (this.readOnlyDocument !== undefined)
      return documentPath === this.readOnlyDocument.documentPath && !backgroundOnly
        ? this.openReadOnly(this.readOnlyDocument)
        : null;
    if (isSystemDoc(documentPath)) return null;
    if (!backgroundOnly) this.tabsClosedWhileHeld.delete(documentPath);

    const pooled = this.entries.get(documentPath);
    if (this.pendingRenames.has(documentPath)) return pooled?.kind === 'active' ? pooled : null;
    if (
      pooled !== undefined &&
      pooled.kind === 'active' &&
      pooled.hasSynced &&
      pooled.syncState === 'disconnected' &&
      pooled.provider.unsyncedChanges === 0 &&
      isEmptyAndNeverWrittenHere(pooled.provider.document)
    ) {
      mark('ok/pool/recycle-disconnected-on-open', { documentPath });
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-recycle-disconnected-on-open',
        documentPath,
      });
      this.recycleDisconnectedEntry(documentPath);
      const reopened = this.entries.get(documentPath);
      if (reopened !== undefined) return reopened;
    }

    const existing = this.entries.get(documentPath);
    if (existing) {
      if (!backgroundOnly) existing.backgroundOnly = false;
      const copies =
        this.pagesAwaitingCreate.get(documentPath)?.copies ??
        this.copiesOfPagesBeingSaved.get(documentPath);
      if (copies !== undefined && !backgroundOnly) copies.tabClosed = false;
      const previousAccessedAt = existing.lastAccessedAt;
      existing.lastAccessedAt = Date.now();
      this.touch(documentPath);
      this.notify();
      mark('ok/pool/open', {
        documentPath,
        hit: true,
        lastAccessedAt: previousAccessedAt,
        poolEventId: existing.poolEventId,
      });
      mark.count('ok/pool/open', { hit: true });
      return existing;
    }

    const openStartMs = Date.now();

    if (this.entries.size >= this.effectiveCapacity()) {
      this.evictLru();
    }

    const expectedServerInstanceId = this.cachedServerInstanceId;
    const openedAwaitingCreate = this.pagesAwaitingCreate.has(documentPath);
    const lineageRecordAtOpen = openedAwaitingCreate ? null : this.getRecordedLineage(documentPath);
    const lineageEpochRecordAtOpen = lineageRecordAtOpen?.epoch ?? null;
    const tabIdentityAtOpen = this.tabIdentity;
    let claimedLineageEpoch = lineageEpochRecordAtOpen;
    let namesKnownPage = isCloudHost() || this.pagesSentHere.has(documentPath);
    const document = new Y.Doc();
    const provider = createCollaborationProvider(
      {
        name: documentPath,
        document,
        token: () =>
          buildAuthToken(
            'page',
            tabIdentityAtOpen,
            this.accountId !== undefined
              ? null
              : openedAwaitingCreate
                ? this.cachedServerInstanceId
                : expectedServerInstanceId,
            {
              expectedDocLineageEpoch: claimedLineageEpoch,
              expectedDocumentId:
                this.createdDocumentIds.get(document) ??
                (namesKnownPage
                  ? (documentLineageId(document) ?? lineageRecordAtOpen?.documentId)
                  : null) ??
                listedDocumentId,
            },
          ),
      },
      this.session,
    );
    trackSyncFailure(documentPath, provider);
    if (openedAwaitingCreate) {
      markAwaitingCreate(provider);
      const keepHeldText = () => {
        const copies = this.heldPageCopiesShownAs(documentPath, provider);
        if (copies !== null) this.scheduleHeldPageCopy(copies);
      };
      provider.document.on('update', keepHeldText);
      provider.on('destroy', () => provider.document.off('update', keepHeldText));
    }

    reconcileCacheLoadsThroughSync(provider);
    const lineageLeftByFailedClear = this.clearFailures.get(documentPath);
    if (lineageLeftByFailedClear !== undefined) {
      void this.runCloseAndClearPersistence(documentPath, {
        movedLineage: lineageLeftByFailedClear,
      });
    }
    const pendingClearForPath = this.pendingClears.get(documentPath);
    const pendingBrainCopy =
      lineageEpochRecordAtOpen === null &&
      this.storageNamespace !== null &&
      this.isPendingBrain(this.storageNamespace);
    const idbAttachStart = import.meta.env.PROD === true ? 0 : performance.now();
    const restored =
      pendingClearForPath === undefined &&
      !openedAwaitingCreate &&
      (lineageEpochRecordAtOpen !== null ||
        this.pendingDocumentSync?.pendingPaths().includes(documentPath))
        ? readBeforeSync({
            ...this.recoveryScope(),
            branch: UNKNOWN_BRANCH_SENTINEL,
            documentPath,
          }).catch((error: unknown) => {
            this.reportUnreadableStoredCopy(documentPath, error);
            return undefined;
          })
        : undefined;
    const persistence: ClientPersistenceProvider | null =
      this.storage !== undefined &&
      pendingClearForPath === undefined &&
      !openedAwaitingCreate &&
      (lineageEpochRecordAtOpen !== null || pendingBrainCopy)
        ? this.buildPersistence(this.storage, documentPath, provider.document)
        : null;
    if (import.meta.env.PROD !== true) {
      if (persistence !== null) {
        mark('ok/pool/idb-attach', { documentPath }, { startTime: idbAttachStart, duration: 0 });
        persistence.whenSynced.then(
          (load) => {
            if (load !== 'loaded') return;
            const now = performance.now();
            mark(
              'ok/pool/synced-after-idb',
              { documentPath, durationMs: Math.round((now - idbAttachStart) * 1000) / 1000 },
              { startTime: idbAttachStart, duration: now - idbAttachStart },
            );
          },
          () => undefined,
        );
      } else {
        mark(
          'ok/pool/idb-bypass-no-epoch',
          {
            documentPath,
            reason:
              this.storage === undefined
                ? 'no-storage-scope'
                : pendingClearForPath !== undefined
                  ? 'pending-clear'
                  : 'stored-state-validation',
          },
          { startTime: idbAttachStart, duration: 0 },
        );
      }
    }

    let incomingServerDoc = persistence === null ? new Y.Doc() : null;
    const poolEventId = randomUUID();
    const listing = getPageListCache();
    const listingSuppressed =
      this.lineageChangeGenerations.get(documentPath) === pageListRefreshGeneration();
    const entry: ActivePoolEntry = {
      backgroundOnly,
      kind: 'active',
      provider,
      persistence,
      lastServerSyncedSV: null,
      lastDiskAckedSV: this.diskAckedSVs.get(documentPath) ?? null,
      syncState: 'connecting',
      documentPath,
      lastAccessedAt: Date.now(),
      poolEventId,
      hasSynced: false,
      pendingRecycleTimer: null,
      serverDrivenCloseReauthInFlight: false,
      serverDrivenCloseReauthAttempts: 0,
      lineageEpochRecordAtOpen,
      openedAwaitingCreate,
      pendingBrainCopy,
      persistenceBranch: UNKNOWN_BRANCH_SENTINEL,
      editorKind: listingSuppressed ? undefined : snapshotDocumentEditorKind(listing, documentPath),
      ...(!listingSuppressed && listing !== null
        ? { editorKindScope: listing.scope ?? brainDirectoryScope() }
        : {}),
    };
    mark('ok/pool/open', { documentPath, hit: false, poolEventId });
    mark.count('ok/pool/open', { hit: false });

    let offline: OfflineEdits | undefined = restored && { restored };
    const noteUnsentEdits = () => {
      const held = entry.serverHeldClocks?.get(document.clientID) ?? 0;
      if (Y.getState(document.store, document.clientID) > held)
        offline = { start: held, ...offline };
    };
    const settleOfflineWords = () => {
      const pending = offline;
      offline = undefined;
      noteUnsentEdits();
      if (!pending || (!pending.before && !pending.restored)) return;
      const whileShown = getBrainScopeSignal();
      const check = this.keepMissingWords(entry, pending, whileShown).catch((error: unknown) =>
        console.warn('[Recovery] checking offline words failed', error),
      );
      if (pending.before || pending.restored === undefined) noteEditsBeingKept(check, whileShown);
      else
        void pending.restored.then((stored) => {
          if (stored) noteEditsBeingKept(check, whileShown);
        });
    };
    const onServerMessage = ({ message }: onMessageParameters) => {
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      const sync = readServerSyncUpdate(message.decoder.arr);
      if (sync === null) return;
      if (!connectionSynced) noteUnsentEdits();
      if (offline !== undefined) {
        if (localRevision > 0) offline.before ??= Y.encodeStateAsUpdate(document);
        if (sync.kind === 'snapshot') settleOfflineWords();
      }
      entry.serverHeldClocks ??= new Map();
      advanceHeldClocks(entry.serverHeldClocks, updateRanges(sync.decoded.structs));
      entry.deletionReceipts ??= new DocumentDeletionReceipts();
      entry.deletionReceipts.confirm(sync.decoded.ds);
      this.recordConfirmedServerState(entry);
      if (incomingServerDoc === null) return;
      Y.applyUpdate(incomingServerDoc, sync.update);
      if (sync.kind !== 'snapshot') return;
      queueMicrotask(() => {
        if (
          incomingServerDoc === null ||
          entry.kind !== 'active' ||
          this.entries.get(documentPath) !== entry
        )
          return;
        const epoch = incomingServerDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
        if (
          typeof epoch === 'string' &&
          epoch.length > 0 &&
          globalThis.crypto?.subtle &&
          !hasUnacknowledgedDiskEdits(entry, incomingServerDoc)
        ) {
          entry.serverContentHash = documentContentHash(incomingServerDoc);
          const snapshot = Y.encodeStateAsUpdate(incomingServerDoc);
          if (entry.persistence === null) entry.serverSnapshot = snapshot;
          else
            entry.serverSnapshotWrite = entry.persistence
              .recordServerSnapshot?.(snapshot)
              .catch((error: unknown) => {
                this.emitStructuredClientRecoveryEvent({
                  event: 'ok-client-server-snapshot-save-failed',
                  ...this.recoveryTelemetryBase(documentPath),
                  errorName: error instanceof Error ? error.name : 'non-error-throw',
                });
              });
        }
        incomingServerDoc.destroy();
        incomingServerDoc = null;
      });
    };
    provider.on('message', onServerMessage);
    const onServerSnapshot = ({ message }: onMessageParameters) => {
      if (
        entry.kind !== 'active' ||
        this.entries.get(documentPath) !== entry ||
        entry.replacedLineage !== undefined
      )
        return;
      const snapshot = readServerSnapshot(message.decoder.arr);
      if (snapshot === null) return;
      const replaced = captureReplacedLineage(
        provider.document,
        snapshot,
        entry.lastDiskAckedSV ?? entry.lastServerSyncedSV,
        recoveryCopySelection(entry),
      );
      if (replaced !== null) entry.replacedLineage = replaced;
    };
    provider.on('message', onServerSnapshot);
    const onServerStateVector = ({ message }: onMessageParameters) => {
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      const serverClocks = readServerStateVector(message.decoder.arr);
      if (serverClocks === null) return;
      if (!connectionSynced) noteUnsentEdits();
      entry.serverHeldClocks ??= new Map();
      advanceHeldClocks(entry.serverHeldClocks, stateVectorRanges(serverClocks));
      this.recordConfirmedServerState(entry);
    };
    provider.on('message', onServerStateVector);
    const onDocumentSaveNotice = ({ payload }: onStatelessParameters) =>
      showDocumentSaveNotice(documentPath, payload);
    provider.on('stateless', onDocumentSaveNotice);
    let connectionSynced = false;
    let stopWaitingForListing: (() => void) | null = null;
    const endListingWait = (): void => {
      stopWaitingForListing?.();
      stopWaitingForListing = null;
    };
    let localRevision = 0;
    let localRevisionAtServerSync = 0;
    const onStatus = ({ status }: { status: string }) => {
      if (status === 'connecting' || status === 'disconnected') connectionSynced = false;
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      if (status === 'connected') notifyConnectionRecovered();
      if (entry.syncState === 'suspended') {
        if (this.hiddenPagesStayConnected || status !== 'connecting' || this.lifecycle.isSuspended)
          return;
        entry.syncState = 'connecting';
      }
      if (status === 'disconnected') {
        entry.syncState = 'disconnected';
        this.notify();
      }
    };
    const clearOpenRefusalError = () => {
      if (
        entry.kind !== 'active' ||
        this.entries.get(documentPath) !== entry ||
        !entry.collaborationError
      )
        return;
      delete entry.collaborationError;
      this.notify();
    };
    const onSynced = ({ state }: { state: boolean }) => {
      if (
        !state ||
        this.session.isDocumentFragmentSyncDeferred(provider) ||
        entry.kind !== 'active' ||
        this.entries.get(documentPath) !== entry
      )
        return;
      connectionSynced = true;
      endListingWait();
      clearOpenRefusalError();
      if (entry.syncState === 'suspended') return;
      entry.syncState = 'synced';
      entry.hasSynced = true;
      namesKnownPage = true;
      this.pagesSentHere.add(documentPath);
      localRevisionAtServerSync = localRevision;
      entry.localLoadedSnapshot = null;
      entry.lastServerSyncedSV = captureStateVector(provider.document);
      this.recordConfirmedServerState(entry);
      const syncedLineageEpoch = provider.document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
      if (typeof syncedLineageEpoch === 'string' && syncedLineageEpoch.length > 0) {
        this.recordLineage(documentPath, {
          epoch: syncedLineageEpoch,
          documentId: documentLineageId(provider.document),
        });
        if (this.accountId !== undefined) claimedLineageEpoch = syncedLineageEpoch;
      }
      if (entry.pendingRecycleTimer) {
        clearTimeout(entry.pendingRecycleTimer);
        entry.pendingRecycleTimer = null;
      }
      this.markServerRestartRecoverySynced(documentPath);
      void this.offerCopiesThePageLacks(documentPath, provider.document).catch((error: unknown) =>
        console.warn('[Recovery] kept copy could not be settled', error),
      );
      this.notify();
    };
    const onDisconnect = () => {
      connectionSynced = false;
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      if (entry.syncState === 'suspended') return;
      entry.syncState = 'disconnected';
      this.notify();

      if (
        entry.hasSynced &&
        provider.unsyncedChanges === 0 &&
        isEmptyAndNeverWrittenHere(provider.document) &&
        !entry.pendingRecycleTimer
      ) {
        this.emitStructuredClientBreadcrumb({
          event: 'ok-pool-recycle-timer-armed',
          documentPath,
          debounceMs: this.recycleDebounceMs,
        });
        entry.pendingRecycleTimer = setTimeout(() => {
          if (entry.kind !== 'active') return;
          entry.pendingRecycleTimer = null;
          if (this.entries.get(documentPath) !== entry) return;
          if (provider.unsyncedChanges > 0) {
            mark('ok/pool/recycle-skipped-unsynced', { documentPath });
            this.emitStructuredClientBreadcrumb({
              event: 'ok-pool-recycle-skipped-unsynced',
              documentPath,
            });
            return;
          }
          this.recycleDisconnectedEntry(documentPath);
        }, this.recycleDebounceMs);
      }
    };

    const hasEditsSinceServerSync = (): boolean =>
      entry.hasSynced
        ? localRevision !== localRevisionAtServerSync
        : this.hasLocalEditsBeforeFirstSync(entry);

    const editableAtOpen = hasDocumentEditAccess(provider);
    const reopenAfterAccessCheck = (afterCheck: (access: BrainAccess) => void): void => {
      void this.refreshEditAccess().then(afterCheck);
    };
    const reopenWhenAccessChanged = (): void => {
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      reopenAfterAccessCheck((access) => {
        if (access.canEdit === editableAtOpen || this.entries.get(documentPath) !== entry) return;
        if (!provider.isAttached) return;
        this.session.detach(provider);
        void this.clearAndReopen(
          documentPath,
          this.activePath === documentPath,
          entry.backgroundOnly,
          'edit-refused',
        );
      });
    };
    const onAuthenticatedScope = ({ scope }: { scope: string }): void => {
      if ((scope === 'readonly') === editableAtOpen) reopenWhenAccessChanged();
    };
    const reopenKeepingRefusedEdits = (reason: string): Promise<void> =>
      this.clearAndReopen(
        documentPath,
        this.activePath === documentPath,
        entry.backgroundOnly,
        'edit-refused',
        (error) => {
          const saveFailed = error instanceof RecoveryPreservationError;
          const cause = saveFailed ? error.cause : error;
          console.warn(
            JSON.stringify({
              event: 'ok-live-edit-recovery-failed',
              documentPath,
              reason,
              step: saveFailed ? 'preserve' : 'clear',
              errorName:
                cause instanceof Error || cause instanceof DOMException ? cause.name : typeof cause,
            }),
          );
          if (this.entries.get(documentPath) !== entry) return;
          entry.syncState = 'disconnected';
          this.notify();
        },
      );
    const replacePage = (): void => {
      const isPooled = entry.kind === 'active' && this.entries.get(documentPath) === entry;
      if (isPooled && this.keepsPageUntilListed?.(documentPath)) {
        if (stopWaitingForListing !== null) return;
        const stopListening = [subscribeDocumentIndex(replacePage), subscribeToReturn(replacePage)];
        stopWaitingForListing = () => {
          for (const stop of stopListening) stop();
        };
        return;
      }
      endListingWait();
      if (!isPooled) return;
      entry.onRedirectUnavailable?.();
      delete entry.onRedirectUnavailable;
      if (this.entries.get(documentPath) !== entry || this.pendingRenames.has(documentPath)) return;
      this.deleteLineageRecord(documentPath);
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-doc-lineage-mismatch',
        ...this.recoveryTelemetryBase(documentPath),
        via: 'auth-rejection',
        staleEpoch: entry.lineageEpochRecordAtOpen ?? '',
      });
      if (!this.listingPostdatesLineage(entry))
        this.lineageChangeGenerations.set(documentPath, pageListRefreshGeneration());
      const wasActive = this.activePath === documentPath;
      void this.clearAndReopen(documentPath, wasActive, entry.backgroundOnly);
    };
    const onAuthenticationFailed = ({ reason }: { reason: string }): void => {
      const kind = reason.split(':', 1)[0] ?? reason;
      const editRefusal = kind === COLLABORATION_REJECTION.editAccessRequired;
      if (
        PERMANENT_LIVE_EDIT_REFUSALS.has(kind) &&
        entry.kind === 'active' &&
        this.entries.get(documentPath) === entry &&
        (connectionSynced
          ? this.hasPendingEdits(entry)
          : kind === COLLABORATION_REJECTION.documentNotText && hasEditsSinceServerSync())
      ) {
        console.warn(JSON.stringify({ event: 'ok-live-edit-refused', documentPath, reason }));
        this.session.detach(provider);
        if (editRefusal)
          reopenAfterAccessCheck(() => {
            if (this.entries.get(documentPath) === entry) void reopenKeepingRefusedEdits(reason);
          });
        else void reopenKeepingRefusedEdits(reason);
        return;
      }
      if (reason === COLLABORATION_REJECTION.documentOpenTooLarge) {
        if (entry.kind === 'active' && this.entries.get(documentPath) === entry) {
          entry.collaborationError ??= new SyncPageSizeError(documentPath);
          this.notify();
        }
        return;
      }
      if (reason === COLLABORATION_REJECTION.documentOpenFailed) {
        if (entry.kind === 'active' && this.entries.get(documentPath) === entry) {
          entry.collaborationError ??= new SyncPageOpenError(documentPath);
          this.notify();
        }
        return;
      }
      if (reason === COLLABORATION_REJECTION.residentLimit) return;
      const rejection = parseDocumentAuthRejection(reason);
      if (rejection === null) {
        console.warn(
          JSON.stringify(
            reason === COLLABORATION_REJECTION.permissionDenied
              ? { event: 'ok-auth-permission-denied', documentPath, hasSynced: entry.hasSynced }
              : { event: 'ok-auth-failed-unknown-reason', reason },
          ),
        );
        if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry || entry.hasSynced)
          return;
        entry.collaborationError ??= new SyncAccessError(documentPath);
        this.notify();
        if (!entry.localLoadedSnapshot || !this.hasLocalEditsBeforeFirstSync(entry)) return;
        reopenAfterAccessCheck((access) => {
          if (this.entries.get(documentPath) !== entry || entry.hasSynced) return;
          if (access.canEdit) {
            console.warn(JSON.stringify({ event: 'ok-refused-copy-kept', documentPath, reason }));
            return;
          }
          console.warn(JSON.stringify({ event: 'ok-live-edit-refused', documentPath, reason }));
          this.session.detach(provider);
          void reopenKeepingRefusedEdits(reason);
        });
        return;
      }
      const { kind: typed, payload } = rejection;
      if (typed === 'brain-mismatch') {
        if (this.session.hasLossListener) return;
        if (
          !hasLocalBrainMismatch() &&
          entry.kind === 'active' &&
          this.entries.get(documentPath) === entry
        ) {
          entry.collaborationError ??= new SyncAccessError(documentPath);
          this.notify();
        }
        this.session.detach(provider);
        return;
      }
      if (
        typed === COLLABORATION_REJECTION.temporarilyUnavailable ||
        typed === COLLABORATION_REJECTION.projectOpenFailed
      )
        return;
      if (typed === COLLABORATION_REJECTION.documentNotText) {
        if (entry.kind === 'active' && this.entries.get(documentPath) === entry) {
          entry.collaborationError ??= new SyncNotTextError(documentPath);
          this.notify();
        }
        return;
      }
      if (typed === COLLABORATION_REJECTION.editAccessRequired) {
        if (editableAtOpen) reopenWhenAccessChanged();
        return;
      }
      if (typed === 'client-outdated') {
        this.outdatedClientProviders.add(provider);
        this.session.detach(provider);
        this.onClientOutdated?.();
        return;
      }
      if (typed === CLOUD_AUTH_ERROR.principalMismatch) {
        this.accountMismatchProviders.add(provider);
        this.session.detach(provider);
        this.onPrincipalMismatch?.();
        return;
      }
      if (typed === 'server-instance-mismatch') {
        if (expectedServerInstanceId === null) {
          return;
        }
        this.handleServerInstanceMismatch(expectedServerInstanceId);
        return;
      }
      if (typed === 'rename-redirect') {
        if (
          entry.kind !== 'active' ||
          this.entries.get(documentPath) !== entry ||
          this.pendingRenames.has(documentPath)
        )
          return;
        if (payload === undefined || payload.length === 0) {
          console.warn(
            JSON.stringify({
              event: 'rename-redirect-missing-payload',
              fromDocumentPath: documentPath,
            }),
          );
          return;
        }
        const fromDocumentPath = documentPath;
        const toDocumentPath = payload;
        delete entry.onRedirectUnavailable;
        this.deleteLineageRecord(fromDocumentPath);
        const existing = this.entries.get(fromDocumentPath);
        const hadOpenProvider = existing !== undefined && existing.kind === 'active';
        this.redirectCounts.set(entry, (this.redirectCounts.get(entry) ?? 0) + 1);
        this.onRenameRedirect?.({
          fromDocumentPath,
          toDocumentPath,
          hadOpenProvider,
          hadSynced: entry.hasSynced,
        });
        return;
      }
      if (typed === 'doc-deleted') {
        if (entry.kind === 'active') delete entry.onRedirectUnavailable;
        this.deleteLineageRecord(documentPath);
        const existing = this.entries.get(documentPath);
        const hadOpenProvider = existing !== undefined && existing.kind === 'active';
        this.onDocDeleted?.({ documentPath, hadOpenProvider });
        return;
      }
      if (typed === 'doc-lineage-mismatch') {
        replacePage();
        return;
      }
      const _never: never = typed;
      void _never;
    };

    let storageFullRetry: ReturnType<typeof setTimeout> | null = null;
    let savesRefusedRetries = 0;
    const onMessageTooBig = ({ event }: { event?: { code?: number } }): void => {
      if (event?.code !== MESSAGE_TOO_BIG_CLOSE_CODE) return;
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      const limit = isCloudHost()
        ? CLOUD_REQUEST_MAX_BYTES
        : LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT;
      const unsentBytes = unsentUpdateFrameBytes(entry);
      if (unsentBytes <= limit) return;
      console.warn(
        JSON.stringify({
          event: 'ok-live-edit-refused',
          documentPath,
          reason: 'message-too-large',
          unsentBytes,
          limitBytes: limit,
        }),
      );
      this.session.detach(provider);
      void reopenKeepingRefusedEdits('message-too-large');
    };
    const onServerDrivenClose = ({ event }: { event?: { code?: number; reason?: string } }) => {
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      if (entry.syncState === 'suspended') return;
      if (event?.reason === undefined || !isReopenedAfterClose(event.reason)) return;
      if (event.reason === BRAIN_STORAGE_FULL_REASON || event.reason === 'brain-storage-full') {
        markDocRefusedForStorage(documentPath);
        console.warn(
          JSON.stringify({
            event: 'ok-provider-brain-storage-full',
            documentPath,
            code: event.code,
          }),
        );
        if (storageFullRetry !== null) return;
        storageFullRetry = setTimeout(() => {
          storageFullRetry = null;
          if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
          if (!isDocRefusedForStorage(documentPath)) return;
          void this.session.reopenDocumentConnection(provider).catch(() => undefined);
        }, STORAGE_FULL_RETRY_MS);
        return;
      }
      if (event.reason === SAVES_REFUSED_STORAGE_FULL_REASON) {
        showDocumentSaveNotice(documentPath, documentSavesRefusedNotice('storage-full'));
        if (storageFullRetry !== null) return;
        const backoff = Math.min(
          SAVES_REFUSED_RETRY_CEILING_MS,
          SAVES_REFUSED_RETRY_MS * 2 ** savesRefusedRetries,
        );
        savesRefusedRetries += 1;
        storageFullRetry = setTimeout(
          () => {
            storageFullRetry = null;
            if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
            void this.session.reopenDocumentConnection(provider).catch(() => undefined);
          },
          backoff / 2 + Math.random() * (backoff / 2),
        );
        return;
      }
      if (event.code === FORCED_CLOSE_CODE && event.reason === FORCED_CLOSE_REASON) {
        this.emitStructuredClientBreadcrumb({
          event: 'ok-provider-half-open-forced-close',
          documentPath,
          code: event.code,
          reason: event.reason,
        });
        return;
      }
      if (isPhysicalCollaborationClose(provider, event)) return;
      if (entry.serverDrivenCloseReauthInFlight) return;
      if (entry.serverDrivenCloseReauthAttempts >= SERVER_DRIVEN_CLOSE_REAUTH_CEILING) {
        if (!this.session.deferDocumentReopen(provider)) return;
        if (entry.serverDrivenCloseReauthAttempts === SERVER_DRIVEN_CLOSE_REAUTH_CEILING) {
          entry.serverDrivenCloseBackoffStartedAt = performance.now();
          console.warn(
            JSON.stringify({
              event: 'ok-provider-server-driven-close-reauth-ceiling',
              retryMode: 'backoff',
              documentPath,
              attempts: SERVER_DRIVEN_CLOSE_REAUTH_CEILING,
              reason: event?.reason ?? '<unknown>',
              code: event?.code ?? null,
            }),
          );
        }
        entry.serverDrivenCloseReauthAttempts += 1;
        return;
      }
      entry.serverDrivenCloseReauthAttempts += 1;
      entry.serverDrivenCloseReauthInFlight = true;
      this.session
        .reopenDocumentConnection(provider)
        .catch((err: unknown) => {
          console.warn(
            JSON.stringify({
              event: 'ok-provider-server-driven-close-reauth-failed',
              documentPath,
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          if (entry.kind === 'active' && this.entries.get(documentPath) === entry) {
            entry.serverDrivenCloseReauthInFlight = false;
          }
        });
      console.info(
        JSON.stringify({
          event: 'ok-provider-server-driven-close-reauth',
          documentPath,
          reason: event.reason,
          code: event?.code ?? null,
        }),
      );
    };

    provider.on('authenticated', clearOpenRefusalError);
    provider.on('authenticated', onAuthenticatedScope);
    provider.on('status', onStatus);
    provider.on('synced', onSynced);
    provider.on('close', () => {
      connectionSynced = false;
    });
    provider.on('disconnect', onDisconnect);
    provider.on('authenticationFailed', onAuthenticationFailed);
    provider.on('close', onMessageTooBig);
    provider.on('close', onServerDrivenClose);
    provider.on('unsyncedChanges', ({ number }: { number: number }) => {
      if (number === 0) {
        if (entry.serverDrivenCloseBackoffStartedAt !== undefined) {
          this.emitStructuredClientBreadcrumb({
            event: 'ok-provider-server-driven-close-recovered',
            documentPath,
            retrySchedules:
              entry.serverDrivenCloseReauthAttempts - SERVER_DRIVEN_CLOSE_REAUTH_CEILING,
            backoffMs: performance.now() - entry.serverDrivenCloseBackoffStartedAt,
          });
          delete entry.serverDrivenCloseBackoffStartedAt;
        }
        entry.serverDrivenCloseReauthAttempts = 0;
        clearDocRefusedForStorage(documentPath);
        if (savesRefusedRetries > 0) {
          savesRefusedRetries = 0;
          dismissDocumentSaveNotice(documentPath);
        }
      }
      this.emitUnsyncedWork();
    });
    this.emitUnsyncedWork();
    if (persistence !== null) this.trackLocalCopy(entry, persistence);

    const staleClaimAtReplayInstall = this.recoveryMismatchStaleClaim;
    const replayCannotChangeDocument = (): void => {
      if (!this.replaysThatCanChangeDocument.delete(provider)) return;
      if (entry.kind === 'active' && this.entries.get(documentPath) === entry)
        this.runHeldWritesIfLocalEditsReachedServer(entry);
    };
    const current = () => entry.kind === 'active' && this.entries.get(documentPath) === entry;
    const runReplay = async (): Promise<void> => {
      if (!current()) return;
      const branch = UNKNOWN_BRANCH_SENTINEL;

      let source: { delta: Uint8Array; fullState: Uint8Array | null; requireSameLineage?: boolean };
      let tokenBranch = branch;
      let tokenBacked: boolean;
      const buffered = this.bufferedUpdates.get(documentPath);
      const whileShown = getBrainScopeSignal();
      if (buffered !== undefined) {
        source = buffered;
        tokenBranch = buffered.branch;
        tokenBacked = buffered.durable;
      } else {
        try {
          entry.replayLookup = readReplayOutboxEntry({
            branch,
            documentPath,
            storageScope: this.storage?.scope,
          });
          const durable = await entry.replayLookup;
          if (durable === null) {
            replayCannotChangeDocument();
            return;
          }
          source = durable;
          tokenBacked = true;
        } catch (err: unknown) {
          entry.retryReplayLookup = () => resumeReplay();
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-outbox-read-failed',
            ...this.recoveryTelemetryBase(documentPath, staleClaimAtReplayInstall),
            ...this.outboxFailureFields(err),
          });
          return;
        } finally {
          delete entry.replayLookup;
        }
        if (!current()) return;
      }

      const expected: ReplayOutboxEntry | undefined =
        source.fullState === null
          ? undefined
          : {
              delta: source.delta,
              fullState: source.fullState,
              ...(source.requireSameLineage === true ? { requireSameLineage: true } : {}),
            };
      if (source.fullState !== null) {
        const scratch = new Y.Doc();
        try {
          let decoded = false;
          try {
            Y.applyUpdate(scratch, source.fullState);
            decoded = true;
          } catch (error) {
            if (source.requireSameLineage) throw error;
          }
          const oldEpoch = scratch.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
          const liveEpoch = document.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
          if (
            decoded &&
            ((source.requireSameLineage && typeof oldEpoch !== 'string') ||
              (typeof oldEpoch === 'string' && oldEpoch !== liveEpoch))
          ) {
            await preserveDocument(
              'replay-other-page',
              this.recoveryScope(),
              documentPath,
              tokenBranch,
              undefined,
              scratch,
              document.getText('source').toString(),
              true,
              'document-changed',
              selectionFromDelta(scratch, source.delta, document),
            );
            const took = await consumeReplayOutboxEntry(
              { branch: tokenBranch, documentPath, ...this.recoveryScope() },
              undefined,
              expected,
            );
            this.bufferedUpdates.delete(documentPath);
            if (typeof took === 'object') return runReplay();
            return;
          }
        } finally {
          scratch.destroy();
        }
      }
      let replayBackups: RecoveredEdit[] | undefined;
      if (tokenBacked && source.fullState !== null) {
        const scratch = new Y.Doc();
        try {
          let decoded = false;
          try {
            Y.applyUpdate(scratch, source.fullState);
            decoded = true;
          } catch (error) {
            if (source.requireSameLineage) throw error;
          }
          if (decoded) {
            const typed = selectionFromDelta(scratch, source.delta, document);
            if (source.requireSameLineage) Y.applyUpdate(document, source.delta, TAB_REPLAY_ORIGIN);
            replayBackups = await preserveDocument(
              'replay-backup',
              this.recoveryScope(),
              documentPath,
              tokenBranch,
              undefined,
              scratch,
              undefined,
              false,
              undefined,
              typed,
            );
          }
        } finally {
          scratch.destroy();
        }
      }
      const finishReplay = async () => {
        if (replayBackups === undefined) return;
        await pendingClearForPath;
        await entry.persistenceAttachTask;
        if (entry.kind === 'active' && entry.persistence !== null) {
          try {
            await entry.persistence.whenSynced;
            await entry.persistence.flushFullState();
            for (const edit of replayBackups)
              await removeRecoveredEdit(this.recoveryScope(), edit.id);
            return;
          } catch (error) {
            console.warn('[Recovery] replay cache flush failed', error);
          }
        }
        for (const edit of replayBackups) showRecoveredEdit(this.recoveryScope(), edit);
      };
      const replayIsIdempotent = source.requireSameLineage === true;
      let rowLeft = false;
      if (tokenBacked) {
        const claimFailed = (err: unknown) =>
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-outbox-consume-failed',
            ...this.recoveryTelemetryBase(documentPath, staleClaimAtReplayInstall),
            ...this.outboxFailureFields(err),
          });
        let claimed: boolean | ReplayOutboxEntry;
        try {
          claimed = await consumeReplayOutboxEntry(
            { branch: tokenBranch, documentPath, storageScope: this.storage?.scope },
            current,
            expected,
          );
        } catch (err: unknown) {
          claimFailed(err);
          const late =
            err instanceof ReplayOutboxTimeoutError && !err.withdraw()
              ? await err.outcome.then(
                  (took) => (took === true || took === false ? took : undefined),
                  (lateErr: unknown) => {
                    claimFailed(lateErr);
                    return undefined;
                  },
                )
              : undefined;
          if (late === undefined) {
            entry.retryReplayLookup = () => resumeReplay();
            return;
          }
          claimed = late;
        }
        if (typeof claimed === 'object' && current()) {
          if (
            !replayIsIdempotent &&
            ((expected !== undefined && sameReplayLineage(claimed, expected)) ||
              updateAlreadyIn(provider.document, source.delta))
          ) {
            this.bufferedUpdates.delete(documentPath);
            return runReplay();
          }
          rowLeft = true;
        } else if (claimed !== true) {
          if (!current()) {
            this.emitStructuredClientRecoveryEvent({
              event: 'ok-buffer-replay-abandoned',
              ...this.recoveryTelemetryBase(documentPath, staleClaimAtReplayInstall),
              reason: 'entry-replaced-without-claim',
              replayByteLength: source.delta.byteLength,
            });
            return;
          }
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-superseded',
            ...this.recoveryTelemetryBase(documentPath, staleClaimAtReplayInstall),
            reason: 'claimed-by-another-tab',
          });
          if (!replayIsIdempotent) {
            this.bufferedUpdates.delete(documentPath);
            return;
          }
        }
      }
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) {
        let kept: RecoveredEdit[] = [];
        let keptWhole = false;
        if (source.fullState !== null) {
          const scratch = new Y.Doc();
          try {
            Y.applyUpdate(scratch, source.fullState);
            const selection = selectionFromDelta(scratch, source.delta, document);
            kept = await preserveDocument(
              'replay-abandoned',
              this.recoveryScope(),
              documentPath,
              tokenBranch,
              undefined,
              scratch,
              undefined,
              true,
              undefined,
              selection,
            );
            keptWhole = kept.length > 0 && everyEditedFormHasText(scratch, selection);
          } finally {
            scratch.destroy();
          }
        }
        const keptAs = keptWhole
          ? 'recovered-edit'
          : tokenBacked && source.fullState !== null
            ? await this.returnClaimedReplay(
                { branch: tokenBranch, documentPath, storageScope: this.storage?.scope },
                {
                  delta: source.delta,
                  fullState: source.fullState,
                  ...(source.requireSameLineage === true ? { requireSameLineage: true } : {}),
                },
              )
            : 'nothing';
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-abandoned',
          ...this.recoveryTelemetryBase(documentPath, staleClaimAtReplayInstall),
          reason: 'entry-replaced-during-consume',
          keptAs,
          replayByteLength: source.delta.byteLength,
        });
        return;
      }

      try {
        const contentApplied =
          !source.requireSameLineage &&
          source.fullState !== null &&
          !updateAlreadyIn(provider.document, source.delta) &&
          this.replayBufferedContent(documentPath, provider, source.fullState);
        if (!contentApplied) Y.applyUpdate(provider.document, source.delta, TAB_REPLAY_ORIGIN);
        this.bufferedUpdates.delete(documentPath);
        if (!rowLeft) replayCannotChangeDocument();
        const finished = finishReplay();
        if (buffered?.requireSameLineage && buffered.confirmedServerState && buffered.fullState) {
          const { fullState, confirmedServerState } = buffered;
          const checked = finished.then(() =>
            this.keepMissingWords(
              entry,
              { before: fullState },
              whileShown,
              confirmedServerState.sv,
            ),
          );
          noteEditsBeingKept(
            checked.catch(() => undefined),
            whileShown,
          );
          await checked;
        } else await finished;
        if (!contentApplied)
          this.emitStructuredClientBreadcrumb({
            event: 'ok-pool-buffer-replay-delta-applied',
            documentPath,
            deltaBytes: source.delta.byteLength,
          });
      } catch (err: unknown) {
        for (const edit of replayBackups ?? []) showRecoveredEdit(this.recoveryScope(), edit);
        const errorName = err instanceof Error ? err.name : 'non-error-throw';
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-failed',
          ...this.recoveryTelemetryBase(documentPath, staleClaimAtReplayInstall),
          replayByteLength: source.delta.byteLength,
          errorName,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
      if (rowLeft) await runReplay();
    };
    let replaying: Promise<void> | null = null;
    const resumeReplay = (): void => {
      delete entry.retryReplayLookup;
      if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
      if (replaying !== null) {
        void replaying.then(resumeReplay);
        return;
      }
      provider.off('synced', onSyncedReplay);
      provider.on('synced', onSyncedReplay);
      if (provider.synced) onSyncedReplay();
    };
    entry.replayQueuedEdits = resumeReplay;
    const onSyncedReplay = (): void => {
      if (this.session.isDocumentFragmentSyncDeferred(provider)) return;
      provider.off('synced', onSyncedReplay);
      this.replaysThatCanChangeDocument.add(provider);
      const departure = this.homeDepartures.values().next().value;
      if (departure !== undefined) {
        departure.addEventListener('abort', resumeReplay, { once: true });
        return;
      }
      this.providersReplaying.add(provider);
      replaying = runReplay()
        .catch((err: unknown) => {
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-buffer-replay-unexpected-error',
            ...this.recoveryTelemetryBase(documentPath),
            errorName: err instanceof Error ? err.name : 'non-error-throw',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          replaying = null;
          this.providersReplaying.delete(provider);
          replayCannotChangeDocument();
          this.emitUnsyncedWork();
        });
    };
    provider.on('synced', onSyncedReplay);

    this._entries.set(documentPath, entry);
    this.pendingDocumentSync?.track(entry);
    let persistedRevision = 0;
    let reportedRevision = -1;
    const onDocumentUpdate = (
      update: Uint8Array,
      origin: unknown,
      _doc: Y.Doc,
      transaction: Y.Transaction,
    ): void => {
      if (origin === provider && offline?.start !== undefined) {
        const start = offline.start;
        if (
          transaction.deleteSet.clients
            .get(document.clientID)
            ?.some(({ clock, len }) => clock + len > start)
        )
          settleOfflineWords();
      }
      if (transaction.local) {
        localRevision += 1;
        if (!provider.isAttached || offlineWithoutServer()) noteUnsentEdits();
        if (offline !== undefined) delete offline.before;
      }
      if (origin === TAB_REPLAY_ORIGIN && entry.kind === 'active')
        entry.replayAwaitingReceipt = true;
      if (
        origin !== provider &&
        origin !== TAB_REPLAY_ORIGIN &&
        !transaction.local &&
        incomingServerDoc !== null
      ) {
        const hydrated = Y.decodeUpdate(update);
        if (
          hydrated.structs.some((struct) => struct.id.client !== provider.document.clientID) ||
          [...hydrated.ds.clients.keys()].some((client) => client !== provider.document.clientID)
        ) {
          incomingServerDoc.destroy();
          incomingServerDoc = null;
        }
      }
    };
    provider.document.on('update', onDocumentUpdate);
    const markUnsentDeletions = (transaction: Y.Transaction): void => {
      if (transaction.origin === provider || entry.kind !== 'active') return;
      entry.deletionReceipts ??= new DocumentDeletionReceipts();
      entry.deletionReceipts.record(transaction);
    };
    provider.document.on('afterTransaction', markUnsentDeletions);
    provider.on('destroy', () => {
      endListingWait();
      provider.document.off('update', onDocumentUpdate);
      provider.document.off('afterTransaction', markUnsentDeletions);
      provider.off('message', onServerStateVector);
      provider.off('message', onServerMessage);
      provider.off('message', onServerSnapshot);
      provider.off('stateless', onDocumentSaveNotice);
      incomingServerDoc?.destroy();
      incomingServerDoc = null;
    });
    const managed = manageCollaborationProvider(provider, {
      prepareDocumentReceipt: (update) => {
        const decoded = Y.decodeUpdate(update);
        const ranges = updateRanges(decoded.structs);
        return {
          applied: () => {
            if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return;
            entry.serverHeldClocks ??= new Map();
            advanceHeldClocks(entry.serverHeldClocks, ranges);
            if (
              offline?.start !== undefined &&
              entry.serverHeldClocks.get(document.clientID) ===
                Y.getState(document.store, document.clientID)
            )
              settleOfflineWords();
            entry.deletionReceipts ??= new DocumentDeletionReceipts();
            entry.deletionReceipts.confirm(decoded.ds);
            this.recordConfirmedServerState(entry);
            this.runHeldWritesIfLocalEditsReachedServer(entry);
            this.emitCommitted(documentPath);
          },
        };
      },
      forceSyncInterval: FORCE_SYNC_INTERVAL_MS,
      canResume: () => this.canResumeDocument(documentPath),
      canForceSync: resyncWhenDue(
        provider,
        () =>
          this.hiddenPagesStayConnected ||
          (this.canResumeDocument(documentPath) &&
            provider.configuration.websocketProvider.shouldConnect),
        () => provider.configuration.websocketProvider.lastMessageReceived,
        { eventDriven: () => this.session.liveness.enabled },
      ),
      prepareSuspend: async () => {
        if (entry.kind !== 'active' || this.entries.get(documentPath) !== entry) return true;
        if (this.mismatchInFlight !== null || this.pendingClears.has(documentPath)) return false;
        if (localRevision === persistedRevision) return true;
        const revision = localRevision;
        if (entry.persistence === null) return false;
        try {
          await entry.persistence.flushFullState();
          persistedRevision = revision;
          return persistedRevision === localRevision;
        } catch (error) {
          if (reportedRevision !== revision) {
            reportedRevision = revision;
            this.emitStructuredClientRecoveryEvent({
              event: 'ok-pool-suspend-save-failed',
              ...this.recoveryTelemetryBase(documentPath),
              errorName: error instanceof Error ? error.name : 'non-error-throw',
            });
          }
          return false;
        }
      },
      canSuspend: () =>
        !this.pendingDocumentSync?.isDraining(documentPath) &&
        localRevision === persistedRevision &&
        this.mismatchInFlight === null &&
        !this.pendingClears.has(documentPath),
      onSuspend: () => {
        if (entry.pendingRecycleTimer) clearTimeout(entry.pendingRecycleTimer);
        entry.pendingRecycleTimer = null;
        entry.syncState = 'suspended';
        const fallback = entry.onRedirectUnavailable;
        delete entry.onRedirectUnavailable;
        if (fallback !== undefined)
          queueMicrotask(() => {
            if (this.entries.get(documentPath) === entry && entry.syncState === 'suspended')
              fallback();
          });
        this.notify();
      },
      onResume: () => {
        entry.syncState = 'connecting';
        this.notify();
      },
      onSubscriptionEnd: () => {
        if (!this.disposed) this.emitUnsyncedWork();
      },
    });
    this.managedProviders.set(provider, managed);
    this.reconcileSubscriptions();
    this.touch(documentPath);
    this.notify();

    if (persistence !== null) this.scheduleCacheBackfill(entry, persistence);

    if (persistence === null && this.learnedServerInstanceId() !== null)
      void this.attachPersistenceOnceCleared(entry, pendingClearForPath);

    const openMountId = getMountId(documentPath);
    if (openMountId !== undefined) {
      emitColdMountChild(
        openMountId,
        'ok.provider-pool.open',
        { 'doc.name': documentPath },
        openStartMs,
        Date.now(),
      );
    }

    return entry;
  }

  private async keepMissingWords(
    entry: ActivePoolEntry,
    offline: OfflineEdits,
    whileShown: AbortSignal,
    replay?: ReadonlyMap<number, number>,
  ): Promise<void> {
    const {
      documentPath,
      provider: { document },
    } = entry;
    const stored = await offline.restored;
    if (!offline.before && !stored) return;
    if (whileShown.aborted || entry.replacedLineage) return;
    const before = new Y.Doc();
    if (stored) for (const row of stored.rows) Y.applyUpdate(before, row);
    if (offline.before) Y.applyUpdate(before, offline.before);
    if (lineageEpochOf(before) !== lineageEpochOf(document)) return before.destroy();
    const held = stored?.confirmed ?? Y.decodeStateVector(Y.encodeStateVector(before));
    if (offline.start !== undefined) held.set(document.clientID, offline.start);
    const after = stored ? new Y.Doc() : document;
    if (stored)
      for (const doc of [document, before]) Y.applyUpdate(after, Y.encodeStateAsUpdate(doc));
    const words = missingOfflineWords(before, replay ?? held, after);
    if (words === undefined) return before.destroy();

    const scope = this.recoveryScope();
    const keep = async () => {
      let copies: RecoveredEdit[];
      try {
        copies = await preserveDocument(
          'offline',
          scope,
          documentPath,
          entry.persistenceBranch,
          entry.editorKind,
          before,
          undefined,
          false,
          'missing-words',
        );
      } catch (error) {
        console.warn('[Recovery] saving offline words failed', error);
        showRecoveryFailure(before, whileShown, keep);
        return;
      }
      before.destroy();
      clearRecoveryFailure(before, whileShown);
      if (!whileShown.aborted) for (const copy of copies) showRecoveredEdit(scope, copy, words);
    };
    await keep();
  }

  private attachDeferredPersistenceForEntry(entry: ActivePoolEntry): Promise<void> {
    const current = this._entries.get(entry.documentPath);
    if (current !== entry || current.kind !== 'active' || current.persistence !== null) {
      return Promise.resolve();
    }
    return this.validateStoredStateThenAttach(current);
  }

  private attachPersistenceOnceCleared(
    entry: ActivePoolEntry,
    pendingClear: Promise<void> | undefined,
  ): Promise<void> {
    if (pendingClear === undefined) return this.validateStoredStateThenAttach(entry);
    return pendingClear.then(
      () => this.attachDeferredPersistenceForEntry(entry),
      (err: unknown) => {
        console.warn(
          JSON.stringify({
            event: 'ok-pool-deferred-persistence-attach-skipped',
            documentPath: entry.documentPath,
            reason: 'pending-clear-failed',
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      },
    );
  }

  keepUnsentEditsForNextServer(): Promise<void> {
    this.handleServerInstanceMismatch(this.learnedServerInstanceId());
    return this.awaitMismatchSettled();
  }

  private learnedServerInstanceId(): string | null {
    const learned = this.cachedServerInstanceId;
    return learned !== null && learned.length > 0 ? learned : null;
  }

  private handleServerInstanceMismatch(staleClaimedServerInstanceId: string | null): void {
    if (staleClaimedServerInstanceId !== null) {
      if (this.handledStaleClaims.has(staleClaimedServerInstanceId)) {
        this.emitStructuredClientBreadcrumb({
          event: 'ok-pool-mismatch-transition-deduped',
          reason: 'claim-already-handled',
          staleClaim: staleClaimedServerInstanceId,
        });
        return;
      }
      this.handledStaleClaims.add(staleClaimedServerInstanceId);
      if (this.cachedServerInstanceId === staleClaimedServerInstanceId) {
        this.cachedServerInstanceId = null;
      }
    }
    if (this.mismatchInFlight !== null) {
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-mismatch-transition-deduped',
        reason: 'recycle-in-flight',
        ...(staleClaimedServerInstanceId === null
          ? {}
          : { staleClaim: staleClaimedServerInstanceId }),
        inflightForClaim: this.recoveryMismatchStaleClaim ?? '',
      });
      return;
    }

    this.recoveryMismatchStaleClaim =
      staleClaimedServerInstanceId !== null && staleClaimedServerInstanceId.length > 0
        ? staleClaimedServerInstanceId
        : undefined;

    const snapshot = this.entriesOutsideCreateHolds();
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-mismatch-recycle-begin',
      entryCount: snapshot.length,
      branch: UNKNOWN_BRANCH_SENTINEL,
    });
    const startedAt = Date.now();
    const recoveryBranch = UNKNOWN_BRANCH_SENTINEL;
    const outboxWrites: Promise<void>[] = [];
    const recoveryActivePath = this.activePath;
    const activeRecoveryPaths =
      recoveryActivePath !== null &&
      snapshot.some(
        ([documentPath, poolEntry]) =>
          documentPath === recoveryActivePath && poolEntry.kind === 'active',
      )
        ? [recoveryActivePath]
        : [];

    const telemetryPath =
      recoveryActivePath ??
      snapshot.find(([, poolEntry]) => poolEntry.kind === 'active')?.[0] ??
      '';
    if (telemetryPath.length > 0) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-client-cache-epoch-mismatch',
        ...this.recoveryTelemetryBase(telemetryPath),
      });
    }

    this.beginServerRestartRecovery(activeRecoveryPaths, startedAt);
    for (const [documentPath, poolEntry] of snapshot) {
      if (poolEntry.kind === 'active' && !activeRecoveryPaths.includes(documentPath)) {
        invalidateSyncPromise(documentPath);
      }
    }

    for (const [documentPath, poolEntry] of snapshot) {
      if (poolEntry.kind !== 'active' || this.reopensFromOwnCopy(poolEntry)) continue;
      const baseline = poolEntry.lastDiskAckedSV ?? poolEntry.lastServerSyncedSV;
      if (baseline === null) {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-skipped-no-baseline',
          ...this.recoveryTelemetryBase(documentPath),
          reason: 'no-disk-ack-or-server-sync-vector',
        });
        continue;
      }
      const unsynced = computeUnsyncedUpdate(poolEntry.provider.document, baseline);
      if (unsynced.byteLength > MAX_BUFFER_BYTES) {
        mark('ok/pool/buffer-overflow', { documentPath, bytes: unsynced.byteLength });
        continue;
      }
      if (unsynced.byteLength > 0) {
        const fullState = Y.encodeStateAsUpdate(poolEntry.provider.document);
        const fullStateForBuffer = fullState.byteLength > MAX_BUFFER_BYTES ? null : fullState;
        const lineageRule =
          lineageEpochOf(poolEntry.provider.document) === null ? {} : { requireSameLineage: true };
        const buffered: BufferedReplayUpdate = {
          delta: unsynced,
          fullState: fullStateForBuffer,
          branch: recoveryBranch,
          durable: false,
          ...lineageRule,
        };
        this.bufferedUpdates.set(documentPath, buffered);
        if (fullStateForBuffer !== null && this.storage !== undefined) {
          outboxWrites.push(
            queueUnsentEdits(
              this.recoveryScope(),
              { branch: recoveryBranch, documentPath, storageScope: this.storage.scope },
              poolEntry.provider.document,
              { delta: unsynced, fullState: fullStateForBuffer, ...lineageRule },
            )
              .then((persisted) => {
                if (persisted) buffered.durable = true;
                else {
                  this.emitStructuredClientRecoveryEvent({
                    event: 'ok-buffer-replay-outbox-unavailable',
                    ...this.recoveryTelemetryBase(documentPath),
                  });
                }
              })
              .catch((err: unknown) => {
                this.emitStructuredClientRecoveryEvent({
                  event: 'ok-buffer-replay-outbox-write-failed',
                  ...this.recoveryTelemetryBase(documentPath),
                  ...this.outboxFailureFields(err),
                });
              }),
          );
        }
        this.emitStructuredClientBreadcrumb({
          event: 'ok-pool-mismatch-buffer-captured',
          documentPath,
          deltaBytes: unsynced.byteLength,
          fullStateBytes: fullStateForBuffer === null ? 0 : fullStateForBuffer.byteLength,
        });
      }
    }

    const toClear: { documentPath: string; persistence: ClientPersistenceProvider }[] = [];
    for (const [documentPath, poolEntry] of snapshot) {
      if (poolEntry.kind !== 'active' || this.reopensFromOwnCopy(poolEntry)) continue;
      if (poolEntry.persistence === null) continue;
      toClear.push({ documentPath, persistence: poolEntry.persistence });
    }

    const whileShown = getBrainScopeSignal();
    const preserveRestartSnapshot = async () => {
      const kept = new Map<PoolEntry, Uint8Array>();
      while (true) {
        let keptMore = false;
        for (const [documentPath, entry] of this.entriesOutsideCreateHolds()) {
          if (entry.kind !== 'active') continue;
          const current = Y.encodeStateAsUpdate(entry.provider.document);
          const previous = kept.get(entry);
          if (previous !== undefined && equalFlat(previous, current)) continue;
          await this.keepRestartEdits(documentPath, entry, whileShown);
          kept.set(entry, current);
          keptMore = true;
        }
        if (!keptMore) return;
      }
    };
    const runClearsAndRecycle = (): Promise<void> => {
      const clears: { documentPath: string; promise: Promise<void> }[] = toClear.map(
        ({ documentPath, persistence }) => ({
          documentPath,
          promise: this.withClearDataTimeout(documentPath, persistence.clearData()),
        }),
      );
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-mismatch-clears-begin',
        count: clears.length,
      });
      return Promise.allSettled(clears.map((c) => c.promise)).then(async (results) => {
        await preserveRestartSnapshot();
        const failed: string[] = [];
        const cleared: string[] = [];
        let sawClearTimeout = false;
        results.forEach((result, i) => {
          const row = clears[i];
          if (!row) return;
          const documentPath = row.documentPath;
          if (result.status === 'rejected') {
            failed.push(documentPath);
            const isClearTimeout = result.reason instanceof ClientPersistenceClearTimeoutError;
            if (isClearTimeout) {
              sawClearTimeout = true;
            }
            if (isClearTimeout) {
              this.emitStructuredClientRecoveryEvent({
                event: 'ok-client-cache-clear-failed',
                ...this.recoveryTelemetryBase(documentPath),
                failureKind: 'timeout',
              });
            } else {
              const errorName = result.reason instanceof Error ? result.reason.name : 'unknown';
              this.emitStructuredClientRecoveryEvent({
                event: 'ok-client-cache-clear-failed',
                ...this.recoveryTelemetryBase(documentPath),
                failureKind: 'rejected',
                errorName,
                errorMessage:
                  result.reason instanceof Error ? result.reason.message : String(result.reason),
              });
            }
          } else {
            cleared.push(documentPath);
          }
        });
        const reconnectPaths = cleared.filter(
          (documentPath) => documentPath === recoveryActivePath,
        );
        if (failed.length > 0) {
          const failureReason: 'clear-data-failed' | 'clear-data-timeout' = sawClearTimeout
            ? 'clear-data-timeout'
            : 'clear-data-failed';
          console.warn(
            JSON.stringify({
              event: 'ok-mismatch-recycle-partial-clears-failed',
              failedDocs: failed,
              clearedDocs: cleared,
            }),
          );
          this.enterServerRestartReconnect(reconnectPaths, failed, startedAt, failureReason);
          for (const [documentPath] of this.entriesOutsideCreateHolds()) {
            if (!failed.includes(documentPath)) this.recycleDisconnectedEntry(documentPath, false);
          }
          return;
        }
        this.enterServerRestartReconnect(reconnectPaths, [], startedAt, 'clear-data-failed');
        this.recycleAllEntries(false);
      });
    };
    const inflight: Promise<void> = Promise.allSettled(outboxWrites)
      .then(async () => {
        await preserveRestartSnapshot();
        await runClearsAndRecycle();
      })
      .catch((error: unknown) => {
        console.warn('[Recovery] server restart cleanup refused', error);
      })
      .finally(() => {
        if (this.mismatchInFlight === inflight) {
          this.mismatchInFlight = null;
          this.handledStaleClaims.clear();
        }
      });
    this.mismatchInFlight = inflight;
  }

  private replayBufferedContent(
    documentPath: string,
    provider: HocuspocusProvider,
    fullState: Uint8Array,
  ): boolean {
    const replica = new Y.Doc();
    try {
      Y.applyUpdate(replica, fullState);
      const oursYtext = replica.getText('source').toString();
      const fragJson = yXmlFragmentToProseMirrorRootNode(
        replica.getXmlFragment('default'),
        getEditorSchema(),
      ).toJSON();
      const mdMgr = new MarkdownManager({ extensions: sharedExtensions });
      const oursFragBody = mdMgr.serialize(fragJson);
      const { body: oursYtextBody } = stripFrontmatter(oursYtext);
      const theirs = provider.document.getText('source').toString();
      const { body: theirsBody } = stripFrontmatter(theirs);
      const theirsNorm = normalizeBridge(theirsBody);
      const ytextClean =
        normalizeBridge(oursYtextBody) === theirsNorm && !addsBlankLines(theirsBody, oursYtextBody);
      const fragClean =
        normalizeBridge(oursFragBody) === theirsNorm && !addsBlankLines(theirsBody, oursFragBody);
      if (ytextClean && fragClean) return true;
      const written = ytextClean
        ? replica.getXmlFragment('default')
        : fragClean
          ? replica.getText('source')
          : null;
      let ours: string;
      if (written !== null && !liveDeletedShownText(written, provider.document)) {
        ours = ytextClean ? composeWithSourceHead(oursYtext, oursFragBody).md : oursYtext;
      } else {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-buffer-replay-diverged',
          ...this.recoveryTelemetryBase(documentPath),
        });
        return false;
      }
      if (ours !== theirs) {
        const maxScan = Math.min(ours.length, theirs.length);
        let prefix = 0;
        while (prefix < maxScan && ours[prefix] === theirs[prefix]) prefix += 1;
        let suffix = 0;
        while (
          suffix < maxScan - prefix &&
          ours[ours.length - 1 - suffix] === theirs[theirs.length - 1 - suffix]
        ) {
          suffix += 1;
        }
        const ytext = provider.document.getText('source');
        provider.document.transact(() => {
          ytext.delete(prefix, theirs.length - prefix - suffix);
          ytext.insert(prefix, ours.slice(prefix, ours.length - suffix));
        }, TAB_REPLAY_ORIGIN);
      }
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-buffer-replay-content-applied',
        ...this.recoveryTelemetryBase(documentPath),
        surface: ytextClean ? 'fragment' : 'ytext',
      });
      return true;
    } catch (err: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-buffer-replay-content-failed',
        ...this.recoveryTelemetryBase(documentPath),
        errorName: err instanceof Error ? err.name : 'non-error-throw',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      replica.destroy();
    }
  }

  awaitMismatchSettled(): Promise<void> {
    return this.mismatchInFlight ?? Promise.resolve();
  }

  isMismatchRecycleInFlight(): boolean {
    return this.mismatchInFlight !== null;
  }

  recycleAllEntries(preserve = true): void {
    const documentPaths = this.entriesOutsideCreateHolds().map(([documentPath]) => documentPath);
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-recycle-all',
      count: documentPaths.length,
    });
    for (const documentPath of documentPaths) {
      this.recycleDisconnectedEntry(documentPath, preserve);
    }
  }

  prewarm(
    documentPath: string,
    backgroundOnly = false,
    listedDocumentId?: string,
  ): PoolEntry | null {
    if (isSystemDoc(documentPath)) return null;
    const existing = this.entries.get(documentPath);
    if (existing) {
      return existing;
    }
    const entry = this.open(documentPath, backgroundOnly, listedDocumentId);
    if (!entry) return null;
    const idx = this.lruOrder.indexOf(documentPath);
    if (idx !== -1) {
      this.lruOrder.splice(idx, 1);
      this.lruOrder.unshift(documentPath);
    }
    return entry;
  }

  async cacheDocumentForOffline(
    documentPath: string,
    timeoutMs = 20_000,
  ): Promise<'cached' | 'skipped' | 'deferred' | 'failed' | 'redirected'> {
    if (this.accountId === undefined || this.storage === undefined || isSystemDoc(documentPath))
      return 'skipped';
    if (this.lifecycle.isSuspended) return 'deferred';
    if (
      this.mismatchInFlight !== null ||
      this.pendingClears.has(documentPath) ||
      this.pendingRenames.has(documentPath)
    )
      return 'deferred';
    let existing = this._entries.get(documentPath);
    if (existing !== undefined && !existing.backgroundOnly) return 'skipped';
    if (this.offlineCachePath !== null || this.pendingDocumentSync?.reservePendingDrain())
      return 'deferred';
    existing = this._entries.get(documentPath);
    if (
      existing === undefined &&
      this._entries.size >= this.effectiveCapacity() &&
      !this.evictLru()
    )
      return 'deferred';
    this.offlineCachePath = documentPath;
    try {
      this.reconcileSubscriptions();
      return await this.downloadOfflineDocument(documentPath, existing, timeoutMs);
    } finally {
      this.offlineCachePath = null;
      this.reconcileSubscriptions();
      this.pendingDocumentSync?.wake();
    }
  }

  private async downloadOfflineDocument(
    documentPath: string,
    existing: PoolEntry | undefined,
    timeoutMs: number,
  ): Promise<'cached' | 'failed' | 'redirected'> {
    const entry = existing ?? this.prewarm(documentPath, true);
    if (entry?.kind !== 'active') return 'failed';
    const redirectsBefore = this.redirectCounts.get(entry) ?? 0;
    let serverSynced = entry.syncState === 'synced';
    const onSynced = ({ state }: { state: boolean }) => {
      serverSynced ||= state;
    };
    entry.provider.on('synced', onSynced);
    const deadline = Date.now() + timeoutMs;
    try {
      while (!(serverSynced && entry.persistence !== null)) {
        if ((this.redirectCounts.get(entry) ?? 0) > redirectsBefore) return 'redirected';
        if (this._entries.get(documentPath) !== entry || entry.kind !== 'active') return 'failed';
        if (Date.now() > deadline) {
          this.releaseOfflineCacheEntry(documentPath, entry);
          return 'failed';
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      entry.provider.off('synced', onSynced);
    }
    const persistence = entry.persistence;
    try {
      await persistence.whenSynced;
      await persistence.flushFullState();
    } catch {
      this.releaseOfflineCacheEntry(documentPath, entry);
      return 'failed';
    }
    this.releaseOfflineCacheEntry(documentPath, entry, true);
    return 'cached';
  }

  private releaseOfflineCacheEntry(
    documentPath: string,
    entry: PoolEntry,
    copyIsStored = false,
  ): void {
    if (this._entries.get(documentPath) !== entry || entry.kind !== 'active') return;
    if (!entry.backgroundOnly || this.isProtected(documentPath)) return;
    const holdsUnsentEdits = copyIsStored
      ? !this.serverHoldsDocumentContent(entry)
      : this.hasPendingEdits(entry);
    if (holdsUnsentEdits || this.pendingDocumentSync?.isDraining(documentPath)) return;
    if (copyIsStored) this.departuresWithoutLocalSave.add(entry);
    this.close(documentPath);
  }

  localDocumentId(documentPath: string): string | null {
    return this.documentIdForCopy(documentPath, this.getRecordedLineage(documentPath));
  }

  documentIdTypedInto(documentPath: string): string | null {
    const entry = this.entries.get(documentPath);
    if (entry?.kind !== 'active' || entry.hasSynced || !entry.localLoadedSnapshot) return null;
    return this.hasLocalEditsBeforeFirstSync(entry) ? this.localDocumentId(documentPath) : null;
  }

  openedDocumentId(documentPath: string): string | null {
    const entry = this.entries.get(documentPath);
    return entry?.kind === 'active' && entry.syncState === 'synced'
      ? this.localDocumentId(documentPath)
      : null;
  }

  private documentIdForCopy(documentPath: string, lineage: LineageRecord | null): string | null {
    const entry = this.entries.get(documentPath);
    if (entry?.kind !== 'active') return lineage?.documentId ?? null;
    const doc = entry.provider.document;
    return (
      this.createdDocumentIds.get(doc) ?? documentLineageId(doc) ?? lineage?.documentId ?? null
    );
  }

  private async savedDocumentId(documentPath: string): Promise<string | null> {
    const key = { ...this.recoveryScope(), branch: UNKNOWN_BRANCH_SENTINEL, documentPath };
    try {
      const fullState =
        this.bufferedUpdates.get(documentPath)?.fullState ??
        (await readReplayOutboxEntry(key))?.fullState;
      if (fullState !== undefined) {
        const copy = new Y.Doc();
        try {
          Y.applyUpdate(copy, fullState);
          return documentLineageId(copy);
        } finally {
          copy.destroy();
        }
      }
      const stored = await this.withStoredCopyDeadline(documentPath, readStoredDocument(key));
      if (stored === null) return null;
      try {
        return documentLineageId(stored.document);
      } finally {
        stored.document.destroy();
      }
    } catch (error) {
      console.warn('[ProviderPool] reading saved document identity failed', error);
      return null;
    }
  }

  async localDocumentIds(folders: readonly string[]): Promise<ReadonlyMap<string, string | null>> {
    const names = new Set<string>();
    if (this.storage !== undefined && canListStoredDatabases()) {
      const branch = UNKNOWN_BRANCH_SENTINEL;
      const scope = this.storage.scope;
      const inventories = await Promise.allSettled([
        listDocumentCopyNames(scope, branch),
        listReplayOutboxNames(scope, branch),
      ]);
      for (const inventory of inventories) {
        if (inventory.status === 'rejected') {
          console.warn('[ProviderPool] listing saved documents failed', inventory.reason);
          continue;
        }
        for (const name of inventory.value) names.add(name);
      }
    }
    for (const name of this.entries.keys()) names.add(name);
    for (const name of this.bufferedUpdates.keys()) names.add(name);
    for (const name of this.pendingDocumentSync?.pendingPaths() ?? []) names.add(name);
    const stored = this.readStoredLineages();
    const ids = new Map<string, string | null>();
    for (const name of names) {
      if (!folders.some((folder) => name.startsWith(`${folder}/`))) continue;
      const id =
        this.documentIdForCopy(name, this.getRecordedLineage(name, stored)) ??
        (await this.savedDocumentId(name));
      const saved = stored.get(name)?.documentId;
      ids.set(name, saved && saved !== id ? null : id);
    }
    return ids;
  }

  async listLocalCopies(): Promise<Set<string>> {
    if (this.accountId === undefined || this.storage === undefined || !canListStoredDatabases())
      return new Set();
    const branch = UNKNOWN_BRANCH_SENTINEL;
    const stored = this.readStoredLineages();
    return new Set(
      (await listDocumentCopyNames(this.storage.scope, branch)).filter(
        (documentPath) => this.getRecordedLineage(documentPath, stored) !== null,
      ),
    );
  }

  closeTab(documentPath: string): void {
    this.pagesSentHere.delete(documentPath);
    const finishClosing = () => {
      if (this.tabsClosedWhileHeld.delete(documentPath)) this.close(documentPath);
    };
    if (!this.entries.has(documentPath) || !deferUntilPageReleased(documentPath, finishClosing)) {
      this.close(documentPath);
      return;
    }
    this.tabsClosedWhileHeld.add(documentPath);
    if (this.activePath === documentPath) this.activePath = null;
    this.notify();
  }

  close(documentPath: string, preserve = true): void {
    const entry = this.entries.get(documentPath);
    if (!entry) return;
    const held = this.pagesAwaitingCreate.get(documentPath);
    if (held?.create === 'refused') {
      this.abandonAwaitingCreate(documentPath, 'refused-tab-closed');
      return;
    }
    const beingSaved = this.copiesOfPagesBeingSaved.get(documentPath);
    const unsent =
      held?.copies ??
      (preserve && entry.persistence === null && this.hasPendingEdits(entry)
        ? beingSaved
        : undefined);
    if (unsent !== undefined) {
      unsent.tabClosed = true;
      if (held === undefined) this.scheduleHeldPageCopy(unsent);
      if (this.activePath === documentPath) this.activePath = null;
      this.notify();
      return;
    }
    const movedAway = this.pagesMovedAway.get(documentPath);
    if (movedAway !== undefined) {
      movedAway.stopSharing();
      this.pagesMovedAway.delete(documentPath);
      forgetMovedArrivalPage(documentPath);
      this.pendingDocumentSync?.forgetDocument(documentPath);
    }
    this.copiesOfPagesBeingSaved.delete(documentPath);

    this.destroyEntry(
      entry,
      preserve && movedAway === undefined,
      beingSaved === undefined ? undefined : { copies: beingSaved, resume: undefined },
    );
    this._entries.delete(documentPath);
    this.lruOrder = this.lruOrder.filter((n) => n !== documentPath);

    if (this.activePath === documentPath) {
      this.activePath = null;
    }
    this.notify();
  }

  async closeAndClearPersistence(
    documentPath: string,
    reportClearFailure = false,
    reason: RecoveredEditReason = 'merge-unavailable',
  ): Promise<void> {
    const entry = this.entries.get(documentPath);
    try {
      await this.runCloseAndClearPersistence(documentPath, { reason });
    } catch (error) {
      if (reportClearFailure || error instanceof RecoveryPreservationError) throw error;
    }
    if (reason === 'document-deleted' && entry && this.entries.get(documentPath) === entry)
      this.close(documentPath);
  }

  private async clearAndReopen(
    documentPath: string,
    wasActive: boolean,
    backgroundOnly = false,
    reason: RecoveredEditReason = 'document-changed',
    onFailure = (error: unknown) => console.warn('[Recovery] clear refused', error),
  ): Promise<void> {
    try {
      const entry = this.entries.get(documentPath);
      const earlierClear = this.pendingClears.get(documentPath);
      if (earlierClear !== undefined)
        await earlierClear.catch((error: unknown) => {
          if (this.entries.get(documentPath) !== entry) throw error;
        });
      if (this.entries.get(documentPath) === entry) {
        if (entry?.kind === 'active') entry.reopensOnceCleared = true;
        await this.runCloseAndClearPersistence(documentPath, {
          reason,
          replacedLineage: entry?.kind === 'active' ? entry.replacedLineage : undefined,
        });
      }
    } catch (error) {
      await this.offerCopiesThePageLacks(documentPath, null);
      onFailure(error);
      if (this.entries.has(documentPath) || !this.clearFailures.has(documentPath)) return;
    }
    if (this.disposed) return;
    const reopened = this.open(documentPath, backgroundOnly);
    if (reopened !== null && wasActive && this.activePath === null) this.setActive(documentPath);
  }

  private recoveryScope(): RecoveryScope {
    return {
      namespace: this.storageNamespace,
      accountId: this.accountId,
      storageScope: this.storage?.scope,
    };
  }

  private trackLocalCopy(entry: ActivePoolEntry, persistence: ClientPersistenceProvider): void {
    const isWanted = () =>
      this._entries.get(entry.documentPath) === entry &&
      entry.kind === 'active' &&
      entry.persistence === persistence &&
      !entry.hasSynced;
    const unusable = (reason: 'another-lineage' | 'empty' | 'unreadable') => {
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-local-copy-unusable',
        documentPath: entry.documentPath,
        reason,
      });
      return false;
    };
    const ready = persistence.whenSynced.then(
      () => {
        if (!isWanted()) return false;
        if (entry.pendingBrainCopy) return true;
        if (entry.lineageEpochRecordAtOpen === null) return false;
        const doc = entry.provider.document;
        if (!hasMaterializedLocalContent(doc)) return unusable('empty');
        if (doc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY) !== entry.lineageEpochRecordAtOpen) {
          return unusable('another-lineage');
        }
        entry.localLoadedSnapshot = Y.snapshot(doc);
        this.addCarriedEditsTo(entry);
        return true;
      },
      () => isWanted() && unusable('unreadable'),
    );
    registerLocalCopy(entry.documentPath, entry.provider, ready);
  }

  private addCarriedEditsTo({ documentPath, provider: { document } }: ActivePoolEntry): void {
    const carried = this.bufferedUpdates.get(documentPath);
    if (carried?.requireSameLineage !== true || carried.fullState === null) return;
    if (replayLineageEpoch(carried.fullState) === lineageEpochOf(document))
      Y.applyUpdate(document, carried.fullState, TAB_REPLAY_ORIGIN);
  }

  private hasLocalEditsBeforeFirstSync(
    entry: PoolEntry,
    doc: Y.Doc = entry.provider.document,
  ): boolean {
    return entry.localLoadedSnapshot
      ? !Y.equalSnapshots(Y.snapshot(doc), entry.localLoadedSnapshot)
      : hasMaterializedLocalContent(doc);
  }

  private hasPendingEdits(entry: PoolEntry, doc: Y.Doc = entry.provider.document): boolean {
    if (this.readOnlyDocument !== undefined) return false;
    if (
      entry.kind === 'active' &&
      entry.hasSynced &&
      entry.serverHeldClocks !== undefined &&
      hasUnacknowledgedDiskEdits(entry, doc)
    )
      return true;
    if (!entry.hasSynced && entry.localLoadedSnapshot) {
      return this.hasLocalEditsBeforeFirstSync(entry, doc);
    }
    if (this.accountId === undefined && entry.provider.unsyncedChanges > 0) return true;
    if (this.hasUncommittedEdits(entry, doc)) return true;
    return (
      entry.lastDiskAckedSV !== null &&
      Y.decodeUpdate(computeUnsyncedUpdate(doc, entry.lastDiskAckedSV)).structs.length > 0
    );
  }

  private hasUncommittedEdits(entry: PoolEntry, doc: Y.Doc = entry.provider.document): boolean {
    if (this.readOnlyDocument !== undefined) return false;
    if (
      entry.kind === 'active' &&
      entry.hasSynced &&
      entry.serverHeldClocks !== undefined &&
      !this.serverCommittedDocumentContent(entry, doc)
    )
      return true;
    if (!entry.hasSynced && entry.localLoadedSnapshot) {
      return this.hasLocalEditsBeforeFirstSync(entry, doc);
    }
    return (
      (entry.provider.unsyncedChanges > 0 && !holdsNothingUnconfirmed(entry, doc)) ||
      (!entry.hasSynced && hasMaterializedLocalContent(doc))
    );
  }

  private isSavedLocalPageWithoutCopy(entry: PoolEntry): boolean {
    const scope = this.storage?.scope;
    const { documentPath, provider } = entry;
    const doc = provider.document;
    return (
      scope?.per === 'brain' &&
      scope.brain?.host === 'device' &&
      this.readOnlyDocument === undefined &&
      !entry.backgroundOnly &&
      !isManagedArtifactRoom(documentPath) &&
      this._entries.get(documentPath) === entry &&
      entry.kind === 'active' &&
      entry.persistence === null &&
      !this.pagesAwaitingCreate.has(documentPath) &&
      !this.copiesOfPagesBeingSaved.has(documentPath) &&
      !this.pagesMovedAway.has(documentPath) &&
      entry.replacedLineage === undefined &&
      !this.pendingClears.has(documentPath) &&
      !this.pendingRenames.has(documentPath) &&
      this.mismatchInFlight === null &&
      !this.bufferedUpdates.has(documentPath) &&
      !this.replaysThatCanChangeDocument.has(provider) &&
      entry.retryReplayLookup === undefined &&
      entry.lastDiskAckedSV !== null &&
      entry.serverHeldClocks !== undefined &&
      entry.deletionReceipts?.followedByInsertionIn(Y.decodeStateVector(entry.lastDiskAckedSV)) ===
        true &&
      doc.store.pendingStructs === null &&
      doc.store.pendingDs === null &&
      this.serverHoldsDocumentContent(entry, doc)
    );
  }

  private serverHoldsDocumentContent(
    entry: ActivePoolEntry,
    doc: Y.Doc = entry.provider.document,
  ): boolean {
    return (
      !this.awaitsSaveReport(entry) &&
      !hasUnacknowledgedDiskEdits(entry, doc) &&
      this.serverCommittedDocumentContent(entry, doc)
    );
  }

  private serverCommittedDocumentContent(
    entry: ActivePoolEntry,
    doc: Y.Doc = entry.provider.document,
  ): boolean {
    return (
      entry.hasSynced &&
      (entry.serverHeldClocks === undefined
        ? entry.provider.unsyncedChanges === 0
        : !hasUnsentDocumentContent(
            doc,
            entry.serverHeldClocks,
            entry.deletionReceipts?.roots ?? new Set(),
          ))
    );
  }

  private serverHeldMarkdown(
    documentPath: string,
    reason: RecoveredEditReason,
  ): ReadonlySet<string> {
    const held = new Set<string>();
    for (const name of [documentPath, this.renameSources.get(documentPath)]) {
      const entry = name === undefined ? undefined : this.entries.get(name);
      if (entry?.kind !== 'active') continue;
      const serverHeld = this.serverHoldsDocumentContent(entry);
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-recovery-content-check',
        ...this.recoveryTelemetryBase(entry.documentPath),
        reason,
        proof: !serverHeld
          ? 'unconfirmed'
          : entry.serverHeldClocks === undefined
            ? 'acknowledged'
            : 'received',
        hasSynced: entry.hasSynced,
        unsyncedChanges: entry.provider.unsyncedChanges,
        ...(entry.serverHeldClocks === undefined
          ? {}
          : {
              unconfirmedInsertions: hasUnsentDocumentContent(
                entry.provider.document,
                entry.serverHeldClocks,
                new Set(),
              ),
            }),
        unconfirmedDeletions: (entry.deletionReceipts?.roots.size ?? 0) > 0,
        diskAcknowledgementPending: hasUnacknowledgedDiskEdits(entry),
        receiptOverflowed: this.session.documentReceiptsOverflowed(entry.provider),
      });
      if (serverHeld)
        for (const markdown of markdownForms(entry.provider.document)) held.add(markdown);
    }
    return held;
  }

  private withStoredCopyDeadline<T>(documentPath: string, read: Promise<T>): Promise<T> {
    return this.withStorageDeadline(
      read,
      () => new StoredCopyReadTimeoutError(documentPath, this.clearDataTimeoutMs),
    );
  }

  private reportUnreadableStoredCopy(documentPath: string, error: unknown): void {
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-client-stored-copy-unreadable',
      ...this.recoveryTelemetryBase(documentPath),
      errorName: error instanceof Error ? error.name : 'non-error-throw',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }

  private readStoredCopy(documentPath: string, branch: string): Promise<StoredDocument | null> {
    return this.withStoredCopyDeadline(
      documentPath,
      this.readCopyWithDiskAck(documentPath, branch),
    );
  }

  private async readCopyWithDiskAck(
    documentPath: string,
    branch: string,
  ): Promise<StoredDocument | null> {
    const stored = await readStoredDocument({ branch, documentPath, ...this.recoveryScope() });
    if (stored === null || stored.confirmedServerState === null) return stored;
    return {
      ...stored,
      confirmedServerState: this.withDiskAck(stored.confirmedServerState, documentPath),
    };
  }

  async preservePendingEdits(
    documentPath: string,
    reason: RecoveredEditReason = 'merge-unavailable',
    replacedLineage?: ReplacedLineage,
    clearedEntry?: PoolEntry,
    movedLineage: string | null = null,
    cleared?: ClearedPageEdits,
  ): Promise<PlaceBeforeClear> {
    const entry = this.entries.get(documentPath);
    const serverHeld = this.serverHeldMarkdown(documentPath, reason);
    const page = entry?.kind === 'active' ? { entry, doc: entry.provider.document } : undefined;
    const editorKindAtStart = page?.entry.editorKind;
    const stateAtStart = page === undefined ? null : Y.encodeStateAsUpdate(page.doc);
    const copySelection = page === undefined ? undefined : recoveryCopySelection(page.entry);
    const branch =
      entry?.persistenceBranch ??
      this.bufferedUpdates.get(documentPath)?.branch ??
      UNKNOWN_BRANCH_SENTINEL;
    if (page !== undefined) {
      await localCopyLoadFailed(page.entry.persistence);
      await page.entry.serverSnapshotWrite;
    }
    const keepsReplacedLineage = page !== undefined && replacedLineage !== undefined;
    let stored: StoredDocument | null = null;
    try {
      stored = await this.readStoredCopy(documentPath, branch);
    } catch (error) {
      if (
        keepsReplacedLineage ||
        this.bufferedUpdates.has(documentPath) ||
        (page !== undefined && this.hasPendingEdits(page.entry, page.doc))
      )
        throw error;
      this.reportUnreadableStoredCopy(documentPath, error);
      return { storedCopy: 'unreadable' };
    }
    const leavesStoredCopy =
      movedLineage !== null &&
      (stored === null || lineageEpochOf(stored.document) === movedLineage);
    const staysQueued = (edits: { readonly fullState: Uint8Array | null } | null | undefined) =>
      movedLineage !== null &&
      edits?.fullState != null &&
      (replayLineageEpoch(edits.fullState) === movedLineage || !copyCanHoldAllOf(edits.fullState));
    let toTake: QueuedEdits = { buffered: undefined, row: null };
    let leavesQueuedEdits = false;
    const preservePage = async () => {
      if (page === undefined) return;
      if (replacedLineage !== undefined) {
        await preserveReplacedLineage(
          this.recoveryScope(),
          documentPath,
          branch,
          editorKindAtStart,
          page.doc,
          replacedLineage,
          reason,
          cleared,
        );
      } else if (
        this.hasPendingEdits(page.entry, page.doc) &&
        !(
          page.entry.serverContentHash !== undefined &&
          (await documentContentHash(page.doc)) === (await page.entry.serverContentHash)
        ) &&
        !(await isServerSnapshot(page.doc, stored))
      ) {
        await preserveDocument(
          'clear-open-page',
          this.recoveryScope(),
          documentPath,
          branch,
          editorKindAtStart,
          page.doc,
          undefined,
          true,
          reason,
          recoveryCopySelection(page.entry),
          serverHeld,
          undefined,
          cleared,
        );
      }
    };
    try {
      await preservePage();
      if (
        !keepsReplacedLineage &&
        !leavesStoredCopy &&
        stored !== null &&
        !isHeldByServer(stored) &&
        !(await isServerSnapshot(stored.document, stored))
      ) {
        const syncedPage = page?.entry.hasSynced ? page.doc : undefined;
        const pageSpeaksForCopy =
          syncedPage !== undefined &&
          lineageEpochOf(syncedPage) === lineageEpochOf(stored.document);
        const awaitsPage =
          this.accountId === undefined &&
          page?.entry.reopensOnceCleared === true &&
          !pageSpeaksForCopy;
        const unheld = selectionFromConfirmedState(stored.document, stored.confirmedServerState);
        const copies = await preserveDocument(
          'clear-stored-copy',
          this.recoveryScope(),
          documentPath,
          branch,
          sameLineageEditorKind(page?.doc, stored.document, editorKindAtStart),
          stored.document,
          syncedPage?.getText('source').toString(),
          !awaitsPage,
          reason,
          pageSpeaksForCopy ? copySelection : unheld,
          serverHeld,
          undefined,
          cleared,
        );
        if (awaitsPage) {
          const deletesHeldText = unheld === undefined || unheld.unsentDeletions.size > 0;
          for (const edit of copies)
            this.copiesAwaitingPage.set(edit.id, { edit, deletesHeldText });
        }
      }
      const buffered = this.bufferedUpdates.get(documentPath);
      const row = await readReplayOutboxEntry({
        branch,
        documentPath,
        ...this.recoveryScope(),
      });
      leavesQueuedEdits = staysQueued(buffered) || staysQueued(row);
      toTake = {
        buffered: staysQueued(buffered) ? undefined : buffered,
        row: staysQueued(row) ? null : row,
      };
      for (const fullState of queuedStates(toTake)) {
        const scratch = new Y.Doc();
        const renamedHeld = [clearedEntry, entry, this.entries.get(documentPath)].flatMap(
          (candidate) =>
            candidate === undefined ? [] : [...(this.renamedSourceServerHeld.get(candidate) ?? [])],
        );
        try {
          Y.applyUpdate(scratch, fullState);
          await preserveDocument(
            'clear-queued-edits',
            this.recoveryScope(),
            documentPath,
            branch,
            sameLineageEditorKind(page?.doc, scratch, editorKindAtStart),
            scratch,
            undefined,
            true,
            reason,
            undefined,
            renamedHeld.length === 0 ? serverHeld : new Set([...serverHeld, ...renamedHeld]),
            undefined,
            cleared,
          );
        } finally {
          scratch.destroy();
        }
      }
      let preservedState = stateAtStart;
      while (page !== undefined && preservedState !== null) {
        const before = preservedState;
        const current = Y.encodeStateAsUpdate(page.doc);
        if (
          current.length === before.length &&
          current.every((byte, index) => byte === before[index])
        )
          break;
        if (this.entries.get(documentPath) === page.entry)
          return await this.preservePendingEdits(
            documentPath,
            reason,
            replacedLineage,
            clearedEntry,
            movedLineage,
            cleared,
          );
        preservedState = current;
        await preservePage();
      }
      return {
        storedCopy: leavesStoredCopy ? 'leave' : 'delete',
        rowsRead: keepsReplacedLineage ? undefined : (stored?.rows ?? []),
        toTake,
        leavesQueuedEdits,
      };
    } finally {
      stored?.document.destroy();
    }
  }

  renameAndClearPersistence(
    fromDocumentPath: string,
    toDocumentPath: string,
    beforeSourceCloses?: () => void,
  ): Promise<void> {
    if (fromDocumentPath === toDocumentPath) return Promise.resolve();
    const inFlight = this.pendingRenames.get(fromDocumentPath);
    if (inFlight !== undefined) return inFlight;
    const work = Promise.resolve().then(() =>
      this.executeRenameAndClearPersistence(fromDocumentPath, toDocumentPath, beforeSourceCloses),
    );
    this.pendingRenames.set(fromDocumentPath, work);
    const finalize = () => {
      if (this.pendingRenames.get(fromDocumentPath) === work)
        this.pendingRenames.delete(fromDocumentPath);
    };
    void work.then(finalize, finalize);
    return work;
  }

  private async executeRenameAndClearPersistence(
    fromDocumentPath: string,
    toDocumentPath: string,
    beforeSourceCloses?: () => void,
  ): Promise<void> {
    const entry = this.entries.get(fromDocumentPath);
    const liveDoc = entry?.kind === 'active' ? entry.provider.document : null;
    const hasWaitingSource = () =>
      this.pendingDocumentSync?.waitingPaths().includes(fromDocumentPath) === true;
    const branch = entry?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
    const readSourceCopy = () => this.readCopyWithDiskAck(fromDocumentPath, branch);
    let storedSourceServerHeld: ReadonlySet<string> | undefined;
    if (entry === undefined && !this.bufferedUpdates.has(fromDocumentPath)) {
      const stored = await this.withStoredCopyDeadline(fromDocumentPath, readSourceCopy());
      const hasStoredSource = stored !== null;
      if (stored !== null && (await isServerSnapshot(stored.document, stored)))
        storedSourceServerHeld = markdownForms(stored.document);
      stored?.document.destroy();
      if (
        !hasStoredSource &&
        (await readReplayOutboxEntry({
          ...this.recoveryScope(),
          branch,
          documentPath: fromDocumentPath,
        })) === null
      )
        return;
    }
    const movedLineage = await this.lineageAt(fromDocumentPath, branch);
    const pageAtDestination = (lineage: string | null) => {
      const shown = this.entries.get(toDocumentPath);
      return lineage !== null &&
        shown?.kind === 'active' &&
        lineageEpochOf(shown.provider.document) === lineage
        ? shown
        : undefined;
    };
    if (
      movedLineage !== null &&
      this.activePath !== toDocumentPath &&
      pageAtDestination(movedLineage) === undefined
    ) {
      this.renameSources.set(toDocumentPath, fromDocumentPath);
      try {
        await this.runCloseAndClearPersistence(toDocumentPath, {
          reason: 'document-changed',
          movedLineage,
        });
      } finally {
        this.renameSources.delete(toDocumentPath);
      }
    }
    const persistence = entry?.persistence;
    const loadFailed = await this.withStoredCopyDeadline(
      fromDocumentPath,
      localCopyLoadFailed(persistence),
    );
    let sourceClosed = false;
    const sourceReplay = this.bufferedUpdates.get(fromDocumentPath);
    let confirmedServerState =
      sourceReplay?.fullState != null && replayLineageEpoch(sourceReplay.fullState) === movedLineage
        ? sourceReplay.confirmedServerState
        : undefined;
    let queuedElsewhere = false;
    let sourceCopyWasRead = false;
    let lateSourceCopy: ReturnType<typeof readSourceCopy> | undefined;
    const readStoredSource = async () => {
      if (lateSourceCopy !== undefined) return 'overdue';
      const read = readSourceCopy();
      try {
        const stored = await this.withStoredCopyDeadline(fromDocumentPath, read);
        if (
          stored?.confirmedServerState != null &&
          lineageEpochOf(stored.document) === movedLineage
        )
          confirmedServerState = mergeSnapshots(
            stored.confirmedServerState,
            confirmedServerState ?? stored.confirmedServerState,
          );
        sourceCopyWasRead = true;
        return stored;
      } catch (error) {
        const unsentWordsAreHere =
          sourceCopyWasRead ||
          (entry?.kind === 'active' &&
            persistence?.synced === true &&
            (!hasWaitingSource() || this.hasPendingEdits(entry)));
        if (!(error instanceof StoredCopyReadTimeoutError) || !unsentWordsAreHere) throw error;
        lateSourceCopy = read;
        this.reportUnreadableStoredCopy(fromDocumentPath, error);
        return 'overdue';
      }
    };
    const hasPendingEdits: RenameRecoveryInput['hasPendingEdits'] = (stored) => {
      if (liveDoc === null || sourceClosed) return false;
      if (
        entry?.kind !== 'active' ||
        this.entries.get(fromDocumentPath) !== entry ||
        entry.provider.document !== liveDoc
      )
        return true;

      const epoch = liveDoc.getMap(LIFECYCLE_ROOT).get(LINEAGE_EPOCH_KEY);
      const incomplete = liveDoc.store.pendingStructs !== null || liveDoc.store.pendingDs !== null;
      if (entry.hasSynced) {
        if (
          entry.serverHeldClocks !== undefined &&
          typeof epoch === 'string' &&
          epoch.length > 0 &&
          this.readOnlyDocument === undefined
        )
          return incomplete || !this.serverHoldsDocumentContent(entry, liveDoc);
        return this.hasPendingEdits(entry, liveDoc);
      }

      if (!entry.localLoadedSnapshot && holdsNoDocumentState(liveDoc) && !hasWaitingSource())
        return false;
      if (
        stored !== null &&
        this.readOnlyDocument === undefined &&
        !entry.pendingBrainCopy &&
        epoch === stored.epoch &&
        entry.lineageEpochRecordAtOpen === stored.epoch &&
        !loadFailed &&
        persistence != null &&
        entry.persistence === persistence &&
        persistence.synced &&
        entry.localLoadedSnapshot
      ) {
        return (
          incomplete ||
          this.hasLocalEditsBeforeFirstSync(entry, liveDoc) ||
          hasUnacknowledgedDiskEdits(entry, liveDoc) ||
          hasWaitingSource() ||
          !Y.snapshotContainsUpdate(stored.snapshot, Y.encodeStateAsUpdate(liveDoc))
        );
      }
      return this.hasPendingEdits(entry, liveDoc) || hasMaterializedLocalContent(liveDoc);
    };
    const destination = this.entries.get(toDocumentPath);
    const holdServerHeldSource = () => {
      if (destination === undefined || this.entries.get(toDocumentPath) !== destination) return;
      const sourceServerHeld =
        entry?.kind === 'active' &&
        liveDoc !== null &&
        this.serverHoldsDocumentContent(entry, liveDoc)
          ? markdownForms(liveDoc)
          : storedSourceServerHeld;
      if (sourceServerHeld === undefined) return;
      const held = this.renamedSourceServerHeld.get(destination) ?? new Set<string>();
      for (const markdown of sourceServerHeld) held.add(markdown);
      this.renamedSourceServerHeld.set(destination, held);
    };
    let published: ReplayOutboxEntry | undefined;
    holdServerHeldSource();
    const capture = async () => {
      const captured = await captureRenamedEdits({
        scope: this.recoveryScope(),
        branch,
        fromDocumentPath,
        toDocumentPath,
        readStoredSource,
        liveDoc,
        hasPendingEdits,
        hasWaitingSource,
        bufferedAtSource: this.bufferedUpdates.get(fromDocumentPath)?.fullState,
        bufferedAtDestination: this.bufferedUpdates.get(toDocumentPath)?.fullState,
        queuedBefore: published,
        onServerHeldStoredSource: (forms) => {
          storedSourceServerHeld = forms;
          holdServerHeldSource();
        },
      });
      queuedElsewhere ||= sourceReplay === undefined && captured.queued !== null;
      if (captured.buffered !== null) {
        holdServerHeldSource();
        published = captured.buffered;
        this.bufferedUpdates.set(toDocumentPath, captured.buffered);
      } else if (
        published !== undefined &&
        this.bufferedUpdates.get(toDocumentPath)?.fullState === published.fullState
      ) {
        this.bufferedUpdates.delete(toDocumentPath);
        await consumeReplayOutboxEntry(
          { ...this.recoveryScope(), branch, documentPath: toDocumentPath },
          undefined,
          published,
        );
        published = undefined;
      }
      return captured;
    };
    const carry = async (): Promise<RowsRead> => {
      let { queued } = await capture();
      while (true) {
        if (queued !== null)
          await consumeReplayOutboxEntry(
            { ...this.recoveryScope(), branch, documentPath: fromDocumentPath },
            undefined,
            queued,
          );
        const final = await capture();
        queued = final.queued;
        if (queued === null && final.isCurrent()) return final.rowsRead;
      }
    };
    while (true) {
      const rowsRead = await carry();
      if (!sourceClosed) beforeSourceCloses?.();
      this.closingForRename.add(fromDocumentPath);
      const sourceCleared =
        rowsRead === 'overdue'
          ? this.closeKeepingStoredCopy(fromDocumentPath, entry)
          : this.runCloseAndClearPersistence(fromDocumentPath, { alreadyKept: { rowsRead } });
      this.closingForRename.delete(fromDocumentPath);
      sourceClosed = true;
      try {
        await sourceCleared;
        break;
      } catch (error) {
        if (error instanceof ClientPersistenceClearTimeoutError) {
          lateSourceCopy = error.clearing.then(() => null, readSourceCopy);
          break;
        }
        if (!(error instanceof StoredCopyChangedError)) throw error;
      }
    }
    if (lateSourceCopy !== undefined) {
      this.clearFailures.set(fromDocumentPath, null);
      const moved = new Y.Doc();
      if (liveDoc !== null) Y.applyUpdate(moved, Y.encodeStateAsUpdate(liveDoc));
      if (published !== undefined) Y.applyUpdate(moved, published.fullState);
      void this.offerWhatAMoveLacks(fromDocumentPath, branch, Y.snapshot(moved), lateSourceCopy);
      moved.destroy();
    }
    this.discardBufferedUpdate(fromDocumentPath);
    this.deleteLineageRecord(fromDocumentPath);
    this.forgetOtherLineageAt(toDocumentPath, movedLineage);
    this.pendingDocumentSync?.remapDocument(fromDocumentPath, toDocumentPath);
    if (published !== undefined) {
      const buffered = this.bufferedUpdates.get(toDocumentPath);
      if (
        movedLineage !== null &&
        !queuedElsewhere &&
        buffered === published &&
        confirmedServerState !== undefined
      ) {
        buffered.confirmedServerState = this.withDiskAck(confirmedServerState, fromDocumentPath);
        void this.settleSavedReplay(toDocumentPath);
      }
      pageAtDestination(replayLineageEpoch(published.fullState))?.replayQueuedEdits?.();
    }
  }

  private async offerWhatAMoveLacks(
    fromDocumentPath: string,
    branch: string,
    moved: Y.Snapshot,
    lateCopy = this.readStoredCopy(fromDocumentPath, branch),
  ): Promise<void> {
    const whileShown = getBrainScopeSignal();
    let stored: StoredDocument | null;
    try {
      stored = await lateCopy;
    } catch (error) {
      this.reportUnreadableStoredCopy(fromDocumentPath, error);
      return;
    }
    if (stored === null) return;
    const { document, rows, confirmedServerState } = stored;
    const missing = selectionFromConfirmedState(
      document,
      confirmedServerState === null ? moved : mergeSnapshots(confirmedServerState, moved),
    );
    const offerThenDelete = async (): Promise<void> => {
      try {
        if (hasContentChanges(document, missing))
          await preserveDocument(
            'move-late-copy',
            this.recoveryScope(),
            fromDocumentPath,
            branch,
            undefined,
            document,
            undefined,
            true,
            undefined,
            missing,
          );
        clearRecoveryFailure(document, whileShown);
      } catch (error) {
        console.warn(`[Recovery] the late copy of ${fromDocumentPath} was not kept`, error);
        showRecoveryFailure(document, whileShown, offerThenDelete);
        return;
      }
      const offered = mergeSnapshots(moved, Y.snapshot(document));
      document.destroy();
      try {
        await this.withClearDataTimeout(
          fromDocumentPath,
          this.deleteStoredCopy(fromDocumentPath, branch, rows),
        );
      } catch (error) {
        console.warn(`[Recovery] the late copy of ${fromDocumentPath} was not deleted`, error);
        if (error instanceof StoredCopyChangedError)
          void this.offerWhatAMoveLacks(fromDocumentPath, branch, offered);
      }
    };
    await offerThenDelete();
  }

  private async lineageAt(documentPath: string, branch: string): Promise<string | null> {
    const entry = this.entries.get(documentPath);
    if (entry?.kind === 'active') return lineageEpochOf(entry.provider.document);
    const key = { ...this.recoveryScope(), branch, documentPath };
    const stored = await this.withStoredCopyDeadline(documentPath, peekStoredLineageEpoch(key));
    if (stored !== null) return stored;
    const queued =
      this.bufferedUpdates.get(documentPath)?.fullState ??
      (await readReplayOutboxEntry(key))?.fullState;
    return queued === undefined ? null : replayLineageEpoch(queued);
  }

  private pendingDraftScope(): PendingDraftScope | null {
    const { accountId, storage } = this;
    if (accountId === undefined || storage === undefined) return null;
    return { accountId, storageScope: storage.scope };
  }

  private requirePendingDraftScope(): PendingDraftScope {
    const scope = this.pendingDraftScope();
    if (scope === null)
      throw new Error('Drafts kept on this device need an account-bound pool with storage');
    return scope;
  }

  private async holdDraftSync<T>(work: () => Promise<T>): Promise<T> {
    this.draftChangesInFlight++;
    try {
      return await work();
    } finally {
      this.draftChangesInFlight--;
      this.pendingDocumentSync?.wake();
    }
  }

  private draftInUnsettledMove(documentPath: string): boolean {
    const scope = this.pendingDraftScope();
    return scope !== null && draftsHeldByPendingMoves(scope).has(documentPath);
  }

  private async clearDraftCopy(
    scope: PendingDraftScope,
    branch: string,
    documentPath: string,
  ): Promise<void> {
    if (this.entries.has(documentPath)) this.close(documentPath, false);
    const clearing = clearAccountBoundCopy({ ...scope, branch, documentPath });
    try {
      await this.withClearDataTimeout(documentPath, clearing);
    } catch (error) {
      void clearing.then(
        () => this.settleInterruptedDraftMoves(),
        (lateError: unknown) =>
          console.warn('[ProviderPool] clearing a draft copy failed after it timed out', {
            storageScope: scope.storageScope,
            branch,
            documentPath,
            error: lateError,
          }),
      );
      throw error;
    }
  }

  private settleInterruptedDraftMoves(): void {
    const scope = this.pendingDraftScope();
    if (scope === null || this.disposed || this.readOnlyDocument !== undefined) return;
    if (!recordsPendingDraftMoves(scope)) return;
    void withPendingDrafts(scope, () =>
      !this.disposed && recordsPendingDraftMoves(scope)
        ? this.holdDraftSync(async () => {
            const left = draftsLeftByPendingMoves(scope);
            for (const change of draftChangesDecidedByPendingMoves(scope))
              this.onDraftChange?.(change);
            await settlePendingDraftMoves(scope, (branch, documentPath) =>
              this.clearDraftCopy(scope, branch, documentPath),
            );
            for (const documentPath of left)
              this.pendingDocumentSync?.releaseDocument(documentPath);
          })
        : Promise.resolve(),
    ).catch((error: unknown) =>
      console.warn('[ProviderPool] settling interrupted draft moves failed', {
        storageScope: scope.storageScope,
        error,
      }),
    );
  }

  private onDraftChange: ((change: Omit<PendingDraftChange, 'id'>) => void) | null = null;

  setOnDraftChange(handler: ((change: Omit<PendingDraftChange, 'id'>) => void) | null): void {
    this.onDraftChange = handler;
  }

  private onDraftChanged: DraftChangedElsewhereHandler | null = null;

  setOnDraftChangedElsewhere(handler: DraftChangedElsewhereHandler | null): void {
    this.onDraftChanged = handler;
  }

  private watchDraftsElsewhere(): () => void {
    const scope = this.pendingDraftScope();
    if (scope === null) return () => {};
    const stopMoves = watchPendingDraftMoves(scope, () => {
      if (!this.disposed) this.settleInterruptedDraftMoves();
    });
    const stopChanges = watchAnnouncedDraftChanges(
      scope,
      ({ fromDocumentPath, toDocumentPath }) => {
        if (this.disposed) return;
        const wasActive = this.activePath === fromDocumentPath;
        this.onDraftChange?.({ fromDocumentPath, toDocumentPath });
        if (this.entries.has(fromDocumentPath)) this.close(fromDocumentPath, false);
        const record = pendingDocumentsOfDrafts(scope, UNKNOWN_BRANCH_SENTINEL);
        if (toDocumentPath === null) dropPendingDocumentRecord(record, fromDocumentPath);
        else movePendingDocumentRecord(record, fromDocumentPath, toDocumentPath);
        this.pendingDocumentSync?.draftChangedElsewhere({ fromDocumentPath, toDocumentPath });
        this.onDraftChanged?.({ fromDocumentPath, toDocumentPath, wasActive });
      },
    );
    return () => {
      stopMoves();
      stopChanges();
    };
  }

  async renamePendingDraft(
    fromDocumentPath: string,
    toDocumentPath: string,
    retarget: () => void,
  ): Promise<void> {
    if (fromDocumentPath === toDocumentPath) return;
    const scope = this.requirePendingDraftScope();
    await this.holdDraftSync(async () => {
      const entry = this.entries.get(fromDocumentPath);
      const branch = entry?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
      const move = { branch, fromDocumentPath, toDocumentPath };
      const failure = { storageScope: scope.storageScope, fromDocumentPath, toDocumentPath };
      beginPendingDraftMove(scope, move);
      try {
        const stored = await readAccountBoundState({
          ...scope,
          branch,
          documentPath: fromDocumentPath,
        });
        const live = this.entries.get(fromDocumentPath);
        const held = live?.kind === 'active' ? [Y.encodeStateAsUpdate(live.provider.document)] : [];
        const updates = stored === null ? held : [stored, ...held];
        const state = updates.length === 0 ? null : Y.mergeUpdates(updates);
        if (live !== undefined) this.close(fromDocumentPath, false);
        if (state !== null)
          await writeAccountBoundCopy({ ...scope, branch, documentPath: toDocumentPath }, state);
        this.onDraftChange?.({ fromDocumentPath, toDocumentPath });
        this.pendingDocumentSync?.remapDocument(fromDocumentPath, toDocumentPath);
        notePendingDraftCopied(scope, move);
      } catch (error) {
        console.warn('[ProviderPool] moving a draft failed before its new copy was complete', {
          ...failure,
          error,
        });
        await this.undoDraftMove(scope, move).catch((undoError: unknown) =>
          console.warn('[ProviderPool] undoing a failed draft move failed', {
            ...failure,
            error: undoError,
          }),
        );
        throw error;
      }
      announceDraftChange(scope, { fromDocumentPath, toDocumentPath });
      retarget();
      try {
        await this.clearDraftCopy(scope, branch, fromDocumentPath);
      } catch (error) {
        console.warn('[ProviderPool] the old copy of a moved draft could not be cleared', {
          ...failure,
          error,
        });
        throw new PendingDraftCopyKeptError(fromDocumentPath, toDocumentPath, error);
      }
      finishPendingDraftMove(scope, move);
    });
  }

  private async undoDraftMove(scope: PendingDraftScope, move: PendingDraftMove): Promise<void> {
    await this.clearDraftCopy(scope, move.branch, move.toDocumentPath);
    if (this.pendingDocumentSync?.pendingPaths().includes(move.toDocumentPath)) {
      this.onDraftChange?.({
        fromDocumentPath: move.toDocumentPath,
        toDocumentPath: move.fromDocumentPath,
      });
      this.pendingDocumentSync.remapDocument(move.toDocumentPath, move.fromDocumentPath);
    }
    finishPendingDraftMove(scope, move);
  }

  async discardPendingDraft(documentPath: string): Promise<void> {
    const scope = this.requirePendingDraftScope();
    await this.holdDraftSync(async () => {
      const branch = this.entries.get(documentPath)?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
      const discard = { branch, documentPath };
      beginPendingDraftDiscard(scope, discard);
      this.onDraftChange?.({ fromDocumentPath: documentPath, toDocumentPath: null });
      announceDraftChange(scope, { fromDocumentPath: documentPath, toDocumentPath: null });
      this.pendingDocumentSync?.forgetDocument(documentPath);
      try {
        await this.clearDraftCopy(scope, branch, documentPath);
      } catch (error) {
        console.warn('[ProviderPool] the copy of a discarded draft could not be cleared', {
          storageScope: scope.storageScope,
          documentPath,
          error,
        });
        throw new PendingDraftCopyKeptError(documentPath, null, error);
      }
      finishPendingDraftDiscard(scope, discard);
    });
  }

  private runCloseAndClearPersistence(
    documentPath: string,
    request: ClearRequest = {},
  ): Promise<void> {
    const inFlight = this.pendingClears.get(documentPath);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const {
      promise: work,
      resolve: resolveWork,
      reject: rejectWork,
    } = Promise.withResolvers<void>();
    this.pendingClears.set(documentPath, work);
    const finalize = () => {
      if (this.pendingClears.get(documentPath) === work) {
        this.pendingClears.delete(documentPath);
      }
    };
    void work.then(finalize, finalize);
    this.executeCloseAndClearPersistence(
      documentPath,
      this.entries.get(documentPath),
      request,
    ).then(resolveWork, rejectWork);
    return work;
  }

  private async offerCopiesThePageLacks(documentPath: string, page: Y.Doc | null): Promise<void> {
    for (const [id, copy] of this.copiesAwaitingPage) {
      if (copy.edit.documentPath !== documentPath) continue;
      this.copiesAwaitingPage.delete(id);
      if (page !== null && pageHasAllOf(page, copy))
        await removeRecoveredEdit(this.recoveryScope(), id);
      else showRecoveredEdit(this.recoveryScope(), copy.edit);
    }
  }

  private reopensFromOwnCopy(entry: ActivePoolEntry): boolean {
    return (
      entry.persistence !== null &&
      (entry.lineageEpochRecordAtOpen !== null || lineageEpochOf(entry.provider.document) !== null)
    );
  }

  private async keptInOwnCopy(entry: ActivePoolEntry): Promise<boolean> {
    if (entry.persistence === null || !this.reopensFromOwnCopy(entry)) return false;
    try {
      await this.withStorageDeadline(
        entry.persistence.flushFullState(),
        () => new Error(`saving the local copy took longer than ${this.clearDataTimeoutMs}ms`),
      );
      return true;
    } catch (error: unknown) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-pool-restart-copy-save-failed',
        ...this.recoveryTelemetryBase(entry.documentPath),
        errorName: error instanceof Error ? error.name : 'non-error-throw',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async keepRestartEdits(
    documentPath: string,
    entry: ActivePoolEntry,
    whileShown: AbortSignal,
  ): Promise<void> {
    const current = Y.encodeStateAsUpdate(entry.provider.document);
    const buffered = this.bufferedUpdates.get(documentPath);
    if (
      this.hasPendingEdits(entry) &&
      !(
        buffered?.durable &&
        buffered.fullState?.length === current.length &&
        current.every((byte, index) => byte === buffered.fullState?.[index])
      ) &&
      !(await this.keptInOwnCopy(entry))
    ) {
      let latest: Awaited<ReturnType<typeof captureRestartEdits>>;
      try {
        latest = await captureRestartEdits(
          this.recoveryScope(),
          documentPath,
          entry.persistenceBranch,
          entry.editorKind,
          entry.provider.document,
          entry.lastDiskAckedSV ?? entry.lastServerSyncedSV,
          MAX_BUFFER_BYTES,
          lineageEpochOf(entry.provider.document) !== null,
        );
      } catch (error) {
        showRecoveryFailure(documentPath, whileShown, () => {
          const shown = this.entries.get(documentPath);
          if (shown?.kind !== 'active') return Promise.resolve();
          return this.keepRestartEdits(documentPath, shown, whileShown).then(
            () => {},
            () => {},
          );
        });
        throw error;
      }
      if (latest === null) this.bufferedUpdates.delete(documentPath);
      else this.bufferedUpdates.set(documentPath, latest);
    }
    clearRecoveryFailure(documentPath, whileShown);
  }

  private async preserveBeforeClear(
    documentPath: string,
    reason: RecoveredEditReason,
    replacedLineage: ReplacedLineage | undefined,
    clearedEntry: PoolEntry | undefined,
    movedLineage: string | null,
    cleared: ClearedPageEdits | undefined,
    whileShown = getBrainScopeSignal(),
  ): Promise<PlaceBeforeClear> {
    let place: PlaceBeforeClear;
    try {
      place = await this.preservePendingEdits(
        documentPath,
        reason,
        replacedLineage,
        clearedEntry,
        movedLineage,
        cleared,
      );
    } catch (error) {
      showRecoveryFailure(documentPath, whileShown, () =>
        this.preserveBeforeClear(
          documentPath,
          reason,
          replacedLineage,
          clearedEntry,
          movedLineage,
          undefined,
          whileShown,
        ).then(
          () => {},
          () => {},
        ),
      );
      throw new RecoveryPreservationError(error);
    }
    if (place.storedCopy !== 'unreadable') clearRecoveryFailure(documentPath, whileShown);
    return place;
  }

  private closeKeepingStoredCopy(documentPath: string, entry: PoolEntry | undefined): void {
    if (entry === undefined) return;
    if (this.entries.get(documentPath) === entry) this.close(documentPath, false);
    else this.destroyEntry(entry, false);
  }

  private async executeCloseAndClearPersistence(
    documentPath: string,
    entry: PoolEntry | undefined,
    request: ClearRequest,
  ): Promise<void> {
    const { reason = 'merge-unavailable', replacedLineage, movedLineage = null } = request;
    const branch = entry?.persistenceBranch ?? UNKNOWN_BRANCH_SENTINEL;
    let rowsRead = request.alreadyKept?.rowsRead;
    if (request.alreadyKept === undefined) {
      const cleared: ClearedPageEdits = {
        id: randomUUID(),
        earlierStates: new Set(),
        supersededIds: new Set(),
      };
      const keepWhatIsThere = () =>
        this.preserveBeforeClear(
          documentPath,
          reason,
          replacedLineage,
          entry,
          movedLineage,
          cleared,
        );
      let place: PlaceBeforeClear;
      try {
        place = await keepWhatIsThere();
        while (
          place.storedCopy !== 'unreadable' &&
          (place.toTake.buffered !== undefined || place.toTake.row !== null)
        ) {
          const { buffered, row } = place.toTake;
          if (this.bufferedUpdates.get(documentPath) === buffered)
            this.bufferedUpdates.delete(documentPath);
          if (row !== null)
            await consumeReplayOutboxEntry(
              { ...this.recoveryScope(), branch, documentPath },
              undefined,
              row,
            );
          place = await keepWhatIsThere();
        }
      } finally {
        for (const id of cleared.supersededIds) this.copiesAwaitingPage.delete(id);
        for (const { edit } of cleared.earlierStates) showRecoveredEdit(this.recoveryScope(), edit);
      }
      if (place.storedCopy !== 'delete') {
        if (place.storedCopy === 'leave') this.clearFailures.delete(documentPath);
        this.closeKeepingStoredCopy(documentPath, entry);
        return;
      }
      if (!place.leavesQueuedEdits) this.pendingDocumentSync?.forgetDocument(documentPath);
      rowsRead = place.rowsRead;
    }
    this.clearFailures.delete(documentPath);
    const persistence = entry?.kind === 'active' ? entry.persistence : null;
    try {
      this.closeKeepingStoredCopy(documentPath, entry);
    } catch (err) {
      console.warn(`[ProviderPool] close before clearing ${documentPath} threw:`, err);
    }
    try {
      await this.withClearDataTimeout(
        documentPath,
        persistence === null
          ? this.deleteStoredCopy(documentPath, branch, rowsRead)
          : persistence.clearData(rowsRead),
      );
    } catch (err) {
      const changed = err instanceof StoredCopyChangedError;
      if (changed && request.alreadyKept !== undefined) throw err;
      this.clearFailures.set(documentPath, movedLineage);
      if (changed) return this.executeCloseAndClearPersistence(documentPath, entry, request);
      console.warn(`[ProviderPool] deleting the stored copy of ${documentPath} failed:`, err);
      throw err;
    }
  }

  private async deleteStoredCopy(
    documentPath: string,
    branch: string,
    rowsRead: readonly Uint8Array[] | undefined,
  ): Promise<void> {
    const dbName = clientPersistenceDbName({
      branch,
      documentPath,
      storageScope: this.storage?.scope,
    });
    if (dbName !== undefined) await deleteCopyDatabase(dbName, rowsRead);
  }

  private discardBufferedUpdate(documentPath: string): void {
    const buffered = this.bufferedUpdates.get(documentPath);
    this.bufferedUpdates.delete(documentPath);
    if (buffered === undefined) return;
    this.emitUnsyncedWork();
    if (!buffered.durable) return;
    const { branch, delta, fullState } = buffered;
    void consumeReplayOutboxEntry(
      { branch, documentPath, storageScope: this.storage?.scope },
      undefined,
      fullState === null
        ? undefined
        : {
            delta,
            fullState,
            ...(buffered.requireSameLineage === true ? { requireSameLineage: true } : {}),
          },
    ).catch((err: unknown) => this.reportOutboxDiscardFailure(documentPath, err));
  }

  private reportOutboxDiscardFailure(documentPath: string, err: unknown): void {
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-buffer-replay-outbox-discard-failed',
      ...this.recoveryTelemetryBase(documentPath),
      ...this.outboxFailureFields(err),
    });
  }

  setActive(documentPath: string): void {
    const entry = this.entries.get(documentPath);
    if (!entry) {
      throw new Error(`[ProviderPool] Cannot setActive — "${documentPath}" is not open`);
    }
    entry.lastAccessedAt = Date.now();
    this.touch(documentPath);
    this.activePath = documentPath;
    this.closeMovedPagesNoLongerShown();
    this.reconcileSubscriptions();
    this.notify();
  }

  clearActive(): void {
    if (this.activePath === null) return;
    this.activePath = null;
    this.reconcileSubscriptions();
    this.notify();
  }

  getActive(): PoolEntry | null {
    if (!this.activePath) return null;
    return this.entries.get(this.activePath) ?? null;
  }

  getActivePath(): string | null {
    return this.activePath;
  }

  has(documentPath: string): boolean {
    return this.entries.has(documentPath);
  }

  startNamedPageDraft(initialPath: string, onStorage?: (status: NamedDraftStorage) => void) {
    const holdId = randomUUID();
    const copies = newHeldPageCopies(`${HELD_PAGE_COPY_LOCK_PREFIX}${holdId}`);
    const scope = this.recoveryScope();
    const whileShown = getBrainScopeSignal();
    let path = initialPath;
    let report = onStorage;
    let revision = 0;
    let left = false;
    const unlock = () => {
      copies.unlock?.();
      copies.unlock = null;
    };
    const offer = () => {
      this.endHeldPageCopies(copies, copies.kept, whileShown);
      if (!whileShown.aborted || hasOpenDraftPool(recoveredEditsDatabaseName(scope)))
        for (const edit of copies.kept) showRecoveredEdit(scope, edit);
    };
    const retry = () => this.unkeptNamedDrafts.get(holdId)?.keep() ?? Promise.resolve();
    const update = (markdown: string, documentPath = path) => {
      path = documentPath;
      const current = ++revision;
      report?.(markdown ? 'writing' : 'empty');
      const write = async () => {
        if (current !== revision || copies.answered) return;
        await this.lockHeldPageCopies(copies);
        const earlier = copies.kept;
        copies.kept =
          markdown === ''
            ? []
            : [
                await saveRecoveredEdit(scope, {
                  documentPath,
                  branch: UNKNOWN_BRANCH_SENTINEL,
                  reason: 'named-page-draft',
                  editorKind: isEditableTextDocFile(documentPath) ? 'text' : 'markdown',
                  markdown,
                  heldBy: copies.lock,
                }),
              ];
        await this.dropHeldPageCopies(copies, earlier, copies.kept);
        if (current !== revision || copies.answered) return;
        this.unkeptNamedDrafts.delete(holdId);
        report?.(markdown ? 'kept' : 'empty');
        clearRecoveryFailure(copies.lock, whileShown);
        if (left) offer();
        for (const notify of this.namedWrites.listeners) notify();
      };
      let failed = false;
      let attempt: Promise<void> | undefined;
      const keep = (): Promise<void> => {
        if (attempt) return attempt;
        if (
          whileShown.aborted ||
          current !== revision ||
          copies.answered ||
          !this.unkeptNamedDrafts.has(holdId)
        )
          return Promise.resolve();
        if (failed) report?.('retrying');
        attempt = copies.writing
          .then(write)
          .catch((error: unknown) => {
            this.emitStructuredClientRecoveryEvent({
              event: 'ok-pool-held-page-copy-failed',
              ...this.recoveryTelemetryBase(documentPath),
              errorName: error instanceof Error ? error.name : typeof error,
              errorMessage: error instanceof Error ? error.message : String(error),
            });
            if (current === revision && !copies.answered) {
              failed = true;
              report?.('failed');
              showRecoveryFailure(copies.lock, whileShown, retry);
              if (left) unlock();
            }
          })
          .finally(() => {
            attempt = undefined;
          });
        copies.writing = attempt;
        noteEditsBeingKept(attempt, whileShown);
        return attempt;
      };
      this.unkeptNamedDrafts.set(holdId, { documentPath, keep });
      void keep();
    };
    const leave = () => {
      report = undefined;
      void copies.writing.then(() => {
        left = true;
        if (!this.unkeptNamedDrafts.has(holdId)) offer();
        else unlock();
      });
    };
    const open = (documentPath: string, documentId: string, text: string): boolean => {
      if (
        this.disposed ||
        whileShown.aborted ||
        this.pendingRenames.has(documentPath) ||
        !this.holdUntilCreated(documentPath)
      )
        return false;
      const entry = this.open(documentPath);
      if (entry?.kind !== 'active') {
        this.releaseCreated(documentPath, documentId);
        return false;
      }
      report = undefined;
      deliverNamedPageDraft(entry.provider, text, (inserted) => {
        if (this._entries.get(documentPath) !== entry || this.disposed || whileShown.aborted) {
          leave();
          return;
        }
        const held = this.pagesAwaitingCreate.get(documentPath);
        if (held && inserted && this.hasPendingEdits(entry)) {
          copies.answered = true;
          this.unkeptNamedDrafts.delete(holdId);
          this.pagesAwaitingCreate.set(documentPath, { ...held, copies });
        } else leave();
        this.releaseCreated(documentPath, documentId);
      });
      return true;
    };
    return { update, leave, open, retry };
  }

  holdUntilCreated(documentPath: string): boolean {
    if (this.pagesAwaitingCreate.has(documentPath)) return false;
    const earlier = this._entries.get(documentPath);
    if (earlier && !this.makesWay(earlier)) return false;
    this.startOver(documentPath, () => {
      if (earlier) this.close(documentPath);
      const holdId = randomUUID();
      this.pagesAwaitingCreate.set(documentPath, {
        holdId,
        create: 'sending',
        createKey: null,
        copies: newHeldPageCopies(`${HELD_PAGE_COPY_LOCK_PREFIX}${holdId}`),
      });
    });
    this.emitUnsyncedWork();
    return true;
  }

  private makesWay(entry: PoolEntry): boolean {
    return (
      !this.pendingRenames.has(entry.documentPath) &&
      !this.hasPendingEdits(entry) &&
      isBlankPage(entry.provider.document)
    );
  }

  private startOver(documentPath: string, clear: () => void): void {
    const wasShown = this._entries.has(documentPath) && this.isShownInEditor(documentPath);
    const wasActive = this.activePath === documentPath;
    clear();
    if (wasShown && this.open(documentPath) !== null && wasActive) this.setActive(documentPath);
  }

  documentPathsAwaitingCreate(): readonly string[] {
    return [...this.pagesAwaitingCreate.keys()];
  }

  heldNewPages(): HeldNewPages {
    return {
      awaiting: Array.from(this.pagesAwaitingCreate, ([documentPath, { holdId }]) => ({
        documentPath,
        holdId,
      })),
      created: [...this.pagesCreatedFromHold],
    };
  }

  heldPageTabClosed(documentPath: string): boolean {
    return this.pagesAwaitingCreate.get(documentPath)?.copies.tabClosed === true;
  }

  noteCreateRefused(documentPath: string, recovery?: { committed: boolean }): 'kept' | 'abandoned' {
    const held = this.pagesAwaitingCreate.get(documentPath);
    if (held === undefined) return 'abandoned';
    if (recovery?.committed) held.copies.answered = true;
    if (held.copies.tabClosed) {
      this.abandonAwaitingCreate(documentPath, 'refused-after-tab-closed');
      return 'abandoned';
    }
    if (held.copies.answered || recovery !== undefined) {
      this.startOver(documentPath, () =>
        this.abandonAwaitingCreate(documentPath, 'answered-create-refused'),
      );
      return 'abandoned';
    }
    held.create = 'refused';
    this.scheduleHeldPageCopy(held.copies);
    return 'kept';
  }

  noteCreateKey(documentPath: string, key: string): Promise<void> {
    const held = this.pagesAwaitingCreate.get(documentPath);
    if (held === undefined) return Promise.resolve();
    if (held.createKey?.key !== key)
      held.createKey = { key, firstSentAt: Date.now(), durable: false };
    const createKey = held.createKey;
    const entry = this._entries.get(documentPath);
    if (createKey.durable || entry?.kind !== 'active' || !this.hasPendingEdits(entry))
      return Promise.resolve();
    return this.keepHoldTextOrReport(held.copies, getBrainScopeSignal()).then((kept) => {
      if (kept) createKey.durable = true;
    });
  }

  beginCreateRetry(documentPath: string, key: NewPageCreateKey['kind']): boolean {
    const held = this.pagesAwaitingCreate.get(documentPath);
    if (held?.create !== 'refused') return false;
    held.create = key === 'answered' ? 'answered' : 'sending';
    if (key === 'new') held.createKey = null;
    this.scheduleHeldPageCopy(held.copies);
    return true;
  }

  private abandonAwaitingCreate(
    documentPath: string,
    reason: 'refused-tab-closed' | 'refused-after-tab-closed' | 'answered-create-refused',
  ): void {
    const held = this.pagesAwaitingCreate.get(documentPath);
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-pool-held-page-abandoned',
      ...this.recoveryTelemetryBase(documentPath),
      reason,
    });
    this.pagesAwaitingCreate.delete(documentPath);
    notePageCreateSettled(documentPath);
    this.pendingDocumentSync?.forgetDocument(documentPath);
    const entry = this._entries.get(documentPath);
    if (entry !== undefined) {
      this.destroyEntry(
        entry,
        true,
        held === undefined ? undefined : { copies: held.copies, resume: undefined },
      );
      this._entries.delete(documentPath);
      this.lruOrder = this.lruOrder.filter((name) => name !== documentPath);
      if (this.activePath === documentPath) this.activePath = null;
    } else if (held !== undefined) {
      this.endHeldPageCopies(held.copies, held.copies.kept, getBrainScopeSignal());
    }
    this.emitUnsyncedWork();
    this.notify();
  }

  releaseCreated(documentPath: string, documentId?: string): void {
    const held = this.pagesAwaitingCreate.get(documentPath);
    if (held === undefined) return;
    this.pagesAwaitingCreate.delete(documentPath);
    this.pagesCreatedFromHold.push({ documentPath, holdId: held.holdId });
    held.copies.answered = true;
    const entry = this._entries.get(documentPath);
    let attached: Promise<void> | null = null;
    if (entry?.kind === 'active') {
      const { provider } = entry;
      if (documentId !== undefined) this.createdDocumentIds.set(provider.document, documentId);
      unmarkAwaitingCreate(provider);
      const writtenHere = new Set([
        ...clientsThatWrote(provider.document),
        provider.document.clientID,
        ...[...this.pagesMovedAway.values()].flatMap(({ document, to }) =>
          to === documentPath ? [document.clientID] : [],
        ),
      ]);
      const firstServerContent = (_update: Uint8Array, origin: unknown) => {
        if (origin !== provider) return;
        provider.document.off('update', firstServerContent);
        if (this._entries.get(documentPath) === entry)
          dropServerBlankBesideHeldText(provider.document, writtenHere);
      };
      provider.document.on('update', firstServerContent);
      this.managedProviders.get(provider)?.resume();
      this.session.attach(provider);
      if (entry.persistence === null && this.learnedServerInstanceId() !== null)
        attached = this.attachPersistenceOnceCleared(entry, this.pendingClears.get(documentPath));
    }
    this.keepCopiesUntilSaved(documentPath, held.copies, entry, heldPageResume(held), attached);
    this.pendingDocumentSync?.wake();
    this.emitUnsyncedWork();
    this.notify();
  }

  moveAwaitingCreate(
    fromDocumentPath: string,
    toDocumentPath: string,
    retarget: (fromShown: boolean) => void,
  ): boolean {
    const held = this.pagesAwaitingCreate.get(fromDocumentPath);
    if (
      held === undefined ||
      held.copies.answered ||
      fromDocumentPath === toDocumentPath ||
      this._entries.has(toDocumentPath) ||
      this.pagesAwaitingCreate.has(toDocumentPath)
    )
      return false;
    this.pagesAwaitingCreate.delete(fromDocumentPath);
    this.pagesAwaitingCreate.set(toDocumentPath, { ...held, createKey: null });
    const from = this._entries.get(fromDocumentPath);
    if (from?.kind === 'active') {
      const moved = this.open(toDocumentPath);
      if (moved?.kind === 'active') {
        const source = from.provider.document;
        const target = moved.provider.document;
        Y.applyUpdate(target, Y.encodeStateAsUpdate(source), HELD_PAGE_MOVE_ORIGIN);
        this.shareWithMovedPage(fromDocumentPath, source, toDocumentPath, target);
        for (const [earlier, { document, to }] of this.pagesMovedAway)
          if (to === fromDocumentPath)
            this.shareWithMovedPage(earlier, document, toDocumentPath, target);
      }
    }
    const fromShown = this.isShownInEditor(fromDocumentPath);
    retarget(fromShown);
    this.pendingDocumentSync?.remapDocument(fromDocumentPath, toDocumentPath);
    if (!fromShown) this.close(fromDocumentPath, false);
    this.emitUnsyncedWork();
    this.notify();
    return true;
  }

  private shareWithMovedPage(from: string, document: Y.Doc, to: string, target: Y.Doc): void {
    this.pagesMovedAway.get(from)?.stopSharing();
    this.pagesMovedAway.set(from, { document, to, stopSharing: shareChanges(document, target) });
  }

  private keepHeldPageText(entry: ActivePoolEntry, copies: HeldPageCopies): Promise<void> {
    const write = copies.writing
      .catch(() => undefined)
      .then(() => this.writeHeldPageCopy(entry, copies));
    copies.writing = write;
    return write;
  }

  private async writeHeldPageCopy(entry: ActivePoolEntry, copies: HeldPageCopies): Promise<void> {
    if (copies.final !== null || !this.hasPendingEdits(entry)) return;
    const pageDoc = entry.provider.document;
    const whileShown = getBrainScopeSignal();
    await this.lockHeldPageCopies(copies);
    if (copies.final !== null) return;
    const written = await preserveDocument(
      'new-page',
      this.recoveryScope(),
      entry.documentPath,
      entry.persistenceBranch,
      entry.editorKind,
      pageDoc,
      undefined,
      false,
      copies.answered ? 'created-page-not-saved' : 'page-not-created',
      undefined,
      undefined,
      { by: copies.lock, resume: this.heldPageCopiesResume(copies) },
    );
    if (copies.final !== null) {
      await this.dropHeldPageCopies(copies, written, copies.final);
      return;
    }
    const earlier = copies.kept;
    copies.kept = written;
    await this.dropHeldPageCopies(copies, earlier, written);
    clearRecoveryFailure(copies.lock, whileShown);
  }

  private keepHoldTextOrReport(copies: HeldPageCopies, whileShown: AbortSignal): Promise<boolean> {
    const holder = this.entryHolding(copies);
    if (holder === null) {
      clearRecoveryFailure(copies.lock, whileShown);
      return Promise.resolve(true);
    }
    return this.keepHeldPageText(holder, copies).then(
      () => true,
      (err: unknown) => {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-pool-held-page-copy-failed',
          ...this.recoveryTelemetryBase(holder.documentPath),
          errorName: err instanceof Error ? err.name : 'non-error-throw',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        if (copies.final === null && (copies.released === null || copies.tabClosed))
          showRecoveryFailure(copies.lock, whileShown, async () => {
            await this.keepHoldTextOrReport(copies, whileShown);
          });
        return false;
      },
    );
  }

  private entryHolding(copies: HeldPageCopies): ActivePoolEntry | null {
    for (const [documentPath, held] of this.pagesAwaitingCreate) {
      if (held.copies !== copies) continue;
      const entry = this._entries.get(documentPath);
      return entry?.kind === 'active' ? entry : null;
    }
    for (const [documentPath, beingSaved] of this.copiesOfPagesBeingSaved) {
      if (beingSaved !== copies) continue;
      const entry = this._entries.get(documentPath);
      return entry?.kind === 'active' ? entry : null;
    }
    return null;
  }

  private heldPageCopiesResume(copies: HeldPageCopies): HeldPageResume | undefined {
    for (const held of this.pagesAwaitingCreate.values())
      if (held.copies === copies) return heldPageResume(held);
    return copies.released ?? undefined;
  }

  private heldPageCopiesShownAs(
    documentPath: string,
    provider: HocuspocusProvider,
  ): HeldPageCopies | null {
    const entry = this._entries.get(documentPath);
    if (entry?.kind !== 'active' || entry.provider !== provider) return null;
    return (
      this.pagesAwaitingCreate.get(documentPath)?.copies ??
      this.copiesOfPagesBeingSaved.get(documentPath) ??
      null
    );
  }

  private scheduleHeldPageCopy(copies: HeldPageCopies): void {
    if (copies.final !== null || copies.queued) return;
    copies.queued = true;
    const whileShown = getBrainScopeSignal();
    void copies.writing
      .catch(() => undefined)
      .then(() => {
        copies.queued = false;
        return this.keepHoldTextOrReport(copies, whileShown);
      });
  }

  private keepCopiesUntilSaved(
    documentPath: string,
    copies: HeldPageCopies,
    entry: PoolEntry | undefined,
    resume: HeldPageResume | undefined,
    attached: Promise<void> | null,
  ): void {
    if (entry?.kind !== 'active' || resume === undefined) {
      this.releaseHeldPageCopies(copies);
      return;
    }
    if (!this.hasPendingEdits(entry)) {
      this.endHeldPageCopies(copies, [], getBrainScopeSignal());
      return;
    }
    copies.released = resume;
    clearRecoveryFailure(copies.lock, getBrainScopeSignal());
    this.copiesOfPagesBeingSaved.set(documentPath, copies);
    this.scheduleHeldPageCopy(copies);
    if (attached === null) return;
    void this.whenKeptOnThisDevice(entry, attached).then((kept) => {
      if (kept) this.endCopiesOnceSaved(documentPath, true);
    });
  }

  private async whenKeptOnThisDevice(
    entry: ActivePoolEntry,
    attached: Promise<void>,
  ): Promise<boolean> {
    await attached;
    const persistence = entry.persistence;
    if (persistence === null) return false;
    const stored = await persistence.whenSynced
      .then(async (load) => {
        if (load !== 'loaded') return false;
        await persistence.flushFullState();
        return true;
      })
      .catch(() => false);
    return stored && entry.persistence === persistence;
  }

  private endCopiesOnceSaved(documentPath: string, keptOnThisDevice = false): void {
    const copies = this.copiesOfPagesBeingSaved.get(documentPath);
    const entry = this._entries.get(documentPath);
    if (copies === undefined || entry?.kind !== 'active') return;
    if (!keptOnThisDevice && (!entry.hasSynced || this.hasUncommittedEdits(entry))) return;
    this.copiesOfPagesBeingSaved.delete(documentPath);
    this.endHeldPageCopies(copies, [], getBrainScopeSignal());
  }

  private releaseHeldPageCopies(copies: HeldPageCopies): void {
    copies.final = copies.kept;
    void copies.writing
      .catch(() => undefined)
      .then(() => {
        copies.unlock?.();
        copies.unlock = null;
      });
  }

  resumeHeldPages(host: HeldPageResumeHost): () => void {
    const locks = globalThis.navigator?.locks;
    if (this.readOnlyDocument !== undefined || this.disposed || locks === undefined)
      return () => {};
    const scope = this.recoveryScope();
    const stop = new AbortController();
    const onDispose = () => stop.abort();
    this.disposeListeners.add(onDispose);
    void readRecoveredEdits(scope)
      .then((edits) => {
        if (stop.signal.aborted) return;
        for (const lock of resumableHeldPages(edits).keys())
          this.claimHeldPage(locks, lock, stop.signal, host);
      })
      .catch((error: unknown) =>
        console.warn('[Recovery] reading new pages to create again failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
    return () => {
      stop.abort();
      this.disposeListeners.delete(onDispose);
    };
  }

  private claimHeldPage(
    locks: LockManager,
    lock: string,
    signal: AbortSignal,
    host: HeldPageResumeHost,
  ): void {
    void locks
      .request(lock, { signal }, async () => {
        if (this.disposed || signal.aborted) return undefined;
        const records = resumableHeldPages(await readRecoveredEdits(this.recoveryScope())).get(
          lock,
        );
        if (records === undefined || this.disposed || signal.aborted) return undefined;
        const { promise: released, resolve: release } = Promise.withResolvers<void>();
        const page = this.restoreHeldPage(lock, records, release, host);
        if (page === null) return undefined;
        host.resumed(page);
        return released;
      })
      .catch(async (error: unknown) => {
        if (signal.aborted) return;
        console.warn('[Recovery] creating a new page again failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        const records = resumableHeldPages(await readRecoveredEdits(this.recoveryScope())).get(
          lock,
        );
        for (const edit of records ?? []) showRecoveredEdit(this.recoveryScope(), edit);
      })
      .catch((error: unknown) =>
        console.warn('[Recovery] offering a new page that was not created again failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
  }

  private restoreHeldPage(
    lock: string,
    records: readonly ResumableHeldPageCopy[],
    release: () => void,
    host: HeldPageResumeHost,
  ): ResumedHeldPage | null {
    const latest = records.reduce((newest, edit) =>
      edit.savedAt > newest.savedAt ? edit : newest,
    );
    const copies = newHeldPageCopies(lock);
    copies.kept = records;
    copies.unlock = release;
    const restored = new Y.Doc();
    try {
      for (const edit of records) Y.applyUpdate(restored, edit.heldState);
      return this.restoreAwaitingCreate(
        latest.documentPath,
        copies,
        Y.encodeStateAsUpdate(restored),
        latest.resume,
        host,
      );
    } finally {
      restored.destroy();
    }
  }

  private restoreAwaitingCreate(
    recordedPath: string,
    copies: HeldPageCopies,
    state: Uint8Array,
    resume: HeldPageResume,
    host: HeldPageResumeHost,
  ): ResumedHeldPage | null {
    const nameFree =
      !this.isAwaitingOrMovedPage(recordedPath) && !this.copiesOfPagesBeingSaved.has(recordedPath);
    const createKey =
      nameFree &&
      resume.idempotencyKey !== null &&
      (resume.create === 'sending' || host.keyStillRemembered(resume.keyFirstSentAt))
        ? { key: resume.idempotencyKey, firstSentAt: resume.keyFirstSentAt, durable: true }
        : null;
    if ((resume.create === 'answered' || resume.idempotencyKey !== null) && createKey === null) {
      for (const edit of copies.kept) showRecoveredEdit(this.recoveryScope(), edit);
      return null;
    }
    copies.answered = resume.create === 'answered';
    const documentPath = nameFree ? storedDocumentPath(recordedPath) : host.freeName(recordedPath);
    const shown = this.isShownInEditor(documentPath);
    const wasActive = this.activePath === documentPath;
    copies.tabClosed = !shown;
    this.close(documentPath);
    this.pagesAwaitingCreate.set(documentPath, {
      holdId: copies.lock.slice(HELD_PAGE_COPY_LOCK_PREFIX.length),
      create: 'sending',
      createKey,
      copies,
    });
    const entry = this.open(documentPath, !shown);
    if (entry?.kind !== 'active' || !this.pagesAwaitingCreate.has(documentPath)) {
      this.pagesAwaitingCreate.delete(documentPath);
      this.emitUnsyncedWork();
      return null;
    }
    if (wasActive) this.setActive(documentPath);
    Y.applyUpdate(entry.provider.document, state, HELD_PAGE_RESTORE_ORIGIN);
    this.emitUnsyncedWork();
    this.notify();
    return {
      documentPath,
      createKey:
        createKey === null
          ? { kind: 'new' }
          : {
              kind: resume.create === 'answered' ? 'answered' : 'resumed',
              idempotencyKey: createKey.key,
              firstSentAt: createKey.firstSentAt,
            },
    };
  }

  private lockHeldPageCopies(copies: HeldPageCopies): Promise<void> {
    const locks = globalThis.navigator?.locks;
    if (copies.unlock !== null || locks === undefined) return Promise.resolve();
    const { promise: granted, resolve } = Promise.withResolvers<void>();
    locks
      .request(copies.lock, () => {
        resolve();
        if (copies.final !== null) return undefined;
        return new Promise<void>((release) => {
          copies.unlock = release;
        });
      })
      .catch((error: unknown) => {
        console.warn('[Recovery] holding a new page copy for this window failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        resolve();
      });
    return granted;
  }

  private endHeldPageCopies(
    copies: HeldPageCopies,
    final: readonly RecoveredEdit[],
    whileShown: AbortSignal,
  ): void {
    copies.final = final;
    clearRecoveryFailure(copies.lock, whileShown);
    void copies.writing
      .catch(() => undefined)
      .then(async () => {
        const kept = copies.kept;
        copies.kept = [];
        let left = await this.dropHeldPageCopies(copies, kept, final);
        const leftAt = Date.now();
        for (const { copy, errorName } of left)
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-pool-held-page-copy-left-behind',
            ...this.recoveryTelemetryBase(copy.documentPath),
            copyId: copy.id,
            errorName,
          });
        for (let retries = 0; left.length > 0; retries += 1) {
          const delay = Math.min(
            HELD_COPY_REMOVAL_RETRY_CEILING_MS,
            HELD_COPY_REMOVAL_RETRY_MS * 2 ** retries,
          );
          await new Promise((retry) => setTimeout(retry, delay));
          const tried = left;
          left = await this.dropHeldPageCopies(copies, [], final);
          for (const { copy } of tried)
            if (!left.some((still) => still.copy.id === copy.id))
              this.emitStructuredClientRecoveryEvent({
                event: 'ok-pool-held-page-copy-left-behind-removed',
                ...this.recoveryTelemetryBase(copy.documentPath),
                copyId: copy.id,
                retries: retries + 1,
                waitedMs: Date.now() - leftAt,
              });
        }
        copies.unlock?.();
        copies.unlock = null;
      });
  }

  private async dropHeldPageCopies(
    copies: HeldPageCopies,
    list: readonly RecoveredEdit[],
    keep: readonly RecoveredEdit[],
  ): Promise<readonly UnremovedCopy[]> {
    const dropping = [...copies.stale.map(({ copy }) => copy), ...list].filter(
      (copy) => !keep.some((kept) => kept.id === copy.id),
    );
    copies.stale = [];
    await Promise.all(
      dropping.map((copy) =>
        removeRecoveredEdit(this.recoveryScope(), copy.id).catch((error: unknown) => {
          const errorName = error instanceof Error ? error.name : typeof error;
          copies.stale = [...copies.stale, { copy, errorName }];
          console.warn('[Recovery] dropping a superseded copy of a new page failed', {
            documentPath: copy.documentPath,
            copyId: copy.id,
            errorName,
          });
        }),
      ),
    );
    return copies.stale;
  }

  private isAwaitingOrMovedPage(documentPath: string): boolean {
    return this.pagesAwaitingCreate.has(documentPath) || this.pagesMovedAway.has(documentPath);
  }

  private entriesOutsideCreateHolds(): [string, PoolEntry][] {
    return Array.from(this.entries.entries()).filter(
      ([documentPath]) => !this.isAwaitingOrMovedPage(documentPath),
    );
  }

  private closeMovedPagesNoLongerShown(): void {
    for (const documentPath of this.pagesMovedAway.keys())
      if (!this.isShownInEditor(documentPath)) this.close(documentPath, false);
  }

  isRenamePending(documentPath: string): boolean {
    return this.pendingRenames.has(documentPath);
  }

  peek(documentPath: string): PoolEntry | null {
    return this.entries.get(documentPath) ?? null;
  }

  flushOnHide(): void {
    const whileShown = getBrainScopeSignal();
    for (const held of this.pagesAwaitingCreate.values())
      void this.keepHoldTextOrReport(held.copies, whileShown);
    if (this.mismatchInFlight !== null) return;
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active') continue;
      if (entry.provider.unsyncedChanges > 0) {
        if (entry.provider.isAttached) entry.provider.forceSync();
        void entry.persistence?.flushFullState().catch((err: unknown) => {
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-pool-flush-on-hide-failed',
            ...this.recoveryTelemetryBase(entry.documentPath),
            errorName: err instanceof Error ? err.name : 'non-error-throw',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }

  resyncOnVisible(): void {
    this.resyncAll();
  }

  resyncAll(): void {
    if (this.mismatchInFlight !== null) return;
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active') continue;
      if (entry.syncState !== 'synced' || !entry.provider.isAttached) continue;
      entry.provider.forceSync();
    }
  }

  setOnPrincipalMismatch(callback: (() => void) | null): void {
    this.onPrincipalMismatch = callback;
  }

  setOnClientOutdated(callback: (() => void) | null): void {
    this.onClientOutdated = callback;
  }

  resumeAccountSession(): void {
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active' || !this.accountMismatchProviders.delete(entry.provider))
        continue;
      this.session.attach(entry.provider);
    }
  }

  private hasPendingDeviceSaveEdits(entry: PoolEntry, doc = entry.provider.document): boolean {
    if (this.readOnlyDocument !== undefined) return false;
    if (
      doc.store.pendingStructs !== null ||
      doc.store.pendingDs !== null ||
      hasUnacknowledgedDiskEdits(entry, doc)
    )
      return true;

    const { serverHeldClocks, lastDiskAckedSV } = entry;
    if (serverHeldClocks === undefined && entry.hasSynced) return this.hasPendingEdits(entry, doc);
    if (
      !entry.hasSynced &&
      (serverHeldClocks === undefined || entry.localLoadedSnapshot) &&
      this.hasLocalEditsBeforeFirstSync(entry, doc)
    )
      return true;

    return (
      hasUnsentDocumentContent(
        doc,
        serverHeldClocks ?? new Map(),
        entry.deletionReceipts?.roots ?? new Set(),
      ) ||
      (lastDiskAckedSV !== null &&
        Y.decodeUpdate(computeUnsyncedUpdate(doc, lastDiskAckedSV)).structs.length > 0)
    );
  }

  private pendingNavigationReplay(entry: ActivePoolEntry): DeviceReplayPending {
    const ready = () =>
      this._entries.get(entry.documentPath) === entry &&
      this.localEditsReachedServer(entry) &&
      !this.providersReplaying.has(entry.provider);
    let previouslyReady = ready();
    return new DeviceReplayPending((recheck) => {
      const check = () => {
        const nowReady = ready();
        const acknowledged = nowReady && !previouslyReady;
        previouslyReady = nowReady;
        if (acknowledged) recheck();
      };
      const stopWork = this.addUnsyncedWorkListener(check);
      const stopCommit = this.addCommitListener((name) => {
        if (name === entry.documentPath) check();
      });
      queueMicrotask(check);
      return () => {
        stopWork();
        stopCommit();
      };
    });
  }

  private assertNoLiveNavigationReplay(entry: ActivePoolEntry): void {
    if (
      this.replaysThatCanChangeDocument.has(entry.provider) ||
      this.bufferedUpdates.has(entry.documentPath) ||
      (entry.replayAwaitingReceipt && !this.serverCommittedDocumentContent(entry))
    ) {
      entry.retryReplayLookup?.();
      throw this.pendingNavigationReplay(entry);
    }
  }

  private hasPendingNavigationEdits(
    entry: ActivePoolEntry,
    hold: HeldPageCopies | undefined,
  ): boolean {
    if (hold === undefined && this.isSavedLocalPageWithoutCopy(entry)) return false;
    return this.hasPendingDeviceSaveEdits(entry);
  }

  private async waitForLocalCopy(
    entry: ActivePoolEntry,
    hold: HeldPageCopies | undefined,
  ): Promise<void> {
    if (
      entry.persistence === null &&
      entry.hasSynced &&
      entry.persistenceAttachTask !== undefined &&
      this.hasPendingNavigationEdits(entry, hold)
    )
      await entry.persistenceAttachTask;
  }

  private async waitForReplayLookups(entries: readonly ActivePoolEntry[]): Promise<void> {
    const inFlight = () => entries.find((entry) => entry.replayLookup !== undefined)?.replayLookup;
    for (let lookup = inFlight(); lookup !== undefined; lookup = inFlight())
      await Promise.allSettled([lookup]);
  }

  private async checkDeviceNavigationReplay(
    entry: ActivePoolEntry,
    homeDeparture?: AbortSignal,
  ): Promise<'open' | 'closed'> {
    const doc = entry.provider.document;
    await this.waitForReplayLookups([entry]);
    this.assertNoLiveNavigationReplay(entry);
    const retryBeforeRead = entry.retryReplayLookup;
    const row = await readReplayOutboxEntry({
      branch: UNKNOWN_BRANCH_SENTINEL,
      documentPath: entry.documentPath,
      storageScope: this.storage?.scope,
    });
    await this.waitForReplayLookups([entry]);
    homeDeparture?.throwIfAborted();
    const current = this._entries.get(entry.documentPath);
    if (this.mismatchInFlight !== null) throw new Error('Page changed during navigation save');
    if (
      homeDeparture !== undefined &&
      current === undefined &&
      !this.disposed &&
      row === null &&
      (entry.closedSaved || !this.hasPendingDeviceSaveEdits(entry, doc))
    ) {
      this.assertNoLiveNavigationReplay(entry);
      return 'closed';
    }
    if (current !== entry || entry.kind !== 'active')
      throw new Error('Page changed during navigation save');
    if (
      row !== null ||
      (homeDeparture !== undefined &&
        entry.retryReplayLookup !== undefined &&
        entry.retryReplayLookup !== retryBeforeRead)
    ) {
      entry.retryReplayLookup?.();
      throw this.pendingNavigationReplay(entry);
    }
    if (entry.retryReplayLookup !== undefined) {
      delete entry.retryReplayLookup;
      this.runHeldWritesIfLocalEditsReachedServer(entry);
    }
    this.assertNoLiveNavigationReplay(entry);
    return 'open';
  }

  async prepareForNavigation(homeDeparture?: AbortSignal): Promise<void> {
    if (this.mismatchInFlight !== null) await this.mismatchInFlight;
    const scope = this.storage?.scope;
    const device = scope?.per === 'brain' && scope.brain?.host === 'device';
    homeDeparture?.throwIfAborted();
    const checkedDeviceEntries = new Map<ActivePoolEntry, HeldPageCopies | undefined>();
    const leftWithoutLocalSave = new Set<ActivePoolEntry>();
    const newPageStates = new Map<ActivePoolEntry, Uint8Array>();
    const saveHeldPage = (entry: ActivePoolEntry, copies: HeldPageCopies) =>
      this.navigationSaveSteps.track('held-page-write', this.keepHeldPageText(entry, copies));
    const savePage = async (entry: PoolEntry): Promise<void> => {
      if (entry.kind !== 'active' || this.pagesMovedAway.has(entry.documentPath)) return;
      if (device) {
        const replay = this.checkDeviceNavigationReplay(entry, homeDeparture);
        const held = this.pagesAwaitingCreate.get(entry.documentPath);
        checkedDeviceEntries.set(entry, held?.copies);
        if (entry.openedAwaitingCreate)
          newPageStates.set(entry, Y.encodeStateAsUpdate(entry.provider.document));
        if (homeDeparture === undefined && held !== undefined) {
          await Promise.all([saveHeldPage(entry, held.copies), replay]);
          return;
        }
        if ((await replay) === 'closed') return;
      }
      const held = this.pagesAwaitingCreate.get(entry.documentPath);
      if (held !== undefined) {
        await saveHeldPage(entry, held.copies);
        return;
      }
      const originalHold = checkedDeviceEntries.get(entry);
      if (device && homeDeparture !== undefined) await this.waitForLocalCopy(entry, originalHold);
      const persistence = entry.persistence;
      const pageDoc = entry.provider.document;
      if (persistence === null) {
        const saving = this.copiesOfPagesBeingSaved.get(entry.documentPath);
        if (saving !== undefined && resumeAfterCreate(entry, saving) !== undefined) {
          checkedDeviceEntries.set(entry, saving);
          await saveHeldPage(entry, saving);
          return;
        }
        if (this.hasPendingNavigationEdits(entry, originalHold)) {
          throw new Error('Pending edits do not have local persistence');
        }
        if (!device) leftWithoutLocalSave.add(entry);
        return;
      }
      if (
        (await this.navigationSaveSteps.track('page-load', localCopyLoadFailed(persistence))) &&
        !this.hasPendingDeviceSaveEdits(entry, pageDoc)
      ) {
        leftWithoutLocalSave.add(entry);
        return;
      }
      try {
        await this.navigationSaveSteps.track('page-write', persistence.flushFullState());
      } catch (error) {
        if (
          error instanceof ClientPersistenceClosedByBrowserError &&
          this.serverHoldsDocumentContent(entry, pageDoc) &&
          !this.hasPendingDeviceSaveEdits(entry, pageDoc)
        ) {
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-pool-navigation-local-save-skipped',
            ...this.recoveryTelemetryBase(entry.documentPath),
            proof: entry.serverHeldClocks === undefined ? 'acknowledged' : 'received',
            errorName: error.name,
            errorMessage: error.message,
          });
          leftWithoutLocalSave.add(entry);
          return;
        }
        if (!(error instanceof ClientPersistenceLineageMismatchError)) throw error;
        this.reportCopyOfOtherLineage(entry.documentPath, 'navigation', error);
        if (this.hasPendingEdits(entry, pageDoc))
          await preserveDocument(
            'navigation',
            this.recoveryScope(),
            entry.documentPath,
            entry.persistenceBranch,
            entry.editorKind,
            pageDoc,
            undefined,
            true,
            'document-changed',
          );
      }
    };
    const saves = Array.from(this._entries.values(), savePage);
    for (const draft of this.unkeptNamedDrafts.values()) saves.push(draft.keep());
    let recoveryFailure: UnkeptEditsError | undefined;
    if (this.unkeptNamedDrafts.size > 0 && currentRecoveryFailure()?.keepAgain) {
      saves.push(
        keepUnkeptEdits(getBrainScopeSignal()).catch((error: unknown) => {
          if (!(error instanceof UnkeptEditsError)) throw error;
          recoveryFailure = error;
        }),
      );
    }
    const markLeftWithoutLocalSave = () => {
      if (this.unkeptNamedDrafts.size > 0)
        throw new UnkeptEditsError('New file draft not kept on this device');
      if (recoveryFailure && currentRecoveryFailure()) throw recoveryFailure;
      for (const entry of leftWithoutLocalSave) this.departuresWithoutLocalSave.add(entry);
    };
    if (!device) {
      await Promise.all(saves);
      markLeftWithoutLocalSave();
      return;
    }
    let replay: DeviceReplayPending | undefined;
    await Promise.all(
      saves.map((save) =>
        save.catch((error: unknown) => {
          if (!(error instanceof DeviceReplayPending)) throw error;
          replay ??= error;
        }),
      ),
    );
    if (replay !== undefined) throw replay;
    const waitedWrites = new Map<HeldPageCopies, Promise<void>>();
    const settle = async () => {
      for (;;) {
        await this.waitForReplayLookups([...checkedDeviceEntries.keys()]);
        const pending: Promise<void>[] = [];
        for (const [entry, beforeSave] of newPageStates) {
          const path = entry.documentPath;
          if (
            entry.kind !== 'active' ||
            this._entries.get(path) !== entry ||
            this.pagesMovedAway.has(path)
          )
            continue;
          const hold = checkedDeviceEntries.get(entry);
          if (
            hold !== undefined &&
            (this.pagesAwaitingCreate.get(path)?.copies === hold ||
              ((homeDeparture === undefined || resumeAfterCreate(entry, hold) !== undefined) &&
                this.copiesOfPagesBeingSaved.get(path) === hold))
          ) {
            if (!hold.queued && waitedWrites.get(hold) === hold.writing) continue;
            if (equalFlat(beforeSave, Y.encodeStateAsUpdate(entry.provider.document))) continue;
            waitedWrites.set(hold, hold.writing);
            pending.push(this.navigationSaveSteps.track('held-page-update', hold.writing));
          } else if (this.hasPendingDeviceSaveEdits(entry)) {
            if (
              hold === undefined &&
              equalFlat(beforeSave, Y.encodeStateAsUpdate(entry.provider.document))
            )
              continue;
            pending.push(savePage(entry));
          }
        }
        if (pending.length === 0) return;
        await Promise.all(pending);
      }
    };
    await settle();
    const check = () => {
      homeDeparture?.throwIfAborted();
      if (this.disposed || this.mismatchInFlight !== null)
        throw new Error('Page changed during navigation save');
      for (const entry of this._entries.values()) {
        if (entry.kind !== 'active' || this.pagesMovedAway.has(entry.documentPath)) continue;
        if (!checkedDeviceEntries.has(entry))
          throw new Error('Page changed during navigation save');
        this.assertNoLiveNavigationReplay(entry);
        if (homeDeparture !== undefined && entry.retryReplayLookup !== undefined) {
          entry.retryReplayLookup();
          throw this.pendingNavigationReplay(entry);
        }
        const hold = checkedDeviceEntries.get(entry);
        if (!this.hasPendingNavigationEdits(entry, hold)) continue;
        if (hold !== undefined && !this.pagesAwaitingCreate.has(entry.documentPath)) {
          if (
            (homeDeparture !== undefined && resumeAfterCreate(entry, hold) === undefined) ||
            this.copiesOfPagesBeingSaved.get(entry.documentPath) !== hold
          )
            throw new Error('Page changed during navigation save');
          const current = Y.encodeStateAsUpdate(entry.provider.document);
          if (
            !hold.kept.some(
              (copy) => copy.heldState !== undefined && equalFlat(copy.heldState, current),
            )
          )
            throw new Error('Page changed during navigation save');
        } else if (entry.persistence === null && !this.pagesAwaitingCreate.has(entry.documentPath))
          throw new Error('Pending edits do not have local persistence');
      }
    };
    check();
    if (homeDeparture === undefined) markLeftWithoutLocalSave();
    else {
      checkBeforeDeviceHome(homeDeparture, settle, () => {
        check();
        markLeftWithoutLocalSave();
        this.homeDepartures.add(homeDeparture);
        homeDeparture.addEventListener('abort', () => this.homeDepartures.delete(homeDeparture), {
          once: true,
        });
      });
    }
  }

  async keepRefusedEdits(): Promise<void> {
    if (this.mismatchInFlight !== null) await this.mismatchInFlight;
    const unsent = Array.from(this._entries.values()).filter(
      (entry): entry is ActivePoolEntry =>
        entry.kind === 'active' &&
        !this.pagesMovedAway.has(entry.documentPath) &&
        this.hasPendingEdits(entry),
    );
    const refused = unsent.filter((entry) => !this.pagesAwaitingCreate.has(entry.documentPath));
    const refusedNames = new Set(unsent.map((entry) => entry.documentPath));
    await Promise.all([
      ...unsent.flatMap((entry) => {
        const held = this.pagesAwaitingCreate.get(entry.documentPath);
        return held === undefined ? [] : [this.keepHeldPageText(entry, held.copies)];
      }),
      ...refused.map((entry) =>
        this.closeAndClearPersistence(entry.documentPath, true, 'edit-refused'),
      ),
      ...Array.from(this.clearFailures)
        .filter(
          ([documentPath]) => !refusedNames.has(documentPath) && !this._entries.has(documentPath),
        )
        .map(([documentPath, movedLineage]) =>
          this.runCloseAndClearPersistence(documentPath, { reason: 'edit-refused', movedLineage }),
        ),
    ]);
  }

  private reportCopyOfOtherLineage(
    documentPath: string,
    via: 'navigation' | 'teardown' | 'backfill',
    error: ClientPersistenceLineageMismatchError,
  ): void {
    this.emitStructuredClientRecoveryEvent({
      event: 'ok-doc-lineage-mismatch',
      ...this.recoveryTelemetryBase(documentPath),
      via,
      staleEpoch: error.storedEpoch,
      liveEpoch: error.liveEpoch,
    });
  }

  hasAnyUnsyncedWork(): boolean {
    return (
      this.documentPathsWaitingToBeSent().length > 0 ||
      this.documentPathsAwaitingAcknowledgement().length > 0
    );
  }

  private documentPathsWaitingToBeSent(): string[] {
    const waiting = this.pendingDocumentSync?.waitingPaths() ?? [];
    if (!this.hiddenPagesStayConnected) return waiting;
    return waiting.filter((documentPath) => {
      const entry = this._entries.get(documentPath);
      return entry?.kind !== 'active' || !entry.hasSynced || this.hasUncommittedEdits(entry);
    });
  }

  private documentPathsAwaitingAcknowledgement(): string[] {
    const documentPaths = new Set(this.pagesAwaitingCreate.keys());
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active') continue;
      if (!this.hiddenPagesStayConnected && !entry.provider.isAttached) continue;
      if (this.hasUncommittedEdits(entry)) documentPaths.add(entry.documentPath);
    }
    return [...documentPaths];
  }

  unsavedWorkReport(): UnsavedWorkReport {
    const sources: UnsavedWorkSourceKind[] = [];
    const documentPaths = new Set<string>();
    if (this.unkeptNamedDrafts.size > 0) sources.push('unkept-draft');
    for (const draft of this.unkeptNamedDrafts.values()) documentPaths.add(draft.documentPath);
    const awaiting = this.documentPathsAwaitingAcknowledgement();
    if (awaiting.length > 0) sources.push('unacknowledged');
    for (const documentPath of awaiting) documentPaths.add(documentPath);
    const unreadable = this.pendingDocumentSync?.unreadablePaths() ?? [];
    const pending = this.documentPathsWaitingToBeSent().filter(
      (documentPath) => !unreadable.includes(documentPath),
    );
    if (pending.length > 0) sources.push('pending-sync');
    for (const documentPath of pending) documentPaths.add(documentPath);
    if (unreadable.length > 0) sources.push('unreadable-record');
    for (const documentPath of unreadable) documentPaths.add(documentPath);
    const buffered = [...this.bufferedUpdates]
      .filter(([, update]) => !update.durable)
      .map(([documentPath]) => documentPath);
    if (buffered.length > 0) sources.push('buffered-replay');
    for (const documentPath of buffered) documentPaths.add(documentPath);
    if (this.providersReplaying.size > 0) sources.push('replay-in-flight');
    return { sources, documentPaths: [...documentPaths].sort() };
  }

  resyncUnsavedWork(): void {
    if (this.mismatchInFlight !== null) return;
    for (const draft of this.unkeptNamedDrafts.values()) void draft.keep();
    for (const entry of this._entries.values()) {
      if (entry.kind !== 'active' || entry.provider.unsyncedChanges === 0) continue;
      if (entry.provider.isAttached) entry.provider.forceSync();
    }
    this.pendingDocumentSync?.wake();
  }

  documentPathsWithPendingEdits(): string[] {
    const names = new Set(this.pendingDocumentSync?.pendingPaths() ?? []);
    for (const [documentPath, buffered] of this.bufferedUpdates) {
      if (!buffered.durable) names.add(documentPath);
    }
    return [...names].sort();
  }

  private activeEntryOf(provider: HocuspocusProvider): ActivePoolEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.kind === 'active' && entry.provider === provider) return entry;
    }
    return undefined;
  }

  private localEditsReachedServer(entry: ActivePoolEntry): boolean {
    return (
      entry.retryReplayLookup === undefined &&
      !this.replaysThatCanChangeDocument.has(entry.provider) &&
      this.serverCommittedDocumentContent(entry)
    );
  }

  serverLacksSourceText(provider: HocuspocusProvider): boolean {
    const held = this.activeEntryOf(provider)?.serverHeldClocks;
    return held !== undefined && sourceBodyHasTextBeyond(provider.document, held);
  }

  localEditsAwaitServer(provider: HocuspocusProvider): boolean {
    const entry = this.activeEntryOf(provider);
    return entry !== undefined && provider.synced && !this.localEditsReachedServer(entry);
  }

  holdWriteUntilServerHoldsLocalEdits(
    provider: HocuspocusProvider,
    owner: object,
    handlers: HeldWriteHandlers,
  ): void {
    const entry = this.activeEntryOf(provider);
    if (entry === undefined) return;
    const earlier = this.writesAwaitingServer.get(provider)?.get(owner);
    if (earlier === undefined)
      this.emitStructuredClientBreadcrumb({
        event: 'ok-pool-held-write',
        documentPath: entry.documentPath,
        outcome: 'held',
      });
    this.keepHeldWrite(provider, owner, { handlers, heldAt: earlier?.heldAt ?? Date.now() });
    if (this.localEditsReachedServer(entry))
      this.endHeldWrite(provider, owner, { outcome: 'dispatched' });
  }

  releaseHeldWrite(provider: HocuspocusProvider, owner: object): void {
    this.endHeldWrite(provider, owner, { outcome: 'released' });
  }

  private keepHeldWrite(provider: HocuspocusProvider, owner: object, held: HeldWrite): void {
    const writes = this.writesAwaitingServer.get(provider) ?? new Map<object, HeldWrite>();
    writes.set(owner, held);
    this.writesAwaitingServer.set(provider, writes);
  }

  private endHeldWrites(provider: HocuspocusProvider, end: HeldWriteEnd): void {
    for (const owner of Array.from(this.writesAwaitingServer.get(provider)?.keys() ?? []))
      this.endHeldWrite(provider, owner, end);
  }

  private endHeldWrite(provider: HocuspocusProvider, owner: object, end: HeldWriteEnd): void {
    const writes = this.writesAwaitingServer.get(provider);
    const ended = writes?.get(owner);
    if (writes === undefined || ended === undefined) return;
    writes.delete(owner);
    if (writes.size === 0) this.writesAwaitingServer.delete(provider);
    switch (end.outcome) {
      case 'dispatched':
        if (this.attemptHeldWrite(provider, ended) === 'still-held') {
          this.keepHeldWrite(provider, owner, ended);
          return;
        }
        break;
      case 'page-closed':
        ended.handlers.pageClosed();
        break;
      case 'page-recycled':
        if (!this.writesAwaitingServer.get(end.replacement)?.has(owner))
          this.keepHeldWrite(end.replacement, owner, ended);
        break;
      case 'released':
        break;
      default:
        assertNeverHeldWriteEnd(end);
    }
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-held-write',
      documentPath: provider.configuration.name ?? '',
      outcome: end.outcome,
      waitedMs: Date.now() - ended.heldAt,
    });
  }

  private attemptHeldWrite(provider: HocuspocusProvider, held: HeldWrite): HeldWriteAttempt {
    try {
      return held.handlers.write(provider);
    } catch (err) {
      this.emitStructuredClientRecoveryEvent({
        event: 'ok-pool-held-write-threw',
        documentPath: provider.configuration.name ?? '',
        error: err instanceof Error ? err.message : String(err),
      });
      return 'taken';
    }
  }

  private runHeldWritesIfLocalEditsReachedServer(entry: ActivePoolEntry): void {
    if (entry.replayAwaitingReceipt && this.serverCommittedDocumentContent(entry))
      delete entry.replayAwaitingReceipt;
    if (this.writesAwaitingServer.has(entry.provider) && this.localEditsReachedServer(entry))
      this.endHeldWrites(entry.provider, { outcome: 'dispatched' });
  }

  documentPathsUncommitted(): string[] {
    const names = new Set([
      ...this.documentPathsWaitingToBeSent(),
      ...this.documentPathsUncommittedHere(),
    ]);
    for (const documentPath of this.pagesAwaitingCreate.keys()) names.delete(documentPath);
    for (const documentPath of this.pagesMovedAway.keys()) names.delete(documentPath);
    return [...names].sort();
  }

  documentPathsOnlyUnreadable(): string[] {
    const uncommittedHere = new Set(this.documentPathsUncommittedHere());
    return (this.pendingDocumentSync?.unreadablePaths() ?? [])
      .filter((documentPath) => !uncommittedHere.has(documentPath))
      .sort();
  }

  private documentPathsUncommittedHere(): string[] {
    return [...this.documentPathsAwaitingAcknowledgement(), ...this.bufferedUpdates.keys()];
  }

  uncommittedDiagnostics(documentPaths: readonly string[]): UncommittedDocDiagnostic[] {
    return documentPaths.map((documentPath) => {
      const entry = this._entries.get(documentPath);
      const active = entry?.kind === 'active' ? entry : undefined;
      return {
        documentPath,
        pending: this.pendingDocumentSync?.diagnostic(documentPath) ?? null,
        open: active !== undefined,
        attached: active?.provider.isAttached ?? false,
        unsyncedChanges: active?.provider.unsyncedChanges ?? 0,
        uncommittedEdits: active !== undefined && this.hasUncommittedEdits(active),
        buffered: this.bufferedUpdates.has(documentPath),
      };
    });
  }

  documentPathsToOpenForSaving(): string[] {
    return this.documentPathsWithPendingEdits().filter(
      (documentPath) => !this.isShownInEditor(documentPath),
    );
  }

  hasUnsavedWork(): boolean {
    return this.unkeptNamedDrafts.size > 0 || this.hasAnyUnsyncedWork() || this.hasPendingReplay();
  }

  hasPendingReplay(): boolean {
    if (this.providersReplaying.size > 0) return true;
    for (const buffered of this.bufferedUpdates.values()) {
      if (!buffered.durable) return true;
    }
    return false;
  }

  openPaths(): string[] {
    const documentPaths: string[] = [];
    for (const [documentPath, entry] of this._entries) {
      if (entry.kind === 'active') documentPaths.push(documentPath);
    }
    return documentPaths;
  }

  documentPathsToOpenForReplay(): string[] {
    const documentPaths: string[] = [];
    for (const [documentPath, buffered] of this.bufferedUpdates) {
      if (!buffered.durable && !this.entries.has(documentPath)) documentPaths.push(documentPath);
    }
    return documentPaths;
  }

  addUnsyncedWorkListener(cb: () => void): () => void {
    this.unsyncedWorkListeners.add(cb);
    return () => {
      this.unsyncedWorkListeners.delete(cb);
    };
  }

  addCommitListener(cb: (documentPath: string) => void): () => void {
    this.commitListeners.add(cb);
    return () => {
      this.commitListeners.delete(cb);
    };
  }

  private emitCommitted(documentPath: string): void {
    for (const cb of this.commitListeners) {
      try {
        cb(documentPath);
      } catch (err) {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-pool-commit-listener-threw',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private emitUnsyncedWork(): void {
    for (const cb of this.unsyncedWorkListeners) {
      try {
        cb();
      } catch (err) {
        this.emitStructuredClientRecoveryEvent({
          event: 'ok-pool-unsynced-work-listener-threw',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  addDisposeListener(cb: () => void): void {
    this.disposeListeners.add(cb);
  }

  recycle(documentPath: string): void {
    const entry = this.entries.get(documentPath);
    this.recycleDisconnectedEntry(documentPath);
    if (entry?.kind === 'active' && !entry.provider.synced && !this.pendingClears.has(documentPath))
      this.reconnectKeptEntry(entry);
  }

  private reconnectKeptEntry(entry: ActivePoolEntry): void {
    delete entry.collaborationError;
    this.session.detach(entry.provider);
    forgetSyncFailure(entry.documentPath, entry.provider);
    this.session.attach(entry.provider);
    this.notify();
  }

  dispose(): void {
    this.disposed = true;
    for (const cb of this.disposeListeners) cb();
    this.disposeListeners.clear();
    this.restartRecoveryStartListeners.clear();
    this.stopWatchingDrafts();
    this.unregisterRecoveryBrain();
    this.unsubscribePageList();
    this.lineageChangeGenerations.clear();
    for (const documentPath of this.pagesAwaitingCreate.keys()) notePageCreateSettled(documentPath);
    const beingSaved = new Map(this.copiesOfPagesBeingSaved);
    this.copiesOfPagesBeingSaved.clear();
    const holds = new Map(this.pagesAwaitingCreate);
    for (const held of holds.values()) held.copies.released = heldPageResume(held) ?? null;
    this.pagesAwaitingCreate.clear();
    const movedAway = new Set(this.pagesMovedAway.keys());
    for (const { stopSharing } of this.pagesMovedAway.values()) stopSharing();
    this.pagesMovedAway.clear();
    this.tabsClosedWhileHeld.clear();
    this.pendingDocumentSync?.dispose();
    this.unregisterPendingSyncLifecycle?.();
    const leftForHome = [...this.homeDepartures].some((departure) =>
      hasReachedDeviceHome(departure),
    );
    for (const entry of this._entries.values()) {
      const held = holds.get(entry.documentPath);
      const saving = beingSaved.get(entry.documentPath);
      this.destroyEntry(
        entry,
        !movedAway.has(entry.documentPath),
        held !== undefined
          ? { copies: held.copies, resume: heldPageResume(held) }
          : saving !== undefined
            ? {
                copies: saving,
                resume: resumableHeldPages(saving.kept).has(saving.lock)
                  ? resumeAfterCreate(entry, saving)
                  : undefined,
              }
            : undefined,
        leftForHome,
      );
    }
    for (const [documentPath, held] of holds)
      if (!this._entries.has(documentPath))
        this.endHeldPageCopies(held.copies, held.copies.kept, getBrainScopeSignal());
    for (const [documentPath, copies] of beingSaved)
      if (!this._entries.has(documentPath)) this.releaseHeldPageCopies(copies);
    this._entries.clear();
    this.pagesCreatedFromHold.length = 0;
    this.lruOrder = [];
    this.activePath = null;
    this.visiblePaths.clear();
    this.onChange = null;
    this.bufferedUpdates.clear();
    this.pendingClears.clear();
    this.clearFailures.clear();
    this.handledStaleClaims.clear();
    this.docLineages.clear();
    this.diskAckedSVs.clear();
    this.onPrincipalMismatch = null;
    this.onClientOutdated = null;
    this.accountMismatchProviders.clear();
    this.outdatedClientProviders.clear();
    this.mismatchInFlight = null;
    this.onRenameRedirect = null;
    this.onDocDeleted = null;
    this.evictListeners.clear();
    this.serverRestartRecoveryState = IDLE_SERVER_RESTART_RECOVERY;
    this.cachedServerInstanceId = null;
    this.pendingServerInstanceKnown = null;
    this.tabIdentity = null;
    this.recoveryMismatchStaleClaim = undefined;
    this.unsyncedWorkListeners.clear();
    this.commitListeners.clear();
    this.onDraftChange = null;
  }

  private evictLru(): boolean {
    const candidates = this.lruOrder.toSorted(
      (a, b) => Number(isOpenDoc(a)) - Number(isOpenDoc(b)),
    );
    for (const documentPath of candidates) {
      const entry = this._entries.get(documentPath);
      if (
        entry?.kind === 'active' &&
        (this.pagesAwaitingCreate.has(documentPath) ||
          this.offlineCachePath === documentPath ||
          isPageHeld(documentPath) ||
          (entry.persistence === null && this.hasPendingEdits(entry)) ||
          (this.pendingDocumentSync !== null &&
            (this.hasUncommittedEdits(entry) || this.pendingDocumentSync.isDraining(documentPath))))
      )
        continue;
      if (!this.isProtected(documentPath)) {
        mark('ok/pool/evict-lru', { documentPath });
        this.close(documentPath);
        return true;
      }
    }
    return false;
  }

  private destroyEntry(
    entry: PoolEntry,
    preserve = true,
    held:
      | { readonly copies: HeldPageCopies; readonly resume: HeldPageResume | undefined }
      | undefined = undefined,
    leftForHome = false,
  ): void {
    const heldCopies = held?.copies;
    if (entry.kind === 'tearing-down') return;

    this.endHeldWrites(entry.provider, { outcome: 'page-closed' });

    this.accountMismatchProviders.delete(entry.provider);
    this.outdatedClientProviders.delete(entry.provider);
    this.managedProviders.delete(entry.provider);
    const persistence = entry.persistence;
    const pageDoc = entry.provider.document;
    const serverHeld =
      this.serverHoldsDocumentContent(entry) && globalThis.crypto?.subtle !== undefined;
    const serverCopy =
      preserve &&
      persistence !== null &&
      entry.hasSynced &&
      (entry.serverCopyStored !== true || serverHeld)
        ? {
            persistence,
            update: Y.encodeStateAsUpdate(entry.provider.document),
            serverContentHash: serverHeld
              ? documentContentHash(entry.provider.document)
              : entry.serverContentHash,
            confirmedServerState: this.confirmedServerStateOf(entry) ?? undefined,
          }
        : null;
    const pendingRecycleTimer = entry.pendingRecycleTimer;
    const documentPath = entry.documentPath;
    const whileShown = getBrainScopeSignal();
    clearDocRefusedForStorage(documentPath);
    dismissDocumentSaveNotice(documentPath);

    const leftWithoutLocalSave = held === undefined && this.departuresWithoutLocalSave.has(entry);
    const savedPage =
      preserve &&
      held === undefined &&
      !leftWithoutLocalSave &&
      this.isSavedLocalPageWithoutCopy(entry)
        ? Y.snapshot(pageDoc)
        : null;
    delete entry.serverDrivenCloseBackoffStartedAt;
    const pendingAtTeardown = this.hasPendingEdits(entry);
    const torn = entry as unknown as TearingDownPoolEntry;
    torn.kind = 'tearing-down';
    torn.persistence = null;
    torn.pendingRecycleTimer = null;
    torn.serverDrivenCloseReauthInFlight = false;
    torn.serverDrivenCloseReauthAttempts = 0;

    if (pendingRecycleTimer) clearTimeout(pendingRecycleTimer);

    retireSyncPromise(documentPath, torn.provider);
    forgetLocalCopy(documentPath, torn.provider);
    this.fireEvict(documentPath);

    const finish = () => {
      if (persistence !== null) {
        void persistence
          .destroy()
          .catch((err: unknown) =>
            console.warn(`[ProviderPool] persistence destroy failed for ${documentPath}:`, err),
          );
      }
      try {
        destroyCollaborationProvider(torn.provider);
      } catch (err) {
        console.warn(`[ProviderPool] Provider destroy failed for ${documentPath}:`, err);
      }
    };
    const branch = torn.persistenceBranch;
    const editorKind = torn.editorKind;
    const keepAsRecoveredEdit = (reason?: RecoveredEditReason) =>
      preserveDocument(
        'teardown',
        this.recoveryScope(),
        documentPath,
        branch,
        editorKind,
        pageDoc,
        undefined,
        held?.resume === undefined,
        reason,
        undefined,
        undefined,
        held?.resume === undefined ? undefined : { by: held.copies.lock, resume: held.resume },
      );
    const keepsEdits =
      preserve &&
      (savedPage !== null
        ? !Y.equalSnapshots(savedPage, Y.snapshot(pageDoc))
        : leftWithoutLocalSave ||
            (leftForHome && persistence === null && held === undefined && torn.hasSynced)
          ? this.hasPendingDeviceSaveEdits(torn, pageDoc)
          : pendingAtTeardown || this.hasPendingEdits(torn, pageDoc));
    if (savedPage !== null && !keepsEdits) torn.closedSaved = true;
    const keepInLocalCopy = (local: ClientPersistenceProvider): Promise<readonly RecoveredEdit[]> =>
      local.flushFullState().then(
        () => [],
        (error: unknown) => {
          if (!(error instanceof ClientPersistenceLineageMismatchError)) throw error;
          this.reportCopyOfOtherLineage(documentPath, 'teardown', error);
          return keepAsRecoveredEdit('document-changed');
        },
      );
    const keepAsRecoveredEditOrRefuse = (): Promise<readonly RecoveredEdit[]> =>
      keepAsRecoveredEdit().then((kept) => {
        if (kept.length === 0 && this.hasPendingDeviceSaveEdits(torn, pageDoc))
          throw new Error(
            'Pending edits were kept neither in the local copy nor as a recovered edit',
          );
        return kept;
      });
    const keepBeforeClosing = (): Promise<readonly RecoveredEdit[]> =>
      leftWithoutLocalSave
        ? persistence === null
          ? keepAsRecoveredEditOrRefuse()
          : keepInLocalCopy(persistence).catch(keepAsRecoveredEditOrRefuse)
        : persistence === null
          ? keepAsRecoveredEdit(
              heldCopies === undefined
                ? undefined
                : heldCopies.answered
                  ? 'created-page-not-saved'
                  : 'page-not-created',
            )
          : keepInLocalCopy(persistence);
    let keeping = false;
    const keep = (): Promise<void> => {
      if (keeping) return Promise.resolve();
      keeping = true;
      const saved =
        held?.resume === undefined
          ? keepBeforeClosing()
          : held.copies.writing.then(keepBeforeClosing, keepBeforeClosing);
      return saved.then(
        (kept) => {
          keeping = false;
          finish();
          clearRecoveryFailure(documentPath, whileShown);
          clearRecoveryFailure(pageDoc, whileShown);
          if (heldCopies !== undefined) this.endHeldPageCopies(heldCopies, kept, whileShown);
        },
        (error: unknown) => {
          keeping = false;
          console.warn('[Recovery] teardown refused', error);
          showRecoveryFailure(pageDoc, whileShown, keep);
        },
      );
    };
    if (keepsEdits) noteEditsBeingKept(keep(), whileShown);
    if (serverCopy !== null) {
      void serverCopy.persistence
        .storeUpdate(
          serverCopy.update,
          serverCopy.serverContentHash,
          serverCopy.confirmedServerState,
        )
        .catch((err: unknown) => {
          if (err instanceof ClientPersistenceLineageMismatchError) {
            this.reportCopyOfOtherLineage(documentPath, 'teardown', err);
            return;
          }
          this.emitStructuredClientRecoveryEvent({
            event: 'ok-client-persistence-attach-failed',
            ...this.recoveryTelemetryBase(documentPath),
            phase: 'backfill',
            via: 'teardown',
            errorName: err instanceof Error ? err.name : 'non-error-throw',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        });
    }
    if (keepsEdits) return;
    if (heldCopies !== undefined) this.endHeldPageCopies(heldCopies, [], whileShown);
    finish();
    if (preserve) clearRecoveryFailure(documentPath, whileShown);
  }

  private recycleDisconnectedEntry(documentPath: string, preserve = true): void {
    const entry = this.entries.get(documentPath);
    if (entry?.kind !== 'active') return;
    if (
      preserve &&
      entry.persistence === null &&
      this.hasPendingEdits(entry) &&
      (entry.hasSynced || hasMaterializedLocalContent(entry.provider.document)) &&
      !this.bufferedUpdates.has(documentPath)
    )
      return;

    const wasActive = this.activePath === documentPath;
    mark('ok/pool/recycle-disconnected', { documentPath, wasActive });
    this.emitStructuredClientBreadcrumb({
      event: 'ok-pool-recycle-entry',
      documentPath,
      wasActive,
    });

    const heldForReplacement = wasActive
      ? this.writesAwaitingServer.get(entry.provider)
      : undefined;
    if (heldForReplacement !== undefined) this.writesAwaitingServer.delete(entry.provider);
    this.destroyEntry(entry, preserve);
    this._entries.delete(documentPath);
    this.lruOrder = this.lruOrder.filter((n) => n !== documentPath);

    if (wasActive) {
      const reopened = this.open(documentPath);
      if (reopened) this.setActive(documentPath);
      if (heldForReplacement !== undefined) {
        this.writesAwaitingServer.set(entry.provider, heldForReplacement);
        this.endHeldWrites(
          entry.provider,
          reopened?.kind === 'active'
            ? { outcome: 'page-recycled', replacement: reopened.provider }
            : { outcome: 'page-closed' },
        );
      }
      return;
    }

    this.notify();
  }
}
