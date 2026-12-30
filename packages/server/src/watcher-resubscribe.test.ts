import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { getLogger } from './logger.ts';
import { getMetrics } from './metrics.ts';
import { subscribeNativeFolderChanges } from './native-folder-changes.ts';
import { FOLDER_GONE_NOTICE } from './parcel-recovery.ts';
import {
  forgetNativeSubscriptions,
  latestNativeSubscriptionOn,
  nativeSubscriptionCount,
  refuseNativeSubscriptions,
} from './parcel-watcher-double.test-helper.ts';
import { createManualClock } from './watcher-clock.test-helper.ts';
import { installWatcherClock } from './watcher-clock.ts';

vi.mock('./native-watcher.ts', async () => {
  const { nativeWatcherModule } = await import('./parcel-watcher-double.test-helper.ts');
  return nativeWatcherModule;
});

describe('content watcher resubscribe', () => {
  let folder: string;
  let clock: ReturnType<typeof createManualClock>;
  let recoveries: number;
  let delivered: string[];

  beforeEach(async ({ onTestFinished }) => {
    forgetNativeSubscriptions();
    onTestFinished(forgetNativeSubscriptions);
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-watcher-resubscribe-')));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    clock = createManualClock();
    onTestFinished(installWatcherClock(clock));
    recoveries = 0;
    delivered = [];
    const subscription = await subscribeNativeFolderChanges(
      folder,
      (paths) => delivered.push(...paths),
      () => {},
      { onResubscribed: () => recoveries++ },
    );
    if (!subscription) throw new Error('Native subscription failed');
    onTestFinished(() => subscription.close());
  });

  const current = () => latestNativeSubscriptionOn(folder);
  const fail = () => current().deliver([], new Error('the native watcher died'));

  async function advance(ms: number) {
    clock.advance(ms);
    await setImmediate();
  }

  test('after a backend error the watcher requests recovery and only the new subscription delivers changes', async () => {
    const errorsBefore = getMetrics().watcherErrors;
    const resubscribesBefore = getMetrics().watcherResubscribes;
    const first = current();
    await fail();
    expect(getMetrics().watcherErrors - errorsBefore).toBe(1);
    const event = { type: 'create', path: join(folder, 'later.md') } as const;
    await first.deliver([event]);
    expect(delivered).toEqual([]);
    await advance(0);
    expect(recoveries).toBe(1);
    expect(getMetrics().watcherResubscribes - resubscribesBefore).toBe(1);
    expect(first.nativeReleases()).toBe(1);
    await current().deliver([event]);
    expect(delivered).toEqual([event.path]);
  });

  test('a resubscribe that keeps failing backs off 0, 1 and 5 seconds, then 30 seconds', async () => {
    refuseNativeSubscriptions(folder, 3);
    await fail();
    await advance(0);
    for (const delay of [1_000, 5_000, 30_000]) {
      await advance(delay - 1);
      expect(nativeSubscriptionCount(folder)).toBe(1);
      await advance(1);
    }
    expect(recoveries).toBe(1);
  });

  test('after eight failed resubscribes the watcher tries again every five minutes until the fault clears', async ({
    onTestFinished,
  }) => {
    const warn = vi.spyOn(getLogger('watcher-freshness'), 'warn');
    onTestFinished(() => warn.mockRestore());
    const gaveUpBefore = getMetrics().watcherResubscribesAbandoned;
    refuseNativeSubscriptions(
      folder,
      Array.from({ length: 8 }, (_, n) => new Error(`no space left for watches ${n + 1}`)),
    );
    await fail();
    for (let step = 0; step < 7; step++) {
      await advance(30_000);
      expect(getMetrics().watcherResubscribesAbandoned - gaveUpBefore).toBe(0);
    }
    await advance(30_000);
    expect(getMetrics().watcherResubscribesAbandoned - gaveUpBefore).toBe(1);
    const gaveUp = warn.mock.calls.find(([, message]) =>
      String(message).includes('tries again every 5 minutes'),
    );
    expect(gaveUp?.[0]).toMatchObject({
      err: new Error('no space left for watches 8'),
    });
    refuseNativeSubscriptions(folder, 1);
    await advance(300_000);
    await advance(299_999);
    expect(nativeSubscriptionCount(folder)).toBe(1);
    await advance(1);
    expect(recoveries).toBe(1);
    expect(getMetrics().watcherResubscribesAbandoned - gaveUpBefore).toBe(1);
  });

  test('a watcher whose new subscriptions keep dying within a minute is given up after eight short lives', async () => {
    const gaveUpBefore = getMetrics().watcherResubscribesAbandoned;
    const resubscribesBefore = getMetrics().watcherResubscribes;
    await fail();
    for (let life = 1; life <= 8; life++) {
      await advance(30_000);
      expect(getMetrics().watcherResubscribes - resubscribesBefore).toBe(life);
      expect(getMetrics().watcherResubscribesAbandoned - gaveUpBefore).toBe(0);
      await fail();
    }
    expect(getMetrics().watcherResubscribesAbandoned - gaveUpBefore).toBe(1);
  });

  test('a subscription that lasted a minute is replaced at once, one that died sooner after a delay', async () => {
    const resubscribesBefore = getMetrics().watcherResubscribes;
    await fail();
    await advance(0);
    expect(recoveries).toBe(1);
    expect(getMetrics().watcherResubscribes - resubscribesBefore).toBe(1);
    await fail();
    await advance(999);
    expect(nativeSubscriptionCount(folder)).toBe(2);
    await advance(1);
    expect(recoveries).toBe(2);
    expect(getMetrics().watcherResubscribes - resubscribesBefore).toBe(2);
    await advance(60_000);
    await fail();
    await advance(0);
    expect(recoveries).toBe(3);
    expect(getMetrics().watcherResubscribes - resubscribesBefore).toBe(3);
  });

  test('a deleted content root is watched again once it is recreated', async () => {
    const rootMissingBefore = getMetrics().watcherRootMissing;
    rmSync(folder, { recursive: true });
    await current().deliver([{ type: 'delete', path: folder }], new Error(FOLDER_GONE_NOTICE));
    expect(getMetrics().watcherRootMissing - rootMissingBefore).toBe(1);
    await advance(0);
    await advance(1_000);
    expect(nativeSubscriptionCount(folder)).toBe(1);
    mkdirSync(folder);
    await advance(1_000);
    expect(recoveries).toBe(1);
    expect(nativeSubscriptionCount(folder)).toBe(2);
  });
});
