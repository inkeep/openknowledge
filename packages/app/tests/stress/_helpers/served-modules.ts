import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { APP_PACKAGE_ROOT } from './seed-key.ts';

export const E2E_PAGE_MODULES_URL = '/src/test-utils/e2e-page-modules.ts';

export function servedModuleRoute(source: string): (url: URL) => boolean {
  if (!existsSync(join(APP_PACKAGE_ROOT, source)))
    throw new Error(`${source} is not in the app, so the dev server serves no module for it`);
  return (url) => url.pathname === `/${source}`;
}
