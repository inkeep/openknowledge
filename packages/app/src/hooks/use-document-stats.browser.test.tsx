import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { EMPTY_STATS } from '@/lib/document-stats';
import { useDocumentStats } from './use-document-stats';

function fakeProvider(source: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  return { document } as unknown as HocuspocusProvider;
}

const count = () => act(() => vi.runOnlyPendingTimers());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test('a text file is counted as it is written, and a page that takes its place under its name is counted afresh', () => {
  const first = fakeProvider('name,description\nwidget,**bold**\n');
  const { result, rerender } = renderHook(
    ({ provider }) => useDocumentStats(provider, 'glossary.csv'),
    { initialProps: { provider: first } },
  );
  expect(result.current).toBe('pending');
  count();
  expect(result.current).toEqual({ words: 2, chars: 33, tokens: 9 });

  act(() => first.document.getText('source').insert(33, 'gadget,plain\n'));
  count();
  expect(result.current).toEqual({ words: 3, chars: 46, tokens: 12 });

  rerender({ provider: fakeProvider('one') });
  expect(result.current).toBe('pending');
  count();
  expect(result.current).toEqual({ words: 1, chars: 3, tokens: 1 });
});

test('a page that becomes a text file is counted as one', () => {
  const provider = fakeProvider('---\n{"name":"widget"}\n---\n');
  const { result, rerender } = renderHook(
    ({ documentPath }) => useDocumentStats(provider, documentPath),
    { initialProps: { documentPath: 'settings.md' } },
  );
  expect(result.current).toBe('pending');
  rerender({ documentPath: 'settings.json' });
  count();
  expect(result.current).toEqual({ words: 1, chars: 26, tokens: 7 });
});

test('a README whose kind the listing has not settled reports no statistics of either kind', () => {
  const provider = fakeProvider('**one** two');
  const { result } = renderHook(() => useDocumentStats(provider, 'README'));
  expect(result.current).toEqual(EMPTY_STATS);
  count();
  expect(result.current).toEqual(EMPTY_STATS);
});
