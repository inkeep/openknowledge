import { readServerLock, releaseServerLock } from '@inkeep/openknowledge-server';
import { expect } from 'vitest';

export function removeLockAsIfItsProcessExited(lockDir: string): void {
  expect(readServerLock(lockDir)).toMatchObject({ pid: process.pid, draining: true });
  releaseServerLock(lockDir);
}
