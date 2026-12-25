import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../../test-support/test-only-source-file.mjs';

export const ROUND_READS = {
  test: './definitions.test.ts',
  reads:
    'all that a plain Node process loads for the tool definitions, which the test compares with the files that may be among it; it reaches packages/core by package name, which the read closure does not follow, so its sources are listed whole',
  roots: ['packages/server/src/mcp/brain/definitions.ts'],
  include: ['packages/core/src/**'],
  exclude: TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/core/**/*${suffix}`),
};
