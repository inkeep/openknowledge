import { describe, expect, test } from 'vitest';
import { brainDirOfLockDir, getLocalDir, resolveLockDir } from './paths.ts';

describe('resolveLockDir', () => {
  test('resolves the local runtime directory for the content folder', () => {
    expect(resolveLockDir('/tmp/project')).toBe(getLocalDir('/tmp/project'));
  });
});

describe('brainDirOfLockDir', () => {
  test('walks up from <projectDir>/.openknowledge/local to <projectDir>', () => {
    expect(brainDirOfLockDir('/repo/feat-a/.openknowledge/local')).toBe('/repo/feat-a');
  });

  test.each(['/home/projects/notes', '/home/projects/local'])(
    'a named brain keeps its lock in its own directory: %s',
    (directory) => {
      expect(brainDirOfLockDir(directory)).toBe(directory);
    },
  );
});
