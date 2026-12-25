import { describe, expect, test } from 'vitest';
import { joinBrainPath, relativeToBrain } from './brain-paths';

describe('relativeToBrain', () => {
  test('picked === brainDir resolves to "."', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/proj')).toBe('.');
  });

  test('picked inside brainDir returns the relative tail', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/proj/docs')).toBe('docs');
    expect(relativeToBrain('/users/me/proj', '/users/me/proj/docs/api')).toBe('docs/api');
  });

  test('trailing slashes on either side are tolerated', () => {
    expect(relativeToBrain('/users/me/proj/', '/users/me/proj/docs')).toBe('docs');
    expect(relativeToBrain('/users/me/proj', '/users/me/proj/docs/')).toBe('docs');
  });

  test('escape returns null', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/other')).toBe(null);
    expect(relativeToBrain('/users/me/proj', '/etc')).toBe(null);
  });

  test('prefix-matching is segment-aware (no /proj-other false-positive)', () => {
    expect(relativeToBrain('/users/me/proj', '/users/me/proj-other/docs')).toBe(null);
  });

  test('windows backslash paths normalize for cross-platform comparison', () => {
    expect(relativeToBrain('C:\\users\\me\\proj', 'C:\\users\\me\\proj\\docs')).toBe('docs');
  });
});

describe('joinBrainPath', () => {
  test('POSIX: joins with forward slash', () => {
    expect(joinBrainPath('/Users/tester/repo', 'specs/foo/SPEC.md', '/')).toBe(
      '/Users/tester/repo/specs/foo/SPEC.md',
    );
  });

  test('POSIX: trims trailing slash on contentDir', () => {
    expect(joinBrainPath('/Users/tester/repo/', 'specs/foo.md', '/')).toBe(
      '/Users/tester/repo/specs/foo.md',
    );
  });

  test('Windows: rewrites POSIX-form relative path to backslashes', () => {
    expect(joinBrainPath('C:\\repo', 'specs/foo/SPEC.md', '\\')).toBe(
      'C:\\repo\\specs\\foo\\SPEC.md',
    );
  });

  test('Windows: trims trailing backslash on contentDir', () => {
    expect(joinBrainPath('C:\\repo\\', 'specs/foo.md', '\\')).toBe('C:\\repo\\specs\\foo.md');
  });

  test('POSIX: preserves literal backslash inside a relative path segment', () => {
    expect(joinBrainPath('/home/a', 'weird\\name.md', '/')).toBe('/home/a/weird\\name.md');
  });
});
