import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  createSelfSchedulingPoll,
  type PollOutcome,
  type SelfSchedulingPollOptions,
} from './self-scheduling-poll';

const BASE_MS = 1_000;
const LONGEST_MS = 8_000;

function polling(options: Pick<Partial<SelfSchedulingPollOptions>, 'isPaused' | 'nextDelay'> = {}) {
  const reads: (PromiseWithResolvers<PollOutcome> & { readonly signal: AbortSignal })[] = [];
  const loop = createSelfSchedulingPoll({
    poll: (signal) => {
      const read = { ...Promise.withResolvers<PollOutcome>(), signal };
      reads.push(read);
      return read.promise;
    },
    baseMs: BASE_MS,
    maxBackoffMs: LONGEST_MS,
    isPaused: () => false,
    ...options,
  });
  onTestFinished(loop.stop);
  const settle = async (outcome: PollOutcome | Error) => {
    const read = reads.at(-1);
    if (outcome instanceof Error) read?.reject(outcome);
    else read?.resolve(outcome);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { loop, reads, settle };
}

async function readsNextAfter(reads: readonly unknown[], ms: number): Promise<void> {
  const before = reads.length;
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(reads, `before ${ms} ms`).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads, `after ${ms} ms`).toHaveLength(before + 1);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test('reads at once, counts to the next read only from an answer, and starts one loop however often it is started', async () => {
  const { loop, reads, settle } = polling();

  loop.start();
  loop.start();
  await vi.advanceTimersByTimeAsync(10 * BASE_MS);
  expect(reads).toHaveLength(1);

  await settle('ok');
  await readsNextAfter(reads, BASE_MS);
});

test('waits twice as long after each failed read, up to the longest wait, and the usual time again after an answer', async () => {
  const { loop, reads, settle } = polling();
  loop.start();

  for (const [outcome, wait] of [
    ['error', 2_000],
    [new Error('network'), 4_000],
    ['error', 8_000],
    [new Error('network'), 8_000],
    ['error', 8_000],
    ['ok', 1_000],
    ['error', 2_000],
  ] as const) {
    await settle(outcome);
    await readsNextAfter(reads, wait);
  }
});

test('a hidden page reads nothing, and reads at once when it is shown again', async () => {
  let hidden = false;
  const { loop, reads, settle } = polling({ isPaused: () => hidden });
  loop.start();
  await settle('ok');

  hidden = true;
  await vi.advanceTimersByTimeAsync(10 * BASE_MS);
  loop.resume();
  expect(reads).toHaveLength(1);
  hidden = false;
  loop.resume();
  expect(reads).toHaveLength(2);

  hidden = true;
  await settle('ok');
  await vi.advanceTimersByTimeAsync(BASE_MS - 1);
  expect(reads).toHaveLength(2);
  hidden = false;
  loop.resume();
  expect(reads).toHaveLength(3);
});

test.each([
  ['slowed', 5_000],
  ['stopped', false],
] as const)(
  'a person returning to a page whose reads idleness %s reads once at once, and not again before the usual time',
  async (_reads, idleDelay) => {
    let idle = true;
    const { loop, reads, settle } = polling({ nextDelay: (ms) => (idle ? idleDelay : ms) });
    loop.start();
    await settle('ok');
    await vi.advanceTimersByTimeAsync(BASE_MS);
    expect(reads).toHaveLength(1);

    idle = false;
    loop.resume();
    loop.resume();
    expect(reads).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads).toHaveLength(2);

    await settle('ok');
    loop.resume();
    expect(reads).toHaveLength(2);
    await readsNextAfter(reads, BASE_MS);
  },
);

test('a stopped loop gives up its read and never reads again, whether it was waiting or its read still settles', async () => {
  const loops = [];
  for (const settledLate of ['ok', new Error('aborted'), 'waiting'] as const) {
    const started = polling();
    started.loop.start();
    if (settledLate === 'waiting') await started.settle('ok');
    started.loop.stop();
    expect(started.reads[0]?.signal.aborted).toBe(true);
    if (settledLate !== 'waiting') await started.settle(settledLate);
    loops.push(started);
  }

  for (const { loop } of loops) {
    loop.start();
    loop.resume();
  }
  await vi.advanceTimersByTimeAsync(10 * LONGEST_MS);
  expect(loops.map(({ reads }) => reads.length)).toEqual([1, 1, 1]);
});
