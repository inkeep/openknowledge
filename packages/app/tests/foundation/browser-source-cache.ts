import type { Plugin } from 'vite';

const SOURCE_MODULE = /^\/(?:src|tests|@fs|node_modules)\//;

export const NO_COMPILED_CODE_CACHE_LAUNCH_ARG = '--v8-cache-options=none';

const MEBIBYTE = 1024 * 1024;

// UPSTREAM(playwright@1.66.1): its Chromium reads only the last --enable-features, so this repeats the two that Playwright passes; on Linux it keeps 15 MiB of scripts in memory for the next page, about what one test file loads, and these sizes on macOS and Windows.
export const KEEP_MODULES_IN_MEMORY_LAUNCH_ARG = `--enable-features=${[
  'CDPScreenshotNewSurface',
  'SkipListAccountsWithoutGaiaCookies',
  `MemoryCacheStrongReference:memory_cache_strong_ref_total_size_threshold/${200 * MEBIBYTE}/memory_cache_strong_ref_resource_size_threshold/${100 * MEBIBYTE}`,
].join(',')}`;

export function cacheSourceModulesForRun(): Plugin {
  return {
    name: 'ok:cache-source-modules-for-run',
    configureServer(server) {
      const filesCanChange = server.config.server.watch !== null;
      if (filesCanChange) return;
      server.middlewares.use((request, response, next) => {
        if (request.url !== undefined && SOURCE_MODULE.test(request.url)) {
          const setHeader = response.setHeader.bind(response);
          response.setHeader = (name, value) =>
            setHeader(
              name,
              name.toLowerCase() === 'cache-control' ? 'public,max-age=31536000,immutable' : value,
            );
        }
        next();
      });
    },
  };
}
