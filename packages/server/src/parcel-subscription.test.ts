import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AsyncSubscription, Event } from '@parcel/watcher';
import { beforeEach, describe, expect, test } from 'vitest';
import { loadNativeWatcher } from './optional-services.node.ts';
import { subscribeParcel } from './parcel-subscription.ts';
import {
  failNextNativeRelease,
  forgetNativeSubscriptions,
  type NativeSubscriptionDouble,
  nativeSubscriptionOn,
  parcelWatcherDouble,
} from './parcel-watcher-double.test-helper.ts';

const WATCHED_DIR = join(tmpdir(), 'ok-parcel-subscription');

beforeEach(() => {
  forgetNativeSubscriptions();
});

interface Subscribed {
  readonly subscription: AsyncSubscription;
  readonly native: NativeSubscriptionDouble;
  readonly delivered: Event[][];
}

async function subscribed(): Promise<Subscribed> {
  const delivered: Event[][] = [];
  const subscription = await subscribeParcel(parcelWatcherDouble, WATCHED_DIR, (_err, events) => {
    delivered.push(events);
  });
  return { subscription, native: nativeSubscriptionOn(WATCHED_DIR), delivered };
}

function created(name: string): Event {
  return { type: 'create', path: join(WATCHED_DIR, name) };
}

async function deliverLive(watched: Subscribed): Promise<void> {
  await watched.native.deliver([created('before.md')]);
  expect(watched.delivered, 'live delivery').toEqual([[created('before.md')]]);
}

describe('releasing a subscription taken through subscribeParcel', () => {
  test('a batch the watcher delivers after the release reaches no consumer', async () => {
    const watched = await subscribed();
    await deliverLive(watched);

    await watched.subscription.unsubscribe();
    await watched.native.deliver([created('after.md')]);

    expect(watched.delivered).toEqual([[created('before.md')]]);
  });

  test('a batch the watcher delivers while its unsubscribe is in flight reaches no consumer', async () => {
    const watched = await subscribed();
    await deliverLive(watched);

    watched.native.deliverWhileReleasing([created('during.md')]);
    await watched.subscription.unsubscribe();

    expect(watched.native.nativeReleases(), 'unsubscribe calls').toBe(1);
    expect(watched.delivered).toEqual([[created('before.md')]]);
  });

  test('a release unsubscribes the watcher, and a second release asks for nothing more', async () => {
    const { subscription, native } = await subscribed();

    await subscription.unsubscribe();
    await subscription.unsubscribe();

    expect(native.nativeReleases(), 'unsubscribe calls').toBe(1);
  });

  test('a release settles when inotify reports the directory watch the kernel already dropped', async () => {
    const { subscription, native } = await subscribed();
    failNextNativeRelease(WATCHED_DIR, 'Unable to remove watcher: Invalid argument');

    await expect(subscription.unsubscribe()).resolves.toBeUndefined();
    expect(native.nativeReleases(), 'unsubscribe calls').toBe(1);
  });

  test('any other release failure rejects', async () => {
    const { subscription } = await subscribed();
    failNextNativeRelease(WATCHED_DIR, 'Unable to remove watcher: Bad file descriptor');

    await expect(subscription.unsubscribe()).rejects.toThrow(
      'Unable to remove watcher: Bad file descriptor',
    );
  });
});

describe('releasing a native subscription', () => {
  test.runIf(process.platform === 'linux')(
    'settles after a renamed folder holding a subfolder was deleted',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'ok-parcel-release-'));
      try {
        await mkdir(join(root, 'before', 'child'), { recursive: true });
        const seen: Event[] = [];
        const subscription = await subscribeParcel(
          await loadNativeWatcher(),
          root,
          (_err, events) => {
            seen.push(...events);
          },
        );
        const delivered = (type: Event['type'], name: string) =>
          expect
            .poll(
              () => seen.some((event) => event.type === type && event.path === join(root, name)),
              {
                timeout: 5_000,
              },
            )
            .toBe(true);
        await rename(join(root, 'before'), join(root, 'after'));
        await delivered('create', 'after');
        await rm(join(root, 'after'), { recursive: true });
        await delivered('delete', 'after');

        await expect(subscription.unsubscribe()).resolves.toBeUndefined();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
