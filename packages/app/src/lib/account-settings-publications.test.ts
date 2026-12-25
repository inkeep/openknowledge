import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { isolateBroadcastChannels } from '@/test-utils/broadcast-channels.test-helper';
import {
  publishAccountSettings,
  watchAccountSettingsPublications,
} from './account-settings-publications';

beforeEach(isolateBroadcastChannels);
afterEach(() => {
  vi.unstubAllGlobals();
});

test('a listener receives publications until it stops watching', async () => {
  const stopped = vi.fn();
  const watching = vi.fn();
  const stop = watchAccountSettingsPublications(stopped);
  onTestFinished(stop);
  onTestFinished(watchAccountSettingsPublications(watching));

  publishAccountSettings();
  await expect.poll(() => [stopped.mock.calls.length, watching.mock.calls.length]).toEqual([1, 1]);
  stop();
  publishAccountSettings();

  await expect.poll(() => watching.mock.calls.length).toBe(2);
  expect(stopped).toHaveBeenCalledOnce();
});
