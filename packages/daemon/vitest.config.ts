import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { partByDuration } from '../../test-support/duration-sequencer.ts';
import {
  COUNT_BUFFERS_IN_HEAP_LIMIT,
  okVitestBase,
  withSharedWorkers,
} from '../../test-support/vitest.base.ts';

// WARN: this cap of two governs every run that names no number of workers. In CI the whole job of this suite, its packed jobs and its selected files pass the planner's number (SUITES.daemon), and the Mac step for tests that no other job runs passes its cores; every other run, such as the other platform steps, takes the cap.
// Spread rather than inlined for the same reason the base does it: the
// flattened Vitest 4 pool knobs are not on the exported `InlineConfig` type.
const workerCap = { minWorkers: 1, maxWorkers: 2 };

const appSrcDir = fileURLToPath(new URL('../app/src/', import.meta.url));
const linguiMacroShim = fileURLToPath(
  new URL('../app/tests/lingui-macro-shim.tsx', import.meta.url),
);

export const DAEMON_ISOLATED_TEST_FILES: readonly string[] = ['vitest.config.test.ts'];

const shared = withSharedWorkers(
  {
    ...okVitestBase,
    resolve: {
      ...okVitestBase.resolve,
      alias: [
        { find: '@lingui/react/macro', replacement: linguiMacroShim },
        { find: '@lingui/core/macro', replacement: linguiMacroShim },
        { find: /^@\//, replacement: appSrcDir },
      ],
    },
    test: {
      ...okVitestBase.test,
      ...workerCap,
      execArgv: [...okVitestBase.test.execArgv, COUNT_BUFFERS_IN_HEAP_LIMIT],
    },
  },
  {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: DAEMON_ISOLATED_TEST_FILES,
  },
);

export default defineConfig({
  ...shared,
  test: { ...shared.test, ...partByDuration(new URL('./', import.meta.url)) },
});
