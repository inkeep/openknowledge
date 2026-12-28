import { lstatSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { BrainOperationError } from './brain-operation-error.ts';
import { errnoCodeOf, fileErrorOf } from './fs-errno.ts';
import { isWithinDir, toPosix } from './path-utils.ts';

export function contentPathOf(roots: readonly string[], fullPath: string): string | undefined {
  const root = roots.find((candidate) => isWithinDir(fullPath, candidate));
  return root === undefined ? undefined : toPosix(relative(root, fullPath));
}

function isDenied(error: unknown): boolean {
  const code = errnoCodeOf(error);
  return code === 'EACCES' || code === 'EPERM';
}

function isReachable(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return !isDenied(error);
  }
}

function closedPathOf(error: unknown, roots: readonly string[]): string | undefined {
  if (!(error instanceof Error && 'path' in error && typeof error.path === 'string'))
    return undefined;
  let closed = error.path;
  while (!isReachable(closed) && dirname(closed) !== closed) closed = dirname(closed);
  return contentPathOf(roots, closed);
}

export function deniedContentRefusal(
  error: unknown,
  contentRelativePath: string,
  roots: readonly string[],
): BrainOperationError | undefined {
  if (!isDenied(error)) return undefined;
  const closed = closedPathOf(error, roots);
  return new BrainOperationError(
    {
      status: 503,
      type: 'urn:openknowledge:error:storage-error',
      title: `OpenKnowledge could not check ${escapeNameForDisplay(closed || contentRelativePath)} (${fileErrorOf(error)}), so nothing was changed.`,
      options: {
        detail: 'Try again once that error clears.',
        extensions: { committed: false, deniedFolder: closed ?? contentRelativePath },
      },
    },
    { cause: error },
  );
}
