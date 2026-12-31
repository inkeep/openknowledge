import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ContentFilter } from './content-filter.ts';
import { createFileExistsOracle } from './local-target-inventory.ts';
import { isWithinDir } from './path-utils.ts';
import type { LocalWriteTargets } from './write-advisory-links.ts';

function isExcludedFileOnDisk(
  contentDir: string,
  contentFilter: ContentFilter | undefined,
  contentRootRelativePath: string,
): boolean {
  if (contentFilter === undefined) return false;
  if (!contentFilter.isExcludedByIgnoreFiles(contentRootRelativePath)) return false;
  if (contentFilter.isPathIgnored(contentRootRelativePath, { bypassFilters: true })) return false;
  const candidate = resolve(contentDir, contentRootRelativePath);
  if (!isWithinDir(candidate, contentDir)) return false;
  try {
    const canonicalCandidate = realpathSync(candidate);
    return (
      isWithinDir(canonicalCandidate, realpathSync(contentDir)) &&
      statSync(canonicalCandidate).isFile()
    );
  } catch {
    return false;
  }
}

export function createLocalWriteTargets(options: {
  readonly contentDir: string;
  readonly contentFilter: ContentFilter | undefined;
}): LocalWriteTargets {
  return {
    fileExists: createFileExistsOracle([], options.contentDir, options.contentFilter),
    fileExcluded: (path) => isExcludedFileOnDisk(options.contentDir, options.contentFilter, path),
    imagePathExcluded: (path) => options.contentFilter?.isPathIgnored(path) === true,
  };
}
