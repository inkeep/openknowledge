export const ROUND_READS = {
  test: './cloud-cli-bundled.test.ts',
  reads:
    'the built command line it runs: both entries with everything they import, the bundler configs that build them, and the package file the stand-in background process reads its version from',
  roots: [
    'packages/cli/src/require-node.ts',
    'packages/cli/src/brain-bin.ts',
    'packages/cli/tsdown.brain.ts',
  ],
  include: ['packages/server/package.json'],
};
