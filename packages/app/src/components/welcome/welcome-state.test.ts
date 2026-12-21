import type { CloudSignInMethods } from '@inkeep/openknowledge-core/cloud-constants';
import { describe, expect, test } from 'vitest';
import type { WelcomeQuery } from './welcome';
import {
  initialWelcomeState,
  startingProvider,
  transitionWelcome,
  type WelcomeEvent,
  type WelcomeState,
} from './welcome-state';

const QUERY: WelcomeQuery = {
  switchAccount: false,
  hideLastLoginMethod: false,
  email: null,
  emailCode: false,
  error: null,
  provider: null,
  accountDeleted: false,
};

const METHODS: CloudSignInMethods = { socialProviders: ['google', 'github'], emailCode: true };

function run(state: WelcomeState, ...events: readonly WelcomeEvent[]): WelcomeState {
  return events.reduce(transitionWelcome, state);
}

const loading = initialWelcomeState(QUERY);
const ready = run(loading, { kind: 'methods-answered', attempt: 0, methods: METHODS });
const unavailable = run(loading, { kind: 'methods-answered', attempt: 0, methods: null });
const starting = run(ready, { kind: 'start-chosen', provider: 'google', attemptId: 1 });
const leaving = run(starting, {
  kind: 'start-answered',
  provider: 'google',
  attemptId: 1,
  outcome: 'started',
});

describe('the welcome chooser', () => {
  test('starts loading with the error the link names', () => {
    expect(initialWelcomeState({ ...QUERY, error: 'cancelled', provider: 'microsoft' })).toEqual({
      status: 'loading',
      attempt: 0,
      failure: { error: 'cancelled', provider: 'microsoft' },
      focus: null,
    });
    expect(loading.failure).toBeNull();
  });

  test('shows the sign-in methods, or that Cloud could not be reached, without moving focus', () => {
    expect(ready).toEqual({
      ...loading,
      status: 'ready',
      methods: METHODS,
      start: { kind: 'idle' },
    });
    expect(unavailable).toEqual({ ...loading, status: 'unavailable' });
  });

  test('moves focus to what a retry brought back', () => {
    const retried = run(unavailable, { kind: 'retry-chosen' });
    expect(retried).toEqual({ ...loading, attempt: 1 });
    expect(run(retried, { kind: 'methods-answered', attempt: 1, methods: METHODS })).toEqual({
      ...retried,
      status: 'ready',
      methods: METHODS,
      start: { kind: 'idle' },
      focus: { target: 'first-option' },
    });
    expect(run(retried, { kind: 'methods-answered', attempt: 1, methods: null })).toEqual({
      ...retried,
      status: 'unavailable',
      focus: { target: 'retry' },
    });
  });

  test('keeps the error the link named through a retry', () => {
    const failed = initialWelcomeState({ ...QUERY, error: 'session-expired' });
    expect(
      run(
        failed,
        { kind: 'methods-answered', attempt: 0, methods: null },
        { kind: 'retry-chosen' },
        { kind: 'methods-answered', attempt: 1, methods: METHODS },
      ).failure,
    ).toEqual({ error: 'session-expired', provider: null });
  });

  test('ignores an answer to an earlier attempt', () => {
    const retried = run(unavailable, { kind: 'retry-chosen' });
    expect(
      transitionWelcome(retried, { kind: 'methods-answered', attempt: 0, methods: METHODS }),
    ).toBe(retried);
  });

  test('starts one provider at a time and clears the last failure', () => {
    const failed = run(
      initialWelcomeState({ ...QUERY, error: 'cancelled', provider: 'google' }),
      { kind: 'methods-answered', attempt: 0, methods: METHODS },
      { kind: 'start-chosen', provider: 'github', attemptId: 1 },
    );
    expect(failed.failure).toBeNull();
    expect(startingProvider(failed)).toBe('github');
    expect(startingProvider(leaving)).toBe('google');
    expect(startingProvider(ready)).toBeNull();
    expect(startingProvider(loading)).toBeNull();
  });

  test('only the queued attempt can start and answer, even after choosing the same provider again', () => {
    const choice = { provider: 'google', attemptId: 2 } as const;
    const waiting = run(ready, { kind: 'start-waiting', ...choice });
    expect(waiting).toEqual({ ...ready, start: { kind: 'waiting-for-challenge', ...choice } });
    expect(startingProvider(waiting)).toBe('google');
    expect(run(waiting, { kind: 'start-chosen', ...choice, attemptId: 1 })).toBe(waiting);
    expect(run(waiting, { kind: 'start-chosen', ...choice, provider: 'github' })).toBe(waiting);
    const next = run(waiting, { kind: 'start-chosen', ...choice });
    expect(next).toEqual({ ...ready, start: { kind: 'starting', ...choice } });
    const success = { kind: 'start-answered', ...choice, outcome: 'started' } as const;
    expect(run(next, { ...success, attemptId: 1 })).toBe(next);
    expect(run(next, success)).toEqual({ ...ready, start: { kind: 'leaving', ...choice } });
  });

  test('only a wait can be cancelled or lose focus to challenge recovery', () => {
    const waiting = run(ready, { kind: 'start-waiting', provider: 'google', attemptId: 1 });
    const cancel = { kind: 'wait-cancelled', restoreFocus: true } as const;
    const fail = { kind: 'challenge-failed', focusRecovery: true } as const;
    expect(run(waiting, cancel)).toEqual({
      ...ready,
      focus: { target: 'provider', provider: 'google' },
    });
    expect(run(waiting, fail)).toEqual({ ...ready, focus: { target: 'challenge-retry' } });
    expect(run(waiting, { ...cancel, restoreFocus: false })).toEqual(ready);
    expect(run(waiting, { ...fail, focusRecovery: false })).toEqual(ready);
    for (const active of [starting, leaving]) {
      expect(run(active, cancel, fail)).toEqual(active);
      expect(run(active, { kind: 'start-aborted' })).toEqual(ready);
    }
    expect(run(waiting, { kind: 'start-aborted' })).toEqual(ready);
  });

  test('gives the providers back with focus on the one that refused', () => {
    expect(
      run(starting, {
        kind: 'start-answered',
        provider: 'google',
        attemptId: 1,
        outcome: 'failed',
      }),
    ).toEqual({
      ...ready,
      failure: { error: 'provider-unavailable', provider: 'google' },
      focus: { target: 'provider', provider: 'google' },
    });
  });

  test('gives the providers back when the page comes back from the back-forward cache', () => {
    expect(run(starting, { kind: 'page-restored' })).toEqual(ready);
    expect(run(leaving, { kind: 'page-restored' })).toEqual(ready);
  });

  test.each<[string, WelcomeState, WelcomeEvent]>([
    ['a methods answer once ready', ready, { kind: 'methods-answered', attempt: 0, methods: null }],
    ['a retry while loading', loading, { kind: 'retry-chosen' }],
    ['a retry once ready', ready, { kind: 'retry-chosen' }],
    ['a start while loading', loading, { kind: 'start-chosen', provider: 'google', attemptId: 1 }],
    [
      'a start while unavailable',
      unavailable,
      { kind: 'start-chosen', provider: 'google', attemptId: 1 },
    ],
    ['a second start', starting, { kind: 'start-chosen', provider: 'github', attemptId: 1 }],
    ['a start while leaving', leaving, { kind: 'start-chosen', provider: 'github', attemptId: 1 }],
    [
      'an answer for another provider',
      starting,
      { kind: 'start-answered', provider: 'github', attemptId: 1, outcome: 'failed' },
    ],
    [
      'an answer with nothing starting',
      ready,
      { kind: 'start-answered', provider: 'google', attemptId: 1, outcome: 'started' },
    ],
    [
      'an answer once leaving',
      leaving,
      { kind: 'start-answered', provider: 'google', attemptId: 1, outcome: 'failed' },
    ],
    ['a restore with nothing starting', ready, { kind: 'page-restored' }],
    ['a restore while loading', loading, { kind: 'page-restored' }],
  ])('ignores %s', (_case, state, event) => {
    expect(transitionWelcome(state, event)).toBe(state);
  });
});
