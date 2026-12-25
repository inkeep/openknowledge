import { beforeEach, expect, test, vi } from 'vitest';
import { reloadWithoutFocus } from './reload-without-focus.ts';
import type { RecoverableWebContents } from './renderer-recovery.ts';

const ANOTHER_PROGRAM = 'another program';

const desktop = vi.hoisted(() => {
  const windows = new Map<unknown, FakeWindow>();
  const screen = {
    front: null as FakeWindow | 'another program' | null,
    windowsRefusesUs: () => screen.front === 'another program',
  };

  class FakeWindow {
    focusable = true;
    pageReloads = 0;
    readonly contents = {
      id: 1,
      reload: () => {
        this.pageReloads += 1;
        if (!this.focusable || this.place === 'hidden') return;
        if (this.place === 'shown' && screen.windowsRefusesUs()) return;
        this.place = 'shown';
        screen.front = this;
      },
      isDestroyed: () => false,
      getOSProcessId: () => 0,
    };
    place: 'shown' | 'minimized' | 'hidden';
    constructor(place: 'shown' | 'minimized' | 'hidden') {
      this.place = place;
      windows.set(this.contents, this);
    }
    isVisible = () => this.place === 'shown';
    isMinimized = () => this.place === 'minimized';
    setFocusable = (focusable: boolean) => {
      this.focusable = focusable;
      if (!focusable && this.place === 'shown') screen.front = 'another program';
    };
    focus = () => {
      if (!screen.windowsRefusesUs()) screen.front = this;
    };
  }

  return {
    FakeWindow,
    screen,
    getFocusedWindow: () => (screen.front instanceof FakeWindow ? screen.front : null),
    fromWebContents: (contents: unknown) => windows.get(contents) ?? null,
  };
});

vi.mock('electron', () => ({ BrowserWindow: desktop }));

beforeEach(() => {
  desktop.screen.front = null;
});

test.each(['shown', 'minimized', 'hidden'] as const)(
  'on Windows a %s window gets its page back where it is, and the keyboard stays with the window or program in front',
  (place) => {
    for (const front of [new desktop.FakeWindow('shown'), ANOTHER_PROGRAM] as const) {
      const behind = new desktop.FakeWindow(place);
      desktop.screen.front = front;

      reloadWithoutFocus(behind.contents, 'win32');

      expect(behind.pageReloads).toBe(1);
      expect(behind.place).toBe(place);
      expect(behind.focusable).toBe(true);
      expect(desktop.screen.front).toBe(front);
    }
  },
);

test.each(['shown', 'minimized'] as const)(
  'on Linux a %s window cannot take the focus while its page comes back',
  (place) => {
    const behind = new desktop.FakeWindow(place);
    const focusableDuringReload: boolean[] = [];
    const contents: RecoverableWebContents = {
      ...behind.contents,
      reload: () => focusableDuringReload.push(behind.focusable),
    };
    vi.spyOn(desktop, 'fromWebContents').mockReturnValueOnce(behind);

    reloadWithoutFocus(contents, 'linux');

    expect(focusableDuringReload).toEqual([false]);
    expect(behind.focusable).toBe(true);
  },
);

test('the window in front keeps the focus through its own reload', () => {
  const front = new desktop.FakeWindow('shown');
  front.focus();

  reloadWithoutFocus(front.contents, 'win32');

  expect(front.pageReloads).toBe(1);
  expect(desktop.screen.front).toBe(front);
});

test('a window can be focused again after a reload that threw', () => {
  const behind = new desktop.FakeWindow('minimized');
  const contents: RecoverableWebContents = {
    ...behind.contents,
    reload: () => {
      throw new Error('Object has been destroyed');
    },
  };
  vi.spyOn(desktop, 'fromWebContents').mockReturnValueOnce(behind);

  expect(() => reloadWithoutFocus(contents, 'win32')).toThrow('Object has been destroyed');
  expect(behind.focusable).toBe(true);
});
