import { vi } from 'vitest';

type Fs = typeof import('node:fs');
type FsPromises = typeof import('node:fs/promises');

const { chmodSync, utimesSync } = await vi.importActual<Fs>('node:fs');

const offTheDisk = new Set<unknown>();

const notFetched = () =>
  Object.assign(new Error('UNKNOWN: unknown error, read'), { code: 'UNKNOWN' });

export function withFilesOffTheDisk(fs: FsPromises) {
  const open: FsPromises['open'] = async (path, ...options) => {
    const handle = await fs.open(path, ...options);
    if (!offTheDisk.has(path)) return handle;
    const read = async () => {
      throw notFetched();
    };
    return Object.assign(handle, { read, readFile: read });
  };
  return { ...fs, default: { ...fs, open }, open };
}

export function withSyncReadsOffTheDisk(fs: Fs): Fs & { readonly default: Fs } {
  const opened = new Set<unknown>();
  const openSync: Fs['openSync'] = (path, ...options) => {
    const fd = fs.openSync(path, ...options);
    if (offTheDisk.has(path)) opened.add(fd);
    else opened.delete(fd);
    return fd;
  };
  const readFileSync = new Proxy(fs.readFileSync, {
    apply(read, self, args) {
      if (offTheDisk.has(args[0]) || opened.has(args[0])) throw notFetched();
      return Reflect.apply(read, self, args);
    },
  });
  const patched = { ...fs, openSync, readFileSync };
  return { ...patched, default: patched };
}

export const cannotDeny = process.platform === 'win32' || process.getuid?.() === 0;

export const notFetchedByWindows = {
  file: 'Windows has taken off the disk and cannot fetch',
  code: 'UNKNOWN',
  skip: false,
  close: (path: string) => {
    offTheDisk.add(path);
    utimesSync(path, new Date(), new Date());
  },
  reopen: (path: string) => void offTheDisk.delete(path),
} as const;

export const UNREADABLE_FILES = [
  {
    file: 'nobody may read',
    code: 'EACCES',
    skip: cannotDeny,
    close: (path: string) => chmodSync(path, 0o000),
    reopen: (path: string) => chmodSync(path, 0o644),
  },
  notFetchedByWindows,
] as const;
