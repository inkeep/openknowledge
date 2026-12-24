import { lstat, open, rm } from 'node:fs/promises';
import { boundedErrnoCode } from './cause-code.ts';

const PERMISSION_BITS = 0o777;
const GROUP_BITS = 0o070;
const OTHER_BITS = 0o007;

export async function newFileMode(probe: string): Promise<number> {
  const file = await open(probe, 'wx');
  try {
    return (await file.stat()).mode & PERMISSION_BITS;
  } finally {
    await file.close().finally(() => rm(probe, { force: true }));
  }
}

function withGroupAsOthers(mode: number): number {
  return (mode & ~GROUP_BITS) | ((mode & OTHER_BITS) << 3);
}

export async function savedFileMode(
  target: string,
  newMode: number,
  newGroup: number,
): Promise<number> {
  try {
    const replaced = await lstat(target);
    if (replaced.isFile()) {
      const mode = replaced.mode & PERMISSION_BITS;
      return replaced.gid === newGroup ? mode : withGroupAsOthers(mode);
    }
  } catch (error) {
    if (boundedErrnoCode(error) !== 'ENOENT') throw error;
  }
  return newMode;
}
