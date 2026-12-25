export const ROUND_READS = {
  test: './assert-bundle-version.test.ts',
  reads: 'the browser bundle copied from the app, the CLI package version and the checker it runs',
  include: [
    'packages/app/**',
    'packages/cli/package.json',
    'packages/cli/scripts/assert-bundle-version.mjs',
  ],
  exclude: [
    'packages/app/tests/**',
    '**/*.test.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
    '**/*.e2e.{ts,tsx}',
    '**/*.md',
  ],
};
