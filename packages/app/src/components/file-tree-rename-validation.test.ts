import { describe, expect, test } from 'vitest';
import {
  getFileExtension,
  inlineDestination,
  validateAndCoerceRenameDestination,
} from './file-tree-rename-validation';

test.each([
  ['notes.md', '.md'],
  ['docs/notes.MDX', '.MDX'],
  ['archive.tar.gz', '.gz'],
  ['docs.d/Makefile', ''],
  ['docs/.gitignore', ''],
])('the extension of %s is %j', (path, extension) => {
  expect(getFileExtension(path)).toBe(extension);
});

describe('a file renamed to a name', () => {
  test.each([
    { typed: 'no extension', from: 'docs/foo.md', to: 'docs/bar', becomes: 'docs/bar.md' },
    { typed: 'no extension, an .mdx page', from: 'foo.mdx', to: 'bar', becomes: 'bar.mdx' },
    { typed: 'no extension, an image', from: 'a/pic.png', to: 'a/hero', becomes: 'a/hero.png' },
    { typed: 'another page extension', from: 'foo.md', to: 'foo.mdx', becomes: 'foo.mdx' },
    { typed: 'its own extension in capitals', from: 'foo.md', to: 'bar.MD', becomes: 'bar.MD' },
    { typed: 'any other extension', from: 'a/foo.md', to: 'a/foo.tx', becomes: 'a/foo.tx' },
    { typed: 'another image type', from: 'pic.png', to: 'pic.jpg', becomes: 'pic.jpg' },
    { typed: 'none, where there was none', from: 'Makefile', to: 'GNUfile', becomes: 'GNUfile' },
    { typed: 'none, from a dotfile', from: '.gitignore', to: 'ignored', becomes: 'ignored' },
    { typed: 'the extension twice', from: 'm/foo.md', to: 'm/bar.md.md', becomes: 'm/bar.md' },
    { typed: '.md before a kept .mdx', from: 'foo.mdx', to: 'bar.md.mdx', becomes: 'bar.md' },
    { typed: '.mdx before a kept .md', from: 'foo.md', to: 'bar.mdx.md', becomes: 'bar.mdx' },
    { typed: 'capitals twice', from: 'foo.MD', to: 'bar.md.MD', becomes: 'bar.md' },
    { typed: 'the extension three times', from: 'a.md', to: 'b.md.md.md', becomes: 'b.md.md' },
    { typed: 'a version number', from: 'a.md', to: 'release-1.2.md', becomes: 'release-1.2.md' },
    { typed: 'an image extension twice', from: 'a.png', to: 'b.png.png', becomes: 'b.png.png' },
    { typed: 'a page extension on an image', from: 'a.png', to: 'b.md.png', becomes: 'b.md.png' },
    { typed: 'nothing but the extension', from: 'a/b.md', to: 'a/.md.md', becomes: 'a/.md.md' },
  ])('with $typed becomes $becomes', ({ from, to, becomes }) => {
    expect(validateAndCoerceRenameDestination(from, to, false).destinationPath).toBe(becomes);
  });

  test('that is a folder keeps the name as typed, whatever it looks like', () => {
    expect(validateAndCoerceRenameDestination('something.md', 'other', true).destinationPath).toBe(
      'other',
    );
  });
});

describe('inline destination', () => {
  test('trims the typed leaf and validates the retained extension', () => {
    expect(inlineDestination('docs/a.md', ' .private ', false)).toEqual({
      ok: true,
      path: 'docs/.private.md',
    });
    expect(inlineDestination('docs/a.md', 'x'.repeat(253), false)).toMatchObject({
      ok: false,
      reason: 'too-long',
    });
    expect(inlineDestination('docs/a.md', 'notes..v2.md', false)).toEqual({
      ok: true,
      path: 'docs/notes..v2.md',
    });
  });
  test.each(['CON', 'bad.', 'a/b', 'a//b', 'a\t', 'what?.md'])(
    'refuses %j as a filename',
    (raw) => {
      expect(inlineDestination('docs/a.md', raw, false).ok).toBe(false);
    },
  );
  test('a rename cannot implicitly change an existing parent', () => {
    expect(inlineDestination(' docs/a.md', ' ok ', false)).toMatchObject({
      ok: false,
      segment: ' docs',
    });
  });
});
