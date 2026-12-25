import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

export const ROUND_READS = {
  test: './brain-shell.lazy-load.test.ts',
  reads:
    'all that the shell loads before its first command, where just-bash has no place; it reaches packages/core by package name, which the read closure does not follow, so its sources are listed whole',
  roots: ['packages/server/src/bash/brain-shell.ts'],
  include: ['packages/core/src/**'],
  exclude: TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/core/**/*${suffix}`),
};
