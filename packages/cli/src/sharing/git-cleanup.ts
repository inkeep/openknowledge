import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  discoverGitRepository,
  followLocalGitPath,
  type GitRepository,
  gitReadSetup,
  readGitFile,
} from '@inkeep/openknowledge-core/git-repository';
import { getShadowRepoPath } from '@inkeep/openknowledge-core/shadow-repo-layout';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/util/cause-code';

function isGitDirectory(dir: string): boolean {
  return (
    !!lstatSync(join(dir, 'HEAD'), { throwIfNoEntry: false })?.isFile() &&
    !!lstatSync(join(dir, 'objects'), { throwIfNoEntry: false })?.isDirectory() &&
    !!lstatSync(join(dir, 'refs'), { throwIfNoEntry: false })?.isDirectory()
  );
}

export function verifiedGitCommonDir(repository: GitRepository): string | null {
  const { gitPath } = repository;
  const gitDir = resolve(repository.gitDir);
  const common = join(gitDir, 'commondir');
  if (repository.kind === 'directory') {
    return lstatSync(gitDir).isDirectory() && !lstatSync(common, { throwIfNoEntry: false })
      ? gitDir
      : null;
  }

  const commonStat = lstatSync(common, { throwIfNoEntry: false });
  if (commonStat && !commonStat.isFile())
    throw new Error('Cannot read Git common directory pointer');
  if (!lstatSync(gitPath).isFile() || realpathSync.native(repository.gitDir) !== gitDir)
    return null;
  if (!commonStat)
    return isGitDirectory(gitDir) && namesProjectRoot(gitDir, repository.projectRoot)
      ? gitDir
      : null;

  const backlink = join(gitDir, 'gitdir');
  const worktrees = dirname(gitDir);
  if (
    basename(worktrees) !== 'worktrees' ||
    !lstatSync(backlink, { throwIfNoEntry: false })?.isFile()
  )
    return null;

  const commonDir = repository.readCommonDir();
  if (commonDir.kind !== 'resolved') throw commonDir.cause;
  if (resolve(commonDir.path) !== dirname(worktrees)) return null;
  const pointer = (readGitFile(backlink) ?? '').trim();
  return resolve(gitDir, pointer) === realpathSync.native(gitPath) ? dirname(worktrees) : null;
}

type WorktreeSetting = { kind: 'unset' } | { kind: 'set'; value: string } | { kind: 'unreadable' };

function configuredWorktree(config: string): WorktreeSetting {
  const git = gitReadSetup();
  if (!git) return { kind: 'unreadable' };
  for (const executable of git.executables) {
    const result = spawnSync(
      executable,
      ['config', '--no-includes', '--file', config, '--null', '--get-all', 'core.worktree'],
      {
        cwd: git.cwd,
        env: git.env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    );
    const code = boundedErrnoCode(result.error);
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') continue;
    if (result.error) return { kind: 'unreadable' };
    if (result.status === 1 && result.stdout === '') return { kind: 'unset' };
    if (result.status !== 0) return { kind: 'unreadable' };
    const [value, end, ...extra] = result.stdout.split('\0');
    return value && end === '' && extra.length === 0
      ? { kind: 'set', value }
      : { kind: 'unreadable' };
  }
  return { kind: 'unreadable' };
}

function namesProjectRoot(gitDir: string, projectRoot: string): boolean {
  const config = join(gitDir, 'config');
  if (!lstatSync(config, { throwIfNoEntry: false })?.isFile()) return false;
  const setting = configuredWorktree(config);
  if (setting.kind !== 'set') return setting.kind === 'unset';
  return namesFolder(gitDir, setting.value, realpathSync.native(projectRoot));
}

function namesFolder(base: string, named: string, realFolder: string): boolean {
  if (resolve(base, named) === realFolder) return true;
  const local = followLocalGitPath(base, named);
  return local !== null && existsSync(local) && realpathSync.native(local) === realFolder;
}

function isShadowOf(shadow: string, config: string, brainRoot: string): boolean {
  const setting = configuredWorktree(config);
  return (
    setting.kind === 'set' &&
    isAbsolute(setting.value) &&
    namesFolder(shadow, setting.value, brainRoot)
  );
}

export function shadowRepoCandidate(brainRoot: string): string | null {
  const shadow = getShadowRepoPath(brainRoot);
  return shadow && brainRoot !== shadow && !brainRoot.startsWith(`${shadow}${sep}`) ? shadow : null;
}

export function ownedShadowRepo(brainRoot: string): string | null {
  try {
    const found = discoverGitRepository(brainRoot);
    if (found.kind !== 'repository' || !verifiedGitCommonDir(found.repository)) return null;
    const shadow = shadowRepoCandidate(brainRoot);
    if (
      !shadow ||
      dirname(shadow) !== resolve(found.repository.gitDir) ||
      !lstatSync(shadow).isDirectory() ||
      !isGitDirectory(shadow)
    )
      return null;
    const config = join(shadow, 'config');
    if (!lstatSync(config).isFile() || !isShadowOf(shadow, config, brainRoot)) return null;
    return realpathSync.native(shadow) === shadow ? shadow : null;
  } catch {
    return null;
  }
}
