import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

export const ROUND_READS = {
  test: './brain-shell.import-graph.test.ts',
  reads:
    'all that the shell loads, where Hocuspocus and tiptap have no place, and all that the save module loads, where they do; both reach packages/core by package name, which the read closure does not follow, so its sources are listed whole',
  roots: ['packages/server/src/bash/brain-shell.ts', 'packages/server/src/bash/commit-staged.ts'],
  include: ['packages/core/src/**'],
  exclude: TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/core/**/*${suffix}`),
};
