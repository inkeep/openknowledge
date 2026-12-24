import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { appBrowserVitestConfig } from '../../../../vitest.browser.config.ts';

class NumberedOrder extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return files.toSorted((left, right) => left.moduleId.localeCompare(right.moduleId));
  }
}

export default defineConfig({
  ...appBrowserVitestConfig,
  root: fileURLToPath(new URL('../../../../', import.meta.url)),
  cacheDir: process.env.OK_BROWSER_GUARDS_CACHE_DIR,
  test: {
    ...appBrowserVitestConfig.test,
    include: ['tests/foundation/fixtures/browser-guards/*.fixture.ts'],
    browser: { ...appBrowserVitestConfig.test.browser, instances: [{ browser: 'chromium' }] },
    fileParallelism: false,
    sequence: { sequencer: NumberedOrder },
  },
});
