import { closeSync, openSync } from 'node:fs';
import { renameSyncWithRetries } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { tracedRename } from '@inkeep/openknowledge-server';

type BrainFile = 'locator' | 'cloud move record' | 'import mapping' | 'state manifest';

const WINDOWS_REFUSAL_WHILE_OPEN = /\(os error (?:5|32)\)$/;

class BrainFileHeldError extends Error {
  readonly code = 'EBUSY';

  constructor(file: BrainFile, cause: Error) {
    super(`Another program kept the brain's ${file} open: ${cause.message}`, { cause });
    this.name = 'BrainFileHeldError';
  }
}

function writingDenied(path: string): boolean {
  try {
    closeSync(openSync(path, 'r+'));
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

export async function publishBrainFile(
  file: BrainFile,
  staged: string,
  target: string,
  replace: boolean,
): Promise<void> {
  await tracedRename(staged, target, async () => {
    renameSyncWithRetries(staged, target, (from, to) => {
      try {
        publishFile(from, to, replace);
      } catch (error) {
        if (
          process.platform === 'win32' &&
          error instanceof Error &&
          WINDOWS_REFUSAL_WHILE_OPEN.test(error.message) &&
          !writingDenied(to)
        )
          throw new BrainFileHeldError(file, error);
        throw error;
      }
    });
  });
}
