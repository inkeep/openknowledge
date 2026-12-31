import {
  type FolderGitRead,
  type GitFolderInspection,
  inheritedGitSearch,
  inspectGitFolder,
  prepareFolderGitRead,
  prepareUserGitRead,
} from '@inkeep/openknowledge-core/git-repository';

const REPOSITORY_ENVIRONMENT = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_SUPER_PREFIX',
  'GIT_WORK_TREE',
]);

export function inspectProbedFolder(folder: string): GitFolderInspection {
  return inspectGitFolder(folder, inheritedGitSearch());
}

export function prepareFolderGitProbe(
  folder: string,
  args: readonly string[],
  inspection: GitFolderInspection,
): FolderGitRead | null {
  return withUserGitConfig(prepareFolderGitRead(folder, args, inspection));
}

export function prepareGitConfigProbe(
  folder: string,
  args: readonly string[],
  inspection: GitFolderInspection = inspectProbedFolder(folder),
): FolderGitRead | null {
  return inspection.refusal === null
    ? prepareFolderGitProbe(folder, args, inspection)
    : prepareUserGitConfigProbe(args, inspection);
}

export function prepareUserGitConfigProbe(
  args: readonly string[],
  inspection?: GitFolderInspection,
): FolderGitRead | null {
  return withUserGitConfig(prepareUserGitRead(args, inspection?.repository?.gitDir));
}

function withUserGitConfig(read: FolderGitRead | null): FolderGitRead | null {
  if (read === null) return null;
  const inherited = Object.entries(process.env).filter(
    ([name]) => !REPOSITORY_ENVIRONMENT.has(name.toUpperCase()),
  );
  return { ...read, env: { ...Object.fromEntries(inherited), ...read.env } };
}
