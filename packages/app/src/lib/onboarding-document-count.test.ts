import { expect, test } from 'vitest';
import { countListedEntries } from './onboarding-document-count';

test('a brain holds as many files as the pages and folders its file tree shows', () => {
  expect(
    countListedEntries({
      pages: new Set(['welcome', 'guides/start', '.scratch/wip', '.openknowledge/config']),
      folderPaths: new Set(['guides', '.git']),
    }),
  ).toBe(3);
});
