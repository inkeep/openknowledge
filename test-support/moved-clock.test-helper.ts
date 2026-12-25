import { onTestFinished, vi } from 'vitest';

const STEP_MS = 100;

const realSetTimeout = globalThis.setTimeout;
const realPause = () => new Promise<void>((resolve) => realSetTimeout(resolve, 1));

export function startMovedClock(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
    fakeNodeBuiltins: true,
    shouldAdvanceTime: true,
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

export async function onMovedClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
    fakeNodeBuiltins: true,
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

export async function moveClock(ms: number, until: () => boolean = () => false): Promise<void> {
  for (let moved = 0; moved < ms && !until(); moved += STEP_MS) {
    await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, ms - moved));
    await realPause();
  }
}

export async function movingClockAtMost<T>(ms: number, work: Promise<T>): Promise<T> {
  let over = false;
  const end = () => {
    over = true;
  };
  onTestFinished(end);
  work.then(end, end);
  for (let moved = 0; moved < ms && !over; ) {
    if (vi.getTimerCount() === 0) {
      await realPause();
      continue;
    }
    await moveClock(Math.min(STEP_MS, ms - moved));
    moved += STEP_MS;
  }
  return work;
}
