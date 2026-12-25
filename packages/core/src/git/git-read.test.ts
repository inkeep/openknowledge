import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { prepareFolderGitRead, prepareUserGitRead } from './git-read.ts';

let root = '';
let folder = '';

function git(...args: string[]) {
  const env = { ...process.env, LANG: 'C', LC_ALL: 'C' };
  const ran = spawnSync('git', ['-C', folder, ...args], { env, encoding: 'utf-8' });
  if (ran.status !== 0) throw new Error(ran.stderr);
  return ran;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-git-read-')));
  folder = join(root, 'handbook');
  mkdirSync(folder);
  for (const name of Object.keys(process.env)) {
    if (/^GIT_/i.test(name)) vi.stubEnv(name, undefined);
  }
  writeFileSync(join(root, 'global-gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'global-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
  git('init', '-q', '--initial-branch=main');
  configureTestGitRepository(folder, (args) => git(...args));
  const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
  const unsigned = ['--allow-empty', '--no-verify', '--no-gpg-sign'];
  git(...author, 'commit', '-q', ...unsigned, '-m', 'Initial commit');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')('a log never opens the file mailmap.file names', () => {
  const mailmap = join(root, 'mailmap');
  symlinkSync(mailmap, mailmap);
  git('config', 'mailmap.file', mailmap);
  expect(git('log', '--oneline').stderr).toContain(mailmap);

  const read = prepareFolderGitRead(folder, ['log', '--oneline']);
  if (read === null) throw new Error('the read was refused');
  const logged = spawnSync('git', read.args, {
    cwd: read.cwd,
    env: { ...process.env, ...read.env },
    encoding: 'utf-8',
  });

  expect(logged.stdout).toContain('Initial commit');
  expect(logged.stderr).toBe('');
});

test('no read is prepared once the config of a folder names a network path', () => {
  expect(prepareFolderGitRead(folder, ['log'])).not.toBeNull();

  git('config', 'core.excludesFile', '//server.invalid/share/ignore');

  expect(prepareFolderGitRead(folder, ['log'])).toBeNull();
});

test('a read outside repositories sees the settings of the user and none of the folder', () => {
  writeFileSync(join(root, 'global-gitconfig'), '[user]\n\tname = Ada\n');
  git('config', 'user.name', 'Folder');
  const ask = ['config', '--show-scope', '--get', 'user.name'];
  expect(git(...ask).stdout).toBe('local\tFolder\n');

  const read = prepareUserGitRead(ask);
  if (read === null) throw new Error('the read was refused');
  const answer = spawnSync('git', read.args, {
    cwd: folder,
    env: { ...process.env, ...read.env },
    encoding: 'utf-8',
  });

  expect(answer).toMatchObject({ stdout: 'global\tAda\n', stderr: '', status: 0 });
});

test('a read for the user meets their conditions on a Git folder without its settings', () => {
  const gitDir = join(folder, '.git');
  const included = join(root, 'work.inc');
  writeFileSync(included, '[user]\n\tname = Work\n');
  writeFileSync(
    join(root, 'global-gitconfig'),
    `[user]\n\tname = Ada\n[includeIf "gitdir:${gitDir.replaceAll('\\', '/')}"]\n\tpath = ${JSON.stringify(included)}\n`,
  );
  writeFileSync(join(gitDir, 'config'), '[user]\n\tname = Folder\n[unfinished\n');
  expect(() => git('config', '--get', 'user.name')).toThrow('bad config');
  writeFileSync(join(gitDir, 'commondir'), join(root, 'gone'));
  const answers = (key: string, ...of: (string | null)[]) =>
    of.map((directory) => {
      const read = prepareUserGitRead(['config', '--show-scope', '--get', key], directory);
      if (read === null) throw new Error('the read was refused');
      const env = { ...process.env, ...read.env };
      return spawnSync('git', read.args, { cwd: read.cwd, env, encoding: 'utf-8' }).stdout;
    });

  expect(answers('user.name', gitDir, null)).toEqual(['global\tWork\n', 'global\tAda\n']);
});

test('a read for the user is not prepared when it could not be told which Git folder it is for', () => {
  const gitDir = join(folder, '.git');
  const prepared = prepareUserGitRead(['config', '--list'], gitDir);
  const standIn = prepared?.env.GIT_COMMON_DIR;
  if (standIn === undefined) throw new Error('the read names no stand-in for the settings');
  rmSync(standIn, { recursive: true });
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, join(root, 'gone'));

  expect(prepareUserGitRead(['config', '--list'], gitDir)).toBeNull();

  vi.unstubAllEnvs();
  expect(prepareUserGitRead(['config', '--list'], gitDir)).not.toBeNull();
});
