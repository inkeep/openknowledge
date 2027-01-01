import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveGitDir } from '@inkeep/openknowledge-core/shadow-repo-layout';

const GIT_OPERATION_MARKERS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'index.lock',
];

export const GIT_OPERATION_IN_PROGRESS = 'A git operation is in progress in its folder.';

export function gitOperationInProgress(brainRoot: string): boolean {
  const gitDir = resolveGitDir(brainRoot);
  return (
    gitDir !== null && GIT_OPERATION_MARKERS.some((marker) => existsSync(join(gitDir, marker)))
  );
}
