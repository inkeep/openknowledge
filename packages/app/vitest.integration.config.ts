import { defineConfig, type ViteUserConfig } from 'vitest/config';
import { appVitestConfig } from './vitest.config.ts';

export const WORKER_LIFETIME_TESTS = ['tests/meta/worker-server-lifetime.test.ts'];

export const appIntegrationVitestConfig = {
  ...appVitestConfig,
  test: {
    ...appVitestConfig.test,
    include: ['tests/integration/**/*.test.ts?(x)', 'tests/meta/**/*.test.ts?(x)'],
    exclude: [
      ...appVitestConfig.test.exclude,
      '**/per-session-um-perf.test.ts',
      ...WORKER_LIFETIME_TESTS,
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    ...(process.env.CI === 'true' && { maxWorkers: 4 }),
  },
} satisfies ViteUserConfig;

export default defineConfig(appIntegrationVitestConfig);
