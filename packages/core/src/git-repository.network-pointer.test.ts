import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type BranchRename,
  branchLogMark,
  discoverGitRepository,
  type GitRepository,
  inspectGitFolder,
  inspectGitRepository,
  renamedBranch,
  withReftableRefs,
} from './git-repository.ts';
import {
  getShadowRepoPath,
  resolveBrainIdentity,
  resolveGitDirDetailed,
  resolveShadowDir,
} from './shadow-repo-layout.ts';

const watch = await vi.hoisted(async () => {
  const { NetworkShareWatch } = await import(
    '../../../test-support/network-share-watch.test-helper.ts'
  );
  return new NetworkShareWatch();
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, ...watch.files(actual) };
});

const NETWORK_PATHS = [
  '//server.invalid/share/repo/.git',
  '\\\\server.invalid\\share\\repo\\.git',
  '/\\server.invalid/share/repo/.git',
  '\\\\?\\UNC\\server.invalid\\share\\repo\\.git',
  '\\\\.\\UNC\\server.invalid\\share\\repo\\.git',
  '\\??\\UNC\\server.invalid\\share\\repo\\.git',
];

let root = '';

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-network-pointer-')));
  watch.clear();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  expect(watch.reachedShare).toEqual([]);
});

function localGitDir(path: string, commonDir: string): string {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(path, 'commondir'), `${commonDir}\n`);
  return path;
}

test.each(NETWORK_PATHS)('a .git file naming %s is refused before it is looked up', (target) => {
  const folder = join(root, 'notes');
  mkdirSync(folder);
  writeFileSync(join(root, '.git'), `gitdir: ${target}\n`);

  const refused = { kind: 'network-pointer', gitPath: join(root, '.git'), target };
  expect(inspectGitRepository(root)).toMatchObject(refused);
  expect(discoverGitRepository(folder)).toMatchObject(refused);
  expect(watch.paths).toContain(join(root, '.git'));
});

test.each(NETWORK_PATHS)('a commondir naming %s is refused before it is looked up', (target) => {
  localGitDir(join(root, '.git'), target);

  const found = inspectGitRepository(root);
  if (found.kind !== 'repository') throw new Error(`found ${found.kind}`);
  expect(found.repository.readCommonDir()).toMatchObject({ kind: 'network-pointer', target });
  expect(found.repository.readRemoteUrl('origin').kind).toBe('unreadable');
  expect(found.repository.readRef('refs/heads/main').kind).toBe('unreadable');
  expect(watch.paths).toContain(join(root, '.git', 'commondir'));
});

test.each(NETWORK_PATHS)(
  'a brain linked through a commondir naming %s keeps its own folder',
  (target) => {
    const gitDir = localGitDir(join(root, 'state'), target);
    writeFileSync(join(root, '.git'), `gitdir: ${gitDir}\n`);

    expect(resolveBrainIdentity(root)).toBe(root);
  },
);

test.skipIf(process.platform === 'win32')(
  'a .git link and a linked folder in a .git file that lead to a network path are not opened',
  () => {
    const [network] = NETWORK_PATHS;
    const folder = join(root, 'notes');
    mkdirSync(folder);
    symlinkSync(network, join(root, 'share'));
    symlinkSync('../share', join(folder, '.git'));
    const refused = { kind: 'network-pointer', gitPath: join(folder, '.git') };
    expect(inspectGitRepository(folder)).toMatchObject(refused);

    rmSync(join(folder, '.git'));
    writeFileSync(join(folder, '.git'), 'gitdir: ../share/worktrees/notes\n');

    expect(inspectGitRepository(folder)).toMatchObject(refused);
  },
);

describe.skipIf(process.platform === 'win32')('links inside the Git folder', () => {
  const [NETWORK] = NETWORK_PATHS;
  const OID = '0123456789abcdef0123456789abcdef01234567';
  let gitDir = '';

  function write(name: string, content: string): void {
    const path = join(gitDir, ...name.split('/'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }

  function link(name: string, target: string): void {
    const path = join(gitDir, ...name.split('/'));
    rmSync(path, { recursive: true, force: true });
    symlinkSync(target, path);
  }

  function repositoryAt(folder: string): GitRepository {
    const found = inspectGitRepository(folder);
    if (found.kind !== 'repository') throw new Error(`found ${found.kind}`);
    return found.repository;
  }

  beforeEach(() => {
    gitDir = join(root, '.git');
    write('HEAD', 'ref: refs/heads/main\n');
    write('config', '[remote "origin"]\n\turl = https://git.example/notes.git\n');
    write('packed-refs', `${OID} refs/heads/packed\n`);
    write('refs/heads/main', `${OID}\n`);
    write('logs/refs/heads/main', 'one line\n');
    write('objects/keep', '');
  });

  const READS: Readonly<Record<string, (repository: GitRepository) => unknown>> = {
    commondir: (repository) => repository.readCommonDir().kind,
    HEAD: (repository) => repository.readHead().kind,
    config: (repository) => repository.readRemoteUrl('origin').kind,
    'refs/heads/main': (repository) => repository.readRef('refs/heads/main').kind,
    'packed-refs': (repository) => repository.readRef('refs/heads/packed').kind,
    'logs/refs/heads/main': (repository) => typeof branchLogMark(repository, 'refs/heads/main'),
  };

  test.each([
    ['commondir', 'commondir', 'resolved', 'network-pointer'],
    ['HEAD', 'HEAD', 'branch', 'unreadable'],
    ['config', 'config', 'configured', 'unreadable'],
    ['refs/heads/main', 'refs/heads/main', 'present', 'unreadable'],
    ['refs/heads', 'refs/heads/main', 'present', 'unreadable'],
    ['packed-refs', 'packed-refs', 'present', 'unreadable'],
    ['logs', 'logs/refs/heads/main', 'string', 'undefined'],
  ])(
    'a %s linked to a network path behind a local link is not opened',
    (name, file, local, refused) => {
      const read = READS[file];
      if (name === 'commondir') write('commondir', '.\n');
      expect(read(repositoryAt(root))).toBe(local);

      symlinkSync(NETWORK, join(root, 'share'));
      link(name, join(root, 'share'));

      expect(read(repositoryAt(root))).toBe(refused);
    },
  );

  test('a reftable folder linked to a network path is not opened', () => {
    write('HEAD', 'ref: refs/heads/.invalid\n');
    link('reftable', NETWORK);

    const repository = withReftableRefs(repositoryAt(root));
    expect(repository.refStorage?.read()).toEqual({ kind: 'failed', cause: 'store-network-path' });
    expect(repository.readHead().kind).toBe('unreadable');
  });

  test.each<[string, BranchRename]>([
    ['logs', { kind: 'unknown', cause: 'reflog-unreadable:unknown' }],
    ['logs/refs/heads', { kind: 'unknown', cause: 'reflog-unreadable:unknown' }],
    ['logs/refs/heads/moved', { kind: 'none' }],
  ])('a renamed branch is not looked for through %s linked to a network path', (name, found) => {
    const mark = branchLogMark(repositoryAt(root), 'refs/heads/main');
    expect(mark).toBeDefined();
    const renamed = 'Branch: renamed refs/heads/main to refs/heads/moved';
    for (const place of ['refs/heads', 'logs/refs/heads'])
      renameSync(join(gitDir, place, 'main'), join(gitDir, place, 'moved'));
    appendFileSync(
      join(gitDir, 'logs/refs/heads/moved'),
      `${OID} ${OID} A <a@b> 0 +0000\t${renamed}\n`,
    );
    expect(renamedBranch(repositoryAt(root), 'refs/heads/main', mark)).toEqual({
      kind: 'renamed',
      ref: 'refs/heads/moved',
    });

    link(name, NETWORK);

    expect(renamedBranch(repositoryAt(root), 'refs/heads/main', mark)).toEqual(found);
  });

  test('a commondir or a .git file that leaves a folder linked to a network path is refused', () => {
    symlinkSync(NETWORK, join(gitDir, 'a'));
    write('commondir', 'a/../b\n');
    expect(repositoryAt(root).readCommonDir()).toMatchObject({ kind: 'network-pointer' });

    const folder = join(root, 'worktree');
    mkdirSync(folder);
    writeFileSync(join(folder, '.git'), 'gitdir: ../.git/a/../state\n');
    expect(inspectGitRepository(folder)).toMatchObject({ kind: 'network-pointer' });
  });

  test('a commondir that names a folder linked to a network path is refused', () => {
    symlinkSync(NETWORK, join(root, 'share'));
    write('commondir', '../share\n');

    expect(repositoryAt(root).readCommonDir()).toMatchObject({
      kind: 'network-pointer',
      target: join(gitDir, 'commondir'),
    });
    expect(inspectGitFolder(root).refusal).toEqual({ reason: 'network-path', file: 'commondir' });
  });

  test('a commondir behind a local link leads both readers to the same repository', () => {
    const folder = join(root, 'worktree');
    const linked = join(gitDir, 'worktrees', 'notes');
    write('worktrees/notes/HEAD', 'ref: refs/heads/main\n');
    writeFileSync(join(root, 'pointer'), '../..\n');
    symlinkSync('../../../pointer', join(linked, 'commondir'));
    mkdirSync(folder);
    writeFileSync(join(folder, '.git'), `gitdir: ${linked}\n`);

    expect(repositoryAt(folder).readCommonDir()).toEqual({ kind: 'resolved', path: gitDir });
    expect(repositoryAt(folder).readRef('refs/heads/main').kind).toBe('present');
    expect(resolveBrainIdentity(folder)).toBe(root);
    expect(inspectGitFolder(folder)).toMatchObject({
      refusal: null,
      repository: { gitDir: linked, excludeFile: join(gitDir, 'info', 'exclude') },
    });
  });

  test('a worktree whose commondir is linked to a network path keeps its own folder', () => {
    const folder = join(root, 'worktree');
    write('worktrees/notes/HEAD', 'ref: refs/heads/main\n');
    link('worktrees/notes/commondir', NETWORK);
    mkdirSync(folder);
    writeFileSync(join(folder, '.git'), `gitdir: ${join(gitDir, 'worktrees', 'notes')}\n`);

    expect(resolveBrainIdentity(folder)).toBe(folder);
  });

  test('a folder opened through a link to a network path is still read', () => {
    const opened = join(root, 'opened');
    symlinkSync(`/${root}`, opened);

    const repository = repositoryAt(opened);
    expect(repository.readHead()).toMatchObject({ kind: 'branch', branch: 'main' });
    expect(repository.readRef('refs/heads/main').kind).toBe('present');
    expect(repository.readCommonDir().kind).toBe('resolved');
  });
});

test('a pointer line of a mebibyte that ends in a second line is judged at once', () => {
  const beyondOneLine = `gitdir:${' '.repeat(1024 * 1024 - 16)}\nx`;
  writeFileSync(join(root, '.git'), beyondOneLine);

  expect(inspectGitRepository(root)).toMatchObject({ kind: 'malformed-pointer', target: '' });
});

test('a remote address behind a mebibyte of spaces is read at once', () => {
  const gitDir = localGitDir(join(root, '.git'), '.');
  const url = `${' '.repeat(1024 * 1024)}x\ry`;
  writeFileSync(join(gitDir, 'config'), `[remote "origin"]\n\turl =${url}\n`);

  const found = inspectGitRepository(root);
  if (found.kind !== 'repository') throw new Error(`found ${found.kind}`);
  expect(found.repository.readRemoteUrl('origin')).toEqual({ kind: 'configured', url: 'x\ry' });
});

test('a .git file or a commondir over 1 MiB is not read', () => {
  const beyondLimit = '\n'.repeat(1024 * 1024);
  const gitDir = localGitDir(join(root, 'state'), `.${beyondLimit}`);
  writeFileSync(join(root, '.git'), 'gitdir: state\n');
  const found = inspectGitRepository(root);
  if (found.kind !== 'repository') throw new Error(`found ${found.kind}`);
  expect(found.repository.readCommonDir()).toMatchObject({ kind: 'unreadable' });

  writeFileSync(join(gitDir, 'commondir'), '.');
  expect(found.repository.readCommonDir()).toEqual({ kind: 'resolved', path: gitDir });

  writeFileSync(join(root, '.git'), `gitdir: state${beyondLimit}`);
  expect(inspectGitRepository(root).kind).toBe('malformed-pointer');
});

test.skipIf(process.platform === 'win32')('a commondir that is a pipe is not waited on', () => {
  const gitDir = localGitDir(join(root, '.git'), '.');
  rmSync(join(gitDir, 'commondir'));
  execFileSync('mkfifo', [join(gitDir, 'commondir')]);

  const found = inspectGitRepository(root);
  if (found.kind !== 'repository') throw new Error(`found ${found.kind}`);
  expect(found.repository.readCommonDir()).toMatchObject({ kind: 'unreadable' });
});

test('a .git file naming a network path is not reported as a broken worktree', () => {
  const [target] = NETWORK_PATHS;
  writeFileSync(join(root, '.git'), `gitdir: ${target}\n`);

  expect(resolveGitDirDetailed(root)).toMatchObject({ kind: 'network-pointer', target });
  expect(getShadowRepoPath(root)).toBeNull();
  expect(() => resolveShadowDir(root)).toThrow(`Cannot access \`.git\` at ${join(root, '.git')}`);
  expect(() => resolveShadowDir(root)).not.toThrow('git worktree prune');
});
