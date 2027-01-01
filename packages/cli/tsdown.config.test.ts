import { afterAll, expect, test } from 'vitest';
import { createTempDirFactory } from '../../test-support/temp-dir.test-helper.ts';
import { installBuild } from './tests/support/installed-build.test-helper.ts';
import configs from './tsdown.config.ts';

const RUNS_THE_COMMAND_LINE = /^(bin|cli)(-[\w-]{8})?\.mjs$/;
const build = installBuild(createTempDirFactory(afterAll)('ok-built-cli-'));

test('the command line starts', () => {
  const { status, signal, stderr, stdout } = build.start('dist/cli.mjs', 'preview', '--help');
  expect({ status, signal }, stderr).toEqual({ status: 0, signal: null });
  expect(stdout).toContain('preview');
});

test('every part a command loads late, both workers, the helper and the library load beside the declared dependencies alone', () => {
  const names = configs.flatMap(({ entry }) => Object.keys(entry ?? {}));
  const entries = names.map((name) => `${name}.mjs`);
  const parts = build.partsOf('dist', entries).filter((name) => !RUNS_THE_COMMAND_LINE.test(name));
  expect(parts.length).toBeGreaterThan(entries.length);
  expect(build.refusalsToLoad('dist', parts)).toEqual([]);
});
