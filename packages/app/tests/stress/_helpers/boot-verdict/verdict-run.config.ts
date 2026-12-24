import { join } from 'node:path';
import { defineConfig } from '@playwright/test';
import stock from '../../../../playwright.config.ts';

const runDir = process.env.OK_BOOT_VERDICT_RUN_DIR;
if (runDir === undefined) throw new Error('OK_BOOT_VERDICT_RUN_DIR is required');

export default defineConfig({
  ...stock,
  testDir: import.meta.dirname,
  testMatch: /\.verdict-case\.ts$/,
  globalSetup: [],
  globalTimeout: 60_000,
  workers: 1,
  retries: 1,
  reporter: [
    ...(Array.isArray(stock.reporter) ? stock.reporter : []),
    ['json', { outputFile: join(runDir, 'results.json') }],
  ],
});
