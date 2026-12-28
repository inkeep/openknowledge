import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

type Fs = typeof import('node:fs');
type FsPromises = typeof import('node:fs/promises');

const { chmodSync, utimesSync } = await vi.importActual<Fs>('node:fs');

export const dataless = new Map<unknown, () => Promise<never>>();
const files = new Map<number, string>();

export class Download extends EventEmitter {
  readonly path: string;
  readonly signal: AbortSignal;
  constructor(fd: number, signal: AbortSignal) {
    super();
    this.signal = signal;
    const path = files.get(fd);
    if (!path) throw new Error('Download did not receive an online-only file');
    this.path = path;
  }
  readonly kill = vi.fn(() => this.emit('close', null));
  unref() {}
}

export const downloads: Download[] = [];
export const inline = new Set<unknown>();
const offTheDisk = new Set<unknown>();

const notFetched = () =>
  Object.assign(new Error('UNKNOWN: unknown error, read'), { code: 'UNKNOWN' });

export function withFilesOffTheDisk(fs: FsPromises) {
  const open: FsPromises['open'] = async (path, ...options) => {
    const handle = await fs.open(path, ...options);
    const blocked = dataless.get(path);
    if (blocked || inline.has(path)) {
      const stat = new Proxy(handle.stat, {
        async apply(stat, self, args) {
          const info = await Reflect.apply(stat, self, args);
          if (blocked && typeof info.mtimeNs === 'bigint') info.mtimeNs += 119n;
          return Object.assign(info, { blocks: 0n });
        },
      });
      if (!blocked) return Object.assign(handle, { stat });
      files.set(handle.fd, String(path));
      const createReadStream = () => {
        void blocked().catch(() => undefined);
        throw new Error('Read before download');
      };
      return Object.assign(handle, { stat, read: blocked, readFile: blocked, createReadStream });
    }
    if (!offTheDisk.has(path)) return handle;
    const read = async () => {
      throw notFetched();
    };
    return Object.assign(handle, { read, readFile: read });
  };
  const readFile = new Proxy(fs.readFile, {
    apply: (read, self, args) => dataless.get(args[0])?.() ?? Reflect.apply(read, self, args),
  });
  return { ...fs, default: { ...fs, open, readFile }, open, readFile };
}

export function withSyncReadsOffTheDisk(fs: Fs): Fs & { readonly default: Fs } {
  const opened = new Set<unknown>();
  const online = new Map<unknown, () => Promise<never>>();
  const openSync: Fs['openSync'] = (path, ...options) => {
    const fd = fs.openSync(path, ...options);
    if (offTheDisk.has(path)) opened.add(fd);
    else opened.delete(fd);
    const blocked = dataless.get(path);
    if (blocked) online.set(fd, blocked);
    else online.delete(fd);
    return fd;
  };
  const readSync = new Proxy(fs.readSync, {
    apply(read, self, args) {
      const blocked = online.get(args[0]);
      if (blocked === undefined) return Reflect.apply(read, self, args);
      void blocked().catch(() => undefined);
      throw new Error('Read before download');
    },
  });
  const readFileSync = new Proxy(fs.readFileSync, {
    apply(read, self, args) {
      if (offTheDisk.has(args[0]) || opened.has(args[0])) throw notFetched();
      return Reflect.apply(read, self, args);
    },
  });
  const patched = { ...fs, openSync, readFileSync, readSync };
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
