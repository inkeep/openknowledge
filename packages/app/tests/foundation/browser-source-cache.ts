import type { Plugin } from 'vite';

const SOURCE_MODULE = /^\/(?:src|tests|@fs|node_modules)\//;

export const NO_COMPILED_CODE_CACHE_LAUNCH_ARG = '--v8-cache-options=none';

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
