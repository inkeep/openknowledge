import { randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { sleep } from '../utils/sleep.ts';
import { boundedErrnoCode } from './cause-code.ts';

export interface WithFileLockOptions {
  timeoutMs?: number;
  retryIntervalMs?: number;
  staleThresholdMs?: number;
  onWarn?: (message: string, context: Record<string, unknown>) => void;
}

export const FILE_LOCK_TIMEOUT_CODE = 'LOCK_TIMEOUT';

export const FILE_LOCK_DEFAULT_TIMEOUT_MS = 5_000;

export class FileLockTimeoutError extends Error {
  readonly code = FILE_LOCK_TIMEOUT_CODE;
  readonly lockPath: string;
  readonly timeoutMs: number;
  constructor(lockPath: string, timeoutMs: number, cause?: unknown) {
    super(`Could not acquire file lock at ${lockPath} within ${timeoutMs}ms`, { cause });
    this.name = 'FileLockTimeoutError';
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
  }
}

export interface FileLockLease {
  assertCurrent(): void;
}

const MAX_RUNS = 3;
const DEFAULT_RETRY_INTERVAL_MS = 25;

class FileLockLostError extends Error {
  readonly owner: string;

  constructor(lockPath: string, owner: string) {
    super(`The file lock at ${lockPath} was cleared or taken over`);
    this.name = 'FileLockLostError';
    this.owner = owner;
  }
}

class FileLockCheckError extends Error {
  constructor(lockPath: string, cause: unknown) {
    super(`Could not check ownership of the file lock at ${lockPath}`, { cause });
    this.name = 'FileLockCheckError';
  }
}

type Ownership = { kind: 'current' } | { kind: 'lost' } | { kind: 'unreadable'; error: unknown };

function checkOwnership(lockPath: string, owner: string): Ownership {
  try {
    return { kind: readFileSync(lockPath, 'utf8') === owner ? 'current' : 'lost' };
  } catch (error) {
    const code = boundedErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return { kind: 'lost' };
    return { kind: 'unreadable', error };
  }
}

function release(lockPath: string, owner: string, opts: WithFileLockOptions): void {
  const ownership = checkOwnership(lockPath, owner);
  if (ownership.kind === 'lost') return;
  const warn = (error: unknown) => {
    try {
      opts.onWarn?.('could not release file lock', { lockPath, error });
    } catch {}
  };
  if (ownership.kind === 'unreadable') {
    warn(ownership.error);
    return;
  }
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if (boundedErrnoCode(error) !== 'ENOENT') warn(error);
  }
}

function createLock(lockPath: string, payload: Buffer): boolean {
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (boundedErrnoCode(error) === 'EEXIST') return false;
    throw error;
  }

  let createdStat: BigIntStats | undefined;
  try {
    createdStat = fstatSync(fd, { bigint: true });
    let written = 0;
    while (written < payload.length) {
      const n = writeSync(fd, payload, written, payload.length - written);
      if (n <= 0) throw new Error(`Could not write the file lock at ${lockPath}`);
      written += n;
    }
  } catch (error) {
    try {
      closeSync(fd);
    } catch {}
    if (createdStat !== undefined && createdStat.ino !== 0n) {
      try {
        const current = statSync(lockPath, { bigint: true });
        if (current.dev === createdStat.dev && current.ino === createdStat.ino)
          unlinkSync(lockPath);
      } catch {}
    }
    throw error;
  }
  closeSync(fd);
  return true;
}

function lockAttempts(lockPath: string, owner: string, opts: WithFileLockOptions): () => boolean {
  const payload = Buffer.from(owner, 'utf8');
  const timeoutMs = opts.timeoutMs ?? FILE_LOCK_DEFAULT_TIMEOUT_MS;
  const staleThresholdMs = opts.staleThresholdMs ?? timeoutMs * 2;
  const deadline = Date.now() + timeoutMs;
  let firstAttempt = true;
  let failedRemoval: unknown;

  return () => {
    while (true) {
      if (!firstAttempt && Date.now() >= deadline) {
        throw new FileLockTimeoutError(lockPath, timeoutMs, failedRemoval);
      }
      firstAttempt = false;
      if (createLock(lockPath, payload)) return true;

      failedRemoval = undefined;
      let ageMs: number;
      let removeLock = unlinkSync;
      try {
        const st = statSync(lockPath);
        ageMs = Date.now() - st.mtimeMs;
        if (st.isDirectory()) removeLock = rmdirSync;
      } catch {
        continue;
      }

      let cleared = false;
      if (ageMs > staleThresholdMs) {
        try {
          removeLock(lockPath);
          cleared = true;
        } catch (error) {
          failedRemoval = error;
        }
      }

      if (cleared) {
        opts.onWarn?.('cleared stale file lock', {
          lockPath,
          ageMs,
          staleThresholdMs,
        });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new FileLockTimeoutError(lockPath, timeoutMs, failedRemoval);
      }
      return false;
    }
  };
}

async function runWithFileLock<T>(
  lockPath: string,
  owner: string,
  fn: () => Promise<T>,
  opts: WithFileLockOptions,
): Promise<T> {
  const tryAcquire = lockAttempts(lockPath, owner, opts);
  while (!tryAcquire()) await sleep(opts.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS);
  try {
    return await fn();
  } finally {
    release(lockPath, owner, opts);
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: WithFileLockOptions = {},
): Promise<T> {
  return runWithFileLock(lockPath, randomUUID(), fn, opts);
}

export async function withRestartableFileLock<T>(
  lockPath: string,
  fn: (lease: FileLockLease) => Promise<T>,
  opts: WithFileLockOptions = {},
): Promise<T> {
  for (let run = 1; ; run += 1) {
    const owner = randomUUID();
    const lease: FileLockLease = {
      assertCurrent() {
        const ownership = checkOwnership(lockPath, owner);
        if (ownership.kind === 'lost') throw new FileLockLostError(lockPath, owner);
        if (ownership.kind === 'unreadable')
          throw new FileLockCheckError(lockPath, ownership.error);
      },
    };
    try {
      return await runWithFileLock(lockPath, owner, () => fn(lease), opts);
    } catch (error) {
      if (!(error instanceof FileLockLostError) || error.owner !== owner) throw error;
      if (run === MAX_RUNS) {
        throw new FileLockTimeoutError(
          lockPath,
          opts.timeoutMs ?? FILE_LOCK_DEFAULT_TIMEOUT_MS,
          error,
        );
      }
      await sleep(opts.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS);
    }
  }
}

function sleepSyncBusy(ms: number): void {
  const target = Date.now() + ms;
  while (Date.now() < target) {}
}

export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  opts: WithFileLockOptions = {},
): T {
  const owner = randomUUID();
  const tryAcquire = lockAttempts(lockPath, owner, opts);
  while (!tryAcquire()) sleepSyncBusy(opts.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS);
  try {
    return fn();
  } finally {
    release(lockPath, owner, opts);
  }
}
