import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  clearPendingSourceNavigation,
  clearPendingSourceNavigationsForTest,
  consumePendingSourceNavigation,
  createNavigationPin,
  peekPendingSourceNavigation,
  rememberPendingSourceNavigation,
  resolveNavigationPin,
} from './source-editor-navigation';

afterEach(() => {
  clearPendingSourceNavigationsForTest();
  vi.useRealTimers();
});

const atOffset = (offset: number) => ({ kind: 'raw-mdx' as const, detail: { offset } });

describe('a jump asked for before the editor is there', () => {
  test('is kept for its own page, the last one wins, and it is made once', () => {
    rememberPendingSourceNavigation('page-a', atOffset(7));
    rememberPendingSourceNavigation('page-a', atOffset(42));
    rememberPendingSourceNavigation('page-b', atOffset(99));

    expect(peekPendingSourceNavigation('page-a')).toEqual(atOffset(42));
    expect(consumePendingSourceNavigation('page-a')).toEqual(atOffset(42));
    expect(consumePendingSourceNavigation('page-a')).toBeNull();

    clearPendingSourceNavigation('page-b');
    expect(consumePendingSourceNavigation('page-b')).toBeNull();
  });

  test('is forgotten once it is more than 30 seconds old, counted from the last time it was asked for', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    rememberPendingSourceNavigation('page', atOffset(7));
    vi.advanceTimersByTime(20_000);
    rememberPendingSourceNavigation('page', atOffset(42));

    vi.advanceTimersByTime(30_000);
    expect(peekPendingSourceNavigation('page')).toEqual(atOffset(42));
    vi.advanceTimersByTime(1);
    expect(peekPendingSourceNavigation('page')).toBeNull();
    expect(consumePendingSourceNavigation('page')).toBeNull();
  });
});

describe('the place a jump is pinned to', () => {
  const PAGE = 'hello world target here';
  const START = PAGE.indexOf('target');

  function pinnedPage() {
    const doc = new Y.Doc();
    const text = doc.getText('source');
    text.insert(0, PAGE);
    return { doc, text, pin: createNavigationPin(text, START, START + 'target'.length) };
  }

  test.each([
    {
      edit: 'words added before it',
      change: (text: Y.Text) => text.insert(0, 'New '),
      at: START + 4,
    },
    { edit: 'part of it deleted', change: (text: Y.Text) => text.delete(START + 2, 4), at: START },
    { edit: 'all of it deleted', change: (text: Y.Text) => text.delete(START, 6), at: null },
  ])('with $edit by someone else is found at $at', ({ change, at }) => {
    const { doc, pin } = pinnedPage();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    change(peer.getText('source'));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));

    expect(resolveNavigationPin(pin, doc)).toBe(at);
  });

  test('is not found in another copy of the page that does not share its history', () => {
    const { pin } = pinnedPage();

    expect(resolveNavigationPin(pin, pinnedPage().doc)).toBeNull();
  });
});
