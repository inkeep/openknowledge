import { expect, test } from 'vitest';
import { resolveTargetNavigationIntent } from './target-navigation-intent';

test.each([
  {
    state: 'a page',
    target: 'analysis',
    options: {
      pages: new Set(['team/analysis']),
      pagesByBasename: new Map([['analysis', 'team/analysis']]),
    },
    intent: { hashPath: 'team/analysis', displayState: 'doc', kind: 'doc' },
  },
  {
    state: 'a folder with an index page',
    target: 'reports',
    options: { pages: new Set(['reports/index']), folderPaths: new Set(['reports']) },
    intent: { hashPath: 'reports', displayState: 'folder', kind: 'folder-index' },
  },
  {
    state: 'a folder',
    target: 'reports',
    options: { pages: new Set<string>(), folderPaths: new Set(['reports']) },
    intent: { hashPath: 'reports', displayState: 'folder', kind: 'folder' },
  },
  {
    state: 'nothing',
    target: 'reports',
    options: { pages: new Set(['docs/index']) },
    intent: { hashPath: 'reports', displayState: 'missing', kind: 'missing' },
  },
])('a graph node whose name leads to $state shows it and links to its address', (row) => {
  const { hash, hashPath, displayState, resolvedTarget } = resolveTargetNavigationIntent(
    row.target,
    row.options,
  );
  expect({ hashPath, displayState, kind: resolvedTarget.kind }).toEqual(row.intent);
  expect(hash).toBeNull();
});
