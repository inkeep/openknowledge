import { describe, expect, test } from 'vitest';
import { askForSingleInstance } from './single-instance.ts';

interface World {
  readonly platform?: NodeJS.Platform;
  readonly otherStartBecomesAppAt?: number;
  readonly runningApp?: { readonly answersAfterMs: number };
  readonly lockFile?: { readonly heldUntil: number; readonly deletedAt: number };
}

const HELD_FILE_WAIT_MS = 5_000;

function start({ platform = 'win32', runningApp, lockFile, otherStartBecomesAppAt }: World) {
  let clock = 0;
  let messages = 0;
  const holder = () => {
    if (runningApp !== undefined) return 'running app';
    if (clock < (lockFile?.heldUntil ?? 0)) return 'ended app';
    return clock >= (otherStartBecomesAppAt ?? Number.POSITIVE_INFINITY) ? 'other start' : null;
  };
  const answer = askForSingleInstance({
    platform,
    now: () => clock,
    pause: (ms) => {
      clock += ms;
    },
    lockFile: () => {
      const id = holder();
      if (id !== null) return { seen: 'held', id };
      return clock < (lockFile?.deletedAt ?? 0)
        ? { seen: 'not-opened', code: 'EPERM' }
        : { seen: 'gone' };
    },
    request: () => {
      if (runningApp !== undefined) {
        messages += 1;
        clock += runningApp.answersAfterMs;
        return false;
      }
      if (holder() === 'other start') {
        messages += 1;
        return false;
      }
      const givesUpAt = clock + HELD_FILE_WAIT_MS;
      clock = Math.max(clock, Math.min(givesUpAt, lockFile?.heldUntil ?? 0));
      return holder() === null && clock >= (lockFile?.deletedAt ?? 0);
    },
  });
  return { answer, messages, endedAt: clock };
}

describe('askForSingleInstance', () => {
  test('a start with nothing in its way asks once and waits for nothing', () => {
    expect(start({})).toMatchObject({ answer: { kind: 'acquired', asks: 1 }, endedAt: 0 });
  });

  test('a start beside a running app tells it once and leaves at once', () => {
    expect(start({ runningApp: { answersAfterMs: 1 } })).toEqual({
      answer: { kind: 'handed-over' },
      messages: 1,
      endedAt: 1,
    });
  });

  test('a start beside a frozen app tells it only once', () => {
    expect(start({ runningApp: { answersAfterMs: 6_900 } }).messages).toBe(1);
  });

  test.each([
    ['held for longer than Electron waits', { heldUntil: 18_400, deletedAt: 18_400 }],
    ['still being deleted', { heldUntil: 0, deletedAt: 700 }],
    ['held and then still being deleted', { heldUntil: 2_000, deletedAt: 7_600 }],
  ])('a start after an app that ended opens when its lock file was %s', (_state, lockFile) => {
    const { answer, endedAt } = start({ lockFile });
    expect(answer.kind).toBe('acquired');
    expect(endedAt).toBeGreaterThanOrEqual(lockFile.deletedAt);
    expect(endedAt - lockFile.deletedAt).toBeLessThan(200);
  });

  test('a start that waited tells the other start that became the app meanwhile', () => {
    expect(
      start({ lockFile: { heldUntil: 8_000, deletedAt: 8_000 }, otherStartBecomesAppAt: 8_000 }),
    ).toMatchObject({ answer: { kind: 'handed-over' }, messages: 1 });
  });

  test.each([
    [
      'held',
      { heldUntil: Number.POSITIVE_INFINITY, deletedAt: Number.POSITIVE_INFINITY },
      { seen: 'held', id: 'ended app' },
    ],
    [
      'closed to it',
      { heldUntil: 0, deletedAt: Number.POSITIVE_INFINITY },
      { seen: 'not-opened', code: 'EPERM' },
    ],
  ])(
    'a start whose lock file stays %s ends as refused and says what it saw',
    (_state, lockFile, seen) => {
      expect(start({ lockFile }).answer).toMatchObject({ kind: 'refused', lockFile: seen });
    },
  );

  test.each(['darwin', 'linux'] as const)('a refusal on %s is not asked again', (platform) => {
    expect(start({ platform, runningApp: { answersAfterMs: 6_900 } })).toMatchObject({
      answer: { kind: 'handed-over' },
      messages: 1,
      endedAt: 6_900,
    });
  });
});
