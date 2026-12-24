import { isUnderCloudPagesPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import sirv, { type RequestHandler } from 'sirv';
import { createShellHeaderSetter } from './shell-csp.ts';

function lookUpColonsLiterally(serve: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const { url } = req;
    if (!url?.includes(':')) return serve(req, res, next);
    req.url = url.replaceAll(':', '%3A');
    return serve(
      req,
      res,
      next &&
        (() => {
          req.url = url;
          next();
        }),
    );
  };
}

export function createShellServeMiddleware(
  distDir: string,
  options?: { single?: boolean },
): RequestHandler {
  const shared = {
    etag: true,
    dev: true,
    setHeaders: createShellHeaderSetter(distDir),
  };
  const single = options?.single ?? true;
  const serve = sirv(distDir, { ...shared, single });
  if (!single) return lookUpColonsLiterally(serve);
  const pages = sirv(distDir, { ...shared, single: true, ignores: false });
  return lookUpColonsLiterally((req, res, next) =>
    (isUnderCloudPagesPath(req.url ?? '') ? pages : serve)(req, res, next),
  );
}
