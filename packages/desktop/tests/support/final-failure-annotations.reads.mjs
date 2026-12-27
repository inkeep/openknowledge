export const ROUND_READS = {
  test: './final-failure-annotations.test.ts',
  reads: 'The Playwright cases, setup and reporters used to check failure annotations',
  roots: [
    'packages/desktop/tests/support/fixtures/final-failure-annotations/playwright.config.ts',
    'packages/desktop/tests/support/fixtures/final-failure-annotations/{always-fails,helper-fails,two-errors,flaky,passes,serial-group,stopped-before-retry,stopped-during-retry,long-title,teardown-fails,hangs}.fixture-spec.ts',
    'packages/desktop/tests/support/fixtures/final-failure-annotations/failing-global-setup.ts',
    'packages/desktop/tests/support/fixtures/final-failure-annotations/global-timeout-once-hanging.ts',
  ],
  include: [
    'package.json',
    'packages/desktop/package.json',
    'packages/desktop/tsconfig.json',
    'tsconfig.json',
  ],
};
