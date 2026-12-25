import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  documentPanelSide,
  moveChatHistory,
  physicalSide,
  swapEditorSidebars,
  useChatHistorySide,
  useFileSidebarSide,
} from './sidebar-side-store';

const FILES = 'ok-file-sidebar-side-v1';
const HISTORY = 'ok-chat-history-side-v1';

function reportSaveByAnotherWindow(key: string, newValue: string | null): void {
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
  });
}

function savedByAnotherWindow(key: string, newValue: string | null): void {
  if (newValue === null) localStorage.removeItem(key);
  else localStorage.setItem(key, newValue);
  reportSaveByAnotherWindow(key, newValue);
}

function shownSides() {
  const files = renderHook(useFileSidebarSide);
  const history = renderHook(useChatHistorySide);
  return () => ({ files: files.result.current, history: history.result.current });
}

beforeEach(() => {
  savedByAnotherWindow(FILES, null);
  savedByAnotherWindow(HISTORY, null);
});

test('swapping the editor sidebars and moving chat history each move their own side', () => {
  const sides = shownSides();
  expect(sides()).toEqual({ files: 'start', history: 'end' });
  act(() => swapEditorSidebars());
  expect(sides()).toEqual({ files: 'end', history: 'end' });
  act(() => moveChatHistory('left'));
  expect(sides()).toEqual({ files: 'end', history: 'start' });
  act(() => swapEditorSidebars());
  expect(sides()).toEqual({ files: 'start', history: 'start' });
});

test('a side saved by another window is followed, and a value that is no side reads as the default', () => {
  const sides = shownSides();
  savedByAnotherWindow(FILES, 'end');
  savedByAnotherWindow(HISTORY, 'start');
  expect(sides()).toEqual({ files: 'end', history: 'start' });
  savedByAnotherWindow(FILES, 'left');
  savedByAnotherWindow(HISTORY, 'START');
  expect(sides()).toEqual({ files: 'start', history: 'end' });
});

test('a swap here outlasts an older save by another window that is reported after it', () => {
  const sides = shownSides();
  act(() => swapEditorSidebars());
  reportSaveByAnotherWindow(FILES, 'start');
  expect(sides().files).toBe('end');
});

test('a swap still takes effect in this window when the browser refuses to save it', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('blocked', 'SecurityError');
  });
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const sides = shownSides();
  act(() => swapEditorSidebars());
  expect(sides().files).toBe('end');
});

test.each([
  ['start', 'ltr', 'left'],
  ['end', 'ltr', 'right'],
  ['start', 'rtl', 'right'],
  ['end', 'rtl', 'left'],
] as const)(
  'the %s of a %s document is its %s edge, where chat history goes when moved there',
  (side, direction, edge) => {
    document.documentElement.dir = direction;
    onTestFinished(() => document.documentElement.removeAttribute('dir'));

    expect(physicalSide(side, direction)).toBe(edge);
    const history = renderHook(useChatHistorySide);
    act(() => moveChatHistory(edge));
    expect(history.result.current).toBe(side);
  },
);

test('the document panel sits opposite the files', () => {
  expect(documentPanelSide('start')).toBe('end');
  expect(documentPanelSide('end')).toBe('start');
});
