import type {
  ThreadSavedLogEvent,
  ThreadSavedLogEventKind,
  ThreadSavedLogFailure,
  ThreadSavedLogState,
  ThreadSavedLogStateKind,
} from './thread-saved-log-machine.ts';

export const earlierFailure: ThreadSavedLogFailure = { reason: 'not-writable', since: 1_000 };
export const diskFull: ThreadSavedLogFailure = { reason: 'disk-full', since: 2_000 };

const open = { kind: 'open' } as const;
const broken = { kind: 'broken', failure: earlierFailure } as const;

export const STATES = {
  open,
  broken,
  deleting: { kind: 'deleting', before: broken },
  deleted: { kind: 'deleted' },
} as const satisfies Record<ThreadSavedLogStateKind, ThreadSavedLogState>;

export const EVENTS: Record<ThreadSavedLogEventKind, ThreadSavedLogEvent> = {
  append: { kind: 'append' },
  'write-meta': { kind: 'write-meta' },
  'append-failed': { kind: 'append-failed', failure: diskFull },
  delete: { kind: 'delete' },
  removed: { kind: 'removed' },
  'remove-failed': { kind: 'remove-failed' },
};
