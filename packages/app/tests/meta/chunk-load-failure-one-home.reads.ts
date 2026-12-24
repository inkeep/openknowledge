import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

const APP_SOURCE = 'packages/app/src';

export const ROUND_READS = {
  test: './chunk-load-failure-one-home.test.ts',
  reads:
    'every app source .ts and .tsx file that is not test-only, which it searches for the messages a failed module download carries, and the test-only predicate it filters by',
  include: ['test-support/test-only-source-file.mjs', `${APP_SOURCE}/**/*.{ts,tsx}`],
  exclude: TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${APP_SOURCE}/**/*${suffix}`),
};
