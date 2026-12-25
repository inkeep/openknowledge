import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { documentIndexOf } from '../editor/document-index';
import type { PageListCacheSnapshot } from '../editor/page-list-cache';
import {
  classifyTarget,
  detectPathCandidates,
  isKnownInSnapshot,
  resolveTerminalPath,
  terminalBufferRange,
} from './terminal-links';

const SNAPSHOT: PageListCacheSnapshot = {
  pages: new Set(['guides/setup', 'tool.py']),
  pagesBySlug: new Map(),
  documentIndex: documentIndexOf(
    new Set(['guides/setup.md', 'tool.py'].map(storedDocumentPath)),
    true,
  ),
  folderPaths: new Set(['packages/app']),
  assetPaths: new Set(['img/logo.png']),
  filePaths: new Set(['data/x.csv']),
};

test.for([
  { line: 'see src/foo.ts for details', finds: ['src/foo.ts'] },
  { line: 'from ./a/b.md to ../x/y.md', finds: ['./a/b.md', '../x/y.md'] },
  { line: 'at /Users/me/notes.md now', finds: ['/Users/me/notes.md'] },
  { line: 'open report.md, please', finds: ['report.md'] },
  { line: 'edited src/a.ts:12:5. Then src/b.ts.', finds: ['src/a.ts', 'src/b.ts'] },
  { line: 'error at src/a.ts:12, then [src/b.ts:12:5].', finds: ['src/a.ts', 'src/b.ts'] },
  { line: 'the readme was updated at 12:34 with exit code 127', finds: [] },
  { line: 'visit https://example.com/path or file://host/x.md', finds: [] },
  { line: '~/notes.md', finds: [] },
  { line: `${'a/'.repeat(2000)}z.md`, finds: [] },
])('in "$line" the paths are $finds', ({ line, finds }) => {
  const found = detectPathCandidates(line);
  expect(found.map(({ path }) => path)).toEqual(finds);
  for (const { path, startIndex, endIndex } of found)
    expect(line.slice(startIndex, endIndex)).toBe(path);
});

test('a folder written with its slash is found without it, and a line full of paths stops at the cap', () => {
  expect(detectPathCandidates('cd packages/app/')).toEqual([
    { path: 'packages/app', startIndex: 3, endIndex: 15, trailingSlash: true },
  ]);
  const line = Array.from({ length: 20 }, (_, index) => `dir/file${index}.md`).join(' ');
  expect(detectPathCandidates(line, 5)).toHaveLength(5);
});

const inside = (relPath: string) => ({ kind: 'in-project', relPath });
const outside = (absPath: string) => ({ kind: 'external', absPath });
test.for([
  { path: 'src/foo.ts', is: inside('src/foo.ts') },
  { path: './a//./b.md', is: inside('a/b.md') },
  { path: '/Users/me/project/docs/a.md', is: inside('docs/a.md') },
  { path: '/etc/hosts', is: outside('/etc/hosts') },
  { path: '/Users/me/project-two/a.md', is: outside('/Users/me/project-two/a.md') },
  { path: '/Users/me/project', is: null },
  { path: '../secrets.md', is: null },
  { path: 'a/../../b.md', is: null },
])('from a terminal in /Users/me/project, $path is $is', ({ path, is }) => {
  expect(resolveTerminalPath(path, '/Users/me/project')).toEqual(is);
  expect(resolveTerminalPath(path, '/Users/me/project/')).toEqual(is);
});

test.for([
  { path: 'notes/a.mdx', slash: false, is: 'doc', known: false },
  { path: 'guides/setup.md', slash: false, is: 'doc', known: true },
  { path: 'tool.py', slash: false, is: 'doc', known: true },
  { path: 'guides/setup', slash: false, is: 'asset', known: false },
  { path: 'packages/app', slash: false, is: 'folder', known: true },
  { path: 'src', slash: true, is: 'folder', known: false },
  { path: 'data/x.csv', slash: false, is: 'asset', known: true },
  { path: 'img/logo.png', slash: false, is: 'asset', known: true },
])(
  '$path (slash: $slash) opens as $is, known from the page list: $known',
  ({ path, slash, is, known }) => {
    expect(classifyTarget(path, slash, SNAPSHOT)).toBe(is);
    expect(isKnownInSnapshot(path, slash, SNAPSHOT)).toBe(known);
  },
);

test('before the page list is loaded a page is told by its name alone', () => {
  expect(classifyTarget('notes/a.md', false, null)).toBe('doc');
  expect(classifyTarget('tool.py', false, null)).toBe('asset');
  expect(isKnownInSnapshot('notes/a.md', false, null)).toBe(false);
});

test.for([
  { span: 'inside a row', from: 4, to: 14, cols: 80, start: [5, 3], end: [14, 3] },
  { span: 'over the end of a row', from: 4, to: 27, cols: 20, start: [5, 3], end: [7, 4] },
  { span: 'starting where a row starts', from: 20, to: 24, cols: 20, start: [1, 4], end: [4, 4] },
])('a path $span is underlined from $start to $end', ({ from, to, cols, start, end }) => {
  expect(terminalBufferRange(from, to, 3, cols)).toEqual({
    start: { x: start[0], y: start[1] },
    end: { x: end[0], y: end[1] },
  });
});
