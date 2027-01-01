import { once } from 'node:events';
import { watch } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, test } from 'vitest';
import { systemWatcherClock } from './watcher-clock.ts';
import {
  createResubscriber,
  FRESHNESS_MAX_INTERVAL_MS,
  nextFreshnessDelayMs,
} from './watcher-freshness.ts';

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

describe('resubscriber close', () => {
  test('closing after loss waits for the retiring native watch to close', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ok-watcher-release-'));
    const events: string[] = [];
    let generation = 0;
    const resubscriber = createResubscriber({
      backendName: 'node',
      clock: systemWatcherClock,
      root,
      coverageWhileLost: 'test',
      onResubscribed() {
        events.push('resubscribed');
      },
      async subscribe(next) {
        generation = next;
        const handle = watch(root);
        return {
          async unsubscribe() {
            await setImmediate();
            const closed = once(handle, 'close');
            handle.close();
            await closed;
            events.push('native close');
          },
        };
      },
    });
    try {
      await resubscriber.start();
      resubscriber.lost('error', generation);
      await resubscriber.close();
      expect(events).toEqual(['native close']);
    } finally {
      await resubscriber.close();
      await rmdir(root);
    }
  });
});
