import { posix } from 'node:path';

export const BRAIN_ROOT = '/brain';
export const PREVIOUS_PROJECT_ROOT = '/project';

const MOUNTED_PREFIX = `${BRAIN_ROOT}/`;
export const MAX_MOUNTED_PATH_LENGTH = 4096;
const MOUNTED_PATH_LIMIT = `to at most ${MAX_MOUNTED_PATH_LENGTH} characters after ${MOUNTED_PREFIX}.`;

export const CWD_TOO_LONG = `Keep \`cwd\` ${MOUNTED_PATH_LIMIT}`;
export const BASE_PATH_TOO_LONG = `Keep each path in \`base\` ${MOUNTED_PATH_LIMIT}`;

export function longerThan(text: string, max: number): boolean {
  return text.length > max && (text.length > 2 * max || [...text].length > max);
}

export function mountedPathTooLong(path: string): boolean {
  const unmounted = path.startsWith(MOUNTED_PREFIX) ? path.slice(MOUNTED_PREFIX.length) : path;
  return longerThan(unmounted, MAX_MOUNTED_PATH_LENGTH);
}

function topSegment(path: string): string | undefined {
  const kept: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') kept.pop();
    else if (segment !== '' && segment !== '.') kept.push(segment);
  }
  return kept[0];
}

export function currentMountPath(path: string): string | undefined {
  if (!path.startsWith('/') || `/${topSegment(path)}` !== PREVIOUS_PROJECT_ROOT) return undefined;
  return `${BRAIN_ROOT}${posix.normalize(path).slice(PREVIOUS_PROJECT_ROOT.length)}`;
}
