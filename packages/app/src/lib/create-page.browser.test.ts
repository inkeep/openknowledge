import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { toast } from '@/lib/toast';
import { getBrainScopeGeneration } from './brain-scope';
import { openCreatedPage } from './create-page';
import { forgetAwaitedListedAddress } from './followed-rename-address';

const startAddress = window.location.href;

beforeEach(() => {
  window.history.replaceState(null, '', '#/original');
});

afterEach(() => {
  forgetAwaitedListedAddress();
  toast.clearAll();
  window.history.replaceState(null, '', startAddress);
});

test('a created page is in the address before the list has it, and one change event follows', () => {
  const effects: unknown[] = [];
  const onChanged = (event: Event) => {
    if (event instanceof CustomEvent) effects.push([event.type, event.detail]);
  };
  window.addEventListener('openknowledge:documents-changed', onChanged);
  onTestFinished(() => window.removeEventListener('openknowledge:documents-changed', onChanged));

  openCreatedPage(
    storedDocumentPath('server/#2 Chosen Name?.mdx'),
    (path) => effects.push(['add', path, window.location.hash]),
    getBrainScopeGeneration(),
  );

  expect(effects).toEqual([
    ['add', 'server/#2 Chosen Name?.mdx', '#/server/%232%20Chosen%20Name%3F.mdx'],
    ['openknowledge:documents-changed', { channels: ['files', 'backlinks', 'graph'] }],
  ]);
});

test.each([
  ['My Notes.md', '#/My%20Notes.md'],
  ['notes/draft.mdx', '#/notes/draft.mdx'],
  ['board.excalidraw', '#/board.excalidraw'],
  ['# 2 - Tokens.md', '#/%23%202%20-%20Tokens.md'],
  ['What now?.md', '#/What%20now%3F.md'],
  ['My Notes/# 2 - Tokens.md', '#/My%20Notes/%23%202%20-%20Tokens.md'],
])('the created page %s opens at its own address', (path, address) => {
  openCreatedPage(storedDocumentPath(path), () => {}, getBrainScopeGeneration());

  expect(window.location.hash).toBe(address);
});
