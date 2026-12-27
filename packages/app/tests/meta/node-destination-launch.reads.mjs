export const ROUND_READS = {
  test: './node-destination-launch.test.ts',
  reads: 'Every Node destination fixture and the configuration and setup that reject DOM globals',
  roots: [
    'packages/app/tests/foundation/fixtures/*.node-fixture.ts',
    'packages/app/tests/foundation/fixtures/vitest.node-fixture.config.ts',
    'packages/app/tests/foundation/node-destination-setup.ts',
    'test-support/test-home.ts',
    'test-support/test-home.setup.ts',
    'test-support/no-net-connect.ts',
    'test-support/read-declarations.ts',
  ],
  include: ['package.json', 'packages/app/package.json', 'packages/app/postcss.config.ts'],
};
