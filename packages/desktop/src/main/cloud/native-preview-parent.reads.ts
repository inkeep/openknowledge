export const ROUND_READS = {
  test: './native-preview-parent.uncached.test.ts',
  reads: 'Launches the Slidev preview runner and loads the workspace compiler payload',
  include: ['packages/slidev-toolchain/package.json'],
  roots: [
    'packages/slidev-toolchain/runner/native-preview.mjs',
    'packages/slidev-toolchain/runner/compile-gate.mjs',
    'packages/slidev-toolchain/payload.mjs',
  ],
};
