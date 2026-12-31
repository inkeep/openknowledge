import { expect, onTestFinished, test, vi } from 'vitest';
import { countVisitedElements, cpuTimeGrowth } from './work-growth.vitest.test-helper.ts';

const schedulerTickMicros = 4000;

function threadClockInWholeTicks(readThreadClock: () => NodeJS.CpuUsage, tickMicros: number) {
  return (previous?: NodeJS.CpuUsage): NodeJS.CpuUsage => {
    const { user, system } = readThreadClock();
    const now = { user: Math.floor((user + system) / tickMicros) * tickMicros, system: 0 };
    return previous
      ? { user: now.user - previous.user, system: now.system - previous.system }
      : now;
  };
}

function countLetterA(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 97) count++;
  }
  return count;
}

test('growth of a linear scan reads near its size step when the thread clock advances only in whole scheduler ticks', () => {
  const small = 'ab'.repeat(500);
  const large = 'ab'.repeat(32_000);
  const step = large.length / small.length;
  const wholeTicks = threadClockInWholeTicks(
    process.threadCpuUsage.bind(process),
    schedulerTickMicros,
  );
  const clock = vi.spyOn(process, 'threadCpuUsage').mockImplementation(wholeTicks);
  onTestFinished(() => clock.mockRestore());

  const growth = cpuTimeGrowth(
    () => countLetterA(small),
    () => countLetterA(large),
    Math.round(step),
  );

  expect(growth).toBeGreaterThanOrEqual(step ** 0.5);
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});

test('a slow first read cannot hide quadratic growth on a coarse thread clock', () => {
  let micros = 0;
  const wholeTicks = threadClockInWholeTicks(() => ({ user: ++micros, system: 0 }), 64);
  const clock = vi.spyOn(process, 'threadCpuUsage').mockImplementation(wholeTicks);
  onTestFinished(() => clock.mockRestore());

  let setupCost = 4000;
  const scan = (size: number) => {
    micros += setupCost + size * size;
    setupCost = 0;
  };
  const step = 8;
  const growth = cpuTimeGrowth(
    () => scan(1),
    () => scan(step),
    step,
  );

  expect(Number.isFinite(growth)).toBe(true);
  expect(growth).toBeGreaterThan(step ** 1.5);
});

function growthAcrossCostChange(power: number, before: number, after: number, changeAt: number) {
  let micros = 0;
  const wholeTicks = threadClockInWholeTicks(() => ({ user: ++micros, system: 0 }), 1);
  const clock = vi.spyOn(process, 'threadCpuUsage').mockImplementation(wholeTicks);
  onTestFinished(() => clock.mockRestore());

  let visited = 0;
  const scan = (size: number) => {
    micros += (visited < changeAt ? before : after) * size ** power;
    visited += size;
  };
  return cpuTimeGrowth(
    () => scan(1),
    () => scan(4),
    4,
  );
}

test.each([24, 28])('linear growth survives a slowdown after %i input elements', (changeAt) => {
  expect(growthAcrossCostChange(1, 100, 400, changeAt)).toBeLessThan(8);
});

test.each([24, 28])(
  'a speedup after %i input elements cannot hide quadratic growth',
  (changeAt) => {
    expect(growthAcrossCostChange(2, 400, 100, changeAt)).toBeGreaterThan(8);
  },
);

test('quadratic growth stays visible when the clock turns coarse after the samples are sized', () => {
  const smallRead = 400;
  let micros = 3000;
  const samplesAreSized = micros + 4 * smallRead + 16 * smallRead;
  const readThreadClock = () => ({ user: ++micros, system: 0 });
  const fine = threadClockInWholeTicks(readThreadClock, 1);
  const coarse = threadClockInWholeTicks(readThreadClock, schedulerTickMicros);
  const clock = vi
    .spyOn(process, 'threadCpuUsage')
    .mockImplementation((previous) => (micros < samplesAreSized ? fine : coarse)(previous));
  onTestFinished(() => clock.mockRestore());

  const scan = (size: number) => {
    micros += smallRead * size ** 2;
  };
  const growth = cpuTimeGrowth(
    () => scan(1),
    () => scan(4),
    4,
  );

  expect(growth).toBeGreaterThan(8);
});

test('visited elements count each list search and set insertion, then stop when the read ends', async () => {
  const labels = ['a', 'b', 'c'];
  const { includes } = Array.prototype;
  const { add } = Set.prototype;

  expect(
    await countVisitedElements(() => {
      labels.includes('c');
      labels.includes('missing');
      new Set(labels).has('a');
    }),
  ).toBe(9);
  await expect(
    countVisitedElements(() => {
      throw new Error('unreadable');
    }),
  ).rejects.toThrow('unreadable');

  expect(Array.prototype.includes).toBe(includes);
  expect(Set.prototype.add).toBe(add);
});
