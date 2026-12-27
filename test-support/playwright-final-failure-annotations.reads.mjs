export const ROUND_READS = {
  test: './playwright-final-failure-annotations.uncached.test.ts',
  reads: 'The retry outcomes run with the app and desktop Playwright configurations',
  roots: [
    'test-support/owner-lifeline.ts',
    'packages/desktop/tests/support/fixtures/final-failure-annotations/retry-outcomes.fixture-spec.ts',
    'packages/app/playwright.config.ts',
    'packages/desktop/playwright.config.ts',
    'packages/desktop/playwright.packaged.config.ts',
    'test-support/playwright-final-failure-annotations.ts',
  ],
  include: [
    'packages/app/package.json',
    'packages/app/tsconfig.json',
    'package.json',
    'packages/desktop/package.json',
    'packages/desktop/tsconfig.json',
    'tsconfig.json',
  ],
};
