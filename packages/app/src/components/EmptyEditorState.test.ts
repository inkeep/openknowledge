import { expect, test } from 'vitest';
import { symlinkRow } from '@/lib/brain-listing.test-helper';
import { countEntries } from './EmptyEditorState';

test('a brain counts as started by its pages and folders, not by attachments, links or hidden files', () => {
  const uncounted = [
    { kind: 'asset', path: 'images/logo.png' },
    symlinkRow('notes', 'docs'),
    { kind: 'folder', path: '.private' },
    { kind: 'document', documentPath: '.config' },
    { kind: 'document', documentPath: 'brain/.archived/note' },
    { kind: 'folder', path: 'brain/.archived' },
  ];
  expect(countEntries(uncounted)).toBe(0);
  expect(
    countEntries([
      { kind: 'document', documentPath: 'INDEX' },
      ...uncounted,
      { kind: 'folder', path: 'brain' },
    ]),
  ).toBe(2);
});
