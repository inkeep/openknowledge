import type { ThreadSavedLogFailureReason } from '@inkeep/openknowledge-core/acp/thread-protocol';

export interface ThreadSavedLogFailure {
  readonly reason: ThreadSavedLogFailureReason;
  readonly since: number;
}

type KeptSavedLogState =
  | { readonly kind: 'open' }
  | { readonly kind: 'broken'; readonly failure: ThreadSavedLogFailure };

export type ThreadSavedLogState =
  | KeptSavedLogState
  | { readonly kind: 'deleting'; readonly before: KeptSavedLogState }
  | { readonly kind: 'deleted' };

export type ThreadSavedLogStateKind = ThreadSavedLogState['kind'];

export type ThreadSavedLogEvent =
  | { readonly kind: 'append' }
  | { readonly kind: 'write-meta' }
  | { readonly kind: 'append-failed'; readonly failure: ThreadSavedLogFailure }
  | { readonly kind: 'delete' }
  | { readonly kind: 'removed' }
  | { readonly kind: 'remove-failed' };

export type ThreadSavedLogEventKind = ThreadSavedLogEvent['kind'];

export type ThreadSavedLogRefusal = 'log-broken' | 'deleting' | 'deleted' | 'not-deleting';

export type ThreadSavedLogStep =
  | { readonly kind: 'move'; readonly to: ThreadSavedLogStateKind }
  | { readonly kind: 'go-back' }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: ThreadSavedLogRefusal };

const stay: ThreadSavedLogStep = { kind: 'stay' };
const move = (to: ThreadSavedLogStateKind): ThreadSavedLogStep => ({ kind: 'move', to });
const refuse = (refusal: ThreadSavedLogRefusal): ThreadSavedLogStep => ({
  kind: 'refuse',
  refusal,
});
const logBroken = refuse('log-broken');
const deleting = refuse('deleting');
const deleted = refuse('deleted');
const notDeleting = refuse('not-deleting');

export const THREAD_SAVED_LOG_TRANSITIONS: Readonly<
  Record<ThreadSavedLogEventKind, Readonly<Record<ThreadSavedLogStateKind, ThreadSavedLogStep>>>
> = {
  append: {
    open: stay,
    broken: logBroken,
    deleting,
    deleted,
  },
  'write-meta': {
    open: stay,
    broken: stay,
    deleting,
    deleted,
  },
  'append-failed': {
    open: move('broken'),
    broken: stay,
    deleting: stay,
    deleted: stay,
  },
  delete: {
    open: move('deleting'),
    broken: move('deleting'),
    deleting: stay,
    deleted: stay,
  },
  removed: {
    open: notDeleting,
    broken: notDeleting,
    deleting: move('deleted'),
    deleted: notDeleting,
  },
  'remove-failed': {
    open: notDeleting,
    broken: notDeleting,
    deleting: { kind: 'go-back' },
    deleted: notDeleting,
  },
};

export const THREAD_SAVED_LOG_OPEN: ThreadSavedLogState = Object.freeze({ kind: 'open' });

function enter(state: ThreadSavedLogState, event: ThreadSavedLogEvent): ThreadSavedLogState {
  switch (event.kind) {
    case 'append-failed':
      return { kind: 'broken', failure: event.failure };
    case 'delete':
      return state.kind === 'open' || state.kind === 'broken'
        ? { kind: 'deleting', before: state }
        : state;
    case 'removed':
      return { kind: 'deleted' };
    case 'remove-failed':
      return state.kind === 'deleting' ? state.before : state;
    case 'append':
    case 'write-meta':
      return state;
  }
}

export function stepThreadSavedLog(
  state: ThreadSavedLogState,
  event: ThreadSavedLogEvent,
): { readonly step: ThreadSavedLogStep; readonly next: ThreadSavedLogState } {
  const step = THREAD_SAVED_LOG_TRANSITIONS[event.kind][state.kind];
  const changes = step.kind === 'move' || step.kind === 'go-back';
  return { step, next: changes ? enter(state, event) : state };
}
