import { retryDelayMs } from './connectivity-retry';

export type AccessRetry =
  | { readonly kind: 'after'; readonly ms: number }
  | { readonly kind: 'backoff' }
  | { readonly kind: 'none' };

export const RETRY_WITH_BACKOFF: AccessRetry = { kind: 'backoff' };

export const NO_AUTOMATIC_RETRY: AccessRetry = { kind: 'none' };

export interface BrainAdmission {
  readonly collaboration: 'admitted' | 'held';
  readonly confirmedBrain: string | null;
  readonly failedBrain: string | null;
  readonly failedChecks: number;
  readonly failedRetry: AccessRetry;
}

export type AccessCheckOutcome = 'confirmed' | 'awaiting' | 'failed';

export function automaticRecheckDelayMs(retry: AccessRetry, failedChecks: number): number | null {
  switch (retry.kind) {
    case 'after':
      return retryDelayMs(failedChecks - 1, retry.ms);
    case 'backoff':
      return retryDelayMs(failedChecks - 1);
    case 'none':
      return null;
  }
}

export type BrainAdmissionEvent =
  | { readonly kind: 'hold' }
  | { readonly kind: 'release' }
  | {
      readonly kind: 'entry-checked';
      readonly brainPath: string;
      readonly outcome: AccessCheckOutcome;
      readonly retry?: AccessRetry;
    }
  | { readonly kind: 'reconnected' }
  | { readonly kind: 'scope-reset'; readonly brainPath: string | null };

export const INITIAL_BRAIN_ADMISSION: BrainAdmission = {
  collaboration: 'admitted',
  confirmedBrain: null,
  failedBrain: null,
  failedChecks: 0,
  failedRetry: RETRY_WITH_BACKOFF,
};

function checkedFailures(
  admission: BrainAdmission,
  brainPath: string,
  outcome: AccessCheckOutcome,
  retry: AccessRetry,
): Pick<BrainAdmission, 'failedBrain' | 'failedChecks' | 'failedRetry'> {
  switch (outcome) {
    case 'confirmed':
    case 'awaiting':
      return { failedBrain: null, failedChecks: 0, failedRetry: RETRY_WITH_BACKOFF };
    case 'failed':
      return {
        failedBrain: brainPath,
        failedChecks: admission.failedBrain === brainPath ? admission.failedChecks + 1 : 1,
        failedRetry: retry,
      };
  }
}

export function transitionBrainAdmission(
  admission: BrainAdmission,
  event: BrainAdmissionEvent,
): BrainAdmission {
  switch (event.kind) {
    case 'hold':
      return admission.collaboration === 'held'
        ? admission
        : { ...admission, collaboration: 'held' };
    case 'release':
      return admission.collaboration === 'admitted' && admission.failedBrain === null
        ? admission
        : {
            ...admission,
            collaboration: 'admitted',
            failedBrain: null,
            failedChecks: 0,
            failedRetry: RETRY_WITH_BACKOFF,
          };
    case 'reconnected':
      return admission.failedChecks === 0 ? admission : { ...admission, failedChecks: 0 };
    case 'scope-reset': {
      const confirmedBrain =
        admission.confirmedBrain === event.brainPath ? admission.confirmedBrain : null;
      return admission.collaboration === 'admitted' && admission.confirmedBrain === confirmedBrain
        ? admission
        : { ...admission, collaboration: 'admitted', confirmedBrain };
    }
    case 'entry-checked':
      if (
        event.outcome === 'failed' &&
        admission.collaboration === 'admitted' &&
        admission.confirmedBrain === event.brainPath
      )
        return admission;
      return {
        ...admission,
        confirmedBrain: event.outcome === 'confirmed' ? event.brainPath : null,
        ...checkedFailures(
          admission,
          event.brainPath,
          event.outcome,
          event.retry ?? NO_AUTOMATIC_RETRY,
        ),
      };
  }
}

export function accessCheckFailed(
  admission: BrainAdmission,
  scopeBrainPath: string | null,
): boolean {
  return admission.failedBrain !== null && admission.failedBrain === scopeBrainPath;
}

export function pausedForAccess(admission: BrainAdmission, scopeBrainPath: string | null): boolean {
  return admission.collaboration === 'held' && accessCheckFailed(admission, scopeBrainPath);
}

export function passiveRecheckIsQuiet(
  admission: BrainAdmission,
  scopeBrainPath: string | null,
  answerIsFresh: boolean,
): boolean {
  return admission.confirmedBrain === scopeBrainPath && answerIsFresh;
}
