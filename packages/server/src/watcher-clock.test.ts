import { describe, expect, test } from 'vitest';
import { createManualClock } from './watcher-clock.test-helper.ts';
import { installWatcherClock, systemWatcherClock, watcherClock } from './watcher-clock.ts';

describe('watcher clock', () => {
  test('the system clock is active until one is installed, and the restore puts it back', ({
    onTestFinished,
  }) => {
    expect(watcherClock()).toBe(systemWatcherClock);
    const manual = createManualClock();
    const restore = installWatcherClock(manual);
    onTestFinished(restore);
    expect(watcherClock()).toBe(manual);
    restore();
    expect(watcherClock()).toBe(systemWatcherClock);
  });

  test('the manual clock runs timers in due order and reschedules intervals', () => {
    const manual = createManualClock(1_000);
    const order: string[] = [];
    manual.setTimeout(() => order.push('late'), 50);
    manual.setTimeout(() => order.push('early'), 10);
    const interval = manual.setInterval(() => order.push('tick'), 20);
    manual.advance(55);
    expect(order).toEqual(['early', 'tick', 'tick', 'late']);
    expect(manual.now()).toBe(1_055);
    manual.clearInterval(interval);
    manual.advance(100);
    expect(order).toEqual(['early', 'tick', 'tick', 'late']);
    expect(manual.pendingTimers()).toBe(0);
  });

  test('two clocks unwind to the system clock when removed in installation order', ({
    onTestFinished,
  }) => {
    const first = createManualClock();
    const second = createManualClock();
    const stopFirst = installWatcherClock(first);
    onTestFinished(stopFirst);
    expect(watcherClock()).toBe(first);
    const stopSecond = installWatcherClock(second);
    onTestFinished(stopSecond);
    expect(watcherClock()).toBe(second);
    stopFirst();
    expect(watcherClock()).toBe(second);
    stopSecond();
    expect(watcherClock()).toBe(systemWatcherClock);
  });

  test('calling a restore twice removes only the entry it installed', ({ onTestFinished }) => {
    const manual = createManualClock();
    const restoreFirst = installWatcherClock(manual);
    const restoreSecond = installWatcherClock(manual);

    onTestFinished(restoreFirst);
    onTestFinished(restoreSecond);
    restoreFirst();
    restoreFirst();
    expect(watcherClock()).toBe(manual);

    restoreSecond();
    expect(watcherClock()).toBe(systemWatcherClock);
  });
});
