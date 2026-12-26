import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';

const makeTempDir = createTempDirFactory(afterEach);

test.runIf(process.platform === 'linux').for([
  { program: 'dist/cli.mjs', args: ['--version'] },
  { program: 'project/openknowledge.mjs', args: ['--help'] },
])(
  '$program keeps its compiled code in the home folder, not the temporary folder',
  { timeout: 45_000 },
  ({ program, args }) => {
    const root = realpathSync(makeTempDir('ok-compile-cache-folder-'));
    const home = join(root, 'home');
    const temp = join(root, 'temp');
    for (const folder of [home, temp]) mkdirSync(folder, { mode: 0o700 });

    const result = spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, '../..', program), ...args],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          HOME: home,
          TMPDIR: temp,
          XDG_CACHE_HOME: undefined,
          NODE_COMPILE_CACHE: undefined,
          NODE_DISABLE_COMPILE_CACHE: undefined,
        },
      },
    );

    expect(result.status, result.stderr).toBe(0);
    const compiled = readdirSync(join(home, '.cache/openknowledge/node-compile-cache'), {
      recursive: true,
      withFileTypes: true,
    }).filter((entry) => entry.isFile());
    expect(compiled).not.toEqual([]);
    expect(existsSync(join(temp, 'node-compile-cache'))).toBe(false);
  },
);
