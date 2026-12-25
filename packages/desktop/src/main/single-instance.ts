import { closeSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopLogger } from './desktop-logger.ts';
import { errnoCode } from './errno-code.ts';

/*
 * UPSTREAM(electron@45.8.2): on Windows `requestSingleInstanceLock` returns the same `false` when a
 * running app took the message, after 5 s when the lock file stayed held, and at once when the lock
 * file is still being deleted. A frozen app can also take the message only after those 5 s.
 */
const HELD_LOCK_FILE_REFUSAL_MS = 4_500;
const LOCK_FILE_NAME = 'lockfile';
export const SINGLE_INSTANCE_WAIT_MS = 30_000;
const LOOK_AGAIN_AFTER_MS = 100;

type LockFile =
  | { readonly seen: 'held'; readonly id: string }
  | { readonly seen: 'free' | 'gone' }
  | { readonly seen: 'not-opened'; readonly code: string | undefined };

export type SingleInstanceAnswer =
  | { readonly kind: 'acquired'; readonly asks: number; readonly waitedMs: number }
  | { readonly kind: 'handed-over' }
  | {
      readonly kind: 'refused';
      readonly asks: number;
      readonly waitedMs: number;
      readonly lockFile: LockFile;
    };

export interface SingleInstanceDeps {
  readonly platform: NodeJS.Platform;
  readonly request: () => boolean;
  readonly lockFile: () => LockFile;
  readonly now: () => number;
  readonly pause: (ms: number) => void;
}

export function askForSingleInstance(deps: SingleInstanceDeps): SingleInstanceAnswer {
  const startedAt = deps.now();
  const waitedMs = () => Math.round(deps.now() - startedAt);
  for (let asks = 1; ; asks += 1) {
    const askedAt = deps.now();
    if (deps.request()) return { kind: 'acquired', asks, waitedMs: waitedMs() };
    if (deps.platform !== 'win32') return { kind: 'handed-over' };
    const refusedAtOnce = deps.now() - askedAt < HELD_LOCK_FILE_REFUSAL_MS;
    const inTheWay = deps.lockFile();
    if (refusedAtOnce && inTheWay.seen === 'held') return { kind: 'handed-over' };
    let lockFile = inTheWay;
    do {
      if (waitedMs() >= SINGLE_INSTANCE_WAIT_MS)
        return { kind: 'refused', asks, waitedMs: waitedMs(), lockFile };
      deps.pause(LOOK_AGAIN_AFTER_MS);
      lockFile = deps.lockFile();
    } while (inTheWay.seen === 'held' && lockFile.seen === 'held' && lockFile.id === inTheWay.id);
  }
}

export function logSingleInstance(
  answer: SingleInstanceAnswer,
  logger: Pick<DesktopLogger, 'info' | 'warn'>,
): void {
  const { kind, ...facts } = answer;
  if (kind === 'refused')
    logger.warn(
      { event: 'desktop.single-instance.refused', ...facts },
      'this start did not get the single-instance lock in time and ends',
    );
  if (answer.kind === 'acquired' && answer.asks > 1)
    logger.info(
      { event: 'desktop.single-instance.acquired-late', ...facts },
      'this start got the single-instance lock only after a wait',
    );
}

function unopened(error: unknown): LockFile {
  const code = errnoCode(error);
  return code === 'ENOENT' ? { seen: 'gone' } : { seen: 'not-opened', code };
}

function lookAtLockFile(path: string): LockFile {
  try {
    closeSync(openSync(path, 'r+'));
    return { seen: 'free' };
  } catch (error) {
    if (errnoCode(error) !== 'EBUSY') return unopened(error);
  }
  try {
    return { seen: 'held', id: statSync(path, { bigint: true }).ino.toString() };
  } catch (error) {
    return unopened(error);
  }
}

export function requestSingleInstance(
  app: { requestSingleInstanceLock(data: object): boolean; getPath(name: 'userData'): string },
  data: object,
): SingleInstanceAnswer {
  return askForSingleInstance({
    platform: process.platform,
    request: () => app.requestSingleInstanceLock(data),
    lockFile: () => lookAtLockFile(join(app.getPath('userData'), LOCK_FILE_NAME)),
    now: () => performance.now(),
    pause: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  });
}
