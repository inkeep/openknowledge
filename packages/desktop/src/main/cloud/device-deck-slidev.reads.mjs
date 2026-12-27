export const ROUND_READS = {
  test: './device-deck-slidev.uncached.test.ts',
  reads: 'The installed compiler and verifier used by the device preview',
  include: [
    'packages/server/package.json',
    'packages/slidev-toolchain/package.json',
    'packages/slidev-toolchain/plugin/package-lock.json',
    'packages/slidev-toolchain/plugin/package.json',
  ],
  roots: [
    'packages/slidev-toolchain/runner/native-preview.mjs',
    'packages/slidev-toolchain/payload.mjs',
    'packages/slidev-toolchain/runner/verify.mjs',
  ],
};
