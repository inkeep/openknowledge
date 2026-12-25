import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { appBrowserVitestConfig, CHROMIUM_LAUNCH_ARGS } from '../../../../vitest.browser.config.ts';

const TOUCH_FIXTURE =
  'tests/foundation/fixtures/browser-guards/09-touch-screen-of-the-page.fixture.ts';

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
    browser: {
      ...appBrowserVitestConfig.test.browser,
      instances: [
        { browser: 'chromium', exclude: [TOUCH_FIXTURE] },
        {
          browser: 'chromium',
          name: 'chromium-touch',
          include: [TOUCH_FIXTURE],
          provider: playwright({
            launchOptions: { args: CHROMIUM_LAUNCH_ARGS },
            contextOptions: { hasTouch: true },
          }),
        },
      ],
    },
    fileParallelism: false,
    sequence: { sequencer: NumberedOrder },
  },
});
