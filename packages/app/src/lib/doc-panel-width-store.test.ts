import { afterEach, expect, test, vi } from 'vitest';
import {
  DEFAULT_DOC_PANEL_WIDTH,
  MAX_DOC_PANEL_WIDTH,
  MIN_DOC_PANEL_WIDTH,
  readDocPanelWidth,
  writeDocPanelWidth,
} from './doc-panel-width-store.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each([
  [null, DEFAULT_DOC_PANEL_WIDTH],
  ['420', 420],
  ['420.6', 420],
  ['200', MIN_DOC_PANEL_WIDTH],
  ['9999', MAX_DOC_PANEL_WIDTH],
  ['', DEFAULT_DOC_PANEL_WIDTH],
  ['not a number', DEFAULT_DOC_PANEL_WIDTH],
])('a saved width of %j opens the panel at %i px', (saved, width) => {
  vi.stubGlobal('localStorage', { getItem: () => saved });
  expect(readDocPanelWidth()).toBe(width);
});

test.each([
  [420.7, '421'],
  [100, String(MIN_DOC_PANEL_WIDTH)],
  [9999, String(MAX_DOC_PANEL_WIDTH)],
])('a panel dragged to %d px is saved as %s', (px, saved) => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { setItem });
  writeDocPanelWidth(px);
  expect(setItem.mock.calls).toEqual([['ok-doc-panel-width-v1', saved]]);
});
