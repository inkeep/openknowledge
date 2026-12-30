import { expect, test } from 'vitest';
import {
  crowdSpread,
  SUBSCRIPTION_QUICK_RETRIES,
  subscriptionRetryDelayMs,
} from './collaboration-reconnect.ts';

test('quick retries double from 250 ms up to 5 s, then wait 30 s', () => {
  const delays = Array.from({ length: SUBSCRIPTION_QUICK_RETRIES + 2 }, (_, attempt) =>
    subscriptionRetryDelayMs(attempt, 1),
  );
  expect(delays).toEqual([
    250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000, 5_000, 5_000, 30_000, 30_000,
  ]);
});

test('jitter keeps each delay between half and all of its step', () => {
  expect(subscriptionRetryDelayMs(0, 0)).toBe(125);
  expect(subscriptionRetryDelayMs(0, 0.5)).toBe(187.5);
  expect(subscriptionRetryDelayMs(SUBSCRIPTION_QUICK_RETRIES, 0)).toBe(15_000);
});

test.each([
  { windows: 1, spreadMs: 1_000 },
  { windows: 50, spreadMs: 1_000 },
  { windows: 51, spreadMs: 2_000 },
  { windows: 300, spreadMs: 8_000 },
  { windows: 1_000, spreadMs: 8_000 },
])('$windows windows come back over $spreadMs ms', ({ windows, spreadMs }) => {
  expect(crowdSpread(windows).spreadMs).toBe(spreadMs);
});

test('a crowd changes its spread when it doubles or falls well below half', () => {
  const crowd = crowdSpread(150);
  expect(crowdSpread(200, crowd)).toBe(crowd);
  expect(crowdSpread(80, crowd)).toBe(crowd);
  expect(crowdSpread(201, crowd).spreadMs).toBe(8_000);
  expect(crowdSpread(79, crowd).spreadMs).toBe(2_000);
});

test('a crowd at the longest spread stays there however far it grows', () => {
  const crowd = crowdSpread(300);
  expect(crowdSpread(5_000, crowd)).toBe(crowd);
});
