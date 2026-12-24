import { newBrainPollMs } from '@inkeep/openknowledge-core/cloud-constants';
import type { CloudCredential } from '@inkeep/openknowledge-daemon/bindings';

export type HeldCredential =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'held';
      readonly credential: CloudCredential;
      readonly principal: string | null;
    };

export type CredentialRefresh =
  | { readonly kind: 'ok' }
  | { readonly kind: 'retrying' }
  | { readonly kind: 'backoff'; readonly inMs: number }
  | { readonly kind: 'setting-up'; readonly principal: string; readonly since: number }
  | { readonly kind: 'deleted' };

export interface BrainCredentialState {
  readonly revision: number;
  readonly held: HeldCredential;
  readonly refresh: CredentialRefresh;
}

export type BrainCredentialEvent =
  | { readonly kind: 'signed-out' }
  | {
      readonly kind: 'authorized';
      readonly credential: CloudCredential;
      readonly principal: string | null;
    }
  | {
      readonly kind: 'refresh-failed';
      readonly reason: 'sign-in-required' | 'brain-refused' | 'brain-read' | 'other';
      readonly retryAfterMs?: number;
    }
  | { readonly kind: 'setting-up'; readonly principal: string }
  | { readonly kind: 'reset' }
  | { readonly kind: 'deleted' };

export type BrainCredentialTimer =
  | { readonly kind: 'renew'; readonly inMs: number }
  | { readonly kind: 'retry'; readonly inMs: number }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'keep' };

export const CREDENTIAL_RENEW_LEAD_MS = 60_000;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;
const SETUP_WATCHED_MS = 60_000;
const SETUP_RETRY_MS = 2_000;

const NONE: HeldCredential = Object.freeze({ kind: 'none' });
const OK: CredentialRefresh = Object.freeze({ kind: 'ok' });
const DELETED: CredentialRefresh = Object.freeze({ kind: 'deleted' });

export const BRAIN_CREDENTIAL_UNREAD: BrainCredentialState = Object.freeze({
  revision: 0,
  held: NONE,
  refresh: OK,
});

export function stepBrainCredential(
  state: BrainCredentialState,
  event: BrainCredentialEvent,
  now: number,
): {
  readonly next: BrainCredentialState;
  readonly timer: BrainCredentialTimer;
  readonly announce: boolean;
} {
  if (state.refresh.kind === 'deleted')
    return { next: state, timer: { kind: 'keep' }, announce: false };
  switch (event.kind) {
    case 'signed-out': {
      const changed = state.held.kind === 'held';
      return {
        next: { revision: state.revision + (changed ? 1 : 0), held: NONE, refresh: OK },
        timer:
          state.refresh.kind === 'backoff' || state.refresh.kind === 'setting-up'
            ? { kind: 'cancel' }
            : { kind: 'keep' },
        announce: true,
      };
    }
    case 'authorized': {
      const changed = state.held.kind === 'none' || state.held.principal !== event.principal;
      return {
        next: {
          revision: state.revision + (changed ? 1 : 0),
          held: { kind: 'held', credential: event.credential, principal: event.principal },
          refresh: OK,
        },
        timer: {
          kind: 'renew',
          inMs: event.credential.expiresAt - now - CREDENTIAL_RENEW_LEAD_MS,
        },
        announce: true,
      };
    }
    case 'refresh-failed': {
      const waitedForSetup = state.refresh.kind === 'setting-up';
      if (event.reason === 'sign-in-required')
        return {
          next: { ...state, refresh: OK },
          timer: { kind: 'cancel' },
          announce: waitedForSetup,
        };
      if (state.refresh.kind === 'setting-up' && event.reason !== 'brain-refused') {
        const inMs = now - state.refresh.since < SETUP_WATCHED_MS ? SETUP_RETRY_MS : RETRY_MS;
        return {
          next: state,
          timer: { kind: 'retry', inMs: Math.max(inMs, event.retryAfterMs ?? 0) },
          announce: false,
        };
      }
      const inMs =
        event.reason !== 'other' && state.refresh.kind === 'backoff'
          ? Math.min(state.refresh.inMs * 2, MAX_RETRY_MS)
          : RETRY_MS;
      const refresh: CredentialRefresh =
        event.reason === 'other' ? { kind: 'retrying' } : { kind: 'backoff', inMs };
      return {
        next: { ...state, refresh },
        timer: { kind: 'retry', inMs },
        announce: waitedForSetup,
      };
    }
    case 'setting-up': {
      const { principal } = event;
      const since =
        state.refresh.kind === 'setting-up' && state.refresh.principal === principal
          ? state.refresh.since
          : now;
      const waited = now - since;
      return {
        next: {
          revision: state.revision + (state.held.kind === 'held' ? 1 : 0),
          held: NONE,
          refresh: { kind: 'setting-up', principal, since },
        },
        timer: {
          kind: 'retry',
          inMs: waited < SETUP_WATCHED_MS ? newBrainPollMs(waited) : RETRY_MS,
        },
        announce: state.held.kind === 'held',
      };
    }
    case 'reset':
      return {
        next: { revision: state.revision + 1, held: NONE, refresh: OK },
        timer: { kind: 'cancel' },
        announce: true,
      };
    case 'deleted':
      return {
        next: {
          revision: state.revision + (state.held.kind === 'held' ? 1 : 0),
          held: NONE,
          refresh: DELETED,
        },
        timer: { kind: 'cancel' },
        announce: true,
      };
  }
}

export function usableCredential(state: BrainCredentialState, now: number): CloudCredential | null {
  return state.held.kind === 'held' && state.held.credential.expiresAt > now
    ? state.held.credential
    : null;
}
