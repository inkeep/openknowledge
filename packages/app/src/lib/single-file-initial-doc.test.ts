import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { seedInitialDocHash } from './single-file-initial-doc';

test.each([
  { shown: '', opened: 'todo.md', address: '#/todo.md' },
  { shown: '#', opened: 'todo.md', address: '#/todo.md' },
  { shown: '#/', opened: 'todo.mdx', address: '#/todo.mdx' },
  { shown: '', opened: '# 2 - Tokens.md', address: '#/%23%202%20-%20Tokens.md' },
  { shown: '#/other-doc.md', opened: 'todo.md', address: '#/other-doc.md' },
])('a window at "$shown" that opens $opened is at $address', ({ shown, opened, address }) => {
  let hash = shown;
  seedInitialDocHash({
    initialDoc: storedDocumentPath(opened),
    getHash: () => hash,
    setHash: (next) => {
      hash = next;
    },
  });

  expect(hash).toBe(address);
});
