import { existsSync, realpathSync, type Stats, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { CLI_NAME } from '@inkeep/openknowledge-core';

const statBundle: typeof statSync = process.versions.electron
  ? createRequire(import.meta.url)('node:original-fs').statSync
  : statSync;

export const BUNDLE_POLL_MS = 5_000;

export interface HostBundleWatch {
  check(): void;
  stop(): void;
}

export function npmCommandOf(
  cliEntry: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!existsSync(cliEntry)) return null;
  const modules = resolve(realpathSync.native(cliEntry), '../../../..');
  if (basename(modules) !== 'node_modules') return null;
  const windows = platform === 'win32';
  const name = windows ? `${CLI_NAME}.cmd` : CLI_NAME;
  const local = join(modules, '.bin');
  const global = windows ? dirname(modules) : resolve(modules, '../../bin');
  const folder =
    [local, global].find((bin) => existsSync(join(bin, name))) ??
    (existsSync(local) ? local : global);
  return join(folder, name);
}

export function readHostBundle(path: string): Stats | null | undefined {
  try {
    return statBundle(path, { throwIfNoEntry: false }) ?? null;
  } catch {
    return undefined;
  }
}

export function watchHostBundle(
  path: string,
  replaced: () => void,
  log: (message: string) => void,
  baseline?: Stats | null,
  removalReplaces = true,
): HostBundleWatch {
  let failureReported = false;
  const read = (): Stats | null | undefined => {
    const current = readHostBundle(path);
    if (current === undefined && !failureReported) log('host bundle inspection failed; will retry');
    failureReported = current === undefined;
    return current;
  };
  let previous = baseline === undefined ? read() : baseline;
  const check = () => {
    const current = read();
    if (current === undefined || (current === null && !removalReplaces)) return;
    if (previous === undefined) {
      previous = current;
      return;
    }
    if (current?.mtimeMs === previous?.mtimeMs && current?.ino === previous?.ino) return;
    previous = current;
    replaced();
  };
  const timer = setInterval(check, BUNDLE_POLL_MS);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
