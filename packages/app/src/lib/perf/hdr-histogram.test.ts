import { expect, test } from 'vitest';
import { HDR_HISTOGRAM_SENTINEL, Histogram } from './hdr-histogram';

function percentile(sorted: readonly number[], rank: number): number {
  return sorted[Math.ceil((rank / 100) * sorted.length) - 1] ?? Number.NaN;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0xff_ff_ff_ff;
  };
}

function bellCurve(random: () => number): number {
  return Math.sqrt(-2 * Math.log(Math.max(1e-9, random()))) * Math.cos(2 * Math.PI * random());
}

const DISTRIBUTIONS: Readonly<Record<string, (random: () => number) => number>> = {
  uniform: (random) => 1 + Math.floor(random() * 1_000_000),
  exponential: (random) => Math.max(1, Math.round(-Math.log(1 - random()) * 200)),
  'log-normal': (random) => Math.max(1, Math.round(Math.exp(2 + bellCurve(random) * 0.8) * 50)),
  bimodal: (random) =>
    random() < 0.7 ? 1 + Math.floor(random() * 50) : 5_000 + Math.floor(random() * 5_000),
};

test('every percentile is within 0.5% of the sorted samples, whatever their number and spread', () => {
  for (const [spread, draw] of Object.entries(DISTRIBUTIONS))
    for (const count of [1, 100, 10_000]) {
      const random = seededRandom(0xabcd_0000 + count);
      const samples = Array.from({ length: count }, () => draw(random));
      const histogram = new Histogram(3);
      for (const sample of samples) histogram.push(sample);

      const sorted = samples.toSorted((a, b) => a - b);
      const snapshot = histogram.snapshot();
      expect(snapshot, `${count} samples, ${spread}`).toMatchObject({
        count,
        sum: samples.reduce((sum, sample) => sum + sample, 0),
        min: sorted[0],
        max: sorted.at(-1),
      });
      for (const [rank, found] of [
        [50, snapshot.p50],
        [95, snapshot.p95],
        [99, snapshot.p99],
        [99.9, snapshot.p999],
      ] as const) {
        const exact = percentile(sorted, rank);
        expect(
          Math.abs(found - exact),
          `p${rank} of ${count} samples, ${spread}: ${found}, exactly ${exact}`,
        ).toBeLessThanOrEqual(Math.max(1, exact * 0.005));
      }
    }
});

test('a duration under a millisecond counts as one, and one that is not a number is left out', () => {
  const histogram = new Histogram(3);
  for (const duration of [0, 0.4, Number.NaN]) histogram.push(duration);

  expect(histogram.snapshot()).toMatchObject({ count: 2, min: 1, max: 1, p50: 1 });
});

test('refuses a precision that is not a whole number from 1 to 5', () => {
  for (const precision of [0, 6, 1.5]) expect(() => new Histogram(precision)).toThrow();
});

test('carries the text tests/perf/lib/bundle-check.ts looks for in a production build', () => {
  expect(HDR_HISTOGRAM_SENTINEL).toBe('ok-hdr-histogram-v1');
});
