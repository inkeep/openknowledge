import { type Stats, unwatchFile, watchFile } from 'node:fs';

const SETTINGS_FILE_CHECK_MS = 1_000;

export function watchSettingsFile(path: string, changed: () => void): { close(): void } {
  let firstReport = true;
  const compare = (now: Stats, before: Stats) => {
    const missingFromTheStart = firstReport && now.nlink === 0 && before.nlink === 0;
    firstReport = false;
    if (!missingFromTheStart) changed();
  };
  watchFile(path, { interval: SETTINGS_FILE_CHECK_MS, persistent: false }, compare);
  return { close: () => unwatchFile(path, compare) };
}
