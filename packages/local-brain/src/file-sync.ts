import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type BigIntStats, existsSync, type FSWatcher, lstatSync, watch } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import {
  agentFacingPause,
  DOCUMENT_OPEN_BYTE_LIMIT,
  type DocumentPath,
  foldCase,
  isReservedBrainStatePath,
  LINKABLE_ASSET_EXTENSIONS,
  RECONCILE_MERGE_OUTCOMES,
} from '@inkeep/openknowledge-core';
import {
  type HostNameRules,
  type LocalDiskNameHazard,
  localDiskNameHold,
} from '@inkeep/openknowledge-core/asset-naming';
import { GIT_INDEX_LOCK } from '@inkeep/openknowledge-core/git-repository';
import { fileRouteOfName, NAME_ONLY_SCOPE } from '@inkeep/openknowledge-core/route-admit';
import {
  ATOMIC_TEMP_PATH_RE,
  boundedErrnoCode,
  isAppleDoubleSidecarPath,
  statMtimeMs,
} from '@inkeep/openknowledge-core/server';
import {
  escapeNameForDisplay,
  spellNameByCodePoint,
} from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  birthsAgree,
  bornTogether,
  bufferedLinkCustody,
  CustodyStore,
  createLaneRouter,
  equalPublicationBytes,
  type FolderWatcherHandle,
  hiddenNameOf,
  hiddenPublicationNamesIn,
  type ManagedCopyPaths,
  ownsDiskLink,
  PublicationFileError,
  type PublicationRecord,
  pathFold,
  publicationArtifactPath,
  readPublicationFile,
  startFolderWatcher,
  Trash,
  toolRootLinks,
} from '@inkeep/openknowledge-daemon';
import { isDatalessFile } from '@inkeep/openknowledge-native-config';
import {
  type ContentFilter,
  type ContentTrashUnsettledReason,
  describeResidentRetirementBlocks,
  FolderSyncPausedError,
  getLogger,
  isRecognizedResidentRetirement,
  isSupportedAssetFile,
  isSystemDoc,
  type KeptBlockCounts,
  type NativeFolderEvent,
  nextFreshnessDelayMs,
  pageInScope,
  type ResidentRemoval,
  type ResidentRetirementReport,
  renamedDestinationNames,
  secretFileHeadAt,
  subscribeNativeFolderChanges,
  timedPassCoverage,
  tracedRm,
  type WatcherClock,
  type WatcherTimer,
  watcherClock,
} from '@inkeep/openknowledge-server';
import type {
  AgentWriteIntake,
  AgentWriteSettle,
  AgentWriteTakeIn,
} from '@inkeep/openknowledge-server/brain-runtime';
import {
  type DocId,
  type DocLifetime,
  folderChangeSession,
  parseDocId,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import {
  isStructurallyUnwatched,
  type WatcherDecisionRecorder,
} from '@inkeep/openknowledge-server/watcher-decisions';
import type { BrainStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type { BrainDb, BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { portablePathKey } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';
import { savedAssetFiles } from './asset-lane.ts';
import { diskKeepsChangeTimes, keepsFineTimes } from './change-times.ts';
import { destinationHoldPath, outsideEditAwaitsIntake } from './destination-holds.ts';
import { forgetDisplacedVersions } from './displaced-versions.ts';
import {
  decodesStrictly,
  documentPathOfFile,
  holdsDocumentBytes,
  inImportScope,
  lexicalDocClass,
  READ_WITHOUT_WAITING,
} from './document-class.ts';
import { eventLoopTurnDue, nextEventLoopTurn, yieldIfEventLoopStarved } from './event-loop-turn.ts';
import {
  type AttributeDiskChange,
  type BaselinePredicate,
  type LocalEmbeds,
  type LocalFileBinding,
  type LocalFileDecision,
  type LocalFileProposal,
  localFileProposal,
  reconcileLocalFile,
} from './file-intake.ts';
import {
  brainFolderIdentity,
  type FolderIdentity,
  holdsRecordedFolder,
} from './folder-identity.ts';
import {
  type FolderHold,
  type FolderMove,
  folderIdentityToRecord,
  LIVE_FOLDER_PATHS,
  movedFolderPath,
  pathCovers,
} from './folder-projector.ts';
import {
  describeGitFence,
  GIT_FENCE_POLL_MS,
  GIT_TRANSITION_FENCE,
  type GitFenceObservation,
  GitTransitionDuringPass,
  gitFenceClearsByItself,
  type LocalGitFence,
  nestedRepositoryRoot,
  onlyGitTransitionFences,
  SHORT_HOLD_WAIT_MS,
} from './git-fence.ts';
import { GitKeepNewer } from './git-keep-newer.ts';
import { HiddenTextRefused, takeInHiddenText, WAITS } from './hidden-text.ts';
import {
  assertRootIdentity,
  type BrainFolderGone,
  BrainFolderGoneError,
  confirmedFileOf,
  DiskChangedDuringPassError,
  directoryListingsMatch,
  type FileSignatureStat,
  fileConfirmedBefore,
  fileSignature,
  type HeldEntryUnreadable,
  type ImportedFile,
  InventoryChangedError,
  type InventoryFilter,
  type InventoryHeldName,
  InventoryNames,
  type InventoryReuse,
  inventoryImportedDocBatches,
  inventoryImportedDocs,
  isGitignore,
  LOCAL_DISK_NAME_RULES,
  NO_BYTES,
  type RootIdentity,
  spelledOnDisk,
  UNCHANGED_SETTLE_NS,
  type UnchangedLocalFile,
  type WalkFilter,
} from './inventory.ts';
import { importLocalLinks } from './local-links.ts';
import { type RewriteMovedReferences, UnrewrittenMoves } from './moved-references.ts';
import {
  adoptRecreatedFolder,
  adoptUnwrittenPage,
  createLocalFile,
  createLocalFolder,
  deleteEmptyLocalFolder,
  deleteLocalFile,
  type LocalFileCreateClaim,
  type LocalNamespaceBinding,
  releaseNeverFilledPage,
  renameLocalFile,
  renameLocalFolder,
  retireLocalFile,
} from './namespace-intake.ts';
import type { OutsideWrites } from './outside-writes.ts';
import {
  type HeldName,
  type LocalProjector,
  localCustodyKey,
  type OutsideFileHold,
  type ProjectionPass,
  ProjectionPathHeld,
  type ProjectionPathHold,
  type RecoveryHold,
} from './projector.ts';
import {
  changedDuringRead,
  classifyFileFailure,
  type DiskChange,
  describePublicationFailure,
  type EntriesLeft,
  type FolderWait,
  osErrorCode,
  type PublicationFailure,
} from './publication-failure.ts';
import { packScratchBytes, unpackScratchBytes } from './scratch-bytes.ts';

export type LocalNamespaceChange =
  | { readonly kind: 'created'; readonly path: DocumentPath }
  | { readonly kind: 'renamed'; readonly from: DocumentPath; readonly to: DocumentPath }
  | { readonly kind: 'deleted'; readonly path: DocumentPath };

export interface LocalFileSyncOptions {
  readonly db: BrainDb;
  readonly nameRules?: HostNameRules;
  readonly storage: Pick<BrainStorageBundle, 'transactCanonical' | 'docRegistry'>;
  readonly root: RootIdentity;
  readonly filter: InventoryFilter &
    Partial<
      Pick<ContentFilter, 'isPathIgnored' | 'isUnderSkillRoot' | 'isExcludedByIgnoreFiles'>
    > & {
      refresh?(): void;
    };
  readonly bindingId: string;
  readonly writer?: WriterActor;
  readonly attributeChange?: AttributeDiskChange;
  readonly projector: Pick<
    LocalProjector,
    'drain' | 'recoverOwnedPublications' | 'admitPublicationDestination' | 'close' | 'heldMove'
  >;
  readonly invalidateResident?: (
    path: DocumentPath,
    removal?: ResidentRemoval,
    removed?: DocLifetime,
  ) => Promise<void>;
  readonly invalidateUnboundResident?: (path: DocumentPath) => Promise<void>;
  readonly retirePendingResidents?: () => Promise<PendingResidentRetirements>;
  readonly pendingResidentRetirements?: () => PendingResidentRetirements;
  readonly onNamespaceChange?: (change: LocalNamespaceChange) => void;
  readonly onFolderGone?: (gone: BrainFolderGone) => void;
  readonly embeds?: LocalEmbeds;
  readonly rendersAsBaseline?: BaselinePredicate;
  readonly recordWatcherDecision?: WatcherDecisionRecorder;
  readonly onFailedPass?: () => Promise<void>;
  readonly onPass?: (pass: LocalFileSyncPass) => Promise<void> | void;
  readonly onUntrackedFileChange?: (relPaths: readonly string[]) => void;
  readonly gitFence?: LocalGitFence;
  readonly onWatchedPaths?: (paths: readonly string[]) => void;
  readonly retireAssetForDocument?: (relPath: string) => Promise<void>;
  readonly reconcileAssets?: (skip: (relPath: string) => boolean) => Promise<void>;
  readonly retireAssetForFolder?: (relPath: string) => Promise<void>;
  readonly publishResident: (
    docId: string,
    decision: Extract<LocalFileDecision, { kind: 'accepted' }>,
  ) => Promise<void>;
  readonly settleDocument?: (
    lineage: { readonly id: DocId; readonly epoch: string },
    timeoutMs: number,
  ) => Promise<boolean>;
  readonly outsideWrites?: OutsideWrites;
  readonly singleDocument?: DocumentPath;
  readonly holdIntake?: (relPath: string) => boolean;
  readonly holdDocument?: (docId: string) => boolean;
  readonly openPages?: () => readonly DocumentPath[];
  readonly stageFileContents?: boolean;
  readonly syncTrashDir?: string;
  readonly managedCopies?: ManagedCopyPaths;
  readonly rewriteReferences?: RewriteMovedReferences;
}

export interface LocalFileSyncStartOptions {
  readonly safetyFloorMs?: number;
  readonly unchanged?: readonly UnchangedLocalFile[];
}

export type PendingResidentRetirements = ResidentRetirementReport;

interface ClaimedLocalFile {
  readonly relPath: string;
  readonly guard: LocalFileCreateClaim;
}

export interface LocalFileSyncPass {
  readonly accepted: number;
  readonly conflicts: readonly string[];
  readonly namespaceChanges: readonly string[];
  readonly toleratedNamespaceChanges?: readonly string[];
  readonly claimed?: readonly ClaimedLocalFile[];
  readonly held?: readonly string[];
  readonly unreadable?: readonly string[];
  readonly heldNames?: readonly HeldName[];
  readonly refusedLinks?: readonly string[];
  readonly projection: ProjectionPass;
  readonly fenced?: { readonly reasons: readonly string[] };
  readonly pendingRetirements?: PendingResidentRetirements;
}

interface LinkedHold {
  readonly relPath: string;
  readonly identity: string;
}

interface StandingHolds {
  readonly links: readonly LinkedHold[];
  readonly store: boolean;
  readonly conflicts: readonly string[];
  readonly claimed: readonly string[];
}

const NO_HOLDS: StandingHolds = {
  links: [],
  store: false,
  conflicts: [],
  claimed: [],
};

const NO_STANDING_CONFLICTS: ReadonlySet<string> = new Set();

const HOLDING = {
  links: (holds) => holds.links.length > 0,
  store: (holds) => holds.store,
  conflicts: (holds, standing) => holds.conflicts.some((docId) => !standing.has(docId)),
  claimed: (holds) => holds.claimed.length > 0,
} as const satisfies Record<
  keyof StandingHolds,
  (holds: StandingHolds, standing: ReadonlySet<string>) => boolean
>;

function holdsNothing(holds: StandingHolds, standing: ReadonlySet<string>): boolean {
  return Object.values(HOLDING).every((holding) => !holding(holds, standing));
}

function recheckKey(holds: StandingHolds): string {
  return holds.conflicts.length > 0 || holds.claimed.length > 0
    ? JSON.stringify([holds.conflicts, holds.claimed])
    : '';
}

function activeBinding(
  tx: BrainTransaction,
  bindingId: string,
):
  | { readonly workspaceId: string; readonly generation: string; readonly bindingEpoch: number }
  | undefined {
  const binding = tx.query<{ generation: string; binding_epoch: number }>(
    "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
    [bindingId],
  ).rows[0];
  return binding === undefined
    ? undefined
    : {
        workspaceId: `${bindingId}:${binding.generation}:${binding.binding_epoch}`,
        generation: binding.generation,
        bindingEpoch: binding.binding_epoch,
      };
}

const LOGGED_HELD_NAMES = 20;
const NATIVE_WATCH_IGNORE = ['.git', 'node_modules'];
const OBSERVED_PATH_CAPACITY = 4096;
const CONFIRMATIONS_PER_COMMIT = 512;
const CONFIRMING_WALK_LIMIT = 3;
const SKILL_MANIFEST = 'SKILL.md';
const SHORT_FENCE_POLL_MS = 100;
const STALE_INDEX_LOCK_MS = 60_000;
const PROVIDER_TIME_PRECISION_MS = 0.001;
const MAX_DOWNLOADS = 4;
const ASSET_BYTES_PER_MS = 256;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_ASSET_DOWNLOADS = 2;
const DOWNLOAD_TIMEOUT_MS = 25_000;
const DOWNLOAD_RETRY_MS = 30_000;
const SAFETY_PASS_FLOOR_MS = 5_000;
const SAFETY_PASS_CEILING_MS = 30_000;
const RACY_READ_FOLLOW_UP_MS = Number(UNCHANGED_SETTLE_NS / 1_000_000n);
const CONFIRMING_FOLLOW_UP_MS = 1_000;
const REOPEN_CHECK_DELAY_MS = 1_000;
const REOPEN_CHECK_BATCH = 16;
const REOPEN_CHECK_PAUSE_MS = 4;
const NUL_BYTE = 0;
const HELD_WORK_RETRY_MS = 5_000;
const HOLD_PROBE_MS = 1_000;
const HOLD_RECHECK_MS = 1_000;
const STORE_HOLD_SETTLE_MS = 250;
const LINKED_HOLD_PROBE_LIMIT = 256;
const EARLY_WRITE_INTERVAL_MS = 250;
const FAILED_PASS_RETRIES_MS: readonly number[] = [1_000, 5_000];
const REPORTED_PATHS_LIMIT = 64;
const EDITED_PAGES_LIMIT = 16;
const TAKEN_IN_ALONE: ReadonlySet<ReturnType<typeof lexicalDocClass>> = new Set([
  'markdown',
  'editable-text',
]);
const EDITED_PAGE_BUDGET_MS = 5_000;
export const BASE_SEQS_TEXT = 'SELECT doc_id, seq FROM base_content WHERE workspace_id = ?';
const UNPUBLISHED_SEQS_TEXT = `SELECT operation_id, doc_id, rel_path, deleted FROM local_projection_obligations
  WHERE binding_id = ? AND settled_at IS NULL AND superseded_by IS NULL`;

const log = getLogger('local-file-sync');

class DownloadQueue {
  readonly active = new Set<string>();
  readonly attempts = new Map<string, { at: number; budget: number }>();
  waiting: { path: string; stat: BigIntStats; last: number }[] = [];

  update(files: ReadonlyMap<string, BigIntStats>, now: number, writes?: ReadonlySet<string>): void {
    for (const path of this.attempts.keys()) if (!files.has(path)) this.attempts.delete(path);
    this.waiting = [];
    for (const [path, stat] of files) {
      const last = this.attempts.get(path)?.at;
      if (this.active.has(path) || (last !== undefined && now - last < DOWNLOAD_RETRY_MS)) continue;
      this.waiting.push({ path, stat, last: last ?? -Infinity });
    }
    this.waiting.sort((a, b) => a.last - b.last);
    const nextSave = this.waiting.findIndex(({ path }) => writes?.has(path));
    if (nextSave > 0) this.waiting.unshift(...this.waiting.splice(nextSave, 1));
  }
}

class LockNotSaved extends Error {
  constructor() {
    super('The branch lock could not be saved');
    this.name = 'LockNotSaved';
  }
}

const NOTHING_TAKEN_IN: AgentWriteIntake = { kind: 'none' };
const DEFERRED: AgentWriteIntake = { kind: 'deferred' };
const SAVE_EXCLUDED: AgentWriteSettle = { saved: false, reason: 'excluded' };
const SAVE_WRITING = { saved: false, reason: 'writing' } as const satisfies AgentWriteSettle;
const SAVE_HELD: AgentWriteSettle = { saved: false, reason: 'held' };
const SAVE_FENCED: AgentWriteSettle = { saved: false, reason: 'fenced' };
const SAVE_LATE: AgentWriteSettle = { saved: false, reason: 'late' };
const SAVE_CONFLICT: AgentWriteSettle = { saved: false, reason: 'conflict' };

interface UnreadableEntry {
  readonly unreadable: HeldEntryUnreadable;
  readonly held: HeldName;
}

interface UnreadableHold {
  readonly relPath: string;
  readonly hazard: 'held-unreadable';
  readonly entries: readonly [UnreadableEntry, ...UnreadableEntry[]];
}

type NameHold = HeldName | UnreadableHold;

function waitingForName(hold: NameHold): boolean {
  return hold.hazard === 'name-clash' && hold.renamedFrom !== undefined;
}

interface MovedAsideFolderHold {
  readonly relPath: string;
  readonly hazard: 'folder-moved-aside';
  readonly movedTo: string;
  readonly recorded: FolderIdentity;
}

interface PublicationFailedHold {
  readonly relPath: string;
  readonly hazard: 'publication-failed';
  readonly kind: 'document' | 'folder';
  readonly failure: PublicationFailure;
}

type ProjectionStatus = Awaited<ReturnType<typeof LocalProjectionJournal.status>>;

interface PageOfSave {
  readonly id: DocId;
  readonly path: DocumentPath;
}

interface SaveDuringPass {
  readonly isWritten: () => Promise<boolean>;
  readonly canBeWritten: () => boolean;
  readonly deadline: number;
  readonly end: (isWritten: boolean) => void;
}

interface CheckedFolder {
  readonly identity: FolderIdentity;
  readonly names: Set<string>;
}

interface CommittedSoFar {
  readonly operationId: number;
  readonly catalogChanges: number;
}

interface ReportedPaths {
  readonly relPaths: readonly string[];
  readonly savedFolders: ReadonlySet<string>;
  readonly observed: Map<string, ObservedEvents[]>;
  readonly observedFolders: Map<string, ObservedEvents[]>;
}

interface WaitingForWriter {
  readonly id: DocId;
  readonly delayMs: number;
  atSave: AgentWriteTakeIn | undefined;
}

type DocumentProjection =
  | {
      readonly projected: true;
      readonly waitingForWriter?: boolean;
      readonly heldName: HeldName | undefined;
      readonly conflictHold: PathHeldSettle | undefined;
      readonly movedAside: MovedAsideFolderHold | undefined;
      readonly failed: PublicationFailedHold | undefined;
    }
  | { readonly projected: false; readonly settle: AgentWriteSettle };

type PathHold =
  | NameHold
  | ProjectionPathHold
  | OutsideFileHold
  | MovedAsideFolderHold
  | PublicationFailedHold;

type PathHeldSettle = Extract<AgentWriteSettle, { readonly reason: 'path-held' }>;

type HeldPathKind = PathHeldSettle['heldKind'];

function savePathHeld(hold: PathHold, cause = describeHeldPath(hold)): PathHeldSettle {
  return {
    saved: false,
    reason: 'path-held',
    hazard: hold.hazard,
    heldPath: hold.relPath,
    heldKind: heldPathKindOf(hold),
    cause,
  };
}

function saveHeldBy(hold: PathHold): Extract<AgentWriteSettle, { saved: false }> {
  if (
    (hold.hazard === 'unreadable' && hold.code === 'changed-during-read') ||
    (hold.hazard === 'publication-failed' && hold.failure.code === 'changed-during-read')
  )
    return SAVE_WRITING;
  if (hold.hazard !== 'publication-failed' || hold.failure.needs !== undefined)
    return savePathHeld(hold);
  return {
    saved: false,
    reason: 'write-error',
    heldPath: hold.relPath,
    heldKind: hold.kind === 'folder' ? 'folder' : 'file',
    cause: describeHeldPath(hold),
  };
}

function heldNameOf(...[relPath, hazard, entry]: InventoryHeldName): HeldName {
  if (hazard === 'name-clash')
    return { relPath, hazard, kind: entry.kind, clashesWith: entry.clashesWith };
  if (hazard === 'unreadable')
    return { relPath, hazard, kind: entry.kind, code: entry.unreadable.code };
  if (hazard === 'file-type') return { relPath, hazard, kind: entry.kind };
  return { relPath, hazard, kind: entry.kind };
}

function heldPathKindOf(hold: PathHold): HeldPathKind {
  switch (hold.hazard) {
    case 'held-unreadable': {
      const [{ unreadable, held }, ...others] = hold.entries;
      return others.length === 0 && unreadable.relPath === held.relPath ? 'folder' : 'folders';
    }
    case 'folder-moved-aside':
      return 'folders';
    case 'outside-file':
    case 'file-type':
      return 'file';
    default:
      return hold.kind === 'folder' ? 'folder' : 'file';
  }
}

function coveringPath(held: { has(path: string): boolean }, relPath: string): string | undefined {
  for (let path = relPath; path !== '.'; path = posix.dirname(path))
    if (held.has(path)) return path;
  return undefined;
}

class HeldPaths extends Set<string> {
  readonly #parents = new Set<string>();

  override add(path: string): this {
    for (let at = posix.dirname(path); at !== '.' && !this.#parents.has(at); at = posix.dirname(at))
      this.#parents.add(at);
    return super.add(path);
  }

  heldInside(path: string): boolean {
    return this.has(path) || this.#parents.has(path);
  }

  touches(path: string): boolean {
    return coveringPath(this, path) !== undefined || this.#parents.has(path);
  }
}

function unreadableHoldOf(entries: readonly UnreadableEntry[]): UnreadableHold | undefined {
  const [first, ...rest] = [...entries].sort((a, b) =>
    a.held.relPath < b.held.relPath ? -1 : a.held.relPath > b.held.relPath ? 1 : 0,
  );
  return first === undefined
    ? undefined
    : { relPath: first.held.relPath, hazard: 'held-unreadable', entries: [first, ...rest] };
}

interface DocMappingRow {
  readonly rel_path: string;
  readonly deleted_at: number | null;
}

function takenIn(intake: AgentWriteIntake): AgentWriteTakeIn | undefined {
  return intake.kind === 'taken-in' ? intake : undefined;
}

async function conflictAfter(
  intake: AgentWriteIntake | undefined,
  held: PathHeldSettle | undefined,
  awaitsIntake: () => Promise<boolean>,
): Promise<AgentWriteSettle> {
  if (intake?.kind === 'refused' && intake.reason === 'invalid-utf8')
    return { saved: false, reason: 'conflict', intakeRefusal: intake.reason };
  if (intake?.kind === 'deferred' && intake.reason !== undefined)
    return { saved: false, reason: 'conflict', intakeRefusal: intake.reason };
  if (held !== undefined) return held;
  return (await awaitsIntake()) ? SAVE_HELD : SAVE_CONFLICT;
}

interface NativeFolderBatch {
  readonly rescanRequired: boolean;
  readonly events: readonly NativeFolderEvent[];
  readonly intake: PromiseWithResolvers<void>;
}

interface ObservedEvents {
  readonly path: string;
  readonly type: NativeFolderEvent['type'];
  readonly kind: string;
  count: number;
}

function lastingNames(names: readonly string[]): Set<string> {
  return new Set(names.filter((name) => !ATOMIC_TEMP_PATH_RE.test(name)));
}

function snapshotObserved(
  queue: ReadonlyMap<string, readonly ObservedEvents[]>,
): Map<string, ObservedEvents[]> {
  return new Map(
    [...queue].map(
      ([relPath, events]) => [relPath, events.map((entry) => ({ ...entry }))] as const,
    ),
  );
}

function settleObservedEvents(
  snapshot: Map<string, ObservedEvents[]>,
  queue: Map<string, ObservedEvents[]>,
  relPath: string,
  decide: (type: NativeFolderEvent['type']) => Parameters<WatcherDecisionRecorder>[0],
  record: WatcherDecisionRecorder | undefined,
): void {
  const events = snapshot.get(relPath);
  if (events === undefined) return;
  snapshot.delete(relPath);
  const queued = queue.get(relPath) ?? [];
  for (const { path, type, kind, count } of events) {
    const decision = decide(type);
    for (let recorded = 0; recorded < count; recorded++) record?.(decision, kind, path);
    const live = queued.find((entry) => entry.type === type && entry.kind === kind);
    if (live !== undefined) live.count -= count;
  }
  const pending = queued.filter((entry) => entry.count > 0);
  if (pending.length === 0) queue.delete(relPath);
  else queue.set(relPath, pending);
}

function standingHolds(pass: {
  readonly heldNames: ReadonlyMap<string, HeldName>;
  readonly heldIdentities: ReadonlyMap<string, string>;
  readonly conflicts: readonly string[];
  readonly claimed: readonly string[];
  readonly storeRefusedNames: boolean;
  readonly heldFolders: boolean;
}): StandingHolds {
  const links = [...pass.heldIdentities]
    .filter(([, relPath]) => pass.heldNames.get(relPath)?.hazard === 'hard-link')
    .map(([identity, relPath]): LinkedHold => ({ relPath, identity }))
    .slice(0, LINKED_HOLD_PROBE_LIMIT);
  return {
    links,
    store: pass.storeRefusedNames || pass.heldFolders,
    conflicts: pass.conflicts,
    claimed: [...pass.claimed].sort(),
  };
}

function linkedHoldLifted(root: string, hold: LinkedHold): boolean {
  const path = join(root, hold.relPath);
  let entry: BigIntStats | undefined;
  try {
    entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    return false;
  }
  return (
    entry === undefined ||
    !entry.isFile() ||
    entry.nlink < 2n ||
    `${entry.dev}:${entry.ino}` !== hold.identity
  );
}

function mayHoldFileOf(
  mapping: { readonly file_identity: string | null; readonly file_birth: string | null },
  file: ImportedFile,
): boolean {
  return (
    mapping.file_identity === `${file.device}:${file.inode}` &&
    birthsAgree(mapping.file_birth, file.birthNs)
  );
}

async function holdsSyncedBytes(
  db: BrainDb,
  workspaceId: string,
  docId: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const base = (
    await db.query<{ base_bytes: Uint8Array }>(
      'SELECT base_bytes FROM base_content WHERE workspace_id = ? AND doc_id = ?',
      [workspaceId, docId],
    )
  ).rows[0];
  return base !== undefined && Buffer.from(base.base_bytes).equals(bytes);
}

async function changedSinceInventory(root: RootIdentity, file: ImportedFile): Promise<boolean> {
  const observed = await lstat(join(root.path, file.relPath), { bigint: true }).catch(
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    },
  );
  return (
    observed?.isFile() !== true ||
    observed.nlink !== 1n ||
    `${observed.dev}:${observed.ino}` !== `${file.device}:${file.inode}` ||
    !birthsAgree(file.birthNs, observed.birthtimeNs > 0n ? String(observed.birthtimeNs) : null) ||
    fileSignature(observed) !== file.signature
  );
}

function holdsFileAsRead(root: RootIdentity, file: ImportedFile): boolean {
  const onDisk = lstatSync(join(root.path, file.relPath), { bigint: true, throwIfNoEntry: false });
  return onDisk !== undefined && fileSignature(onDisk) === file.signature;
}

function readInsideSettleWindow(file: ImportedFile): boolean {
  const now = BigInt(Date.now()) * 1_000_000n;
  const modified = BigInt(file.modifiedNs);
  const changed = BigInt(file.changedNs);
  const youngest = modified > changed ? modified : changed;
  return youngest <= now && now - youngest <= UNCHANGED_SETTLE_NS;
}

type AcceptedDecision = Extract<LocalFileDecision, { kind: 'accepted' }>;

interface HeldPage {
  readonly docId: string;
  readonly relPath: string;
  readonly record?: PublicationRecord;
}

function syncedSize(tx: BrainTransaction, proposal: LocalFileProposal): number {
  const { bindingId, generation, bindingEpoch, docId } = proposal;
  const workspaceId = `${bindingId}:${generation}:${bindingEpoch}`;
  return (
    CustodyStore.fromTransaction(tx).readBase({ workspaceId, docId })?.baseBytes.byteLength ?? 0
  );
}

function bothTakeIns(
  earlier: AgentWriteTakeIn | undefined,
  later: AgentWriteTakeIn | undefined,
): AgentWriteTakeIn | undefined {
  if (earlier === undefined || later === undefined) return later ?? earlier;
  return joinedTakeIn([earlier, later], {
    baseBytes: earlier.baseBytes,
    diskBytes: later.diskBytes,
  });
}

function takeInOf(
  decisions: readonly AcceptedDecision[],
  sizes: Pick<AgentWriteTakeIn, 'baseBytes' | 'diskBytes'>,
): AgentWriteTakeIn {
  return joinedTakeIn(
    decisions.map(({ kept }) => kept),
    sizes,
  );
}

function joinedTakeIn(
  taken: readonly Pick<AgentWriteTakeIn, 'mergeOutcome' | 'keptBlocks'>[],
  { baseBytes, diskBytes }: Pick<AgentWriteTakeIn, 'baseBytes' | 'diskBytes'>,
): AgentWriteTakeIn {
  const outcomes = taken.map(({ mergeOutcome }) => mergeOutcome);
  const counts = taken.flatMap(({ keptBlocks }) => keptBlocks ?? []);
  const total = (kind: keyof KeptBlockCounts): number =>
    counts.reduce((sum, count) => sum + count[kind], 0);
  return {
    kind: 'taken-in',
    mergeOutcome:
      RECONCILE_MERGE_OUTCOMES.findLast((outcome) => outcomes.includes(outcome)) ?? 'clean',
    ...(counts.length === 0
      ? {}
      : {
          keptBlocks: {
            duplicated: total('duplicated'),
            restoredDeletedHere: total('restoredDeletedHere'),
            restoredDeletedOutside: total('restoredDeletedOutside'),
          },
        }),
    baseBytes,
    diskBytes,
  };
}

const ABANDONED_AFTER_NS = 10_000_000_000n;

function keepToItsPage(error: unknown): void {
  if (classifyFileFailure(error)?.stops !== 'page') throw error;
}

async function abandonedNameOf(
  root: RootIdentity,
  publications: readonly { readonly record: PublicationRecord }[],
  relPath: string,
  entry: BigIntStats,
  hiddenNamesIn: (folder: string) => Promise<readonly string[]>,
): Promise<string | undefined> {
  if (entry.nlink !== 2n) return undefined;
  const page = join(root.path, relPath);
  const hidden = hiddenNameOf(page, entry, await hiddenNamesIn(dirname(page)));
  if (hidden === undefined) return undefined;
  const isOwn = publications.some(({ record }) => record.id === hidden.publicationId);
  const isAbandoned = BigInt(Date.now()) * 1_000_000n - entry.ctimeNs > ABANDONED_AFTER_NS;
  return isOwn || isAbandoned ? hidden.path : undefined;
}

async function ownedPublicationAliasDocId(
  root: RootIdentity,
  storage: Pick<BrainStorageBundle, 'transactCanonical'>,
  workspaceId: string,
  mappingsByDoc: ReadonlyMap<
    string,
    { readonly rel_path: string; readonly deleted_at: number | null }
  >,
  relPath: string,
  entry: BigIntStats,
): Promise<string | undefined> {
  if (entry.nlink !== 2n) return undefined;
  const publications = (
    await storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).listPublications(workspaceId),
    )
  ).filter(({ key, record }) => {
    const mapping = mappingsByDoc.get(key.docId);
    return (
      record.relPath === relPath &&
      (mapping === undefined ||
        (mapping.deleted_at === null &&
          (mapping.rel_path === relPath || record.sourceRemoval?.relPath === mapping.rel_path)))
    );
  });
  if (publications.length !== 1) return undefined;
  const [{ key, record }] = publications;
  const identity = `${entry.dev}:${entry.ino}`;
  for (const source of ['stage', 'capture'] as const) {
    const expected = source === 'stage' ? record.stagedIdentity : record.displacedIdentity;
    if (expected === null || expected !== identity) continue;
    const artifact = await lstat(
      join(root.path, publicationArtifactPath(relPath, record, source)),
      { bigint: true },
    ).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (
      artifact?.isFile() === true &&
      artifact.nlink === 2n &&
      `${artifact.dev}:${artifact.ino}` === identity
    )
      return key.docId;
  }
  return undefined;
}

export class LocalFileSyncClosedError extends Error {
  constructor() {
    super('Local file sync is closed');
    this.name = 'LocalFileSyncClosedError';
  }
}

export class LocalFilesUnsettledError extends Error {
  readonly reason: ContentTrashUnsettledReason;

  constructor(reason: ContentTrashUnsettledReason, message: string) {
    super(message);
    this.name = 'LocalFilesUnsettledError';
    this.reason = reason;
  }
}

export class LocalFileSync {
  readonly #options: LocalFileSyncOptions;

  #writerField(): { readonly writer?: WriterActor } {
    const { writer } = this.#options;
    return writer === undefined ? {} : { writer };
  }

  #creditField(): { readonly attributeChange?: AttributeDiskChange } {
    const { attributeChange } = this.#options;
    return attributeChange === undefined ? {} : { attributeChange };
  }
  readonly #unchanged = new Map<string, UnchangedLocalFile>();
  readonly #unsavedConfirmations = new Map<string, UnchangedLocalFile>();
  #restoresConfirmed = false;
  #reusedOnOpen: Set<ImportedFile> | undefined;
  #keepsChangeTimes = false;
  readonly #signedStats = new WeakMap<
    ImportedFile,
    { readonly stat: FileSignatureStat; readonly identity: string }
  >();
  readonly #names = new InventoryNames();
  readonly #observed = new Map<string, ObservedEvents[]>();
  readonly #gitKeepNewer: GitKeepNewer;
  readonly #observedFolders = new Map<string, ObservedEvents[]>();
  readonly #awaitingAdmission: NativeFolderEvent[] = [];
  readonly #nativeBacklog: NativeFolderBatch[] = [];
  #classifyAwaitingAdmission: (() => void) | undefined;
  readonly #ingested = new Map<string, string>();
  readonly #ingestedRemovals = new Set<string>();
  #excluded = new Map<string, string>();
  #lastPass: LocalFileSyncPass | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #gone: BrainFolderGoneError | undefined;
  #stopping = false;
  #quiescing = false;
  readonly #pageDownloads = new DownloadQueue();
  readonly #assetDownloads = new DownloadQueue();
  readonly #possibleAssets = new Map<string, BigIntStats>();
  readonly #waits = new AbortController();
  readonly #waitingAgentWrites = new Set<WaitingForWriter>();
  #fencedSince: number | undefined;
  #lockSince: number | undefined;
  #shortFenceSince: number | undefined;
  #refreshConflicts = new Map<string, string>();
  readonly #heldForMarkers = new Set<string>();
  #drainedRetirements: PendingResidentRetirements['retired'] = [];
  #fenceReasons = '';
  #heldNames = JSON.stringify([[], []]);
  #heldPagePaths = JSON.stringify([]);
  #nameHeldDocs = new Map<string, NameHold>();
  #refusedLinks = new Map<string, string>();
  readonly #linkTrash: Trash | undefined;
  readonly #pathOf = (id: string): string =>
    this.#options.storage.docRegistry.pathForId(parseDocId(id)) ?? id;
  #movedAsideFolders: readonly MovedAsideFolderHold[] = [];
  #staleLockReported = false;
  #watcher: FolderWatcherHandle | undefined;
  readonly #nativeCreates = new Set<string>();
  readonly #extraWatches = new Map<string, { identity: FolderIdentity; watcher: FSWatcher }>();
  #watchNewFolder: ((path: string, identity: FolderIdentity) => void) | undefined;
  readonly #clock: WatcherClock;
  #safetyFloorMs = SAFETY_PASS_FLOOR_MS;
  #passWakeup: WatcherTimer | undefined;
  #fencePoll: WatcherTimer | undefined;
  #holdProbe: WatcherTimer | undefined;
  #storeWakeup: WatcherTimer | undefined;
  #stopStoreWatch: (() => void) | undefined;
  #failedPasses = 0;
  #passesWithFailedWrites = 0;
  #confirmingFollowUps = 0;
  #racyRead = false;
  #racyFollowUpAt: number | undefined;
  #unconfirmedMissing = false;
  #holds = NO_HOLDS;
  #recheckedHolds = '';
  #scheduled = false;
  readonly #refusedHiddenTexts = new Map<string, string>();
  readonly #publicationsToRead = new Map<string, HeldPage>();
  #untrackedNames: ReadonlySet<string> | undefined;
  #arriving = new Set<string>();
  #schedule: (() => void) | undefined;
  #onError: ((error: unknown) => void) | undefined;
  readonly #unexamined = new Set<string>();
  #checkedFolders: ReadonlyMap<string, CheckedFolder> | undefined;
  readonly #savedFolders = new Map<string, 'report-expected' | 'reported'>();
  #examining = false;
  #projecting = false;
  #passFailed = false;
  #passRunning = false;
  #saveArrived = false;
  readonly #savesDuringPass = new Set<SaveDuringPass>();
  #catalogChanges = 0;
  #projectedCatalogChanges: number | undefined;
  readonly #stopCatalogWatch: () => void;
  readonly #unrewrittenMoves = new UnrewrittenMoves();

  constructor(options: LocalFileSyncOptions) {
    this.#options = options;
    this.#gitKeepNewer = new GitKeepNewer(options.gitFence);
    this.#clock = watcherClock();
    this.#stopCatalogWatch = options.storage.docRegistry.onChange(() => {
      this.#catalogChanges += 1;
    });
    this.#linkTrash =
      options.syncTrashDir === undefined
        ? undefined
        : new Trash({ boundFolder: options.root.path, trashDir: options.syncTrashDir });
  }

  async #importDiskLinks(
    candidates: readonly string[],
    namespaceBinding: LocalNamespaceBinding,
    view: WalkFilter,
  ): Promise<void> {
    const { storage, bindingId, root, gitFence } = this.#options;
    const refused = new Map<string, string>();
    await importLocalLinks(
      {
        transact: storage.transactCanonical,
        bindingId,
        folder: root.path,
        trash: this.#linkTrash,
        ...(this.#options.managedCopies !== undefined && {
          managedCopies: this.#options.managedCopies,
        }),
        skip: (path) => view.isNestedBrainPath?.(path, false) === true,
        assertLanding: () => gitFence?.assertUnchanged(),
        failed: (relPath, error) => {
          if (error instanceof GitTransitionDuringPass) throw error;
          log.warn(
            { err: error, relPath },
            'A symlink in the folder was not set aside for the project link',
          );
        },
        held: () => undefined,
      },
      {
        candidates,
        registry: storage.docRegistry,
        createFolder: (path) => createLocalFolder(storage, namespaceBinding, root.path, path),
        attribution: {
          actor: 'file-system',
          session: folderChangeSession(bindingId),
          summary: undefined,
          ...this.#writerField(),
        },
        refused: (relPath, reason) => {
          if (this.#refusedLinks.get(relPath) !== reason)
            log.warn({ relPath, reason }, 'A symlink in the folder is not synced as a link');
          refused.set(relPath, reason);
        },
      },
    );
    this.#refusedLinks = refused;
  }

  async start(
    onError: (error: unknown) => void,
    { safetyFloorMs = SAFETY_PASS_FLOOR_MS, unchanged = [] }: LocalFileSyncStartOptions = {},
  ): Promise<LocalFileSyncPass> {
    if (this.#closed) throw new LocalFileSyncClosedError();
    if (this.#watcher) throw new Error('Local file sync is already running');
    if (!Number.isFinite(safetyFloorMs) || safetyFloorMs < 100)
      throw new Error('Invalid file sync interval');
    this.#safetyFloorMs = safetyFloorMs;
    this.#keepsChangeTimes = await diskKeepsChangeTimes(this.#options.root);
    for (const file of unchanged) this.#confirm(file);
    this.#restoresConfirmed = this.#keepsChangeTimes && unchanged.length === 0;
    const schedule = (): void => {
      if (this.#scheduled || !this.#wakeable()) return;
      this.#scheduled = true;
      void this.#serial(() => {
        this.#scheduled = false;
        return this.#run();
      }).catch(this.#reportFailure);
    };
    this.#schedule = schedule;
    this.#onError = onError;
    const { filter } = this.#options;
    const relevant = (absolute: string): boolean => {
      const relPath = relative(this.#options.root.path, absolute).split(sep).join('/');
      if (relPath === '' || relPath.startsWith('..')) return false;
      const parts = relPath.split('/');
      for (let depth = 1; depth <= parts.length; depth++)
        if (filter.isDirExcluded(parts.slice(0, depth).join('/'))) return false;
      return true;
    };
    const admitsNewSkill = (absolute: string): boolean => {
      const relPath = relative(this.#options.root.path, absolute).split(sep).join('/');
      return filter.isUnderSkillRoot?.(relPath) === true && !relevant(absolute);
    };
    const record = this.#options.recordWatcherDecision;
    const knownFolders = new Set<string>();
    const replacedFolders = new Set<string>();
    const learnRegistryFolders = (): void => {
      for (const folder of this.#options.storage.docRegistry.folderGraph())
        if (!replacedFolders.has(folder.path)) knownFolders.add(folder.path);
    };
    if (record !== undefined) learnRegistryFolders();
    const eventObserver = (
      decide: WatcherDecisionRecorder,
      admissionSettled = false,
    ): ((event: NativeFolderEvent) => void) => {
      let learned = false;
      const knownFolder = (relPath: string): boolean => {
        if (!learned && !knownFolders.has(relPath)) {
          learned = true;
          learnRegistryFolders();
        }
        return knownFolders.has(relPath);
      };
      const enqueue = (
        queue: Map<string, ObservedEvents[]>,
        relPath: string,
        event: NativeFolderEvent,
        kind: string,
      ): void => {
        const queued = queue.get(relPath);
        const same = queued?.find((entry) => entry.type === event.type && entry.kind === kind);
        if (same !== undefined) same.count++;
        else if (queued !== undefined)
          queued.push({ path: event.path, type: event.type, kind, count: 1 });
        else if (this.#observed.size + this.#observedFolders.size >= OBSERVED_PATH_CAPACITY)
          decide('unclassified-overflow', kind, event.path);
        else queue.set(relPath, [{ path: event.path, type: event.type, kind, count: 1 }]);
      };
      return (event) => {
        const relPath = relative(this.#options.root.path, event.path).split(sep).join('/');
        if (relPath === '' || relPath.startsWith('..') || isStructurallyUnwatched(relPath)) return;
        if (!admissionSettled && admitsNewSkill(event.path)) {
          if (this.#awaitingAdmission.length >= OBSERVED_PATH_CAPACITY)
            decide('unclassified-overflow', event.type, event.path);
          else this.#awaitingAdmission.push(event);
          return;
        }
        const excluded =
          !relevant(event.path) ||
          (isPagePath(relPath)
            ? filter.isExcluded(relPath)
            : filter.isPathIgnored?.(relPath, { readHead: this.#localHead(relPath) }) === true);
        if (excluded) {
          decide('drop-filter-excluded', event.type, event.path);
          return;
        }
        if (ATOMIC_TEMP_PATH_RE.test(relPath)) {
          decide('self-write-skip', event.type, event.path);
          return;
        }
        if (isPagePath(relPath)) {
          enqueue(this.#observed, relPath, event, event.type);
          return;
        }
        const kind = dispatchedKind(relPath, event, knownFolder);
        if (kind === 'folder-create') {
          knownFolders.add(relPath);
          replacedFolders.delete(relPath);
        }
        if ((kind === 'file-create' || kind === 'file-update') && knownFolder(relPath)) {
          knownFolders.delete(relPath);
          replacedFolders.add(relPath);
        }
        if (kind === undefined) decide('drop-stat-failed', event.type, event.path);
        else if (kind === 'folder-create' || kind === 'folder-delete')
          enqueue(this.#observedFolders, relPath, event, kind);
        else decide('dispatched', kind, event.path);
      };
    };
    if (record !== undefined)
      this.#classifyAwaitingAdmission = () => {
        const observe = eventObserver(record, true);
        for (const event of this.#awaitingAdmission.splice(0)) observe(event);
      };
    let subscribed = true;
    const intakeLive = (): boolean => subscribed && this.#wakeable();
    const takeInBatch = async ({ rescanRequired, events }: NativeFolderBatch): Promise<void> => {
      const observe = record === undefined ? undefined : eventObserver(record);
      let nestedRootLearned = false;
      let skillAdmitted = false;
      const changed: string[] = [];
      for (const event of events) {
        if (this.#learnsNestedRepository(event.path, relevant)) nestedRootLearned = true;
        observe?.(event);
        if (!rescanRequired && !skillAdmitted) {
          if (admitsNewSkill(event.path)) skillAdmitted = true;
          else if (relevant(event.path)) changed.push(event.path);
        }
        if (eventLoopTurnDue()) {
          await nextEventLoopTurn();
          if (!intakeLive()) return;
        }
      }
      if (nestedRootLearned) schedule();
      if (rescanRequired || skillAdmitted) schedule();
      else this.#examineChanges(changed);
    };
    const drainNativeBacklog = async (): Promise<void> => {
      for (
        let batch = this.#nativeBacklog[0];
        batch !== undefined;
        batch = this.#nativeBacklog[0]
      ) {
        if (intakeLive()) await takeInBatch(batch).catch(this.#reportFailure);
        if (intakeLive()) {
          this.#nativeBacklog.shift();
          batch.intake.resolve();
        } else for (const dropped of this.#nativeBacklog.splice(0)) dropped.intake.resolve();
      }
    };
    const takeIn = (
      paths: readonly string[],
      rescanRequired: boolean,
      events: readonly NativeFolderEvent[],
    ): void => {
      this.#options.onWatchedPaths?.(paths);
      this.#nativeBacklog.push({
        rescanRequired,
        events,
        intake: Promise.withResolvers<void>(),
      });
      if (this.#nativeBacklog.length === 1) void drainNativeBacklog();
    };
    const noteNativeFolders = (events: readonly NativeFolderEvent[]): void => {
      for (const { path: absolute, type } of events) {
        if (type === 'update') continue;
        const path = relative(this.#options.root.path, absolute);
        if (type === 'delete') this.#nativeCreates.delete(path);
        else if (this.#nativeCreates.size < OBSERVED_PATH_CAPACITY) this.#nativeCreates.add(path);
        this.#extraWatches.get(path)?.watcher.close();
        this.#extraWatches.delete(path);
      }
    };
    const native = await subscribeNativeFolderChanges(
      this.#options.root.path,
      (paths, rescanRequired, events) => {
        if (process.platform === 'linux') noteNativeFolders(events);
        takeIn(paths, rescanRequired, events);
      },
      onError,
      {
        ignore: NATIVE_WATCH_IGNORE,
        onResubscribed: () => {
          this.#closeExtraWatches();
          schedule();
        },
        coverageWhileLost: this.timedPassCoverage(),
      },
    );
    if (native && process.platform === 'linux') {
      this.#watchNewFolder = (path, identity) => {
        if (!intakeLive() || this.#nativeCreates.has(path)) return;
        const previous = this.#extraWatches.get(path);
        const known = previous ?? this.#checkedFolders?.get(path);
        if (holdsRecordedFolder(known?.identity, identity)) return;
        const parent = dirname(path);
        if (
          !this.#checkedFolders &&
          !this.#nativeCreates.has(parent) &&
          !this.#extraWatches.has(parent)
        )
          return;
        previous?.watcher.close();
        const directory = join(this.#options.root.path, path);
        try {
          const watcher = watch(directory, (notice, name) => {
            if (this.#extraWatches.get(path)?.watcher !== watcher) return;
            if (name === null) return takeIn([], true, []);
            const changed = join(directory, name);
            const appeared = notice === 'rename' && existsSync(changed);
            const type = notice === 'change' ? 'update' : appeared ? 'create' : 'delete';
            takeIn([changed], false, [{ path: changed, type }]);
          });
          watcher.on('error', onError);
          this.#extraWatches.set(path, { identity, watcher });
        } catch (error) {
          if (isMissingEntry(error))
            throw new InventoryChangedError('Folder removed during inventory');
          this.#watchNewFolder = undefined;
          onError(error);
        }
      };
    }
    this.#watcher =
      native ??
      (await startFolderWatcher({
        folder: this.#options.root.path,
        router: createLaneRouter({
          scope: NAME_ONLY_SCOPE,
          fileAt: (relPath) => ({
            relPath,
            readHead: this.#localHead(relPath),
          }),
        }),
        onBatch: schedule,
        onAssetTouch: schedule,
        onError,
        ...(record === undefined ? {} : { onDecision: record }),
        ignored: (path, _absolute, directory) =>
          directory === null
            ? false
            : directory
              ? this.#options.filter.isDirExcluded(path)
              : this.#options.filter.isExcluded(path),
      }));
    try {
      return await this.#serial(async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await this.#run();
          } catch (error) {
            if (!(error instanceof DiskChangedDuringPassError) || !this.#wakeable()) throw error;
            if (attempt > 0) {
              await this.#assertRoot();
              log.warn(
                { err: error, outcome: 'opened-before-full-pass' },
                'The folder kept changing while the brain opened, so it opened before it was read to the end; the next pass reads it again',
              );
              return stoppedPass();
            }
            this.#failedPasses = 0;
          }
        }
      });
    } catch (error) {
      subscribed = false;
      this.#closeExtraWatches();
      this.#stopWakeups();
      await this.#watcher.close();
      this.#watcher = undefined;
      throw error;
    }
  }

  nudge(): void {
    this.#schedule?.();
  }

  #confirm(unchanged: UnchangedLocalFile): void {
    const { docId, file } = unchanged;
    this.#unchanged.set(file.relPath, unchanged);
    if (this.#keepsChangeTimes && file.device === this.#options.root.device && keepsFineTimes(file))
      this.#unsavedConfirmations.set(docId, unchanged);
  }

  async #restoreConfirmed(
    workspaceId: string,
    mappings: Iterable<{
      readonly doc_id: string;
      readonly rel_path: string;
      readonly file_birth: string | null;
    }>,
  ): Promise<void> {
    if (!this.#restoresConfirmed) return;
    const confirmed = await this.#options.db.transaction(
      (tx) => CustodyStore.fromTransaction(tx).listConfirmedFiles(workspaceId),
      { mode: 'deferred' },
    );
    for (const { doc_id: docId, rel_path: relPath, file_birth: birth } of mappings) {
      const record = confirmed.get(docId);
      const file = record && fileConfirmedBefore(relPath, birth, record);
      if (file) this.#unchanged.set(relPath, { docId, baseSeq: record.seq, file });
    }
    this.#restoresConfirmed = false;
    if (confirmed.size > 0) this.#reusedOnOpen = new Set();
  }

  async #verifyReusedFiles(files: ReadonlySet<ImportedFile>): Promise<void> {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let checked = 0;
    for (const file of files) {
      if (checked === REOPEN_CHECK_BATCH) {
        await sleep(REOPEN_CHECK_PAUSE_MS, undefined, { ref: false });
        checked = 0;
      }
      if (!this.#wakeable()) return;
      const { relPath } = file;
      if (this.#unchanged.get(relPath)?.file !== file) continue;
      checked++;
      const path = join(this.#options.root.path, relPath);
      const digest = await this.#hashReusedFile(path, file, buffer).catch(() => undefined);
      if (digest === undefined || digest === file.contentHash) continue;
      if (!this.#wakeable() || this.#unchanged.get(relPath)?.file !== file) continue;
      this.#unchanged.delete(relPath);
      this.#examineChanges([path]);
    }
  }

  async #hashReusedFile(
    path: string,
    file: ImportedFile,
    buffer: Buffer,
  ): Promise<string | undefined> {
    if (isDatalessFile(path)) return undefined;
    await using handle = await open(path, READ_WITHOUT_WAITING);
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      fileSignature(stat) !== file.signature ||
      isDatalessFile(path)
    )
      return undefined;
    const hash = createHash('sha256');
    let remaining = Number(stat.size);
    while (remaining > 0) {
      if (!this.#wakeable()) return undefined;
      const { bytesRead } = await handle.read(buffer, 0, Math.min(remaining, buffer.length));
      const read = buffer.subarray(0, bytesRead);
      if (bytesRead === 0 || read.includes(NUL_BYTE)) return undefined;
      hash.update(read);
      remaining -= bytesRead;
    }
    return hash.digest('hex');
  }

  async #saveConfirmedBatch(): Promise<void> {
    const { storage, bindingId } = this.#options;
    const batch = [...this.#unsavedConfirmations.values()].slice(0, CONFIRMATIONS_PER_COMMIT);
    try {
      await storage.transactCanonical((tx) => {
        const workspaceId = activeBinding(tx, bindingId)?.workspaceId;
        if (workspaceId === undefined) return;
        const custody = CustodyStore.fromTransaction(tx);
        for (const { docId, baseSeq, file } of batch)
          custody.confirmFile({ workspaceId, docId }, baseSeq, confirmedFileOf(file));
      });
    } catch (error) {
      this.#unsavedConfirmations.clear();
      log.warn(
        { err: error, outcome: 'confirmed-files-not-saved' },
        'Which files had not changed was not saved, so the next start reads those files again',
      );
      return;
    }
    for (const saved of batch)
      if (this.#unsavedConfirmations.get(saved.docId) === saved)
        this.#unsavedConfirmations.delete(saved.docId);
  }

  #saveConfirmedInTurns(): void {
    if (this.#unsavedConfirmations.size === 0 || !this.#wakeable()) return;
    void this.#serial(() => this.#saveConfirmedBatch())
      .then(nextEventLoopTurn)
      .then(() => this.#saveConfirmedInTurns())
      .catch(this.#reportFailure);
  }

  #learnsNestedRepository(path: string, relevant: (absolute: string) => boolean): boolean {
    const { gitFence, root } = this.#options;
    if (gitFence === undefined) return false;
    const nested = nestedRepositoryRoot(relative(root.path, path).split(sep).join('/'));
    return (
      nested !== undefined &&
      relevant(join(root.path, ...nested.split('/'))) &&
      gitFence.learnNestedRoot(nested)
    );
  }

  timedPassCoverage(): string {
    return timedPassCoverage(
      'the file sync timed pass',
      this.#safetyFloorMs,
      SAFETY_PASS_CEILING_MS,
    );
  }

  withFilesSettled<T>(
    operation: () => Promise<T>,
    options: {
      readonly tolerate?: (relPath: string) => boolean;
      readonly admitHeld?: (held: HeldName) => boolean;
      readonly action?: string;
    } = {},
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const before = await this.#settledPass(options.tolerate);
      this.#refuseWhileGitPauses(before, options.action);
      const unsettled = await this.#unsettledReasonOf(before, options);
      if (unsettled !== undefined)
        throw new LocalFilesUnsettledError(
          unsettled,
          unresolvedChangesError(before, this.#pathOf).message,
        );
      try {
        return await operation();
      } finally {
        await this.#run(options.tolerate);
      }
    });
  }

  withSettlePass<T>(
    operation: (pass: LocalFileSyncPass) => Promise<T>,
    options: {
      readonly tolerate?: (relPath: string) => boolean;
      readonly action?: string;
    } = {},
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const pass = await this.#settledPass(options.tolerate);
      this.#refuseWhileGitPauses(pass, options.action);
      const gitBefore = this.#gitLook();
      let result: T;
      try {
        result = await operation(pass);
      } catch (error) {
        await this.#run(options.tolerate);
        throw error;
      }
      const closing = await this.#settledPass(options.tolerate);
      this.#refuseWhileGitPauses(closing, options.action);
      if (this.#gitLook() !== gitBefore) throw new GitTransitionDuringPass();
      return result;
    });
  }

  #gitLook(): string | undefined {
    const observed = this.#options.gitFence?.observe();
    return observed?.kind === 'steady' ? `steady:${observed.key}` : observed?.kind;
  }

  #refuseWhileGitPauses(pass: LocalFileSyncPass, action: string | undefined): void {
    if (pass.fenced === undefined) return;
    const paused = this.#options.gitFence?.pausedFolder();
    if (paused !== undefined && !paused.hold.clearsByItself)
      throw new FolderSyncPausedError(action ?? 'This action', paused.hold);
    throw new LocalFilesUnsettledError(
      'git-operation',
      unresolvedChangesError(pass, this.#pathOf).message,
    );
  }

  unsettledReason(
    deletingFolder?: string,
  ): Promise<ContentTrashUnsettledReason | { excludedPage: string } | undefined> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const reason = await this.#unsettledReasonOf(await this.#settledPass(), {});
      if (reason !== undefined || deletingFolder === undefined) return reason;
      for (const path of this.#excluded.values())
        if (pathCovers(deletingFolder, path)) return { excludedPage: path };
      return undefined;
    });
  }

  async #unsettledReasonOf(
    pass: LocalFileSyncPass,
    {
      tolerate = () => false,
      admitHeld = () => false,
    }: {
      readonly tolerate?: (relPath: string) => boolean;
      readonly admitHeld?: (held: HeldName) => boolean;
    },
  ): Promise<ContentTrashUnsettledReason | undefined> {
    if (pass.fenced !== undefined) return 'git-operation';
    if (pass.conflicts.length > 0 || pass.projection.conflicts.length > 0) return 'file-conflict';
    const moving =
      pass.namespaceChanges.length > 0 ||
      (pass.pendingRetirements?.blocked.length ?? 0) > 0 ||
      pass.projection.heldNames?.some(
        (held) => held.kind !== 'file' && !tolerate(held.relPath) && !admitHeld(held),
      ) === true ||
      [...this.#nameHeldDocs].some(
        ([docId, hold]) =>
          hold.hazard !== 'held-unreadable' &&
          hold.hazard !== 'unreadable' &&
          !waitingForName(hold) &&
          !pathCovers(hold.relPath, this.#pathOf(docId)) &&
          !tolerate(hold.relPath),
      ) ||
      (await this.#moveNotOnDisk(pass.projection));
    return moving ? 'items-moving' : undefined;
  }

  async #moveNotOnDisk({
    failedPublications = [],
    heldFolders = [],
  }: ProjectionPass): Promise<boolean> {
    if (failedPublications.length === 0 && heldFolders.length === 0) return false;
    const { db, bindingId, storage } = this.#options;
    return db.transaction(
      (tx) => {
        const workspaceId = activeBinding(tx, bindingId)?.workspaceId;
        if (workspaceId === undefined) return true;
        const custody = CustodyStore.fromTransaction(tx);
        const pageMoves = failedPublications.some(({ docId }) => {
          const path = storage.docRegistry.pathForId(parseDocId(docId));
          if (path === undefined) return false;
          const key = { workspaceId, docId };
          const onDisk = custody.readMapping(key)?.relPath;
          return (
            onDisk === undefined ||
            documentPathOfFile(onDisk) !== path ||
            (custody.readPublication(key)?.sourceRemoval ?? null) !== null
          );
        });
        return (
          pageMoves ||
          heldFolders.some(
            (held) =>
              !(held.reason === 'folder-replaced' && held.inAnotherBrain) &&
              tx.query('SELECT 1 FROM folders WHERE folder_id = ? AND deleted_at IS NULL', [
                held.folderId,
              ]).rows.length > 0,
          )
        );
      },
      { mode: 'deferred' },
    );
  }

  reconcile(): Promise<LocalFileSyncPass> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#reconcileAndPublish(() => this.#run(), true);
  }

  async #reconcileAndPublish(
    run: () => Promise<LocalFileSyncPass>,
    includeCuts: boolean,
  ): Promise<LocalFileSyncPass> {
    const pass = await this.#serial(run);
    const waiting = pass.projection.waitingForWriter;
    if (!waiting || pass.fenced || pass.projection.stopped) return pass;
    const delay = this.#options.outsideWrites?.delayFor(waiting, includeCuts);
    if (delay === undefined) return pass;
    await this.#sleepUntilStopped(delay);
    const next = await this.#serial(run);
    return {
      ...next,
      accepted: pass.accepted + next.accepted,
      projection: {
        ...next.projection,
        settled: pass.projection.settled + next.projection.settled,
      },
    };
  }

  async #sleepUntilStopped(delayMs: number): Promise<void> {
    const { signal } = this.#waits;
    const until = this.#clock.monotonicNow() + delayMs;
    do {
      const left = Math.max(0, Math.ceil(until - this.#clock.monotonicNow()));
      await sleep(left, undefined, { signal }).catch((error: unknown) => {
        throw signal.aborted ? new LocalFileSyncClosedError() : error;
      });
    } while (this.#clock.monotonicNow() < until);
  }

  reconcileUnlessRefused<Refusal>(
    prepare: () => Refusal | undefined,
  ): Promise<{ readonly refusal: Refusal } | { readonly pass: LocalFileSyncPass }> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const refusal = prepare();
      return refusal === undefined ? { pass: await this.#run() } : { refusal };
    });
  }

  beginClose(): boolean {
    return this.#options.outsideWrites?.beginClose() ?? false;
  }

  async reconcileSettled(): Promise<LocalFileSyncPass> {
    if (this.#closed) throw new LocalFileSyncClosedError();
    const pass = await this.#reconcileAndPublish(() => this.#settledPass(), false);
    const { singleDocument, storage, db, bindingId } = this.#options;
    if (singleDocument !== undefined) {
      const id = storage.docRegistry.idForPath(singleDocument);
      const state =
        id === undefined
          ? 'missing'
          : (await LocalProjectionJournal.status(db, bindingId, id)).state;
      if (state !== 'settled')
        throw unresolvedChangesError(
          pass,
          this.#pathOf,
          `Edits to ${singleDocument} are not confirmed on disk (${state})`,
        );
    }
    return pass;
  }

  async project(): Promise<LocalFileSyncPass> {
    if (this.#closed) throw new LocalFileSyncClosedError();
    const pass = await this.#serial(() => this.#projectCommitted());
    if (pass.fenced || pass.projection.stopped) return pass;
    const { outsideWrites } = this.#options;
    const moves = (pass.held ?? []).filter((id) =>
      outsideWrites?.startMoveWait(id, this.#pathOf(id)),
    );
    const delay = outsideWrites?.delayFor(moves, false);
    if (delay === undefined) return pass;
    await this.#sleepUntilStopped(delay);
    return this.#serial(() => this.#projectCommitted());
  }

  async nothingToProject(): Promise<LocalFileSyncPass | undefined> {
    try {
      await this.#assertRoot();
      return await this.#passWithNothingToProject();
    } catch (error) {
      log.debug({ err: error }, 'Whether every committed change is on disk could not be checked');
      return undefined;
    }
  }

  async committedReachesDisk(budgetMs: number): Promise<boolean> {
    const deadline = performance.now() + budgetMs;
    try {
      await this.#assertRoot();
      const committed = await this.#committedSoFar();
      const isWritten = async () => (await this.#passWithNothingToProject(committed)) !== undefined;
      return (
        (await isWritten()) ||
        (await this.#endOfSaveDuringPass({ isWritten, canBeWritten: () => true, deadline })) ||
        (await isWritten())
      );
    } catch (error) {
      log.debug({ err: error }, 'Whether every committed change is on disk could not be checked');
      return false;
    }
  }

  async #committedSoFar(): Promise<CommittedSoFar> {
    const catalogChanges = this.#catalogChanges;
    const { rows } = await this.#options.db.query<{ operation_id: number | null }>(
      'SELECT MAX(operation_id) AS operation_id FROM local_projection_obligations',
    );
    return { operationId: rows[0]?.operation_id ?? 0, catalogChanges };
  }

  async #passWithNothingToProject(
    committed?: CommittedSoFar,
  ): Promise<LocalFileSyncPass | undefined> {
    const { db, bindingId, gitFence } = this.#options;
    const areCatalogChangesProjected = (): boolean =>
      this.#projectedCatalogChanges !== undefined &&
      this.#projectedCatalogChanges >= (committed?.catalogChanges ?? this.#catalogChanges);
    const last = this.#lastPass;
    const isDiskKnown =
      this.#passRunning ||
      (this.#unexamined.size === 0 && this.#intakeIsCurrent(NO_STANDING_CONFLICTS));
    if (
      last === undefined ||
      !isDiskKnown ||
      gitFence?.unchanged() === false ||
      this.#passFailed ||
      !areCatalogChangesProjected() ||
      !intakeLeftNothingHeld(last, NO_STANDING_CONFLICTS, this.#excluded)
    )
      return undefined;
    const isWaiting = await db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        return (
          binding === undefined ||
          tx.query(
            `SELECT 1 FROM local_projection_obligations waiting
            WHERE binding_id = ? AND settled_at IS NULL AND superseded_by IS NULL
              AND (? IS NULL OR (SELECT MAX(operation_id) FROM local_projection_obligations asked
                WHERE asked.binding_id = waiting.binding_id
                  AND asked.doc_id = waiting.doc_id AND asked.operation_id <= ?)
                > COALESCE((SELECT MAX(operation_id) FROM local_projection_obligations written
                  WHERE written.binding_id = waiting.binding_id
                    AND written.doc_id = waiting.doc_id AND written.settled_at IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM local_projection_obligations requeued
                      WHERE requeued.binding_id = written.binding_id
                        AND requeued.doc_id = written.doc_id
                        AND requeued.operation_id > written.operation_id
                        AND (requeued.epoch, requeued.seq, requeued.path_revision) = (
                          SELECT epoch, seq, path_revision FROM local_projection_obligations previous
                          WHERE previous.binding_id = requeued.binding_id
                            AND previous.doc_id = requeued.doc_id
                            AND previous.operation_id < requeued.operation_id
                          ORDER BY previous.operation_id DESC LIMIT 1))), 0))
            LIMIT 1`,
            [bindingId, committed?.operationId ?? null, committed?.operationId ?? null],
          ).rows.length > 0 ||
          CustodyStore.fromTransaction(tx).listPublications(binding.workspaceId).length > 0
        );
      },
      { mode: 'deferred' },
    );
    if (isWaiting || !areCatalogChangesProjected()) return undefined;
    return {
      accepted: 0,
      conflicts: [],
      namespaceChanges: [],
      ...(last.held === undefined ? {} : { held: last.held }),
      projection: { settled: 0, conflicts: [] },
    };
  }

  async #projectCommitted(): Promise<LocalFileSyncPass> {
    const nothing = await this.nothingToProject();
    if (nothing !== undefined) return nothing;
    let projected: LocalFileSyncPass | FullPassReason;
    try {
      projected = await this.#projectWithoutIntake();
    } catch (error) {
      if (error instanceof BrainFolderGoneError) throw this.#stopForGoneFolder(error);
      log.warn(
        { err: error, outcome: 'commit-projection-failed' },
        'Projecting committed changes on their own failed, so a full file sync pass runs instead',
      );
      return this.#settledPass(undefined, 'settle-only');
    }
    if (typeof projected !== 'string') return projected;
    log.debug(
      { outcome: 'commit-projection-full-pass', reason: projected },
      'Committed changes are projected by a full file sync pass',
    );
    return this.#settledPass(undefined, 'settle-only');
  }

  async #intakeWithoutPass(): Promise<
    | {
        readonly last: LocalFileSyncPass;
        readonly waiting: readonly string[];
        readonly standing: ReadonlySet<string>;
      }
    | Extract<FullPassReason, 'no-clean-pass' | 'last-pass-held' | 'intake-pending'>
  > {
    const last = this.#lastPass;
    if (last === undefined || this.#passFailed) return 'no-clean-pass';
    const conflicts = await this.#standingConflicts();
    const waiting = last.held?.filter((id) => this.#options.outsideWrites?.holds(id)) ?? [];
    const standing = waiting.length > 0 ? new Set([...conflicts, ...waiting]) : conflicts;
    if (!intakeLeftNothingHeld(last, standing, this.#excluded)) return 'last-pass-held';
    if (!this.#intakeIsCurrent(conflicts)) return 'intake-pending';
    return { last, waiting, standing };
  }

  async #projectWithoutIntake(): Promise<LocalFileSyncPass | FullPassReason> {
    const { projector, gitFence } = this.#options;
    const intake = await this.#intakeWithoutPass();
    if (typeof intake === 'string') return intake;
    const { last, waiting, standing } = intake;
    const waitingPaths = new Set(waiting.map(this.#pathOf));
    const reported = this.#reportedPaths();
    if (!(await this.#examineOwnWrites(reported)) && !(await this.#takeInReportedEdits(reported)))
      return 'outside-change-reported';
    if (!(await this.#committedPathsMatchDisk(standing))) return 'disk-differs-from-custody';
    await this.#assertRoot();
    if (gitFence?.observe().kind === 'busy') return 'git-busy';
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return 'git-changed';
      throw error;
    }
    const excluded = [...this.#excluded.values()];
    const catalogChanges = this.#catalogChanges;
    const projection = await projector.drain({
      scope: 'commits',
      skip: (path) =>
        waitingPaths.has(path) ||
        excluded.some((held) => pathCovers(path, held) || pathCovers(held, path)),
    });
    if (projection.stopped === true) return stoppedPass();
    if (!projectedEverything(projection, standing)) return 'projection-held';
    const pendingRetirements = this.#pendingRetirements();
    if ((pendingRetirements?.blocked.length ?? 0) > 0) return 'retirement-blocked';
    this.#projectedCatalogChanges = catalogChanges;
    return {
      accepted: 0,
      conflicts: [],
      namespaceChanges: [],
      ...(last.held === undefined ? {} : { held: last.held }),
      projection,
      ...(pendingRetirements === undefined ? {} : { pendingRetirements }),
    };
  }

  #intakeIsCurrent(standing: ReadonlySet<string>): boolean {
    return (
      !this.#scheduled &&
      this.#nativeBacklog.length === 0 &&
      this.#awaitingAdmission.length === 0 &&
      holdsNothing(this.#holds, standing)
    );
  }

  #standingConflicts(): Promise<ReadonlySet<string>> {
    const { db, bindingId } = this.#options;
    return db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return NO_STANDING_CONFLICTS;
        const custody = CustodyStore.fromTransaction(tx);
        const { workspaceId } = binding;
        return new Set(
          custody
            .docIdsWithConflicts(workspaceId)
            .filter((docId) => custody.readPublication({ workspaceId, docId })?.phase === 'held'),
        );
      },
      { mode: 'deferred' },
    );
  }

  noteSavedPage(relPath: string): void {
    this.#savedFolders.set(posix.dirname(relPath), 'report-expected');
  }

  requestProjection(): void {
    if (this.#projecting || this.#scheduled || !this.#wakeable()) return;
    this.#projecting = true;
    this.#enqueue(() => {
      this.#projecting = false;
      return this.#projectCommitted().catch((error: unknown) => {
        if (!(error instanceof LocalFileSyncClosedError)) throw error;
      });
    });
  }

  #examineChanges(paths: readonly string[]): void {
    if (paths.length === 0 || !this.#wakeable()) return;
    for (const path of paths) {
      const relPath = relative(this.#options.root.path, path).split(sep).join('/');
      this.#unexamined.add(relPath);
      if (this.#savedFolders.has(relPath)) this.#savedFolders.set(relPath, 'reported');
    }
    if (this.#examining) return;
    this.#examining = true;
    this.#enqueue(async () => {
      this.#examining = false;
      if (this.#scheduled) return;
      const reported = this.#reportedPaths();
      let accounted: boolean;
      try {
        accounted =
          (await this.#examineOwnWrites(reported)) || (await this.#takeInReportedEdits(reported));
      } catch (error) {
        log.warn(
          { err: error, outcome: 'own-write-check-failed' },
          "Checking whether folder events were the host's own writes failed, so a full file sync pass runs",
        );
        accounted = false;
      }
      if (!accounted && !this.#scheduled) await this.#run();
    });
  }

  #reportedPaths(): ReportedPaths {
    const relPaths = [...this.#unexamined];
    return {
      relPaths,
      savedFolders: new Set(relPaths.filter((relPath) => this.#savedFolders.has(relPath))),
      observed: snapshotObserved(this.#observed),
      observedFolders: snapshotObserved(this.#observedFolders),
    };
  }

  async #takeInReportedEdits(reported: ReportedPaths): Promise<boolean> {
    try {
      return await this.#takeInEditedPages(reported);
    } catch (error) {
      log.warn(
        { err: error, outcome: 'reported-edits-intake-failed' },
        'Taking in only the pages that folder events named failed, so a full file sync pass runs',
      );
      return false;
    }
  }

  async #takeInEditedPages({
    relPaths,
    savedFolders,
    observed,
    observedFolders,
  }: ReportedPaths): Promise<boolean> {
    const { projector, root, storage, gitFence } = this.#options;
    if (relPaths.length > REPORTED_PATHS_LIMIT) return false;
    const current = await this.#intakeWithoutPass();
    if (
      typeof current === 'string' ||
      gitFence?.unchanged() === false ||
      !this.#gitKeepNewer.hasSettledHistory()
    )
      return false;
    const decisions = new Map<string, Parameters<WatcherDecisionRecorder>[0]>();
    const edited: string[] = [];
    const added: string[] = [];
    for (const relPath of relPaths) {
      if (ATOMIC_TEMP_PATH_RE.test(relPath) || savedFolders.has(relPath)) continue;
      const change = await this.#reportedChange(relPath);
      if (change === 'other') return false;
      if (change === 'came-and-went') continue;
      if (change === 'new') {
        if (added.length === EDITED_PAGES_LIMIT) return false;
        added.push(relPath);
        continue;
      }
      const own = (await this.#ownWriteDecisions([relPath], savedFolders))?.get(relPath);
      if (own !== undefined) decisions.set(relPath, own);
      else if (current.standing.has(change.pageId) || edited.length === EDITED_PAGES_LIMIT)
        return false;
      else edited.push(relPath);
    }
    const taken = new Set<string>();
    if (added.length > 0) this.#options.filter.refresh?.();
    for (const relPath of added) {
      if (!(await this.#takeInNewPage(relPath))) return false;
      taken.add(relPath);
      this.#checkedFolders?.get(posix.dirname(relPath))?.names.add(posix.basename(relPath));
    }
    for (const folder of savedFolders) {
      if (!(await this.#onlyOurSaveChanged(folder, savedFolders))) return false;
      decisions.set(folder, 'self-write-skip');
    }
    for (const relPath of edited) {
      const deadline = performance.now() + EDITED_PAGE_BUDGET_MS;
      const intake = await this.#takeIn(documentPathOfFile(relPath), deadline, 'watcher');
      if (intake.kind === 'deferred' || intake.kind === 'refused') return false;
      this.#unchanged.delete(relPath);
      if (intake.kind === 'taken-in') taken.add(relPath);
      const decision = (await this.#ownWriteDecisions([relPath], savedFolders))?.get(relPath);
      if (decision !== undefined) decisions.set(relPath, decision);
      else if (intake.kind === 'none') return false;
    }
    if (taken.size > 0) {
      const projection = await projector.drain({
        skip: (relPath) => !taken.has(relPath),
        scope: 'pages',
      });
      if (!projectedEverything(projection, current.standing)) return false;
    }
    if (!this.#gitKeepNewer.hasSettledHistory()) return false;
    const record = this.#options.recordWatcherDecision;
    for (const relPath of relPaths) {
      settleObservedEvents(
        observed,
        this.#observed,
        relPath,
        (type) =>
          type === 'delete' &&
          !decisions.has(relPath) &&
          !this.#ingestedRemovals.delete(relPath) &&
          storage.docRegistry.idForPath(documentPathOfFile(relPath)) === undefined
            ? 'self-removal-skip'
            : (decisions.get(relPath) ?? 'dispatched'),
        record,
      );
      settleObservedEvents(
        observedFolders,
        this.#observedFolders,
        relPath,
        () => decisions.get(relPath) ?? 'dispatched',
        record,
      );
    }
    const readJustNow = [...added, ...edited].map((relPath) => join(root.path, relPath));
    if (readJustNow.length > 0)
      this.#wakeAfter(RACY_READ_FOLLOW_UP_MS, () => this.#examineChanges(readJustNow));
    return true;
  }

  async #reportedChange(
    relPath: string,
  ): Promise<{ readonly pageId: string } | 'new' | 'came-and-went' | 'other'> {
    const { db, bindingId, root, storage } = this.#options;
    const path = join(root.path, relPath);
    const onDisk = await lstat(path, { bigint: true }).catch((error: unknown) => {
      if (isMissingEntry(error)) return undefined;
      throw error;
    });
    const recorded = await db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return undefined;
        const pages = tx.query<{ doc_id: string }>(
          `SELECT m.doc_id FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id
          WHERE m.workspace_id = ? AND m.rel_path = ? AND d.deleted_at IS NULL`,
          [binding.workspaceId, relPath],
        ).rows;
        const folder = posix.dirname(relPath);
        const isFolderKnown =
          folder === '.' ||
          tx.query(
            'SELECT 1 FROM local_projected_folders WHERE binding_id = ? AND rel_path = ? LIMIT 1',
            [bindingId, folder],
          ).rows.length > 0;
        if (onDisk !== undefined) return { isFolderKnown, pages, isKnown: true };
        const isLink =
          CustodyStore.fromTransaction(tx).symlinks.read(binding.workspaceId, relPath) !== null;
        const isFolder = tx
          .query<{ rel_path: string }>(
            'SELECT rel_path FROM local_projected_folders WHERE binding_id = ?',
            [bindingId],
          )
          .rows.some((folder) => portablePathKey(folder.rel_path) === portablePathKey(relPath));
        return {
          isFolderKnown,
          pages,
          isKnown: isLink || isFolder || this.recordsFileAt(tx, relPath, undefined),
        };
      },
      { mode: 'deferred' },
    );
    if (recorded === undefined) return 'other';
    if (onDisk === undefined)
      return recorded.isKnown || this.#isUntrackedName(relPath) ? 'other' : 'came-and-went';
    if (
      !onDisk.isFile() ||
      onDisk.nlink !== 1n ||
      isDatalessFile(path) ||
      !TAKEN_IN_ALONE.has(lexicalDocClass(relPath)) ||
      isGitignore(relPath) ||
      posix.basename(relPath) === SKILL_MANIFEST ||
      this.#options.holdIntake?.(relPath) === true
    )
      return 'other';
    const [page, ...others] = recorded.pages;
    if (page === undefined) return recorded.isFolderKnown ? 'new' : 'other';
    return others.length === 0 &&
      this.#options.holdDocument?.(page.doc_id) !== true &&
      storage.docRegistry.pathForId(parseDocId(page.doc_id)) === documentPathOfFile(relPath)
      ? { pageId: page.doc_id }
      : 'other';
  }

  async #takeInNewPage(relPath: string): Promise<boolean> {
    const { bindingId, db, embeds, gitFence, outsideWrites, projector, root, storage } =
      this.#options;
    if (storage.docRegistry.resolveAssetPath(relPath) !== undefined) return false;
    await this.#assertRoot();
    await this.#assertLockSaved();
    const path = documentPathOfFile(relPath);
    const binding = (
      await db.query<{ generation: string; binding_epoch: number; brain_id: string }>(
        "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [bindingId],
      )
    ).rows[0];
    if (binding === undefined) return false;
    const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
    const { operationId } = await this.#committedSoFar();
    const file = await this.#inventoryDocument(
      path,
      undefined,
      relPath,
      workspaceId,
      async () => new Map(),
    );
    if (typeof file === 'string' || !inImportScope(file, false)) return false;
    if (await this.#isFileOfPage(workspaceId, `${file.device}:${file.inode}`, file.birthNs))
      return false;
    if ((await projector.admitPublicationDestination(file, undefined)).kind !== 'unrelated')
      return false;
    if (gitFence?.unchanged() === false || (await changedSinceInventory(root, file))) return false;
    const created = await createLocalFile(
      storage,
      {
        bindingId,
        generation: binding.generation,
        bindingEpoch: binding.binding_epoch,
        projectId: binding.brain_id,
        ...this.#writerField(),
        ...this.#creditField(),
      },
      root.path,
      file,
      embeds,
      operationId,
    );
    if (typeof created !== 'number') return false;
    const docId = storage.docRegistry.idForPath(path);
    if (docId !== undefined) outsideWrites?.rememberNewFile(file, { workspaceId, docId });
    if (this.#options.recordWatcherDecision !== undefined)
      this.#ingested.set(relPath, file.signature);
    this.#options.onNamespaceChange?.({ kind: 'created', path });
    await retireUnboundResident(this.#options, path);
    return true;
  }

  arrivingFiles(): ReadonlySet<string> {
    return this.#arriving;
  }

  #isUntrackedName(relPath: string): boolean {
    const names = this.#untrackedNames;
    if (names === undefined) return false;
    if (names.has(relPath)) return true;
    const key = portablePathKey(relPath);
    for (const name of names) if (portablePathKey(name) === key) return true;
    return false;
  }

  #enqueue(operation: () => Promise<unknown>): void {
    void this.#serial(operation).catch(this.#reportFailure);
  }

  #serial<T>(work: () => T | PromiseLike<T>): Promise<T> {
    const intakeSettled = this.#nativeBacklog.at(-1)?.intake.promise;
    const next = this.#tail
      .then(() => intakeSettled)
      .then(() => {
        if (this.#gone !== undefined) throw this.#gone;
        return work();
      })
      .catch((error: unknown) => {
        throw error instanceof BrainFolderGoneError ? this.#stopForGoneFolder(error) : error;
      });
    this.#tail = next.catch(() => undefined);
    return next;
  }

  readonly #reportFailure = (error: unknown): void => {
    if (!(error instanceof BrainFolderGoneError)) this.#onError?.(error);
  };

  async #examineOwnWrites({
    relPaths,
    savedFolders,
    observed,
    observedFolders,
  }: ReportedPaths): Promise<boolean> {
    this.#forgetReports();
    if (relPaths.length === 0) return true;
    const decisions = await this.#ownWriteDecisions(relPaths, savedFolders);
    if (decisions === undefined) return false;
    const record = this.#options.recordWatcherDecision;
    for (const [relPath, decision] of decisions) {
      settleObservedEvents(observed, this.#observed, relPath, () => decision, record);
      settleObservedEvents(observedFolders, this.#observedFolders, relPath, () => decision, record);
    }
    return true;
  }

  #forgetReports(): void {
    this.#unexamined.clear();
    for (const [folder, report] of this.#savedFolders)
      if (report === 'reported') this.#savedFolders.delete(folder);
  }

  async #ownWriteDecisions(
    relPaths: readonly string[],
    savedFolders: ReadonlySet<string>,
  ): Promise<ReadonlyMap<string, Parameters<WatcherDecisionRecorder>[0]> | undefined> {
    const decisions = new Map<string, Parameters<WatcherDecisionRecorder>[0]>();
    const pages: string[] = [];
    for (const relPath of relPaths) {
      if (ATOMIC_TEMP_PATH_RE.test(relPath)) continue;
      if (lexicalDocClass(relPath) !== undefined && !isGitignore(relPath)) pages.push(relPath);
      else if (await this.#onlyOurSaveChanged(relPath, savedFolders))
        decisions.set(relPath, 'self-write-skip');
      else return undefined;
    }
    const { db, bindingId, root } = this.#options;
    const bases = await db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return undefined;
        const { workspaceId } = binding;
        const custody = CustodyStore.fromTransaction(tx);
        const found = new Map<string, SyncedFile>();
        for (const relPath of pages) {
          const mapped = tx.query<{ doc_id: string; file_identity: string | null }>(
            `SELECT m.doc_id, m.file_identity FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id
            WHERE m.workspace_id = ? AND m.rel_path = ? AND d.deleted_at IS NULL`,
            [workspaceId, relPath],
          ).rows;
          const row = mapped.length === 1 ? mapped[0] : undefined;
          const base =
            row === undefined
              ? undefined
              : custody.readBase({ workspaceId, docId: row.doc_id })?.baseBytes;
          if (row === undefined || base === undefined) return undefined;
          found.set(relPath, { bytes: base, fileIdentity: row.file_identity });
        }
        return found;
      },
      { mode: 'deferred' },
    );
    if (bases === undefined) return undefined;
    for (const [relPath, synced] of bases) {
      const entry = await syncedFileOnDisk(join(root.path, relPath), synced);
      if (entry === undefined) return undefined;
      decisions.set(
        relPath,
        this.#ingested.get(relPath) === fileSignature(entry) ? 'dispatched' : 'self-write-skip',
      );
    }
    return decisions;
  }

  async #onlyOurSaveChanged(relPath: string, savedFolders: ReadonlySet<string>): Promise<boolean> {
    const checked = this.#checkedFolders?.get(relPath);
    if (checked === undefined || !savedFolders.has(relPath)) return false;
    const root = this.#options.root.path;
    const path = join(root, relPath);
    try {
      const onDisk = await lstat(path, { bigint: true });
      if (!holdsRecordedFolder(brainFolderIdentity(onDisk, root), checked.identity)) return false;
      if (!(await spelledOnDisk(path))) return false;
      const names = lastingNames(await readdir(path));
      return (
        names.size === checked.names.size && [...names].every((name) => checked.names.has(name))
      );
    } catch {
      return false;
    }
  }

  async #committedPathsMatchDisk(standing: ReadonlySet<string>): Promise<boolean> {
    const { db, bindingId, root } = this.#options;
    const expected = await db.transaction(
      (tx) => {
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return undefined;
        const { workspaceId } = binding;
        const custody = CustodyStore.fromTransaction(tx);
        if (custody.listPublications(workspaceId).some(({ key }) => !standing.has(key.docId)))
          return undefined;
        const pending = tx
          .query<{ doc_id: string; rel_path: string; deleted_at: number | null }>(
            `SELECT o.doc_id, o.rel_path, d.deleted_at FROM local_projection_obligations o
          JOIN docs d ON d.doc_id = o.doc_id
          WHERE o.binding_id = ? AND o.generation = ? AND o.binding_epoch = ?
            AND o.settled_at IS NULL AND o.superseded_by IS NULL`,
            [bindingId, binding.generation, binding.bindingEpoch],
          )
          .rows.filter(
            (row) =>
              !standing.has(row.doc_id) &&
              (row.deleted_at !== null || this.#excluded.get(row.doc_id) !== row.rel_path),
          );
        const onDisk = new Map<string, SyncedFile | null>();
        for (const docId of new Set(pending.map((row) => row.doc_id))) {
          if (this.#excluded.has(docId)) return undefined;
          const key = { workspaceId, docId };
          const mapping = custody.readMapping(key);
          const base = custody.readBase(key)?.baseBytes;
          if (mapping === null) continue;
          if (
            base === undefined ||
            !pageInScope(this.#options.filter, documentPathOfFile(mapping.relPath))
          )
            return undefined;
          onDisk.set(mapping.relPath, { bytes: base, fileIdentity: mapping.fileIdentity ?? null });
        }
        for (const { rel_path } of pending) if (!onDisk.has(rel_path)) onDisk.set(rel_path, null);
        return onDisk;
      },
      { mode: 'deferred' },
    );
    if (expected === undefined) return false;
    for (const [relPath, synced] of expected) {
      const path = join(root.path, relPath);
      const matches =
        synced === null
          ? await nothingOnDisk(path)
          : (await syncedFileOnDisk(path, synced)) !== undefined;
      if (!matches) return false;
    }
    return true;
  }

  #pagesEditedInPlace(
    mayWrite: (relPath: string, operationId: number) => boolean,
  ): Promise<ReadonlyMap<string, SyncedFile>> {
    const { db, bindingId } = this.#options;
    return db.transaction(
      (tx) => {
        const edited = new Map<string, SyncedFile>();
        const binding = activeBinding(tx, bindingId);
        if (binding === undefined) return edited;
        const { workspaceId } = binding;
        const custody = CustodyStore.fromTransaction(tx);
        const pages = tx.query<{
          rel_path: string;
          doc_id: string;
          file_identity: string | null;
          operation_id: number;
        }>(
          `SELECT o.rel_path, o.doc_id, m.file_identity, MAX(o.operation_id) AS operation_id
          FROM local_projection_obligations o
          LEFT JOIN doc_mapping m ON m.workspace_id = ? AND m.doc_id = o.doc_id
          WHERE o.binding_id = ? AND o.generation = ? AND o.binding_epoch = ?
            AND o.settled_at IS NULL AND o.superseded_by IS NULL
          GROUP BY o.rel_path
          HAVING MIN(m.rel_path IS o.rel_path) = 1 AND MAX(o.deleted) = 0`,
          [workspaceId, bindingId, binding.generation, binding.bindingEpoch],
        ).rows;
        for (const { rel_path, doc_id, file_identity, operation_id } of pages) {
          if (!mayWrite(rel_path, operation_id)) continue;
          const key = { workspaceId, docId: doc_id };
          const base = custody.readBase(key)?.baseBytes;
          if (base !== undefined && custody.readConflicts(key).length === 0)
            edited.set(rel_path, { bytes: base, fileIdentity: file_identity });
        }
        return edited;
      },
      { mode: 'deferred' },
    );
  }

  async #onlyHostWrites(
    files: readonly ImportedFile[],
    contentsOf: (file: ImportedFile) => ImportedFile,
    byPath: ReadonlyMap<
      string,
      {
        readonly doc_id: string;
        readonly deleted_at: number | null;
        readonly file_identity: string | null;
      }
    >,
    workspaceId: string,
  ): Promise<boolean> {
    const synced: { readonly file: ImportedFile; readonly docId: string }[] = [];
    for (const file of files) {
      const mapping = byPath.get(file.relPath);
      if (
        mapping === undefined ||
        mapping.deleted_at !== null ||
        mapping.file_identity !== `${file.device}:${file.inode}`
      )
        return false;
      synced.push({ file, docId: mapping.doc_id });
    }
    if (synced.length === 0) return true;
    return this.#options.storage.transactCanonical((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      return synced.every(({ file: entry, docId }) => {
        const file = contentsOf(entry);
        const key = { workspaceId, docId };
        const published = custody.readAcknowledgedFile(key);
        const base = custody.readBase(key);
        return (
          published !== null &&
          base !== null &&
          published.fileIdentity === `${file.device}:${file.inode}` &&
          published.size === file.bytes.byteLength &&
          published.mtimeNs === file.modifiedNs &&
          published.ctimeNs === file.changedNs &&
          equalPublicationBytes(base.baseBytes, file.bytes)
        );
      });
    });
  }

  #readOutside(
    tx: BrainTransaction,
    file: ImportedFile,
    proposal: LocalFileProposal,
    site: 'watcher' | 'before-agent-write' | 'agent-write' = 'watcher',
    renamedFrom?: string,
  ): LocalFileDecision | undefined {
    const { outsideWrites } = this.#options;
    const ready = outsideWrites ? outsideWrites.observe(tx, file, proposal, renamedFrom) : proposal;
    if (ready === undefined && site !== 'before-agent-write') return undefined;
    const saves = [...this.#waitingAgentWrites].filter(({ id }) => id === proposal.docId);
    const baseBytes = saves.length === 0 ? 0 : syncedSize(tx, proposal);
    const decision = reconcileLocalFile(
      tx,
      ready ?? { ...proposal, keepNewer: { exempt: () => true } },
      this.#options.embeds,
      this.#options.rendersAsBaseline,
      site === 'watcher' ? 'watcher' : 'agent-write',
    );
    if (decision.kind === 'accepted') {
      const taken = takeInOf([decision], { baseBytes, diskBytes: file.bytes.byteLength });
      for (const save of saves) save.atSave = bothTakeIns(save.atSave, taken);
    }
    return decision;
  }

  recheckDocuments(paths: readonly DocumentPath[]): Promise<{ checked: number; found: number }> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const { db, storage, root, filter, bindingId, projector, publishResident, gitFence } =
        this.#options;
      const unique = new Set(paths);
      filter.refresh?.();
      await this.#assertRoot();
      const observedGit = gitFence?.observe();
      if (observedGit?.kind === 'busy') {
        log.debug(
          { requested: unique.size, checked: 0, fenceReasons: observedGit.reasons.length },
          'Targeted refresh held by Git',
        );
        return { checked: 0, found: 0 };
      }
      try {
        gitFence?.assertUnchanged();
      } catch (error) {
        if (!(error instanceof GitTransitionDuringPass)) throw error;
        log.debug(
          { requested: unique.size, checked: 0 },
          'Targeted refresh held by a Git transition',
        );
        return { checked: 0, found: 0 };
      }
      await this.#assertLockSaved();
      const keepNewer = this.#gitKeepNewer.refresh();
      const binding = (
        await db.query<{ generation: string; binding_epoch: number }>(
          "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
          [bindingId],
        )
      ).rows[0];
      if (binding === undefined) throw new Error('Local file sync binding is not active');
      const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
      const mappings = (
        await db.query<{ doc_id: string; rel_path: string; deleted_at: number | null }>(
          'SELECT m.doc_id, m.rel_path, d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ?',
          [workspaceId],
        )
      ).rows;
      const mappingsByDoc = new Map(mappings.map((mapping) => [mapping.doc_id, mapping]));
      const refreshConflicts = new Map(this.#refreshConflicts);
      let found = 0;
      let skippedInventory = 0;
      let newConflicts = 0;
      const causes = {
        'document-identity-changed': 0,
        'invalid-utf8': 0,
        'conflict-markers': 0,
        stale: 0,
        'unstable-inventory': 0,
        'changed-after-inventory': 0,
      };
      const skipped = { unmapped: 0, held: 0, notAdmitted: 0, unchanged: 0, stale: 0, conflict: 0 };
      const selected = new Set<string>();
      const ready: { readonly id: ReturnType<typeof parseDocId>; readonly file: ImportedFile }[] =
        [];
      for (const documentPath of unique) {
        const id = storage.docRegistry.idForPath(documentPath);
        if (id === undefined) {
          skipped.unmapped++;
          continue;
        }
        const mapping = mappingsByDoc.get(id);
        if (mapping === undefined || mapping.deleted_at !== null) {
          refreshConflicts.delete(id);
          skipped.unmapped++;
          continue;
        }
        const status = await LocalProjectionJournal.status(db, bindingId, id);
        if (
          status.state === 'paused' ||
          status.state === 'pending' ||
          status.state === 'conflict'
        ) {
          refreshConflicts.delete(id);
          skipped.held++;
          continue;
        }
        if (
          this.#options.holdIntake?.(mapping.rel_path) === true ||
          this.#options.holdDocument?.(mapping.doc_id) === true
        ) {
          refreshConflicts.delete(id);
          skipped.held++;
          continue;
        }
        const current = await this.#inventoryDocument(
          documentPath,
          id,
          mapping.rel_path,
          workspaceId,
          async () => mappingsByDoc,
        );
        if (current === 'unstable') {
          refreshConflicts.delete(id);
          skippedInventory++;
          causes['unstable-inventory']++;
          continue;
        }
        if (current === 'absent') {
          refreshConflicts.delete(id);
          skipped.notAdmitted++;
          continue;
        }
        ready.push({ id, file: current });
      }
      let compared = 0;
      for (const { id, file } of ready) {
        gitFence?.assertUnchanged();
        await this.#assertRoot();
        if (await changedSinceInventory(root, file)) {
          refreshConflicts.delete(id);
          skippedInventory++;
          causes['changed-after-inventory']++;
          continue;
        }
        const decision = await storage.transactCanonical((tx): LocalFileDecision | undefined => {
          const doc = tx.query<{ current_epoch: string }>(
            'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
            [id],
          ).rows[0];
          if (doc === undefined) return { kind: 'stale' };
          return this.#readOutside(
            tx,
            file,
            localFileProposal(
              tx,
              {
                bindingId,
                generation: binding.generation,
                bindingEpoch: binding.binding_epoch,
                ...this.#writerField(),
                ...this.#creditField(),
              },
              id,
              doc.current_epoch,
              file,
              keepNewer,
            ),
          );
        });
        if (decision === undefined) {
          skipped.held++;
          this.nudge();
          continue;
        }
        compared++;
        if (decision.kind === 'conflict') {
          skipped.conflict++;
          causes[decision.reason]++;
          if (decision.reason !== 'document-identity-changed') {
            const observation = JSON.stringify([
              workspaceId,
              file.relPath,
              file.signature,
              file.contentHash,
            ]);
            if (refreshConflicts.get(id) !== observation) newConflicts++;
            refreshConflicts.delete(id);
            refreshConflicts.set(id, observation);
            if (refreshConflicts.size > OBSERVED_PATH_CAPACITY) {
              const oldest = refreshConflicts.keys().next().value;
              if (oldest !== undefined) refreshConflicts.delete(oldest);
            }
          } else {
            refreshConflicts.delete(id);
            newConflicts++;
          }
          continue;
        }
        refreshConflicts.delete(id);
        if (decision.kind !== 'accepted') {
          skipped[decision.kind]++;
          if (decision.kind === 'stale') causes.stale++;
          continue;
        }
        selected.add(file.relPath);
        found++;
        await publishResident(id, decision);
      }
      if (selected.size > 0) {
        gitFence?.assertUnchanged();
        const skip = (path: string) => !selected.has(path);
        const recovered = await projector.recoverOwnedPublications({ skip });
        const projected = await projector.drain({ skip, scope: 'pages' });
        if (projected.waitingForWriter !== undefined) this.nudge();
        const replaced = heldFolderPaths(recovered, projected);
        const unwritten = [
          ...(recovered.failedPublications ?? []),
          ...(projected.failedPublications ?? []),
        ];
        if (
          recovered.fenced ||
          projected.fenced ||
          recovered.stopped ||
          projected.stopped ||
          projected.unconfirmedMissing !== undefined ||
          projected.conflicts.length > 0 ||
          replaced.length > 0 ||
          unwritten.length > 0
        ) {
          const reasons = [
            ...(recovered.fenced ? ['recovery fenced'] : []),
            ...(projected.fenced ? ['projection fenced'] : []),
            ...(recovered.stopped || projected.stopped ? ['projection stopped for shutdown'] : []),
            ...(projected.unconfirmedMissing ?? []).map(
              (id) => `${this.#pathOf(id)} missing until the folder is checked`,
            ),
            ...projected.conflicts.map((id) => `conflicting document ${id}`),
            ...replaced.map((path) => describeHeldFolder(path, recovered, projected)),
            ...unwritten.map(
              (failed) => `${failed.relPath} not written (${describePublicationFailure(failed)})`,
            ),
          ];
          log.warn(
            { requested: unique.size, checked: compared, found, reasonCount: reasons.length },
            'Targeted refresh did not settle',
          );
          throw new Error(`Requested document publication did not settle: ${reasons.join(', ')}`);
        }
      }
      const summary = {
        requested: unique.size,
        checked: compared,
        found,
        ...skipped,
        skippedInventory,
        causes,
      };
      const notAccepted = skippedInventory + skipped.stale + skipped.conflict;
      const outcome =
        notAccepted > 0
          ? found > 0
            ? 'partial'
            : 'not-accepted'
          : found > 0
            ? 'imported'
            : skipped.unmapped + skipped.held + skipped.notAdmitted > 0
              ? 'skipped'
              : 'unchanged';
      if (skippedInventory + skipped.stale + newConflicts > 0)
        log.warn({ ...summary, outcome }, 'Targeted refresh left requested documents unapplied');
      else if (notAccepted > 0)
        log.debug({ ...summary, outcome }, 'Targeted refresh left requested documents unapplied');
      else if (found > 0)
        log.info({ ...summary, outcome }, 'Targeted refresh imported outside changes');
      else log.debug({ ...summary, outcome }, 'Targeted refresh completed without an import');
      this.#refreshConflicts = refreshConflicts;
      return { checked: compared, found };
    });
  }

  #matchesSavedFile(
    tx: BrainTransaction,
    workspaceId: string,
    relPath: string,
    stat: BigIntStats,
  ): boolean {
    const identity = `${stat.dev}:${stat.ino}`;
    const row = tx.query<{
      doc_id: string;
      file_modified_at: number | null;
      content_modified_at: number;
    }>(
      `SELECT m.doc_id, m.file_modified_at, d.content_modified_at
       FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id
       JOIN base_content b ON b.workspace_id = m.workspace_id AND b.doc_id = m.doc_id
       WHERE m.workspace_id = ? AND m.rel_path = ? AND m.file_identity = ?
         AND d.deleted_at IS NULL AND length(b.base_bytes) = ?`,
      [workspaceId, relPath, identity, Number(stat.size)],
    ).rows[0];
    if (!row) return false;
    const modified = statMtimeMs(stat);
    if (row.file_modified_at !== null)
      return Math.abs(row.file_modified_at - modified) <= PROVIDER_TIME_PRECISION_MS;
    const saved = CustodyStore.fromTransaction(tx).readAcknowledgedFile({
      workspaceId,
      docId: row.doc_id,
    });
    if (!saved) return row.content_modified_at === Number(stat.mtimeMs);
    return (
      Math.abs(statMtimeMs({ mtimeNs: BigInt(saved.mtimeNs) }) - modified) <=
      PROVIDER_TIME_PRECISION_MS
    );
  }

  async #downloadPages(
    workspaceId: string,
    pages: ReadonlyMap<string, BigIntStats>,
  ): Promise<void> {
    this.#possibleAssets.clear();
    if (pages.size === 0) {
      this.#pageDownloads.update(pages, this.#clock.monotonicNow());
      return;
    }
    const needed = new Map<string, BigIntStats>();
    const writes = new Set<string>();
    await this.#options.db.transaction(
      (tx) => {
        for (const { rel_path } of tx.query<{ rel_path: string }>(
          `SELECT m.rel_path FROM local_projection_obligations o
             JOIN doc_mapping m ON m.doc_id = o.doc_id AND m.workspace_id = ?
             WHERE o.binding_id = ? AND o.settled_at IS NULL AND o.superseded_by IS NULL`,
          [workspaceId, this.#options.bindingId],
        ).rows)
          writes.add(rel_path);
        const { docRegistry } = this.#options.storage;
        for (const [path, stat] of pages) {
          const write = writes.has(path);
          if (!write && this.#matchesSavedFile(tx, workspaceId, path, stat)) continue;
          const page =
            write ||
            docRegistry.idForPath(documentPathOfFile(path)) !== undefined ||
            (isPagePath(path) &&
              stat.size <= DOCUMENT_OPEN_BYTE_LIMIT &&
              !docRegistry.resolveAssetPath(path));
          if (page) needed.set(path, stat);
          else this.#possibleAssets.set(path, stat);
        }
      },
      { mode: 'deferred' },
    );
    this.#pageDownloads.update(needed, this.#clock.monotonicNow(), writes);
    await this.#fillDownloads(this.#pageDownloads);
  }

  async downloadAssets(files: ReadonlyMap<string, BigIntStats>): Promise<void> {
    const needed = this.#possibleAssets.size ? new Map([...files, ...this.#possibleAssets]) : files;
    this.#assetDownloads.update(needed, this.#clock.monotonicNow());
    await this.#fillDownloads(this.#assetDownloads);
  }

  async #fillDownloads(queue: DownloadQueue): Promise<void> {
    const { active, attempts } = queue;
    const pages = queue === this.#pageDownloads;
    while (
      this.#wakeable() &&
      this.#assetDownloads.active.size + this.#pageDownloads.active.size < MAX_DOWNLOADS
    ) {
      if (!pages && active.size >= MAX_ASSET_DOWNLOADS) return;
      if (
        pages &&
        this.#assetDownloads.waiting.length &&
        active.size >= MAX_DOWNLOADS - MAX_ASSET_DOWNLOADS
      )
        return;
      const next = queue.waiting.shift();
      if (!next) return;
      const { path, stat } = next;
      if (active.has(path)) continue;
      active.add(path);
      let started = false;
      const absolute = join(this.#options.root.path, path);
      try {
        await using file = await open(absolute, READ_WITHOUT_WAITING);
        const current = await file.stat({ bigint: true });
        if (
          current.dev !== stat.dev ||
          current.ino !== stat.ino ||
          current.size !== stat.size ||
          !isDatalessFile(absolute) ||
          (pages
            ? !pageInScope(this.#options.filter, documentPathOfFile(path))
            : this.#options.filter.isExcludedByIgnoreFiles?.(path, {
                includeBuiltinPaths: true,
              }) !== false) ||
          !this.#wakeable()
        )
          continue;
        const budget = !pages
          ? Math.min(
              MAX_TIMER_MS,
              Math.max(
                attempts.get(path)?.budget ?? 0,
                DOWNLOAD_TIMEOUT_MS + Math.ceil(Number(current.size) / ASSET_BYTES_PER_MS),
              ),
            )
          : DOWNLOAD_TIMEOUT_MS;
        const attempt = { at: this.#clock.monotonicNow(), budget };
        attempts.set(path, attempt);
        const reader = spawn('/bin/dd', ['bs=65536'], {
          stdio: [file.fd, 'ignore', 'ignore'],
          signal: this.#waits.signal,
          killSignal: 'SIGKILL',
        });
        started = true;
        const timeout = this.#wakeAfter(budget, () => {
          if (!pages) attempt.budget *= 2;
          reader.kill('SIGKILL');
        });
        reader.on('error', (err) => log.debug({ err, path }, 'Download interrupted'));
        reader.once('close', (code, signal) => {
          this.#clock.clearTimeout(timeout);
          active.delete(path);
          if (code !== 0) log.debug({ path, code, signal }, 'A download ended without its file');
          else {
            if (pages) void this.#fillDownloads(queue).catch(this.#reportFailure);
            this.#schedule?.();
          }
        });
        reader.unref();
      } catch (err) {
        log.debug({ err, path }, 'Could not start download');
      } finally {
        if (!started) active.delete(path);
      }
    }
  }

  async #inventoryDocument(
    path: DocumentPath,
    id: DocId | undefined,
    target: string,
    workspaceId: string,
    mappingsByDoc: () => Promise<ReadonlyMap<string, DocMappingRow>>,
  ): Promise<ImportedFile | 'absent' | 'unstable'> {
    const { root, storage, filter } = this.#options;
    const names = new InventoryNames();
    const isRival = (relPath: string): boolean =>
      id === undefined &&
      relPath !== path &&
      names.of(relPath).namespaceKey === names.of(target).namespaceKey;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        let current: ImportedFile | undefined;
        let unread = false;
        const view = filter.createWalkSnapshot?.() ?? filter;
        for await (const file of inventoryImportedDocs(
          root,
          {
            wasReadAsIgnoreFile: (path) => view.wasReadAsIgnoreFile?.(path) === true,
            isSkillFolderFile: (path) => view.isSkillFolderFile?.(path) === true,
            isExcluded: (relPath, options) =>
              (relPath !== path && !isRival(relPath)) || view.isExcluded(relPath, options),
            isDirExcluded: (path) =>
              !(target.startsWith(`${path}/`) || isRival(path)) || view.isDirExcluded(path),
          },
          {
            names,
            encoding: 'bytes',
            holdAlias: async (path, entry) =>
              (await ownedPublicationAliasDocId(
                root,
                storage,
                workspaceId,
                await mappingsByDoc(),
                path,
                entry,
              )) === id,
            onHeldName: (...[, hazard]) => {
              unread ||= hazard === 'unreadable' || hazard === 'file-type';
            },
          },
        ))
          if (file.relPath === target) current = file;
        return current ?? (unread ? 'unstable' : 'absent');
      } catch (error) {
        if (!(error instanceof InventoryChangedError)) throw error;
        if (attempt < 2) await setImmediate();
      }
    }
    return 'unstable';
  }

  async takeInClearedPage(
    path: DocumentPath,
    access: 'read' | 'write',
    budgetMs: number,
  ): Promise<boolean> {
    const { root, storage, filter, outsideWrites } = this.#options;
    const id = storage.docRegistry.idForPath(path);
    if (id === undefined || isSystemDoc(path) || lexicalDocClass(path) !== 'markdown') return false;
    if (!outsideWrites?.waitingOnEmpty(id)) {
      if (access === 'read' || !pageInScope(filter, path)) return false;
      const file = await lstat(join(root.path, path)).catch(() => undefined);
      if (file?.size !== 0 || !file.isFile() || file.nlink !== 1) return false;
    }
    const intake = await this.takeInBeforeAgentWrite(path, budgetMs);
    return intake.kind === 'taken-in' || (access === 'read' && intake.kind === 'none');
  }

  takeInBeforeAgentWrite(path: DocumentPath, budgetMs: number): Promise<AgentWriteIntake> {
    return this.#agentWriteWork(
      budgetMs,
      DEFERRED,
      'finish',
      { stage: 'before-commit', path },
      (deadline) => this.#takeIn(path, deadline, 'before-agent-write'),
      async () =>
        this.#passRunning && (await this.#holdsLastSyncedText(path)) ? NOTHING_TAKEN_IN : undefined,
    ).catch((error: unknown) => {
      if (!(error instanceof LocalFileSyncClosedError || error instanceof BrainFolderGoneError))
        log.warn(
          { err: error, stage: 'before-commit', 'doc.name': path },
          'A tool went ahead without taking its file in first',
        );
      return DEFERRED;
    });
  }

  async settleAfterAgentWrite(
    path: DocumentPath,
    options: { readonly intake: boolean; readonly budgetMs: number },
  ): Promise<AgentWriteSettle> {
    const until = performance.now() + options.budgetMs;
    let intake = options.intake;
    let waiting: WaitingForWriter | undefined;
    for (;;) {
      const remaining = until - performance.now();
      if (remaining <= 0) return SAVE_LATE;
      const answer = await this.#agentWriteWork<AgentWriteSettle | WaitingForWriter>(
        remaining,
        SAVE_LATE,
        'answer',
        { stage: 'after-commit', path },
        (deadline) => this.#settleAgentWrite(path, intake, deadline, waiting),
        async (deadline) =>
          !intake &&
          this.#options.storage.docRegistry.idForPath(path) !== undefined &&
          (await this.#writtenDuringPass([path], deadline))
            ? { saved: true }
            : undefined,
      );
      if ('saved' in answer) return answer;
      if (answer.delayMs >= until - performance.now()) return SAVE_WRITING;
      waiting = answer;
      this.#waitingAgentWrites.add(answer);
      try {
        await this.#sleepUntilStopped(answer.delayMs);
      } finally {
        this.#waitingAgentWrites.delete(answer);
      }
      intake = true;
    }
  }

  async settleExecWrites(
    paths: readonly DocumentPath[],
    budgetMs: number,
  ): Promise<ReadonlyMap<DocumentPath, AgentWriteSettle>> {
    const [first] = paths;
    if (first === undefined) return new Map();
    const results = await this.#agentWriteWork(
      budgetMs,
      undefined,
      'answer',
      { stage: 'after-commit', path: first },
      async () => this.#waitingWrites(paths, await this.#projectCommitted()),
      async (deadline) =>
        (await this.#writtenDuringPass(paths, deadline)) ? new Map() : undefined,
    );
    return results ?? this.#waitingWrites(paths, undefined);
  }

  async #waitingWrites(paths: readonly DocumentPath[], pass: LocalFileSyncPass | undefined) {
    const waiting = new Map<DocumentPath, AgentWriteSettle>();
    const { storage, db, bindingId } = this.#options;
    for (const path of paths) {
      const id = storage.docRegistry.idForPath(path);
      if (id === undefined) continue;
      const status = await LocalProjectionJournal.status(db, bindingId, id);
      if (status.state === 'settled' || status.state === 'unbound') continue;
      if (pass === undefined) {
        waiting.set(path, SAVE_LATE);
        continue;
      }
      const projection = await this.#projectDocument(id, { pass, revision: status.revision });
      waiting.set(path, await this.#saveResult(id, status, projection));
    }
    return waiting;
  }

  #agentWriteWork<T>(
    budgetMs: number,
    expired: T,
    once: 'finish' | 'answer',
    trace: { readonly stage: 'before-commit' | 'after-commit'; readonly path: DocumentPath },
    work: (deadline: number) => Promise<T>,
    beforeItsTurn: (deadline: number) => Promise<T | undefined>,
  ): Promise<T> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    const deadline = performance.now() + budgetMs;
    let state: 'waiting' | 'running' | 'abandoned' = 'waiting';
    const next = this.#serial(() => {
      if (state === 'abandoned') return expired;
      state = 'running';
      return work(deadline);
    });
    return new Promise<T>((resolve, reject) => {
      let answered = false;
      const answer = (value: T): void => {
        answered = true;
        resolve(value);
      };
      const timer = setTimeout(() => {
        if (state === 'waiting') state = 'abandoned';
        else if (once === 'finish') return;
        answer(expired);
      }, budgetMs);
      timer.unref?.();
      beforeItsTurn(deadline).then(
        (value) => {
          if (value === undefined || state !== 'waiting') return;
          state = 'abandoned';
          clearTimeout(timer);
          answer(value);
        },
        (error: unknown) =>
          log.debug(
            { err: error, stage: trace.stage, 'doc.name': trace.path },
            'Agent write file work could not be answered before its turn',
          ),
      );
      next.then(
        (value) => {
          clearTimeout(timer);
          answer(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          if (answered)
            log.warn(
              { err: error, stage: trace.stage, 'doc.name': trace.path },
              'Agent write file work failed after its answer',
            );
          else reject(error);
        },
      );
    });
  }

  async #writtenDuringPass(paths: readonly DocumentPath[], deadline: number): Promise<boolean> {
    if (!this.#passRunning) return false;
    const pages = paths.flatMap((path) => {
      const id = this.#options.storage.docRegistry.idForPath(path);
      return id === undefined ? [] : [{ id, path }];
    });
    for (const { id } of pages) if (!(await this.#settleAppends(id, deadline))) return false;
    const isWritten = () => this.#areWritten(pages);
    return (
      (await isWritten()) ||
      this.#endOfSaveDuringPass({
        isWritten,
        canBeWritten: () => this.#keepTheirPaths(pages),
        deadline,
      })
    );
  }

  #endOfSaveDuringPass(save: Omit<SaveDuringPass, 'end'>): Promise<boolean> {
    if (!this.#passRunning) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.#savesDuringPass.add({ ...save, end: resolve });
    this.#saveArrived = true;
    return promise;
  }

  async #areWritten(pages: readonly PageOfSave[]): Promise<boolean> {
    const { db, bindingId } = this.#options;
    for (const { id } of pages) {
      const { state } = await LocalProjectionJournal.status(db, bindingId, id);
      if (state !== 'settled' && state !== 'unbound') return false;
    }
    return this.#keepTheirPaths(pages);
  }

  #keepTheirPaths(pages: readonly PageOfSave[]): boolean {
    return pages.every(({ id, path }) => this.#options.storage.docRegistry.idForPath(path) === id);
  }

  async #endAnsweredSaves(): Promise<void> {
    for (const save of this.#savesDuringPass) {
      const isWritten = await save.isWritten();
      if (!isWritten && save.canBeWritten() && performance.now() < save.deadline) continue;
      this.#savesDuringPass.delete(save);
      save.end(isWritten);
    }
  }

  async #holdsLastSyncedText(path: DocumentPath): Promise<boolean> {
    const { db, storage, bindingId, root, outsideWrites, gitFence } = this.#options;
    const id = storage.docRegistry.idForPath(path);
    if (id === undefined || outsideWrites?.waitingOnEmpty(id) || outsideWrites?.holds(id))
      return false;
    const synced = await db.transaction(
      (tx) => {
        const workspaceId = activeBinding(tx, bindingId)?.workspaceId;
        if (workspaceId === undefined) return undefined;
        const key = { workspaceId, docId: id };
        const custody = CustodyStore.fromTransaction(tx);
        const mapping = custody.readMapping(key);
        const base = custody.readBase(key);
        return mapping !== null &&
          base !== null &&
          documentPathOfFile(mapping.relPath) === path &&
          custody.readPublication(key) === null &&
          custody.readConflicts(key).length === 0
          ? {
              relPath: mapping.relPath,
              file: { bytes: base.baseBytes, fileIdentity: mapping.fileIdentity ?? null },
            }
          : undefined;
      },
      { mode: 'deferred' },
    );
    return (
      synced !== undefined &&
      gitFence?.unchanged() !== false &&
      (await stillHoldsSynced(join(root.path, synced.relPath), synced.file))
    );
  }

  async #assertLockSaved(): Promise<void> {
    if (!((await this.#options.gitFence?.persisted()) ?? true)) throw new LockNotSaved();
  }

  async #takeInHiddenTexts(
    binding: Pick<LocalFileBinding, 'bindingId' | 'generation' | 'bindingEpoch'>,
    pages: readonly HeldPage[],
    publishResident: LocalFileSyncOptions['publishResident'],
  ): Promise<readonly { readonly relPath: string; readonly decision: AcceptedDecision }[]> {
    const { storage, root, embeds, rendersAsBaseline, gitFence } = this.#options;
    const taken: { relPath: string; decision: AcceptedDecision }[] = [];
    for (const { docId, relPath, record } of pages) {
      gitFence?.assertUnchanged();
      const id = parseDocId(docId);
      const intake = await storage
        .transactCanonical((tx) =>
          takeInHiddenText(
            tx,
            root.path,
            { ...binding, ...this.#writerField(), ...this.#creditField() },
            id,
            { lastRecord: record, refusedBefore: this.#refusedHiddenTexts.get(docId) },
            embeds,
            rendersAsBaseline,
          ),
        )
        .catch((error: unknown) => {
          if (error instanceof HiddenTextRefused)
            this.#refusedHiddenTexts.set(docId, error.attempt);
          else keepToItsPage(error);
          return WAITS;
        });
      if (intake.kind === 'waits') continue;
      if (record !== undefined) this.#publicationsToRead.delete(record.id);
      if (intake.kind === 'none') continue;
      this.#refusedHiddenTexts.delete(docId);
      if (intake.decision?.kind === 'accepted') {
        taken.push({ relPath, decision: intake.decision });
        await publishResident(docId, intake.decision);
      }
      if (intake.leftOver !== undefined) await tracedRm(intake.leftOver).catch(keepToItsPage);
    }
    return taken;
  }

  async #takeIn(
    documentPath: DocumentPath,
    deadline: number,
    site: 'watcher' | 'before-agent-write' | 'agent-write' = 'agent-write',
  ): Promise<AgentWriteIntake> {
    const { db, storage, root, filter, bindingId, projector, publishResident, gitFence } =
      this.#options;
    const id = storage.docRegistry.idForPath(documentPath);
    if (id === undefined) return NOTHING_TAKEN_IN;
    filter.refresh?.();
    await this.#assertRoot();
    const observedGit = await this.#observeGitWithin(deadline);
    if (observedGit?.kind === 'busy') return DEFERRED;
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return DEFERRED;
      throw error;
    }
    await this.#assertLockSaved();
    const keepNewer = this.#gitKeepNewer.refresh();
    const binding = (
      await db.query<{ generation: string; binding_epoch: number }>(
        "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [bindingId],
      )
    ).rows[0];
    if (binding === undefined) return DEFERRED;
    const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
    const mapping = (
      await db.query<DocMappingRow>(
        'SELECT m.rel_path, d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ? AND m.doc_id = ?',
        [workspaceId, id],
      )
    ).rows[0];
    if (mapping === undefined || mapping.deleted_at !== null) return NOTHING_TAKEN_IN;
    if (!pageInScope(filter, documentPathOfFile(mapping.rel_path))) return NOTHING_TAKEN_IN;
    if ((await LocalProjectionJournal.status(db, bindingId, id)).state === 'paused')
      return DEFERRED;
    if (!(await this.#settleAppends(id, deadline))) return DEFERRED;
    const recovered = await projector.recoverOwnedPublications({
      skip: (path) => path !== mapping.rel_path,
    });
    if (recovered.fenced || recovered.stopped) return DEFERRED;
    let allMappings: Promise<ReadonlyMap<string, DocMappingRow>> | undefined;
    const file = await this.#inventoryDocument(
      documentPath,
      id,
      mapping.rel_path,
      workspaceId,
      () => {
        allMappings ??= db
          .query<DocMappingRow & { doc_id: string }>(
            'SELECT m.doc_id, m.rel_path, d.deleted_at FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ?',
            [workspaceId],
          )
          .then(({ rows }) => new Map(rows.map((row) => [row.doc_id, row])));
        return allMappings;
      },
    );
    if (file === 'absent') return NOTHING_TAKEN_IN;
    if (file === 'unstable') return DEFERRED;
    if (site === 'watcher' && !isUtf8(file.bytes))
      return { kind: 'refused', reason: 'invalid-utf8' };
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return DEFERRED;
      throw error;
    }
    await this.#assertRoot();
    if (await changedSinceInventory(root, file)) return DEFERRED;
    let baseBytes = 0;
    const decision = await storage.transactCanonical((tx): LocalFileDecision | undefined => {
      const doc = tx.query<{ current_epoch: string }>(
        'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
        [id],
      ).rows[0];
      if (doc === undefined) return { kind: 'stale' };
      baseBytes =
        CustodyStore.fromTransaction(tx).readBase({ workspaceId, docId: id })?.baseBytes
          .byteLength ?? 0;
      return this.#readOutside(
        tx,
        file,
        localFileProposal(
          tx,
          {
            bindingId,
            generation: binding.generation,
            bindingEpoch: binding.binding_epoch,
            ...this.#writerField(),
            ...this.#creditField(),
          },
          id,
          doc.current_epoch,
          file,
          keepNewer,
        ),
        site,
      );
    });
    if (decision === undefined) {
      this.nudge();
      return DEFERRED;
    }
    const publishTakenIn = (docId: string, accepted: AcceptedDecision): Promise<void> =>
      publishResident(docId, accepted).catch((error: unknown) => {
        log.warn(
          { err: error, stage: 'publish-resident', 'doc.name': documentPath },
          'A page took its file in, but publishing the take-in to the live document failed',
        );
        if (site === 'watcher') throw error;
      });
    const readHiddenText = async (): Promise<readonly AcceptedDecision[] | 'git-moved'> => {
      try {
        const taken = await this.#takeInHiddenTexts(
          { bindingId, generation: binding.generation, bindingEpoch: binding.binding_epoch },
          [{ docId: id, relPath: mapping.rel_path }],
          publishTakenIn,
        );
        return taken.map((page) => page.decision);
      } catch (error) {
        if (error instanceof GitTransitionDuringPass) return 'git-moved';
        throw error;
      }
    };
    const sizes = { baseBytes, diskBytes: file.bytes.byteLength };
    switch (decision.kind) {
      case 'unchanged': {
        const hidden = await readHiddenText();
        if (hidden === 'git-moved') return DEFERRED;
        return hidden.length === 0 ? NOTHING_TAKEN_IN : takeInOf(hidden, sizes);
      }
      case 'stale':
        return DEFERRED;
      case 'conflict':
        return decision.reason === 'conflict-markers'
          ? { kind: 'deferred', reason: decision.reason }
          : { kind: 'refused', reason: decision.reason };
      case 'accepted': {
        if (this.#options.recordWatcherDecision !== undefined)
          this.#ingested.set(file.relPath, file.signature);
        await publishTakenIn(id, decision);
        const hidden = await readHiddenText();
        return takeInOf([decision, ...(hidden === 'git-moved' ? [] : hidden)], sizes);
      }
    }
  }

  async #settleAgentWrite(
    documentPath: DocumentPath,
    intake: boolean,
    deadline: number,
    waiting: WaitingForWriter | undefined,
  ): Promise<AgentWriteSettle | WaitingForWriter> {
    const { db, storage, bindingId } = this.#options;
    const id = storage.docRegistry.idForPath(documentPath);
    if (id === undefined || (waiting && id !== waiting.id)) return SAVE_HELD;
    let lastIntake = intake ? await this.#takeIn(documentPath, deadline) : undefined;
    let atSave = bothTakeIns(waiting?.atSave, lastIntake && takenIn(lastIntake));
    if (!(await this.#settleAppends(id, deadline))) return SAVE_LATE;
    let projection = await this.#projectDocument(id, { deadline });
    if (!projection.projected) return projection.settle;
    let status = await LocalProjectionJournal.status(db, bindingId, id);
    if (status.state === 'conflict' && projection.conflictHold?.hazard !== 'outside-file') {
      lastIntake = await this.#takeIn(documentPath, deadline);
      atSave = bothTakeIns(atSave, takenIn(lastIntake));
      projection = await this.#projectDocument(id, { deadline });
      status = await LocalProjectionJournal.status(db, bindingId, id);
    }
    const result = await this.#saveResult(id, status, projection, lastIntake, atSave);
    if (
      result === SAVE_WRITING &&
      projection.projected &&
      projection.waitingForWriter &&
      status.state === 'pending' &&
      status.revision
    ) {
      this.nudge();
      const delayMs = this.#options.outsideWrites?.shortDelay(id);
      if (delayMs !== undefined && (delayMs > 0 || waiting?.delayMs !== 0))
        return { id, delayMs, atSave };
    }
    return result;
  }

  async #saveResult(
    id: DocId,
    status: ProjectionStatus,
    projection: DocumentProjection,
    lastIntake?: AgentWriteIntake,
    atSave?: AgentWriteTakeIn,
  ): Promise<AgentWriteSettle> {
    if (!projection.projected) return projection.settle;
    switch (status.state) {
      case 'settled':
      case 'unbound':
        return atSave === undefined ? { saved: true } : { saved: true, atSave };
      case 'conflict': {
        const result = await conflictAfter(lastIntake, projection.conflictHold, () =>
          this.#outsideEditAwaitsIntake(id, status.revision?.relPath),
        );
        if (result !== SAVE_HELD) return result;
        break;
      }
      case 'pending':
      case 'paused': {
        const hold =
          projection.failed ??
          projection.heldName ??
          projection.movedAside ??
          (status.state === 'pending' && status.revision !== null
            ? await this.#options.projector.heldMove(status.revision)
            : undefined);
        if (hold !== undefined) return saveHeldBy(hold);
        break;
      }
    }
    return projection.waitingForWriter || this.#options.outsideWrites?.holds(id)
      ? SAVE_WRITING
      : SAVE_HELD;
  }

  #outsideEditAwaitsIntake(id: DocId, relPath: string | undefined): Promise<boolean> {
    const { storage, bindingId } = this.#options;
    return storage.transactCanonical((tx) => {
      const binding = activeBinding(tx, bindingId);
      return (
        binding !== undefined &&
        relPath !== undefined &&
        outsideEditAwaitsIntake(tx, { workspaceId: binding.workspaceId, docId: id }, relPath)
      );
    });
  }

  async #settleAppends(id: DocId, deadline: number): Promise<boolean> {
    const { db, settleDocument } = this.#options;
    if (settleDocument === undefined) return true;
    const epoch = (
      await db.query<{ current_epoch: string }>(
        'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
        [id],
      )
    ).rows[0]?.current_epoch;
    if (epoch === undefined) return true;
    const remainingMs = deadline - performance.now();
    return remainingMs > 0 && (await settleDocument({ id, epoch }, remainingMs));
  }

  async #observeGitWithin(deadline: number): Promise<GitFenceObservation | undefined> {
    const { gitFence } = this.#options;
    for (;;) {
      const observed = gitFence?.observe();
      if (observed?.kind !== 'busy' || !onlyGitTransitionFences(observed.reasons)) return observed;
      const waitMs = Math.min(GIT_FENCE_POLL_MS, deadline - performance.now());
      if (waitMs <= 0) return observed;
      await sleep(waitMs);
    }
  }

  async #couldBeMovedPage(workspaceId: string, relPath: string): Promise<boolean> {
    const file = await lstat(join(this.#options.root.path, relPath), { bigint: true }).catch(
      () => undefined,
    );
    if (file === undefined) return true;
    return this.#isFileOfPage(
      workspaceId,
      `${file.dev}:${file.ino}`,
      file.birthtimeNs > 0n ? String(file.birthtimeNs) : null,
    );
  }

  async #isFileOfPage(
    workspaceId: string,
    identity: string,
    birth: string | null,
  ): Promise<boolean> {
    const { rows } = await this.#options.db.query<{ file_birth: string | null }>(
      `SELECT m.file_birth FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id
       WHERE m.workspace_id = ? AND m.file_identity = ? AND d.deleted_at IS NULL`,
      [workspaceId, identity],
    );
    return rows.some(({ file_birth }) => birthsAgree(file_birth, birth));
  }

  async #projectDocument(
    id: DocId,
    source:
      | { deadline: number }
      | { pass: LocalFileSyncPass; revision: ProjectionStatus['revision'] },
  ): Promise<DocumentProjection> {
    const { db, bindingId, projector, gitFence } = this.#options;
    const revision =
      'revision' in source
        ? source.revision
        : (await LocalProjectionJournal.status(db, bindingId, id)).revision;
    if (revision === null)
      return {
        projected: true,
        heldName: undefined,
        conflictHold: undefined,
        movedAside: undefined,
        failed: undefined,
      };
    const { relPath } = revision;
    const fenced = (): DocumentProjection => {
      const pause = agentFacingPause(gitFence?.folderSync());
      return {
        projected: false,
        settle:
          pause === undefined ? SAVE_FENCED : { saved: false, reason: 'branch-paused', pause },
      };
    };
    const pass = 'pass' in source ? source.pass : undefined;
    if (
      pass?.fenced !== undefined ||
      ('deadline' in source && (await this.#observeGitWithin(source.deadline))?.kind === 'busy')
    )
      return fenced();
    try {
      gitFence?.assertUnchanged();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) return fenced();
      throw error;
    }
    if (!pass && isDatalessFile(join(this.#options.root.path, relPath)))
      return {
        projected: false,
        settle: savePathHeld({
          relPath,
          hazard: 'unreadable',
          kind: 'document',
          code: 'SF_DATALESS',
        }),
      };
    const heldElsewhere = this.#nameHeldDocs.get(id);
    if (pass?.unreadable?.includes(relPath))
      return {
        projected: false,
        settle: { saved: false, reason: 'conflict', intakeRefusal: 'invalid-utf8' },
      };
    if (
      heldElsewhere !== undefined &&
      (pass !== undefined ||
        !pathCovers(heldElsewhere.relPath, relPath) ||
        waitingForName(heldElsewhere))
    )
      return { projected: false, settle: saveHeldBy(heldElsewhere) };
    const { mapped, publishing } = await this.#options.storage.transactCanonical((tx) => {
      const binding = activeBinding(tx, bindingId);
      if (binding === undefined) return { mapped: undefined, publishing: undefined };
      const custody = CustodyStore.fromTransaction(tx);
      const key = { workspaceId: binding.workspaceId, docId: id };
      return {
        mapped: custody.readMapping(key)?.relPath,
        publishing: custody.readPublication(key)?.relPath,
      };
    });
    if (mapped !== undefined && !pageInScope(this.#options.filter, documentPathOfFile(mapped)))
      return { projected: false, settle: SAVE_EXCLUDED };
    if (pass !== undefined && this.#heldForMarkers.has(id))
      return {
        projected: false,
        settle: { saved: false, reason: 'conflict', intakeRefusal: 'conflict-markers' },
      };
    const skip = (path: string): boolean => path !== relPath;
    try {
      const recovered =
        pass?.projection ??
        (await projector.recoverOwnedPublications({
          skip: (path) => skip(path) && path !== publishing,
        }));
      const drained = pass?.projection ?? (await projector.drain({ skip, scope: 'pages' }));
      if (recovered.fenced || drained.fenced || recovered.stopped || drained.stopped)
        return fenced();
      const outsideFile = drained.outsideFileHolds?.find((hold) => hold.relPath === relPath);
      const checked =
        pass === undefined &&
        (drained.unconfirmedMissing !== undefined ||
          (outsideFile?.page === 'new' &&
            (await this.#couldBeMovedPage(localCustodyKey(revision).workspaceId, relPath))))
          ? await this.#run()
          : undefined;
      if (
        checked?.fenced !== undefined ||
        checked?.projection.fenced ||
        checked?.projection.stopped
      )
        return fenced();
      const projected = checked?.projection ?? drained;
      if (checked) {
        const hold =
          this.#nameHeldDocs.get(id) ??
          checked.heldNames?.find((held) => pathCovers(held.relPath, relPath));
        if (hold && (outsideFile === undefined || waitingForName(hold)))
          return { projected: false, settle: saveHeldBy(hold) };
      }
      const recoveryHold = recovered.recoveryHolds?.find((held) => held.docId === id)?.hold;
      return {
        projected: true,
        waitingForWriter: projected.waitingForWriter?.includes(id) === true,
        heldName: (pass?.heldNames ?? projected.heldNames)?.find((held) =>
          pathCovers(held.relPath, relPath),
        ),
        conflictHold:
          outsideFile !== undefined
            ? savePathHeld(outsideFile)
            : recoveryHold === undefined
              ? undefined
              : savePathHeld(
                  recoveryHold,
                  describeStoppedPublicationHold(
                    recoveryHold,
                    publishing === relPath ? undefined : publishing,
                  ),
                ),
        movedAside: await this.#movedAsideHold(relPath, projected.heldFolders ?? []),
        failed: failedPublicationHold(projected, id, relPath),
      };
    } catch (error) {
      if (error instanceof ProjectionPathHeld)
        return { projected: false, settle: saveHeldBy(error.hold) };
      throw error;
    }
  }

  async #movedAsideHold(
    relPath: string,
    heldFolders: readonly FolderHold[],
  ): Promise<MovedAsideFolderHold | undefined> {
    const hold = this.#movedAsideFolders.find(
      (moved) =>
        pathCovers(moved.relPath, relPath) &&
        heldFolders.some((held) => held.relPath === moved.relPath),
    );
    if (hold === undefined) return undefined;
    const original = await lstat(join(this.#options.root.path, hold.movedTo), {
      bigint: true,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (original?.isDirectory() !== true) return undefined;
    const root = await lstat(this.#options.root.path, { bigint: true });
    return holdsRecordedFolder(
      brainFolderIdentity(original, this.#options.root.path, root),
      hold.recorded,
    )
      ? hold
      : undefined;
  }

  async admitFromDisk(documentPath: DocumentPath): Promise<void> {
    if (this.#closed || this.#options.storage.docRegistry.idForPath(documentPath) !== undefined)
      return;
    if (await this.pageOnDisk(documentPath)) await this.#serial(() => this.#run());
  }

  async pageOnDisk(documentPath: DocumentPath): Promise<boolean> {
    const found = await stat(join(this.#options.root.path, documentPath)).catch(() => undefined);
    return found?.isFile() === true && lexicalDocClass(documentPath) !== undefined;
  }

  async flushDocument(documentPath: DocumentPath): Promise<void> {
    const id = this.#options.storage.docRegistry.idForPath(documentPath);
    if (id === undefined) throw new Error('Cannot publish a document absent from SQLite');
    await this.flushDocuments([id]);
  }

  forgetDisplacedVersionsForTest(documentPath?: DocumentPath): Promise<void> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    const { storage } = this.#options;
    return this.#serial(() =>
      storage.transactCanonical((tx) => {
        if (documentPath === undefined) {
          forgetDisplacedVersions(tx);
          return;
        }
        const id = storage.docRegistry.idForPath(documentPath);
        if (id !== undefined) forgetDisplacedVersions(tx, id);
      }),
    );
  }

  restoreDiskAcks(emit: (path: DocumentPath, stateVector: Uint8Array) => void): Promise<void> {
    if (this.#closed) return Promise.reject(new LocalFileSyncClosedError());
    return this.#serial(async () => {
      const pass = await this.#run();
      const held = heldDocuments(pass);
      const folders = passHolds(pass).folders;
      let after = '';
      for (;;) {
        const page = await this.#options.storage.transactCanonical((tx) =>
          LocalProjectionJournal.settledDiskAcks(tx, this.#options.bindingId, after),
        );
        for (const ack of page) {
          if (this.#acknowledgeable(held, folders, parseDocId(ack.docId), ack.path))
            emit(ack.path, ack.stateVector);
          after = ack.docId;
        }
        if (page.length < 128) return;
        await setImmediate();
      }
    });
  }

  async restoreDiskAck(documentPath: DocumentPath): Promise<Uint8Array | undefined> {
    const pass = this.#lastPass;
    if (this.#closed || pass === undefined) return undefined;
    const { db, storage, bindingId } = this.#options;
    const id = storage.docRegistry.idForPath(documentPath);
    if (id === undefined) return undefined;
    const ack = await db.transaction(
      (tx) => LocalProjectionJournal.settledDiskAck(tx, bindingId, id),
      { mode: 'deferred' },
    );
    const projection = { ...pass.projection, failedPublications: [] };
    const held = heldDocuments({ ...pass, projection });
    return ack?.path === documentPath &&
      this.#acknowledgeable(held, passHolds(pass).folders, id, documentPath)
      ? ack.stateVector
      : undefined;
  }

  recordsFileAt(tx: BrainTransaction, path: string, file: BigIntStats | undefined): boolean {
    const workspaceId = activeBinding(tx, this.#options.bindingId)?.workspaceId;
    if (workspaceId === undefined) return false;
    const name = pathFold(path);
    const atName = tx.query(
      `SELECT 1 FROM doc_mapping WHERE workspace_id = ? AND rel_path_fold = ?
       UNION ALL SELECT 1 FROM asset_custody WHERE workspace_id = ? AND rel_path_fold = ? LIMIT 1`,
      [workspaceId, name, workspaceId, name],
    ).rows;
    if (atName.length > 0 || file === undefined) return atName.length > 0;
    return tx
      .query<{ rel_path: string }>(
        `SELECT rel_path FROM doc_mapping WHERE workspace_id = ? AND file_identity = ?
         UNION ALL SELECT rel_path FROM asset_custody WHERE workspace_id = ? AND inode = ?`,
        [workspaceId, `${file.dev}:${file.ino}`, workspaceId, String(file.ino)],
      )
      .rows.some((recorded) => portablePathKey(recorded.rel_path) === portablePathKey(path));
  }

  wasOnlineOnly(path: string): boolean {
    return (
      this.#lastPass?.heldNames?.some(
        (held) =>
          held.relPath === path && held.hazard === 'unreadable' && held.code === 'SF_DATALESS',
      ) === true
    );
  }

  isHeld(documentPath: DocumentPath): boolean {
    const pass = this.#lastPass;
    const id = this.#options.storage.docRegistry.idForPath(documentPath);
    return (
      pass === undefined ||
      id === undefined ||
      !this.#acknowledgeable(heldDocuments(pass), passHolds(pass).folders, id, documentPath)
    );
  }

  #acknowledgeable(
    held: ReadonlySet<string>,
    folders: readonly string[],
    id: DocId,
    path: DocumentPath,
  ): boolean {
    const registry = this.#options.storage.docRegistry;
    return (
      !held.has(id) &&
      registry.pathForId(id) === path &&
      !underHeldFolder(folders, registry.pathForId(id))
    );
  }

  async #settledPass(
    tolerate?: (relPath: string) => boolean,
    waitFor: 'short-holds' | 'settle-only' = 'short-holds',
  ): Promise<LocalFileSyncPass> {
    const settling = (pass: LocalFileSyncPass): boolean =>
      pass.fenced !== undefined && onlyGitTransitionFences(pass.fenced.reasons);
    const short = (pass: LocalFileSyncPass): boolean =>
      pass.fenced !== undefined && gitFenceClearsByItself(pass.fenced.reasons);
    const settleDeadline = Date.now() + SHORT_HOLD_WAIT_MS;
    const run = async (): Promise<LocalFileSyncPass> => {
      const ran = await this.#run(tolerate);
      this.#shortFenceSince ??= short(ran) && !settling(ran) ? Date.now() : undefined;
      return ran;
    };
    let pass = await run();
    while (
      !this.#closed &&
      !this.#stopping &&
      !this.#quiescing &&
      short(pass) &&
      (settling(pass)
        ? Date.now() < settleDeadline
        : waitFor === 'short-holds' &&
          this.#shortFenceSince !== undefined &&
          Date.now() < this.#shortFenceSince + SHORT_HOLD_WAIT_MS)
    ) {
      await sleep(SHORT_FENCE_POLL_MS);
      pass = await run();
    }
    if (this.#closed || this.#stopping) throw new LocalFileSyncClosedError();
    return pass;
  }

  async flushDocuments(ids: readonly string[]): Promise<void> {
    if (this.#closed) throw new LocalFileSyncClosedError();
    const pass = await this.#reconcileAndPublish(() => this.#settledPass(), false);
    const held = heldDocuments(pass);
    for (const id of ids) {
      const path = (): string => this.#pathOf(id);
      const recorded = this.#nameHeldDocs.get(id);
      const heldAt = recorded?.hazard === 'held-unreadable' ? undefined : recorded?.relPath;
      const nameHold = pass.heldNames?.find(
        ({ relPath }) => relPath === heldAt || pathCovers(relPath, path()),
      );
      if (nameHold !== undefined)
        throw unresolvedChangesError(
          pass,
          this.#pathOf,
          `Local document ${path()} is held because ${describeHeldName(nameHold)}`,
          nameHold,
        );
      if (this.#excluded.has(id))
        throw new Error(`Local document ${path()} is held because its path is excluded from sync`);
      if (held.has(id) || underHeldFolder(passHolds(pass).folders, path()))
        throw unresolvedChangesError(pass, this.#pathOf, `Local document ${path()} is held`);
      const status = await LocalProjectionJournal.status(
        this.#options.db,
        this.#options.bindingId,
        id,
      );
      if (status.state !== 'settled')
        throw pass.fenced !== undefined
          ? unresolvedChangesError(
              pass,
              this.#pathOf,
              `Local document ${path()} cannot publish while ${describeGitFence(pass.fenced.reasons)}`,
            )
          : new Error(`Local document publication is ${status.state}`);
    }
  }

  stopProjection(): void {
    this.#stopping = true;
    this.#waits.abort();
    this.#stopWakeups();
    this.#options.projector.close();
  }

  async quiesce(): Promise<void> {
    this.#quiescing = true;
    this.#waits.abort();
    this.#stopWakeups();
    let tail: Promise<unknown>;
    do {
      tail = this.#tail;
      await tail;
    } while (tail !== this.#tail);
    this.stopProjection();
  }

  #closeExtraWatches(): void {
    for (const { watcher } of this.#extraWatches.values()) watcher.close();
    this.#extraWatches.clear();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#closeExtraWatches();
    this.#waits.abort();
    this.#stopWakeups();
    this.#stopCatalogWatch();
    await this.#watcher?.close();
    this.#watcher = undefined;
    await this.#tail;
    while (this.#unsavedConfirmations.size > 0 && this.#gone === undefined)
      await this.#saveConfirmedBatch();
  }

  #wakeable(): boolean {
    return (
      this.#schedule !== undefined &&
      !this.#closed &&
      this.#gone === undefined &&
      !this.#stopping &&
      !this.#quiescing
    );
  }

  async #assertRoot(): Promise<void> {
    if (this.#gone !== undefined) throw this.#gone;
    try {
      await assertRootIdentity(this.#options.root);
    } catch (error) {
      if (error instanceof BrainFolderGoneError) throw this.#stopForGoneFolder(error);
      throw error;
    }
  }

  #stopForGoneFolder(error: BrainFolderGoneError): BrainFolderGoneError {
    if (this.#gone !== undefined) return this.#gone;
    this.#gone = error;
    this.#waits.abort();
    this.#stopWakeups();
    log.warn(
      { folder: error.folder, reason: error.reason, outcome: 'folder-gone' },
      'Local file sync stopped for good because the folder it serves is gone or is another folder; edits that had not reached the files stay in the project database',
    );
    this.#options.onFolderGone?.({ folder: error.folder, reason: error.reason });
    return error;
  }

  #clearWakeups(): void {
    this.#clock.clearTimeout(this.#passWakeup);
    this.#passWakeup = undefined;
    this.#clock.clearTimeout(this.#fencePoll);
    this.#fencePoll = undefined;
    this.#clock.clearTimeout(this.#holdProbe);
    this.#holdProbe = undefined;
    this.#clock.clearTimeout(this.#storeWakeup);
    this.#storeWakeup = undefined;
  }

  #stopWakeups(): void {
    this.#clearWakeups();
    this.#stopStoreWatch?.();
    this.#stopStoreWatch = undefined;
  }

  #wakeAfter(delayMs: number, wake: () => void): WatcherTimer {
    const timer = this.#clock.setTimeout(wake, delayMs);
    timer.unref();
    return timer;
  }

  #armPassWakeup(delayMs: number): void {
    this.#passWakeup = this.#wakeAfter(delayMs, () => {
      this.#passWakeup = undefined;
      this.#schedule?.();
    });
  }

  #safetyDelayMs(elapsedMs: number): number {
    return nextFreshnessDelayMs(elapsedMs, this.#safetyFloorMs, SAFETY_PASS_CEILING_MS);
  }

  #armAfterPass(pass: LocalFileSyncPass, elapsedMs: number): void {
    this.#failedPasses = 0;
    if (!this.#wakeable() || pass.projection.stopped === true) {
      this.#stopWakeups();
      return;
    }
    const delays = [this.#safetyDelayMs(elapsedMs)];
    const now = this.#clock.monotonicNow();
    const outsideDelay = this.#options.outsideWrites?.nextDelay(now - elapsedMs);
    if (outsideDelay !== undefined) delays.push(outsideDelay);
    if (this.#racyRead) this.#racyFollowUpAt = now + RACY_READ_FOLLOW_UP_MS;
    else if (this.#racyFollowUpAt !== undefined && now - elapsedMs >= this.#racyFollowUpAt)
      this.#racyFollowUpAt = undefined;
    if (this.#racyFollowUpAt !== undefined) delays.push(Math.max(0, this.#racyFollowUpAt - now));
    if (!this.#unconfirmedMissing) this.#confirmingFollowUps = 0;
    else if (this.#confirmingFollowUps < CONFIRMING_WALK_LIMIT) {
      this.#confirmingFollowUps += 1;
      delays.push(CONFIRMING_FOLLOW_UP_MS);
    }
    if (pass.fenced !== undefined) delays.push(this.#watchGitFence(pass.fenced.reasons));
    if ((pass.pendingRetirements?.blocked.length ?? 0) > 0) delays.push(HELD_WORK_RETRY_MS);
    if (retriesFailedWrites(pass.projection)) {
      delays.push(FAILED_PASS_RETRIES_MS[this.#passesWithFailedWrites] ?? HELD_WORK_RETRY_MS);
      this.#passesWithFailedWrites += 1;
    } else this.#passesWithFailedWrites = 0;
    const holds = this.#holds;
    const recheck = recheckKey(holds);
    if (recheck !== '' && recheck !== this.#recheckedHolds) delays.push(HOLD_RECHECK_MS);
    this.#recheckedHolds = recheck;
    this.#watchHolds(holds);
    this.#armPassWakeup(Math.min(...delays));
  }

  #watchHolds(holds: StandingHolds): void {
    if (!holds.store && recheckKey(holds) === '') {
      this.#stopStoreWatch?.();
      this.#stopStoreWatch = undefined;
    } else {
      this.#stopStoreWatch ??= this.#options.storage.docRegistry.onChange(() => {
        if (this.#storeWakeup !== undefined || !this.#wakeable()) return;
        this.#storeWakeup = this.#wakeAfter(STORE_HOLD_SETTLE_MS, () => {
          this.#storeWakeup = undefined;
          this.#schedule?.();
        });
      });
    }
    if (holds.links.length === 0) return;
    const probe = (): void => {
      this.#holdProbe = undefined;
      if (!this.#wakeable()) return;
      if (this.#holdMayHaveLifted(holds)) this.#schedule?.();
      else this.#holdProbe = this.#wakeAfter(HOLD_PROBE_MS, probe);
    };
    this.#holdProbe = this.#wakeAfter(HOLD_PROBE_MS, probe);
  }

  #holdMayHaveLifted({ links }: StandingHolds): boolean {
    return links.some((hold) => linkedHoldLifted(this.#options.root.path, hold));
  }

  #armAfterFailedPass(elapsedMs: number): void {
    this.#stopWakeups();
    const retryMs = FAILED_PASS_RETRIES_MS[this.#failedPasses] ?? this.#safetyDelayMs(elapsedMs);
    this.#failedPasses += 1;
    if (this.#wakeable()) this.#armPassWakeup(retryMs);
  }

  #watchGitFence(reasons: readonly string[]): number {
    if (onlyGitTransitionFences(reasons)) return GIT_FENCE_POLL_MS;
    const gitFence = this.#options.gitFence;
    if (gitFence === undefined) return HELD_WORK_RETRY_MS;
    const baseline = gitFence.operationMark();
    const poll = (): void => {
      this.#fencePoll = undefined;
      if (!this.#wakeable()) return;
      if (gitFence.operationMark() === baseline)
        this.#fencePoll = this.#wakeAfter(GIT_FENCE_POLL_MS, poll);
      else this.#schedule?.();
    };
    this.#fencePoll = this.#wakeAfter(GIT_FENCE_POLL_MS, poll);
    return HELD_WORK_RETRY_MS;
  }

  #localHead(relPath: string) {
    const root = this.#options.root.path;
    return () =>
      isDatalessFile(join(root, relPath)) ? undefined : secretFileHeadAt(root, relPath)();
  }

  #untrackedFile(relPath: string, filter: Pick<WalkFilter, 'isPathIgnored'>): boolean {
    return (
      !isStructurallyUnwatched(relPath) &&
      !isPagePath(relPath) &&
      !ATOMIC_TEMP_PATH_RE.test(relPath) &&
      filter.isPathIgnored?.(relPath, { readHead: this.#localHead(relPath) }) !== true
    );
  }

  async #run(tolerate?: (relPath: string) => boolean): Promise<LocalFileSyncPass> {
    this.#clearWakeups();
    this.#forgetReports();
    const startedAt = this.#clock.monotonicNow();
    let pass: LocalFileSyncPass;
    this.#passRunning = true;
    try {
      pass = await this.#pass(tolerate);
    } catch (error) {
      if (error instanceof PassStopped) return stoppedPass();
      if (error instanceof BrainFolderGoneError) throw this.#stopForGoneFolder(error);
      if (!(error instanceof GitTransitionDuringPass)) {
        this.#passFailed = true;
        this.#armAfterFailedPass(this.#clock.monotonicNow() - startedAt);
        if (classifyFileFailure(error) !== undefined && !changedDuringRead(error))
          await this.#options.onFailedPass?.();
        throw error;
      }
      pass = fencedPass([GIT_TRANSITION_FENCE], this.#pendingRetirements());
    } finally {
      this.#passRunning = false;
      this.#saveArrived = false;
      for (const save of this.#savesDuringPass) save.end(false);
      this.#savesDuringPass.clear();
    }
    this.#passFailed = false;
    this.#lastPass = pass;
    this.#reportFence(pass.fenced?.reasons);
    this.#armAfterPass(pass, this.#clock.monotonicNow() - startedAt);
    await this.#options.onPass?.(pass);
    if (
      this.#projectedCatalogChanges !== undefined &&
      this.#projectedCatalogChanges !== this.#catalogChanges &&
      intakeLeftNothingHeld(pass, NO_STANDING_CONFLICTS, this.#excluded)
    )
      this.requestProjection();
    this.#saveConfirmedInTurns();
    if (this.#reusedOnOpen && !pass.fenced) {
      const files = this.#reusedOnOpen;
      this.#reusedOnOpen = undefined;
      if (files.size > 0)
        this.#wakeAfter(REOPEN_CHECK_DELAY_MS, () => void this.#verifyReusedFiles(files));
    }
    return pass;
  }

  async #rewriteMovedReferences(): Promise<void> {
    await this.#options.rewriteReferences?.(this.#unrewrittenMoves.take());
  }

  #pendingRetirements(): PendingResidentRetirements | undefined {
    const snapshot = this.#options.pendingResidentRetirements?.();
    return snapshot === undefined
      ? undefined
      : { retired: this.#drainedRetirements, blocked: snapshot.blocked };
  }

  #reportHeldNames(
    held: ReadonlyMap<string, HeldName>,
    unreadable: readonly HeldEntryUnreadable[],
  ): void {
    const names = [...held.keys()].sort();
    this.#reportLeftOutNames(
      held,
      names.filter((name) => held.get(name)?.hazard !== 'file-type'),
      unreadable,
    );
    this.#reportHeldPagePaths(names.filter((name) => held.get(name)?.hazard === 'file-type'));
  }

  #reportLeftOutNames(
    held: ReadonlyMap<string, HeldName>,
    leftOut: readonly string[],
    unreadable: readonly HeldEntryUnreadable[],
  ): void {
    const key = JSON.stringify([leftOut.map((name) => held.get(name)), unreadable]);
    if (key === this.#heldNames) return;
    this.#heldNames = key;
    if (leftOut.length === 0 && unreadable.length === 0) {
      log.info(
        { outcome: 'held-names-released' },
        'No file is left out of the project for its name any more',
      );
      return;
    }
    const clashes = leftOut.flatMap((relPath) => {
      const entry = held.get(relPath);
      if (entry?.hazard !== 'name-clash') return [];
      const { clashesWith, renamedFrom } = entry;
      return [{ relPath, clashesWith, ...(renamedFrom === undefined ? {} : { renamedFrom }) }];
    });
    log.warn(
      {
        outcome: 'held-names',
        heldNameCount: leftOut.length,
        names: leftOut.slice(0, LOGGED_HELD_NAMES),
        hazards: [...new Set(leftOut.map((name) => held.get(name)?.hazard))].sort(),
        ...(clashes.length > 0 ? { clashes: clashes.slice(0, LOGGED_HELD_NAMES) } : {}),
        ...(unreadable.length > 0
          ? { heldUnreadable: unreadable.slice(0, LOGGED_HELD_NAMES) }
          : {}),
      },
      'Files and folders the project does not accept on this computer are left out until they are renamed, their extra hard links are removed, a symbolic link is replaced by the file or folder itself, or they can be read',
    );
  }

  #reportHeldPagePaths(pagePaths: readonly string[]): void {
    const key = JSON.stringify(pagePaths);
    if (key === this.#heldPagePaths) return;
    this.#heldPagePaths = key;
    if (pagePaths.length === 0) {
      log.info(
        { outcome: 'held-page-paths-released' },
        'No path a page needs holds something other than the file or folder it needs any more',
      );
      return;
    }
    log.warn(
      {
        outcome: 'held-page-paths',
        heldPathCount: pagePaths.length,
        paths: pagePaths.slice(0, LOGGED_HELD_NAMES),
      },
      'What is at this path is not the file or folder a page needs, so no page is read from it or saved to it; renaming or removing it releases the path',
    );
  }

  #reportFence(reasons: readonly string[] | undefined): void {
    const now = Date.now();
    if (
      reasons === undefined ||
      !gitFenceClearsByItself(reasons) ||
      onlyGitTransitionFences(reasons)
    )
      this.#shortFenceSince = undefined;
    if (reasons === undefined) {
      if (this.#fencedSince !== undefined)
        log.info(
          { durationMs: now - this.#fencedSince, outcome: 'git-fence-cleared' },
          'Git finished changing the worktree, so local file sync resumed',
        );
      this.#fencedSince = undefined;
      this.#lockSince = undefined;
      this.#fenceReasons = '';
      this.#staleLockReported = false;
      return;
    }
    if (!reasons.includes(GIT_INDEX_LOCK)) {
      this.#lockSince = undefined;
      this.#staleLockReported = false;
    } else this.#lockSince ??= now;
    const key = reasons.join(',');
    if (this.#fencedSince === undefined || key !== this.#fenceReasons)
      log.info(
        { reasons, outcome: 'git-fence-entered' },
        `Local file sync is holding writes because ${describeGitFence(reasons)}`,
      );
    this.#fencedSince ??= now;
    this.#fenceReasons = key;
    if (
      !this.#staleLockReported &&
      this.#lockSince !== undefined &&
      now - this.#lockSince > STALE_INDEX_LOCK_MS
    ) {
      this.#staleLockReported = true;
      log.warn(
        { durationMs: now - this.#lockSince, outcome: 'git-fence-stale-lock' },
        'Git has held .git/index.lock for over a minute; if no Git command is running, the lock is stale and local file sync stays paused until it is removed',
      );
    }
  }

  #identityIfSigned(file: ImportedFile, stat: FileSignatureStat): string | undefined {
    const signed = this.#signedStats.get(file);
    if (
      signed !== undefined &&
      signed.stat.dev === stat.dev &&
      signed.stat.ino === stat.ino &&
      signed.stat.size === stat.size &&
      signed.stat.mtimeNs === stat.mtimeNs &&
      signed.stat.ctimeNs === stat.ctimeNs
    )
      return signed.identity;
    if (fileSignature(stat) !== file.signature) return undefined;
    const identity = `${stat.dev}:${stat.ino}`;
    this.#signedStats.set(file, { stat, identity });
    return identity;
  }

  async #pass(tolerate?: (relPath: string) => boolean): Promise<LocalFileSyncPass> {
    const { db, storage, root, filter, bindingId, projector, publishResident, embeds, gitFence } =
      this.#options;
    this.#drainedRetirements = [];
    this.#racyRead = false;
    this.#unconfirmedMissing = false;
    this.#holds = NO_HOLDS;
    filter.refresh?.();
    this.#classifyAwaitingAdmission?.();
    await this.#assertRoot();
    await storage.transactCanonical(() => undefined);
    const binding = (
      await db.query<{ generation: string; binding_epoch: number; brain_id: string }>(
        "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [bindingId],
      )
    ).rows[0];
    if (!binding) throw new Error('Local file sync binding is not active');
    const git = gitFence?.observe();
    const lockSaved = (await gitFence?.persisted()) ?? true;
    if (git?.kind === 'busy')
      return fencedPass(git.reasons, this.#options.pendingResidentRetirements?.());
    if (gitFence !== undefined && git !== undefined) {
      if (!lockSaved) throw new LockNotSaved();
      gitFence.accept(git);
      gitFence.assertUnchanged();
    }
    this.#drainedRetirements = (await this.#options.retirePendingResidents?.())?.retired ?? [];
    const guard = (): void => gitFence?.assertUnchanged();
    const stopIfStopping = (): void => {
      if (this.#stopping) throw new PassStopped();
    };
    const step = (): Promise<void> | undefined => {
      if (eventLoopTurnDue()) return nextEventLoopTurn().then(stopIfStopping);
      stopIfStopping();
      return undefined;
    };
    const keepNewer = this.#gitKeepNewer.pass(gitFence?.historyMark());
    const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
    const publicationsBefore = await storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).listPublications(workspaceId),
    );
    for (const { key, record } of publicationsBefore)
      this.#publicationsToRead.set(record.id, {
        docId: key.docId,
        relPath: record.relPath,
        record,
      });
    const recovered = await projector.recoverOwnedPublications(tolerate ? { skip: tolerate } : {});
    if (recovered.stopped === true) throw new PassStopped();
    const observed = snapshotObserved(this.#observed);
    const observedFolders = snapshotObserved(this.#observedFolders);
    const settle = (
      snapshot: Map<string, ObservedEvents[]>,
      queue: Map<string, ObservedEvents[]>,
      relPath: string,
      decide: (type: NativeFolderEvent['type']) => Parameters<WatcherDecisionRecorder>[0],
    ): void =>
      settleObservedEvents(snapshot, queue, relPath, decide, this.#options.recordWatcherDecision);
    const recordObserved = (
      relPath: string,
      decide: (type: NativeFolderEvent['type']) => Parameters<WatcherDecisionRecorder>[0],
    ): void => settle(observed, this.#observed, relPath, decide);
    const settleObserved = (file: ImportedFile): void =>
      recordObserved(file.relPath, () =>
        this.#ingested.get(file.relPath) === file.signature ? 'dispatched' : 'self-write-skip',
      );
    const ingest = (file: ImportedFile): void => {
      if (this.#options.recordWatcherDecision !== undefined)
        this.#ingested.set(file.relPath, file.signature);
    };
    const ingestRemoval = (relPath: string): void => {
      if (this.#options.recordWatcherDecision === undefined) return;
      this.#ingestedRemovals.delete(relPath);
      this.#ingestedRemovals.add(relPath);
      for (const oldest of this.#ingestedRemovals) {
        if (this.#ingestedRemovals.size <= OBSERVED_PATH_CAPACITY) break;
        this.#ingestedRemovals.delete(oldest);
      }
    };
    const obligationsSeen =
      (
        await db.query<{ operation_id: number | null }>(
          'SELECT MAX(operation_id) AS operation_id FROM local_projection_obligations WHERE binding_id = ?',
          [bindingId],
        )
      ).rows[0]?.operation_id ?? 0;
    const mappings = (
      await db.query<{
        doc_id: string;
        rel_path: string;
        deleted_at: number | null;
        file_identity: string | null;
        file_birth: string | null;
        content_hash: string | null;
        current_epoch: string;
      }>(
        'SELECT m.doc_id, m.rel_path, m.file_identity, m.file_birth, m.content_hash, d.deleted_at, d.current_epoch FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ?',
        [workspaceId],
      )
    ).rows;
    const byPath = new Map(mappings.map((mapping) => [mapping.rel_path, mapping]));
    const storedFolders = new Set([
      ...storage.docRegistry.folderGraph().map((entry) => entry.path),
      ...(
        await db.query<{ rel_path: string }>(
          'SELECT rel_path FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ?',
          [bindingId, binding.generation, binding.binding_epoch],
        )
      ).rows.map((entry) => entry.rel_path),
    ]);
    const [publicationsAtStart, ownedLinks] = await storage.transactCanonical((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      return [
        custody.listPublications(workspaceId),
        bufferedLinkCustody(custody.symlinks.list(workspaceId)).custody,
      ] as const;
    });
    const publicationPaths = publicationsAtStart.map(({ record }) => record.relPath);
    const insidePublicationPath = (relPath: string): boolean =>
      publicationPaths.some((destination) => relPath.startsWith(`${destination}/`));
    const ownRemovals = new Set<string>();
    if ([...observed.values()].some((events) => events.some(({ type }) => type === 'delete'))) {
      const removing = new Set(
        publicationsAtStart.flatMap(({ record }) =>
          record.sourceRemoval === null ? [] : [record.sourceRemoval.relPath],
        ),
      );
      for (const relPath of observed.keys()) {
        const mapping = byPath.get(relPath);
        if (
          removing.has(relPath) ||
          (mapping === undefined
            ? storage.docRegistry.idForPath(documentPathOfFile(relPath)) === undefined
            : mapping.deleted_at !== null)
        )
          ownRemovals.add(relPath);
      }
    }
    const baseSeqs = new Map(
      (await db.query<{ doc_id: string; seq: number }>(BASE_SEQS_TEXT, [workspaceId])).rows.map(
        (row) => [row.doc_id, row.seq],
      ),
    );
    const unpublished = (
      await db.query<{ operation_id: number; doc_id: string; rel_path: string; deleted: number }>(
        UNPUBLISHED_SEQS_TEXT,
        [bindingId],
      )
    ).rows;
    const unpublishedSeqs = new Set(unpublished.map((row) => row.operation_id));
    await this.#restoreConfirmed(workspaceId, mappings);
    const reused = this.#reusedOnOpen ?? new Set<ImportedFile>();
    const reuse: InventoryReuse = (relPath, stat) => {
      const hit = this.#unchanged.get(relPath);
      const mapping = byPath.get(relPath);
      if (
        !hit ||
        !mapping ||
        mapping.deleted_at !== null ||
        mapping.doc_id !== hit.docId ||
        baseSeqs.get(hit.docId) !== hit.baseSeq ||
        mapping.file_identity !== this.#identityIfSigned(hit.file, stat) ||
        isDatalessFile(join(root.path, relPath))
      )
        return undefined;
      reused.add(hit.file);
      return hit.file;
    };
    const namespaceBinding = {
      bindingId,
      generation: binding.generation,
      bindingEpoch: binding.binding_epoch,
      projectId: binding.brain_id,
      ...this.#writerField(),
      ...this.#creditField(),
    };
    const seen = new Set<string>();
    const namespaceChanges: string[] = [];
    const conflicts: string[] = [];
    const emptied = new Set<string>();
    let accepted = 0;
    using snapshot = this.#options.stageFileContents ? new InventorySnapshot() : undefined;
    const waitingFolders: FolderMove[] = [];
    const inWaitingFolder = (relPath: string): boolean =>
      waitingFolders.some(({ from, to }) => pathCovers(from, relPath) || pathCovers(to, relPath));
    const contentsOf = (entry: ImportedFile): ImportedFile => {
      const file = snapshot && !reused.has(entry) ? snapshot.read(entry) : entry;
      return inWaitingFolder(file.relPath)
        ? { ...file, relPath: carriedPath(waitingFolders, file.relPath) }
        : file;
    };
    const files: ImportedFile[] = [];
    const writable = new Set<string>();
    const operationsOnDisk = new Set<number>();
    const publishTakenIn = async (docId: string, decision: AcceptedDecision): Promise<void> => {
      if (decision.matchesFile) {
        operationsOnDisk.add(decision.operationId);
        this.#options.outsideWrites?.settledInPlace(docId);
      }
      await publishResident(docId, decision);
    };
    const readEdit = (docId: DocId, file: ImportedFile): Promise<LocalFileDecision | undefined> =>
      storage.transactCanonical((tx) => {
        const doc = tx.query<{ current_epoch: string }>(
          'SELECT current_epoch FROM docs WHERE doc_id = ?',
          [docId],
        ).rows[0];
        if (!doc) throw new Error('Local file mapping has no canonical document');
        return this.#readOutside(
          tx,
          file,
          localFileProposal(
            tx,
            {
              bindingId,
              generation: binding.generation,
              bindingEpoch: binding.binding_epoch,
              ...this.#writerField(),
              ...this.#creditField(),
            },
            docId,
            doc.current_epoch,
            file,
            keepNewer,
          ),
        );
      });
    const openPages = new Map(
      (this.#options.openPages?.() ?? []).flatMap((page) => {
        const mapping = byPath.get(page);
        return mapping === undefined ||
          mapping.deleted_at !== null ||
          tolerate?.(mapping.rel_path) === true ||
          this.#options.holdIntake?.(mapping.rel_path) === true ||
          this.#options.holdDocument?.(mapping.doc_id) === true
          ? []
          : [[mapping.rel_path, mapping] as const];
      }),
    );
    const takeInFirst = async (file: ImportedFile): Promise<void> => {
      const mapping = openPages.get(file.relPath);
      if (
        mapping === undefined ||
        reused.has(file) ||
        !holdsDocumentBytes(file) ||
        mappings.some(
          (other) => other !== mapping && other.deleted_at === null && mayHoldFileOf(other, file),
        )
      )
        return;
      const docId = parseDocId(mapping.doc_id);
      if (this.#heldForMarkers.has(docId)) return;
      guard();
      const decision = await readEdit(docId, file);
      if (decision?.kind !== 'accepted') return;
      ingest(file);
      accepted++;
      await publishTakenIn(docId, decision);
    };
    const overtaken = new Set<string>();
    let folderRefusesWrites = false;
    let settledEarly = 0;
    const failedEarly: NonNullable<ProjectionPass['failedPublications']>[number][] = [];
    const readFirst = new Set<string>();
    const isRead = (relPath: string): boolean => {
      if (writable.has(relPath)) return true;
      readFirst.add(relPath);
      return false;
    };
    const writeEditedPages = async (): Promise<void> => {
      const ready = new Set<string>();
      const edited = await this.#pagesEditedInPlace(
        (relPath, operationId) =>
          !operationsOnDisk.has(operationId) &&
          !excludedPath(relPath) &&
          !inWaitingFolder(relPath) &&
          tolerate?.(relPath) !== true &&
          isRead(relPath),
      );
      for (const [relPath, synced] of edited)
        if (await stillHoldsSynced(join(root.path, relPath), synced)) ready.add(relPath);
        else writable.delete(relPath);
      if (ready.size === 0) return;
      try {
        const { settled, failedPublications = [] } = await projector.drain({
          skip: (relPath) => !ready.has(relPath),
          scope: 'pages',
        });
        settledEarly += settled;
        for (const { relPath } of failedPublications) writable.delete(relPath);
        failedEarly.push(...failedPublications);
      } catch (error) {
        if (error instanceof BrainFolderGoneError) throw error;
        folderRefusesWrites = classifyFileFailure(error)?.stops === 'pass';
        log.warn(
          { err: error, outcome: 'mid-pass-projection-failed' },
          'Writing edited pages during a file sync pass failed, so the end of the pass writes them',
        );
      }
      await storage.transactCanonical((tx) => {
        const custody = CustodyStore.fromTransaction(tx);
        for (const relPath of ready) {
          overtaken.add(relPath);
          const mapping = byPath.get(relPath);
          if (mapping === undefined) continue;
          const written = custody.readMapping({ workspaceId, docId: mapping.doc_id });
          mapping.file_identity = written?.fileIdentity ?? null;
          pageFiles.add(mapping.file_identity);
          mapping.file_birth = written?.fileBirth ?? null;
        }
      });
    };
    let nextEarlyWriteAt = this.#clock.monotonicNow() + EARLY_WRITE_INTERVAL_MS;
    let nextSaveAt = performance.now();
    const pause = async (): Promise<void> => {
      await step();
      if (folderRefusesWrites) return;
      const startedAt = performance.now();
      const isAwaited = this.#saveArrived && startedAt >= nextSaveAt;
      if (!isAwaited && this.#clock.monotonicNow() < nextEarlyWriteAt) return;
      this.#saveArrived = false;
      await writeEditedPages();
      await this.#endAnsweredSaves();
      nextEarlyWriteAt = this.#clock.monotonicNow() + EARLY_WRITE_INTERVAL_MS;
      nextSaveAt = 2 * performance.now() - startedAt;
    };
    const directories = new Set<string>();
    const directoryIdentities = new Map<string, FolderIdentity>();
    const directoryListings = new Map<string, ReadonlySet<string>>();
    const directoryNames = new Map<string, Set<string>>();
    const hiddenNames = new Map<string, Promise<readonly string[]>>();
    const abandonedNames = new Set<string>();
    const hiddenNamesIn = (folder: string): Promise<readonly string[]> => {
      const names = hiddenNames.get(folder) ?? hiddenPublicationNamesIn(folder);
      hiddenNames.set(folder, names);
      return names;
    };
    const live = mappings.filter((entry) => entry.deleted_at === null);
    const pageFiles = new Set(live.map((entry) => entry.file_identity));
    let byName: Map<string, (typeof mappings)[number]> | undefined;
    const mappedName = (path: string) => {
      byName ??= new Map(live.map((entry) => [pathFold(entry.rel_path), entry]));
      return byName.get(pathFold(path));
    };
    const ownedOrDocument = (file: ImportedFile): boolean =>
      byPath.get(file.relPath)?.deleted_at === null ||
      pageFiles.has(`${file.device}:${file.inode}`) ||
      inImportScope(file, false) ||
      mappedName(file.relPath) !== undefined;
    const held = new Set<string>();
    const excluded = new Map<string, string>();
    const heldAliases = new Set<string>();
    const unreadable = new Map<string, HeldEntryUnreadable>();
    const mappingsByDoc = new Map(mappings.map((mapping) => [mapping.doc_id, mapping]));
    const ownedPublicationAlias = async (relPath: string, entry: BigIntStats): Promise<boolean> => {
      const docId = await ownedPublicationAliasDocId(
        root,
        storage,
        workspaceId,
        mappingsByDoc,
        relPath,
        entry,
      );
      if (docId === undefined) {
        const abandoned = await abandonedNameOf(
          root,
          publicationsBefore,
          relPath,
          entry,
          hiddenNamesIn,
        );
        if (abandoned !== undefined) abandonedNames.add(abandoned);
        return false;
      }
      heldAliases.add(docId);
      return true;
    };
    let view: WalkFilter = filter;
    const releasing = (path: string, regularFile: boolean) =>
      this.#lastPass !== undefined && view.isNestedBrainPath?.(path, regularFile) === true;
    const excludedPath = (relPath: string): boolean =>
      !pageInScope(filter, documentPathOfFile(relPath));
    const absentFromDisk = async (relPath: string): Promise<boolean> => {
      try {
        await lstat(join(root.path, relPath));
        return false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR';
      }
    };
    const respelledOnDisk = ({ from, to }: FolderMove): boolean => {
      const atOldName = folderIdentityToRecord(root.path, from);
      return atOldName !== undefined && holdsRecordedFolder(directoryIdentities.get(to), atOldName);
    };
    const ignoredButOnDisk = async (relPath: string): Promise<boolean> =>
      !releasing(relPath, false) &&
      filter.isDirExcluded(relPath) &&
      !(await absentFromDisk(relPath));
    const liveSkillFolders = new Set(
      mappings
        .filter(
          (mapping) =>
            mapping.deleted_at === null &&
            foldCase(posix.basename(mapping.rel_path)) === foldCase(SKILL_MANIFEST),
        )
        .map((mapping) => posix.dirname(mapping.rel_path)),
    );
    const inVanishedSkillFolder = async (relPath: string): Promise<boolean> => {
      const parts = relPath.split('/');
      for (let depth = parts.length - 1; depth > 0; depth--) {
        const folder = parts.slice(0, depth).join('/');
        if (liveSkillFolders.has(folder)) return absentFromDisk(folder);
      }
      return false;
    };
    const onUntracked = this.#options.onUntrackedFileChange;
    const untrackedNames = new Set<string>();
    const heldNames = new Map<string, HeldName>();
    const diskLinks = new Set<string>();
    const heldIdentities = new Map<string, string>();
    const unreadableEntries: UnreadableEntry[] = [];
    let unreadableHold: UnreadableHold | undefined;
    const insideUnreadable = (relPath: string): boolean =>
      coveringPath(unreadable, relPath) !== undefined;
    const nameHeldDocs = new Map<string, NameHold>();
    const nameHeldPaths = new Set<string>();
    const nameHoldOf = (mapping: (typeof mappings)[number]): NameHold | undefined => {
      const previous = this.#nameHeldDocs.get(mapping.doc_id);
      const heldAt =
        coveringPath(heldNames, mapping.rel_path) ??
        (mapping.file_identity === null ? undefined : heldIdentities.get(mapping.file_identity)) ??
        (previous?.hazard === 'held-unreadable' ? undefined : previous?.relPath);
      return (heldAt === undefined ? undefined : heldNames.get(heldAt)) ?? unreadableHold;
    };
    const forgetNamesMovedAwayFrom = async (): Promise<void> => {
      const identityNow = ({ relPath, device, inode }: ImportedFile): string =>
        (overtaken.has(relPath) ? byPath.get(relPath)?.file_identity : null) ??
        `${device}:${inode}`;
      for (const { relPath } of seenTwice(files, identityNow)) {
        if (!(await absentFromDisk(relPath))) continue;
        writable.delete(relPath);
        files.splice(
          files.findIndex((file) => file.relPath === relPath),
          1,
        );
      }
      for (const [path] of seenTwice(
        directoryIdentities,
        ([, { device, inode }]) => `${device}:${inode}`,
      )) {
        if (!(await absentFromDisk(path))) continue;
        directories.delete(path);
        directoryIdentities.delete(path);
      }
    };
    const dataless = new Map<string, BigIntStats>();
    let savedAssets: Promise<ReturnType<typeof savedAssetFiles>> | undefined;
    const holdOnlineOnly = async (path: string, stat: BigIntStats): Promise<boolean> => {
      savedAssets ??= storage.transactCanonical((tx) => savedAssetFiles(tx, workspaceId));
      if ((await savedAssets)(path, stat)) return false;
      dataless.set(path, stat);
      this.#arriving.add(path);
      return true;
    };
    const walk = async (): Promise<void> => {
      for (let attempt = 0; ; attempt++) {
        const lastAttempt = attempt >= 2;
        files.length = 0;
        dataless.clear();
        writable.clear();
        readFirst.clear();
        for (const relPath of openPages.keys()) readFirst.add(relPath);
        overtaken.clear();
        directories.clear();
        directoryIdentities.clear();
        directoryListings.clear();
        directoryNames.clear();
        hiddenNames.clear();
        abandonedNames.clear();
        reused.clear();
        heldAliases.clear();
        untrackedNames.clear();
        heldNames.clear();
        diskLinks.clear();
        heldIdentities.clear();
        unreadable.clear();
        unreadableEntries.length = 0;
        unreadableHold = undefined;
        try {
          view = filter.createWalkSnapshot?.() ?? filter;
          for await (const batch of inventoryImportedDocBatches(root, view, {
            names: this.#names,
            onDirectory: (path) => {
              if (!publicationPaths.includes(path) && !insidePublicationPath(path))
                directories.add(path);
            },
            encoding: 'bytes',
            reuse,
            readFirst,
            holdOnlineOnly,
            holdAlias: ownedPublicationAlias,
            ...(onUntracked === undefined
              ? {}
              : {
                  onOtherFile: (relPath: string, view: WalkFilter) => {
                    if (!this.#untrackedFile(relPath, view)) return;
                    untrackedNames.add(relPath);
                    if (!this.#untrackedNames?.has(relPath)) this.#arriving.add(relPath);
                  },
                }),
            onDirectoryIdentity: (path, identity) => directoryIdentities.set(path, identity),
            onDirectoryListing: (directory, names, entries) => {
              directoryListings.set(directory, names);
              const nested = relative(root.path, directory).split(sep).join('/');
              const identity = directoryIdentities.get(nested);
              if (identity) this.#watchNewFolder?.(nested, identity);
              directoryNames.set(nested, lastingNames(entries.map(({ name }) => name)));
              if (nested !== '' && names.has('.git')) gitFence?.learnNestedRoot(nested);
            },
            onHeldName: (...hold) => {
              const held = heldNameOf(...hold);
              const [relPath, hazard, entry] = hold;
              heldNames.set(relPath, held);
              for (const identity of entry.fileIdentities) heldIdentities.set(identity, relPath);
              if (entry.unreadable === undefined) return;
              unreadable.set(entry.unreadable.relPath, entry.unreadable);
              if (hazard !== 'unreadable' || storedFolders.has(relPath))
                unreadableEntries.push({ unreadable: entry.unreadable, held });
            },
            isStored: (relPath, kind) =>
              kind === 'folder'
                ? storedFolders.has(relPath)
                : byPath.get(relPath)?.deleted_at === null,
            ownsLink: (relPath) => ownsDiskLink(root.path, workspaceId, ownedLinks, relPath),
            onLink: (relPath) => diskLinks.add(relPath),
            holdsChanging: lastAttempt,
            ...(this.#options.nameRules === undefined
              ? {}
              : { nameRules: this.#options.nameRules }),
          })) {
            for (const file of batch) {
              await pause();
              if (!ownedOrDocument(file) || insidePublicationPath(file.relPath)) continue;
              files.push(snapshot && !reused.has(file) ? snapshot.save(file) : file);
              writable.add(file.relPath);
              if (readFirst.has(file.relPath)) this.#saveArrived = true;
              await takeInFirst(file);
            }
          }
          await forgetNamesMovedAwayFrom();
          unreadableHold = unreadableHoldOf(unreadableEntries);
          return;
        } catch (error) {
          if (!(error instanceof InventoryChangedError) || lastAttempt) throw error;
          await setImmediate();
        }
      }
    };
    let byIdentity: Map<string, ImportedFile> | undefined;
    const walkedFile = (identity: string | null) => {
      if (identity === null) return undefined;
      byIdentity ??= new Map(files.map((file) => [`${file.device}:${file.inode}`, file]));
      return byIdentity.get(identity);
    };
    const awaitingConfirmation = (): Set<string> => {
      const walkedPaths = new Set(files.map((file) => file.relPath));
      byIdentity = undefined;
      const walkedElsewhere = (mapping: (typeof mappings)[number]): boolean => {
        const file = walkedFile(mapping.file_identity);
        return (
          file !== undefined &&
          !byPath.has(file.relPath) &&
          bornTogether(mapping.file_birth, file.birthNs)
        );
      };
      return new Set(
        mappings
          .filter(
            (mapping) =>
              mapping.deleted_at === null &&
              !heldAliases.has(mapping.doc_id) &&
              nameHoldOf(mapping) === undefined &&
              !walkedPaths.has(mapping.rel_path) &&
              !walkedElsewhere(mapping) &&
              !excludedPath(mapping.rel_path),
          )
          .map((mapping) => mapping.doc_id),
      );
    };
    const unconfirmed = new Set<string>();
    await walk();
    let removedNames = 0;
    for (const name of abandonedNames)
      await tracedRm(name).then(() => {
        removedNames += 1;
      }, keepToItsPage);
    if (removedNames > 0) await walk();
    await yieldIfEventLoopStarved();
    let missed = awaitingConfirmation();
    await yieldIfEventLoopStarved();
    for (let confirmation = 1; missed.size > 0; confirmation++) {
      const previous = missed;
      await walk();
      missed = awaitingConfirmation();
      const fresh = [...missed].filter((docId) => !previous.has(docId));
      if (fresh.length === 0) break;
      if (confirmation >= CONFIRMING_WALK_LIMIT) {
        for (const docId of fresh) unconfirmed.add(docId);
        break;
      }
    }
    this.#unconfirmedMissing = unconfirmed.size > 0;
    guard();
    await this.#downloadPages(workspaceId, dataless);
    this.#racyRead = !(await this.#onlyHostWrites(
      files.filter(
        (file) => !reused.has(file) && !overtaken.has(file.relPath) && readInsideSettleWindow(file),
      ),
      contentsOf,
      byPath,
      workspaceId,
    ));
    await yieldIfEventLoopStarved();
    if (onUntracked !== undefined) {
      const previous = this.#untrackedNames;
      this.#untrackedNames = untrackedNames;
      if (previous !== undefined) {
        const changed = [
          ...[...untrackedNames].filter((relPath) => !previous.has(relPath)),
          ...[...previous].filter((relPath) => !untrackedNames.has(relPath)),
        ];
        if (changed.length > 0) onUntracked(changed);
      }
    }
    const carriedFolders: FolderMove[] = [];
    for (const move of movedFolders(
      await recordedFolders(db, binding, bindingId),
      directories,
      directoryIdentities,
      storedFolders,
    )) {
      const respelled = respelledOnDisk(move);
      if (!respelled && !(await absentFromDisk(move.from))) continue;
      const unfinished = publicationsAtStart.some(({ record }) =>
        [record.relPath, record.sourceRemoval?.relPath].some(
          (relPath) => relPath !== undefined && pathCovers(move.from, relPath),
        ),
      );
      guard();
      await this.#assertRoot();
      const moved = unfinished
        ? undefined
        : await renameLocalFolder(storage, namespaceBinding, move);
      if (moved === undefined) {
        if (!respelled) continue;
        waitingFolders.unshift({ ...move, from: move.to, to: move.from });
        namespaceChanges.push(move.from, move.to);
        log.debug({ ...move, unfinished }, 'File sync left a respelled folder for a later pass');
        continue;
      }
      carriedFolders.push(move);
      accepted++;
      this.#unrewrittenMoves.folder({ fromFolder: move.from, toFolder: move.to });
      for (const asset of moved.assets) this.#unrewrittenMoves.asset(asset);
      for (const { from, to, moved: lifetime } of moved.docs) {
        this.#unrewrittenMoves.doc(from, to, 'rebase');
        this.#options.onNamespaceChange?.({ kind: 'renamed', from, to });
        await retireResident(this.#options, from, { status: 'renamed', newPath: to }, lifetime);
      }
      for (const destination of renamedDestinationNames(moved.docs))
        await retireUnboundResident(this.#options, destination);
    }
    if (carriedFolders.length > 0) {
      for (const move of carriedFolders)
        for (const mapping of mappings)
          if (mapping.rel_path.startsWith(`${move.from}/`))
            mapping.rel_path = movedFolderPath(move, mapping.rel_path);
      byPath.clear();
      for (const mapping of mappings) byPath.set(mapping.rel_path, mapping);
      byName = undefined;
    }
    const reportDeletion = async (relPath: string, removed: DocLifetime): Promise<void> => {
      accepted++;
      const path = documentPathOfFile(relPath);
      this.#options.onNamespaceChange?.({ kind: 'deleted', path });
      await retireResident(this.#options, path, { status: 'deleted-upstream' }, removed);
    };
    const undecodable = new Set<string>();
    const undecodableDocs = new Set<string>();
    const leftUndecoded = new Set<string>();
    for (const entry of files) {
      if (reused.has(entry)) continue;
      const file = contentsOf(entry);
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const readableSoFar = decodesStrictly(decoder, file.bytes);
      if (readableSoFar && decodesStrictly(decoder)) continue;
      if (tolerate?.(file.relPath) === true) {
        leftUndecoded.add(entry.relPath);
        continue;
      }
      const page = byPath.get(file.relPath);
      if (
        !readableSoFar &&
        page?.deleted_at === null &&
        this.#options.holdDocument?.(page.doc_id) !== true
      ) {
        await step();
        guard();
        await this.#assertRoot();
        const lineage = { id: parseDocId(page.doc_id), epoch: page.current_epoch };
        const typingQueued = (await this.#options.settleDocument?.(lineage, 0)) === false;
        const release =
          !typingQueued &&
          (await releaseNeverFilledPage(storage, namespaceBinding, page, () =>
            holdsFileAsRead(root, entry),
          ));
        if (typeof release === 'object') {
          leftUndecoded.add(entry.relPath);
          await reportDeletion(page.rel_path, release.removed);
          continue;
        }
      }
      const docId = page?.doc_id ?? `unmapped:${file.namespaceKey}`;
      await storage.transactCanonical((tx) => {
        CustodyStore.fromTransaction(tx).captureFile(
          { workspaceId, docId },
          file.relPath,
          file.bytes,
          'invalid-utf8',
        );
      });
      conflicts.push(docId);
      undecodable.add(entry.relPath);
      undecodableDocs.add(docId);
      for (const mapping of mappings) {
        if (mapping.rel_path === file.relPath || mayHoldFileOf(mapping, file))
          held.add(mapping.doc_id);
      }
    }
    await yieldIfEventLoopStarved();
    for (const file of files) {
      seen.add(carriedPath(waitingFolders, file.relPath));
      this.#ingestedRemovals.delete(file.relPath);
    }
    await yieldIfEventLoopStarved();
    const missing = live.filter((entry) => !seen.has(entry.rel_path));
    const missingByIdentity = Map.groupBy(missing, (entry) => entry.file_identity);
    const matchesFile = async (entry: (typeof mappings)[number], file: ImportedFile) =>
      !pathCovers(entry.rel_path, file.relPath) &&
      mayHoldFileOf(entry, file) &&
      (bornTogether(entry.file_birth, file.birthNs) ||
        (await holdsSyncedBytes(db, workspaceId, entry.doc_id, file.bytes)));
    const renamed = new Set<string>();
    const unplaced = new Set<string>();
    const releasedOnDisk = new Set<string>();
    const claimed: ClaimedLocalFile[] = [];
    const claim = (relPath: string, guard: ClaimedLocalFile['guard']): void => {
      claimed.push({ relPath, guard });
      log.debug({ guard }, 'File sync deferred a file the store changed during the pass');
    };
    for (const path of directories) {
      if (storage.docRegistry.resolveAssetPath(path) === undefined) continue;
      guard();
      await this.#options.retireAssetForFolder?.(path);
    }
    for (const entry of files) {
      await pause();
      if (undecodable.has(entry.relPath) || leftUndecoded.has(entry.relPath)) continue;
      const file = contentsOf(entry);
      const mapping = byPath.get(file.relPath);
      if (!reused.has(file)) guard();
      if (!mapping) {
        const admission = await projector.admitPublicationDestination(
          file,
          storage.docRegistry.idForPath(documentPathOfFile(file.relPath)),
        );
        if (admission.kind !== 'unrelated') {
          if (admission.kind === 'changed-during-read') {
            unreadable.set(file.relPath, { relPath: file.relPath, code: admission.kind });
            heldNames.set(file.relPath, {
              relPath: file.relPath,
              kind: 'document',
              hazard: 'unreadable',
              code: admission.kind,
            });
            heldIdentities.set(`${file.device}:${file.inode}`, file.relPath);
            nameHeldPaths.add(file.relPath);
          }
          if (admission.kind === 'accounted') settleObserved(file);
          if (admission.kind === 'conflict') conflicts.push(admission.docId);
          continue;
        }
        const sameFile = missingByIdentity.get(`${file.device}:${file.inode}`) ?? [];
        const candidates: typeof sameFile = [];
        for (const page of sameFile)
          if (!renamed.has(page.doc_id) && (await matchesFile(page, file))) candidates.push(page);
        let candidate = candidates.length === 1 ? candidates[0] : undefined;
        if (!candidate) {
          const page = mappedName(file.relPath);
          if (
            page &&
            !seen.has(page.rel_path) &&
            !renamed.has(page.doc_id) &&
            nameHoldOf(page) === undefined
          ) {
            const original = walkedFile(page.file_identity);
            if (
              !original ||
              original.relPath === entry.relPath ||
              byPath.has(original.relPath) ||
              !(await matchesFile(page, contentsOf(original)))
            )
              candidate = page;
          }
        }
        if (candidate) {
          const outcome = await renameLocalFile(
            storage,
            namespaceBinding,
            root.path,
            candidate,
            file,
            (tx, proposal) => {
              if (this.#options.holdDocument?.(candidate.doc_id)) return { kind: 'held' };
              const read = file.bytes.length === 0 ? { ...proposal, keepNewer } : proposal;
              return (
                this.#readOutside(tx, file, read, 'watcher', candidate.rel_path) ?? { kind: 'held' }
              );
            },
          );
          if (outcome !== 'diverged') {
            if (outcome === false) namespaceChanges.push(file.relPath);
            else if ('clashesWith' in outcome) {
              const held: HeldName = {
                hazard: 'name-clash',
                kind: 'document',
                relPath: file.relPath,
                renamedFrom: candidate.rel_path,
                clashesWith: outcome.clashesWith,
              };
              heldNames.set(file.relPath, held);
              heldIdentities.set(`${file.device}:${file.inode}`, file.relPath);
              nameHeldPaths.add(outcome.clashesWith);
              const owner = storage.docRegistry.idForPath(documentPathOfFile(outcome.clashesWith));
              if (owner !== undefined) {
                nameHeldDocs.set(owner, held);
                await storage.transactCanonical((tx) => {
                  const key = { workspaceId, docId: owner };
                  const custody = CustodyStore.fromTransaction(tx);
                  if (
                    custody.readMapping(key) === null &&
                    custody.readPublication(key) === null &&
                    destinationHoldPath(tx, bindingId, key) === file.relPath
                  )
                    custody.clearConflicts(key);
                });
              }
            } else {
              ingest(file);
              ingestRemoval(candidate.rel_path);
              renamed.add(candidate.doc_id);
              this.#options.outsideWrites?.renamedOnDisk(candidate.doc_id, file.relPath);
              accepted++;
              if (outcome.decision.kind === 'held' && file.bytes.length === 0) {
                emptied.add(file.relPath);
                held.add(candidate.doc_id);
              }
              const from = documentPathOfFile(candidate.rel_path);
              const to = documentPathOfFile(file.relPath);
              if (!outcome.adopted) {
                const destination = posix.dirname(file.relPath);
                const wholeFolderMoved =
                  destination !== '.' &&
                  !storedFolders.has(destination) &&
                  !carriedFolders.some((move) => pathCovers(move.to, destination)) &&
                  (await absentFromDisk(posix.dirname(candidate.rel_path)));
                this.#unrewrittenMoves.doc(from, to, wholeFolderMoved ? 'keep' : 'rebase');
              }
              this.#options.onNamespaceChange?.({ kind: 'renamed', from, to });
              await retireResident(
                this.#options,
                from,
                { status: 'renamed', newPath: to },
                outcome.moved,
              );
              for (const destination of renamedDestinationNames([{ from, to }]))
                await retireUnboundResident(this.#options, destination);
              const { decision } = outcome;
              if (decision.kind === 'accepted') await publishTakenIn(candidate.doc_id, decision);
              else if (decision.kind !== 'unchanged' && decision.kind !== 'held')
                conflicts.push(candidate.doc_id);
            }
            continue;
          }
        }
        if (!inImportScope(file, false)) continue;
        const owner = storage.docRegistry.idForPath(documentPathOfFile(file.relPath));
        if (owner !== undefined) {
          const ownerMapping = mappingsByDoc.get(owner);
          if (ownerMapping?.deleted_at === null && ownerMapping.rel_path !== file.relPath) continue;
          if (this.#options.holdDocument?.(owner) === true) {
            namespaceChanges.push(file.relPath);
            continue;
          }
          const adopted = await adoptUnwrittenPage(storage, namespaceBinding, owner, file, embeds);
          if (adopted !== undefined) {
            if (adopted.kind === 'accepted') {
              accepted++;
              await publishTakenIn(owner, adopted);
            } else if (adopted.kind !== 'unchanged') conflicts.push(owner);
            continue;
          }
        }
        if (storage.docRegistry.resolveAssetPath(file.relPath) !== undefined) {
          await this.#options.retireAssetForDocument?.(file.relPath);
          if (storage.docRegistry.resolveAssetPath(file.relPath) !== undefined) continue;
        }
        const created = await createLocalFile(
          storage,
          namespaceBinding,
          root.path,
          file,
          embeds,
          obligationsSeen,
        );
        if (typeof created === 'number') {
          operationsOnDisk.add(created);
          const path = documentPathOfFile(file.relPath);
          const docId = storage.docRegistry.idForPath(path);
          if (docId !== undefined)
            this.#options.outsideWrites?.rememberNewFile(file, { workspaceId, docId });
          ingest(file);
          accepted++;
          this.#options.onNamespaceChange?.({ kind: 'created', path });
          await retireUnboundResident(this.#options, path);
        } else if (created === false) namespaceChanges.push(file.relPath);
        else claim(file.relPath, created);
        continue;
      }
      if (mapping.deleted_at !== null) continue;
      if (reused.has(file) || overtaken.has(file.relPath)) {
        if (reused.has(file) && !overtaken.has(file.relPath))
          this.#options.outsideWrites?.rememberFile(file, { workspaceId, docId: mapping.doc_id });
        settleObserved(file);
        continue;
      }
      if (
        this.#options.holdIntake?.(file.relPath) === true ||
        this.#options.holdDocument?.(mapping.doc_id) === true
      )
        continue;
      const docId = parseDocId(mapping.doc_id);
      const decision = await readEdit(docId, file);
      if (decision === undefined) {
        emptied.add(file.relPath);
        held.add(docId);
        writable.delete(file.relPath);
        this.#unchanged.delete(file.relPath);
        continue;
      }
      if (decision.kind !== 'conflict' || decision.reason !== 'conflict-markers') {
        if (this.#heldForMarkers.delete(docId))
          log.info(
            {
              'doc.name': documentPathOfFile(file.relPath),
              outcome: 'held-for-conflict-markers-released',
            },
            'A page no longer waits for a Git conflict in its file to be resolved',
          );
      } else if (!this.#heldForMarkers.has(docId)) {
        this.#heldForMarkers.add(docId);
        log.warn(
          {
            'doc.name': documentPathOfFile(file.relPath),
            outcome: 'held-for-conflict-markers',
          },
          'A page is not saved until the Git conflict in its file is resolved',
        );
      }
      const baseSeq = baseSeqs.get(docId);
      if (
        decision.kind === 'unchanged' &&
        baseSeq !== undefined &&
        !unpublishedSeqs.has(baseSeq) &&
        file.settledWhenRead &&
        !this.#options.outsideWrites?.holds(docId)
      )
        this.#confirm({ docId, baseSeq, file: { ...file, bytes: NO_BYTES } });
      else this.#unchanged.delete(file.relPath);
      if (decision.kind === 'unchanged') settleObserved(file);
      if (decision.kind === 'accepted') {
        ingest(file);
        accepted++;
        writable.add(file.relPath);
        await publishTakenIn(docId, decision);
      } else if (decision.kind !== 'unchanged') conflicts.push(docId);
    }
    await yieldIfEventLoopStarved();
    for (const path of [...unreadable.keys(), ...undecodable]) {
      const page = mappedName(path);
      if (page && page.rel_path !== path && !seen.has(page.rel_path) && !renamed.has(page.doc_id)) {
        held.add(page.doc_id);
        nameHeldPaths.add(page.rel_path);
        const hold = nameHoldOf(page) ?? heldNames.get(path);
        if (hold !== undefined) nameHeldDocs.set(page.doc_id, hold);
      }
    }
    this.#options.outsideWrites?.forgetMissing(seen);
    for (const relPath of this.#unchanged.keys()) {
      if (!seen.has(relPath)) this.#unchanged.delete(relPath);
    }
    for (const relPath of this.#ingested.keys()) {
      if (!seen.has(relPath)) this.#ingested.delete(relPath);
    }
    await yieldIfEventLoopStarved();
    const publications = await storage.transactCanonical((tx) =>
      CustodyStore.fromTransaction(tx).listPublications(workspaceId),
    );
    for (const { relPath } of await this.#takeInHiddenTexts(
      { bindingId, generation: binding.generation, bindingEpoch: binding.binding_epoch },
      [...this.#publicationsToRead.values()].filter(
        ({ docId, relPath }) =>
          this.#options.holdIntake?.(relPath) !== true &&
          this.#options.holdDocument?.(docId) !== true,
      ),
      publishResident,
    )) {
      accepted++;
      writable.add(relPath);
    }
    const publishing = new Set(publications.map(({ key }) => key.docId));
    const finalSaves = new Set(
      unpublished
        .filter(
          (row) =>
            row.deleted === 0 &&
            byPath.get(row.rel_path)?.doc_id === row.doc_id &&
            view.isNestedBrainPath?.(row.rel_path, true),
        )
        .map((row) => row.doc_id),
    );
    const confirmedMissing = new Set<string>();
    const trashedThisPass: {
      readonly relPath: string;
      readonly kind: 'doc' | 'folder';
      readonly id: string;
    }[] = [];
    const joinedUnder = (folder: string) => {
      const under = trashedThisPass.filter((removal) => removal.relPath.startsWith(`${folder}/`));
      return {
        docIds: under.filter((removal) => removal.kind === 'doc').map((removal) => removal.id),
        folderIds: under
          .filter((removal) => removal.kind === 'folder')
          .map((removal) => removal.id),
      };
    };
    for (const mapping of missing) {
      if (
        !renamed.has(mapping.doc_id) &&
        !held.has(mapping.doc_id) &&
        !heldAliases.has(mapping.doc_id) &&
        !unconfirmed.has(mapping.doc_id)
      ) {
        const nameHold = nameHoldOf(mapping);
        if (nameHold !== undefined) {
          if (
            nameHold.hazard !== 'symlink' ||
            nameHold.relPath !== mapping.rel_path ||
            storage.docRegistry.pathForId(parseDocId(mapping.doc_id)) === mapping.rel_path
          ) {
            held.add(mapping.doc_id);
            nameHeldPaths.add(mapping.rel_path);
            nameHeldDocs.set(mapping.doc_id, nameHold);
          }
          continue;
        }
        const withheldSidecar =
          isAppleDoubleSidecarPath(mapping.rel_path) && excludedPath(mapping.rel_path);
        const excludedPage = !withheldSidecar && excludedPath(mapping.rel_path);
        if (finalSaves.has(mapping.doc_id)) continue;
        const nested = releasing(mapping.rel_path, true);
        const waitForSave = nested && finalSaves.size > 0 && !this.#excluded.has(mapping.doc_id);
        if (
          waitForSave ||
          (excludedPage && !nested && !(await inVanishedSkillFolder(mapping.rel_path)))
        ) {
          if (
            this.#pathOf(mapping.doc_id) === mapping.rel_path &&
            !publishing.has(mapping.doc_id) &&
            !inWaitingFolder(mapping.rel_path)
          ) {
            excluded.set(mapping.doc_id, mapping.rel_path);
          } else {
            namespaceChanges.push(mapping.rel_path);
            releasedOnDisk.add(mapping.rel_path);
          }
          unplaced.add(mapping.doc_id);
          continue;
        }
        if (publishing.has(mapping.doc_id)) {
          conflicts.push(mapping.doc_id);
          continue;
        }
        if (
          this.#options.holdDocument?.(mapping.doc_id) === true ||
          inWaitingFolder(mapping.rel_path)
        ) {
          namespaceChanges.push(mapping.rel_path);
          unplaced.add(mapping.doc_id);
          continue;
        }
        await pause();
        guard();
        await this.#assertRoot();
        const deletion = withheldSidecar
          ? await retireLocalFile(storage, namespaceBinding, mapping)
          : await deleteLocalFile(storage, namespaceBinding, mapping, {
              rendersAsBaseline: this.#options.rendersAsBaseline,
              deletes: 'trash',
            });
        if (deletion === 'kept') {
          if (!nested && (excludedPage || missed.has(mapping.doc_id)))
            confirmedMissing.add(mapping.doc_id);
        } else if (deletion === false) {
          namespaceChanges.push(mapping.rel_path);
          unplaced.add(mapping.doc_id);
        } else {
          if (!withheldSidecar)
            trashedThisPass.push({ relPath: mapping.rel_path, kind: 'doc', id: mapping.doc_id });
          ingestRemoval(mapping.rel_path);
          await reportDeletion(mapping.rel_path, deletion.removed);
        }
      }
    }
    await yieldIfEventLoopStarved();
    const folderMappings = [...(await recordedFolders(db, binding, bindingId))].reverse();
    const missingAssetFolders = new Set<string>();
    let checkedAssets = false;
    const walkedFolders = [...directoryIdentities];
    const movedAsideFolders: MovedAsideFolderHold[] = [];
    let listingsMatch: boolean | undefined;
    for (const mapping of folderMappings) {
      await pause();
      if (mapping.path !== mapping.rel_path || inWaitingFolder(mapping.rel_path)) continue;
      if (insideUnreadable(mapping.rel_path)) continue;
      if (await ignoredButOnDisk(mapping.rel_path)) continue;
      if (directories.has(mapping.rel_path)) {
        const current = directoryIdentities.get(mapping.rel_path);
        if (current !== undefined && !holdsRecordedFolder(current, mapping)) {
          const movedTo = walkedFolders.find(([, walked]) =>
            holdsRecordedFolder(walked, mapping),
          )?.[0];
          if (movedTo !== undefined) {
            movedAsideFolders.push({
              relPath: mapping.rel_path,
              hazard: 'folder-moved-aside',
              movedTo,
              recorded: { device: mapping.device, inode: mapping.inode, birth: mapping.birth },
            });
          } else {
            listingsMatch ??= await directoryListingsMatch(directoryListings);
            if (listingsMatch)
              await adoptRecreatedFolder(storage, namespaceBinding, mapping, current);
          }
        }
        continue;
      }
      const descendants = storage.docRegistry
        .folderGraph()
        .filter(
          (folder) => folder.path === mapping.path || folder.path.startsWith(`${mapping.path}/`),
        );
      const assets = descendants.flatMap((folder) => folder.assets ?? []);
      if (assets.length > 0 && descendants.every((folder) => folder.docs.length === 0)) {
        if (!checkedAssets) {
          const replaced = replacedFolderPaths(recovered);
          await this.#options.reconcileAssets?.(
            (path) =>
              tolerate?.(path) === true ||
              insideUnreadable(path) ||
              underHeldFolder(replaced, path) ||
              localDiskNameHold(path, this.#options.nameRules ?? LOCAL_DISK_NAME_RULES) !== null,
          );
          checkedAssets = true;
        }
        if (assets.some(({ path }) => storage.docRegistry.resolveAssetPath(path))) {
          missingAssetFolders.add(mapping.rel_path);
          continue;
        }
      }
      if (descendants.some((folder) => folder.docs.length > 0)) {
        if (releasing(mapping.rel_path, false)) continue;
        const contained = descendants.flatMap((folder) =>
          folder.docs.map((name) => storage.docRegistry.idForPath(name)),
        );
        if (
          contained.some((id) => id === undefined || unplaced.has(id) || conflicts.includes(id))
        ) {
          if (contained.every((id) => id !== undefined && excluded.has(id))) continue;
          namespaceChanges.push(mapping.rel_path);
          if (!contained.includes(undefined)) releasedOnDisk.add(mapping.rel_path);
          continue;
        }
        await this.#assertRoot();
        await storage.transactCanonical((tx) => {
          tx.query(
            'DELETE FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND folder_id = ? AND rel_path = ?',
            [
              bindingId,
              binding.generation,
              binding.binding_epoch,
              mapping.folder_id,
              mapping.rel_path,
            ],
          );
        });
        continue;
      }
      await this.#assertRoot();
      if (
        await deleteEmptyLocalFolder(
          storage,
          namespaceBinding,
          mapping,
          joinedUnder(mapping.rel_path),
        )
      )
        trashedThisPass.push({
          relPath: mapping.rel_path,
          kind: 'folder',
          id: mapping.folder_id,
        });
      else namespaceChanges.push(mapping.rel_path);
    }
    const renamedFrom = new Set(
      folderMappings
        .filter((mapping) => mapping.path !== mapping.rel_path)
        .map((mapping) => mapping.rel_path),
    );
    if (renamedFrom.size > 0 || trashedThisPass.some(({ relPath }) => releasing(relPath, true))) {
      const unprojected = (
        await db.query<{ folder_id: string; path: string }>(
          `${LIVE_FOLDER_PATHS} SELECT paths.folder_id, paths.path FROM paths
          WHERE NOT EXISTS (SELECT 1 FROM local_projected_folders m
            WHERE m.binding_id = ? AND m.generation = ? AND m.binding_epoch = ? AND m.folder_id = paths.folder_id) ORDER BY length(paths.path) DESC`,
          [binding.brain_id, bindingId, binding.generation, binding.binding_epoch],
        )
      ).rows;
      for (const folder of unprojected)
        if (
          (renamedFrom.has(folder.path) || releasing(folder.path, false)) &&
          !directories.has(folder.path) &&
          !(await ignoredButOnDisk(folder.path))
        ) {
          await this.#assertRoot();
          await deleteEmptyLocalFolder(storage, namespaceBinding, folder, joinedUnder(folder.path));
        }
    }
    await yieldIfEventLoopStarved();
    guard();
    await this.#importDiskLinks(
      [...diskLinks, ...(await toolRootLinks(root.path))],
      namespaceBinding,
      view,
    );
    const mappedFolders = new Set(
      (
        await db.query<{ rel_path: string }>(
          'SELECT rel_path FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ?',
          [bindingId, binding.generation, binding.binding_epoch],
        )
      ).rows.map((entry) => entry.rel_path),
    );
    const canonicalFolders = new Set(storage.docRegistry.folderGraph().map((entry) => entry.path));
    for (const path of directories) {
      if (
        isReservedBrainStatePath(path) ||
        insideUnreadable(path) ||
        mappedFolders.has(path) ||
        canonicalFolders.has(path) ||
        inWaitingFolder(path)
      )
        continue;
      const result = await createLocalFolder(storage, namespaceBinding, root.path, path);
      if (!result.ok) namespaceChanges.push(path);
    }
    for (const relPath of observed.keys())
      recordObserved(relPath, (type) =>
        type === 'delete' && !this.#ingestedRemovals.delete(relPath) && ownRemovals.has(relPath)
          ? 'self-removal-skip'
          : 'dispatched',
      );
    for (const relPath of observedFolders.keys())
      settle(observedFolders, this.#observedFolders, relPath, () => 'dispatched');
    await this.#assertRoot();
    const blocking = tolerate
      ? namespaceChanges.filter((path) => !tolerate(path))
      : namespaceChanges;
    for (const docId of unplaced) held.add(docId);
    const heldPaths = new HeldPaths();
    for (const paths of [undecodable, blocking, excluded.values(), nameHeldPaths, emptied])
      for (const path of paths) heldPaths.add(path);
    if (heldPaths.size > 0) {
      const pending = (
        await db.query<{ doc_id: string; rel_path: string }>(
          'SELECT doc_id, rel_path FROM local_projection_obligations WHERE binding_id = ? AND settled_at IS NULL AND superseded_by IS NULL',
          [bindingId],
        )
      ).rows;
      const pathsOf = new Map<string, Set<string>>();
      const relate = (docId: string, relPath: string | undefined): void => {
        if (relPath === undefined) return;
        const paths = pathsOf.get(docId) ?? new Set<string>();
        paths.add(relPath);
        pathsOf.set(docId, paths);
      };
      for (const mapping of mappings) {
        relate(mapping.doc_id, mapping.rel_path);
        relate(mapping.doc_id, storage.docRegistry.pathForId(parseDocId(mapping.doc_id)));
      }
      for (const row of pending) relate(row.doc_id, row.rel_path);
      for (const { key, record } of publications) {
        relate(key.docId, record.relPath);
        relate(key.docId, record.sourceRemoval?.relPath);
      }
      const expanded = new Set<string>();
      for (let grew = true; grew; ) {
        grew = false;
        for (const [docId, paths] of pathsOf) {
          if (
            expanded.has(docId) ||
            !(held.has(docId) || [...paths].some((path) => heldPaths.touches(path)))
          )
            continue;
          expanded.add(docId);
          held.add(docId);
          for (const path of paths) heldPaths.add(path);
          grew = true;
        }
        for (const folder of folderMappings) {
          if (
            folder.path === folder.rel_path ||
            (heldPaths.has(folder.rel_path) && heldPaths.has(folder.path)) ||
            !(heldPaths.heldInside(folder.rel_path) || heldPaths.heldInside(folder.path))
          )
            continue;
          heldPaths.add(folder.rel_path);
          heldPaths.add(folder.path);
          grew = true;
        }
      }
    }
    const skip =
      heldPaths.size === 0 && unreadable.size === 0 && missingAssetFolders.size === 0
        ? tolerate
        : (relPath: string) =>
            tolerate?.(relPath) === true ||
            missingAssetFolders.has(relPath) ||
            insideUnreadable(relPath) ||
            heldPaths.touches(relPath);
    await this.#rewriteMovedReferences();
    guard();
    keepNewer.settle();
    const catalogChanges = this.#catalogChanges;
    failedEarly.length = 0;
    this.#saveArrived = this.#savesDuringPass.size > 0;
    const drained = await projector.drain({
      confirmedMissing,
      whileAttachmentsAreRead: pause,
      ...(skip ? { skip } : {}),
    });
    if (drained.fenced !== true && drained.stopped !== true)
      this.#arriving = new Set(dataless.keys());
    this.#projectedCatalogChanges =
      skip === undefined && projectedEverything(drained, NO_STANDING_CONFLICTS)
        ? catalogChanges
        : undefined;
    if (drained.unconfirmedMissing !== undefined) this.#unconfirmedMissing = true;
    const waitingForWriter = new Set(drained.waitingForWriter);
    for (const id of recovered.waitingForWriter ?? []) {
      if (held.has(id)) waitingForWriter.add(id);
    }
    const failedPublications = new Map(
      [...failedEarly, ...(drained.failedPublications ?? [])].map((failed) => [
        failed.docId,
        failed,
      ]),
    );
    const projection = {
      ...drained,
      settled: drained.settled + settledEarly,
      ...(failedPublications.size > 0
        ? { failedPublications: [...failedPublications.values()] }
        : {}),
      ...(waitingForWriter.size > 0 ? { waitingForWriter: [...waitingForWriter] } : {}),
    };
    for (const id of waitingForWriter) held.add(id);
    const heldOnly = [...held].filter((docId) => !conflicts.includes(docId));
    for (const held of projection.heldNames ?? []) {
      const found = heldNames.get(held.relPath);
      if (found === undefined) heldNames.set(held.relPath, held);
      else if (held.atNewPath === true && found.hazard === held.hazard)
        heldNames.set(held.relPath, held);
    }
    if (projection.fenced !== true && projection.stopped !== true)
      this.#reportHeldNames(heldNames, [...unreadable.values()]);
    this.#nameHeldDocs = nameHeldDocs;
    this.#excluded = excluded;
    this.#movedAsideFolders = movedAsideFolders;
    this.#nativeCreates.clear();
    for (const [path, { watcher }] of this.#extraWatches) {
      if (directoryIdentities.has(path)) continue;
      watcher.close();
      this.#extraWatches.delete(path);
    }
    this.#checkedFolders = new Map(
      [...directoryIdentities].flatMap(([path, identity]) => {
        const names = directoryNames.get(path);
        return names === undefined ? [] : [[path, { identity, names }] as const];
      }),
    );
    const pendingRetirements = this.#pendingRetirements();
    const heldConflicts = [
      ...new Set([
        ...conflicts.filter((docId) => !undecodableDocs.has(docId)),
        ...projection.conflicts,
      ]),
    ].sort();
    this.#holds = standingHolds({
      heldNames,
      heldIdentities,
      conflicts: heldConflicts,
      claimed: claimed.map(({ relPath }) => relPath),
      storeRefusedNames: namespaceChanges.some((path) => !releasedOnDisk.has(path)),
      heldFolders: (projection.heldFolders?.length ?? 0) > 0,
    });
    return {
      accepted,
      conflicts,
      namespaceChanges: blocking,
      ...(blocking.length < namespaceChanges.length
        ? { toleratedNamespaceChanges: namespaceChanges.filter((path) => !blocking.includes(path)) }
        : {}),
      ...(claimed.length > 0 ? { claimed } : {}),
      ...(heldOnly.length > 0 ? { held: heldOnly } : {}),
      ...(undecodable.size > 0 ? { unreadable: [...undecodable].sort() } : {}),
      ...(heldNames.size > 0
        ? {
            heldNames: [...heldNames.values()].sort((a, b) =>
              a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
            ),
          }
        : {}),
      ...(this.#refusedLinks.size > 0
        ? { refusedLinks: [...this.#refusedLinks.keys()].sort() }
        : {}),
      projection,
      ...(projection.fenced === true ? { fenced: { reasons: [GIT_TRANSITION_FENCE] } } : {}),
      ...(pendingRetirements === undefined ? {} : { pendingRetirements }),
    };
  }
}

interface RecordedFolder extends FolderIdentity {
  readonly folder_id: string;
  readonly rel_path: string;
  readonly path: string;
}

async function recordedFolders(
  db: BrainDb,
  binding: {
    readonly generation: string;
    readonly binding_epoch: number;
    readonly brain_id: string;
  },
  bindingId: string,
): Promise<readonly RecordedFolder[]> {
  return (
    await db.query<RecordedFolder>(
      `${LIVE_FOLDER_PATHS} SELECT m.folder_id, m.rel_path, paths.path, m.device, m.inode, m.birth FROM local_projected_folders m
      JOIN paths ON paths.folder_id = m.folder_id
      WHERE m.binding_id = ? AND m.generation = ? AND m.binding_epoch = ?
      ORDER BY length(m.rel_path)`,
      [binding.brain_id, bindingId, binding.generation, binding.binding_epoch],
    )
  ).rows;
}

function movedFolders(
  recorded: readonly RecordedFolder[],
  walked: ReadonlySet<string>,
  identities: ReadonlyMap<string, FolderIdentity>,
  known: ReadonlySet<string>,
): FolderMove[] {
  const moves: FolderMove[] = [];
  for (const folder of recorded) {
    if (folder.path !== folder.rel_path) continue;
    const relPath = carriedPath(moves, folder.rel_path);
    if (walked.has(relPath)) continue;
    const holders = [...identities].filter(
      ([path, identity]) =>
        walked.has(path) &&
        !known.has(path) &&
        !isReservedBrainStatePath(path) &&
        holdsRecordedFolder(identity, folder),
    );
    const [holder] = holders;
    if (holders.length === 1 && holder !== undefined)
      moves.push({ folderId: folder.folder_id, from: relPath, to: holder[0] });
  }
  return moves;
}

function carriedPath(moves: readonly FolderMove[], relPath: string): string {
  let carried = relPath;
  for (const move of moves)
    if (pathCovers(move.from, carried)) carried = movedFolderPath(move, carried);
  return carried;
}

function seenTwice<Sighting>(
  sightings: Iterable<Sighting>,
  identityOf: (sighting: Sighting) => string,
): Sighting[] {
  return [...Map.groupBy(sightings, identityOf).values()].filter(({ length }) => length > 1).flat();
}

class InventorySnapshot {
  readonly #db = new DatabaseSync('');
  readonly #save;
  readonly #load;

  constructor() {
    this.#db.exec('CREATE TABLE files(path TEXT PRIMARY KEY, bytes BLOB NOT NULL)');
    this.#save = this.#db.prepare('INSERT OR REPLACE INTO files VALUES (?, ?)');
    this.#load = this.#db.prepare('SELECT bytes FROM files WHERE path = ?');
  }

  save(file: ImportedFile): ImportedFile {
    this.#save.run(file.relPath, packScratchBytes(file.bytes));
    return { ...file, bytes: NO_BYTES };
  }

  read(file: ImportedFile): ImportedFile {
    const packed = this.#load.get(file.relPath)?.bytes;
    if (!(packed instanceof Uint8Array)) throw new Error('Missing file in the move snapshot');
    return { ...file, bytes: unpackScratchBytes(packed) };
  }

  [Symbol.dispose]() {
    this.#db.close();
  }
}

class PassStopped extends Error {
  constructor() {
    super('Local file sync stopped a pass for shutdown');
    this.name = 'PassStopped';
  }
}

interface SyncedFile {
  readonly bytes: Uint8Array;
  readonly fileIdentity: string | null;
}

type FullPassReason =
  | 'no-clean-pass'
  | 'last-pass-held'
  | 'intake-pending'
  | 'outside-change-reported'
  | 'disk-differs-from-custody'
  | 'git-busy'
  | 'git-changed'
  | 'projection-held'
  | 'retirement-blocked';

function isMissingEntry(error: unknown): boolean {
  const code = boundedErrnoCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function syncedFileOnDisk(
  path: string,
  synced: SyncedFile,
): Promise<BigIntStats | undefined> {
  let entry: BigIntStats;
  try {
    entry = await lstat(path, { bigint: true });
  } catch (error) {
    if (isMissingEntry(error)) return undefined;
    throw error;
  }
  if (
    !entry.isFile() ||
    entry.nlink !== 1n ||
    isDatalessFile(path) ||
    (synced.fileIdentity !== null && `${entry.dev}:${entry.ino}` !== synced.fileIdentity)
  )
    return undefined;
  let file: Awaited<ReturnType<typeof readPublicationFile>>;
  try {
    file = await readPublicationFile(path);
  } catch (error) {
    if (error instanceof PublicationFileError) return undefined;
    throw error;
  }
  return file !== null && equalPublicationBytes(file.bytes, synced.bytes) ? entry : undefined;
}

async function stillHoldsSynced(path: string, synced: SyncedFile): Promise<boolean> {
  try {
    return (await syncedFileOnDisk(path, synced)) !== undefined;
  } catch (error) {
    if (osErrorCode(error) === undefined) throw error;
    return false;
  }
}

async function nothingOnDisk(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (isMissingEntry(error)) return true;
    throw error;
  }
}

const LEFT_HELD = {
  accepted: () => false,
  conflicts: (pass, standing) => pass.conflicts.some((docId) => !standing.has(docId)),
  namespaceChanges: (pass) => pass.namespaceChanges.length > 0,
  toleratedNamespaceChanges: (pass) => (pass.toleratedNamespaceChanges?.length ?? 0) > 0,
  claimed: (pass) => (pass.claimed?.length ?? 0) > 0,
  held: (pass, standing, excluded) =>
    pass.held?.some((id) => !standing.has(id) && !excluded.has(id)) === true,
  unreadable: (pass) => (pass.unreadable?.length ?? 0) > 0,
  heldNames: (pass) => pass.heldNames?.some(({ hazard }) => hazard !== 'unreadable') === true,
  refusedLinks: () => false,
  fenced: (pass) => pass.fenced !== undefined,
  pendingRetirements: (pass) => (pass.pendingRetirements?.blocked.length ?? 0) > 0,
  projection: (pass, standing) => !projectedEverything(pass.projection, standing),
} as const satisfies Record<
  keyof LocalFileSyncPass,
  (
    pass: LocalFileSyncPass,
    standing: ReadonlySet<string>,
    excluded: ReadonlyMap<string, string>,
  ) => boolean
>;

function intakeLeftNothingHeld(
  pass: LocalFileSyncPass,
  standing: ReadonlySet<string>,
  excluded: ReadonlyMap<string, string>,
): boolean {
  return Object.values(LEFT_HELD).every((leftHeld) => !leftHeld(pass, standing, excluded));
}

function projectedEverything(projection: ProjectionPass, standing: ReadonlySet<string>): boolean {
  return (
    projection.conflicts.every((docId) => standing.has(docId)) &&
    !projection.waitingForWriter?.some((id) => !standing.has(id)) &&
    (projection.failedPublications?.length ?? 0) === 0 &&
    (projection.heldNames?.length ?? 0) === 0 &&
    (projection.heldFolders?.length ?? 0) === 0 &&
    projection.unconfirmedMissing === undefined &&
    projection.fenced !== true &&
    projection.stopped !== true
  );
}

function stoppedPass(): LocalFileSyncPass {
  return {
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [], stopped: true },
  };
}

function fencedPass(
  reasons: readonly string[],
  pendingRetirements?: PendingResidentRetirements,
): LocalFileSyncPass {
  return {
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
    fenced: { reasons },
    ...(pendingRetirements === undefined ? {} : { pendingRetirements }),
  };
}

function isPagePath(relPath: string): boolean {
  return fileRouteOfName(relPath) === 'page';
}

function dispatchedKind(
  relPath: string,
  event: NativeFolderEvent,
  knownFolder: (relPath: string) => boolean,
): string | undefined {
  if (isPagePath(relPath)) return event.type;
  if (isSupportedAssetFile(relPath, LINKABLE_ASSET_EXTENSIONS))
    return event.type === 'delete' ? 'asset-delete' : 'asset-create';
  if (event.type === 'delete') return knownFolder(relPath) ? 'folder-delete' : 'file-delete';
  let directory: boolean;
  try {
    directory = lstatSync(event.path).isDirectory();
  } catch {
    return undefined;
  }
  if (directory) return 'folder-create';
  return event.type === 'create' ? 'file-create' : 'file-update';
}

export function passHolds(pass: LocalFileSyncPass): {
  readonly documents: readonly string[];
  readonly folders: readonly string[];
} {
  return {
    documents: [
      ...new Set([
        ...pass.conflicts,
        ...(pass.held ?? []),
        ...pass.projection.conflicts,
        ...(pass.projection.unconfirmedMissing ?? []),
        ...(pass.projection.failedPublications?.map(({ docId }) => docId) ?? []),
        ...(pass.pendingRetirements?.blocked.flatMap((block) =>
          block.docId === undefined ? [] : [block.docId],
        ) ?? []),
      ]),
    ].sort(),
    folders: heldFolderPaths(pass.projection),
  };
}

function failedPublicationHold(
  projection: ProjectionPass,
  docId: string,
  relPath: string,
): PublicationFailedHold | undefined {
  const page = projection.failedPublications?.find((failed) => failed.docId === docId);
  if (page !== undefined)
    return { relPath: page.relPath, hazard: 'publication-failed', kind: 'document', failure: page };
  const folder = projection.heldFolders?.find(
    (held) => held.reason === 'publication-failed' && pathCovers(held.relPath, relPath),
  );
  return folder?.reason === 'publication-failed'
    ? {
        relPath: folder.relPath,
        hazard: 'publication-failed',
        kind: 'folder',
        failure: folder.failure,
      }
    : undefined;
}

const FILE_ONLY_ONLINE = new Set(['UNKNOWN', 'SF_DATALESS']);

export function failedToWrite(pass: LocalFileSyncPass, docId: string, relPath: string): boolean {
  const failure = failedPublicationHold(pass.projection, docId, relPath)?.failure;
  if (failure !== undefined)
    return (
      failure.code !== undefined &&
      failure.code !== 'changed-during-read' &&
      !failure.needs &&
      !failure.waitsOn
    );
  return (pass.heldNames ?? []).some(
    (held) =>
      held.hazard === 'unreadable' &&
      held.code !== 'changed-during-read' &&
      !FILE_ONLY_ONLINE.has(held.code) &&
      pathCovers(held.relPath, relPath),
  );
}

function retriesFailedWrites(projection: ProjectionPass): boolean {
  return (
    (projection.failedPublications ?? []).some((failed) => failed.needs === undefined) ||
    (projection.heldFolders ?? []).some(
      (held) => held.reason === 'publication-failed' && held.failure.needs === undefined,
    )
  );
}

export function replacedFolderPaths(projection: ProjectionPass): readonly string[] {
  return [
    ...new Set(
      (projection.heldFolders ?? [])
        .filter(({ reason }) => reason === 'folder-replaced')
        .map(({ relPath }) => relPath),
    ),
  ].sort();
}

export function unwrittenPaths(projection: ProjectionPass): {
  readonly retried: readonly string[];
  readonly awaitingDiskChange: readonly string[];
} {
  const failedFolders = new Map(
    (projection.heldFolders ?? []).flatMap((held) =>
      held.reason === 'publication-failed' ? [[held.folderId, held] as const] : [],
    ),
  );
  const entries = [
    ...(projection.failedPublications ?? []).map((failed) => ({
      relPath: failed.relPath,
      label: escapeNameForDisplay(failed.relPath),
      failure: failed,
    })),
    ...[...failedFolders.values()].map((held) => ({
      relPath: held.relPath,
      label: `${escapeNameForDisplay(held.relPath)}/`,
      failure: held.failure,
    })),
  ];
  const retried: string[] = [];
  const awaitingDiskChange: string[] = [];
  for (const { relPath, label, failure } of entries) {
    const error = describePublicationFailure(failure);
    if (failure.needs !== undefined)
      awaitingDiskChange.push(`${label} (${error}; ${diskChangeFound(failure.needs, relPath)})`);
    else if (failure.waitsOn !== undefined)
      retried.push(`${label} (${error}; ${folderWaitFound(failure.waitsOn, relPath)})`);
    else retried.push(`${label} (${error})`);
  }
  return { retried, awaitingDiskChange };
}

function folderWaitFound(wait: FolderWait, relPath: string): string {
  switch (wait.kind) {
    case 'content-moving': {
      const verb = wait.holding.count === 1 ? 'is' : 'are';
      return `${namesLeft(wait.holding)} in ${escapeNameForDisplay(wait.relPath)} ${verb} still moving to ${listedPlaces(wait.movingTo)}`;
    }
    case 'folder-moving-away':
      return `the folder ${escapeNameForDisplay(wait.movingTo)} is still moving out of ${escapeNameForDisplay(relPath)}`;
  }
}

function listedPlaces(places: readonly string[]): string {
  const named = places.map((place) =>
    place === '' ? 'the top of the brain' : escapeNameForDisplay(place),
  );
  return named.length < 2 ? named.join('') : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`;
}

function diskChangeFound(needs: DiskChange, relPath: string): string {
  switch (needs.kind) {
    case 'folder-at-path':
      return 'a folder is at that path';
    case 'file-in-path':
      return 'a file is where a folder in that path should be';
    case 'link-loop':
      return 'a symbolic link in that path leads back to itself';
    case 'old-folder-on-disk': {
      const found = `the folder ${escapeNameForDisplay(needs.relPath)} is still on disk next to ${escapeNameForDisplay(relPath)}`;
      return needs.holding === undefined ? found : `${found}, holding ${namesLeft(needs.holding)}`;
    }
  }
}

function namesLeft({ names, count }: EntriesLeft): string {
  const named = names.map(escapeNameForDisplay).join(', ');
  return count > names.length ? `${named} and ${count - names.length} more` : named;
}

function diskChangeRelease(needs: DiskChange, relPath: string): string {
  switch (needs.kind) {
    case 'folder-at-path':
      return 'moving or renaming that folder releases the page';
    case 'file-in-path':
      return 'moving or renaming that file releases the page';
    case 'link-loop':
      return 'replacing that link releases the page';
    case 'old-folder-on-disk': {
      const [old, name] = [escapeNameForDisplay(needs.relPath), escapeNameForDisplay(relPath)];
      return `once ${old} is gone, for example after moving what is left in it into ${name}, OpenKnowledge takes ${name} as the folder, which releases the page`;
    }
  }
}

function describeHeldFolder(relPath: string, ...passes: readonly ProjectionPass[]): string {
  const failed = passes
    .flatMap((pass) => pass.heldFolders ?? [])
    .find((held) => held.relPath === relPath && held.reason === 'publication-failed');
  return failed?.reason === 'publication-failed'
    ? `folder ${relPath} not written (${describePublicationFailure(failed.failure)})`
    : `replaced folder ${relPath}`;
}

function heldFolderPaths(...passes: readonly ProjectionPass[]): readonly string[] {
  return [
    ...new Set(passes.flatMap((pass) => (pass.heldFolders ?? []).map(({ relPath }) => relPath))),
  ].sort();
}

function underHeldFolder(folders: readonly string[], path: string | undefined): boolean {
  return path !== undefined && folders.some((folder) => pathCovers(folder, path));
}

async function retireResident(
  options: Pick<LocalFileSyncOptions, 'invalidateResident'>,
  path: DocumentPath,
  removal: ResidentRemoval,
  removed: DocLifetime | undefined,
): Promise<void> {
  try {
    await options.invalidateResident?.(path, removal, removed);
  } catch (error) {
    if (!isRecognizedResidentRetirement(error)) throw error;
  }
}

async function retireUnboundResident(
  options: Pick<LocalFileSyncOptions, 'invalidateUnboundResident'>,
  path: DocumentPath,
): Promise<void> {
  try {
    await options.invalidateUnboundResident?.(path);
  } catch (error) {
    if (!isRecognizedResidentRetirement(error)) throw error;
  }
}

function heldDocuments(pass: LocalFileSyncPass): Set<string> {
  return new Set(passHolds(pass).documents);
}

function unresolvedChangesError(
  pass: LocalFileSyncPass,
  pathOf: (id: string) => string,
  subject = 'Local files have unresolved changes',
  described?: HeldName,
): Error {
  const parts: string[] = [];
  if (pass.fenced !== undefined) parts.push(describeGitFence(pass.fenced.reasons));
  if (pass.unreadable && pass.unreadable.length > 0)
    parts.push(`files that are not valid UTF-8: ${pass.unreadable.join(', ')}`);
  if (pass.namespaceChanges.length > 0)
    parts.push(`unplaced paths: ${pass.namespaceChanges.join(', ')}`);
  const unwrittenDocs = new Set(pass.projection.failedPublications?.map(({ docId }) => docId));
  const conflicts = [...pass.conflicts, ...pass.projection.conflicts].filter(
    (docId) => !unwrittenDocs.has(docId),
  );
  if (conflicts.length > 0) parts.push(`conflicting docs: ${conflicts.map(pathOf).join(', ')}`);
  const retiring = describeResidentRetirementBlocks(pass.pendingRetirements?.blocked ?? []);
  if (retiring.length > 0) parts.push(retiring);
  const replaced = replacedFolderPaths(pass.projection);
  if (replaced.length > 0) parts.push(`replaced folders: ${replaced.join(', ')}`);
  const { retried, awaitingDiskChange } = unwrittenPaths(pass.projection);
  if (retried.length > 0)
    parts.push(
      `files and folders OpenKnowledge could not write, retried on every pass: ${retried.join(', ')}`,
    );
  if (awaitingDiskChange.length > 0)
    parts.push(
      `files and folders OpenKnowledge cannot write until they change on disk: ${awaitingDiskChange.join(', ')}`,
    );
  const unaccepted: string[] = [];
  const clashing: string[] = [];
  const inPageFolder: string[] = [];
  const linked: string[] = [];
  const linkedAtNewPath: string[] = [];
  const symlinked: string[] = [];
  const symlinkedAtNewPath: string[] = [];
  const wrongType: string[] = [];
  const unread: string[] = [];
  for (const held of pass.heldNames ?? []) {
    if (held.kind === 'file') continue;
    switch (held.hazard) {
      case 'name-clash': {
        if (held.renamedFrom !== undefined) {
          if (held !== described) parts.push(describeHeldName(held));
          break;
        }
        if (held.relPath.startsWith(`${held.clashesWith}/`)) {
          inPageFolder.push(
            `${escapeNameForDisplay(held.relPath)} (in the folder ${escapeNameForDisplay(held.clashesWith)})`,
          );
          break;
        }
        const [relPath, clashesWith] = spellClash(held.relPath, held.clashesWith);
        clashing.push(`${relPath} (clashes with ${clashesWith})`);
        break;
      }
      case 'hard-link':
        (held.atNewPath === true ? linkedAtNewPath : linked).push(
          escapeNameForDisplay(held.relPath),
        );
        break;
      case 'symlink':
        (held.atNewPath === true ? symlinkedAtNewPath : symlinked).push(
          escapeNameForDisplay(held.relPath),
        );
        break;
      case 'file-type':
        wrongType.push(
          `${escapeNameForDisplay(held.relPath)} (not a ${held.kind === 'folder' ? 'folder' : 'file'})`,
        );
        break;
      case 'unreadable':
        unread.push(`${escapeNameForDisplay(held.relPath)} (${held.code})`);
        break;
      default: {
        const hazard: LocalDiskNameHazard = held.hazard;
        unaccepted.push(`${escapeNameForDisplay(held.relPath)} (${hazard})`);
      }
    }
  }
  if (unaccepted.length > 0)
    parts.push(
      `names the brain does not accept on this computer, held until renamed: ${unaccepted.join(', ')}`,
    );
  if (clashing.length > 0)
    parts.push(
      `names that differ from another's only by letter case or Unicode form, held until one is renamed: ${clashing.join(', ')}`,
    );
  if (inPageFolder.length > 0)
    parts.push(
      `files in a folder at a page's file path, held until the folder or the page is renamed: ${inPageFolder.join(', ')}`,
    );
  if (linked.length > 0)
    parts.push(
      `files with more than one hard link, held until the extra links are removed: ${linked.join(', ')}`,
    );
  if (linkedAtNewPath.length > 0)
    parts.push(
      `files with more than one hard link at a page's new path, held until each is renamed or removed: ${linkedAtNewPath.join(', ')}`,
    );
  if (symlinked.length > 0)
    parts.push(
      `symbolic links, held until each is replaced by the file or folder itself: ${symlinked.join(', ')}`,
    );
  if (symlinkedAtNewPath.length > 0)
    parts.push(
      `symbolic links at a page's new path, held until each is removed or replaced by a file that holds exactly the page's text: ${symlinkedAtNewPath.join(', ')}`,
    );
  if (wrongType.length > 0)
    parts.push(
      `paths that are not the file or folder a page needs, held until each is renamed or removed: ${wrongType.join(', ')}`,
    );
  if (unread.length > 0)
    parts.push(
      `files and folders OpenKnowledge cannot read, held until it can: ${unread.join(', ')}`,
    );
  return new Error(`${subject}${parts.length > 0 ? ` (${parts.join('; ')})` : ''}`);
}

function spellClash(relPath: string, clashesWith: string): [string, string] {
  if (relPath.normalize('NFC') !== clashesWith.normalize('NFC'))
    return [escapeNameForDisplay(relPath), escapeNameForDisplay(clashesWith)];
  const theirs = clashesWith.split('/');
  const spelled = (path: string, other: readonly string[]): string =>
    path
      .split('/')
      .map((segment, index) =>
        segment === other[index] ? escapeNameForDisplay(segment) : spellNameByCodePoint(segment),
      )
      .join('/');
  return [spelled(relPath, theirs), spelled(clashesWith, relPath.split('/'))];
}

function describeHeldPath(hold: PathHold): string {
  if (hold.hazard === 'held-unreadable') return describeUnreadableHold(hold);
  if (hold.hazard === 'publication-failed') {
    const name = escapeNameForDisplay(hold.relPath);
    const failure = describePublicationFailure(hold.failure);
    const { needs, waitsOn } = hold.failure;
    if (waitsOn !== undefined) {
      const moved =
        waitsOn.kind === 'content-moving' && waitsOn.holding.count > 1 ? 'they have' : 'it has';
      return `OpenKnowledge has not finished updating the folder ${name} on disk (${failure}): ${folderWaitFound(waitsOn, hold.relPath)}; OpenKnowledge finishes the folder on its own once ${moved}`;
    }
    if (needs !== undefined) {
      const change = `${diskChangeFound(needs, hold.relPath)}; ${diskChangeRelease(needs, hold.relPath)}`;
      return hold.kind === 'folder'
        ? `OpenKnowledge cannot update the folder ${name} on disk (${failure}) until it changes there: ${change}`
        : `OpenKnowledge cannot write ${name} (${failure}) until it changes on disk: ${change}`;
    }
    return hold.kind === 'folder'
      ? `OpenKnowledge could not update the folder ${name} on disk (${failure}) and tries again on every pass; clearing that error releases the page`
      : `OpenKnowledge could not write ${name} (${failure}) and tries again on every pass; clearing that error, for example by closing an app that holds the file open, releases the page`;
  }
  if (hold.hazard === 'folder-moved-aside') {
    const [relPath, movedTo] = [
      escapeNameForDisplay(hold.relPath),
      escapeNameForDisplay(hold.movedTo),
    ];
    return `the folder OpenKnowledge saved at ${relPath} is now at ${movedTo}, and a different folder is at ${relPath}; removing ${movedTo} or moving it out of the brain, or removing ${relPath}, releases the page`;
  }
  if (hold.hazard === 'outside-file')
    return `${escapeNameForDisplay(hold.relPath)} is a file OpenKnowledge did not write, ${hold.page === 'new' ? 'at the path of a new page it has not written yet' : 'at the path the page is being renamed to'}, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page`;
  return describeHeldName(hold);
}

function describeStoppedPublicationHold(
  hold: RecoveryHold['hold'],
  stoppedAfterAMove: string | undefined,
): string {
  const name = escapeNameForDisplay(hold.relPath);
  const newPath =
    stoppedAfterAMove === undefined
      ? "the page's new path"
      : `${escapeNameForDisplay(stoppedAfterAMove)}, the path an earlier rename of the page stopped at,`;
  switch (hold.hazard) {
    case 'outside-file':
      return `${name} changed outside OpenKnowledge while the page was being renamed to it, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page`;
    case 'symlink':
      if (hold.kind === 'document') return describeNewPathHold('symlink', hold.relPath);
      return stoppedAfterAMove === undefined
        ? `${name} is a symbolic link; replacing it with the folder itself releases the page`
        : `${name} is a symbolic link where ${newPath} needs a folder; replacing it with the folder itself releases the page`;
    case 'hard-link':
      return `${name} has more than one hard link; removing the extra links releases the page`;
    case 'file-type':
      return hold.kind === 'document'
        ? `${name} is not a file; renaming or removing what is there releases the page`
        : `${name} is not a folder, though ${newPath} needs one there; removing it releases the page`;
  }
}

function describeNewPathHold(hazard: 'symlink' | 'hard-link', relPath: string): string {
  const name = escapeNameForDisplay(relPath);
  return hazard === 'symlink'
    ? `${name} is a symbolic link; removing it, or replacing it with a file that holds exactly the page's text, releases the page`
    : `${name} has more than one hard link; renaming or removing that file releases the page`;
}

const EITHER = new Intl.ListFormat('en', { type: 'disjunction' });
const BOTH = new Intl.ListFormat('en', { type: 'conjunction' });

function describeUnreadableHold({ entries }: UnreadableHold): string {
  const unreadable = entries.map(
    ({ unreadable }) => `${escapeNameForDisplay(unreadable.relPath)} (${unreadable.code})`,
  );
  const held = entries.map(({ held }) => escapeNameForDisplay(held.relPath));
  const heldByName = entries.filter(({ held }) => held.hazard !== 'unreadable');
  const unless =
    heldByName.length === 0
      ? ''
      : `, unless the page's file is there: ${heldByName.map(({ held }) => describeHeldName(held)).join('; or ')}`;
  return `OpenKnowledge cannot read ${EITHER.format(unreadable)}, so it cannot tell whether the page's file is in ${EITHER.format(held)}; making all of ${BOTH.format(held)} readable releases the page${unless}`;
}

function describeHeldName(held: HeldName): string {
  switch (held.hazard) {
    case 'name-clash': {
      if (held.renamedFrom !== undefined)
        return `the file for ${escapeNameForDisplay(held.renamedFrom)} is waiting at ${escapeNameForDisplay(held.relPath)} until the page ${escapeNameForDisplay(held.clashesWith)} is renamed in the app`;
      const [relPath, clashesWith] = spellClash(held.relPath, held.clashesWith);
      return `the name ${relPath} differs from ${clashesWith} only by letter case or Unicode form; renaming one of them releases the page`;
    }
    case 'hard-link':
      return held.atNewPath === true
        ? describeNewPathHold('hard-link', held.relPath)
        : `${escapeNameForDisplay(held.relPath)} has more than one hard link; removing the extra links releases the page`;
    case 'symlink':
      return held.atNewPath === true
        ? describeNewPathHold('symlink', held.relPath)
        : `${escapeNameForDisplay(held.relPath)} is a symbolic link; replacing it with the ${held.kind === 'folder' ? 'folder' : 'file'} itself releases the page`;
    case 'file-type':
      return `${escapeNameForDisplay(held.relPath)} is not a ${held.kind === 'folder' ? 'folder' : 'file'}; renaming or removing what is there releases the page`;
    case 'unreadable':
      return `OpenKnowledge cannot read ${escapeNameForDisplay(held.relPath)} (${held.code}); the page is released once it can`;
    default: {
      const hazard: LocalDiskNameHazard = held.hazard;
      return `the brain does not accept the name ${escapeNameForDisplay(held.relPath)} on this computer (${hazard}); renaming it releases the page`;
    }
  }
}
