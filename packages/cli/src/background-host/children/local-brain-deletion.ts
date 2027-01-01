import { lstat } from 'node:fs/promises';
import type {
  BrainDeletedEvent,
  BrainDeleteRefusal,
  BrainDeletion,
  CheckBrainDeletionRequest,
  DeletedBrainFolder,
  TrashItemRefusalReason,
  UnavailableBrainDeleteRefusalReason,
  WaitingPagesOutcome,
} from '@inkeep/openknowledge-core/local-brain-deletion';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  CheckLocalBrainDeletionReply,
  DeleteUnavailableLocalBrainReply,
  DeleteUnavailableLocalBrainRequest,
} from '@inkeep/openknowledge-core/server';
import type { BrainLockHold } from '@inkeep/openknowledge-daemon';
import {
  aliasBase,
  type BrainConversion,
  type BrainDirectoryComparison,
  detachedBrainIds,
  type FolderRealPath,
  isConversionOf,
  type LocalBrainRemoval,
  type RetainedBrainState,
  recordedBrainConversion,
  removeLocalBrain,
} from '@inkeep/openknowledge-local-brain';
import { type RemovedSettingsSections, tracedRm } from '@inkeep/openknowledge-server';
import {
  BRAIN_CHECK_BOUND_MS,
  BRAIN_INTEGRITY_CHECK_BOUND_MS,
  type BrainChecks,
  type ChecksUnderHold,
} from '../../brain-checks/ask.ts';
import { GIT_OPERATION_IN_PROGRESS } from '../../brain-checks/git-operation.ts';
import type { FolderCheckAnswer } from '../../brain-checks/questions.ts';
import { classifyCheckedBrain } from '../endpoint/listed-brains.ts';
import type {
  BrainHoldOff,
  BrainServerTargetSpec,
  BrainSupervisor,
  SupervisorOptions,
} from './supervisor.ts';

interface DeletionLog {
  directoryIdentity?: BrainDirectoryComparison;
  folder?: string;
  savedPages?: number;
}

export type LocalBrainDeletionEvent = Readonly<Record<string, string | number | null>>;

interface RemovalOptions {
  readonly stateRoot: string;
  readonly holdOff: BrainSupervisor['holdOff'];
  readonly deleted: (event: BrainDeletedEvent) => void;
  readonly holdChecksDuring: BrainChecks['holdChecksDuring'];
  readonly forgetSettings: (brainId: DeviceBrainId) => Promise<RemovedSettingsSections>;
  readonly saveWaitingPages: BrainChecks['saveWaitingPages'];
  readonly listChanged: () => void;
  readonly logger: {
    info(fields: LocalBrainDeletionEvent, message: string): void;
    warn(fields: LocalBrainDeletionEvent, message: string): void;
  };
}

interface Inspection {
  readonly inspect: BrainChecks['inspect'];
  readonly inUse: BrainSupervisor['inUse'];
}

export interface LocalBrainDeletionOptions extends RemovalOptions, Inspection {
  readonly stopAndHold: BrainSupervisor['stopAndHold'];
  readonly lookup: BrainChecks['lookup'];
  readonly place: BrainChecks['place'];
  readonly checkFolder: BrainChecks['folder'];
  readonly gitOperationInProgress: SupervisorOptions['gitOperationInProgress'];
}

export type BrainFolderTrashAnswer =
  | { readonly kind: 'moved' }
  | {
      readonly kind: 'refused';
      readonly trash: TrashItemRefusalReason;
      readonly detail: string | null;
    }
  | { readonly kind: 'unavailable' };

export type BrainFolderTrash = (
  folder: string,
  identity: { readonly device: string; readonly inode: string; readonly birth: string | null },
) => Promise<BrainFolderTrashAnswer>;

type FolderChoice =
  | { readonly kind: 'keep' }
  | { readonly kind: 'trash'; readonly move: BrainFolderTrash };

type FolderMode =
  | FolderChoice
  | { readonly kind: 'missing-only'; readonly admit: (folder: string) => boolean };

export interface LocalBrainDeletion {
  finishInterruptedDeletes(realPath: BrainChecks['realPath']): Promise<void>;
  deleteOpenBrain(
    brainId: DeviceBrainId,
    folder: FolderChoice,
    requestId?: string,
  ): Promise<BrainDeletion>;
  deleteIfFolderMissing(
    brainId: DeviceBrainId,
    admit: (folder: string) => boolean,
  ): Promise<BrainDeletion>;
  checkBrainDeletion(request: CheckBrainDeletionRequest): Promise<CheckLocalBrainDeletionReply>;
  deleteUnavailableBrain(
    request: DeleteUnavailableLocalBrainRequest,
  ): Promise<DeleteUnavailableLocalBrainReply>;
}

type WaitingPagesStep =
  | { readonly kind: 'done'; readonly pages: WaitingPagesOutcome }
  | { readonly kind: 'not-saved'; readonly message: string };

interface Refused {
  readonly kind: 'refused';
  readonly refusal: BrainDeleteRefusal;
}

type FolderPlan =
  | { readonly kind: 'kept'; readonly path: string | null }
  | { readonly kind: 'gone'; readonly path: string }
  | {
      readonly kind: 'to-trash';
      readonly path: string;
      readonly move: () => Promise<BrainFolderTrashAnswer>;
    };

type FolderStep = { readonly kind: 'done'; readonly folder: DeletedBrainFolder | 'kept' } | Refused;

export const TRASH_UNAVAILABLE: BrainDeleteRefusal = {
  reason: 'trash-unavailable',
  message:
    'OpenKnowledge cannot move folders to the Trash on this computer from here, so nothing was deleted. To delete the brain and keep its folder, delete it without moveFolderToTrash, then remove the folder yourself.',
};

async function keptFolder(path: string | null): Promise<DeletedBrainFolder> {
  if (path === null) return null;
  try {
    const stat = await lstat(path);
    return { path, outcome: stat.isDirectory() ? 'kept' : 'unconfirmed' };
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return { path, outcome: missing ? 'already_gone' : 'unconfirmed' };
  }
}

const refusedWith = (refusal: BrainDeleteRefusal): BrainDeletion => ({ kind: 'refused', refusal });

const notSaved = (detail: string): WaitingPagesStep => ({
  kind: 'not-saved',
  message: `The brain was not deleted because changes that its folder may be missing could not be saved first (${detail}).`,
});

const FOLDER_UNANSWERED = {
  reason: 'folder-not-confirmed',
  finding: 'unanswered',
  message: 'The check of the brain’s folder did not answer.',
} satisfies BrainDeleteRefusal;

const GIT_OPERATION = {
  reason: 'not-stopped',
  cause: 'git-operation',
  message: GIT_OPERATION_IN_PROGRESS,
} satisfies BrainDeleteRefusal;

const NOT_ON_THIS_COMPUTER = {
  reason: 'not-on-this-computer',
  message: 'No brain with this id is on this computer.',
} satisfies BrainDeleteRefusal;

const CLOUD_MOVE_INCOMPLETE = {
  reason: 'cloud-move-incomplete',
  message:
    'The move to Cloud did not finish. Reconnect the original folder and reopen OpenKnowledge to recover the move. Nothing was deleted.',
} satisfies BrainDeleteRefusal;

function conversionRefusal(conversion: BrainConversion) {
  return conversion.state === 'converted' ? NOT_ON_THIS_COMPUTER : CLOUD_MOVE_INCOMPLETE;
}

const bound = () => AbortSignal.timeout(BRAIN_CHECK_BOUND_MS);

function folderPath(answer: Awaited<ReturnType<BrainChecks['realPath']>>): FolderRealPath {
  if (answer.kind !== 'answered') return { kind: 'unanswered' };
  return answer.value.path === null
    ? { kind: 'unresolved' }
    : { kind: 'resolved', path: answer.value.path };
}

function createRemoval(options: RemovalOptions) {
  const { logger, stateRoot } = options;

  const withReservation = async <T extends BrainDeletion | DeleteUnavailableLocalBrainReply>(
    brainId: DeviceBrainId,
    event: LocalBrainDeletionEvent,
    busy: T,
    work: (reservation: BrainHoldOff, log: DeletionLog) => Promise<T>,
  ): Promise<T> => {
    const reservation = options.holdOff(brainId);
    const log: DeletionLog = {};
    let answer: T | undefined;
    try {
      answer = reservation ? await work(reservation, log) : busy;
      return answer;
    } finally {
      reservation?.release();
      const result = answer?.kind ?? 'error';
      logger.info(
        {
          ...event,
          brainId,
          ...log,
          result,
          ...(answer?.kind === 'refused'
            ? 'refusal' in answer
              ? { reason: answer.refusal.reason, detail: answer.refusal.message }
              : { reason: answer.reason }
            : {}),
          ...(answer?.kind === 'deleted' && 'folder' in answer
            ? { outcome: answer.folder?.outcome ?? null }
            : {}),
        },
        `a delete of a brain on this computer ended: ${result}`,
      );
    }
  };

  const withLifecycle = async <T>(
    brainId: DeviceBrainId,
    busy: T,
    work: (take: () => BrainLockHold) => Promise<T>,
  ): Promise<T> => {
    const { FolderLock } = await import('@inkeep/openknowledge-daemon');
    const target = { projectId: brainId, stateDir: stateRoot };
    const lifecycle = FolderLock.holdBrainLifecycle(target);
    if ('heldBy' in lifecycle) return busy;
    try {
      return await work(() => FolderLock.holdBrain(target));
    } finally {
      lifecycle.release();
    }
  };

  const checkConversion = (brainId: DeviceBrainId) => {
    const conversion = recordedBrainConversion(stateRoot, brainId);
    if (conversion === 'unreadable')
      return {
        reason: 'cloud-move-status-unknown',
        message:
          'OpenKnowledge could not verify whether this brain moved to Cloud. Check the move in OpenKnowledge before deleting it. Nothing was deleted.',
      } satisfies BrainDeleteRefusal;
    return conversion && conversionRefusal(conversion);
  };

  const reportLeft = (brainId: DeviceBrainId, retained: readonly RetainedBrainState[]) => {
    for (const left of retained) {
      if (left.kind === 'preserved') continue;
      logger.warn(
        {
          event: 'local-brain.delete.left',
          brainId,
          piece: left.piece,
          reason: left.reason,
          path: left.path ?? null,
          ...('message' in left ? { detail: left.message } : {}),
        },
        'a deleted brain left something this computer kept for it',
      );
    }
  };

  const forgetSettings = async (brainId: DeviceBrainId) => {
    try {
      const forgotten = await options.forgetSettings(brainId);
      if (forgotten.kind === 'unreadable')
        logger.warn(
          {
            event: 'local-brain.delete.settings-left',
            brainId,
            outcome: 'unreadable',
            code: forgotten.code ?? null,
            detail: forgotten.unreadable.message,
          },
          'a deleted brain’s settings on this computer were left in the settings file',
        );
    } catch (error) {
      logger.warn(
        {
          event: 'local-brain.delete.settings-left',
          brainId,
          outcome: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        },
        'a deleted brain’s settings on this computer could not be removed',
      );
    }
  };

  const settleRemoval = async (
    brainId: DeviceBrainId,
    requestId: string | undefined,
    removal: LocalBrainRemoval,
  ): Promise<LocalBrainRemoval> => {
    switch (removal.kind) {
      case 'absent':
        reportLeft(brainId, removal.retained ?? []);
        break;
      case 'failed':
        options.listChanged();
        break;
      case 'removed':
        options.deleted({ kind: 'brain-deleted', brainId, ...(requestId ? { requestId } : {}) });
        options.listChanged();
        reportLeft(brainId, removal.retained);
        await forgetSettings(brainId);
        break;
    }
    return removal;
  };

  const keepWaitingPages = async (
    brainId: DeviceBrainId,
    log: DeletionLog,
  ): Promise<WaitingPagesStep> => {
    const asked = await options.saveWaitingPages(brainId, () =>
      AbortSignal.timeout(BRAIN_INTEGRITY_CHECK_BOUND_MS),
    );
    if (asked.kind !== 'answered') return notSaved('that did not finish');
    if (asked.value.kind === 'not-saved') return notSaved(asked.value.detail);
    const { saved, unread } = asked.value;
    if (unread !== null)
      logger.warn(
        { event: 'local-brain.delete.pages-unread', brainId, detail: unread },
        'some pages of a brain being deleted could not be read, so nobody knows whether its folder has them',
      );
    log.savedPages = saved?.pages ?? 0;
    return {
      kind: 'done',
      pages: {
        ...(saved === null ? {} : { savedPages: { folder: saved.folder, count: saved.pages } }),
        ...(unread === null ? {} : { uncheckedPages: true }),
      },
    };
  };

  const takeBackCopies = async (brainId: DeviceBrainId, { savedPages }: WaitingPagesOutcome) => {
    if (savedPages === undefined) return;
    try {
      await tracedRm(savedPages.folder, { recursive: true, force: true });
    } catch (error) {
      logger.warn(
        { event: 'local-brain.delete.copies-left', brainId, detail: String(error) },
        'the copies made for a delete that was then refused could not be removed',
      );
    }
  };

  const finishInterruptedDeletes: LocalBrainDeletion['finishInterruptedDeletes'] = async (
    realPath,
  ) => {
    for (const brainId of await detachedBrainIds(stateRoot)) {
      await withLifecycle<void>(brainId, undefined, async (take) => {
        const hold = take();
        if ('heldBy' in hold) return;
        try {
          const result = await removeLocalBrain({
            projectId: brainId,
            stateRoot,
            detachedOnly: true,
            realFolder: async (folder) => folderPath(await realPath(folder, bound)),
          });
          if (result.kind === 'failed') throw result.error;
          reportLeft(brainId, result.retained ?? []);
          if (result.kind !== 'removed') return;
          await forgetSettings(brainId);
          logger.info(
            { event: 'local-brain.delete.finished', brainId },
            'finished an interrupted local brain delete',
          );
        } finally {
          hold.release();
        }
      }).catch((error) =>
        logger.warn(
          { event: 'local-brain.delete.left', brainId, detail: String(error) },
          'could not finish an interrupted local brain delete',
        ),
      );
    }
  };

  const remove = (brainId: DeviceBrainId, held: ChecksUnderHold) =>
    removeLocalBrain({
      projectId: brainId,
      stateRoot,
      realFolder: async (folder) => folderPath(await held.realPath(folder, bound)),
    });

  const commitRemoval = async (brainId: DeviceBrainId, requestId?: string) =>
    settleRemoval(
      brainId,
      requestId,
      await options.holdChecksDuring((held) => remove(brainId, held)),
    );

  const commitRemovalIfConfirmed = async (
    brainId: DeviceBrainId,
    requestId: string | undefined,
    confirm: (held: ChecksUnderHold) => Promise<UnavailableBrainDeleteRefusalReason | null>,
  ): Promise<
    | LocalBrainRemoval
    | { readonly kind: 'unconfirmed'; readonly reason: UnavailableBrainDeleteRefusalReason }
  > => {
    const outcome = await options.holdChecksDuring(async (held) => {
      const refused = await confirm(held);
      return refused === null
        ? remove(brainId, held)
        : ({ kind: 'unconfirmed', reason: refused } as const);
    });
    return outcome.kind === 'unconfirmed' ? outcome : settleRemoval(brainId, requestId, outcome);
  };

  return {
    withReservation,
    withLifecycle,
    finishInterruptedDeletes,
    checkConversion,
    keepWaitingPages,
    takeBackCopies,
    commitRemoval,
    commitRemovalIfConfirmed,
  };
}

function createDeletionCheck({
  inspect,
  inUse,
}: Inspection): LocalBrainDeletion['checkBrainDeletion'] {
  return async ({ brainId, hintCause }) => {
    if (inUse(brainId)) return { kind: 'in-use' };
    const fresh = hintCause === 'damaged' ? 'integrity' : 'quick';
    const result = await inspect(brainId, fresh, () =>
      AbortSignal.timeout(
        fresh === 'integrity' ? BRAIN_INTEGRITY_CHECK_BOUND_MS : BRAIN_CHECK_BOUND_MS,
      ),
    );
    if (inUse(brainId)) return { kind: 'in-use' };
    const unavailable = {
      kind: 'unavailable',
      message: 'The status of this brain could not be confirmed.',
    } as const;
    if (result.kind !== 'answered') return unavailable;
    const { checked } = result.value;
    if (checked === null) return { kind: 'absent' };
    const brain = classifyCheckedBrain(checked);
    if (!brain || brain.id !== brainId) return unavailable;
    if (brain.availability.kind === 'available') return { kind: 'recovered' };
    const cause =
      brain.availability.kind === 'unavailable'
        ? brain.availability.reason
        : brain.availability.kind === 'setup_incomplete' &&
            hintCause === 'setup-incomplete' &&
            checked.firstImport === 'not-running'
          ? hintCause
          : undefined;
    if (cause === undefined) return unavailable;
    const name = brain.name.trim() ? brain.name : brainId;
    return {
      kind: 'eligible',
      brainId,
      cause,
      name,
      confirmationValue: name,
      lastKnownFolder: brain.folder,
    };
  };
}

type UnavailableCheck =
  | { readonly kind: 'refused'; readonly reason: UnavailableBrainDeleteRefusalReason }
  | { readonly kind: 'eligible' };

function createUnavailableDeletion(
  {
    withReservation,
    withLifecycle,
    checkConversion,
    keepWaitingPages,
    takeBackCopies,
    commitRemovalIfConfirmed,
  }: ReturnType<typeof createRemoval>,
  checkBrainDeletion: LocalBrainDeletion['checkBrainDeletion'],
  inUse: Inspection['inUse'],
  logger: RemovalOptions['logger'],
): LocalBrainDeletion['deleteUnavailableBrain'] {
  const refuse = (
    reason: UnavailableBrainDeleteRefusalReason,
  ): DeleteUnavailableLocalBrainReply => ({ kind: 'refused', reason });
  return ({ brainId, expectedCause, requestId }) => {
    const check = async (
      review: LocalBrainDeletion['checkBrainDeletion'],
    ): Promise<UnavailableCheck> => {
      const refused = (reason: UnavailableBrainDeleteRefusalReason) =>
        ({ kind: 'refused', reason }) as const;
      const conversion = checkConversion(brainId);
      if (conversion) return refused(conversion.reason);
      const reviewed = await review({ brainId, hintCause: expectedCause });
      switch (reviewed.kind) {
        case 'in-use':
          return refused('in-use');
        case 'absent':
          return refused('not-on-this-computer');
        case 'unavailable':
          return refused('unanswered');
        case 'recovered':
          return refused('stale-target');
        case 'eligible':
          return reviewed.cause === expectedCause ? { kind: 'eligible' } : refused('stale-target');
      }
    };
    const busy = refuse('busy');
    const confirmedAfterDrain = expectedCause !== 'damaged';
    return withReservation(
      brainId,
      { event: 'local-brain.delete-unavailable', expectedCause },
      busy,
      async (_reservation, log) => {
        if (inUse(brainId)) return refuse('in-use');
        return withLifecycle<DeleteUnavailableLocalBrainReply>(brainId, busy, async (take) => {
          const before = await check(checkBrainDeletion);
          if (before.kind === 'refused') return refuse(before.reason);
          const hold = take();
          if ('heldBy' in hold) return refuse('in-use');
          try {
            const underHold = await check(checkBrainDeletion);
            if (underHold.kind === 'refused') return refuse(underHold.reason);
            const waiting: WaitingPagesStep =
              expectedCause === 'setup-incomplete'
                ? { kind: 'done', pages: {} }
                : await keepWaitingPages(brainId, log);
            if (waiting.kind === 'not-saved') {
              logger.warn(
                {
                  event: 'local-brain.delete-unavailable.failed',
                  brainId,
                  detail: waiting.message,
                },
                'an unavailable brain on this computer was not deleted because its waiting pages could not be saved',
              );
              return refuse('not-deleted');
            }
            const { pages } = waiting;
            const removal = await commitRemovalIfConfirmed(brainId, requestId, async (held) => {
              if (!confirmedAfterDrain) return null;
              const confirmed = await check(createDeletionCheck({ inspect: held.inspect, inUse }));
              return confirmed.kind === 'refused' ? confirmed.reason : null;
            });
            switch (removal.kind) {
              case 'unconfirmed':
                await takeBackCopies(brainId, pages);
                return refuse(removal.reason);
              case 'absent':
                return refuse('not-on-this-computer');
              case 'failed':
                await takeBackCopies(brainId, pages);
                logger.warn(
                  {
                    event: 'local-brain.delete-unavailable.failed',
                    brainId,
                    piece: removal.piece,
                    detail:
                      removal.error instanceof Error
                        ? removal.error.message
                        : String(removal.error),
                  },
                  'a delete of an unavailable brain on this computer could not remove a piece of it',
                );
                return refuse('not-deleted');
              case 'removed':
                return { kind: 'deleted', ...pages };
            }
          } finally {
            hold.release();
          }
        });
      },
    );
  };
}

export function createLocalBrainDeletion({
  inspect,
  inUse,
  lookup,
  place,
  checkFolder,
  gitOperationInProgress,
  stopAndHold,
  ...removalOptions
}: LocalBrainDeletionOptions): LocalBrainDeletion {
  const removal = createRemoval(removalOptions);
  const checkBrainDeletion = createDeletionCheck({ inspect, inUse });

  const serverOf = async (
    brainId: DeviceBrainId,
  ): Promise<BrainServerTargetSpec | 'absent' | undefined> => {
    const found = await lookup(brainId, bound);
    if (found.kind !== 'answered') return undefined;
    const recorded = found.value;
    switch (recorded.kind) {
      case 'absent':
      case 'converted':
        return 'absent';
      case 'legacy-database-only':
      case 'unbound':
      case 'unreadable':
        return undefined;
      case 'imported': {
        const placed = await place(recorded.contentRoot, bound);
        if (
          placed.kind !== 'answered' ||
          placed.value.kind !== 'found' ||
          placed.value.brainId !== brainId
        )
          return undefined;
        return {
          kind: 'folder',
          brainRoot: placed.value.projectRoot,
          lockDir: placed.value.lockDir,
          alias: recorded.alias ?? aliasBase(placed.value.projectRoot),
          brainId,
        };
      }
    }
  };

  const folderNotConfirmed = (
    finding: Extract<BrainDeleteRefusal, { reason: 'folder-not-confirmed' }>['finding'],
    message: string,
  ): Refused => ({
    kind: 'refused',
    refusal: { reason: 'folder-not-confirmed', finding, message },
  });

  const changedFolder = (path: string) =>
    folderNotConfirmed('changed', `Something other than this brain’s folder is at ${path}.`);

  const missingFolder = (
    folder: FolderCheckAnswer,
    admit: (folder: string) => boolean,
    log: DeletionLog,
  ): FolderPlan | Refused => {
    if (folder.kind === 'no-folder')
      return folderNotConfirmed('no-folder', 'This computer’s record names no folder.');
    log.folder = folder.contentRoot;
    switch (folder.kind) {
      case 'missing':
        return admit(folder.contentRoot)
          ? { kind: 'gone', path: folder.contentRoot }
          : folderNotConfirmed(
              'cannot-tell',
              `${folder.contentRoot} is missing but not in a temporary folder that is there now.`,
            );
      case 'changed':
        return changedFolder(folder.contentRoot);
      case 'unreadable':
        return folderNotConfirmed(
          'unreadable',
          `${folder.contentRoot} could not be read: ${folder.detail}`,
        );
      case 'present':
        return folderNotConfirmed('cannot-tell', `${folder.contentRoot} is there.`);
    }
  };

  const planFolder = async (
    brainId: DeviceBrainId,
    mode: FolderMode,
    log: DeletionLog,
  ): Promise<FolderPlan | Refused> => {
    const checked = await checkFolder(brainId, bound);
    if (checked.kind !== 'answered') return { kind: 'refused', refusal: FOLDER_UNANSWERED };
    const folder = checked.value;
    if (
      folder.kind !== 'no-folder' &&
      folder.conversion &&
      isConversionOf(folder.conversion, brainId)
    )
      return { kind: 'refused', refusal: conversionRefusal(folder.conversion) };
    if (folder.kind === 'present' || folder.kind === 'unreadable') {
      const gitOperation = await gitOperationInProgress(folder.contentRoot);
      if (gitOperation === undefined) return { kind: 'refused', refusal: FOLDER_UNANSWERED };
      if (gitOperation) return { kind: 'refused', refusal: GIT_OPERATION };
    }
    if (mode.kind === 'keep')
      return { kind: 'kept', path: folder.kind === 'no-folder' ? null : folder.contentRoot };
    if (mode.kind === 'missing-only') return missingFolder(folder, mode.admit, log);
    switch (folder.kind) {
      case 'missing':
        return { kind: 'gone', path: folder.contentRoot };
      case 'no-folder':
        return folderNotConfirmed('no-folder', 'This computer’s record names no folder to move.');
      case 'changed':
        return changedFolder(folder.contentRoot);
      case 'unreadable':
        return folderNotConfirmed(
          'unreadable',
          `${folder.contentRoot} could not be read: ${folder.detail}`,
        );
      case 'present':
        log.directoryIdentity = folder.directoryIdentity;
        if (folder.directoryIdentity === 'different') return changedFolder(folder.contentRoot);
        if (folder.directoryIdentity !== 'full-match')
          return folderNotConfirmed(
            'cannot-tell',
            `The folder at ${folder.contentRoot} could not be confirmed as this brain’s folder.`,
          );
        return {
          kind: 'to-trash',
          path: folder.contentRoot,
          move: () => mode.move(folder.contentRoot, folder.identity),
        };
    }
  };

  const settleFolder = async (plan: FolderPlan): Promise<FolderStep> => {
    if (plan.kind === 'kept') return { kind: 'done', folder: 'kept' };
    if (plan.kind === 'gone')
      return { kind: 'done', folder: { path: plan.path, outcome: 'already_gone' } };
    const moved = await plan.move();
    switch (moved.kind) {
      case 'moved':
        return { kind: 'done', folder: { path: plan.path, outcome: 'moved_to_trash' } };
      case 'unavailable':
        return { kind: 'refused', refusal: TRASH_UNAVAILABLE };
      case 'refused':
        return {
          kind: 'refused',
          refusal: {
            reason: 'trash-refused',
            trash: moved.trash,
            detail: moved.detail,
            message: moved.detail
              ? `Could not confirm moving ${plan.path} to the Trash (${moved.trash}): ${moved.detail}`
              : `${plan.path} was not moved to the Trash (${moved.trash}).`,
          },
        };
    }
  };

  const removeWithFolder = async (
    brainId: DeviceBrainId,
    plan: FolderPlan,
    log: DeletionLog,
    requestId?: string,
  ): Promise<BrainDeletion> => {
    const waiting = await removal.keepWaitingPages(brainId, log);
    if (waiting.kind === 'not-saved')
      return refusedWith({ reason: 'edits-not-saved', message: waiting.message });
    const settled = await settleFolder(plan);
    if (settled.kind === 'refused') {
      await removal.takeBackCopies(brainId, waiting.pages);
      return refusedWith(settled.refusal);
    }
    const result = await removal.commitRemoval(brainId, requestId);
    if (result.kind === 'absent') return refusedWith(NOT_ON_THIS_COMPUTER);
    const folder = settled.folder === 'kept' ? await keptFolder(result.folder) : settled.folder;
    if (result.kind === 'removed') return { kind: 'deleted', folder, ...waiting.pages };
    await removal.takeBackCopies(brainId, waiting.pages);
    const detail = result.error instanceof Error ? result.error.message : String(result.error);
    const movedNotice =
      folder?.outcome === 'moved_to_trash' ? ` ${folder.path} was moved to the Trash.` : '';
    return refusedWith({
      reason: 'not-deleted',
      folder,
      message: `The brain was not deleted because its ${result.piece} could not be removed (${detail}).${movedNotice}`,
    });
  };

  const stopAndRemove = (brainId: DeviceBrainId, mode: FolderMode, requestId?: string) =>
    removal.withReservation(
      brainId,
      mode.kind === 'missing-only'
        ? { event: 'local-brain.prune' }
        : { event: 'local-brain.delete', moveFolderToTrash: String(mode.kind === 'trash') },
      refusedWith({ reason: 'busy', message: 'A delete of this brain is already running.' }),
      async (reservation, log) => {
        const server = await serverOf(brainId);
        if (server === 'absent') return refusedWith(NOT_ON_THIS_COMPUTER);
        if (server !== undefined) reservation.includeFolder(server.lockDir);
        return removal.withLifecycle(
          brainId,
          refusedWith({
            reason: 'busy',
            message: 'This brain is already being moved to the Cloud or deleted.',
          }),
          async (take) => {
            const conversion = removal.checkConversion(brainId);
            if (conversion) return refusedWith(conversion);
            if (mode.kind === 'missing-only') {
              const before = await planFolder(brainId, mode, log);
              if (before.kind === 'refused') return refusedWith(before.refusal);
            }
            const hold = await stopAndHold(brainId, server, take);
            if (hold.kind === 'folder-unanswered') return refusedWith(FOLDER_UNANSWERED);
            if (hold.kind === 'not-stopped')
              return refusedWith({
                reason: 'not-stopped',
                cause: hold.cause,
                message: hold.message,
              });
            try {
              const plan = await planFolder(brainId, mode, log);
              if (plan.kind === 'refused') return refusedWith(plan.refusal);
              return await removeWithFolder(brainId, plan, log, requestId);
            } finally {
              hold.release();
            }
          },
        );
      },
    );

  return {
    finishInterruptedDeletes: removal.finishInterruptedDeletes,
    checkBrainDeletion,
    deleteUnavailableBrain: createUnavailableDeletion(
      removal,
      checkBrainDeletion,
      inUse,
      removalOptions.logger,
    ),
    deleteOpenBrain: stopAndRemove,
    deleteIfFolderMissing: (brainId, admit) =>
      stopAndRemove(brainId, { kind: 'missing-only', admit }),
  };
}
