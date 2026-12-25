import { expect, test } from 'vitest';
import { buildLinkPathSuggestions, isSlashPathSuggestionValue } from './link-path-suggestions-core';

const PAGES = ['docs/install.md', 'guides/bun.md', 'guides/intro.mdx', 'notes/api.md'];
const FOLDERS = ['docs', 'guides', 'notes'];

function suggested(
  value: string,
  { pages = PAGES, folders = FOLDERS, files = [] as readonly string[] } = {},
): string[] {
  return buildLinkPathSuggestions({
    value,
    pages: new Set(pages),
    folderPaths: new Set(folders),
    assetPaths: new Set(files),
  }).map(({ kind, path }) => `${kind} ${path}`);
}

const GUIDES = ['folder guides', 'page guides/bun.md', 'page guides/intro.mdx'];

test.each([
  ['guides', GUIDES],
  ['/guides', GUIDES],
  ['install', ['page docs/install.md']],
  ['/docs/install.md', ['page docs/install.md']],
  ['/guides/intro', ['page guides/intro.mdx']],
  ['zzz-nope', []],
  ['https://example.com', []],
])('typing "%s" suggests %s', (value, expected) => {
  expect(suggested(value)).toEqual(expected);
});

test('files are suggested where a link may lead to one, after pages and folders', () => {
  expect(suggested('/logo', { files: ['assets/logo.png'] })).toEqual(['asset assets/logo.png']);
  const oneOfEach = { pages: ['notes.md'], folders: ['guides'], files: ['chart.png'] };
  expect(suggested('', oneOfEach)).toEqual(['page notes.md', 'folder guides', 'asset chart.png']);
});

test.each(['api', '/api'])(
  'a page called exactly "%s" comes first, then one that starts so, then one in a folder called so',
  (value) => {
    const pages = ['guides/api/reference.md', 'notes/api-old.md', 'notes/api.md'];
    expect(suggested(value, { pages, folders: [] })).toEqual([
      'page notes/api.md',
      'page notes/api-old.md',
      'page guides/api/reference.md',
    ]);
  },
);

test('before anything is typed, hidden folders come last', () => {
  const pages = ['.github/ci.md', '.changeset/note.md', 'docs/install.md', 'guides/intro.md'];
  expect(suggested('', { pages, folders: [] })).toEqual([
    'page docs/install.md',
    'page guides/intro.md',
    'page .changeset/note.md',
    'page .github/ci.md',
  ]);
});

test.each([
  ['/', true],
  ['/guides', true],
  ['//example.com', false],
  ['guides', false],
])('"%s" asks for a path of the brain: %s', (value, asks) => {
  expect(isSlashPathSuggestionValue(value)).toBe(asks);
});
