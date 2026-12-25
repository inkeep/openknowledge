import { afterAll, expect, test } from 'vitest';
import { createTempDirFactory } from '../../test-support/temp-dir.test-helper.ts';
import { installBuild } from './tests/support/installed-build.test-helper.ts';

const PROGRAM = 'openknowledge.mjs';
const build = installBuild(createTempDirFactory(afterAll)('ok-built-brain-'));

test('the brain program starts', () => {
  const { status, signal, stderr } = build.start(`project/${PROGRAM}`, '--help');
  expect({ status, signal }, stderr).toEqual({ status: 0, signal: null });
});

test('every part it loads late loads beside the declared dependencies alone', () => {
  const parts = build.partsOf('project', [PROGRAM]).filter((name) => name !== PROGRAM);
  expect(parts).not.toEqual([]);
  expect(build.refusalsToLoad('project', parts)).toEqual([]);
});
