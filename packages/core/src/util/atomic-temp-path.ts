import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { ATOMIC_TEMP_INFIX, ATOMIC_TEMP_PATH_RE } from './atomic-temp-name.ts';

export {
  ASSET_PUBLISH_TEMP_STEM,
  ATOMIC_TEMP_GLOB,
  ATOMIC_TEMP_INFIX,
  ATOMIC_TEMP_PATH_RE,
  isAssetPublishTemp,
} from './atomic-temp-name.ts';

const LONGEST_FILE_NAME_BYTES = 255;

function shortStem(fileName: string): string {
  return `.ok-${createHash('sha256').update(fileName, 'utf8').digest('hex').slice(0, 16)}`;
}

export function atomicTempPath(absPath: string): string {
  const suffix = `${ATOMIC_TEMP_INFIX}${randomUUID()}`;
  const fileName = basename(absPath);
  return Buffer.byteLength(`${fileName}${suffix}`) <= LONGEST_FILE_NAME_BYTES
    ? `${absPath}${suffix}`
    : join(dirname(absPath), `${shortStem(fileName)}${suffix}`);
}

export function isAtomicTempOf(name: string, target: string): boolean {
  const stemEnd = name.search(ATOMIC_TEMP_PATH_RE);
  if (stemEnd === -1) return false;
  const stem = name.slice(0, stemEnd);
  return stem === target || stem === shortStem(target);
}
