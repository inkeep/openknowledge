import { posix, win32 } from 'node:path';
import {
  DESKTOP_VARIANT,
  DESKTOP_VARIANTS,
  type DesktopVariantName,
} from '../shared/desktop-variant.ts';

export function wrapperPathInBundle(
  executablePath: string,
  platform: 'darwin' | 'win32' | 'linux' | string = process.platform,
): string {
  if (platform === 'win32') {
    return win32.join(
      win32.dirname(executablePath),
      'resources',
      'cli',
      'bin',
      `${DESKTOP_VARIANT.cliCommandName}.cmd`,
    );
  }
  if (platform === 'linux') {
    return posix.join(posix.dirname(executablePath), 'resources', 'cli', 'bin', 'ok.sh');
  }
  const bundleRoot = executablePath.replace(/\/Contents\/MacOS\/.*$/, '');
  return posix.join(bundleRoot, 'Contents', 'Resources', 'cli', 'bin', 'ok.sh');
}

export function bundledCliEntry(
  resourcesPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return (platform === 'win32' ? win32 : posix).join(resourcesPath, 'cli', 'dist', 'cli.mjs');
}

export function appBundleRootFromExecutable(
  executablePath: string,
  platform: 'darwin' | 'win32' | 'linux' | string = process.platform,
): string {
  if (platform === 'win32') return win32.dirname(executablePath);
  if (platform === 'darwin') {
    const bundleRoot = executablePath.replace(/\/Contents\/MacOS\/[^/]+$/, '');
    if (bundleRoot !== executablePath) return bundleRoot;
  }
  return posix.dirname(executablePath);
}

export function commandWrapperPathInBundle(
  executablePath: string,
  variant: DesktopVariantName,
  platform: string = process.platform,
): string {
  const legacy = wrapperPathInBundle(executablePath, platform);
  return platform === 'darwin'
    ? posix.join(posix.dirname(legacy), `${DESKTOP_VARIANTS[variant].cliCommandName}.sh`)
    : legacy;
}

const COMMAND_WRAPPER_IN_ANY_BUNDLE =
  /[\\/](?:Contents[\\/]Resources|resources)[\\/]cli[\\/]bin[\\/](?:ok|open-?knowledge(?:-[a-z0-9]+)*)\.sh$/;

export function isCommandWrapperInAnyBundle(path: string): boolean {
  return COMMAND_WRAPPER_IN_ANY_BUNDLE.test(path);
}
