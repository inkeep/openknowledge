export const ROUND_READS = {
  test: './no-net-connect-fixture-runner.test.ts',
  reads: 'The isolated and shared Vitest fixtures, their configurations and worker setup files',
  roots: [
    'test-support/fixtures/no-net-connect/no-net-connect.fixture.ts',
    'test-support/fixtures/no-net-connect/shared-worker-*.fixture.ts',
    'test-support/fixtures/no-net-connect/vitest.no-net-connect-fixture.config.ts',
    'test-support/fixtures/no-net-connect/vitest.shared-worker-fixture.config.ts',
    'test-support/no-net-connect.ts',
    'test-support/read-declarations.ts',
    'test-support/test-home.ts',
    'test-support/test-home.setup.ts',
  ],
  include: ['package.json', 'tsconfig.json'],
};
