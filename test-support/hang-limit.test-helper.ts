import { runInNewContext } from 'node:vm';

const HANG_LIMIT_MS = 10_000;

export function readWithinHangLimit<T>(read: () => T): T {
  return runInNewContext('read()', { read }, { timeout: HANG_LIMIT_MS });
}
