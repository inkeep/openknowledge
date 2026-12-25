import { describe, expect, test, vi } from 'vitest';

import {
  closesWindowItself,
  LAUNCHER_BORNE_ORIGIN,
  LAUNCHER_FREE_ORIGIN,
  MENU_DISPATCH_KINDS,
  originForMenuDispatch,
  resolveMenuActionTarget,
  routeEditCommand,
} from './menu-action-target';

describe('resolveMenuActionTarget', () => {
  test('renderer menu actions target the dispatching window before focus fallbacks', () => {
    const sender = {};
    const dispatchingWindow = { id: 2 };
    const focusedWindow = { id: 1 };
    const fromWebContents = vi.fn(() => dispatchingWindow);
    const getFocusedWindow = vi.fn((): { id: number } | null => focusedWindow);
    const getAllWindows = vi.fn(() => [focusedWindow]);

    expect(
      resolveMenuActionTarget(sender, { fromWebContents, getFocusedWindow, getAllWindows }),
    ).toBe(dispatchingWindow);
    expect(fromWebContents).toHaveBeenCalledWith(sender);
    expect(getFocusedWindow).not.toHaveBeenCalled();
    expect(getAllWindows).not.toHaveBeenCalled();
  });

  test('native menu actions retain focused-window then first-window fallback ordering', () => {
    const focusedWindow = { id: 1 };
    const fallbackWindow = { id: 2 };
    const deps = {
      fromWebContents: vi.fn(() => null),
      getFocusedWindow: vi.fn((): { id: number } | null => focusedWindow),
      getAllWindows: vi.fn(() => [fallbackWindow]),
    };

    expect(resolveMenuActionTarget(null, deps)).toBe(focusedWindow);
    expect(deps.fromWebContents).not.toHaveBeenCalled();
    expect(deps.getAllWindows).not.toHaveBeenCalled();

    deps.getFocusedWindow.mockReturnValueOnce(null);
    expect(resolveMenuActionTarget(null, deps)).toBe(fallbackWindow);
  });
});

describe('closesWindowItself', () => {
  const deck = { hasPage: true, isApp: false };
  const app = { hasPage: true, isApp: true };
  const crashedApp = { hasPage: false, isApp: true };

  test.each([
    { what: 'a focused slide deck', contents: deck, focused: true, closes: true },
    { what: 'an unfocused slide deck', contents: deck, focused: false, closes: false },
    { what: 'a focused app window', contents: app, focused: true, closes: false },
    {
      what: 'a focused app window without a page',
      contents: crashedApp,
      focused: true,
      closes: true,
    },
    {
      what: 'an unfocused app window without a page',
      contents: crashedApp,
      focused: false,
      closes: false,
    },
  ])('Close tab on $what: $closes', ({ contents, focused, closes }) => {
    const target = { webContents: contents, isFocused: () => focused };
    const deps = {
      hasNoPage: ({ hasPage }: typeof contents) => !hasPage,
      runsAppRenderer: ({ isApp }: typeof contents) => isApp,
    };
    expect(closesWindowItself('close-active-tab-or-window', target, deps)).toBe(closes);
    expect(closesWindowItself('new-doc', target, deps)).toBe(false);
  });
});

describe('menu action origins', () => {
  test('the two origins carry the bit the capture path reads', () => {
    expect(LAUNCHER_FREE_ORIGIN).toEqual({ launcherBorne: false });
    expect(LAUNCHER_BORNE_ORIGIN).toEqual({ launcherBorne: true });
  });

  test('both are frozen, so one dispatch cannot poison every later one', () => {
    expect(Object.isFrozen(LAUNCHER_FREE_ORIGIN)).toBe(true);
    expect(Object.isFrozen(LAUNCHER_BORNE_ORIGIN)).toBe(true);
    expect(() => {
      (LAUNCHER_FREE_ORIGIN as { launcherBorne: boolean }).launcherBorne = true;
    }).toThrow();
    expect(LAUNCHER_FREE_ORIGIN.launcherBorne).toBe(false);
  });
});

describe('originForMenuDispatch', () => {
  test('only menu-action is launcher-borne', () => {
    expect(originForMenuDispatch('menu-action')).toBe(LAUNCHER_BORNE_ORIGIN);
    for (const kind of MENU_DISPATCH_KINDS.filter((k) => k !== 'menu-action')) {
      expect(originForMenuDispatch(kind)).toBe(LAUNCHER_FREE_ORIGIN);
    }
  });
});

describe('routeEditCommand', () => {
  function contents(id: number) {
    return { id, undo: vi.fn(), redo: vi.fn(), pasteAndMatchStyle: vi.fn() };
  }

  test.each(['undo', 'redo', 'pasteAndMatchStyle'] as const)(
    'an app renderer with focus gets the %s menu action, not the built-in edit command',
    (direction) => {
      const app = contents(7);
      const sent: [string, unknown][] = [];

      routeEditCommand(direction, app, {
        runsAppRenderer: (focused) => focused.id === 7,
        sendToAppRenderer: (action, focused) => sent.push([action, focused]),
      });

      expect(sent).toEqual([[direction, app]]);
      expect(app.undo).not.toHaveBeenCalled();
      expect(app.redo).not.toHaveBeenCalled();
      expect(app.pasteAndMatchStyle).not.toHaveBeenCalled();
    },
  );

  test.each(['undo', 'redo', 'pasteAndMatchStyle'] as const)(
    'other focused web contents, such as DevTools or a slides window, run their own %s',
    (direction) => {
      const other = contents(9);
      const sent: [string, unknown][] = [];

      routeEditCommand(direction, other, {
        runsAppRenderer: (focused) => focused.id === 7,
        sendToAppRenderer: (action, focused) => sent.push([action, focused]),
      });

      expect(sent).toEqual([]);
      expect(other[direction]).toHaveBeenCalledTimes(1);
    },
  );

  test('with nothing focused the action goes to the app renderer window fallback', () => {
    const sent: [string, unknown][] = [];

    routeEditCommand('undo', null, {
      runsAppRenderer: () => true,
      sendToAppRenderer: (action, focused) => sent.push([action, focused]),
    });

    expect(sent).toEqual([['undo', null]]);
  });
});
