import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createContentFilter } from './content-filter.ts';
import { createFileExistsOracle } from './local-target-inventory.ts';

describe('createFileExistsOracle', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function brain(): string {
    const root = mkdtempSync(join(tmpdir(), 'ok-file-exists-'));
    roots.push(root);
    mkdirSync(join(root, 'Sub'));
    writeFileSync(join(root, 'Sub', 'page.md'), '# Page\n');
    writeFileSync(join(root, 'Makefile'), 'all:\n');
    return root;
  }

  test('accepts a tracked file and an untracked regular file on disk', () => {
    const exists = createFileExistsOracle(['assets/logo.png'], brain(), undefined);
    expect(exists('assets/logo.png')).toBe(true);
    expect(exists('Makefile')).toBe(true);
    expect(exists('missing.txt')).toBe(false);
  });

  test.each(['Applications/pom.xml', 'vendor/lib/source.java', 'build/output.txt', 'dist/app.js'])(
    'accepts an existing file under a built-in skip directory: %s',
    (relativePath) => {
      const root = brain();
      mkdirSync(dirname(join(root, relativePath)), { recursive: true });
      writeFileSync(join(root, relativePath), 'source\n');
      const filter = createContentFilter({ projectDir: root, contentDir: root });
      const exists = createFileExistsOracle([], root, filter);

      expect(filter.isPathIgnored(relativePath)).toBe(true);
      expect(exists(relativePath)).toBe(true);
    },
  );

  test('retains ignore-file exclusions for the excluded-target advisory', () => {
    const root = brain();
    writeFileSync(join(root, '.gitignore'), 'ignored-by-git/\n');
    const paths = ['ignored-by-git/source.txt'];
    for (const path of paths) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), 'source\n');
    }
    const filter = createContentFilter({ projectDir: root, contentDir: root });
    const exists = createFileExistsOracle([], root, filter);

    for (const path of paths) {
      expect(filter.isPathIgnored(path)).toBe(true);
      expect(exists(path)).toBe(false);
    }
  });

  test.each([
    '.env',
    '.env.local',
    '.ssh/id_rsa',
    '.aws/credentials',
    '.git/config',
    '.ok/config.yml',
    '.claude/settings.json',
    'node_modules/pkg/index.js',
    '__skill__/notes/SKILL.md',
  ])('refuses an existing protected file: %s', (relativePath) => {
    const root = brain();
    mkdirSync(dirname(join(root, relativePath)), { recursive: true });
    writeFileSync(join(root, relativePath), 'protected\n');
    const filter = createContentFilter({ projectDir: root, contentDir: root });

    expect(createFileExistsOracle([], root, filter)(relativePath)).toBe(false);
  });

  test('never accepts a directory as an existing file', () => {
    const exists = createFileExistsOracle([], brain(), undefined);
    expect(exists('Sub')).toBe(false);
    expect(exists('Sub/')).toBe(false);
  });

  test('refuses an ignored path', () => {
    const exists = createFileExistsOracle([], brain(), {
      isPathIgnored: (path) => path === 'Makefile',
      isExcludedByIgnoreFiles: () => false,
    });
    expect(exists('Makefile')).toBe(false);
  });

  test('refuses an existing file outside the content root, directly or through a symlink', () => {
    const outer = mkdtempSync(join(tmpdir(), 'ok-file-exists-outer-'));
    roots.push(outer);
    const root = join(outer, 'content');
    mkdirSync(root);
    writeFileSync(join(outer, 'outside.txt'), 'secret\n');
    symlinkSync(join(outer, 'outside.txt'), join(root, 'escape.txt'));
    const exists = createFileExistsOracle([], root, undefined);
    expect(existsSync(join(root, '..', 'outside.txt'))).toBe(true);
    expect(existsSync(join(root, 'escape.txt'))).toBe(true);
    expect(exists('../outside.txt')).toBe(false);
    expect(exists('escape.txt')).toBe(false);
  });
});
