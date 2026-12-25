export const ROUND_READS = {
  test: './cloud-cli-bundled.test.ts',
  reads:
    'the built command line it runs: both entries with everything they import, and the bundler configs that build them',
  roots: [
    'packages/cli/src/require-node.ts',
    'packages/cli/src/brain-bin.ts',
    'packages/cli/tsdown.brain.ts',
  ],
};
