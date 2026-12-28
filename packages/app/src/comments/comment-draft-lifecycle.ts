import { t } from '@lingui/core/macro';
import { getBrainScopeSignal, registerBrainScopeReset } from '@/lib/brain-scope';
import { holdDesktopClose } from '@/lib/desktop-close';
import { askToLeave, currentLeaveRequests, type LeaveRequest } from '@/lib/leave-requests';

type DraftFlush = () => Promise<void>;
const flushers = new Set<DraftFlush>();
let signingOut = false;
export function beginCommentDraftSignOut(): void {
  signingOut = true;
  holdDesktopClose('comments', false);
}

export function registerCommentDraftFlush(flush: DraftFlush): () => void {
  flushers.add(flush);
  holdDesktopClose('comments', hasCommentDraftFlushers());
  return () => {
    flushers.delete(flush);
    holdDesktopClose('comments', hasCommentDraftFlushers());
  };
}

export async function flushCommentDrafts(): Promise<void> {
  const results = await Promise.allSettled([...flushers].map((flush) => flush()));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

export function hasCommentDraftFlushers(): boolean {
  return !signingOut && flushers.size > 0;
}

type UnsavedCommentAnswer = 'stay' | 'try-again' | 'leave';

function assertNeverUnsavedCommentAnswer(answer: never): never {
  throw new Error(`Unhandled unsaved comment answer: ${JSON.stringify(answer)}`);
}

let unsavedCommentQuestion: LeaveRequest | undefined;
let nextUnloadAnswered = false;
registerBrainScopeReset(() => {
  unsavedCommentQuestion = undefined;
  nextUnloadAnswered = false;
});

function unsavedCommentQuestionWaiting(): boolean {
  return (
    unsavedCommentQuestion !== undefined && currentLeaveRequests().includes(unsavedCommentQuestion)
  );
}

function askAboutUnsavedComment(again: boolean): Promise<UnsavedCommentAnswer> {
  const { promise, resolve } = Promise.withResolvers<UnsavedCommentAnswer>();
  askToLeave({
    title: again
      ? t`Still couldn't save your unfinished comment`
      : t`Couldn't save your unfinished comment`,
    description: t`Your unfinished comment could not be saved on this device. Stay to keep it here, try again, or leave without it.`,
    stay: { label: t`Stay`, run: () => resolve('stay') },
    actions: [{ kind: 'retry', label: t`Try again`, run: () => resolve('try-again') }],
    leave: { label: t`Leave without it`, destructive: true, run: () => resolve('leave') },
  });
  unsavedCommentQuestion = currentLeaveRequests().at(-1);
  return promise;
}

async function draftsSavedOrLeft(brainLifetime: AbortSignal): Promise<boolean> {
  for (let again = false; ; again = true) {
    try {
      await flushCommentDrafts();
      unsavedCommentQuestion?.stay.run();
      return true;
    } catch {
      if (signingOut || brainLifetime.aborted || unsavedCommentQuestionWaiting()) return false;
      const answer = await askAboutUnsavedComment(again);
      if (brainLifetime.aborted) return false;
      switch (answer) {
        case 'stay':
          return false;
        case 'leave':
          return true;
        case 'try-again':
          break;
        default:
          return assertNeverUnsavedCommentAnswer(answer);
      }
    }
  }
}

export async function confirmCommentDraftNavigation(action: () => void): Promise<boolean> {
  if (signingOut) return false;
  if (!(await draftsSavedOrLeft(getBrainScopeSignal()))) return false;
  if (signingOut) return false;
  action();
  return true;
}

export function guardCommentDraftNavigation<Args extends unknown[]>(
  action: (...args: Args) => void,
): (...args: Args) => void {
  return (...args) => {
    if (!hasCommentDraftFlushers()) {
      action(...args);
      return;
    }
    void confirmCommentDraftNavigation(() => action(...args));
  };
}

export function closeWithoutAskingAgain(close: () => void): void {
  nextUnloadAnswered = hasCommentDraftFlushers();
  holdDesktopClose('comments', false);
  close();
}

export function installCommentDraftUnloadHandler(): () => void {
  const handleBeforeUnload = (event?: BeforeUnloadEvent) => {
    const answered = nextUnloadAnswered;
    nextUnloadAnswered = false;
    if (answered) holdDesktopClose('comments', hasCommentDraftFlushers());
    if (answered || !hasCommentDraftFlushers()) return;
    void flushCommentDrafts().catch(() => {});
    event?.preventDefault();
  };
  window.addEventListener('beforeunload', handleBeforeUnload);
  const stop = window.okDesktop?.cloud?.onCloseBlocked?.(({ trigger }) => {
    if (trigger !== 'navigate') handleBeforeUnload();
  });
  return () => {
    stop?.();
    window.removeEventListener('beforeunload', handleBeforeUnload);
  };
}

export function guardCommentDraftNavigationResult<Args extends unknown[], Result>(
  action: (...args: Args) => Result,
): (...args: Args) => Result | Promise<Result | null> {
  return (...args) => {
    if (!hasCommentDraftFlushers()) return action(...args);
    let result: Result | null = null;
    return confirmCommentDraftNavigation(() => {
      result = action(...args);
    }).then(() => result);
  };
}
