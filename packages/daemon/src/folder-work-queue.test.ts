import { expect, test, vi } from 'vitest';
import { FolderWorkQueue, waitOutsideFolderQueue } from './folder-work-queue.ts';

test.each(['start', 'turn'])(
  'a Cloud wait during startup returns and reacquires the %s slot',
  async (kind) => {
    const starts = new FolderWorkQueue();
    const turns = new FolderWorkQueue();
    const { signal } = new AbortController();
    const cloud = Promise.withResolvers<void>();
    const busy = Promise.withResolvers<void>();
    const resumed = vi.fn();
    const entered = vi.fn();
    const run = (task: () => Promise<void>) => starts.run(() => turns.run(task, signal), signal);
    const first = run(async () => {
      await waitOutsideFolderQueue(cloud.promise);
      resumed();
    });
    const others = [1, 2].map(() =>
      (kind === 'start' ? starts : turns).run(async () => {
        entered();
        await busy.promise;
      }, signal),
    );
    try {
      expect(entered).toHaveBeenCalledTimes(2);
      cloud.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(resumed).not.toHaveBeenCalled();
    } finally {
      busy.resolve();
      cloud.resolve();
      await Promise.all([first, ...others]);
    }
    expect(resumed).toHaveBeenCalledOnce();
  },
);

test('cleanup drains a folder already waiting to run without delaying the next folder', async () => {
  const turns = new FolderWorkQueue();
  const stopping = new AbortController();
  const busy = Promise.withResolvers<void>();
  const first = turns.run(() => busy.promise, new AbortController().signal);
  const second = turns.run(() => busy.promise, new AbortController().signal);
  const draining = vi.fn(async () => {});
  const failed = turns.run(draining, stopping.signal);
  const healthy = vi.fn(async () => {});
  const next = turns.run(healthy, new AbortController().signal);
  try {
    stopping.abort();
    await failed;
    expect(draining).toHaveBeenCalledOnce();
    expect(healthy).not.toHaveBeenCalled();
  } finally {
    busy.resolve();
    await Promise.all([first, second, next]);
  }
  expect(healthy).toHaveBeenCalledOnce();
});
