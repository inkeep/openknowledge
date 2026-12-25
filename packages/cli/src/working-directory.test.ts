import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { createCliBundleLayout } from '../tests/support/cli-bundle-layout.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

describe.skipIf(process.platform === 'win32')('a command started in a deleted folder', () => {
  let sandbox: string;
  let home: string;
  let programs: ReturnType<typeof createCliBundleLayout>;

  beforeAll(() => {
    sandbox = realpathSync(makeTempDir('ok-deleted-folder-'));
    home = join(sandbox, 'home');
    mkdirSync(home);
    programs = createCliBundleLayout(sandbox, 'present');
  });

  function runInDeletedFolder(program: 'launcher' | 'brainEntry', args: readonly string[]) {
    return spawnSync(
      '/bin/sh',
      ['-c', 'rmdir "$PWD" && exec "$@"', 'sh', process.execPath, programs[program], ...args],
      {
        cwd: mkdtempSync(join(sandbox, 'worktree-')),
        encoding: 'utf8',
        env: { HOME: home, TMPDIR: sandbox, NODE_DISABLE_COMPILE_CACHE: '1' },
        input: '',
        timeout: 25_000,
      },
    );
  }

  test.each([
    ['launcher', ['mcp']],
    ['launcher', ['preview']],
    ['launcher', ['exec', '--', 'printf', '--cwd', '/']],
    ['launcher', ['--cwd', '.', 'preview']],
    ['launcher', ['--cwd', '..', 'preview']],
    ['brainEntry', ['version']],
  ] as const)('says that the folder is gone, from the %s with %j', (program, args) => {
    const { status, stdout, stderr } = runInDeletedFolder(program, args);
    expect({ status, stdout, stderr }).toEqual({
      status: 1,
      stdout: '',
      stderr:
        'The folder this command was started in no longer exists. Change to another folder, then try again.\n',
    });
  });

  test('names a --cwd folder that it cannot enter', () => {
    const { status, stdout, stderr } = runInDeletedFolder('launcher', [
      '--cwd',
      '/no/such/folder',
      'mcp',
    ]);
    expect({ status, stdout, stderr }).toEqual({
      status: 1,
      stdout: '',
      stderr: 'error: cannot chdir to --cwd /no/such/folder: ENOENT\n',
    });
  });

  test.each([
    ['launcher', 'preview'],
    ['launcher', 'version'],
    ['brainEntry', 'version'],
  ] as const)('works in the folder that --cwd names, from the %s with %s', (program, command) => {
    const { status, stdout, stderr } = runInDeletedFolder(program, ['--cwd', home, command]);
    expect(status, stderr).toBe(0);
    expect(stdout).not.toBe('');
  });
});
