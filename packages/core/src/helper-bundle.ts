import { accessSync, constants } from 'node:fs';
import { posix as pathPosix } from 'node:path';
import type { HostTrigger } from './background-host/state/host-state.ts';
import { type DesktopProductName, OK_CHANNEL_ENV, PRODUCT_NAME } from './constants/product.ts';

function helperBundleName(productName: string): string {
  return `${productName} Server.app`;
}

function helperExecutableName(productName: string): string {
  return `${productName} Helper`;
}

export const HELPER_BUNDLE_NAME = helperBundleName(PRODUCT_NAME);
export const HELPER_EXECUTABLE_NAME = helperExecutableName(PRODUCT_NAME);

export const SYSTEM_APP_LAUNCHER = '/usr/bin/open';

export function resolveHelperBundle(parentExecPath: string): string {
  return pathPosix.join(
    pathPosix.dirname(parentExecPath),
    '..',
    'Frameworks',
    helperBundleName(pathPosix.basename(parentExecPath)),
  );
}

export function resolveHelperBundleBinary(parentExecPath: string): string {
  return pathPosix.join(
    resolveHelperBundle(parentExecPath),
    'Contents',
    'MacOS',
    helperExecutableName(pathPosix.basename(parentExecPath)),
  );
}

export function helperBundleInApp(appContents: string, productName: string): string {
  return pathPosix.join(appContents, 'Frameworks', helperBundleName(productName));
}

export function enclosingAppBundle(execPath: string): string | null {
  return /^(.+?\.app)\/Contents\/(?:MacOS|Frameworks)\//.exec(execPath)?.[1] ?? null;
}

function isOnReadOnlyVolume(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EROFS';
  }
}

export function runsFromTemporaryPlace(
  execPath: string,
  onReadOnlyVolume: (path: string) => boolean = isOnReadOnlyVolume,
): boolean {
  const app = enclosingAppBundle(execPath);
  if (app === null) return false;
  if (/\/AppTranslocation\/[^/]+\/d\//.test(app)) return true;
  return app.startsWith('/Volumes/') && onReadOnlyVolume(app);
}

export interface HelperBundleStart {
  readonly bundle: string;
  readonly channel: DesktopProductName;
  readonly cliEntry: string;
  readonly trigger: HostTrigger;
  readonly cloudOrigin?: string | null | undefined;
  readonly logPath?: string;
  readonly startId?: string;
  readonly launchRequestId?: string | undefined;
}

export function helperBundleStartArgs(start: HelperBundleStart): string[] {
  return [
    '-g',
    '-n',
    '-a',
    start.bundle,
    '--env',
    'ELECTRON_RUN_AS_NODE=1',
    '--env',
    `${OK_CHANNEL_ENV}=${start.channel}`,
    ...(start.cloudOrigin === null
      ? ['--env', 'OK_DESKTOP_HOST_DEVICE=1', '--env', 'OK_CLOUD_ORIGIN=']
      : start.cloudOrigin
        ? ['--env', `OK_CLOUD_ORIGIN=${start.cloudOrigin}`]
        : []),
    ...(start.logPath === undefined ? [] : ['--stderr', start.logPath]),
    '--args',
    start.cliEntry,
    'host',
    '--host-kind',
    'app',
    '--trigger',
    start.trigger,
    ...(start.startId === undefined ? [] : ['--start-id', start.startId]),
    ...(start.launchRequestId === undefined ? [] : ['--launch-request-id', start.launchRequestId]),
  ];
}
