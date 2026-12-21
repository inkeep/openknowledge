import type {
  CloudSignInMethods,
  CloudSocialProvider,
} from '@inkeep/openknowledge-core/cloud-constants';
import type { SocialSignInResult, WelcomeError, WelcomeQuery } from './welcome';

interface WelcomeFailure {
  readonly error: WelcomeError;
  readonly provider: CloudSocialProvider | null;
}

interface SocialAttempt {
  readonly provider: CloudSocialProvider;
  readonly attemptId: number;
}

type WelcomeStart =
  | { readonly kind: 'idle' }
  | ({ readonly kind: 'waiting-for-challenge' | 'starting' | 'leaving' } & SocialAttempt);

type WelcomeFocus =
  | { readonly target: 'first-option' }
  | { readonly target: 'retry' }
  | { readonly target: 'challenge-retry' }
  | { readonly target: 'provider'; readonly provider: CloudSocialProvider };

export type WelcomeState = {
  readonly attempt: number;
  readonly failure: WelcomeFailure | null;
  readonly focus: WelcomeFocus | null;
} & (
  | { readonly status: 'loading' }
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'ready';
      readonly methods: CloudSignInMethods;
      readonly start: WelcomeStart;
    }
);

export type WelcomeEvent =
  | {
      readonly kind: 'methods-answered';
      readonly attempt: number;
      readonly methods: CloudSignInMethods | null;
    }
  | { readonly kind: 'retry-chosen' }
  | { readonly kind: 'method-changed'; readonly query: WelcomeQuery }
  | ({ readonly kind: 'start-waiting' | 'start-chosen' } & SocialAttempt)
  | ({
      readonly kind: 'start-answered';
      readonly outcome: SocialSignInResult['status'];
    } & SocialAttempt)
  | { readonly kind: 'wait-cancelled'; readonly restoreFocus: boolean }
  | { readonly kind: 'challenge-failed'; readonly focusRecovery: boolean }
  | { readonly kind: 'start-aborted' }
  | { readonly kind: 'page-restored' };

const IDLE: WelcomeStart = { kind: 'idle' };

export function initialWelcomeState(query: WelcomeQuery): WelcomeState {
  return {
    status: 'loading',
    attempt: 0,
    failure: query.error === null ? null : { error: query.error, provider: query.provider },
    focus: null,
  };
}

export function transitionWelcome(state: WelcomeState, event: WelcomeEvent): WelcomeState {
  switch (event.kind) {
    case 'methods-answered': {
      if (state.status !== 'loading' || event.attempt !== state.attempt) return state;
      const retried = state.attempt > 0;
      return event.methods === null
        ? { ...state, status: 'unavailable', focus: retried ? { target: 'retry' } : null }
        : {
            ...state,
            status: 'ready',
            methods: event.methods,
            start: IDLE,
            focus: retried ? { target: 'first-option' } : null,
          };
    }
    case 'retry-chosen':
      if (state.status !== 'unavailable') return state;
      return { ...state, status: 'loading', attempt: state.attempt + 1, focus: null };
    case 'method-changed':
      if (state.status !== 'ready') return state;
      return {
        ...state,
        start: IDLE,
        failure:
          event.query.error === null
            ? null
            : { error: event.query.error, provider: event.query.provider },
        focus: event.query.emailCode ? null : { target: 'first-option' },
      };
    case 'start-waiting':
    case 'start-chosen': {
      if (state.status !== 'ready') return state;
      const { provider, attemptId } = event;
      if (
        state.start.kind !== 'idle' &&
        !(
          event.kind === 'start-chosen' &&
          state.start.kind === 'waiting-for-challenge' &&
          state.start.provider === provider &&
          state.start.attemptId === attemptId
        )
      )
        return state;
      return {
        ...state,
        start: {
          kind: event.kind === 'start-waiting' ? 'waiting-for-challenge' : 'starting',
          provider,
          attemptId,
        },
        failure: null,
        focus: null,
      };
    }
    case 'wait-cancelled':
    case 'challenge-failed':
      if (state.status !== 'ready' || state.start.kind !== 'waiting-for-challenge') return state;
      return {
        ...state,
        start: IDLE,
        focus:
          event.kind === 'challenge-failed'
            ? event.focusRecovery
              ? { target: 'challenge-retry' }
              : null
            : event.restoreFocus
              ? { target: 'provider', provider: state.start.provider }
              : null,
      };
    case 'start-answered':
      if (
        state.status !== 'ready' ||
        state.start.kind !== 'starting' ||
        state.start.provider !== event.provider ||
        state.start.attemptId !== event.attemptId
      )
        return state;
      return event.outcome === 'started'
        ? { ...state, start: { ...state.start, kind: 'leaving' }, focus: null }
        : {
            ...state,
            start: IDLE,
            failure: {
              error: event.outcome === 'failed' ? 'provider-unavailable' : event.outcome,
              provider: event.provider,
            },
            focus: { target: 'provider', provider: event.provider },
          };
    case 'start-aborted':
    case 'page-restored':
      if (state.status !== 'ready' || state.start.kind === 'idle') return state;
      return { ...state, start: IDLE, focus: null };
  }
}

export function startingProvider(state: WelcomeState): CloudSocialProvider | null {
  return state.status === 'ready' && state.start.kind !== 'idle' ? state.start.provider : null;
}

export function waitingProvider(state: WelcomeState): CloudSocialProvider | null {
  return state.status === 'ready' && state.start.kind === 'waiting-for-challenge'
    ? state.start.provider
    : null;
}
