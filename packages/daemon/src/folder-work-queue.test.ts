import { expect, test, vi } from 'vitest';
import { mapWithConcurrency } from './concurrency.ts';
import {
  FolderWorkQueue,
  outsideFolderTurn,
  runFolderWorkers,
  waitOutsideFolderQueue,
} from './folder-work-queue.ts';

test.each(['start', 'turn'])(
  'a Cloud wait during startup returns and reacquires the %s slot',
  async (kind) => {
    const starts = new FolderWorkQueue('start');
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

test('parallel branches give back the start slot again on a second Cloud busy wait', async ({
  signal,
}) => {
  const starts = new FolderWorkQueue('start');
  const turns = new FolderWorkQueue();
  const wake = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const repeated = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const starting = repeated.map((again) =>
    starts.run(
      () =>
        turns.run(async () => {
          await mapWithConcurrency([wake, finish], 2, async (first) => {
            await waitOutsideFolderQueue(first.promise);
            if (first === wake) {
              again.resolve();
              await waitOutsideFolderQueue(finish.promise);
            }
          });
        }, signal),
      signal,
    ),
  );
  wake.resolve();
  await Promise.all(repeated.map((again) => again.promise));
  const enter = vi.fn(async () => {});
  const next = starts.run(enter, signal);
  try {
    expect(enter).toHaveBeenCalledOnce();
  } finally {
    finish.resolve();
    await Promise.all([...starting, next]);
  }
});

test('local maps keep their turn until all three finish', async ({ signal }) => {
  const turns = new FolderWorkQueue();
  const order: string[] = [];
  const done = Promise.withResolvers<void>();
  const busy = turns.run(() => done.promise, signal);
  const local = turns.run(async () => {
    for (const name of ['one', 'two', 'three']) {
      await mapWithConcurrency([1, 2, 3], 2, async (value) => value);
      order.push(name);
    }
  }, signal);
  const next = turns.run(async () => {
    order.push('next');
  }, signal);
  await Promise.all([local, next]);
  done.resolve();
  await busy;
  expect(order).toEqual(['one', 'two', 'three', 'next']);
});

test('a finished worker gives back the turn while its sibling still waits on Cloud', async ({
  signal,
}) => {
  const turns = new FolderWorkQueue();
  const cloud = Promise.withResolvers<void>();
  const busy = turns.run(() => cloud.promise, signal);
  const reading = turns.run(
    () =>
      mapWithConcurrency(['cloud', 'local'], 2, async (job) => {
        if (job === 'cloud') await outsideFolderTurn(() => cloud.promise);
      }),
    signal,
  );
  const entered = vi.fn(async () => {});
  const next = turns.run(entered, signal);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered).toHaveBeenCalledOnce();
  } finally {
    cloud.resolve();
    await Promise.all([busy, reading, next]);
  }
});

test('zero workers leave the turn with its owner while a sibling is still runnable', async ({
  signal,
}) => {
  const turns = new FolderWorkQueue();
  const release = Promise.withResolvers<void>();
  const worker = vi.fn(async () => {});
  const order: string[] = [];
  const busy = turns.run(() => release.promise, signal);
  const local = turns.run(async () => {
    await runFolderWorkers(0, worker);
    await mapWithConcurrency(['cloud', 'local'], 2, async (job) => {
      if (job === 'cloud') return outsideFolderTurn(() => release.promise);
      await new Promise<void>((resolve) => setImmediate(resolve));
      order.push('local');
      release.resolve();
    });
  }, signal);
  const next = turns.run(async () => {
    order.push('next');
  }, signal);
  await Promise.all([busy, local, next]);
  expect(worker).not.toHaveBeenCalled();
  expect(order).toEqual(['local', 'next']);
});
