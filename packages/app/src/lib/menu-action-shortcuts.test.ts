import { afterEach, expect, test, vi } from 'vitest';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from './local-menu-action-bus';
import { installMenuActionShortcuts } from './menu-action-shortcuts';
import { OK_MENU_ACTIONS } from './ok-menu-actions.test-helper';
import { __resetViewMenuStateForTests, setViewMenuState } from './view-menu-state-store';

vi.mock(import('@tiptap/core'), async (importOriginal) => ({
  ...(await importOriginal()),
  isMacOS: () => true,
}));

function pressShowHiddenFiles(shiftKey = true): boolean {
  const keydown = Object.assign(new Event('keydown', { cancelable: true }), {
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey,
    key: shiftKey ? '>' : '.',
    code: 'Period',
  });
  window.dispatchEvent(keydown);
  return keydown.defaultPrevented;
}

function openPage(host: { okDesktop?: object }): string[] {
  vi.stubGlobal('window', Object.assign(new EventTarget(), host));
  const ran: string[] = [];
  subscribeLocalMenuAction(OK_MENU_ACTIONS, (action) => ran.push(action));
  return ran;
}

afterEach(() => {
  __resetViewMenuStateForTests();
  __resetLocalMenuActionBusForTests();
  vi.unstubAllGlobals();
});

test('⇧⌘ . in a browser shows hidden files while that can be changed, and is otherwise left to the page', () => {
  const ran = openPage({});
  const uninstall = installMenuActionShortcuts(window);

  setViewMenuState({ canChangeShowHiddenFiles: false });
  expect(pressShowHiddenFiles()).toBe(false);
  expect(ran).toEqual([]);

  setViewMenuState({ canChangeShowHiddenFiles: true });
  expect(pressShowHiddenFiles(false)).toBe(false);
  expect(pressShowHiddenFiles()).toBe(true);
  uninstall();
  expect(pressShowHiddenFiles()).toBe(false);
  expect(ran).toEqual(['toggle-show-hidden-files']);
});

test('in the desktop app the native menu runs ⇧⌘ ., so the page does not run it a second time', () => {
  const ran = openPage({ okDesktop: {} });
  setViewMenuState({ canChangeShowHiddenFiles: true });
  installMenuActionShortcuts(window);
  expect(pressShowHiddenFiles()).toBe(false);
  expect(ran).toEqual([]);
});
