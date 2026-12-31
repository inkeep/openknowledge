import { type Stats, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { failureCode } from './failure-code.ts';

const SETTINGS_FILE_CHECK_MS = 1_000;

const versionOf = ({ dev, ino, size, mtimeMs, ctimeMs }: Stats) =>
  `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;

function versionAtOnce(path: string): string {
  try {
    return versionOf(statSync(path));
  } catch (error) {
    return failureCode(error);
  }
}

export function watchSettingsFile(path: string, changed: () => void): { close(): void } {
  let known = versionAtOnce(path);
  let closed = false;
  const look = async () => {
    const version = await stat(path).then(versionOf, failureCode);
    if (closed) return;
    nextLook = lookLater();
    if (version === known) return;
    known = version;
    changed();
  };
  const lookLater = () => setTimeout(look, SETTINGS_FILE_CHECK_MS).unref();
  let nextLook = lookLater();
  return {
    close: () => {
      closed = true;
      clearTimeout(nextLook);
    },
  };
}
