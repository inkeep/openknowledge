import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const LAST_TRY_WAIT_MS = 25_000;

test.describe.configure({ mode: 'parallel' });

const lastTryBegan = () => path.join(test.info().project.outputDir, 'last-try-began');

test('fails two tries, then the run stops during its last', async () => {
  if (test.info().retry < 2) throw new Error(`try ${test.info().retry} failed`);
  writeFileSync(lastTryBegan(), '');
  await new Promise<never>(() => {});
});

test.describe('a test with no retries', () => {
  test.describe.configure({ retries: 0 });

  test('reaches the failure limit once that last try runs', async () => {
    await expect.poll(() => existsSync(lastTryBegan()), { timeout: LAST_TRY_WAIT_MS }).toBe(true);
    throw new Error('the failure limit is reached');
  });
});
