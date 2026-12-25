import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import {
  isStartingStatus,
  type ThreadStartOutcome,
  threadStartState,
  transitionThreadStart,
} from './thread-start-state';

const STATUSES: readonly ThreadStatus[] = [
  'installing',
  'spawning',
  'auth_required',
  'authenticating',
  'ready',
  'running',
  'awaiting_permission',
  'error',
  'exited',
];

function after(path: readonly ThreadStatus[]): ThreadStartOutcome | null {
  const [first, ...rest] = path;
  if (first === undefined) throw new Error('a path needs a first status');
  return rest.reduce(transitionThreadStart, threadStartState(first)).outcome;
}

describe('agent chat start announcement', () => {
  test('only installing, spawning and waiting on sign-in count as starting', () => {
    expect(STATUSES.filter(isStartingStatus)).toEqual([
      'installing',
      'spawning',
      'auth_required',
      'authenticating',
    ]);
  });

  test('only a start that ends is announced, as ready or as failed', () => {
    expect(STATUSES.filter((status) => after([status]) !== null)).toEqual([]);
    const announced = STATUSES.flatMap((from) =>
      STATUSES.filter((to) => to !== from).flatMap((to) => {
        const outcome = after([from, to]);
        return outcome === null ? [] : [`${from} to ${to}: ${outcome}`];
      }),
    );
    expect(announced).toEqual([
      'installing to ready: ready',
      'installing to error: failed',
      'installing to exited: failed',
      'spawning to ready: ready',
      'spawning to error: failed',
      'spawning to exited: failed',
      'auth_required to ready: ready',
      'auth_required to error: failed',
      'auth_required to exited: failed',
      'authenticating to ready: ready',
      'authenticating to error: failed',
      'authenticating to exited: failed',
    ]);
  });

  test('a status that does not change keeps the same state', () => {
    const state = threadStartState('spawning');
    expect(transitionThreadStart(state, 'spawning')).toBe(state);
  });

  test('a ready start is announced once, not again when a later turn ends', () => {
    expect(after(['spawning', 'ready', 'running'])).toBeNull();
    expect(after(['spawning', 'ready', 'running', 'ready'])).toBeNull();
  });

  test('a failed start stays announced while the thread stays stopped', () => {
    expect(after(['spawning', 'error', 'exited'])).toBe('failed');
    expect(after(['spawning', 'exited', 'error'])).toBe('failed');
    expect(after(['ready', 'error', 'exited'])).toBeNull();
    expect(after(['spawning', 'ready', 'exited'])).toBeNull();
  });

  test('a start that pauses for sign-in still announces when it becomes ready', () => {
    expect(after(['spawning', 'auth_required', 'authenticating', 'ready'])).toBe('ready');
  });
});
