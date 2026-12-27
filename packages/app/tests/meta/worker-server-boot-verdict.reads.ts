export const ROUND_READS = {
  test: './worker-server-boot-verdict.test.ts',
  reads:
    'the nested Playwright config and cases with everything they import, the reporter the config names, the worker-server owner the fixture starts, the server upload helper the fixtures import, and the package and TypeScript configuration its loader reads',
  roots: [
    'packages/app/tests/stress/_helpers/boot-verdict/**',
    'packages/app/tests/stress/_helpers/setup-non-result-reporter.ts',
    'packages/app/tests/stress/_helpers/worker-server-group-leader.cjs',
    'packages/app/tests/stress/_helpers/worker-server-lifetime.cjs',
    'packages/app/tests/stress/_helpers/worker-content-request-recorder.cjs',
  ],
  include: [
    'package.json',
    'packages/app/package.json',
    'packages/app/tsconfig.json',
    'packages/cli/tsconfig.json',
    'packages/core/tsconfig.json',
    'packages/server/package.json',
    'packages/server/src/v1-upload.test-helper.ts',
    'packages/server/tsconfig.json',
    'tsconfig.json',
  ],
};
