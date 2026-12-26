import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

const APP_SRC = 'packages/app/src';
export const SCANNED = [`${APP_SRC}/**/*.{ts,tsx,mts,cts}`];
export const NOT_SCANNED = ['.d.ts', ...TEST_ONLY_SOURCE_SUFFIXES].map(
  (suffix) => `${APP_SRC}/**/*${suffix}`,
);

export const ROUND_READS = {
  test: './no-runtime-import-cycle.test.ts',
  reads:
    'every app source module that is neither test-only nor a declaration file, whose imports it follows, the list of test-only endings, and the settings that say where an import leads',
  include: [
    ...SCANNED,
    'packages/app/package.json',
    'packages/app/tsconfig.json',
    'tsconfig.json',
    'test-support/test-only-source-file.mjs',
  ],
  exclude: NOT_SCANNED,
};
