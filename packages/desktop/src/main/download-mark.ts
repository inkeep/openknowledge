import { type FileHandle, open, writeFile } from 'node:fs/promises';
import { errnoCode } from './errno-code.ts';
import { type RunTool, runTool } from './native-tool.ts';
import {
  type FileNumbers,
  LINK_FREE_OPEN_FLAGS,
  MOVED_AWAY,
  numbersOpenedAt,
  STAGE_OPEN_FLAGS,
} from './opened-file-real-path.ts';
import { readAtMost } from './read-at-most.ts';

const XATTR = '/usr/bin/xattr';
const QUARANTINE_ATTRIBUTE = 'com.apple.quarantine';
const ZONE_IDENTIFIER_STREAM = ':Zone.Identifier';
const ZONE_IDENTIFIER_MAX_BYTES = 4096;
const INTERNET_ZONE_RECORD = '[ZoneTransfer]\r\nZoneId=3\r\n';
const UNSUPPORTED_ON_WINDOWS: ReadonlySet<string> = new Set(['ENOTSUP', 'EINVAL']);
const UNSUPPORTED_ON_MAC: ReadonlySet<string> = new Set(['ENOTSUP', 'EPERM']);

export interface MarkedFile extends FileNumbers {
  readonly real: string;
}

type MarkFound =
  | { readonly kind: 'marked'; readonly mark: string }
  | { readonly kind: 'unmarked' }
  | { readonly kind: 'unsupported'; readonly code: string };

export type DownloadMarkRead =
  | MarkFound
  | { readonly kind: 'source-changed' }
  | {
      readonly kind: 'unreadable';
      readonly cause: 'source-path-unreadable' | 'download-mark-unreadable';
      readonly error: unknown;
    };

export const DOWNLOAD_MARK_TIMEOUT_MS = 10_000;

export interface DownloadMarks {
  read(file: MarkedFile, signal: AbortSignal): Promise<DownloadMarkRead>;
  write(path: string, mark: string, signal: AbortSignal): Promise<void>;
}

interface MarkStore {
  readonly openFlags: number;
  find(real: string, signal: AbortSignal): Promise<MarkFound>;
  write(path: string, mark: string, signal: AbortSignal): Promise<void>;
}

const UNMARKED = { kind: 'unmarked' } as const satisfies MarkFound;

function unsupportedAmong(codes: ReadonlySet<string>, error: unknown): MarkFound {
  const code = errnoCode(error);
  if (code === undefined || !codes.has(code)) throw error;
  return { kind: 'unsupported', code };
}

async function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([start(), aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const windowsMarks: MarkStore = {
  openFlags: STAGE_OPEN_FLAGS,
  async find(real) {
    let stream: FileHandle;
    try {
      stream = await open(`${real}${ZONE_IDENTIFIER_STREAM}`, 'r');
    } catch (error) {
      return errnoCode(error) === 'ENOENT'
        ? UNMARKED
        : unsupportedAmong(UNSUPPORTED_ON_WINDOWS, error);
    }
    try {
      const zone = await readAtMost(stream, ZONE_IDENTIFIER_MAX_BYTES);
      return { kind: 'marked', mark: zone?.toString('latin1') ?? INTERNET_ZONE_RECORD };
    } finally {
      await stream.close();
    }
  },
  write: (path, mark, signal) =>
    writeFile(`${path}${ZONE_IDENTIFIER_STREAM}`, mark, { encoding: 'latin1', signal }),
};

function macMarks(run: RunTool): MarkStore {
  return {
    openFlags: LINK_FREE_OPEN_FLAGS,
    async find(real, signal) {
      let names: string;
      try {
        names = await run(XATTR, [real], signal);
      } catch (error) {
        return unsupportedAmong(UNSUPPORTED_ON_MAC, error);
      }
      if (!names.split('\n').includes(QUARANTINE_ATTRIBUTE)) return UNMARKED;
      return {
        kind: 'marked',
        mark: await run(XATTR, ['-px', QUARANTINE_ATTRIBUTE, real], signal),
      };
    },
    async write(path, mark, signal) {
      await run(XATTR, ['-s', '-wx', QUARANTINE_ATTRIBUTE, mark, path], signal);
    },
  };
}

function markStoreOf(platform: NodeJS.Platform, run: RunTool): MarkStore | null {
  if (platform === 'win32') return windowsMarks;
  return platform === 'darwin' ? macMarks(run) : null;
}

export function volumeRefusesMarks(platform: NodeJS.Platform, error: unknown): boolean {
  const code = errnoCode(error);
  if (code === undefined) return false;
  if (platform === 'win32') return code === 'ENOENT' || UNSUPPORTED_ON_WINDOWS.has(code);
  return UNSUPPORTED_ON_MAC.has(code);
}

export function createDownloadMarks(
  options: { readonly platform?: NodeJS.Platform; readonly runTool?: RunTool } = {},
): DownloadMarks {
  const store = markStoreOf(options.platform ?? process.platform, options.runTool ?? runTool);
  return {
    async read(file, signal) {
      if (store === null) return UNMARKED;
      const read = await untilAborted(() => store.find(file.real, signal), signal).then(
        (found) => ({ found }),
        (error: unknown) => ({ error }),
      );
      signal.throwIfAborted();
      let named: FileNumbers;
      try {
        named = await untilAborted(() => numbersOpenedAt(file.real, store.openFlags), signal);
      } catch (error) {
        signal.throwIfAborted();
        return MOVED_AWAY.has(errnoCode(error) ?? '')
          ? { kind: 'source-changed' }
          : { kind: 'unreadable', cause: 'source-path-unreadable', error };
      }
      if (named.dev !== file.dev || named.ino !== file.ino) return { kind: 'source-changed' };
      return 'error' in read
        ? { kind: 'unreadable', cause: 'download-mark-unreadable', error: read.error }
        : read.found;
    },
    async write(path, mark, signal) {
      if (store === null) return;
      await untilAborted(() => store.write(path, mark, signal), signal);
    },
  };
}
