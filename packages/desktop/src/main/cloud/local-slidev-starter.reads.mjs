export const ROUND_READS = {
  test: './local-slidev-starter.uncached.test.ts',
  reads: 'The workspace preview runner and compiler payload that serve the slides',
  include: ['packages/server/package.json', 'packages/slidev-toolchain/package.json'],
  roots: [
    'packages/slidev-toolchain/runner/native-preview.mjs',
    'packages/slidev-toolchain/payload.mjs',
  ],
};
