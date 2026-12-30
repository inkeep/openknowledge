import { CC1_MAX_SCOPED_DIRECTORIES } from '@inkeep/openknowledge-core/schemas/cc1';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { DerivedViewChannel } from '@/lib/cc1';
import type { DocumentsChangedScope } from '@/lib/documents-events';
import {
  createDerivedViewSignalThrottle,
  DERIVED_VIEW_SIGNAL_INTERVAL_MS,
} from './derived-view-signal-throttle';

interface Emission {
  readonly channels: DerivedViewChannel[];
  readonly dirs: readonly string[] | undefined;
}

const FOLLOW_UP_MS = 300;

describe('createDerivedViewSignalThrottle', () => {
  let emissions: Emission[];
  let throttle: ReturnType<typeof createDerivedViewSignalThrottle>;

  beforeEach(() => {
    vi.useFakeTimers();
    emissions = [];
    throttle = createDerivedViewSignalThrottle(
      (channels: DerivedViewChannel[], scope?: DocumentsChangedScope) => {
        emissions.push({ channels, dirs: scope?.dirs === undefined ? undefined : [...scope.dirs] });
      },
    );
  });

  afterEach(() => {
    throttle.dispose();
    vi.useRealTimers();
  });

  test('passes an isolated signal through immediately with its directory scope', () => {
    throttle.signal('files', ['notes']);

    expect(emissions).toEqual([{ channels: ['files'], dirs: ['notes'] }]);
  });

  test('an agent writing every 370 ms for 12 s refreshes each view once per interval, ending on the latest state', () => {
    for (let write = 0; write < 32; write += 1) {
      throttle.signal('files', [`meetings/${write}`]);
      vi.advanceTimersByTime(370);
    }
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);

    const burstMs = 32 * 370;
    expect(emissions.length).toBeLessThanOrEqual(
      Math.ceil(burstMs / DERIVED_VIEW_SIGNAL_INTERVAL_MS) + 2,
    );
    expect(emissions.at(-1)?.dirs).toContain('meetings/31');
  });

  test('a change that soon follows the first after a quiet time, such as an upload that ends, is not held for the interval', () => {
    throttle.signal('files', ['assets']);
    vi.advanceTimersByTime(100);
    throttle.signal('files', ['assets']);
    vi.advanceTimersByTime(199);
    expect(emissions).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(emissions).toHaveLength(2);

    throttle.signal('files', ['later']);
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS - 1);
    expect(emissions).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(emissions).toHaveLength(3);
  });

  test('a change that follows the first after a pause of its own is passed on at once', () => {
    throttle.signal('files', ['assets']);
    vi.advanceTimersByTime(700);
    throttle.signal('files', ['assets']);
    expect(emissions).toHaveLength(2);

    vi.advanceTimersByTime(700);
    throttle.signal('files', ['later']);
    expect(emissions).toHaveLength(2);
  });

  test('signals inside one interval collapse into one trailing refresh carrying every directory', () => {
    throttle.signal('files', ['first']);
    vi.advanceTimersByTime(FOLLOW_UP_MS);
    throttle.signal('files', ['a']);
    emissions.length = 0;
    throttle.signal('files', ['b']);
    throttle.signal('files', ['c', 'b']);

    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS - 1);
    expect(emissions).toHaveLength(0);
    vi.advanceTimersByTime(1);

    expect(emissions).toHaveLength(1);
    expect(emissions[0]?.channels).toEqual(['files']);
    expect([...(emissions[0]?.dirs ?? [])].sort()).toEqual(['b', 'c']);
  });

  test('an unscoped signal inside the interval makes the trailing refresh unscoped', () => {
    throttle.signal('files', ['a']);
    throttle.signal('files', ['b']);
    throttle.signal('files');
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);

    expect(emissions.at(-1)).toEqual({ channels: ['files'], dirs: undefined });
  });

  test('a trailing scope wider than the CC1 directory cap falls back to unscoped', () => {
    throttle.signal('files', ['first']);
    for (let dir = 0; dir <= CC1_MAX_SCOPED_DIRECTORIES; dir += 1) {
      throttle.signal('files', [`dir-${dir}`]);
    }
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);

    expect(emissions.at(-1)).toEqual({ channels: ['files'], dirs: undefined });
  });

  test('each channel has its own interval, so comments are not held behind files', () => {
    throttle.signal('files');
    throttle.signal('comments');
    throttle.signal('files');

    expect(emissions.map((emission) => emission.channels)).toEqual([['files'], ['comments']]);
  });

  test('after a quiet interval the next signal is immediate again', () => {
    throttle.signal('comments');
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);
    throttle.signal('comments');

    expect(emissions).toHaveLength(2);
  });

  test.each([
    { drawn: 0.25, waitMs: 1_000 },
    { drawn: 0.75, waitMs: 3_000 },
  ])(
    'a signal that names a spread waits the drawn part of it ($drawn), and takes along what arrives meanwhile',
    ({ drawn, waitMs }) => {
      vi.spyOn(Math, 'random').mockReturnValue(drawn);
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      throttle.signal('files', ['a'], 4_000);
      vi.advanceTimersByTime(waitMs - 1);
      throttle.signal('files', ['b'], 4_000);
      expect(emissions).toEqual([]);

      vi.advanceTimersByTime(1);

      expect(emissions).toEqual([{ channels: ['files'], dirs: ['a', 'b'] }]);
    },
  );

  test('dispose drops a pending trailing refresh', () => {
    throttle.signal('files');
    throttle.signal('files');
    throttle.dispose();
    vi.advanceTimersByTime(DERIVED_VIEW_SIGNAL_INTERVAL_MS);
    throttle.signal('files');

    expect(emissions).toHaveLength(1);
  });
});
