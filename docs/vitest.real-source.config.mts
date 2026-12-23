import { fumadocsMdx } from 'fumadocs-mdx/vite';
import { defineConfig } from 'vitest/config';
import { okVitestBase } from '../test-support/vitest.base.ts';
import docsConfig from './vitest.config.ts';

export default defineConfig({
  ...docsConfig,
  plugins: [...okVitestBase.plugins, ...fumadocsMdx()],
  test: {
    ...docsConfig.test,
    fsModuleCache: false,
    exclude: okVitestBase.test.exclude,
    include: ['src/**/*.real-source.test.ts'],
  },
});
