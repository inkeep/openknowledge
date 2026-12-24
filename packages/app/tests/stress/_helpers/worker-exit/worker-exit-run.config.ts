import { join } from 'node:path';
import { defineConfig } from '@playwright/test';
import stock from '../../../../playwright.config.ts';
import { APP_PACKAGE_ROOT } from '../server-process.ts';

const runDir = process.env.OK_WORKER_EXIT_RUN_DIR;
if (!runDir) throw new Error('OK_WORKER_EXIT_RUN_DIR is required');

export default defineConfig({
  ...stock,
  testDir: import.meta.dirname,
  testMatch: /\.worker-exit-case\.ts$/,
  globalSetup: [stock.globalSetup ?? []].flat().map((path) => join(APP_PACKAGE_ROOT, path)),
  outputDir: join(runDir, 'test-results'),
  reporter: [['line']],
  retries: 0,
  workers: 1,
});
