export const ROUND_READS = {
  test: './check-resolution-truth.test.ts',
  reads:
    'The declaration entry and its transitive imports checked for accidental core source imports',
  include: [
    'package.json',
    'packages/cli/tsconfig.build.json',
    'packages/cli/tsconfig.json',
    'tsconfig.json',
  ],
  roots: ['test-support/test-account-home.test-helper.ts', 'packages/cli/src/index.ts'],
};
