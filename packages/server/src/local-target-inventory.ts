import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { asTargetNamespace, createBasenameIndex } from '@inkeep/openknowledge-core';
import type { ContentFilter } from './content-filter.ts';
import { getLogger } from './logger.ts';
import { isWithinDir } from './path-utils.ts';

const log = getLogger('local-target-inventory');

export function createFileBasenameResolver(
  fileTargets: Iterable<string>,
): (basename: string, sourceDocumentPath: string) => string | undefined {
  const index = createBasenameIndex();
  for (const file of fileTargets) index.add(file);
  return (basename, sourceDocumentPath) =>
    index.resolveEmbed(basename, sourceDocumentPath) ?? undefined;
}

export function createFileExistsOracle(
  fileTargets: Iterable<string>,
  contentDir: string,
  contentFilter: Pick<ContentFilter, 'isPathIgnored' | 'isExcludedByIgnoreFiles'> | undefined,
): (contentRootRelativePath: string) => boolean {
  const admittedFiles = asTargetNamespace('file', fileTargets);
  const canonicalContentDir = realpathSync(contentDir);
  return (contentRootRelativePath) => {
    if (admittedFiles.resolve(contentRootRelativePath) !== undefined) return true;
    if (contentFilter?.isPathIgnored(contentRootRelativePath, { bypassFilters: true }))
      return false;
    if (contentFilter?.isExcludedByIgnoreFiles(contentRootRelativePath)) return false;

    const candidate = resolve(contentDir, contentRootRelativePath);
    if (!isWithinDir(candidate, contentDir)) return false;
    try {
      const canonicalCandidate = realpathSync(candidate);
      return (
        isWithinDir(canonicalCandidate, canonicalContentDir) &&
        statSync(canonicalCandidate).isFile()
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.debug(
          { err, candidate },
          'linked-file existence fallback could not canonicalize; treating as absent',
        );
      }
      return false;
    }
  };
}
