import { type BigIntStats, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { filesystemIdentity } from '@inkeep/openknowledge-core/server';
import { deniedContentRefusal } from './denied-content-refusal.ts';
import { isClientPathErrno } from './fs-safety.ts';
import type { DiskLinkFinder } from './symlinked-path-refusal.ts';

export function diskLinkFinder(contentDir: string): DiskLinkFinder {
  return (contentRelativePath) => {
    let probe = contentDir;
    const walked: string[] = [];
    for (const segment of contentRelativePath.split('/')) {
      if (segment === '') continue;
      probe = join(probe, segment);
      walked.push(segment);
      let stat: BigIntStats | undefined;
      try {
        stat = lstatSync(probe, { bigint: true, throwIfNoEntry: false });
      } catch (error) {
        if (isClientPathErrno(error)) return undefined;
        throw deniedContentRefusal(error, contentRelativePath, [contentDir]) ?? error;
      }
      if (stat === undefined) return undefined;
      if (stat.isSymbolicLink())
        return {
          path: walked.join('/'),
          entry: filesystemIdentity(stat),
          hardLinked: stat.nlink > 1n,
        };
    }
    return undefined;
  };
}
