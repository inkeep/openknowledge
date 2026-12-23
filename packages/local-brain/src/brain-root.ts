import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hasSavedBrainState } from '@inkeep/openknowledge-core/brain-discovery';
import { OPENKNOWLEDGE_BRAIN_MARKER } from '@inkeep/openknowledge-core/constants/openknowledge-dir';

export function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function brainRootFor(folder: string): string | undefined {
  const root = canonical(folder);
  return hasSavedBrainState(root) || existsSync(join(root, OPENKNOWLEDGE_BRAIN_MARKER))
    ? root
    : undefined;
}
