import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { FetchApiConfigResult } from './api-config';
import {
  type CloudReleaseFloorReason,
  type CloudReleaseFloorVerdict,
  isAppUpdateRequired,
  reportAppUpdateRequired,
  resetAppUpdateRequiredForTests,
} from './app-update-required';
import { loadCloudBrainConfig, RELEASE_FLOOR_REREAD_MS } from './use-collab-url';

const APP_VERSION = '0.84.1-cloud.1861';

function warnings(): unknown[] {
  return vi.mocked(console.warn).mock.calls.flatMap(([line]) => {
    try {
      return [JSON.parse(String(line))];
    } catch {
      return [];
    }
  });
}

const CLOUD_COLLAB = 'wss://ok.example.com/brains/b1058f9d-ef68-4ce4-88f1-02eab6d09ae4/collab';
const configured: FetchApiConfigResult = {
  status: 'ok',
  config: { collabUrl: CLOUD_COLLAB, previewUrl: null, port: 0, singleFile: false },
};

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  resetAppUpdateRequiredForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('entering the update-required state', () => {
  test('records once which signal required the update', () => {
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: APP_VERSION });
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.0.1' });
    expect(isAppUpdateRequired()).toBe(true);
    expect(warnings()).toEqual([
      {
        event: 'ok-app-update-required',
        source: 'client-outdated',
        appVersion: APP_VERSION,
      },
    ]);
  });
});

describe('cloud config load with a release floor', () => {
  const failingConfig = vi.fn(
    async (): Promise<FetchApiConfigResult> => ({ status: 'error', code: 404 }),
  );
  const outdated: CloudReleaseFloorVerdict = {
    kind: 'outdated',
    reason: {
      source: 'release-floor',
      appVersion: APP_VERSION,
      minAppVersion: '0.85.0',
    } satisfies CloudReleaseFloorReason,
  };

  function fakeTimers(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    failingConfig.mockClear();
  }

  test.each([
    ['before', 0, 1_000],
    ['after', 1_000, 0],
  ])(
    'an app below the floor requires the update and still loads its config when the floor answers %s it',
    async (_order, floorDelay, configDelay) => {
      fakeTimers();
      const later = <T>(value: T, delay: number) =>
        new Promise<T>((resolve) => {
          setTimeout(() => resolve(value), delay);
        });
      const states: Array<string | null> = [];
      const handle = loadCloudBrainConfig(
        () => later(configured, configDelay),
        (state) => states.push(state.collabUrl),
        () => later<CloudReleaseFloorVerdict>(outdated, floorDelay),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      expect(isAppUpdateRequired()).toBe(true);
      expect(states).toEqual([CLOUD_COLLAB]);
      handle.cancel();
    },
  );

  test.for([
    { over: 'with no collab URL', live: undefined },
    { over: 'over a live collab URL', live: CLOUD_COLLAB },
  ])(
    'while the config keeps failing $over, the floor is read again at most once a minute',
    async ({ live }) => {
      fakeTimers();
      const verdicts: CloudReleaseFloorVerdict[] = [
        { kind: 'unknown' },
        { kind: 'unknown' },
        outdated,
      ];
      const readFloor = vi.fn(async () => verdicts.shift() ?? { kind: 'unknown' as const });
      const handle = loadCloudBrainConfig(failingConfig, undefined, readFloor, live);
      await vi.advanceTimersByTimeAsync(0);
      expect(readFloor).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(RELEASE_FLOOR_REREAD_MS - 1);
      expect(readFloor).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(readFloor).toHaveBeenCalledTimes(2);
      expect(isAppUpdateRequired()).toBe(false);
      await vi.advanceTimersByTimeAsync(RELEASE_FLOOR_REREAD_MS);
      expect(readFloor).toHaveBeenCalledTimes(3);
      expect(isAppUpdateRequired()).toBe(true);
      await vi.advanceTimersByTimeAsync(5 * RELEASE_FLOOR_REREAD_MS);
      expect(readFloor).toHaveBeenCalledTimes(3);
      handle.cancel();
    },
  );

  test('while the config keeps failing, a floor read the background process could not send is read again a minute later', async () => {
    fakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const readFloor = vi
      .fn<() => Promise<CloudReleaseFloorVerdict>>()
      .mockRejectedValueOnce(new Error('The background process is not available.'))
      .mockResolvedValue(outdated);
    const handle = loadCloudBrainConfig(failingConfig, undefined, readFloor);
    await vi.advanceTimersByTimeAsync(0);
    expect(readFloor).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RELEASE_FLOOR_REREAD_MS - 1);
    expect(readFloor).toHaveBeenCalledTimes(1);
    expect(isAppUpdateRequired()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(readFloor).toHaveBeenCalledTimes(2);
    expect(isAppUpdateRequired()).toBe(true);
    handle.cancel();
  });

  test('a supported answer is final for the load', async () => {
    fakeTimers();
    const readFloor = vi.fn(async (): Promise<CloudReleaseFloorVerdict> => ({ kind: 'supported' }));
    const handle = loadCloudBrainConfig(failingConfig, undefined, readFloor);
    await vi.advanceTimersByTimeAsync(10 * RELEASE_FLOOR_REREAD_MS);
    expect(readFloor).toHaveBeenCalledOnce();
    expect(failingConfig.mock.calls.length).toBeGreaterThan(10);
    handle.cancel();
  });

  test.for([
    { floor: 'answers unknown', ends: 'before', floorDelay: 0, configDelay: 1_000 },
    { floor: 'answers unknown', ends: 'after', floorDelay: 1_000, configDelay: 0 },
    { floor: 'could not be sent', ends: 'before', floorDelay: 0, configDelay: 1_000 },
    { floor: 'could not be sent', ends: 'after', floorDelay: 1_000, configDelay: 0 },
  ] as const)(
    'once the config loads, a floor read that $floor and ends $ends it is not repeated',
    async ({ floor, floorDelay, configDelay }) => {
      fakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const later = <T>(value: T, delay: number) =>
        new Promise<T>((resolve) => {
          setTimeout(() => resolve(value), delay);
        });
      const readFloor = vi.fn(async (): Promise<CloudReleaseFloorVerdict> => {
        await later(null, floorDelay);
        if (floor === 'could not be sent')
          throw new Error('The background process is not available.');
        return { kind: 'unknown' };
      });
      const loads = vi.fn(() => later(configured, configDelay));
      const states: (string | null)[] = [];
      const handle = loadCloudBrainConfig(
        loads,
        (state) => states.push(state.collabUrl),
        readFloor,
      );
      await vi.advanceTimersByTimeAsync(10 * RELEASE_FLOOR_REREAD_MS);
      expect(states).toEqual([CLOUD_COLLAB]);
      expect(readFloor).toHaveBeenCalledOnce();
      handle.cancel();
    },
  );

  test('cancelling the load stops reading the floor', async () => {
    fakeTimers();
    const readFloor = vi.fn(async (): Promise<CloudReleaseFloorVerdict> => ({ kind: 'unknown' }));
    const handle = loadCloudBrainConfig(failingConfig, undefined, readFloor);
    await vi.advanceTimersByTimeAsync(0);
    handle.cancel();
    await vi.advanceTimersByTimeAsync(10 * RELEASE_FLOOR_REREAD_MS);
    expect(readFloor).toHaveBeenCalledOnce();
  });

  test('a Cloud brain opened once an update is required still loads its config, for its read-only pages', async () => {
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: APP_VERSION });
    const states: Array<string | null> = [];
    const handle = loadCloudBrainConfig(
      async () => configured,
      (state) => states.push(state.collabUrl),
    );
    await vi.waitFor(() => expect(states).toEqual([CLOUD_COLLAB]));
    handle.cancel();
  });
});
