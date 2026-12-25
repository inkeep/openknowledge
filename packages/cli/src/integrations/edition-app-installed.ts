import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DesktopProduct, desktopWindowsInstallDirNames } from '@inkeep/openknowledge-core';
import { NPM_PACKAGE } from '../npm-package.ts';

interface EditionAppHost {
  readonly home: string;
  readonly systemRoot?: string;
  readonly platform: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function editionAppInstalled(product: DesktopProduct, host: EditionAppHost): boolean {
  return appResources(product, host).some((resources) => bundlesThisCli(resources));
}

function appResources(
  product: DesktopProduct,
  { home, systemRoot = '/', platform, env }: EditionAppHost,
): string[] {
  switch (platform) {
    case 'darwin':
      return [systemRoot, home].map((root) =>
        join(root, 'Applications', `${product.productName}.app`, 'Contents', 'Resources'),
      );
    case 'win32': {
      const localAppData = env?.LOCALAPPDATA;
      return localAppData === undefined
        ? []
        : desktopWindowsInstallDirNames(product).map((dir) =>
            join(localAppData, 'Programs', dir, 'resources'),
          );
    }
    default:
      return [join(systemRoot, 'opt', product.productName, 'resources')];
  }
}

function bundlesThisCli(resources: string): boolean {
  try {
    const text = readFileSync(join(resources, 'cli', 'package.json'), 'utf8');
    return (JSON.parse(text) as { readonly name?: unknown }).name === NPM_PACKAGE;
  } catch {
    return false;
  }
}
