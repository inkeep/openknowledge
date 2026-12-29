import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

export const ROUND_READS = {
  test: './uninstall-module-graph.test.ts',
  reads:
    'the bundle of the uninstall window, where the editor, the server and the shared-document libraries have no place, and that of the editor module which the test adds to see its rule fire: all that both load, with the styles, pictures and settings the bundler reads for them. Both reach packages/core by package name, which the read closure does not follow, so its sources are listed whole',
  roots: ['packages/app/src/uninstall/main.tsx', 'packages/app/src/editor/provider-pool.ts'],
  include: [
    'packages/app/{lingui,postcss}.config.ts',
    'packages/app/package.json',
    'packages/app/src/**/*.{css,png,svg}',
    'packages/app/src/build/group-focus.ts',
    'packages/app/src/uninstall/**',
    'packages/core/src/**',
  ],
  exclude: TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/core/**/*${suffix}`),
};
