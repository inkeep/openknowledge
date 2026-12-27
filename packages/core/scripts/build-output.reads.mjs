export const ROUND_READS = {
  test: './build-output.uncached.test.ts',
  reads: 'The build and output tasks copied into the cache fixture and the build script it runs',
  include: ['turbo.json', 'package.json', 'packages/core/package.json'],
  roots: ['packages/core/scripts/build-output.mjs'],
};
