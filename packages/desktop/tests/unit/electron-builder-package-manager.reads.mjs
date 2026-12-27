export const ROUND_READS = {
  test: './electron-builder-package-manager.uncached.test.mjs',
  reads:
    'The workspace definition and both package manager declarations used by the desktop builder',
  include: ['pnpm-workspace.yaml', 'package.json', 'packages/desktop/package.json'],
  roots: ['test-support/test-account-home.test-helper.ts'],
};
