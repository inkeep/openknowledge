import { describe, expect, test } from 'vitest';
import { FRESHNESS_MAX_INTERVAL_MS, nextFreshnessDelayMs } from './watcher-freshness.ts';

describe('freshness pass spacing', () => {
  test('a quick pass keeps the base interval', () => {
    expect(nextFreshnessDelayMs(0, 5_000)).toBe(5_000);
    expect(nextFreshnessDelayMs(200, 5_000)).toBe(5_000);
  });

  test('a slow pass spaces the next one so passes take about a twentieth of the time', () => {
    expect(nextFreshnessDelayMs(1_000, 5_000)).toBe(20_000);
  });

  test('the spacing never exceeds the maximum unless the base interval does', () => {
    expect(nextFreshnessDelayMs(30_000, 5_000)).toBe(FRESHNESS_MAX_INTERVAL_MS);
    expect(nextFreshnessDelayMs(30_000, 90_000)).toBe(90_000);
  });
});
