import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';

const MEASURED_CI_RUNNER_CPUS = 4;
const MEASURED_CI_PROCESSES = 6;

const isMeasuredCiRunner =
  Boolean(process.env.CI) &&
  process.platform === 'linux' &&
  availableParallelism() === MEASURED_CI_RUNNER_CPUS;

export default defineConfig(
  withSharedWorkers(
    {
      ...okVitestBase,
      test: {
        ...okVitestBase.test,
        ...(isMeasuredCiRunner ? { maxWorkers: MEASURED_CI_PROCESSES } : {}),
      },
    },
    {
      root: new URL('./', import.meta.url),
      pool: 'forks',
      isolated: ['src/runtime.test.ts'],
    },
  ),
);
