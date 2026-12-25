import type { HostSnapshot } from '@inkeep/openknowledge-core/agent-registry';
import { describe, expect, test } from 'vitest';
import {
  type ConnectionsAnswer,
  type ConnectionsRead,
  type ConnectionsReadState,
  connectionsReadAwaiting,
  connectionsReadFailure,
  connectionsReadNotice,
  transitionConnectionsRead,
} from './agent-connections-read-state';

const FACTS: HostSnapshot = {
  probes: {
    env: 'desktop',
    satisfiers: { 'claude/mcp/project/config-entry': { state: 'satisfied' } },
  },
  detection: { detected: ['claude'], probed: true },
};
const LATER_FACTS: HostSnapshot = {
  ...FACTS,
  detection: { detected: ['claude', 'codex'], probed: true },
};
const NO_FACTS: HostSnapshot = {
  probes: {
    env: 'desktop',
    satisfiers: { 'claude/mcp/project/config-entry': { state: 'unprobed' } },
  },
  detection: { detected: [], probed: false },
};

const answered = (snapshot: HostSnapshot | null, extra: Partial<ConnectionsAnswer> = {}) => ({
  snapshot,
  ...extra,
});

function at(read: ConnectionsRead, access: ConnectionsReadState['access'] = 'manage') {
  return { read, access } satisfies ConnectionsReadState;
}

const checking = at({ kind: 'checking', attempt: 3, snapshot: FACTS, after: null });
const retrying = at({ kind: 'checking', attempt: 3, snapshot: null, after: 'unreachable' });
const ready = at({ kind: 'ready', attempt: 3, snapshot: FACTS });
const unreachable = at({ kind: 'failed', attempt: 3, failure: 'unreachable', snapshot: FACTS });
const timedOut = at({ kind: 'failed', attempt: 3, failure: 'timed-out', snapshot: null });

describe('retry-requested', () => {
  test('after a failure starts the next attempt, keeping what is known', () => {
    expect(transitionConnectionsRead(unreachable, { kind: 'retry-requested' })).toEqual(
      at({ kind: 'checking', attempt: 4, snapshot: FACTS, after: 'unreachable' }),
    );
  });

  test('while checking changes nothing, so repeated clicks start no extra reads', () => {
    expect(transitionConnectionsRead(retrying, { kind: 'retry-requested' })).toBe(retrying);
  });
});

describe('invalidated', () => {
  test.each([
    ['retrying', retrying, 'unreachable'],
    ['ready', ready, null],
    ['unreachable', unreachable, 'unreachable'],
  ] as const)(
    'from %s always starts the next attempt, so a read begun before the change cannot settle',
    (_name, state, after) => {
      const next = transitionConnectionsRead(state, { kind: 'invalidated' });
      expect(next).toEqual(
        at({ kind: 'checking', attempt: 4, snapshot: state.read.snapshot, after }),
      );
      expect(
        transitionConnectionsRead(next, {
          kind: 'read-answered',
          attempt: 3,
          answer: answered(LATER_FACTS),
        }),
      ).toBe(next);
    },
  );
});

describe('read-answered', () => {
  test.each([
    ['checking', checking],
    ['timedOut', timedOut],
  ] as const)('for the awaited attempt from %s settles the read', (_name, state) => {
    const settledBy = (snapshot: HostSnapshot | null) =>
      transitionConnectionsRead(state, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(snapshot),
      });
    expect(settledBy(LATER_FACTS)).toEqual(
      at({ kind: 'ready', attempt: 3, snapshot: LATER_FACTS }),
    );
    expect(settledBy(NO_FACTS)).toEqual(
      at({
        kind: 'failed',
        attempt: 3,
        failure: 'no-facts',
        snapshot: state.read.snapshot ?? NO_FACTS,
      }),
    );
    expect(settledBy(null)).toEqual(
      at({ kind: 'failed', attempt: 3, failure: 'unreachable', snapshot: state.read.snapshot }),
    );
  });

  test.each([
    ['ready', ready],
    ['unreachable', unreachable],
  ] as const)('after the attempt settled in %s changes nothing', (_name, state) => {
    expect(
      transitionConnectionsRead(state, {
        kind: 'read-answered',
        attempt: 3,
        answer: answered(LATER_FACTS),
      }),
    ).toBe(state);
  });

  test('replaces access with what the host says it allows', () => {
    const accessAfter = (answer: ConnectionsAnswer) =>
      transitionConnectionsRead(at(checking.read, 'unavailable'), {
        kind: 'read-answered',
        attempt: 3,
        answer,
      }).access;
    expect(accessAfter(answered(FACTS))).toBe('manage');
    expect(accessAfter(answered(FACTS, { unavailable: true }))).toBe('unavailable');
    expect(accessAfter(answered(FACTS, { unavailable: true, devBuild: true }))).toBe('dev-build');
  });
});

describe('read-threw', () => {
  test('for the awaited attempt fails as unreachable, keeping what is known', () => {
    expect(transitionConnectionsRead(checking, { kind: 'read-threw', attempt: 3 })).toEqual(
      unreachable,
    );
  });

  test('for an older attempt changes nothing', () => {
    expect(transitionConnectionsRead(checking, { kind: 'read-threw', attempt: 2 })).toBe(checking);
  });
});

describe('deadline-passed', () => {
  test('while checking fails as timed out, keeping what is known, but still awaits the same attempt', () => {
    const next = transitionConnectionsRead(checking, { kind: 'deadline-passed', attempt: 3 });
    expect(next).toEqual(at({ kind: 'failed', attempt: 3, failure: 'timed-out', snapshot: FACTS }));
    expect(connectionsReadAwaiting(next.read)).toBe(3);
  });

  test('once the attempt has settled, or for an older attempt, changes nothing', () => {
    expect(transitionConnectionsRead(ready, { kind: 'deadline-passed', attempt: 3 })).toBe(ready);
    expect(transitionConnectionsRead(checking, { kind: 'deadline-passed', attempt: 2 })).toBe(
      checking,
    );
  });
});

describe('change-answered', () => {
  test('with a snapshot settles as the next attempt, superseding any read in flight', () => {
    const next = transitionConnectionsRead(checking, {
      kind: 'change-answered',
      answer: answered(LATER_FACTS),
    });
    expect(next).toEqual(at({ kind: 'ready', attempt: 4, snapshot: LATER_FACTS }));
    expect(connectionsReadAwaiting(next.read)).toBeNull();
  });

  test('with a snapshot that probed nothing fails the read as factless', () => {
    expect(
      transitionConnectionsRead(ready, { kind: 'change-answered', answer: answered(NO_FACTS) }),
    ).toEqual(at({ kind: 'failed', attempt: 4, failure: 'no-facts', snapshot: NO_FACTS }));
  });

  test('with no snapshot leaves the read as it is', () => {
    expect(
      transitionConnectionsRead(checking, { kind: 'change-answered', answer: answered(null) }),
    ).toBe(checking);
  });

  test('only ever narrows access', () => {
    const readOnly = at(ready.read, 'unavailable');
    expect(
      transitionConnectionsRead(readOnly, { kind: 'change-answered', answer: answered(FACTS) })
        .access,
    ).toBe('unavailable');
    expect(
      transitionConnectionsRead(ready, {
        kind: 'change-answered',
        answer: answered(null, { unavailable: true, devBuild: true }),
      }),
    ).toEqual(at(ready.read, 'dev-build'));
  });
});

test.each([
  ['checking', checking, null, null],
  ['retrying', retrying, 'retrying', 'unreachable'],
  ['ready', ready, null, null],
  ['timedOut', timedOut, 'failed', 'timed-out'],
] as const)(
  '%s shows notice %s to people and names failure %s to agents reading the page',
  (_name, state, notice, failure) => {
    expect(connectionsReadNotice(state.read)).toBe(notice);
    expect(connectionsReadFailure(state.read)).toBe(failure);
  },
);
