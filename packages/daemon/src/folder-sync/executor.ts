import {
  earlierSpelledFolderSyncOperation,
  earlierSpelledFolderSyncOperationKind,
  FOLDER_SYNC_LIMITS,
  type FolderSyncBatch,
  type FolderSyncOperation,
  type FolderSyncOperationKind,
  type FolderSyncReceipt,
  folderSyncManifestHash,
  folderSyncOperationHash,
  folderSyncSummaryDigest,
  folderSyncTerminalSummary,
} from '@inkeep/openknowledge-core/public-api';
import { crossAll, isSafetyRefusal, type SafetyPermit } from '../binding-safety/safety-model.ts';
import { messageOf } from '../error-message.ts';
import { FolderSyncNotReadyError, requestNeverSent } from '../failure-classes.ts';
import { countInterruptedBatch, countOperationRefusal } from '../folder-sync-telemetry.ts';
import { outsideFolderTurn } from '../folder-work-queue.ts';
import type { DaemonLogger } from '../logger.ts';
import { DaemonAuthenticationError } from '../transport.ts';
import { AdmissionCheck } from './admission-check.ts';
import {
  type FolderSyncApi,
  type FolderSyncBatchHeader,
  type FolderSyncFailure,
  type FolderSyncGroupedExecution,
  type FolderSyncGroupedOperation,
  type FolderSyncGroupedResult,
  type FolderSyncOperationContent,
  failureOf,
} from './api.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';
import type {
  BatchOrigin,
  FolderSyncJournal,
  JournalBatch,
  JournalOperation,
  LocalPhase,
  RemoteOutcome,
} from './journal.ts';

const REGISTRATION_ATTEMPTS = 3;
const SEAL_ATTEMPTS = 3;
const UNAVAILABLE_ATTEMPTS = 3;
const NO_ANSWER_RETRY_DELAYS_MS = [500, 1_500, 4_000] as const;
const RETRY_AFTER_CEILING_MS = 60_000;
const GROUP_REQUEST_MARGIN_BYTES = 8 * 1024;
const GROUPED_KINDS: ReadonlySet<string> = new Set<FolderSyncOperationKind>(['document_create']);

type GroupLimits = Pick<FolderSyncGroupedExecution, 'maxOperations' | 'maxRequestBytes'>;

function leadingGroupSize(
  envelopeBytes: number,
  itemBytes: readonly number[],
  limits: GroupLimits,
): number {
  const most = Math.min(limits.maxOperations, FOLDER_SYNC_LIMITS.groupedOperations);
  const budget = limits.maxRequestBytes - GROUP_REQUEST_MARGIN_BYTES;
  let bytes = envelopeBytes;
  let count = 0;
  for (const item of itemBytes) {
    if (count === most || bytes + item + (count === 0 ? 0 : 1) > budget) break;
    bytes += item + (count === 0 ? 0 : 1);
    count += 1;
  }
  return count;
}

export interface PlannedOperation {
  readonly operation: FolderSyncOperation;
  readonly sourcePath: string | null;
}

export interface BatchPlan {
  readonly origin: BatchOrigin;
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly operations: readonly PlannedOperation[];
}

export type StopCause =
  | {
      readonly kind: 'refused';
      readonly operationId: string;
      readonly reason: string;
    }
  | { readonly kind: 'unknown'; readonly operationId: string; readonly requiresUpgrade?: true }
  | {
      readonly kind: 'failed';
      readonly operationId: string;
      readonly message: string;
      readonly failure?: FolderSyncFailure;
    }
  | {
      readonly kind: 'held';
      readonly operationId: string;
      readonly message: string;
      readonly error: Error;
    }
  | { readonly kind: 'local-changed'; readonly operationId: string; readonly path: string }
  | {
      readonly kind: 'not-supported';
      readonly operationId: string;
      readonly operations: readonly FolderSyncOperationKind[];
    }
  | { readonly kind: 'client-outdated'; readonly operationId: string };

export class FolderSyncContentStop extends Error {
  readonly stop:
    | Omit<Extract<StopCause, { kind: 'not-supported' }>, 'operationId'>
    | Omit<Extract<StopCause, { kind: 'client-outdated' }>, 'operationId'>
    | Omit<Extract<StopCause, { kind: 'failed' }>, 'operationId'>;

  constructor(stop: FolderSyncContentStop['stop']) {
    super(
      stop.kind === 'failed' ? stop.message : `the cloud cannot stage this content (${stop.kind})`,
    );
    this.name = 'FolderSyncContentStop';
    this.stop = stop;
  }
}

export class FolderSyncManifestTooLargeError extends Error {
  readonly operationCount: number;
  readonly manifestBytes: number;

  constructor(operationCount: number, manifestBytes: number) {
    super(
      `the reviewed changes are too large for the cloud to apply as one batch (${operationCount} operations, ${manifestBytes} bytes; at most ${FOLDER_SYNC_LIMITS.stagedOperationsPerBatch} operations and ${FOLDER_SYNC_LIMITS.stagedManifestBytes} bytes)`,
    );
    this.name = 'FolderSyncManifestTooLargeError';
    this.operationCount = operationCount;
    this.manifestBytes = manifestBytes;
  }
}

const utf8 = new TextEncoder();

export function storedSpellingManifestBytes(operations: readonly FolderSyncOperation[]): number {
  const size = FOLDER_SYNC_LIMITS.operationsPerBatch;
  let bytes = 0;
  for (let start = 0; start < operations.length; start += size)
    bytes += utf8.encode(
      JSON.stringify(operations.slice(start, start + size).map(earlierSpelledFolderSyncOperation)),
    ).byteLength;
  return bytes;
}

export function assertManifestFits(operations: readonly FolderSyncOperation[]): void {
  if (operations.length <= FOLDER_SYNC_LIMITS.operationsPerBatch) return;
  const bytes = storedSpellingManifestBytes(operations);
  if (
    operations.length > FOLDER_SYNC_LIMITS.stagedOperationsPerBatch ||
    bytes > FOLDER_SYNC_LIMITS.stagedManifestBytes
  )
    throw new FolderSyncManifestTooLargeError(operations.length, bytes);
}

class RegistrationManifestMismatch extends Error {}

export type RegistrationResult =
  | { readonly kind: 'registered'; readonly batch: JournalBatch }
  | { readonly kind: 'refused'; readonly batch: JournalBatch; readonly failure: FolderSyncFailure }
  | { readonly kind: 'unknown'; readonly batch: JournalBatch }
  | {
      readonly kind: 'blocked';
      readonly batch: JournalBatch;
      readonly reason: 'malformed' | 'manifest-mismatch' | 'batch-status';
    };

function hasUnknownResult(batch: FolderSyncBatch): boolean {
  return (
    batch.kind === 'unknown' ||
    (batch.kind === 'detailed' && batch.operations.some((op) => op.kind === 'unknown'))
  );
}

export type ExecutionResult =
  | { readonly kind: 'completed'; readonly batch: JournalBatch }
  | {
      readonly kind: 'stopped';
      readonly batch: JournalBatch;
      readonly cause: StopCause;
      readonly sealed: boolean;
    };

export type ContentResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'content'; readonly content: FolderSyncOperationContent }
  | { readonly kind: 'changed'; readonly path: string };

export type Readmission =
  | { readonly kind: 'admitted' }
  | Extract<ContentResult, { readonly kind: 'changed' }>;

interface ReadyOperation {
  readonly kind: 'ready';
  readonly content: Exclude<ContentResult, { kind: 'changed' }>;
  readonly permit: SafetyPermit;
  readonly admission: AdmissionCheck;
}

type PreparedOperation = StopCause | ReadyOperation;

interface GroupItem {
  readonly operation: JournalOperation;
  readonly ready: ReadyOperation;
  readonly wire: FolderSyncGroupedOperation | null;
  readonly bytes: number;
  mayHaveApplied: boolean;
}

interface Stopped {
  readonly operation: JournalOperation;
  readonly cause: StopCause;
}

interface GroupRefusal {
  readonly item: GroupItem;
  readonly error: unknown;
}

type GroupEnd =
  | { readonly kind: 'sent'; readonly unsent: readonly GroupItem[] }
  | { readonly kind: 'withdrawn'; readonly unsent: readonly GroupItem[] }
  | { readonly kind: 'stopped'; readonly stopped: Stopped }
  | {
      readonly kind: 'refused-at-dispatch';
      readonly refusal: GroupRefusal;
      readonly unsent: readonly GroupItem[];
    };

const utf8Bytes = (value: unknown) => utf8.encode(JSON.stringify(value)).byteLength;

function groupedResults(
  items: readonly GroupItem[],
  results: readonly FolderSyncGroupedResult[],
): readonly FolderSyncGroupedResult[] | null {
  const aligned =
    results.length === items.length &&
    results.every(
      (result, index) =>
        ('operationId' in result ? result.operationId : result.raw.operationId) ===
        items[index]?.operation.operationId,
    ) &&
    results[0]?.kind !== 'not_attempted';
  return aligned ? results : null;
}

export interface OperationHooks {
  readonly prepareTogether?: boolean;
  readonly renamedFrom?: string;
  reached?(operation: JournalOperation): void;
  settled?(operation: JournalOperation, receipt: FolderSyncReceipt): Promise<void>;
  admit(operation: JournalOperation): SafetyPermit;
  readmit?(
    operation: JournalOperation,
    permit: SafetyPermit,
    signal: AbortSignal,
  ): Promise<Readmission>;
  assertAdmitted?(operation: JournalOperation, permit: SafetyPermit): void;
  dispatched?(operation: JournalOperation, batchKey: string): void;
  content(
    operation: JournalOperation,
    batch: JournalBatch,
    permit: SafetyPermit,
    signal: AbortSignal,
  ): Promise<ContentResult>;
  applied?(
    operation: JournalOperation,
    receipt: FolderSyncReceipt,
    batchKey: string,
  ): Promise<LocalPhase>;
}

export type RecoveryResult = 'resolved' | 'unresolved' | 'revoked';

export interface FolderSyncExecutorDeps {
  readonly api: FolderSyncApi;
  readonly assertAdmitted?: (
    operation: JournalOperation,
    permit: SafetyPermit,
    renamedFrom?: string,
  ) => void;
  readonly journal: FolderSyncJournal;
  readonly logger: DaemonLogger;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly stopping?: AbortSignal;
  readonly retryAfter?: (ms: number) => void;
  readonly changed?: () => void;
  readonly onWriteEditAccess?: (batchKey: string, requiresEditAccess: boolean) => void;
  readonly registrationPending?: () => void;
  readonly registrationBlocked?: (
    reason: 'malformed' | 'manifest-mismatch' | 'batch-status',
  ) => void;
  readonly batchStatusUnknown?: (batchKey: string) => void;
  readonly groupingWithdrawn?: () => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function retryAfterOf(failure: FolderSyncFailure | null): number | null {
  if (failure?.kind !== 'unavailable' && failure?.kind !== 'refused') return null;
  return failure.retryAfterMs;
}

function inPlaceRetryAfterMs(failure: FolderSyncFailure | null): number | null {
  const retryAfterMs = retryAfterOf(failure);
  return retryAfterMs !== null && retryAfterMs <= RETRY_AFTER_CEILING_MS ? retryAfterMs : null;
}

function resendDelayMs(failure: FolderSyncFailure | null, attempt: number): number | null {
  if (failure?.kind === 'unreachable' && !failure.answered)
    return NO_ANSWER_RETRY_DELAYS_MS[attempt] ?? 4_000;
  return inPlaceRetryAfterMs(failure);
}

function settlesLater(failure: FolderSyncFailure | null): boolean {
  return (
    failure?.kind === 'unreachable' ||
    failure?.kind === 'unavailable' ||
    (failure?.kind === 'refused' && failure.retryAfterMs !== null)
  );
}

function failureStop(operationId: string, failure: FolderSyncFailure, error: unknown): StopCause {
  switch (failure.kind) {
    case 'unreachable':
    case 'malformed':
      return { kind: 'unknown', operationId };
    case 'not-supported':
      return { kind: 'not-supported', operationId, operations: failure.operations };
    case 'client-outdated':
      return { kind: 'client-outdated', operationId };
    case 'identity-refused':
      return { kind: 'refused', operationId, reason: failure.reason };
    default:
      return { kind: 'failed', operationId, message: messageOf(error), failure };
  }
}

function editAccessEvidence(failure: FolderSyncFailure): boolean | null {
  switch (failure.kind) {
    case 'forbidden':
      return failure.requiresEditAccess === true;
    case 'refused':
    case 'identity-refused':
    case 'missing':
    case 'not-supported':
    case 'client-outdated':
      return false;
    case 'route-missing':
    case 'unavailable':
    case 'unreachable':
    case 'malformed':
    case 'invalid':
      return null;
  }
}

export class FolderSyncExecutor {
  readonly #api: FolderSyncApi;
  readonly #assertAdmitted: FolderSyncExecutorDeps['assertAdmitted'];
  readonly #journal: FolderSyncJournal;
  readonly #log: DaemonLogger;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #stopping: AbortSignal | undefined;
  readonly #retryAfter: (ms: number) => void;
  readonly #changed: () => void;
  readonly #onWriteEditAccess: FolderSyncExecutorDeps['onWriteEditAccess'];
  readonly #registrationPending: () => void;
  readonly #registrationBlocked: (
    reason: 'malformed' | 'manifest-mismatch' | 'batch-status',
  ) => void;
  readonly #batchStatusUnknown: (batchKey: string) => void;
  readonly #groupingWithdrawn: () => void;
  readonly #unknownStatusLogged = new Set<string>();
  readonly #awaitingFirstAnswer = new Set<string>();
  readonly #refusedStillOpen = new Set<string>();

  constructor(deps: FolderSyncExecutorDeps) {
    this.#api = deps.api;
    this.#assertAdmitted = deps.assertAdmitted;
    this.#journal = deps.journal;
    this.#log = deps.logger;
    this.#sleep = deps.sleep ?? delay;
    this.#stopping = deps.stopping;
    this.#retryAfter = deps.retryAfter ?? (() => {});
    this.#changed = deps.changed ?? (() => {});
    this.#onWriteEditAccess = deps.onWriteEditAccess;
    this.#registrationPending = deps.registrationPending ?? (() => {});
    this.#registrationBlocked = deps.registrationBlocked ?? (() => {});
    this.#batchStatusUnknown = deps.batchStatusUnknown ?? (() => {});
    this.#groupingWithdrawn = deps.groupingWithdrawn ?? (() => {});
  }

  get journal(): FolderSyncJournal {
    return this.#journal;
  }

  get awaitingFirstAnswerCount(): number {
    return this.#awaitingFirstAnswer.size;
  }

  async #wait(ms: number): Promise<boolean> {
    const stopping = this.#stopping;
    if (stopping === undefined) {
      await this.#sleep(ms);
      return true;
    }
    if (stopping.aborted) return false;
    const stopped = Promise.withResolvers<boolean>();
    const onStop = () => stopped.resolve(false);
    stopping.addEventListener('abort', onStop, { once: true });
    try {
      return await Promise.race([this.#sleep(ms).then(() => true), stopped.promise]);
    } finally {
      stopping.removeEventListener('abort', onStop);
    }
  }

  async #resendAfter(
    delayMs: number | null,
    failure: FolderSyncFailure | null,
    attempt: number,
    attempts: number,
    { beforeSend = false }: { readonly beforeSend?: boolean } = {},
  ): Promise<boolean> {
    const waits = delayMs !== null && attempt + 1 < attempts;
    const answeredAt = Date.now();
    if (waits && (await outsideFolderTurn(() => this.#wait(delayMs)))) return true;
    const retryAfterMs = retryAfterOf(failure);
    if (retryAfterMs !== null) this.#retryAfter(retryAfterMs - (Date.now() - answeredAt));
    if (waits) throw new FolderSyncNotReadyError('stopping', { beforeSend });
    return false;
  }

  async register(
    plan: BatchPlan,
    identity: FolderSyncBindingIdentity,
  ): Promise<RegistrationResult> {
    const operations = plan.operations.map((planned) => planned.operation);
    assertManifestFits(operations);
    const hashes = await Promise.all(operations.map(folderSyncOperationHash));
    const manifestHash = await folderSyncManifestHash(operations);
    const batch = this.#journal.createBatch({
      origin: plan.origin,
      reviewId: plan.reviewId,
      reviewRevision: plan.reviewRevision,
      safetyGeneration: plan.safetyGeneration,
      policyVersion: plan.policyVersion,
      identity,
      manifestHash,
      operations: plan.operations.map((planned, index) => ({
        operation: planned.operation,
        operationHash: hashes[index] ?? '',
        sourcePath: planned.sourcePath,
      })),
    });
    this.#changed();
    return this.#registerJournaled(batch);
  }

  async run(
    batchKey: string,
    hooks: OperationHooks,
    grouping: FolderSyncGroupedExecution | null = null,
  ): Promise<ExecutionResult> {
    const batch = this.#read(batchKey);
    if (batch.batchId === null) throw new Error('a folder sync batch runs only after registration');
    const pending = batch.operations.filter((operation) => operation.remote === 'unsent');
    const stopped =
      grouping === null || hooks.prepareTogether || hooks.readmit !== undefined
        ? await this.#runEach(batch, pending, hooks)
        : await this.#runGrouped(batch, pending, hooks, grouping);
    if (stopped === null) {
      await this.#settleCompleted(batchKey);
      return { kind: 'completed', batch: this.#read(batchKey) };
    }
    const { operation, cause: stop } = stopped;
    const current = this.#read(batchKey);
    this.#log.warn(
      {
        batchKey,
        origin: current.origin,
        operationId: operation.operationId,
        operation: earlierSpelledFolderSyncOperationKind(operation.kind),
        cause: stop.kind,
        path:
          'path' in operation.operation ? operation.operation.path : operation.operation.fromPath,
        ...('message' in stop ? { message: stop.message } : {}),
        ...('reason' in stop ? { reason: stop.reason } : {}),
        ...('error' in stop ? { err: stop.error } : {}),
      },
      'a folder sync operation stopped the batch',
    );
    if (!current.interrupted) countInterruptedBatch(current.origin, stop.kind);
    const sealed =
      stop.kind === 'unknown' && stop.requiresUpgrade ? false : await this.interrupt(batchKey);
    return { kind: 'stopped', batch: this.#read(batchKey), cause: stop, sealed };
  }

  async #runEach(
    batch: JournalBatch,
    pending: readonly JournalOperation[],
    hooks: OperationHooks,
  ): Promise<Stopped | null> {
    const controller = new AbortController();
    const preparations = hooks.prepareTogether
      ? pending.map((operation) => this.#prepare(batch, operation, hooks, controller.signal))
      : [];
    const drained = Promise.allSettled(preparations);
    try {
      for (const [index, operation] of pending.entries()) {
        const prepared = await (preparations[index] ??
          this.#prepare(batch, operation, hooks, controller.signal));
        const stop =
          prepared.kind === 'ready'
            ? await this.#publish(batch, operation, hooks, prepared, controller.signal)
            : prepared;
        if (stop !== null) return { operation, cause: stop };
      }
      return null;
    } finally {
      controller.abort();
      await drained;
    }
  }

  async #runGrouped(
    batch: JournalBatch,
    pending: readonly JournalOperation[],
    hooks: OperationHooks,
    grouping: FolderSyncGroupedExecution,
  ): Promise<Stopped | null> {
    const controller = new AbortController();
    const groupable = new Set<string>(
      grouping.operations.filter((kind) => GROUPED_KINDS.has(kind)),
    );
    const envelopeBytes = utf8Bytes({
      incarnationId: batch.identity.incarnationId,
      operations: [],
    });
    const most = Math.min(grouping.maxOperations, FOLDER_SYNC_LIMITS.groupedOperations);
    const queue: GroupItem[] = [];
    let limits: FolderSyncGroupedExecution | null = grouping;
    let next = 0;
    let preparing: Stopped | null = null;
    let blocked: GroupRefusal | null = null;
    const leading = () =>
      limits === null
        ? 0
        : leadingGroupSize(
            envelopeBytes,
            queue.map(({ bytes }) => bytes),
            limits,
          );
    const alone = async (
      operation: JournalOperation,
      ready: PreparedOperation,
      mayHaveApplied = false,
    ) => {
      hooks.reached?.(operation);
      const stop =
        ready.kind === 'ready'
          ? await this.#publish(batch, operation, hooks, ready, controller.signal, mayHaveApplied)
          : ready;
      return stop === null ? null : { operation, cause: stop };
    };
    try {
      for (;;) {
        while (limits !== null && blocked === null && preparing === null) {
          const operation = pending[next];
          if (operation === undefined || !groupable.has(operation.kind)) break;
          if (queue.length >= most || leading() < queue.length) break;
          next += 1;
          const ready = await this.#prepare(batch, operation, hooks, controller.signal);
          if (ready.kind !== 'ready') {
            preparing = { operation, cause: ready };
            break;
          }
          const wire =
            ready.content.kind === 'content' && ready.content.content.kind === 'document'
              ? {
                  operationId: operation.operationId,
                  operationHash: operation.operationHash,
                  content: ready.content.content,
                }
              : null;
          queue.push({
            operation,
            ready,
            wire,
            bytes: wire === null ? Number.POSITIVE_INFINITY : utf8Bytes(wire),
            mayHaveApplied: false,
          });
        }
        const head = queue[0];
        if (head === undefined) {
          if (preparing !== null) {
            hooks.reached?.(preparing.operation);
            return preparing;
          }
          const operation = pending[next];
          if (operation === undefined) return null;
          next += 1;
          const stopped = await alone(
            operation,
            await this.#prepare(batch, operation, hooks, controller.signal),
          );
          if (stopped !== null) return stopped;
          continue;
        }
        if (blocked?.item === head) {
          hooks.reached?.(head.operation);
          return { operation: head.operation, cause: this.#refusalStop(blocked) };
        }
        const before = blocked === null ? queue.length : queue.indexOf(blocked.item);
        const size = Math.min(leading(), before);
        if (size < 2) {
          queue.shift();
          const stopped = await alone(head.operation, head.ready, head.mayHaveApplied);
          if (stopped !== null) return stopped;
          continue;
        }
        const end = await this.#sendGroup(batch, queue.splice(0, size), hooks);
        if (end.kind === 'stopped') return end.stopped;
        queue.unshift(...end.unsent);
        switch (end.kind) {
          case 'sent':
            continue;
          case 'withdrawn':
            limits = null;
            continue;
          case 'refused-at-dispatch':
            blocked = end.refusal;
            continue;
        }
      }
    } finally {
      controller.abort();
    }
  }

  #refusalStop({ item, error }: GroupRefusal): StopCause {
    item.ready.admission.throwIfFailed();
    if (isSafetyRefusal(error))
      return {
        kind: 'held',
        operationId: item.operation.operationId,
        message: error.message,
        error,
      };
    throw error;
  }

  #firstRefusal(items: readonly GroupItem[]): GroupRefusal | null {
    for (const item of items) {
      try {
        item.ready.permit.cross(() => item.ready.admission.assert());
      } catch (error) {
        return { item, error };
      }
    }
    return null;
  }

  #groupAwaitsFirstAnswer(items: readonly GroupItem[]): void {
    for (const { operation, mayHaveApplied } of items)
      if (!mayHaveApplied) this.#awaitingFirstAnswer.add(operation.operationId);
  }

  #groupRequestEnded(items: readonly GroupItem[]): void {
    for (const { operation } of items) this.#awaitingFirstAnswer.delete(operation.operationId);
  }

  #markUnsent(batch: JournalBatch, items: readonly GroupItem[]): void {
    for (const item of items)
      if (!item.mayHaveApplied) this.#journal.markUnsent(batch.batchKey, item.operation.position);
    this.#changed();
  }

  async #sendGroup(
    batch: JournalBatch,
    chunk: readonly GroupItem[],
    hooks: OperationHooks,
  ): Promise<GroupEnd> {
    const batchId = batch.batchId ?? '';
    let items = chunk;
    for (let attempt = 0; ; attempt += 1) {
      const [head] = items;
      if (head === undefined) return { kind: 'sent', unsent: [] };
      hooks.reached?.(head.operation);
      const stopped = (cause: StopCause): GroupEnd => ({
        kind: 'stopped',
        stopped: { operation: head.operation, cause },
      });
      const refused = this.#firstRefusal(items);
      if (refused !== null) return { kind: 'refused-at-dispatch', refusal: refused, unsent: items };
      const dispatch: { refusal: GroupRefusal | null } = { refusal: null };
      let results: readonly FolderSyncGroupedResult[];
      try {
        results = await crossAll(
          items.map(({ ready }) => ready.permit),
          () => {
            this.#journal.markAllSent(
              batch.batchKey,
              items.map(({ operation }) => operation.position),
            );
            this.#groupAwaitsFirstAnswer(items);
            this.#changed();
            return this.#api.executeGroup(
              batch.identity,
              batchId,
              items.flatMap(({ wire }) => (wire === null ? [] : [wire])),
              () => {
                dispatch.refusal = this.#firstRefusal(items);
                if (dispatch.refusal !== null) throw dispatch.refusal.error;
              },
              hooks.dispatched === undefined
                ? undefined
                : () => {
                    for (const { operation } of items)
                      hooks.dispatched?.(operation, batch.batchKey);
                  },
            );
          },
        );
      } catch (error) {
        this.#groupRequestEnded(items);
        if (dispatch.refusal !== null) {
          this.#markUnsent(batch, items);
          return { kind: 'refused-at-dispatch', refusal: dispatch.refusal, unsent: items };
        }
        const failure = failureOf(error);
        const withdrawn =
          failure?.kind === 'route-missing' ||
          ((failure?.kind === 'refused' || failure?.kind === 'malformed') &&
            failure.status === 413);
        const processed = !(
          withdrawn ||
          isSafetyRefusal(error) ||
          requestNeverSent(error) ||
          (failure?.kind === 'unavailable' && failure.cause === 'rate-limited')
        );
        for (const item of items) item.mayHaveApplied ||= processed;
        this.#markUnsent(batch, items);
        const { operationId } = head.operation;
        if (isSafetyRefusal(error))
          return stopped({ kind: 'held', operationId, message: error.message, error });
        if (error instanceof DaemonAuthenticationError)
          return stopped({ kind: 'failed', operationId, message: error.message });
        this.#observeWriteFailure(batch.batchKey, failure);
        if (failure === null) return stopped({ kind: 'unknown', operationId });
        if (withdrawn) {
          this.#log.warn(
            { batchKey: batch.batchKey, failure: failure.kind, operations: items.length },
            'the cloud did not take a group of new pages in one request; they and the rest of this session go one at a time',
          );
          this.#groupingWithdrawn();
          return { kind: 'withdrawn', unsent: items };
        }
        if (
          await this.#resendAfter(
            inPlaceRetryAfterMs(failure),
            failure,
            attempt,
            UNAVAILABLE_ATTEMPTS,
          )
        )
          continue;
        return stopped(failureStop(operationId, failure, error));
      }
      this.#groupRequestEnded(items);
      this.#onWriteEditAccess?.(batch.batchKey, false);
      const answered = groupedResults(items, results);
      if (answered === null) {
        for (const item of items) item.mayHaveApplied = true;
        this.#log.error(
          { batchKey: batch.batchKey, operations: items.length, results: results.length },
          'the cloud answered a group of folder sync operations with results that do not match it',
        );
        return stopped({ kind: 'unknown', operationId: head.operation.operationId });
      }
      await this.#recordGroup(batch, items, answered, hooks);
      const first = answered.findIndex(({ kind }) => kind !== 'applied');
      const result = answered[first];
      const item = items[first];
      if (result === undefined || item === undefined) return { kind: 'sent', unsent: [] };
      const notAttempted = items.filter((_, index) => answered[index]?.kind === 'not_attempted');
      const { operationId } = item.operation;
      hooks.reached?.(item.operation);
      const at = (cause: StopCause): GroupEnd => ({
        kind: 'stopped',
        stopped: { operation: item.operation, cause },
      });
      switch (result.kind) {
        case 'refused':
          return at({ kind: 'refused', operationId, reason: result.reason });
        case 'not_attempted':
          return { kind: 'sent', unsent: notAttempted };
        case 'unsettled': {
          const failure: FolderSyncFailure = {
            kind: 'unavailable',
            cause: null,
            retryAfterMs:
              result.retryAfterSeconds === null ? null : result.retryAfterSeconds * 1000,
          };
          if (first > 0) attempt = 0;
          items = [item, ...notAttempted];
          if (
            await this.#resendAfter(
              inPlaceRetryAfterMs(failure),
              failure,
              attempt,
              UNAVAILABLE_ATTEMPTS,
            )
          )
            continue;
          return at({
            kind: 'failed',
            operationId,
            message: 'the cloud did not finish the operation',
          });
        }
        default:
          this.#batchStatusUnknown(batch.batchKey);
          return at({ kind: 'unknown', operationId, requiresUpgrade: true });
      }
    }
  }

  async #recordGroup(
    batch: JournalBatch,
    items: readonly GroupItem[],
    results: readonly FolderSyncGroupedResult[],
    hooks: OperationHooks,
  ): Promise<void> {
    for (const [index, result] of results.entries()) {
      const item = items[index];
      if (item === undefined) continue;
      const { position, kind } = item.operation;
      switch (result.kind) {
        case 'applied':
          this.#journal.recordOutcome(batch.batchKey, position, {
            state: 'applied',
            receipt: result.receipt,
          });
          break;
        case 'refused':
          this.#journal.recordOutcome(batch.batchKey, position, {
            state: 'refused',
            reason: result.reason,
          });
          countOperationRefusal(result.reason, kind, batch.origin);
          break;
        case 'not_attempted':
          if (!item.mayHaveApplied) this.#journal.markUnsent(batch.batchKey, position);
          break;
        default:
          item.mayHaveApplied = true;
      }
    }
    this.#changed();
    for (const [index, result] of results.entries()) {
      const item = items[index];
      if (item === undefined || result.kind !== 'applied') continue;
      const phase =
        (await hooks.applied?.(item.operation, result.receipt, batch.batchKey)) ?? 'not-required';
      this.#journal.markLocalPhase(batch.batchKey, item.operation.position, phase);
      if (hooks.settled) await hooks.settled(item.operation, result.receipt);
    }
  }

  async interrupt(batchKey: string): Promise<boolean> {
    return (await this.#interrupt(batchKey)) === 'terminal';
  }

  async #interrupt(batchKey: string) {
    this.#journal.markInterrupted(batchKey);
    this.#changed();
    return this.#seal(batchKey);
  }

  async acknowledge(batchKey: string): Promise<boolean> {
    const batch = this.#read(batchKey);
    if (batch.state === 'acknowledged') return true;
    if (batch.state !== 'terminal' || batch.batchId === null || batch.summaryDigest === null)
      return false;
    if (
      batch.operations.some(
        (op) => op.remote === 'sent' || (op.remote === 'applied' && op.localPhase === 'pending'),
      )
    )
      return false;
    if (!(await this.#cleanupUploads(batch))) return false;
    try {
      const acknowledged = await this.#api.acknowledgeBatch(
        batch.identity,
        batch.batchId,
        batch.manifestHash,
        batch.summaryDigest,
      );
      if (hasUnknownResult(acknowledged)) {
        this.#batchStatusUnknown(batchKey);
        return false;
      }
    } catch (error) {
      if (error instanceof DaemonAuthenticationError) throw error;
      this.#log.warn(
        { batchKey, err: error instanceof Error ? error : new Error(String(error)) },
        'the folder sync batch acknowledgment did not go through; it is retried later',
      );
      return false;
    }
    this.#journal.markAcknowledged(batchKey);
    this.#changed();
    return true;
  }

  async #cleanupUploads(batch: JournalBatch): Promise<boolean> {
    for (const operation of batch.operations) {
      if (operation.uploadId === null || operation.remote === 'applied') continue;
      if (operation.remote === 'sent') return false;
      try {
        if (await this.#api.discardUpload(operation.uploadId)) continue;
      } catch (error) {
        if (error instanceof DaemonAuthenticationError) throw error;
        this.#log.warn({ err: error }, 'discarding an unpublished folder sync upload failed');
      }
      return false;
    }
    return true;
  }

  async recoverRevoked(batch: JournalBatch): Promise<RecoveryResult> {
    this.#journal.markInterrupted(batch.batchKey);
    if (batch.state === 'intent') {
      this.#journal.markAcknowledged(batch.batchKey);
      this.#changed();
      return 'resolved';
    }
    if (batch.state === 'open' && !(await this.#recoverTerminal(batch))) return 'unresolved';
    return this.#finishRecovery(batch.batchKey);
  }

  async #intentBinding(batch: JournalBatch): Promise<'active' | 'unknown' | 'revoked'> {
    const stored = this.#journal.readBinding();
    if (
      stored?.identity?.bindingId !== batch.identity.bindingId ||
      stored.identity.incarnationId !== batch.identity.incarnationId
    )
      return 'revoked';
    try {
      const current = await this.#api.registerBinding(stored.clientBindingId);
      if (current.status === 'revoked') return 'revoked';
      if (current.status !== 'active') return 'unknown';
      return current.id === batch.identity.bindingId &&
        current.incarnationId === batch.identity.incarnationId
        ? 'active'
        : 'revoked';
    } catch (error) {
      const failure = failureOf(error);
      if (failure?.kind === 'refused' && failure.reason === 'binding_revoked') return 'revoked';
      const retryAfterMs = retryAfterOf(failure ?? null);
      if (retryAfterMs !== null) this.#retryAfter(retryAfterMs);
      throw error;
    }
  }

  async recover(batchKey: string, applied?: OperationHooks['applied']): Promise<RecoveryResult> {
    let batch = this.#read(batchKey);
    if (batch.state === 'acknowledged') return 'resolved';
    if (batch.state === 'intent') {
      const status = await this.#intentBinding(batch);
      if (status === 'unknown') return 'unresolved';
      if (status === 'revoked') {
        await this.recoverRevoked(batch);
        return 'revoked';
      }
      const registered = await this.#registerJournaled(batch, { recovering: true });
      if (
        registered.kind === 'refused' &&
        registered.failure.kind === 'refused' &&
        registered.failure.reason === 'binding_revoked'
      )
        return 'revoked';
      if (registered.kind === 'refused')
        return registered.batch.state === 'acknowledged' ? 'resolved' : 'unresolved';
      if (registered.kind === 'unknown' || registered.kind === 'blocked') return 'unresolved';
      batch = this.#read(batchKey);
    }
    if (batch.state === 'open') {
      if (!batch.interrupted) countInterruptedBatch(batch.origin, 'recovery');
      const result = await this.#interrupt(batchKey);
      if (result === 'open' || (result === 'forbidden' && !(await this.#recoverTerminal(batch))))
        return 'unresolved';
    }
    return this.#finishRecovery(batchKey, applied);
  }

  async #finishRecovery(
    batchKey: string,
    applied?: OperationHooks['applied'],
  ): Promise<RecoveryResult> {
    const batch = this.#read(batchKey);
    for (const operation of batch.operations) {
      if (operation.remote !== 'applied' || operation.localPhase !== 'pending') continue;
      const receipt = operation.receipt;
      const phase =
        receipt === null || applied === undefined
          ? 'retained'
          : await applied(operation, receipt, batchKey);
      this.#journal.markLocalPhase(batchKey, operation.position, phase);
    }
    return (await this.acknowledge(batchKey)) ? 'resolved' : 'unresolved';
  }

  async adoptServerBatch(batchKey: string, server: FolderSyncBatch): Promise<boolean> {
    return (await this.#recordServerBatch(batchKey, server)) === 'terminal';
  }

  async recheckForRecovery(batch: JournalBatch): Promise<boolean> {
    if (batch.batchId === null) return batch.state === 'intent';
    const status = await this.#recordServerBatch(
      batch.batchKey,
      await this.#api.getBatch(batch.identity, batch.batchId),
    );
    return status === 'terminal' || (batch.state === 'open' && status === 'open');
  }

  async #registerJournaled(
    batch: JournalBatch,
    { recovering = false }: { readonly recovering?: boolean } = {},
  ): Promise<RegistrationResult> {
    const header: FolderSyncBatchHeader = {
      reviewId: batch.reviewId,
      reviewRevision: batch.reviewRevision,
      safetyGeneration: batch.safetyGeneration,
      policyVersion: batch.policyVersion,
      idempotencyKey: batch.idempotencyKey,
    };
    const operations = batch.operations.map((op) => op.operation);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const server =
          operations.length <= FOLDER_SYNC_LIMITS.operationsPerBatch
            ? await this.#api.registerBatch(batch.identity, header, operations)
            : await this.#registerStaged(batch, header, operations);
        if (server.kind === 'unknown') {
          this.#registrationBlocked('batch-status');
          return { kind: 'blocked', batch, reason: 'batch-status' };
        }
        if (server.manifestHash !== batch.manifestHash)
          throw new RegistrationManifestMismatch(
            'the cloud registered a different folder sync manifest',
          );
        this.#journal.markRegistered(batch.batchKey, server.id, server.sequence);
        this.#changed();
        if (
          (server.status !== 'open' || hasUnknownResult(server)) &&
          (await this.#recordServerBatch(batch.batchKey, server)) !== 'terminal'
        ) {
          this.#log.error(
            { batchKey: batch.batchKey, status: server.status },
            'the cloud registered the folder sync batch without reporting it executable; folder sync stays paused',
          );
          return { kind: 'blocked', batch: this.#read(batch.batchKey), reason: 'batch-status' };
        }
        return { kind: 'registered', batch: this.#read(batch.batchKey) };
      } catch (error) {
        if (error instanceof DaemonAuthenticationError) throw error;
        const failure = failureOf(error);
        if (
          await this.#resendAfter(
            resendDelayMs(failure, attempt),
            failure,
            attempt,
            REGISTRATION_ATTEMPTS,
            { beforeSend: true },
          )
        )
          continue;
        if (error instanceof RegistrationManifestMismatch || failure?.kind === 'malformed') {
          const reason =
            error instanceof RegistrationManifestMismatch ? 'manifest-mismatch' : 'malformed';
          this.#log.error(
            { batchKey: batch.batchKey, reason, err: error },
            'the cloud registration reply is incompatible; folder sync stays paused',
          );
          this.#registrationBlocked(reason);
          return { kind: 'blocked', batch: this.#read(batch.batchKey), reason };
        }
        if (failure === null || settlesLater(failure)) {
          this.#log.warn(
            {
              batchKey: batch.batchKey,
              err: error instanceof Error ? error : new Error(String(error)),
            },
            'the folder sync batch registration has no answer yet; it is retried with the same key',
          );
          this.#registrationPending();
          return { kind: 'unknown', batch: this.#read(batch.batchKey) };
        }
        if (failure.kind === 'client-outdated') {
          this.#log.warn(
            { batchKey: batch.batchKey },
            'the cloud requires a newer folder sync client; the batch waits for an update',
          );
          return { kind: 'refused', batch: this.#read(batch.batchKey), failure };
        }
        const maybeOpen =
          this.#refusedStillOpen.has(batch.batchKey) ||
          (recovering && failure.kind === 'forbidden');
        this.#log.warn(
          { batchKey: batch.batchKey, failure: failure.kind },
          maybeOpen
            ? 'the cloud refused the folder sync batch and may still hold it open; recovery closes it'
            : 'the cloud refused the folder sync batch; nothing was registered',
        );
        if (maybeOpen) {
          this.#registrationPending();
          return { kind: 'refused', batch: this.#read(batch.batchKey), failure };
        }
        this.#journal.markInterrupted(batch.batchKey);
        this.#journal.markAcknowledged(batch.batchKey);
        this.#changed();
        return { kind: 'refused', batch: this.#read(batch.batchKey), failure };
      }
    }
  }

  async #registerStaged(
    batch: JournalBatch,
    header: FolderSyncBatchHeader,
    operations: readonly FolderSyncOperation[],
  ): Promise<FolderSyncBatch> {
    const staged = await this.#api.stageBatch(
      batch.identity,
      header,
      batch.manifestHash,
      operations.length,
    );
    if (staged.kind !== 'staging') return staged;
    if (this.#refusedStillOpen.has(batch.batchKey))
      return this.#api.sealBatch(batch.identity, staged.id, batch.manifestHash);
    const size = FOLDER_SYNC_LIMITS.operationsPerBatch;
    try {
      for (let page = staged.pagesReceived; page * size < operations.length; page += 1) {
        const received = await this.#api.putPage(
          batch.identity,
          staged.id,
          page,
          operations.slice(page * size, (page + 1) * size),
        );
        if (hasUnknownResult(received)) return received;
      }
      return await this.#api.finalizeBatch(batch.identity, staged.id, batch.manifestHash);
    } catch (error) {
      const failure = failureOf(error);
      if (failure !== null && failure.kind !== 'malformed' && !settlesLater(failure))
        await this.#releaseStaged(batch, staged.id);
      throw error;
    }
  }

  async #releaseStaged(batch: JournalBatch, batchId: string): Promise<void> {
    try {
      await this.#api.sealBatch(batch.identity, batchId, batch.manifestHash);
    } catch (error) {
      if (error instanceof DaemonAuthenticationError) throw error;
      const retryAfterMs = retryAfterOf(failureOf(error));
      if (retryAfterMs !== null) this.#retryAfter(retryAfterMs);
      this.#refusedStillOpen.add(batch.batchKey);
    }
  }

  async #prepare(
    batch: JournalBatch,
    operation: JournalOperation,
    hooks: OperationHooks,
    signal: AbortSignal,
  ): Promise<PreparedOperation> {
    const { operationId } = operation;
    let permit: SafetyPermit;
    try {
      permit = hooks.admit(operation);
    } catch (error) {
      if (isSafetyRefusal(error))
        return { kind: 'held', operationId, message: error.message, error };
      throw error;
    }
    const admission = new AdmissionCheck(() => {
      hooks.assertAdmitted?.(operation, permit);
      this.#assertAdmitted?.(operation, permit, hooks.renamedFrom);
    });
    let content: ContentResult;
    try {
      content = await hooks.content(
        operation,
        batch,
        {
          effect: permit.effect,
          scope: permit.scope,
          generation: permit.generation,
          recheck: () => permit.recheck(),
          settlingRefusal: () => permit.settlingRefusal(),
          readmit: (waiting) => permit.readmit(waiting),
          cross: (effect) =>
            permit.cross(() => {
              admission.assert();
              return effect();
            }),
        },
        signal,
      );
    } catch (error) {
      admission.throwIfFailed();
      if (error instanceof DaemonAuthenticationError) throw error;
      if (isSafetyRefusal(error))
        return { kind: 'held', operationId, message: error.message, error };
      if (error instanceof FolderSyncContentStop) return { ...error.stop, operationId };
      return { kind: 'failed', operationId, message: messageOf(error) };
    }
    if (content.kind === 'changed')
      return { kind: 'local-changed', operationId, path: content.path };
    return { kind: 'ready', content, permit, admission };
  }

  #observeWriteFailure(batchKey: string, failure: FolderSyncFailure | null): void {
    const requiresEditAccess = failure === null ? null : editAccessEvidence(failure);
    if (requiresEditAccess !== null) this.#onWriteEditAccess?.(batchKey, requiresEditAccess);
  }

  async #readmit(
    operation: JournalOperation,
    hooks: OperationHooks,
    permit: SafetyPermit,
    signal: AbortSignal,
  ): Promise<StopCause | null> {
    if (hooks.readmit === undefined) return null;
    const { operationId } = operation;
    try {
      const readmitted = await hooks.readmit(operation, permit, signal);
      return readmitted.kind === 'changed'
        ? { kind: 'local-changed', operationId, path: readmitted.path }
        : null;
    } catch (error) {
      if (isSafetyRefusal(error))
        return { kind: 'held', operationId, message: error.message, error };
      throw error;
    }
  }

  async #publish(
    batch: JournalBatch,
    operation: JournalOperation,
    hooks: OperationHooks,
    { content, permit, admission }: Extract<PreparedOperation, { kind: 'ready' }>,
    signal: AbortSignal,
    appliedEarlier = false,
  ): Promise<StopCause | null> {
    const { operationId } = operation;
    const batchId = batch.batchId ?? '';
    let mayHaveApplied = appliedEarlier;
    for (let attempt = 0; ; attempt += 1) {
      const readmitted = await this.#readmit(operation, hooks, permit, signal);
      if (readmitted !== null) return readmitted;
      let result: Awaited<ReturnType<FolderSyncApi['execute']>>;
      try {
        result = await permit.cross(() => {
          admission.assert();
          this.#journal.markSent(batch.batchKey, operation.position);
          if (!mayHaveApplied) this.#awaitingFirstAnswer.add(operationId);
          this.#changed();
          return this.#api.execute(
            batch.identity,
            batchId,
            operationId,
            operation.operationHash,
            content.kind === 'content' ? content.content : undefined,
            () =>
              permit.cross(() => {
                admission.assert();
              }),
            hooks.dispatched === undefined
              ? undefined
              : () => hooks.dispatched?.(operation, batch.batchKey),
          );
        });
      } catch (error) {
        this.#awaitingFirstAnswer.delete(operationId);
        admission.throwIfFailed();
        const failure = failureOf(error);
        mayHaveApplied ||= !(
          isSafetyRefusal(error) ||
          requestNeverSent(error) ||
          (failure?.kind === 'unavailable' && failure.cause === 'rate-limited')
        );
        if (!mayHaveApplied) this.#journal.markUnsent(batch.batchKey, operation.position);
        this.#changed();
        if (isSafetyRefusal(error))
          return { kind: 'held', operationId, message: error.message, error };
        if (error instanceof DaemonAuthenticationError)
          return { kind: 'failed', operationId, message: error.message };
        this.#observeWriteFailure(batch.batchKey, failure);
        if (failure === null) return { kind: 'unknown', operationId };
        if (
          await this.#resendAfter(
            inPlaceRetryAfterMs(failure),
            failure,
            attempt,
            UNAVAILABLE_ATTEMPTS,
          )
        )
          continue;
        return failureStop(operationId, failure, error);
      }
      this.#awaitingFirstAnswer.delete(operationId);
      this.#onWriteEditAccess?.(batch.batchKey, false);
      if (result.kind === 'unknown') {
        this.#batchStatusUnknown(batch.batchKey);
        return { kind: 'unknown', operationId, requiresUpgrade: true };
      }
      if (result.kind === 'refused') {
        this.#journal.recordOutcome(batch.batchKey, operation.position, {
          state: 'refused',
          reason: result.reason,
        });
        countOperationRefusal(result.reason, operation.kind, batch.origin);
        this.#changed();
        return { kind: 'refused', operationId, reason: result.reason };
      }
      this.#journal.recordOutcome(batch.batchKey, operation.position, {
        state: 'applied',
        receipt: result.receipt,
      });
      this.#changed();
      const phase =
        (await hooks.applied?.(operation, result.receipt, batch.batchKey)) ?? 'not-required';
      this.#journal.markLocalPhase(batch.batchKey, operation.position, phase);
      if (hooks.settled) await hooks.settled(operation, result.receipt);
      return null;
    }
  }

  async #settleCompleted(batchKey: string): Promise<void> {
    const batch = this.#read(batchKey);
    if (batch.batchId === null) return;
    for (let attempt = 0; attempt < SEAL_ATTEMPTS; attempt += 1) {
      let received = false;
      try {
        const server = await this.#api.getBatch(batch.identity, batch.batchId);
        received = true;
        if ((await this.#recordServerBatch(batchKey, server)) !== 'open') return;
        break;
      } catch (error) {
        if (error instanceof DaemonAuthenticationError) throw error;
        const failure = failureOf(error);
        if (
          await this.#resendAfter(resendDelayMs(failure, attempt), failure, attempt, SEAL_ATTEMPTS)
        )
          continue;
        this.#log.warn(
          { batchKey, source: received ? 'journal' : 'cloud', err: error },
          received
            ? 'the completed batch reply could not be saved in the local journal'
            : 'the cloud did not confirm the completed folder sync batch',
        );
        break;
      }
    }
    await this.#seal(batchKey);
  }

  async #recoverTerminal(batch: JournalBatch): Promise<boolean> {
    if (batch.batchId === null) return false;
    let server: FolderSyncBatch;
    try {
      server = await this.#api.getBatch(batch.identity, batch.batchId);
    } catch (error) {
      if (error instanceof DaemonAuthenticationError) throw error;
      this.#log.warn(
        { batchKey: batch.batchKey, err: error },
        'the folder sync batch could not be read during recovery',
      );
      return false;
    }
    if (server.kind === 'unknown' || hasUnknownResult(server)) {
      this.#batchStatusUnknown(batch.batchKey);
      return false;
    }
    if (server.kind !== 'detailed' || server.status === 'open')
      return this.#notRecovered(batch, `cloud-${server.status}`);
    if (
      server.id !== batch.batchId ||
      server.bindingId !== batch.identity.bindingId ||
      server.incarnationId !== batch.identity.incarnationId ||
      server.manifestHash !== batch.manifestHash ||
      server.sequence !== batch.sequence
    )
      return this.#notRecovered(batch, 'identity-mismatch');
    if (server.status !== 'completed' && server.status !== 'sealed')
      return this.adoptServerBatch(batch.batchKey, server);
    const summary = folderSyncTerminalSummary(server);
    if (summary === undefined) return this.#notRecovered(batch, 'summary-missing');
    if (
      server.summaryDigest !== undefined &&
      server.summaryDigest !== (await folderSyncSummaryDigest(summary))
    )
      return this.#notRecovered(batch, 'digest-mismatch');
    const adopted = await this.adoptServerBatch(batch.batchKey, server);
    this.#log.info(
      { batchKey: batch.batchKey, adopted },
      'the folder sync batch result was read after the cloud refused to seal it',
    );
    return adopted;
  }

  #notRecovered(batch: JournalBatch, reason: string): false {
    this.#log.warn(
      { batchKey: batch.batchKey, reason },
      'the folder sync batch result read after a refused seal was not adopted; its outcomes stay unresolved',
    );
    return false;
  }

  async #seal(batchKey: string): Promise<'terminal' | 'open' | 'forbidden'> {
    const batch = this.#read(batchKey);
    if (batch.state === 'terminal' || batch.state === 'acknowledged') return 'terminal';
    if (batch.batchId === null) return 'open';
    for (let attempt = 0; attempt < SEAL_ATTEMPTS; attempt += 1) {
      let received = false;
      try {
        const server = await this.#api.sealBatch(batch.identity, batch.batchId, batch.manifestHash);
        received = true;
        this.#onWriteEditAccess?.(batchKey, false);
        return (await this.#recordServerBatch(batchKey, server)) === 'terminal'
          ? 'terminal'
          : 'open';
      } catch (error) {
        if (error instanceof DaemonAuthenticationError) throw error;
        const failure = failureOf(error);
        if (!received) this.#observeWriteFailure(batchKey, failure);
        const delayMs = resendDelayMs(failure, attempt);
        if (delayMs === null && !settlesLater(failure)) {
          this.#log.error(
            {
              batchKey,
              source: received ? 'journal' : 'cloud',
              failure: failure?.kind ?? 'unknown',
              err: error,
            },
            received
              ? 'the sealed batch reply could not be saved in the local journal; its outcomes stay unresolved'
              : 'the cloud refused to seal a folder sync batch; its outcomes stay unresolved',
          );
          return !received && failure?.kind === 'forbidden' ? 'forbidden' : 'open';
        }
        if (!(await this.#resendAfter(delayMs, failure, attempt, SEAL_ATTEMPTS))) return 'open';
      }
    }
    return 'open';
  }

  async #recordServerBatch(
    batchKey: string,
    server: FolderSyncBatch,
  ): Promise<'terminal' | 'open' | 'unknown'> {
    if (server.kind === 'unknown' || hasUnknownResult(server)) {
      this.#batchStatusUnknown(batchKey);
      return 'unknown';
    }
    if (server.kind === 'compacted') {
      const batch = this.#read(batchKey);
      if (batch.operations.some((op) => op.remote === 'sent')) {
        this.#log.error(
          { batchKey },
          'the cloud already compacted a folder sync batch whose outcomes this folder never recorded',
        );
        return 'open';
      }
      this.#journal.markTerminal(batchKey, server.summaryDigest);
      if (await this.#cleanupUploads(batch)) this.#journal.markAcknowledged(batchKey);
      this.#changed();
      return 'terminal';
    }
    if (server.kind === 'staging') return 'open';
    const batch = this.#read(batchKey);
    const byOperationId = new Map(batch.operations.map((op) => [op.operationId, op]));
    const recorded: Array<{ readonly position: number; readonly outcome: RemoteOutcome }> = [];
    const refusals: Array<{ readonly reason: string; readonly kind: JournalOperation['kind'] }> =
      [];
    for (const outcome of server.operations) {
      if (outcome.kind !== 'applied' && outcome.kind !== 'refused') continue;
      const operation = byOperationId.get(outcome.operationId);
      if (operation === undefined) continue;
      if (outcome.kind === 'applied') {
        recorded.push({
          position: operation.position,
          outcome: { state: 'applied', receipt: outcome.receipt },
        });
      } else {
        recorded.push({
          position: operation.position,
          outcome: { state: 'refused', reason: outcome.reason },
        });
        if (operation.remote === 'sent' && outcome.reason !== 'batch_sealed') {
          refusals.push({ reason: outcome.reason, kind: operation.kind });
        }
      }
    }
    if (recorded.length > 0) this.#journal.recordOutcomes(batchKey, recorded);
    for (const refusal of refusals)
      countOperationRefusal(refusal.reason, refusal.kind, batch.origin);
    this.#changed();
    if (server.status === 'open') return 'open';
    if (server.status !== 'sealed' && server.status !== 'completed') {
      if (!this.#unknownStatusLogged.has(batchKey)) {
        this.#unknownStatusLogged.add(batchKey);
        this.#log.error(
          { batchKey, batchId: server.id, status: server.status },
          'the cloud reported a folder sync batch status this version does not know; the batch stays open and unacknowledged until an update',
        );
      }
      this.#batchStatusUnknown(batchKey);
      return 'unknown';
    }
    const summary = folderSyncTerminalSummary(server);
    if (summary === undefined) return 'open';
    const digest = await folderSyncSummaryDigest(summary);
    if (server.summaryDigest !== undefined && server.summaryDigest !== digest)
      this.#log.error(
        { batchKey },
        'the folder sync terminal summary differs from the one the cloud recorded; it stays unacknowledged',
      );
    this.#journal.markTerminal(batchKey, digest);
    this.#changed();
    return 'terminal';
  }

  #read(batchKey: string): JournalBatch {
    const batch = this.#journal.readBatch(batchKey);
    if (batch === null) throw new Error('the folder sync batch record is missing');
    return batch;
  }
}
