import { expect, test } from 'vitest';
import { savedFileTreeFromRecord } from './use-file-tree-listing';

test('a saved file tree is read back only when it was written in the current format', () => {
  const entries = [
    { kind: 'document', documentPath: 'notes.md', docExt: '.md' },
    { kind: 'document', documentPath: 'notes', docExt: '' },
    { kind: 'folder', path: 'notes' },
  ];
  const stored = [
    { kind: 'document', docName: 'notes.md', docExt: '.md' },
    { kind: 'document', docName: 'notes', docExt: '' },
    { kind: 'folder', path: 'notes' },
  ];
  const stem = { kind: 'document', docName: 'plan', docExt: '.md' };
  expect(savedFileTreeFromRecord({ v: 1, entries: stored })).toEqual(entries);
  expect(savedFileTreeFromRecord({ v: 1, entries: [...stored, stem] })).toBeNull();
  expect(savedFileTreeFromRecord(entries)).toBeNull();
  expect(savedFileTreeFromRecord({ v: 2, entries })).toBeNull();
  expect(savedFileTreeFromRecord({ v: 1, entries: 'not a list' })).toBeNull();
  expect(savedFileTreeFromRecord(null)).toBeNull();
});
