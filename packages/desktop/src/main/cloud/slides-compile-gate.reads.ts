export const ROUND_READS = {
  test: './slides-compile-gate.test.ts',
  reads:
    'Loads workspace and server manifests and serves slides through the Slidev runner and payload',
  include: [
    'packages/desktop/package.json',
    'package.json',
    'packages/server/package.json',
    'packages/slidev-toolchain/package.json',
  ],
  roots: [
    'packages/slidev-toolchain/runner/native-preview.mjs',
    'packages/slidev-toolchain/runner/compile-gate.mjs',
    'packages/slidev-toolchain/payload.mjs',
  ],
};
