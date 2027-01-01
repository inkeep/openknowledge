import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { isAbsolute, relative, sep } from 'node:path';
import { currentCloudBrainUrl, parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import {
  CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS,
  CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES,
  CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
} from '@inkeep/openknowledge-core/asset-constants';
import { LOCAL_BRAIN_OPEN_ERROR_CODES } from '@inkeep/openknowledge-core/brain-discovery';
import { describeCloudError } from '@inkeep/openknowledge-core/cloud-auth';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  CLOUD_RELEASE_PATH,
  CLOUD_REQUEST_MAX_BYTES,
  type CloudReleaseUnreadReason,
  parseCloudImportFormatVersions,
  parseCloudMigrationFingerprint,
  parseCloudReleaseUploadMaxSize,
} from '@inkeep/openknowledge-core/cloud-constants';
import { ownerProduct } from '@inkeep/openknowledge-core/constants/product';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core/constants/upload';
import type {
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertBlocker,
  CloudConvertCategory,
  CloudConvertOtherApp,
  CloudConvertPreview,
  CloudConvertProblem,
  CloudConvertReleaseResult,
  CloudConvertResumeResult,
  CloudConvertStartInput,
  CloudConvertStartResult,
  CloudConvertStatus,
  CloudConvertWaiting,
  CloudFolderBindResult,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudFolderUnsafeLocation,
  CloudOpenResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  cloudConvertWaitingFileCount,
  cloudFolderLinked,
  isCloudFolderPolicyRootFailureReason,
  mergeCloudConvertWaiting,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type DeviceBrainId, DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import {
  BrainAudienceSchema,
  isAccountDeactivatedRefusal,
  onlyCloudBrain,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { IMPORT_FORMAT_VERSION } from '@inkeep/openknowledge-core/public-api/import-records';
import { AliasSchema } from '@inkeep/openknowledge-core/public-api-alias';
import type { OtherInstallSync } from '@inkeep/openknowledge-core/server';
import { BRAIN_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { HOLD_TYPING_FOR_MOVE, MOVE_TO_CLOUD_ENDED } from '@inkeep/openknowledge-core/shell-bridge';
import type { BrainLockHold } from '@inkeep/openknowledge-daemon';
import { parseBranchSelections } from '@inkeep/openknowledge-daemon/bindings';
import { mapWithConcurrency } from '@inkeep/openknowledge-daemon/concurrency';
import {
  BRAIN_POLICY_ROOT_FAILURE_MESSAGES,
  type RetireOutcome,
} from '@inkeep/openknowledge-server';
import { migrations } from '@inkeep/openknowledge-sqlite-storage/db/migrations.generated';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  ConvertBrainRef,
  ConvertExportSummary,
  ConvertHostRequest,
  ConvertHostResults,
  ConvertInventory,
  ConvertReceipt,
} from '../../../shared/convert-host-protocol.ts';
import type { CloudConvertController } from '../ipc.ts';
import { withinAnswerWait } from '../synced-item-resolver.ts';
import {
  accountRequest,
  type ConvertAccountApi,
  ConvertAccountRequestError,
  ConvertCreateError,
  type ConvertFetch,
  ConvertPlanLimitError,
  createConvertAccountApi,
  createImportBrain,
  previewConvertAlias,
  readConvertAccount,
  storageLimitRefusal,
} from './account.ts';
import {
  type ConvertAttemptEvent,
  type ConvertAttemptState,
  convertOutcome,
  convertStage,
  convertStopAllowed,
  convertStopRequested,
  describeConvertAttempt,
  isConvertAttemptActive,
  keptHandoff,
  startConvertAttempt,
  transitionConvertAttempt,
} from './attempt-state.ts';
import { ConvertHostRequestError, ConvertProblemError, ConvertStoppedError } from './errors.ts';
import {
  type CloudImportClient,
  CloudImportHttpError,
  type CloudImportRegistered,
  createCloudImportClient,
} from './import-client.ts';
import {
  type ConversionJournal,
  type ConversionJournalEntry,
  type Move,
  type MoveResume,
  sourceBrainId,
} from './journal.ts';
import type { ConvertDestinationRequest } from './move-request.ts';
import { firstCrossedStorageLimit, type WorkspaceStorageRoom } from './storage-preflight.ts';

const BRAIN_NAME_MAX = 120;
const TOKEN_RENEW_LEAD_MS = 60_000;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
const CLOUD_RELEASE_READ_TIMEOUT_MS = 10_000;
const RECOVERY_TIMEOUT_MS = 10_000;
const TYPING_SAVE_WAIT_MS = 10_000;
const NO_WINDOW = -1;

export interface ConvertWindowBrain {
  readonly brainId: DeviceBrainId;
  readonly windowId: number;
  readonly projectPath: string;
  readonly lockDir: string;
  readonly project: ConvertBrainRef;
}

export interface ConvertBearer {
  readonly accessToken: string;
  readonly expiresAt: number;
}

interface ConvertApiBearer extends ConvertBearer {
  readonly issuer: string;
}

export interface ConvertHostClient {
  readonly closed: boolean;
  request<K extends ConvertHostRequest['kind']>(
    request: Extract<ConvertHostRequest, { kind: K }>,
    onProgress?: (done: number, total: number) => void,
  ): Promise<ConvertHostResults[K]>;
  dispose(mode?: 'shutdown' | 'terminate'): void;
}

interface ConvertLogger {
  info(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface CloudConvertCoordinatorDeps {
  readonly logger: ConvertLogger;
  readonly holdLocalBrain: (window: ConvertWindowBrain) => Promise<BrainLockHold>;
  readonly atHome: (webContentsId: number) => boolean;
  readonly windowProject: (webContentsId: number) => ConvertWindowBrain | null;
  readonly shownBrainPath: (webContentsId: number) => string | null;
  readonly cloudOrigin: () => string | undefined;
  readonly apiToken: (origin: string, interactive: boolean) => Promise<ConvertApiBearer | null>;
  readonly apiTokenForProject: (brainUrl: string) => Promise<ConvertBearer>;
  readonly fetch: ConvertFetch;
  readonly host: () => ConvertHostClient;
  readonly framesShowing: (
    id: DeviceBrainId,
  ) => readonly { executeJavaScript(code: string): Promise<unknown> }[];
  readonly retire: (lockDir: string) => Promise<RetireOutcome>;
  readonly boundFolders: () => readonly string[];
  readonly unsafeLocation: (folder: string) => CloudFolderUnsafeLocation | null;
  readonly otherAppSyncing: (
    folder: string,
  ) => Pick<OtherInstallSync, 'channel' | 'folder' | 'projectUrl'> | undefined;
  readonly realpath: (path: string) => string;
  readonly showRecoveredBrain: (brain: RecoveredBrain) => Promise<void>;
  readonly openCloudBrain: (
    brainUrl: string,
    movingWebContentsId: number | undefined,
    localBrainId: DeviceBrainId,
  ) => Promise<CloudOpenResult>;
  readonly bindingTarget: (
    brainUrl: string,
    folder: string,
  ) => Promise<{
    readonly stateDir: string;
    readonly workspaceId: string;
    readonly folder: string;
  }>;
  readonly bindPrepared: (input: {
    readonly projectUrl: string;
    readonly projectName: string;
    readonly folder: string;
    readonly projectDir: string;
    readonly attemptId: string;
    readonly branches?: readonly CloudFolderBranchSelection[];
  }) => Promise<CloudFolderBindResult>;
  readonly branchProposal?: (folder: string) => Promise<CloudFolderBranchProposal | null>;
  readonly closeWindow: (webContentsId: number) => Promise<void>;
  readonly reopenLocalBrain: (source: ConvertWindowBrain) => Promise<void>;
  readonly forgetLocalRecent: (brainId: DeviceBrainId) => void;
  readonly journal: ConversionJournal;
  readonly readBytes: (path: string) => Promise<Uint8Array>;
  readonly readText: (path: string) => Promise<string>;
  readonly availableScratchBytes: (volume: 'app' | 'temp') => Promise<number>;
  readonly makeTempDir: () => Promise<string>;
  readonly removeDir: (path: string) => Promise<void>;
  readonly removeFile: (path: string) => Promise<void>;
  readonly pathExists: (path: string) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly randomUUID: () => string;
}

interface Attempt extends ConvertWindowBrain {
  readonly id: string;
  lockedFolderHost?: ConvertHostClient;
  reopen: boolean;
  dismissing: boolean;
  readonly input: CloudConvertStartInput;
  readonly description: string;
  readonly origin: string;
  readonly abort: AbortController;
  state: ConvertAttemptState;
  progress: { done: number; total: number } | null;
  release: 'pending' | 'journal-unreadable' | 'released' | null;
  projectUrl: string | null;
  projectId: string | null;
  importApiBearer: ConvertBearer | null;
  outDir: string | null;
  localWindow: 'open' | 'closed';
  cloudWindow: 'unopened' | 'opened';
  assetIds: Map<string, string>;
  folderLinked: boolean;
  waiting: CloudConvertWaiting;
  settingsMoved: boolean;
  readonly maxFileBytes: number;
}

const ENDING_EVENTS: ReadonlySet<ConvertAttemptEvent['kind']> = new Set([
  'handed-off',
  'went-wrong',
  'cleaned-up',
]);

type CloudReleaseRead =
  | {
      readonly kind: 'read';
      readonly blocksImport: boolean;
      readonly uploadMaxSize: number | null;
    }
  | {
      readonly kind: 'unread';
      readonly reason: CloudReleaseUnreadReason | 'no-fingerprint';
      readonly err: string | null;
    };

function cloudBlocksImport(body: unknown): boolean | null {
  const range = parseCloudImportFormatVersions(body);
  if (range === 'invalid') return true;
  if (range !== null) return IMPORT_FORMAT_VERSION < range.min || IMPORT_FORMAT_VERSION > range.max;

  const fingerprint = parseCloudMigrationFingerprint(body);
  if (fingerprint === null) return null;
  const cloudHashes = fingerprint.migrationHashes;
  return (
    cloudHashes.length > migrations.length &&
    migrations.every(({ hash }, index) => hash === cloudHashes[index])
  );
}

function waitingCounts(
  waiting: CloudConvertWaiting,
): { readonly cause: string; readonly count: number }[] {
  return waiting.map((group) => ({ cause: group.cause, count: group.paths.length }));
}

function gitOperationInProgress(branches: CloudFolderBranchProposal | null): boolean {
  return (
    branches?.blockers.some(
      (blocker) => blocker.kind === 'unverified' && blocker.cause === 'operation-in-progress',
    ) ?? false
  );
}

function isRunning(attempt: Attempt | null): boolean {
  return attempt !== null && isConvertAttemptActive(attempt.state);
}

function destinationOf(attempt: Attempt, userId: string): ConvertDestinationRequest {
  return {
    userId,
    localBrainId: attempt.brainId,
    projectPath: attempt.projectPath,
    origin: attempt.origin,
    workspaceId: attempt.input.workspaceId,
    name: attempt.input.name.trim(),
    description: attempt.description,
    alias: attempt.input.alias,
    audience: attempt.input.audience,
  };
}

function errorName(err: unknown): string {
  return typeof err === 'object' && err !== null && typeof (err as Error).name === 'string'
    ? (err as Error).name
    : '';
}

function errorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function httpStatusOf(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function isCloudUnavailable(err: unknown): boolean {
  if (err instanceof ConvertAccountRequestError) return err.cloudUnavailable;
  const status = httpStatusOf(err);
  return status !== null && (status >= 500 || status === 429);
}

const IMPORT_REFUSAL_PROBLEMS: ReadonlyMap<string, CloudConvertProblem> = new Map([
  ['BRAIN_ACTION_SUPERSEDED', 'brain-action-superseded'],
  ['BRAIN_ACTION_STALE', 'brain-action-stale'],
  ['INSUFFICIENT_ROLE', 'brain-action-permission'],
  ['DOCUMENT_SHARE_ONLY', 'brain-action-permission'],
  ['WORKSPACE_READ_ONLY', 'workspace-read-only'],
  ['IMPORT_RECEIPT_MISMATCH', 'receipt-mismatch'],
  ['STORAGE_LIMIT_REACHED', 'plan-limit'],
  ['IMPORT_VERSION_INCOMPATIBLE', 'schema-mismatch'],
]);

function isTransient(err: unknown): boolean {
  if (err instanceof CloudImportHttpError) return err.retryAfterMs !== undefined;
  if (err instanceof ConvertAccountRequestError) return err.transient;
  const status = httpStatusOf(err);
  if (status !== null) return status >= 500 || status === 429;
  if (err instanceof TypeError) return true;
  const code = errorCode(err);
  return code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'UND_ERR_SOCKET';
}

function isRateLimited(
  err: unknown,
): err is CloudImportHttpError & { readonly code: 'TOO_MANY_REQUESTS' } {
  return err instanceof CloudImportHttpError && err.code === 'TOO_MANY_REQUESTS';
}

export function classifyConvertError(err: unknown): {
  readonly problem: CloudConvertProblem;
  readonly message: string;
} {
  if (err instanceof ConvertPlanLimitError) return { problem: 'plan-limit', message: err.message };
  if (err instanceof ConvertProblemError) return { problem: err.problem, message: err.message };
  if (err instanceof ConvertCreateError)
    return {
      problem:
        err.reason === 'conflict'
          ? 'create-conflict'
          : err.reason === 'forbidden'
            ? 'permission-denied'
            : 'unexpected',
      message: err.message,
    };
  if (err instanceof CloudImportHttpError) {
    const problem = err.code === null ? undefined : IMPORT_REFUSAL_PROBLEMS.get(err.code);
    if (problem !== undefined) return { problem, message: err.message };
    if (err.status === 401) return { problem: 'sign-in-required', message: err.message };
    if (err.status === 403) return { problem: 'permission-denied', message: err.message };
    if (isCloudUnavailable(err)) return { problem: 'cloud-unavailable', message: err.message };
    return { problem: 'unexpected', message: err.message };
  }
  const name = errorName(err);
  const code = errorCode(err);
  if (code === 'ENOSPC' || code === 'SQLITE_FULL' || code === 'EDQUOT')
    return { problem: 'disk-full', message: errorMessage(err) };
  if (code === 'sign-in-required')
    return { problem: 'sign-in-required', message: errorMessage(err) };
  if (code === 'source-schema-newer' || code === 'source-schema-older')
    return { problem: 'schema-mismatch', message: errorMessage(err) };
  if (
    name === 'FolderLockedError' ||
    name === 'BrainFileHeldError' ||
    code === LOCAL_BRAIN_OPEN_ERROR_CODES.converted ||
    code === 'project-converted' ||
    code === 'folder-locked'
  )
    return { problem: 'local-busy', message: errorMessage(err) };
  const status = httpStatusOf(err);
  if (status === 401) return { problem: 'sign-in-required', message: errorMessage(err) };
  if (status === 403) return { problem: 'permission-denied', message: errorMessage(err) };
  if (isCloudUnavailable(err)) return { problem: 'cloud-unavailable', message: errorMessage(err) };
  if (isTransient(err)) return { problem: 'network', message: errorMessage(err) };
  return { problem: 'unexpected', message: errorMessage(err) };
}

export function compareConvertReceipts(
  expected: ConvertReceipt,
  actual: ConvertReceipt,
): readonly string[] {
  if (expected.digest === actual.digest) return [];
  const differences: string[] = [];
  for (const [key, value] of Object.entries(expected.counts))
    if (actual.counts[key] !== value)
      differences.push(`${key}: expected ${value}, got ${actual.counts[key] ?? 0}`);
  const actualDocs = new Map(actual.documents.map((doc) => [doc.documentId, doc.digest]));
  for (const doc of expected.documents) {
    const digest = actualDocs.get(doc.documentId);
    if (digest === undefined) differences.push(`document ${doc.documentId} is missing`);
    else if (digest !== doc.digest) differences.push(`document ${doc.documentId} differs`);
  }
  if (differences.length === 0) differences.push('catalog, comments or folders differ');
  return differences;
}

function moves(inventory: ConvertInventory): CloudConvertCategory[] {
  const settings = 'unreadable' in inventory.settings ? 0 : Object.keys(inventory.settings).length;
  return [
    { key: 'documents', count: inventory.counts.documents },
    { key: 'read-only-pages', ...inventory.readOnlyPages },
    { key: 'attachments', count: inventory.counts.attachments },
    { key: 'comments', count: inventory.counts.comments },
    { key: 'history', count: inventory.counts.historyEntries },
    { key: 'settings', count: settings },
  ];
}

export interface CloudConvertCoordinator extends CloudConvertController {
  movingLocalBrain(brainId: DeviceBrainId): boolean;
  recover(): Promise<void>;
  windowClosed(webContentsId: number): void;
  dispose(): void;
}

function otherApp({
  channel,
  projectUrl,
}: Pick<OtherInstallSync, 'channel' | 'projectUrl'>): CloudConvertOtherApp {
  const product = ownerProduct(channel);
  const stopCommand = `${product.cliCommandName} folder-sync off --brain ${projectUrl}`;
  return channel === 'stable'
    ? {
        kind: 'command-line-tool',
        command: product.cliCommandName,
        brainUrl: projectUrl,
        stopCommand,
      }
    : { kind: 'app', name: product.productName, brainUrl: projectUrl, stopCommand };
}

type RecoveredBrain = Pick<ConversionJournalEntry, 'projectUrl' | 'projectName'>;

class DifferentAccountError extends ConvertProblemError {}

class ResumeDeclinedError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

function differentAccount(): DifferentAccountError {
  return new DifferentAccountError(
    'sign-in-required',
    'Sign in with the account that started the move.',
  );
}

type OwnedMove = ConversionJournalEntry & { move: Move };
type Recovery = 'released' | 'pending' | 'different-account' | 'sealed' | 'moved';

const UNRESOLVED_PROBLEMS = {
  pending: 'move-unconfirmed',
  'different-account': 'sign-in-required',
  sealed: 'local-mark-pending',
  moved: null,
  released: null,
} as const satisfies Record<Recovery, CloudConvertProblem | null>;

export function createCloudConvertCoordinator(
  deps: CloudConvertCoordinatorDeps,
): CloudConvertCoordinator {
  const attempts = new Map<string, Attempt>();
  const recoveries = new Map<string, Promise<Recovery>>();
  let noticeTurn: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let recoveringUploads = false;

  function moveBusy() {
    return recoveringUploads || [...attempts.values()].some(isRunning);
  }

  function takeLockedFolderHost(attempt: Attempt | undefined): ConvertHostClient | undefined {
    const host = attempt?.lockedFolderHost;
    if (attempt) delete attempt.lockedFolderHost;
    return host?.closed ? undefined : host;
  }

  function forgetAttempt(attempt: Attempt): void {
    attempts.delete(attempt.id);
    takeLockedFolderHost(attempt)?.dispose();
  }

  function keepHostForUnlock(attempt: Attempt, host: ConvertHostClient, err: unknown): void {
    if (
      !disposed &&
      attempts.get(attempt.id) === attempt &&
      attempt.localWindow === 'open' &&
      attempt.windowId !== NO_WINDOW &&
      convertOutcome(attempt.state)?.problem === 'local-mark-pending' &&
      errorName(err) === 'FolderLockedError'
    )
      attempt.lockedFolderHost = host;
  }

  function displayedAttempt(event: IpcMainInvokeEvent): Attempt | undefined {
    const id = event.sender.id;
    const shown = deps.shownBrainPath(id);
    const window = shown === null ? null : deps.windowProject(id);
    const candidates = [...attempts.values()];
    if (shown === null && deps.atHome(id)) {
      const attention = candidates.findLast((candidate) => {
        const problem = convertOutcome(candidate.state)?.problem;
        return (
          candidate.windowId === NO_WINDOW &&
          (problem === 'upload-paused' || problem === 'move-unconfirmed')
        );
      });
      if (
        attention &&
        !candidates.some((candidate) => candidate.windowId === id && isRunning(candidate))
      )
        return attention;
    }
    return candidates.findLast((candidate) =>
      shown === null
        ? candidate.windowId === id || candidate.windowId === NO_WINDOW
        : candidate.brainId === window?.brainId && candidate.projectPath === shown,
    );
  }

  function brainToMove(
    event: IpcMainInvokeEvent,
    retryOf: string | undefined,
  ): ConvertWindowBrain | null {
    const windowId = event.sender.id;
    if (retryOf === undefined) return deps.windowProject(windowId);
    const retried = displayedAttempt(event);
    if (retried?.id !== retryOf) return null;
    const { brainId, projectPath, lockDir, project } = retried;
    return { brainId, windowId, projectPath, lockDir, project };
  }

  function snapshot(attempt: Attempt): CloudConvertStatus {
    const { workspaceId, name, audience } = attempt.input;
    const destination = { workspaceId, name, audience };
    if (attempt.release && !isRunning(attempt)) {
      const released = attempt.release === 'released';
      return {
        attemptId: attempt.id,
        stage: released ? 'stopped' : 'needs-attention',
        progress: null,
        problem: released
          ? null
          : attempt.release === 'pending'
            ? 'folder-release-pending'
            : 'journal-unreadable',
        planLimit: null,
        message: null,
        projectUrl: null,
        canStop: false,
        canResume: false,
        waiting: [],
        destination,
      };
    }
    const outcome = convertOutcome(attempt.state);
    return {
      attemptId: attempt.id,
      stage: convertStage(attempt.state),
      progress: attempt.progress === null ? null : { ...attempt.progress },
      problem: outcome === null ? null : outcome.problem,
      planLimit: outcome === null || outcome.planLimit === null ? null : { ...outcome.planLimit },
      message: outcome === null ? null : outcome.message,
      projectUrl: attempt.projectUrl,
      canStop: convertStopAllowed(attempt.state),
      canResume: keptHandoff(attempt.state) !== null,
      waiting: attempt.waiting,
      ...(attempt.state.holds.local === 'moved' && !isRunning(attempt) && !attempt.settingsMoved
        ? { settingsNotMoved: true }
        : {}),
      destination,
    };
  }

  function send(attempt: Attempt, event: ConvertAttemptEvent): void {
    if (event.kind === 'local-restored' && attempt.release) attempt.release = 'released';
    const from = attempt.state;
    const to = transitionConvertAttempt(from, event);
    if (to === from) {
      if (ENDING_EVENTS.has(event.kind))
        deps.logger.warn(
          { attemptId: attempt.id, trigger: event.kind, state: describeConvertAttempt(from) },
          'cloud.convert.transition-refused',
        );
      return;
    }
    attempt.state = to;
    deps.logger.info(
      {
        attemptId: attempt.id,
        trigger: event.kind,
        from: describeConvertAttempt(from),
        to: describeConvertAttempt(to),
        local: to.holds.local,
        cloud: to.holds.cloud,
      },
      'cloud.convert.transition',
    );
    const stage = convertStage(to);
    if (stage === convertStage(from)) return;
    attempt.progress = null;
    deps.logger.info({ attemptId: attempt.id, stage }, 'cloud.convert.stage');
  }

  function checkStop(attempt: Attempt): void {
    if (convertStopRequested(attempt.state) || disposed)
      throw new ConvertStoppedError('Setup was stopped');
  }

  function sleepUnlessStopped(attempt: Attempt, ms: number): Promise<void> {
    const { signal } = attempt.abort;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      void deps.sleep(ms).then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  async function withRetry<T>(
    attempt: Attempt,
    task: () => Promise<T>,
    retryable: (err: unknown) => boolean = isTransient,
  ): Promise<T> {
    for (let index = 0; ; index++) {
      try {
        return await task();
      } catch (err) {
        const delay = RETRY_DELAYS_MS[index];
        if (delay === undefined || !retryable(err) || convertStopRequested(attempt.state))
          throw err;
        const retryAfter =
          err instanceof ConvertAccountRequestError
            ? retryAfterMs(err.retryAfter, deps.now())
            : err instanceof CloudImportHttpError
              ? err.retryAfterMs
              : undefined;
        deps.logger.warn(
          { attemptId: attempt.id, retry: index + 1, err: errorMessage(err) },
          'cloud.convert.retry',
        );
        await sleepUnlessStopped(attempt, Math.max(delay, retryAfter ?? 0));
        checkStop(attempt);
      }
    }
  }

  async function withRateLimitWait(
    attempt: Attempt,
    sha256: string,
    task: () => Promise<void>,
    abandoned: () => boolean,
  ): Promise<'sent' | 'abandoned'> {
    let waitingSince: number | undefined;
    for (let refusals = 0; ; refusals++) {
      try {
        return await withRetry(
          attempt,
          async (): Promise<'sent' | 'abandoned'> => {
            if (abandoned()) return 'abandoned';
            await task();
            return 'sent';
          },
          (err) => !abandoned() && !isRateLimited(err) && isTransient(err),
        );
      } catch (err) {
        if (convertStopRequested(attempt.state)) throw err;
        if (abandoned()) {
          deps.logger.warn(
            { attemptId: attempt.id, sha256, err: errorMessage(err) },
            'cloud.convert.attachment-upload-also-failed',
          );
          return 'abandoned';
        }
        if (!isRateLimited(err)) throw err;
        waitingSince ??= deps.now();
        const waitedMs = deps.now() - waitingSince;
        if (waitedMs >= CLOUD_UPLOAD_SLOT_HOLD_SECONDS * 1000) throw err;
        deps.logger.warn(
          {
            attemptId: attempt.id,
            sha256,
            refusals: refusals + 1,
            waitedMs,
            err: errorMessage(err),
          },
          'cloud.convert.attachment-awaits-capacity',
        );
        await sleepUnlessStopped(
          attempt,
          Math.max(
            RETRY_DELAYS_MS[Math.min(refusals, RETRY_DELAYS_MS.length - 1)],
            err.retryAfterMs ?? 0,
          ),
        );
        checkStop(attempt);
      }
    }
  }

  async function freshApiToken(origin: string): Promise<ConvertApiBearer> {
    const token = await deps.apiToken(origin, false);
    if (token === null)
      throw new ConvertProblemError('sign-in-required', 'Sign in to OpenKnowledge Cloud again.');
    return token;
  }

  function accountApi(origin: string): ConvertAccountApi {
    return createConvertAccountApi({
      apiOrigin: origin,
      token: async () => (await freshApiToken(origin)).accessToken,
      fetch: deps.fetch,
    });
  }

  function moveAccountApi(
    origin: string,
    userId: string,
    verifiedToken: string,
  ): ConvertAccountApi {
    const withToken = (token: () => Promise<string>) =>
      createConvertAccountApi({ apiOrigin: origin, token, fetch: deps.fetch });
    let verified = verifiedToken;
    return withToken(async () => {
      const { accessToken } = await freshApiToken(origin);
      if (accessToken !== verified) {
        const me = await accountRequest(
          withToken(async () => accessToken),
          'Checking your cloud account',
          (client) => client.me.get(),
        );
        if (me.id !== userId) throw differentAccount();
        verified = accessToken;
      }
      return accessToken;
    });
  }

  async function apiTokenForBrain(attempt: Attempt): Promise<string> {
    const brainUrl = attempt.projectUrl;
    if (brainUrl === null) throw new Error('The cloud brain is not created yet');
    const cached = attempt.importApiBearer;
    if (cached && cached.expiresAt - TOKEN_RENEW_LEAD_MS > deps.now()) return cached.accessToken;
    const fresh = await deps.apiTokenForProject(brainUrl);
    attempt.importApiBearer = fresh;
    return fresh.accessToken;
  }

  function importClient(attempt: Attempt, signal: AbortSignal | undefined): CloudImportClient {
    const brainUrl = attempt.projectUrl;
    const brainId = attempt.projectId;
    if (brainUrl === null || brainId === null)
      throw new Error('The cloud brain is not created yet');
    return createCloudImportClient({
      projectUrl: brainUrl,
      brainId,
      token: () => apiTokenForBrain(attempt),
      fetch: deps.fetch,
      ...(signal ? { signal } : {}),
    });
  }

  function folderBlocker(brain: ConvertBrainRef): CloudConvertBlocker | null {
    const folder = brain.contentDir;
    if (folder === null) return null;
    let resolved: string;
    try {
      resolved = deps.realpath(folder);
    } catch {
      return null;
    }
    if (deps.unsafeLocation(resolved) !== null)
      return { reason: 'folder-location-refused', items: [folder] };
    const bound = deps.boundFolders().find((candidate) => {
      let path: string;
      try {
        path = relative(resolved, deps.realpath(candidate));
      } catch {
        path = relative(folder, candidate);
      }
      return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
    });
    if (bound !== undefined) return { reason: 'folder-already-synced', items: [bound] };
    const other = deps.otherAppSyncing(resolved);
    return other === undefined
      ? null
      : { reason: 'folder-synced-by-other-app', items: [other.folder], otherApp: otherApp(other) };
  }

  async function mark(
    host: ConvertHostClient,
    entry: OwnedMove,
    state: 'converting' | 'converted',
  ): Promise<void> {
    await host.request({
      kind: 'mark',
      project: entry.project,
      localBrainId: sourceBrainId(entry.move),
      state,
      projectUrl: entry.projectUrl,
      cloudProjectId: entry.cloudProjectId,
      attemptId: entry.attemptId,
    });
  }

  async function moveSettings(
    attempt: Attempt,
    settings: ConvertExportSummary['settings'],
    pass: 'early' | 'late',
  ): Promise<void> {
    const brainUrl = attempt.projectUrl;
    const brainId = attempt.projectId;
    if (attempt.settingsMoved || brainUrl === null || brainId === null) return;
    if ('unreadable' in settings) {
      if (pass === 'early')
        deps.logger.warn(
          { attemptId: attempt.id, ...settings.unreadable },
          'cloud.convert.settings-failed',
        );
      return;
    }
    const account = createConvertAccountApi({
      apiOrigin: new URL(brainUrl).origin,
      token: () => apiTokenForBrain(attempt),
      fetch: deps.fetch,
    });
    const update = () =>
      accountRequest(account, 'Moving the brain settings', async ({ brains }) => {
        const set = { ...settings };
        if (pass === 'late') {
          const cloud = await brains.settings.get({ brainId });
          for (const { name } of BRAIN_SETTINGS)
            if ((cloud.settings[name]?.source ?? 'default') !== 'default') delete set[name];
        }
        if (Object.keys(set).length > 0) await brains.settings.update({ brainId, set });
      });
    try {
      await (pass === 'early' ? update() : withRetry(attempt, update));
      attempt.settingsMoved = true;
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        pass === 'early' ? 'cloud.convert.retry' : 'cloud.convert.settings-failed',
      );
    }
  }

  function logStep(
    attempt: Attempt,
    step: 'exported' | 'pages-sent' | 'attachments-sent' | 'sealed',
    counts: Readonly<Record<string, number>>,
  ): void {
    deps.logger.info({ attemptId: attempt.id, step, ...counts }, 'cloud.convert.step');
  }

  async function readWorkspaceStorage(
    attempt: Attempt,
    account: ConvertAccountApi,
  ): Promise<WorkspaceStorageRoom | undefined> {
    const workspace = await accountRequest(account, 'Checking workspace storage', (client) =>
      client.workspaces.get({ workspaceId: attempt.input.workspaceId, includeUsage: true }),
    );
    if (workspace.kind === 'unknown') throw new Error('Unrecognized workspace type.');
    return workspace.usage;
  }

  async function refuseWithoutStorageRoom(
    attempt: Attempt,
    account: ConvertAccountApi,
    sizes: ConvertExportSummary['storageBytes'],
  ): Promise<void> {
    const workspace = await withRetry(attempt, () => readWorkspaceStorage(attempt, account));
    checkStop(attempt);
    if (workspace === undefined)
      throw new ConvertProblemError(
        'cloud-unavailable',
        'The cloud did not report how much storage this workspace uses.',
      );
    const crossed = firstCrossedStorageLimit(sizes, workspace);
    if (crossed === null) return;
    if (crossed.kind === 'brain')
      throw new ConvertProblemError(
        'brain-attachment-limit',
        `This brain's attachments are more than one cloud brain holds (${crossed.maximum} bytes).`,
      );
    throw await storageLimitRefusal(
      account,
      attempt.input.workspaceId,
      crossed.limit,
      crossed.maximum,
    );
  }

  async function currentAssetStorageLimit(
    attempt: Attempt,
    account: ConvertAccountApi,
  ): Promise<number | null> {
    try {
      return (await readWorkspaceStorage(attempt, account))?.assetStorage.limit ?? null;
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.asset-limit-read-failed',
      );
      return null;
    }
  }

  async function attachmentRefusal(
    host: ConvertHostClient,
    attempt: Attempt,
    account: ConvertAccountApi,
    err: unknown,
  ): Promise<unknown> {
    if (!(err instanceof CloudImportHttpError)) return err;
    if (err.code === 'STORAGE_FULL' && err.data.capacity === undefined)
      return new ConvertProblemError('brain-attachment-limit', err.message, { cause: err });
    if (err.code !== 'STORAGE_LIMIT_REACHED') return err;
    await cleanupBeforeSeal(host, attempt);
    const maximum = await currentAssetStorageLimit(attempt, account);
    if (maximum === null) return err;
    return storageLimitRefusal(account, attempt.input.workspaceId, 'assetStorage', maximum);
  }

  function attachmentBytes(exported: ConvertExportSummary): number {
    return exported.attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  }

  function reportPages(attempt: Attempt) {
    return (done: number, total: number) => {
      attempt.progress = done < total ? { done, total } : null;
    };
  }

  async function digestExport(exported: ConvertExportSummary): Promise<string> {
    const hash = createHash('sha256');
    for (const file of [exported.manifestFile, ...exported.batchFiles])
      hash.update(`${await deps.readText(file)}\n`);
    hash.update('[');
    for (const [
      index,
      { relPath, sha256, size, contentType, skillFile },
    ] of exported.attachments.entries()) {
      if (index > 0) hash.update(',');
      hash.update(JSON.stringify([relPath, sha256, size, contentType, skillFile === true]));
    }
    hash.update(']');
    return hash.digest('hex');
  }

  async function upload(
    host: ConvertHostClient,
    attempt: Attempt,
    exported: ConvertExportSummary,
    client: CloudImportClient,
    account: ConvertAccountApi,
    resumed: CloudImportRegistered | null,
  ): Promise<ConvertReceipt> {
    send(attempt, { kind: 'stage-reached', stage: 'uploading' });
    const total = exported.batchFiles.length + exported.attachments.length;
    attempt.progress = { done: 0, total };
    send(attempt, { kind: 'import-begun' });
    const registered =
      resumed ??
      (await (async () => {
        const manifest: unknown = JSON.parse(await deps.readText(exported.manifestFile));
        return withRetry(attempt, () => client.register(attempt.id, manifest));
      })());
    const attachments = exported.attachments.filter(
      (attachment) => registered.storedAssets?.get(attachment.relPath) !== attachment.sha256,
    );
    const expected = host.request({
      kind: 'expected-receipt',
      manifestFile: exported.manifestFile,
      batchFiles: exported.batchFiles,
      ownerSubject: registered.ownerPrincipalId,
    });
    const receipt = new AbortController();
    void expected.catch((err: unknown) => receipt.abort(err));
    const batchCount = exported.batchFiles.length;
    let batchNumber = registered.nextBatchNumber;
    const stored = exported.attachments.length - attachments.length;
    attempt.progress = { done: Math.min(batchNumber - 1, batchCount) + stored, total };
    while (batchNumber <= batchCount) {
      checkStop(attempt);
      const sending = batchNumber;
      const file = exported.batchFiles[sending - 1];
      if (file === undefined) break;
      const batchJson = await deps.readText(file);
      try {
        batchNumber = (
          await withRetry(attempt, () => {
            receipt.signal.throwIfAborted();
            return client.batch(attempt.id, sending, batchJson, registered.batchEncoding);
          })
        ).nextBatchNumber;
      } catch (err) {
        const expectedBatchNumber =
          err instanceof CloudImportHttpError ? err.data.expectedBatchNumber : undefined;
        if (
          err instanceof CloudImportHttpError &&
          err.code === 'IMPORT_BATCH_OUT_OF_ORDER' &&
          typeof expectedBatchNumber === 'number' &&
          expectedBatchNumber !== sending
        ) {
          batchNumber = expectedBatchNumber;
          continue;
        }
        throw err;
      }
      attempt.progress = { done: Math.min(batchNumber - 1, batchCount) + stored, total };
    }
    logStep(attempt, 'pages-sent', { batches: exported.batchFiles.length });
    let done = total - attachments.length;
    attempt.progress = { done, total };
    const sendAttachment = async (
      attachment: ConvertExportSummary['attachments'][number],
      abandoned: () => boolean,
    ): Promise<'sent' | 'abandoned'> => {
      checkStop(attempt);
      const bytes = await deps.readBytes(attachment.absPath);
      const outcome = await withRateLimitWait(
        attempt,
        attachment.sha256,
        () => {
          receipt.signal.throwIfAborted();
          return client.asset(attempt.id, {
            relPath: attachment.relPath,
            bytes,
            sha256: attachment.sha256,
            contentType: attachment.contentType,
            ...(attachment.skillFile ? { skillFile: true as const } : {}),
          });
        },
        abandoned,
      );
      if (outcome === 'sent') {
        done++;
        attempt.progress = { done, total };
      }
      return outcome;
    };
    const sharesUplink = (attachment: ConvertExportSummary['attachments'][number]): boolean =>
      attachment.size <= CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES;
    const sameBytes = Map.groupBy(
      attachments.filter(sharesUplink),
      (attachment) => attachment.sha256,
    );
    let sharedUploadFailed = false;
    try {
      await mapWithConcurrency(
        [...sameBytes.values()],
        CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS,
        async (group) => {
          for (const attachment of group) {
            if (sharedUploadFailed) return;
            try {
              if ((await sendAttachment(attachment, () => sharedUploadFailed)) === 'abandoned')
                return;
            } catch (err) {
              sharedUploadFailed = true;
              if (!convertStopRequested(attempt.state))
                deps.logger.warn(
                  { attemptId: attempt.id, sha256: attachment.sha256, err: errorMessage(err) },
                  'cloud.convert.attachment-upload-failed',
                );
              throw err;
            }
          }
        },
      );
      for (const attachment of attachments)
        if (!sharesUplink(attachment)) await sendAttachment(attachment, () => false);
    } catch (err) {
      throw await attachmentRefusal(host, attempt, account, err);
    }
    logStep(attempt, 'attachments-sent', {
      attachments: exported.attachments.length,
      alreadyStored: exported.attachments.length - attachments.length,
      attachmentBytes: attachmentBytes(exported),
    });
    send(attempt, { kind: 'stage-reached', stage: 'checking' });
    return await expected;
  }

  async function seal(
    attempt: Attempt,
    client: CloudImportClient,
    expected: ConvertReceipt,
  ): Promise<void> {
    send(attempt, { kind: 'seal-started' });
    let sealed: Awaited<ReturnType<CloudImportClient['seal']>>;
    try {
      sealed = await withRetry(attempt, () => client.seal(attempt.id, expected.digest));
    } catch (err) {
      send(attempt, { kind: 'seal-refused' });
      if (err instanceof CloudImportHttpError && err.code === 'IMPORT_RECEIPT_MISMATCH') {
        const actual = err.data.receipt as ConvertReceipt | undefined;
        const differences = actual ? compareConvertReceipts(expected, actual) : [];
        deps.logger.warn(
          { attemptId: attempt.id, differences: differences.slice(0, 20) },
          'cloud.convert.receipt-mismatch',
        );
        throw new ConvertProblemError(
          'receipt-mismatch',
          differences.length > 0 ? differences.slice(0, 5).join('; ') : err.message,
        );
      }
      throw err;
    }
    const differences = compareConvertReceipts(expected, sealed.receipt);
    if (differences.length > 0) {
      deps.logger.warn(
        { attemptId: attempt.id, differences: differences.slice(0, 20) },
        'cloud.convert.sealed-receipt-mismatch',
      );
      throw new ConvertProblemError('receipt-mismatch', differences.slice(0, 5).join('; '));
    }
    send(attempt, { kind: 'sealed' });
    for (const record of sealed.assetRecords) attempt.assetIds.set(record.path, record.assetId);
  }

  async function previewBranches(
    brain: ConvertBrainRef,
  ): Promise<CloudFolderBranchProposal | null> {
    const propose = deps.branchProposal;
    if (brain.kind !== 'folder' || brain.contentDir === null || propose === undefined) return null;
    try {
      return await propose(brain.contentDir);
    } catch (err) {
      deps.logger.warn({ err: errorMessage(err) }, 'cloud.convert.branch-proposal-failed');
      return null;
    }
  }

  async function connectFolder(
    host: ConvertHostClient,
    attempt: Attempt,
    exported: ConvertExportSummary,
  ): Promise<void> {
    const folder = attempt.project.contentDir;
    const brainUrl = attempt.projectUrl;
    const brainId = attempt.projectId;
    if (attempt.project.kind !== 'folder' || folder === null) return;
    if (brainUrl === null || brainId === null)
      throw new ConvertStoppedError('The destination was deleted.');
    const target = await deps.bindingTarget(brainUrl, folder);
    if (attempt.release) throw new ConvertStoppedError('The destination was deleted.');
    if (target.workspaceId !== brainId)
      throw new ConvertProblemError(
        'local-busy',
        'This folder was prepared for a different brain.',
      );
    if (exported.seedFile !== null && !attempt.folderLinked) {
      const assets = exported.attachments.map((attachment) => ({
        relPath: attachment.relPath,
        assetId: attempt.assetIds.get(attachment.relPath) ?? null,
        sha256: attachment.sha256,
        byteLength: attachment.size,
      }));
      const seeded = await host.request(
        {
          kind: 'seed',
          localBrainId: attempt.brainId,
          cloudProjectId: brainId,
          stateDir: target.stateDir,
          workspaceId: target.workspaceId,
          folder: target.folder,
          attemptId: attempt.id,
          seedFile: exported.seedFile,
          localOnly: exported.localOnlyAttachments,
          keptAttachments: exported.keptAttachments,
          assets,
        },
        reportPages(attempt),
      );
      const notCarried = new Set(seeded.holdsNotCarried);
      attempt.waiting = mergeCloudConvertWaiting(
        mergeCloudConvertWaiting(
          exported.waiting
            .map((group) => ({
              ...group,
              paths: group.paths.filter((path) => !notCarried.has(path)),
            }))
            .filter((group) => group.paths.length > 0),
          seeded.notConnected,
        ),
        seeded.stranded,
      );
      if (attempt.waiting.length > 0)
        deps.logger.info(
          {
            attemptId: attempt.id,
            changedDocuments: seeded.changedDocuments,
            holds: seeded.held.length + cloudConvertWaitingFileCount(seeded.stranded),
            waiting: waitingCounts(attempt.waiting),
          },
          'cloud.convert.waiting-outcome',
        );
    }
    const marker = await host.request({ kind: 'read-conversion', project: attempt.project });
    if (
      attempt.release ||
      marker?.state !== 'converted' ||
      marker.localBrainId !== attempt.brainId ||
      marker.attemptId !== attempt.id ||
      marker.cloudProjectId !== brainId ||
      currentCloudBrainUrl(marker.projectUrl) !== brainUrl
    )
      throw new ConvertProblemError('local-busy', 'The moved folder is no longer available.');
    const bound = await deps.bindPrepared({
      projectUrl: brainUrl,
      projectName: attempt.input.name.trim(),
      folder: target.folder,
      projectDir: attempt.project.projectDir,
      attemptId: attempt.id,
      ...(attempt.input.branches === undefined ? {} : { branches: attempt.input.branches }),
    });
    if (cloudFolderLinked(bound)) attempt.folderLinked = true;
    if (!bound.ok) {
      if (attempt.folderLinked) {
        deps.logger.warn(
          { attemptId: attempt.id, reason: bound.reason },
          'cloud.convert.folder-sync-not-started',
        );
        throw new ConvertProblemError(
          'folder-sync-not-started',
          bound.reason === 'not-started' ? '' : bound.message,
        );
      }
      const policyMessage = isCloudFolderPolicyRootFailureReason(bound.policyRootFailure)
        ? BRAIN_POLICY_ROOT_FAILURE_MESSAGES[bound.policyRootFailure]
        : undefined;
      throw new ConvertProblemError(
        'unexpected',
        policyMessage !== undefined
          ? `The cloud brain is ready, but the folder could not start syncing. ${policyMessage}`
          : `The cloud brain is ready, but the folder could not start syncing (${bound.reason}).`,
      );
    }
  }

  async function openAndConnect(
    host: ConvertHostClient,
    attempt: Attempt,
    exported: ConvertExportSummary,
  ): Promise<void> {
    const brainUrl = attempt.projectUrl;
    if (brainUrl === null) throw new Error('The cloud brain address is missing');
    if (attempt.cloudWindow === 'unopened') {
      const origin = deps.windowProject(attempt.windowId);
      const opened = await deps.openCloudBrain(
        brainUrl,
        origin?.brainId === attempt.brainId ? attempt.windowId : undefined,
        attempt.brainId,
      );
      if (!opened.ok) {
        deps.logger.warn(
          { attemptId: attempt.id, reason: opened.reason },
          'cloud.convert.open-cloud-failed',
        );
        throw new ConvertProblemError('cloud-open-failed', opened.message);
      }
      attempt.cloudWindow = 'opened';
      tellPages(MOVE_TO_CLOUD_ENDED, { brainId: attempt.brainId });
    }
    await connectFolder(host, attempt, exported);
  }

  function finishHandoff(attempt: Attempt): void {
    send(attempt, { kind: 'handed-off' });
    deps.logger.info({ attemptId: attempt.id, brainId: attempt.projectId }, 'cloud.convert.ready');
  }

  async function removeUploadedBatches(
    attempt: Attempt,
    exported: ConvertExportSummary,
  ): Promise<void> {
    try {
      for (const file of exported.batchFiles) await deps.removeFile(file);
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.batch-cleanup-failed',
      );
    }
  }

  async function removeOutDir(attempt: Attempt): Promise<void> {
    const outDir = attempt.outDir;
    if (outDir === null) return;
    send(attempt, { kind: 'handoff-released' });
    attempt.outDir = null;
    await deps
      .removeDir(outDir)
      .catch((err: unknown) =>
        deps.logger.warn(
          { attemptId: attempt.id, err: errorMessage(err) },
          'cloud.convert.temp-cleanup-failed',
        ),
      );
  }

  async function finishRequestedRelease(attempt: Attempt): Promise<void> {
    if (attempt.release !== 'pending') return;
    try {
      const entry = deps.journal.get(attempt.id);
      if (entry?.state === 'clearing') await retryMove(entry);
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.recover-failed',
      );
    }
  }

  async function settleHandoff(attempt: Attempt): Promise<void> {
    await finishRequestedRelease(attempt);
    if (keptHandoff(attempt.state) !== null && !attempt.release) {
      if (attempt.localWindow === 'open') return;
      forgetAttempt(attempt);
    }
    await removeOutDir(attempt);
  }

  async function resumeHandoff(attempt: Attempt, exported: ConvertExportSummary): Promise<void> {
    const host = deps.host();
    try {
      await openAndConnect(host, attempt, exported);
      finishHandoff(attempt);
    } catch (err) {
      await fail(host, attempt, err, exported);
    } finally {
      host.dispose();
      await settleHandoff(attempt);
    }
  }

  function saveMove(
    entry: OwnedMove,
    changes: Partial<Pick<Move, 'upload' | 'local'>>,
    state = entry.state,
  ): OwnedMove {
    const next = { ...entry, state, move: { ...entry.move, ...changes }, at: deps.now() };
    deps.journal.upsert(next);
    return next;
  }

  async function identifyMove(
    host: ConvertHostClient,
    entry: ConversionJournalEntry,
  ): Promise<OwnedMove | null> {
    const address = parseCloudBrainUrl(entry.projectUrl);
    if (address?.projectId !== entry.cloudProjectId) return null;
    if (entry.move) {
      const { owner } = entry.move;
      if (
        'request' in owner &&
        (owner.request.origin !== address.origin || owner.request.projectPath !== entry.projectPath)
      )
        return null;
      return { ...entry, move: entry.move };
    }
    const marker = await host.request({ kind: 'read-conversion', project: entry.project });
    if (
      marker?.attemptId !== entry.attemptId ||
      marker.cloudProjectId !== entry.cloudProjectId ||
      currentCloudBrainUrl(marker.projectUrl) !== entry.projectUrl
    )
      return null;
    const move: Move = {
      owner: { localBrainId: marker.localBrainId },
      local: 'held',
      upload: 'unknown',
    };
    return saveMove({ ...entry, move }, {});
  }

  async function releaseHold(host: ConvertHostClient, entry: OwnedMove): Promise<OwnedMove> {
    if (entry.move.local === 'untouched' || entry.move.local === 'released') return entry;
    const releasing =
      entry.move.local === 'releasing' ? entry : saveMove(entry, { local: 'releasing' });
    if (!deps.pathExists(entry.project.contentDir ?? entry.project.projectDir)) return releasing;
    try {
      const result = await host.request({
        kind: 'clear',
        project: entry.project,
        attemptId: entry.attemptId,
        localBrainId: sourceBrainId(entry.move),
        cloudProjectId: entry.cloudProjectId,
      });
      if (result === 'cleared') {
        const current = deps.journal.get(entry.attemptId);
        if (
          current?.move &&
          sourceBrainId(current.move) === sourceBrainId(entry.move) &&
          current.projectUrl === entry.projectUrl &&
          current.cloudProjectId === entry.cloudProjectId &&
          current.move.local === 'releasing'
        ) {
          return saveMove({ ...current, move: current.move }, { local: 'released' });
        }
      }
    } catch (err) {
      deps.logger.warn(
        { attemptId: entry.attemptId, err: errorMessage(err) },
        'cloud.convert.clear-markers-failed',
      );
    }
    return releasing;
  }

  async function withRecoveryDeadline<T>(
    work: (signal: AbortSignal) => Promise<T>,
    onTimeout?: () => void,
  ): Promise<T> {
    const signal = AbortSignal.timeout(RECOVERY_TIMEOUT_MS);
    const expired = Promise.withResolvers<never>();
    const abort = () => expired.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([work(signal), expired.promise]);
    } finally {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) onTimeout?.();
    }
  }

  function answeringInTime(host: ConvertHostClient): ConvertHostClient {
    return {
      get closed() {
        return host.closed;
      },
      request: (request) =>
        withRecoveryDeadline(
          () => host.request(request),
          () => host.dispose('terminate'),
        ),
      dispose: (mode) => host.dispose(mode),
    };
  }

  async function checkMoveAccount(
    entry: OwnedMove,
    signal: AbortSignal,
  ): Promise<ConvertAccountApi> {
    const origin = new URL(entry.projectUrl).origin;
    const bearer = await freshApiToken(origin);
    signal.throwIfAborted();
    const account = createConvertAccountApi({
      apiOrigin: origin,
      token: async () => bearer.accessToken,
      fetch: (url, init) => deps.fetch(url, { ...init, signal }),
    });
    const { owner } = entry.move;
    if ('request' in owner) {
      const me = await account.client.me.get();
      if (me.id !== owner.request.userId) throw differentAccount();
    }
    return account;
  }

  async function resolveImport(
    entry: OwnedMove,
    signal: AbortSignal,
  ): Promise<'sealed' | 'cancelled' | 'pending'> {
    const { upload } = entry.move;
    if (upload === 'none') return 'cancelled';
    await checkMoveAccount(entry, signal);
    const client = createCloudImportClient({
      projectUrl: entry.projectUrl,
      brainId: entry.cloudProjectId,
      token: async () => (await deps.apiTokenForProject(entry.projectUrl)).accessToken,
      fetch: deps.fetch,
      signal,
    });
    for (let index = 0; ; index++) {
      try {
        signal.throwIfAborted();
        await client.cancel(entry.attemptId);
        return 'cancelled';
      } catch (err) {
        if (err instanceof CloudImportHttpError) {
          if (err.code === 'IMPORT_ALREADY_SEALED') {
            if (upload === 'uploading') return 'cancelled';
            if (upload === 'unknown') return 'pending';
            try {
              signal.throwIfAborted();
              const sealed = await client.seal(entry.attemptId, upload.expectedDigest);
              return sealed.receipt.digest === upload.expectedDigest ? 'sealed' : 'pending';
            } catch (error) {
              if (
                error instanceof CloudImportHttpError &&
                error.code === 'NOT_FOUND' &&
                error.data.resource === 'import'
              )
                return 'cancelled';
              throw error;
            }
          }
          if (
            err.code === 'IMPORT_NOT_ACTIVE' ||
            err.code === 'IMPORT_ATTEMPT_ACTIVE' ||
            (err.code === 'NOT_FOUND' && err.data.resource === 'import')
          )
            return 'cancelled';
        }
        const delay = RETRY_DELAYS_MS[index];
        if (delay === undefined || !isTransient(err) || disposed) throw err;
        const retryAfter = err instanceof CloudImportHttpError ? err.retryAfterMs : undefined;
        deps.logger.warn(
          { attemptId: entry.attemptId, retry: index + 1, err: errorMessage(err) },
          'cloud.convert.recovery-cancel-retry',
        );
        await deps.sleep(Math.max(delay, retryAfter ?? 0));
      }
    }
  }

  async function readMovedBrain(entry: OwnedMove, signal: AbortSignal) {
    const account = await checkMoveAccount(entry, signal);
    return onlyCloudBrain(await account.client.brains.get({ brainId: entry.cloudProjectId }));
  }

  async function recoverSealed(host: ConvertHostClient, entry: OwnedMove): Promise<Recovery> {
    await mark(host, entry, 'converted');
    const brainId = entry.cloudProjectId;
    if (new URL(entry.projectUrl).origin !== deps.cloudOrigin()) return 'sealed';
    let brain: Awaited<ReturnType<typeof readMovedBrain>>;
    try {
      brain = await withRecoveryDeadline((signal) => readMovedBrain(entry, signal));
    } catch (err) {
      deps.logger.warn(
        { attemptId: entry.attemptId, err: errorMessage(err) },
        'cloud.convert.recovered-brain-unread',
      );
      return err instanceof DifferentAccountError ? 'different-account' : 'sealed';
    }
    const { owner } = entry.move;
    if (
      brain.id !== brainId ||
      brain.status !== 'ready' ||
      brain.origin === null ||
      currentCloudBrainUrl(brain.origin) !== entry.projectUrl ||
      ('request' in owner && brain.workspaceId !== owner.request.workspaceId)
    )
      return 'sealed';
    const shown = noticeTurn.then(async (): Promise<Recovery> => {
      if (deps.journal.get(entry.attemptId)?.state !== 'sealed') return 'pending';
      await deps.showRecoveredBrain({ projectUrl: entry.projectUrl, projectName: brain.name });
      saveMove(entry, {}, 'converted');
      return 'moved';
    });
    noticeTurn = shown.catch(() => {});
    return shown;
  }

  async function reconcile(
    localHost: ConvertHostClient,
    record: ConversionJournalEntry,
    notify: boolean,
  ): Promise<Recovery> {
    const host = answeringInTime(localHost);
    let entry = await identifyMove(host, record);
    if (!entry) return 'pending';
    if (entry.state === 'converted') return 'moved';
    if (entry.state === 'converting' && entry.move.upload === 'uploading')
      entry = await releaseHold(host, entry);
    if (entry.state === 'converting') {
      let resolution: Awaited<ReturnType<typeof resolveImport>>;
      try {
        const pending = entry;
        resolution = await withRecoveryDeadline((signal) => resolveImport(pending, signal));
      } catch (err) {
        deps.logger.warn(
          { attemptId: entry.attemptId, err: errorMessage(err) },
          'cloud.convert.recovery-brain-failed',
        );
        if (entry.move.local === 'released') return 'released';
        return err instanceof DifferentAccountError ? 'different-account' : 'pending';
      }
      if (resolution === 'pending') return 'pending';
      entry = saveMove(entry, {}, resolution === 'sealed' ? 'sealed' : 'clearing');
    }
    if (entry.state === 'sealed') return notify ? recoverSealed(host, entry) : 'sealed';
    if (entry.move.local !== 'releasing' || record.state === 'clearing')
      entry = await releaseHold(host, entry);
    if (entry.move.local === 'releasing') return 'pending';
    deps.journal.remove(entry.attemptId);
    return 'released';
  }

  function retryMove(entry: ConversionJournalEntry): Promise<Recovery> {
    const existing = recoveries.get(entry.attemptId);
    if (existing) return existing;
    const owner = attempts.get(entry.attemptId);
    const host = takeLockedFolderHost(owner) ?? deps.host();
    const result = reconcile(host, entry, true)
      .then((outcome) => {
        const attempt = attempts.get(entry.attemptId);
        if (attempt && outcome === 'released') send(attempt, { kind: 'local-restored' });
        return outcome;
      })
      .catch((err: unknown): Recovery => {
        if (owner) keepHostForUnlock(owner, host, err);
        deps.logger.warn(
          { attemptId: entry.attemptId, err: errorMessage(err) },
          'cloud.convert.recover-failed',
        );
        return 'pending';
      })
      .finally(() => {
        recoveries.delete(entry.attemptId);
        if (owner?.lockedFolderHost !== host) host.dispose();
      });
    recoveries.set(entry.attemptId, result);
    return result;
  }

  async function releaseFolder(entry: ConversionJournalEntry): Promise<Recovery> {
    const inFlight = recoveries.get(entry.attemptId);
    if (!inFlight) return retryMove(entry);
    const completed = await inFlight;
    const current = deps.journal.get(entry.attemptId);
    return current?.state === 'clearing' ? retryMove(current) : completed;
  }

  async function recoverSource(
    window: ConvertWindowBrain,
  ): Promise<'released' | 'pending' | 'different-account' | 'moved'> {
    const entries = deps.journal
      .list(window)
      .filter((entry) => !isRunning(attempts.get(entry.attemptId) ?? null));
    for (const entry of entries) {
      const outcome = entry.state === 'converted' ? 'moved' : await retryMove(entry);
      const current = deps.journal.get(entry.attemptId);
      if (
        !current?.move ||
        sourceBrainId(current.move) !== window.brainId ||
        current.move.local === 'released'
      )
        continue;
      return outcome === 'sealed' ? 'moved' : outcome === 'released' ? 'pending' : outcome;
    }
    return 'released';
  }

  async function cleanupBeforeSeal(host: ConvertHostClient, attempt: Attempt): Promise<Recovery> {
    if (attempt.projectId === null) return 'released';
    try {
      const record = deps.journal.get(attempt.id);
      if (!record) return attempt.state.holds.local === 'moving' ? 'pending' : 'released';
      if (record.move?.local === 'released') return 'released';
      const result = await reconcile(host, record, false);
      if (result === 'released') {
        send(attempt, { kind: 'local-restored' });
        send(attempt, { kind: 'import-aborted' });
      }
      return result;
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.recovery-failed',
      );
      return 'pending';
    }
  }

  async function fail(
    host: ConvertHostClient,
    attempt: Attempt,
    err: unknown,
    exported: ConvertExportSummary | null,
  ): Promise<void> {
    if (attempt.state.holds.cloud !== 'sealed') holdTyping(attempt.brainId, false);
    const stage = convertStage(attempt.state);
    const { problem: cause, message } = classifyConvertError(err);
    const problem =
      attempt.state.holds.cloud === 'sealed' && attempt.state.holds.local !== 'moved'
        ? 'local-mark-pending'
        : cause;
    send(attempt, {
      kind: 'went-wrong',
      outcome: {
        problem,
        message,
        planLimit: err instanceof ConvertPlanLimitError ? err.planLimit : null,
      },
      stopped: err instanceof ConvertStoppedError,
      handoff: attempt.projectUrl === null ? null : exported,
    });
    const { state } = attempt;
    const stopped = state.kind === 'cleaning-up' && state.ending.kind === 'stopped';
    deps.logger.warn(
      {
        attemptId: attempt.id,
        stage,
        step: err instanceof ConvertHostRequestError ? err.step : null,
        problem: stopped ? null : problem,
        err: errorMessage(err),
        sealed: state.holds.cloud === 'sealed',
        settingsMoved: attempt.settingsMoved,
      },
      'cloud.convert.failed',
    );
    if (state.kind !== 'cleaning-up') return;
    if (problem === 'disk-full') await removeOutDir(attempt);
    const resolution = await cleanupBeforeSeal(host, attempt);
    const unresolved = UNRESOLVED_PROBLEMS[resolution];
    if (unresolved !== null) {
      send(attempt, { kind: 'recovery-pending', problem: unresolved, message });
      return;
    }
    send(attempt, { kind: 'cleaned-up' });
  }

  async function checkScratchSpace(
    estimatedScratchBytes: number,
    resuming?: string,
  ): Promise<void> {
    for (const volume of ['app', 'temp'] as const) {
      let available: number;
      try {
        available = await deps.availableScratchBytes(volume);
      } catch (err) {
        if (resuming === undefined || classifyConvertError(err).problem === 'disk-full') throw err;
        deps.logger.warn(
          { attemptId: resuming, volume, err: errorMessage(err) },
          'cloud.convert.space-check-unavailable',
        );
        continue;
      }
      if (available < estimatedScratchBytes + CLOUD_REQUEST_MAX_BYTES)
        throw new ConvertProblemError(
          'disk-full',
          'Not enough space for the move on this computer.',
        );
    }
  }

  function tellPages(event: string, detail: { brainId: DeviceBrainId; hold?: boolean }) {
    const dispatch = `(() => {
      const detail = ${JSON.stringify(detail)};
      window.dispatchEvent(new CustomEvent('${event}', { detail }));
      return detail.saved;
    })()`;
    return deps.framesShowing(detail.brainId).map(async (frame) => {
      try {
        return await frame.executeJavaScript(dispatch);
      } catch (err) {
        return errorMessage(err);
      }
    });
  }

  function holdTyping(brainId: DeviceBrainId, hold: boolean) {
    return tellPages(HOLD_TYPING_FOR_MOVE, { brainId, hold });
  }

  async function run(
    attempt: Attempt,
    estimatedScratchBytes: number,
    host = deps.host(),
  ): Promise<void> {
    let exported: ConvertExportSummary | null = null;
    try {
      deps.logger.info({ attemptId: attempt.id, stage: 'preparing' }, 'cloud.convert.stage');
      if ((await recoverSource(attempt)) !== 'released')
        throw new ConvertProblemError(
          'move-unconfirmed',
          'The previous move still needs attention.',
        );
      checkStop(attempt);
      await checkScratchSpace(estimatedScratchBytes);
      checkStop(attempt);
      const { accessToken } = await freshApiToken(attempt.origin);
      const starter = createConvertAccountApi({
        apiOrigin: attempt.origin,
        token: async () => accessToken,
        fetch: deps.fetch,
      });
      const { id: userId } = await withRetry(attempt, () =>
        accountRequest(starter, 'Checking your cloud account', (client) => client.me.get()),
      );
      const account = moveAccountApi(attempt.origin, userId, accessToken);
      const owner = await host.request({ kind: 'owner-ids', project: attempt.project });
      checkStop(attempt);

      send(attempt, { kind: 'stage-reached', stage: 'creating' });
      const { request, idempotencyKey } = deps.journal.beginCreate({
        state: 'creating',
        attemptId: attempt.id,
        request: destinationOf(attempt, userId),
        idempotencyKey: attempt.id,
      });
      const created = await createImportBrain(account, {
        ...request,
        idempotencyKey,
        signal: attempt.abort.signal,
        sleep: (ms) => sleepUnlessStopped(attempt, ms),
        onAccepted: (brainId) => {
          deps.journal.accepted(attempt.id, brainId);
          attempt.projectUrl = cloudBrainBaseUrl(attempt.origin, brainId);
        },
        onEnded: () => {
          deps.journal.remove(attempt.id);
          attempt.projectUrl = null;
        },
        now: deps.now,
      });
      const entry: OwnedMove = {
        attemptId: attempt.id,
        state: 'converting',
        projectPath: attempt.projectPath,
        project: { ...attempt.project },
        projectUrl: created.projectUrl,
        cloudProjectId: created.projectId,
        projectName: request.name,
        at: deps.now(),
        move: {
          owner: { request, idempotencyKey },
          local: 'untouched',
          upload: 'none',
        },
      };
      deps.journal.upsert(entry);
      attempt.projectId = created.projectId;
      attempt.projectUrl = created.projectUrl;
      checkStop(attempt);

      send(attempt, { kind: 'stage-reached', stage: 'exporting' });
      const waitOver = withinAnswerWait(
        once(attempt.abort.signal, 'abort'),
        TYPING_SAVE_WAIT_MS,
      ).then(() => 'timed-out');
      const answers = await Promise.all(
        holdTyping(attempt.brainId, true).map((answer) => Promise.race([answer, waitOver])),
      );
      checkStop(attempt);
      if (answers.some((answer) => answer !== 'saved'))
        deps.logger.warn({ attemptId: attempt.id, answers }, 'cloud.convert.typing-unconfirmed');
      const retired = await deps.retire(attempt.lockDir);
      if (retired.kind === 'refused') throw new ConvertProblemError('local-busy', retired.message);
      if (retired.kind === 'timeout')
        throw new ConvertProblemError('local-busy', 'The local brain did not stop in time.');
      send(attempt, { kind: 'local-stopped' });
      attempt.reopen = true;
      if (retired.kind === 'retired' && !retired.clean)
        throw new ConvertProblemError(
          'local-busy',
          `The local brain could not save everything before stopping (${retired.phaseErrors.join(', ') || 'unknown'}).`,
        );
      checkStop(attempt);
      const held = saveMove(entry, { local: 'held' });
      send(attempt, { kind: 'local-marked-moving' });
      await mark(host, held, 'converting');
      checkStop(attempt);
      attempt.outDir = await deps.makeTempDir();
      const summary = await host.request(
        {
          kind: 'export',
          attemptId: held.attemptId,
          cloudProjectId: held.cloudProjectId,
          localBrainId: attempt.brainId,
          project: attempt.project,
          ownerLocalIds: owner.ids,
          include: attempt.input.include,
          outDir: attempt.outDir,
          maxFileBytes: attempt.maxFileBytes,
        },
        reportPages(attempt),
      );
      attempt.waiting = summary.waiting;
      exported = summary;
      logStep(attempt, 'exported', {
        batches: summary.batchFiles.length,
        attachments: summary.attachments.length,
        attachmentBytes: attachmentBytes(summary),
        folderSyncFiles: summary.folderSyncFiles.length,
      });
      checkStop(attempt);
      await refuseWithoutStorageRoom(attempt, account, summary.storageBytes);
      const resume: MoveResume = {
        exportDigest: await digestExport(summary),
        estimatedScratchBytes,
        include: attempt.input.include,
        ...(attempt.input.branches === undefined ? {} : { branches: [...attempt.input.branches] }),
        maxFileBytes: attempt.maxFileBytes,
        lockDir: attempt.lockDir,
      };
      const uploading = saveMove({ ...held, resume }, { upload: 'uploading' });
      await deliver(host, attempt, uploading, summary, account, null);
    } catch (err) {
      await fail(host, attempt, err, exported);
      keepHostForUnlock(attempt, host, err);
    } finally {
      if (attempt.lockedFolderHost !== host) host.dispose();
      await settleHandoff(attempt);
    }
  }

  async function deliver(
    host: ConvertHostClient,
    attempt: Attempt,
    uploading: OwnedMove,
    summary: ConvertExportSummary,
    account: ConvertAccountApi,
    resumed: CloudImportRegistered | null,
  ): Promise<void> {
    const client = importClient(attempt, attempt.abort.signal);
    const expected = await upload(host, attempt, summary, client, account, resumed);
    checkStop(attempt);

    const sealing = saveMove(uploading, { upload: { expectedDigest: expected.digest } });
    await seal(attempt, client, expected);
    logStep(attempt, 'sealed', { attachments: attempt.assetIds.size });
    const sealed = saveMove(sealing, {}, 'sealed');
    await removeUploadedBatches(attempt, summary);

    send(attempt, { kind: 'stage-reached', stage: 'connecting' });
    await mark(host, sealed, 'converted');
    saveMove(sealed, {}, 'converted');
    send(attempt, { kind: 'local-moved' });
    deps.forgetLocalRecent(attempt.brainId);
    await moveSettings(attempt, summary.settings, 'early');
    await openAndConnect(host, attempt, summary);
    await moveSettings(attempt, summary.settings, 'late');
    finishHandoff(attempt);
  }

  function resumeDeclineReason(err: unknown): string {
    if (err instanceof ResumeDeclinedError) return err.reason;
    if (err instanceof DifferentAccountError) return 'different-account';
    if (err instanceof CloudImportHttpError && err.status === 412) return 'import-gone';
    if (err instanceof CloudImportHttpError && err.code !== null && err.code !== 'invalid-response')
      return err.code;
    if (isTransient(err) || isCloudUnavailable(err)) return 'cloud-unreachable';
    if (err instanceof ConvertProblemError) return err.problem;
    return 'unexpected';
  }

  function forgetResume(attemptId: string): void {
    const entry = deps.journal.get(attemptId);
    if (entry?.resume === undefined) return;
    const { resume: _resume, ...withoutResume } = entry;
    deps.journal.upsert(withoutResume);
  }

  function logResumeDeclined(attemptId: string, reason: string, err?: unknown): void {
    deps.logger.warn(
      { attemptId, reason, ...(err === undefined ? {} : { err: errorMessage(err) }) },
      'cloud.convert.resume-declined',
    );
  }

  async function resumeMove(record: ConversionJournalEntry): Promise<boolean> {
    const { move, resume } = record;
    if (record.state !== 'converting' || move?.upload !== 'uploading' || move.local !== 'held')
      return false;
    const decline = (reason: string): false => {
      logResumeDeclined(record.attemptId, reason);
      return false;
    };
    if (!('request' in move.owner)) return decline('no-destination');
    if (resume === undefined) return decline('no-resume-record');
    const { request } = move.owner;
    const brainId = DeviceBrainIdSchema.safeParse(request.localBrainId);
    if (!brainId.success) return decline('no-destination');
    if (deps.cloudOrigin() !== request.origin) return decline('different-cloud');
    if (!deps.pathExists(record.project.contentDir ?? record.project.projectDir))
      return decline('source-missing');
    if ([...attempts.values()].some(isRunning)) return decline('another-move-running');
    const attempt: Attempt = {
      id: record.attemptId,
      brainId: brainId.data,
      windowId: NO_WINDOW,
      projectPath: record.projectPath,
      lockDir: resume.lockDir,
      project: record.project,
      reopen: true,
      dismissing: false,
      input: {
        workspaceId: request.workspaceId,
        name: request.name,
        alias: request.alias,
        audience: request.audience,
        include: resume.include,
        ...(resume.branches === undefined ? {} : { branches: resume.branches }),
        maxFileBytes: resume.maxFileBytes,
      },
      description: request.description,
      origin: request.origin,
      abort: new AbortController(),
      state: (
        [
          { kind: 'local-stopped' },
          { kind: 'local-marked-moving' },
        ] as const satisfies readonly ConvertAttemptEvent[]
      ).reduce(transitionConvertAttempt, startConvertAttempt()),
      progress: null,
      release: null,
      projectUrl: record.projectUrl,
      projectId: record.cloudProjectId,
      importApiBearer: null,
      outDir: null,
      localWindow: 'open',
      cloudWindow: 'unopened',
      assetIds: new Map(),
      folderLinked: false,
      waiting: [],
      settingsMoved: !resume.include.settings,
      maxFileBytes: resume.maxFileBytes,
    };
    attempts.set(attempt.id, attempt);
    const uploading: OwnedMove = { ...record, move };
    const host = deps.host();
    let release: (() => void) | undefined;
    let summary: ConvertExportSummary | null = null;
    try {
      let registered: CloudImportRegistered;
      let account: ConvertAccountApi;
      try {
        const lifecycle = await deps.holdLocalBrain({
          brainId: attempt.brainId,
          windowId: NO_WINDOW,
          projectPath: record.projectPath,
          lockDir: resume.lockDir,
          project: record.project,
        });
        if ('heldBy' in lifecycle)
          throw new ResumeDeclinedError('source-busy', 'Another process is using this brain.');
        release = lifecycle.release;
        checkStop(attempt);
        const { accessToken } = await freshApiToken(request.origin);
        const starter = createConvertAccountApi({
          apiOrigin: request.origin,
          token: async () => accessToken,
          fetch: deps.fetch,
        });
        const me = await withRetry(attempt, () =>
          accountRequest(starter, 'Checking your cloud account', (client) => client.me.get()),
        );
        if (me.id !== request.userId) throw differentAccount();
        account = moveAccountApi(request.origin, request.userId, accessToken);
        const owner = await host.request({ kind: 'owner-ids', project: record.project });
        await checkScratchSpace(resume.estimatedScratchBytes ?? 0, attempt.id);
        checkStop(attempt);
        send(attempt, { kind: 'stage-reached', stage: 'exporting' });
        attempt.outDir = await deps.makeTempDir();
        const exported = await host.request(
          {
            kind: 'export',
            attemptId: record.attemptId,
            cloudProjectId: record.cloudProjectId,
            localBrainId: attempt.brainId,
            project: record.project,
            ownerLocalIds: owner.ids,
            include: resume.include,
            outDir: attempt.outDir,
            maxFileBytes: resume.maxFileBytes,
          },
          reportPages(attempt),
        );
        if ((await digestExport(exported)) !== resume.exportDigest)
          throw new ResumeDeclinedError(
            'source-changed',
            'The local brain changed since the move stopped.',
          );
        const manifest: unknown = JSON.parse(await deps.readText(exported.manifestFile));
        registered = await withRetry(attempt, () =>
          importClient(attempt, attempt.abort.signal).register(attempt.id, manifest, {
            existingOnly: true,
          }),
        );
        summary = exported;
      } catch (err) {
        const { problem, message } = classifyConvertError(err);
        const stopped = convertStopRequested(attempt.state);
        const keepUpload = problem === 'disk-full' && !stopped;
        send(attempt, {
          kind: 'went-wrong',
          outcome: { problem, message, planLimit: null },
          stopped: !keepUpload,
          handoff: null,
        });
        if (problem === 'disk-full') await removeOutDir(attempt);
        if (keepUpload) {
          deps.logger.warn(
            { attemptId: attempt.id, stage: convertStage(attempt.state), problem, err: message },
            'cloud.convert.upload-paused',
          );
          send(attempt, { kind: 'recovery-pending', problem: 'upload-paused', message });
          return true;
        }
        logResumeDeclined(attempt.id, stopped ? 'stopped' : resumeDeclineReason(err), err);
        const outcome = await retryMove(deps.journal.get(attempt.id) ?? record);
        const unresolved = UNRESOLVED_PROBLEMS[outcome];
        send(
          attempt,
          unresolved === null
            ? { kind: 'cleaned-up' }
            : { kind: 'recovery-pending', problem: unresolved, message: errorMessage(err) },
        );
        return true;
      }
      deps.logger.info(
        {
          attemptId: attempt.id,
          nextBatchNumber: registered.nextBatchNumber,
          storedAssets: registered.storedAssets?.size ?? null,
        },
        'cloud.convert.resumed',
      );
      attempt.waiting = summary.waiting;
      await deliver(host, attempt, uploading, summary, account, registered);
    } catch (err) {
      await fail(host, attempt, err, summary);
    } finally {
      host.dispose();
      await settleHandoff(attempt);
      release?.();
    }
    return true;
  }

  async function signedInAccount(
    origin: string,
    interactive: boolean,
  ): Promise<
    | { readonly ok: true; readonly bearer: ConvertApiBearer }
    | {
        readonly ok: false;
        readonly reason: 'sign-in-required' | 'sign-in-failed' | 'account-deactivated';
        readonly message?: string;
        readonly err?: unknown;
      }
  > {
    try {
      const bearer = await deps.apiToken(origin, interactive);
      return bearer === null ? { ok: false, reason: 'sign-in-required' } : { ok: true, bearer };
    } catch (err) {
      return {
        ok: false,
        reason:
          describeCloudError(err).code === 'account-deactivated'
            ? 'account-deactivated'
            : 'sign-in-failed',
        message: errorMessage(err),
        err,
      };
    }
  }

  async function readCloudRelease(origin: string): Promise<CloudReleaseRead> {
    const timeout = AbortSignal.timeout(CLOUD_RELEASE_READ_TIMEOUT_MS);
    let response: Response;
    try {
      response = await deps.fetch(origin + CLOUD_RELEASE_PATH, {
        headers: { accept: 'application/json' },
        signal: timeout,
      });
    } catch (error) {
      return {
        kind: 'unread',
        reason: timeout.aborted ? 'timeout' : 'network',
        err: errorMessage(error),
      };
    }
    if (!response.ok) return { kind: 'unread', reason: response.status, err: null };
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      return {
        kind: 'unread',
        reason: timeout.aborted ? 'timeout' : 'invalid-body',
        err: errorMessage(error),
      };
    }
    const blocksImport = cloudBlocksImport(body);
    if (blocksImport === null) return { kind: 'unread', reason: 'no-fingerprint', err: null };
    return {
      kind: 'read',
      blocksImport,
      uploadMaxSize: parseCloudReleaseUploadMaxSize(body),
    };
  }

  async function inventoryWithBlockers(
    host: ConvertHostClient,
    brain: ConvertBrainRef,
  ): Promise<{
    inventory: ConvertInventory;
    blockers: CloudConvertBlocker[];
    maxFileBytes: number;
  }> {
    const origin = deps.cloudOrigin();
    const release = origin === undefined ? null : await readCloudRelease(origin);
    if (release?.kind === 'unread')
      deps.logger.warn(
        { reason: release.reason, err: release.err },
        'cloud.convert.release-fingerprint-unread',
      );
    const maxFileBytes =
      (release?.kind === 'read' ? release.uploadMaxSize : null) ?? CLOUD_INTAKE_MAX_ASSET_BYTES;
    const inventory = await host.request({ kind: 'inventory', project: brain, maxFileBytes });
    const blockers = [...inventory.blockers];
    const folder = folderBlocker(brain);
    if (folder !== null) blockers.push(folder);
    if (release?.kind === 'read' && release.blocksImport)
      blockers.push({ reason: 'schema-mismatch', items: [] });
    return { inventory, blockers, maxFileBytes };
  }

  return {
    async preview(
      event: IpcMainInvokeEvent,
      interactive: boolean,
      retryOf?: string,
    ): Promise<CloudConvertPreview> {
      if (moveBusy()) return { ok: false, reason: 'converting' };
      const window = brainToMove(event, retryOf);
      if (window === null) return { ok: false, reason: 'not-local-project' };
      const origin = deps.cloudOrigin();
      if (origin === undefined)
        return { ok: false, reason: 'unavailable', message: 'No cloud service is configured.' };
      const signedIn = await signedInAccount(origin, interactive);
      if (!signedIn.ok)
        return {
          ok: false,
          reason: signedIn.reason,
          ...(signedIn.message === undefined ? {} : { message: signedIn.message }),
        };
      const host = deps.host();
      try {
        const outcome = await recoverSource(window);
        if (outcome === 'moved') return { ok: false, reason: 'already-converted' };
        if (outcome === 'different-account') return { ok: false, reason: outcome };
        if (outcome === 'pending') return { ok: false, reason: 'unavailable' };
        const conversion = await host.request({ kind: 'read-conversion', project: window.project });
        if (conversion?.state === 'converted') return { ok: false, reason: 'already-converted' };
        const [account, { inventory, blockers, maxFileBytes }, branches] = await Promise.all([
          readConvertAccount(accountApi(origin)),
          inventoryWithBlockers(host, window.project),
          previewBranches(window.project),
        ]);
        if (inventory.localBrainId !== window.brainId)
          return { ok: false, reason: 'not-local-project' };
        if (blockers.length > 0)
          deps.logger.info(
            {
              blockers: blockers.map((blocker) => ({
                reason: blocker.reason,
                count: blocker.items.length,
              })),
            },
            'cloud.convert.preview-blocked',
          );
        if (inventory.waiting.length > 0)
          deps.logger.info(
            { waiting: waitingCounts(inventory.waiting) },
            'cloud.convert.preview-waiting',
          );
        const pendingCreations = deps.journal
          .pendingCreates({
            userId: account.userId,
            localBrainId: window.brainId,
            projectPath: window.projectPath,
            origin,
            description: inventory.projectDescription,
          })
          .map(({ request: { workspaceId, name, alias, audience } }) => ({
            workspaceId,
            name,
            alias,
            audience,
          }));
        return {
          ok: true,
          projectName: inventory.projectName,
          ...(pendingCreations.length > 0 && { pendingCreations }),
          projectKind: window.project.kind,
          folder: window.project.contentDir,
          account: { email: account.email, origin },
          workspaces: account.workspaces,
          moves: moves(inventory),
          staysLocal: inventory.staysLocal,
          blockers,
          waiting: inventory.waiting,
          privateCommentsFromOthers: inventory.privateCommentsFromOthers,
          branches,
          maxFileBytes,
        };
      } catch (err) {
        if (errorCode(err) === 'local-brain-held-by-open') {
          deps.logger.info(
            { folder: window.project.contentDir, err: errorMessage(err) },
            'cloud.convert.preview-held-by-open',
          );
          return { ok: false, reason: 'held-by-open' };
        }
        if (isAccountDeactivatedRefusal(err))
          return { ok: false, reason: 'account-deactivated', message: errorMessage(err) };
        deps.logger.warn({ err: errorMessage(err) }, 'cloud.convert.preview-failed');
        if (err instanceof ConvertHostRequestError && err.gitFolder !== undefined)
          return { ok: false, reason: 'git-rules-unreadable', folder: err.gitFolder };
        if (err instanceof ConvertProblemError && err.problem === 'journal-unreadable')
          return { ok: false, reason: err.problem };
        return { ok: false, reason: 'unavailable', message: errorMessage(err) };
      } finally {
        host.dispose();
      }
    },

    async aliasPreview(
      event: IpcMainInvokeEvent,
      input: CloudConvertAliasPreviewInput,
    ): Promise<CloudConvertAliasPreviewResult> {
      const window = brainToMove(event, input.retryOf);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (
        window === null ||
        typeof input.workspaceId !== 'string' ||
        input.workspaceId.length === 0 ||
        name.length === 0 ||
        name.length > BRAIN_NAME_MAX
      )
        return { ok: false, reason: 'failed' };
      const origin = deps.cloudOrigin();
      if (origin === undefined) return { ok: false, reason: 'failed' };
      const signedIn = await signedInAccount(origin, false);
      if (!signedIn.ok && signedIn.reason === 'sign-in-failed') {
        deps.logger.warn({ err: signedIn.err }, 'cloud.convert.alias-preview-sign-in-failed');
        return { ok: false, reason: 'failed' };
      }
      if (!signedIn.ok) return { ok: false, reason: 'sign-in-required' };
      return previewConvertAlias(
        accountApi(origin),
        { workspaceId: input.workspaceId, name },
        deps.logger,
      );
    },

    async start(
      event: IpcMainInvokeEvent,
      { retryOf, ...input }: CloudConvertStartInput,
    ): Promise<CloudConvertStartResult> {
      if (moveBusy()) return { ok: false, reason: 'busy' };
      const window = brainToMove(event, retryOf);
      if (window === null) return { ok: false, reason: 'not-local-project' };
      const name = input.name.trim();
      const branches =
        input.branches === undefined ? undefined : parseBranchSelections(input.branches);
      if (
        name.length === 0 ||
        name.length > BRAIN_NAME_MAX ||
        input.workspaceId.length === 0 ||
        !AliasSchema.safeParse(input.alias).success ||
        !BrainAudienceSchema.safeParse(input.audience).success ||
        branches === null ||
        !Number.isSafeInteger(input.maxFileBytes)
      )
        return { ok: false, reason: 'invalid' };
      const origin = deps.cloudOrigin();
      if (origin === undefined) return { ok: false, reason: 'sign-in-required' };
      const signedIn = await signedInAccount(origin, false);
      if (!signedIn.ok) return { ok: false, reason: 'sign-in-required' };
      const lifecycle = await deps.holdLocalBrain(window);
      if ('heldBy' in lifecycle) return { ok: false, reason: 'busy' };
      let started = false;
      try {
        const host = deps.host();
        let attempt: Attempt;
        let inventory: ConvertInventory;
        let attemptHost: ConvertHostClient | undefined;
        try {
          let blockers: CloudConvertBlocker[];
          let maxFileBytes: number;
          try {
            ({ blockers, inventory, maxFileBytes } = await inventoryWithBlockers(
              host,
              window.project,
            ));
          } catch (err) {
            return { ok: false, reason: 'blocked', message: errorMessage(err) };
          }
          if (
            inventory.localBrainId !== window.brainId ||
            blockers.length > 0 ||
            maxFileBytes !== input.maxFileBytes
          )
            return { ok: false, reason: 'blocked' };
          if (gitOperationInProgress(await previewBranches(window.project)))
            return { ok: false, reason: 'blocked' };
          if (moveBusy()) return { ok: false, reason: 'busy' };
          const previous = [...attempts.values()].find(
            (candidate) => candidate.brainId === window.brainId,
          );
          if (previous?.dismissing) return { ok: false, reason: 'busy' };
          if (
            previous &&
            (previous.state.holds.local === 'moving' || previous.state.holds.local === 'moved')
          )
            return { ok: false, reason: 'blocked' };
          attempt = {
            id: deps.randomUUID(),
            ...window,
            reopen: previous?.reopen ?? false,
            dismissing: false,
            input: { ...input, name, ...(branches === undefined ? {} : { branches }) },
            description: inventory.projectDescription,
            origin,
            abort: new AbortController(),
            state: startConvertAttempt(),
            progress: null,
            release: null,
            projectUrl: null,
            projectId: null,
            importApiBearer: null,
            outDir: null,
            localWindow: 'open',
            cloudWindow: 'unopened',
            assetIds: new Map(),
            folderLinked: false,
            waiting: [],
            settingsMoved: !input.include.settings,
            maxFileBytes,
          };
          if (previous) forgetAttempt(previous);
          attempts.set(attempt.id, attempt);
          if (previous && keptHandoff(previous.state) !== null) void removeOutDir(previous);
          deps.logger.info(
            { attemptId: attempt.id, kind: attempt.project.kind },
            'cloud.convert.started',
          );
          if (window.project.kind === 'folder') {
            attemptHost = host;
          }
        } finally {
          if (!attemptHost) host.dispose();
        }
        const estimatedScratchBytes = attempt.input.include.history
          ? inventory.historySpaceBytes
          : inventory.latestSpaceBytes;
        void run(attempt, estimatedScratchBytes, attemptHost).finally(lifecycle.release);
        started = true;
        return { ok: true, attemptId: attempt.id };
      } finally {
        if (!started) lifecycle.release();
      }
    },

    status(event: IpcMainInvokeEvent): CloudConvertStatus | null {
      const attempt = displayedAttempt(event);
      return attempt ? snapshot(attempt) : null;
    },

    async stop(event: IpcMainInvokeEvent, attemptId: string): Promise<void> {
      const attempt = displayedAttempt(event);
      if (attempt?.id !== attemptId || !convertStopAllowed(attempt.state)) return;
      forgetResume(attempt.id);
      send(attempt, { kind: 'stop-requested' });
      attempt.abort.abort();
    },

    async dismiss(event: IpcMainInvokeEvent, attemptId: string): Promise<void> {
      const attempt = displayedAttempt(event);
      if (attempt?.id !== attemptId || isRunning(attempt) || attempt.dismissing) return;
      attempt.dismissing = true;
      try {
        if (attempt.state.holds.local === 'moved' && attempt.projectUrl !== null) {
          const cloudNeverOpened =
            keptHandoff(attempt.state) !== null && attempt.cloudWindow === 'unopened';
          await removeOutDir(attempt);
          if (cloudNeverOpened && deps.windowProject(attempt.windowId)?.brainId === attempt.brainId)
            await deps.closeWindow(attempt.windowId).catch(() => {});
        } else {
          const entry = attempt.projectId === null ? undefined : deps.journal.get(attempt.id);
          const outcome =
            entry && entry.move?.local !== 'released'
              ? await retryMove(entry)
              : !entry &&
                  (attempt.state.holds.local === 'moving' || attempt.state.holds.local === 'moved')
                ? 'pending'
                : 'released';
          const unresolved = UNRESOLVED_PROBLEMS[outcome];
          if (unresolved !== null) {
            const message = 'The move still needs attention.';
            if (convertOutcome(attempt.state)?.problem === 'upload-paused') {
              const current = deps.journal.get(attempt.id);
              if (
                current?.state !== 'converting' ||
                current.move?.local !== 'held' ||
                !current.resume
              )
                send(attempt, { kind: 'recovery-pending', problem: unresolved, message });
            }
            throw new ConvertProblemError('move-unconfirmed', message);
          }
          if (outcome === 'released' && attempt.reopen && displayedAttempt(event) === attempt)
            await deps.reopenLocalBrain(attempt);
        }
        tellPages(MOVE_TO_CLOUD_ENDED, { brainId: attempt.brainId });
        forgetAttempt(attempt);
      } finally {
        attempt.dismissing = false;
      }
    },

    async resume(event: IpcMainInvokeEvent, attemptId: string): Promise<CloudConvertResumeResult> {
      const attempt = displayedAttempt(event);
      if (attempt?.id !== attemptId || attempt.dismissing)
        return { ok: false, reason: 'unavailable' };
      const exported = attempt.release ? null : keptHandoff(attempt.state);
      if (exported === null) return { ok: false, reason: 'unavailable' };
      if (moveBusy()) return { ok: false, reason: 'busy' };
      send(attempt, { kind: 'resumed' });
      void resumeHandoff(attempt, exported);
      return { ok: true };
    },

    async release(brainUrl: string): Promise<CloudConvertReleaseResult> {
      const { matches, damaged } = deps.journal.requestRelease(brainUrl, deps.now());
      const address = parseCloudBrainUrl(brainUrl);
      const retired: Promise<void>[] = [];
      for (const attempt of attempts.values()) {
        if (
          !address ||
          attempt.project.kind !== 'folder' ||
          attempt.projectId !== address.projectId ||
          attempt.projectUrl === null ||
          currentCloudBrainUrl(attempt.projectUrl) !== address.projectUrl
        )
          continue;
        const recorded = matches.some((entry) => entry.attemptId === attempt.id);
        if (!recorded && !damaged) continue;
        attempt.release = recorded ? 'pending' : 'journal-unreadable';
        attempt.projectUrl = null;
        if (!isRunning(attempt)) retired.push(removeOutDir(attempt));
      }
      const outcomes = await Promise.all(
        matches.map((entry) =>
          isRunning(attempts.get(entry.attemptId) ?? null) ? 'pending' : releaseFolder(entry),
        ),
      );
      await Promise.all(retired);
      if (damaged) return { ok: false, reason: 'journal-unreadable' };
      if (outcomes.some((outcome) => outcome !== 'released'))
        return { ok: false, reason: 'unavailable' };
      return { ok: true, folder: matches[0]?.project.contentDir ?? null };
    },

    async recover(): Promise<void> {
      const unfinished = deps.journal
        .list()
        .filter(
          (entry) =>
            entry.state !== 'converted' && !isRunning(attempts.get(entry.attemptId) ?? null),
        );
      const pending: Promise<Recovery>[] = [];
      const recoverEntry = async (entry: ConversionJournalEntry) => {
        const resumed = await resumeMove(entry).catch((err: unknown) => {
          logResumeDeclined(entry.attemptId, 'unexpected', err);
          return false;
        });
        if (!resumed) pending.push(retryMove(entry));
      };
      const uploads: string[] = [];
      const other: ConversionJournalEntry[] = [];
      for (const entry of unfinished) {
        if (
          entry.state === 'converting' &&
          entry.resume &&
          entry.move?.upload === 'uploading' &&
          entry.move.local === 'held'
        )
          uploads.push(entry.attemptId);
        else other.push(entry);
      }
      const resumeUploads = async () => {
        if (uploads.length === 0 || moveBusy()) return;
        recoveringUploads = true;
        try {
          for (const attemptId of uploads) {
            let entry: ConversionJournalEntry | undefined;
            try {
              entry = deps.journal.get(attemptId);
            } catch (err) {
              logResumeDeclined(attemptId, 'journal-unreadable', err);
              continue;
            }
            if (!entry || entry.state === 'converted') continue;
            await recoverEntry(entry);
          }
        } finally {
          recoveringUploads = false;
        }
      };
      await Promise.all([resumeUploads(), ...other.map(recoverEntry)]);
      await Promise.all(pending);
    },

    movingLocalBrain(brainId: DeviceBrainId): boolean {
      return [...attempts.values()].some(
        (attempt) => attempt.brainId === brainId && isRunning(attempt),
      );
    },

    windowClosed(webContentsId: number): void {
      for (const attempt of attempts.values()) {
        if (attempt.windowId !== webContentsId) continue;
        attempt.localWindow = 'closed';
        if (!isRunning(attempt)) {
          forgetAttempt(attempt);
          void settleHandoff(attempt);
        }
      }
    },

    dispose(): void {
      disposed = true;
      for (const attempt of attempts.values()) {
        attempt.abort.abort();
        takeLockedFolderHost(attempt)?.dispose();
      }
    },
  };
}
