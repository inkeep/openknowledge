import type { Plugin } from 'vite';

const INLINE_SOURCE_MAP = '\n//# sourceMappingURL=data:application/json;base64,';

function withoutInlineSourceMap(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  const start = body.lastIndexOf(INLINE_SOURCE_MAP);
  return start === -1 ? body : body.slice(0, start);
}

export function keepSourceMapsOnTheServerForRun(): Plugin {
  return {
    name: 'ok:keep-source-maps-on-the-server-for-run',
    configureServer(server) {
      const filesCanChange = server.config.server.watch !== null;
      if (filesCanChange) return;
      server.middlewares.use((_request, response, next) => {
        const { end } = response;
        response.end = (body?: unknown, ...rest: unknown[]) =>
          Reflect.apply(end, response, [withoutInlineSourceMap(body), ...rest]);
        next();
      });
    },
  };
}
