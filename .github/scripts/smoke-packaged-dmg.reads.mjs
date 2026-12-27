export const ROUND_READS = {
  test: './smoke-packaged-dmg.test.mjs',
  reads: 'The packaged smoke driver and the retry outcomes it reports to the promotion workflow',
  include: [
    'package.json',
    'packages/desktop/package.json',
    'packages/desktop/tsconfig.json',
    'tsconfig.json',
    '.github/workflows/select-beta-to-promote.yml',
  ],
  roots: [
    '.github/scripts/smoke-packaged-dmg.mjs',
    'packages/desktop/playwright.packaged.config.ts',
    'packages/desktop/tests/support/fixtures/final-failure-annotations/retry-outcomes.fixture-spec.ts',
    'test-support/playwright-final-failure-annotations.ts',
  ],
};
