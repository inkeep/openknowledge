import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '../constants/openknowledge-dir.ts';
import { brainLockDirIn, brainStateRoot, folderStateRoot } from '../named-brain-lock-dir.ts';
import { boundedErrnoCode } from '../util/cause-code.ts';
import { inspectBrainSettingsPath } from './brain-settings-path.ts';
import type { UnreadableStoredSettings } from './service.ts';

export const BRAIN_SETTINGS_COPY_FILE = 'brain-settings.yml';

export function brainSettingsCopyPathIn(lockDir: string): string {
  return join(lockDir, BRAIN_SETTINGS_COPY_FILE);
}

export function brainSettingsCopyPath(folder: string): string {
  return brainSettingsCopyPathIn(brainLockDirIn(brainStateRoot(folder)));
}

function unreadableCopy(path: string, code: string | undefined): UnreadableStoredSettings {
  return {
    kind: 'unreadable',
    unreadable: {
      file: path,
      line: null,
      column: null,
      message: `The saved copy of the brain settings file ${path} cannot be read${code === undefined ? '' : ` (${code})`}`,
    },
    ...(code === undefined ? {} : { code }),
  };
}

export function inspectBrainSettingsCopy(
  folder: string,
): 'missing' | 'file' | UnreadableStoredSettings {
  const path = brainSettingsCopyPath(folder);
  try {
    const stateDir = lstatSync(join(brainStateRoot(folder), OPENKNOWLEDGE_DIR), {
      throwIfNoEntry: false,
    });
    if (stateDir?.isSymbolicLink() === true) return unreadableCopy(path, 'ELOOP');
  } catch (error) {
    return unreadableCopy(path, boundedErrnoCode(error));
  }
  const state = inspectBrainSettingsPath(path);
  return typeof state === 'string' ? state : unreadableCopy(path, state.code);
}

export function hasBrainSettingsCopy(folder: string): boolean {
  return inspectBrainSettingsCopy(folder) === 'file';
}

export function hasSavedBrainState(folder: string): boolean {
  const state = folderStateRoot(folder, homedir());
  return state === undefined
    ? hasBrainSettingsCopy(folder)
    : existsSync(join(state, OPENKNOWLEDGE_DIR));
}
