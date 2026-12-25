import { setImmediate } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { createRefreshScheduler } from './refresh-scheduler';

function heldRefreshes() {
  const refreshes: PromiseWithResolvers<void>[] = [];
  const scheduler = createRefreshScheduler(() => {
    const refresh = Promise.withResolvers<void>();
    refreshes.push(refresh);
    return refresh.promise;
  });
  const finish = async (index: number) => {
    refreshes[index]?.resolve();
    await setImmediate();
  };
  return { scheduler, finish, started: () => refreshes.length };
}

test('a request starts a refresh at once, and any number made while one runs start a single one after it', async () => {
  const { scheduler, finish, started } = heldRefreshes();

  scheduler.request();
  expect(started()).toBe(1);
  scheduler.request();
  scheduler.request();
  expect(started()).toBe(1);

  await finish(0);
  expect(started()).toBe(2);
  scheduler.request();
  scheduler.request();
  expect(started()).toBe(2);

  await finish(1);
  expect(started()).toBe(3);
  await finish(2);
  expect(started()).toBe(3);
  scheduler.request();
  expect(started()).toBe(4);
});

test('a disposed scheduler starts neither the refresh still waiting nor a new one', async () => {
  const { scheduler, finish, started } = heldRefreshes();
  scheduler.request();
  scheduler.request();

  scheduler.dispose();
  await finish(0);
  scheduler.request();

  expect(started()).toBe(1);
});
