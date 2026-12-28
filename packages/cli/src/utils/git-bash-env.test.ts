import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { testHomeEnvironment } from '../../../../test-support/test-home-environment.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

test.each([
  { saved: 'saved', left: [] },
  { saved: 'saved=/keep/', left: [['MSYS2_ARG_CONV_EXCL', '/keep/']] },
])('the command leaves its children the Git Bash setting that was $saved', ({ saved, left }) => {
  const home = makeTempDir('ok-cli-git-bash-');
  const report = join(home, 'report.mjs');
  writeFileSync(
    report,
    `process.on('exit', () => {
      const names = Object.entries(process.env).filter(([name]) => name.includes('MSYS2'));
      console.log(JSON.stringify(names));
    });`,
  );
  const { stdout, stderr } = spawnSync(
    process.execPath,
    [
      '--conditions=@inkeep/source',
      `--import=${pathToFileURL(report)}`,
      join(import.meta.dirname, '../bin.ts'),
      'diagnose',
      'process',
      'not-a-pid',
    ],
    {
      cwd: home,
      env: testHomeEnvironment({
        home,
        environment: {
          SystemRoot: process.env.SystemRoot,
          TMPDIR: home,
          TEMP: home,
          TMP: home,
          NODE_DISABLE_COMPILE_CACHE: '1',
          MSYS2_ARG_CONV_EXCL: '*',
          OK_MSYS2_ARG_CONV_EXCL: saved,
        },
      }),
      encoding: 'utf8',
      timeout: 25_000,
    },
  );
  expect(stderr).toContain("Invalid pid 'not-a-pid'");
  expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '')).toEqual(left);
});
