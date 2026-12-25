import { expect, test } from 'vitest';
import { shouldPaintOverlay } from './editor-area-overlay';

const SWITCHING = { activePath: 'a', deferredActivePath: 'b' };

test.each([
  ['no page is open', { activePath: null, deferredActivePath: null }, false, false, false],
  [
    'the open page is already on screen',
    { ...SWITCHING, deferredActivePath: 'a' },
    false,
    false,
    false,
  ],
  ['the next page is mounted and synced', SWITCHING, true, true, false],
  ['the next page is mounted, not synced', SWITCHING, true, false, true],
  ['the next page is synced, not mounted', SWITCHING, false, true, true],
  [
    'the first page is neither mounted nor synced',
    { ...SWITCHING, deferredActivePath: null },
    false,
    false,
    true,
  ],
])('the loading cover while %s', (_state, paths, mountResolved, syncResolved, shown) => {
  expect(shouldPaintOverlay({ ...paths, mountResolved, syncResolved })).toBe(shown);
});
