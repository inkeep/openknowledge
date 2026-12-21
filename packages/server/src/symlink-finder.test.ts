import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { diskLinkFinder } from './symlink-finder.ts';

let root: string;
let contentDir: string;
let findSymlink: (path: string) => string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'symlinked-paths-')));
  contentDir = join(root, 'content');
  mkdirSync(join(contentDir, 'plain'), { recursive: true });
  writeFileSync(join(contentDir, 'plain', 'page.md'), '# Page\n');
  writeFileSync(join(contentDir, 'target.md'), '# Target\n');
  mkdirSync(join(root, 'outside'));
  const findDiskLink = diskLinkFinder(contentDir);
  findSymlink = (path) => findDiskLink(path)?.path;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('a symlinked document is found, wherever it points', () => {
  symlinkSync('target.md', join(contentDir, 'alias.md'));
  symlinkSync(join(root, 'missing.md'), join(contentDir, 'dangling.md'));
  expect(findSymlink('alias.md')).toBe('alias.md');
  expect(findSymlink('dangling.md')).toBe('dangling.md');
});

test('a path under a symlinked folder names the folder link without following it', () => {
  symlinkSync(join(root, 'outside'), join(contentDir, 'plain', 'linked'));
  expect(findSymlink('plain/linked')).toBe('plain/linked');
  expect(findSymlink('plain/linked/new.md')).toBe('plain/linked');
  expect(findSymlink('plain/linked/deeper/new.md')).toBe('plain/linked');
});

test('a plain path, existing or not yet created, has no link', () => {
  expect(findSymlink('target.md')).toBeUndefined();
  expect(findSymlink('plain/page.md')).toBeUndefined();
  expect(findSymlink('plain/new.md')).toBeUndefined();
  expect(findSymlink('new-folder/new.md')).toBeUndefined();
  expect(findSymlink('target.md/below.md')).toBeUndefined();
});

test('a name the file system cannot hold is not a link, so the store decides it', () => {
  const overLong = 'x'.repeat(300);
  expect(findSymlink(`${overLong}.md`)).toBeUndefined();
  expect(findSymlink(`plain/${overLong}/page.md`)).toBeUndefined();
});

test('a symlinked content folder is trusted', () => {
  const linkedContent = join(root, 'linked-content');
  symlinkSync(contentDir, linkedContent);
  expect(diskLinkFinder(linkedContent)('plain/page.md')).toBeUndefined();
});

test('a link is one entry on disk whichever path reaches it, and another link is a different one', () => {
  symlinkSync('target.md', join(contentDir, 'alias.md'));
  symlinkSync(join(root, 'outside'), join(contentDir, 'plain', 'linked'));
  const findDiskLink = diskLinkFinder(contentDir);
  const alias = findDiskLink('alias.md');
  const linked = findDiskLink('plain/linked');
  expect(alias?.path).toBe('alias.md');
  expect(findDiskLink('alias.md')).toEqual(alias);
  expect(findDiskLink('plain/linked/deeper/new.md')).toEqual(linked);
  expect(linked?.entry).not.toBe(alias?.entry);
  expect(findDiskLink('plain/page.md')).toBeUndefined();
});

test('a respelled path reaches the same link exactly when the volume folds letter case', () => {
  writeFileSync(join(root, 'case-probe'), '');
  const foldsCase = existsSync(join(root, 'CASE-PROBE'));
  symlinkSync(join(root, 'outside'), join(contentDir, 'plain', 'vendor'));
  const findDiskLink = diskLinkFinder(contentDir);
  const original = findDiskLink('plain/vendor');
  expect(findDiskLink('plain/Vendor/new.md')).toEqual(
    foldsCase ? { path: 'plain/Vendor', entry: original?.entry, hardLinked: false } : undefined,
  );
});
