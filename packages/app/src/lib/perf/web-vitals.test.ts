import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getCollector } from './collector';
import { __resetWebVitalsForTests, initWebVitals } from './web-vitals';

describe('initWebVitals', () => {
  beforeEach(() => {
    getCollector()?.reset();
    __resetWebVitalsForTests();
  });

  afterEach(() => {
    __resetWebVitalsForTests();
  });

  test('repeated calls resolve without a browser', async () => {
    await expect(initWebVitals()).resolves.toBeUndefined();
    await expect(initWebVitals()).resolves.toBeUndefined();
    await expect(initWebVitals()).resolves.toBeUndefined();
  });
});
