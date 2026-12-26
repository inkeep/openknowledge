import { availableParallelism } from 'node:os';
import { defineConfig, type ViteUserConfig } from 'vitest/config';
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

export default defineConfig(appIntegrationVitestConfig);
