import { describe, expect, test } from 'vitest';
import { resolveUnresolvedWikiEmbedHref } from './wiki-embed-target';

const listing = {
  assetPaths: new Set(['media/photo.png', 'Assets/Mixed/pic.png', 'a/b/twin.png', 'zz/twin.png']),
  filePaths: new Set<string>(),
};

function fileOpenedBy(target: string, documentPath: string): string | undefined {
  return resolveUnresolvedWikiEmbedHref(
    { href: target, target, sourceForm: 'wikiembed' },
    documentPath,
    listing,
  );
}

describe('the file an inline wiki embed opens when the server left it unresolved', () => {
  test.each([
    [
      'a folder spelled in another case',
      'assets/mixed/pic.png',
      'Page.md',
      '/Assets/Mixed/pic.png',
    ],
    ['a path, from the root', 'media/photo.png', 'sub/deep/Page.md', '/media/photo.png'],
    ['a name two folders share, from the root', 'twin.png', 'Page.md', '/zz/twin.png'],
    ['a name two folders share, from one of them', 'twin.png', 'a/Page.md', '/a/b/twin.png'],
    ['a file that is not there', 'media/nothere.png', 'Page.md', undefined],
  ])('%s: %s on %s', (_case, target, documentPath, file) => {
    expect(fileOpenedBy(target, documentPath)).toBe(file);
  });
});
