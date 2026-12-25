import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, expect, test } from 'vitest';
import {
  __resetUploadLimitsForTests,
  getUploadLimits,
  setUploadLimits,
  subscribeToUploadLimits,
} from './upload-limits-store';

afterEach(__resetUploadLimitsForTests);

test('a view hears of every upload limit the server changes, not of the same limits again, until it stops listening', () => {
  setUploadLimits(CLOUD_UPLOAD_LIMITS);
  let heard = 0;
  const stop = subscribeToUploadLimits(() => {
    heard += 1;
  });

  setUploadLimits({ ...CLOUD_UPLOAD_LIMITS });
  expect(heard).toBe(0);

  let limits = CLOUD_UPLOAD_LIMITS;
  for (const limit of ['maxSize', 'singlePartMaxSize', 'partSize', 'maxConcurrentParts'] as const) {
    limits = { ...limits, [limit]: limits[limit] + 1 };
    setUploadLimits(limits);
  }
  expect(getUploadLimits()).toEqual(limits);
  expect(heard).toBe(4);

  stop();
  setUploadLimits(undefined);
  expect(heard).toBe(4);
});
