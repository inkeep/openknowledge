import { availableParallelism } from 'node:os';
import { defineConfig, type ViteUserConfig } from 'vitest/config';
import { withSharedWorkers } from '../../test-support/vitest.base.ts';
import { appVitestConfig } from './vitest.config.ts';

export const appIntegrationVitestConfig = {
  ...appVitestConfig,
  test: {
    ...appVitestConfig.test,
    include: ['tests/integration/**/*.test.ts?(x)', 'tests/meta/**/*.test.ts?(x)'],
    exclude: [...appVitestConfig.test.exclude, '**/per-session-um-perf.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    ...(process.env.CI === 'true' && { maxWorkers: availableParallelism() >= 8 ? 11 : 4 }),
  },
} satisfies ViteUserConfig;

export default defineConfig(
  withSharedWorkers(appIntegrationVitestConfig, {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: [
      'tests/integration/activity-log.test.ts',
      'tests/integration/asset-move-rerenders-embeds.test.ts',
      'tests/integration/loss-capture-ring.test.ts',
      'tests/integration/server-authority-registry.test.ts',
      'tests/integration/test-script-invariants.test.ts',
      'tests/integration/vite-worker-cachedir-isolation.test.ts',
    ],
    freshModules: true,
  }),
);
