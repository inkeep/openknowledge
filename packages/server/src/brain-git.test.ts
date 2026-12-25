import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { readBrainGit } from './brain-git.ts';
import { locateIgnoreRuleFiles } from './content-filter.ts';
import { gitExecutable } from './git-preflight.ts';

let tmpDir = '';
let brainDir = '';
let marker = '';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

beforeEach(async () => {
  tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-project-git-'));
  brainDir = join(tmpDir, 'project');
  marker = join(tmpDir, 'working-directory-git-ran');
  mkdirSync(brainDir, { recursive: true });
  for (const name of Object.keys(process.env)) {
    if (/^GIT_/i.test(name)) vi.stubEnv(name, undefined);
  }
  const userConfig = join(tmpDir, 'gitconfig');
  writeFileSync(userConfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', userConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('XDG_CONFIG_HOME', join(tmpDir, 'xdg'));
  git(brainDir, ['init', '-q', '--initial-branch=main']);
  configureTestGitRepository(brainDir);
  git(brainDir, ['config', 'user.name', 'Test']);
  git(brainDir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(brainDir, 'doc.md'), '# doc\n', 'utf-8');
  git(brainDir, ['add', 'doc.md']);
  git(brainDir, ['commit', '-q', '-m', 'seed']);
  const planted = join(brainDir, 'git');
  writeFileSync(planted, `#!/bin/sh\ntouch '${marker}'\necho planted\n`, 'utf-8');
  chmodSync(planted, 0o755);
  vi.stubEnv('PATH', ['.', process.env.PATH ?? ''].join(delimiter));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe.skipIf(process.platform === 'win32')('git reads in a project folder', () => {
  test('a bare git name started in the folder runs the git the folder holds', () => {
    execFileSync('git', ['--version'], { cwd: brainDir, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });

  test('git resolves to an absolute path from PATH', () => {
    const executable = gitExecutable();
    expect(isAbsolute(executable)).toBe(true);
    expect(relative(brainDir, executable).startsWith('..')).toBe(true);
  });

  test('git resolves again once the resolved file is gone', () => {
    const bin = join(tmpDir, 'bin');
    mkdirSync(bin);
    const wrapper = join(bin, 'git');
    writeFileSync(wrapper, `#!/bin/sh\nexec '${gitExecutable()}' "$@"\n`, 'utf-8');
    chmodSync(wrapper, 0o755);
    vi.stubEnv('PATH', [bin, process.env.PATH ?? ''].join(delimiter));
    expect(gitExecutable()).toBe(wrapper);
    rmSync(wrapper);
    const next = gitExecutable();
    expect(next).not.toBe(wrapper);
    expect(isAbsolute(next)).toBe(true);
  });

  test('the ignore files are located with the git from PATH', async () => {
    expect(await locateIgnoreRuleFiles(brainDir)).toEqual([
      join(brainDir, '.gitignore'),
      join(brainDir, '.git', 'info', 'exclude'),
    ]);
    expect(existsSync(marker)).toBe(false);
  });

  test('brain git reads use the git from PATH', async () => {
    expect((await readBrainGit(brainDir, ['ls-files'], 5_000)).trim()).toBe('doc.md');
    expect(existsSync(marker)).toBe(false);
  });

  test('brain git reads never start the program core.fsmonitor names', async () => {
    const configure = ['config', 'core.fsmonitor', join(brainDir, 'git')];
    execFileSync(gitExecutable(), configure, { cwd: brainDir, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(false);

    expect((await readBrainGit(brainDir, ['ls-files'], 5_000)).trim()).toBe('doc.md');
    expect(existsSync(marker)).toBe(false);

    execFileSync(gitExecutable(), ['ls-files'], { cwd: brainDir, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });

  test('brain git reads ignore a repository named by the environment', async () => {
    const other = join(tmpDir, 'other');
    mkdirSync(other);
    execFileSync(gitExecutable(), ['init', '-q'], { cwd: other, stdio: 'ignore' });
    configureTestGitRepository(other);
    vi.stubEnv('GIT_DIR', join(other, '.git'));

    expect((await readBrainGit(brainDir, ['ls-files'], 5_000)).trim()).toBe('doc.md');
  });

  test('brain git reads refuse a folder whose repository is on a network path', async () => {
    const folder = join(tmpDir, 'linked');
    mkdirSync(folder);
    writeFileSync(join(folder, '.git'), 'gitdir: //server.invalid/share/repo/.git\n', 'utf-8');

    await expect(readBrainGit(folder, ['ls-files'], 5_000)).rejects.toThrow('network path');

    writeFileSync(join(brainDir, '.git', 'config'), '[core\n');
    await expect(readBrainGit(brainDir, ['ls-files'], 5_000)).rejects.toThrow(
      'git was not started: Git metadata is malformed (config)',
    );
  });
});
