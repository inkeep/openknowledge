import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  BRAIN_CHANGES,
  createFreshness,
  type Freshness,
  type FreshnessSource,
  maxAge,
  refetchOnReturn,
  stampFetch,
} from './return-refresh';
import { bindSystemChannel, type SystemChannelBinding } from './system-channel-liveness';

const MAX_AGE_MS = 60_000;

let connected = false;
let channel: SystemChannelBinding | null = null;

function bindChannel(): SystemChannelBinding {
  channel = bindSystemChannel(() => connected);
  return channel;
}

function sync(binding: SystemChannelBinding): void {
  connected = true;
  binding.live();
}

function loadedNow(source: FreshnessSource = BRAIN_CHANGES): Freshness {
  return createFreshness(source, stampFetch());
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  connected = false;
});

afterEach(() => {
  channel?.release();
  channel = null;
  vi.useRealTimers();
});

test('what a view loaded stays current only while the change channel has been synced since', () => {
  const neverLoaded = createFreshness(BRAIN_CHANGES);
  const loadedWithoutChannel = loadedNow();
  const due = (...views: Freshness[]) => views.map((view) => view.isDue());
  expect(due(neverLoaded, loadedWithoutChannel)).toEqual([true, true]);

  const binding = bindChannel();
  const loadedWhileConnecting = loadedNow();
  expect(due(neverLoaded, loadedWhileConnecting), 'connecting').toEqual([false, false]);

  sync(binding);
  const loaded = loadedNow();
  expect(due(neverLoaded, loadedWhileConnecting, loaded), 'synced').toEqual([true, true, false]);

  connected = false;
  const loadedWhileDown = loadedNow();
  expect(due(neverLoaded, loaded, loadedWhileDown), 'down').toEqual([false, false, false]);

  sync(binding);
  const loadedAgain = loadedNow();
  expect(due(loaded, loadedWhileDown, loadedAgain), 'synced again').toEqual([true, true, false]);

  binding.release();
  expect(due(loadedAgain), 'released').toEqual([true]);
});

test('a channel another one replaced no longer changes what is current', () => {
  const replaced = bindChannel();
  sync(replaced);
  sync(bindChannel());
  const loaded = loadedNow();

  replaced.live();
  replaced.release();

  expect(loaded.isDue()).toBe(false);
});

test.each([
  ['the change channel covers', BRAIN_CHANGES],
  ['only its age covers', maxAge(MAX_AGE_MS)],
])('data %s is due at once after a load failed or was invalidated, until it loads', (_, source) => {
  sync(bindChannel());
  const loaded = loadedNow(source);
  expect(loaded.isDue()).toBe(false);

  loaded.invalidate();
  expect(loaded.isDue()).toBe(true);
  loaded.confirm(stampFetch());
  expect(loaded.isDue()).toBe(false);
});

test('data only its age covers is due from its maximum age on, or once the clock was set back past its load', () => {
  vi.setSystemTime(10_000);
  const loaded = loadedNow(maxAge(MAX_AGE_MS));
  const dueAt = (now: number) => {
    vi.setSystemTime(now);
    return loaded.isDue();
  };

  expect(dueAt(10_000 + MAX_AGE_MS - 1)).toBe(false);
  expect(dueAt(10_000 + MAX_AGE_MS)).toBe(true);
  expect(dueAt(10_000 + 2 * MAX_AGE_MS)).toBe(true);
  expect(dueAt(9_999)).toBe(true);
});

test('a query is read again on return when its data is older than the last sync or was invalidated, and never while the channel is down', () => {
  const query = (dataUpdatedAt: number, isInvalidated = false) => ({
    state: { dataUpdatedAt, isInvalidated },
  });
  const beforeSync = query(1_000);
  const afterSync = query(3_000);
  const invalidated = query(3_000, true);
  const readAgain = () => [beforeSync, afterSync, invalidated].map(refetchOnReturn);
  expect(readAgain(), 'no channel').toEqual([true, true, true]);

  const binding = bindChannel();
  vi.setSystemTime(2_000);
  sync(binding);
  expect(readAgain(), 'synced').toEqual([true, false, true]);

  connected = false;
  expect(readAgain(), 'down').toEqual([false, false, false]);

  vi.setSystemTime(4_000);
  sync(binding);
  expect(readAgain(), 'synced again').toEqual([true, true, true]);
});
