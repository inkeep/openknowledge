import type { Connect } from 'vite';

const PUBLIC_DIR_FILES: ReadonlySet<string> = new Set([
  '/favicon.svg',
  '/manifest.webmanifest',
  '/app-icon-192.png',
  '/app-icon-512.png',
  '/app-icon-maskable-512.png',
]);

function servedByViteDevServer(url: string): boolean {
  const path = url.split('?')[0] ?? '';
  const queryStart = url.indexOf('?');
  const query = queryStart >= 0 ? url.slice(queryStart) : '';
  const params = query ? new URLSearchParams(query) : null;
  return (
    path.startsWith('/@vite/') ||
    path.startsWith('/@fs/') ||
    path.startsWith('/@id/') ||
    path === '/@react-refresh' ||
    path.startsWith('/node_modules/') ||
    path.startsWith('/src/') ||
    PUBLIC_DIR_FILES.has(path) ||
    path === '/assets/preview-frame.html' ||
    params?.has('import') === true ||
    params?.has('html-proxy') === true
  );
}

export function routeAssets(
  assetMiddleware: Connect.NextHandleFunction,
): Connect.NextHandleFunction {
  return (req, res, next) =>
    servedByViteDevServer(req.url ?? '') ? next() : assetMiddleware(req, res, next);
}
