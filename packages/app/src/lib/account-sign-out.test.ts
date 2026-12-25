import {
  broadcastAccountSignOut,
  broadcastAccountSignOutSettled,
} from '@inkeep/openknowledge-core/cloud-constants';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { isolateBroadcastChannels } from '@/test-utils/broadcast-channels.test-helper';
import { subscribeAccountSignOut } from './account-sign-out';

const cleanup: Array<() => void> = [];

beforeEach(isolateBroadcastChannels);

afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
  vi.unstubAllGlobals();
});

test('delivers sign-out to every active subscriber through the real broadcast channel', async () => {
  const first = vi.fn();
  const second = vi.fn();
  cleanup.push(subscribeAccountSignOut(first), subscribeAccountSignOut(second));
  broadcastAccountSignOut();
  await expect.poll(() => [first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
  expect(first).toHaveBeenCalledWith(expect.any(Function));
});

test('a closed subscription cannot end a later signed-in session', async () => {
  const ended = vi.fn();
  const stop = subscribeAccountSignOut(ended);
  cleanup.push(stop);
  broadcastAccountSignOut();
  stop();
  const active = vi.fn();
  cleanup.push(subscribeAccountSignOut(active));
  broadcastAccountSignOut();
  await expect.poll(() => active.mock.calls.length).toBe(1);
  expect(ended).not.toHaveBeenCalled();
});

test.each([true, false])(
  'hears from the window that signs out whether it worked: %s',
  async (signedOut) => {
    const settled = vi.fn();
    cleanup.push(
      subscribeAccountSignOut((waitUntilSettled) => {
        void waitUntilSettled(60_000).then(settled);
      }),
    );

    broadcastAccountSignOut();
    broadcastAccountSignOutSettled(signedOut);

    await expect.poll(() => settled.mock.calls).toEqual([[{ signedOut }]]);
  },
);

test('a sign-out that outlasted the wait is heard once it is announced again', async () => {
  const limits = [1, 60_000];
  const settled = vi.fn();
  cleanup.push(
    subscribeAccountSignOut((waitUntilSettled) => {
      void waitUntilSettled(limits.shift() ?? expect.unreachable()).then(settled);
    }),
  );

  broadcastAccountSignOut();
  await expect.poll(() => settled.mock.calls).toEqual([[{ signedOut: false }]]);
  broadcastAccountSignOut();
  broadcastAccountSignOutSettled(true);

  await expect.poll(() => settled.mock.calls.at(-1)).toEqual([{ signedOut: true }]);
});
