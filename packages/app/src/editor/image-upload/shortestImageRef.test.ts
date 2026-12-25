import { expect, test } from 'vitest';
import { shortestImageRef } from './index.ts';

test.each([
  ['the page folder', 'docs/screenshot.png', 'docs/guide.md', 'screenshot.png'],
  ['the root, beside a root page', 'logo.png', 'readme.md', 'logo.png'],
  ['a folder above the page', 'photo.png', 'docs/sub/guide.md', '../../photo.png'],
  ['a folder below the page', 'docs/a/b/photo.png', 'docs/guide.md', './a/b/photo.png'],
  ['another folder', 'a/b/img.png', 'x/y/doc.md', '../../a/b/img.png'],
  ['a sibling folder', 'shared/images/p.png', 'shared/docs/guide.md', '../images/p.png'],
])('a file in %s is referenced by its shortest path', (_where, asset, page, reference) => {
  expect(shortestImageRef(asset, page)).toBe(reference);
});
