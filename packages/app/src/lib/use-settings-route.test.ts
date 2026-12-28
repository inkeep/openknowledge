import { describe, expect, test } from 'vitest';
import type { ShortcutEventLike } from './keyboard-shortcuts';
import { isSettingsShortcut } from './use-settings-route';

function pressCommaOn(target: ShortcutEventLike['target']): ShortcutEventLike {
  return { target, metaKey: true, ctrlKey: false, altKey: false, key: ',' };
}

describe('the Settings shortcut', () => {
  test('opens Settings from the page and from a button', () => {
    expect(isSettingsShortcut(pressCommaOn(null))).toBe(true);
    expect(isSettingsShortcut(pressCommaOn({ tagName: 'BUTTON' }))).toBe(true);
  });

  test('a comma typed with Shift, as on a Russian keyboard, opens Settings', () => {
    expect(
      isSettingsShortcut({ ...pressCommaOn(null), metaKey: false, ctrlKey: true, shiftKey: true }),
    ).toBe(true);
  });

  test.each([{ tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { isContentEditable: true }])(
    'is left to the person typing in %o',
    (field) => {
      expect(isSettingsShortcut(pressCommaOn(field))).toBe(false);
    },
  );
});
