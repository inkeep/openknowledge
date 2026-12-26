import { EventEmitter } from 'node:events';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { BrainIdentitySchema } from '@inkeep/openknowledge-core/names';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AppWindowId } from './app-windows/registry.ts';
import type { MacosSpacesBridge } from './macos-spaces.ts';
import { type BrainShownChange, installNoteWindows } from './note-window.ts';
import { createRestoreSpaceCoordinator } from './restore-space-coordinator.ts';
import type { PersistedWindowBounds, RestoredWindow, WindowIdentity } from './state-store.ts';
import {
  createWindowPlacement,
  MIN_VISIBLE_WIDTH_PX,
  type PlacementRect,
  resolveRestoredPlacement,
  sortWindowsByFocusSequence,
  TITLE_BAR_REACH_PX,
} from './window-placement.ts';

const MIN_SIZE = { width: 720, height: 480 };
const PRIMARY = { x: 0, y: 25, width: 1920, height: 1055 };
const SECONDARY_RIGHT = { x: 1920, y: 0, width: 2560, height: 1415 };

function bounds(overrides: Partial<PersistedWindowBounds> = {}): PersistedWindowBounds {
  return {
    x: 320,
    y: 152,
    width: 1280,
    height: 800,
    isMaximized: false,
    isFullScreen: false,
    ...overrides,
  };
}

describe('resolveRestoredPlacement', () => {
  test('no saved bounds → null (cascade fallback)', () => {
    expect(
      resolveRestoredPlacement({ saved: undefined, workAreas: [PRIMARY], minSize: MIN_SIZE }),
    ).toBeNull();
  });

  test('saved frame fully inside a display restores verbatim', () => {
    const placement = resolveRestoredPlacement({
      saved: bounds(),
      workAreas: [PRIMARY],
      minSize: MIN_SIZE,
    });
    expect(placement).toEqual({
      bounds: { x: 320, y: 152, width: 1280, height: 800 },
      maximize: false,
      fullscreen: false,
    });
  });

  test('frame on a secondary display restores there (multi-monitor)', () => {
    const placement = resolveRestoredPlacement({
      saved: bounds({ x: 2200, y: 60 }),
      workAreas: [PRIMARY, SECONDARY_RIGHT],
      minSize: MIN_SIZE,
    });
    expect(placement?.bounds).toEqual({ x: 2200, y: 60, width: 1280, height: 800 });
  });

  test('frame on an unplugged display → null (cascade fallback)', () => {
    const placement = resolveRestoredPlacement({
      saved: bounds({ x: 2200, y: 60 }),
      workAreas: [PRIMARY],
      minSize: MIN_SIZE,
    });
    expect(placement).toBeNull();
  });

  test('sliver overlap below the visibility floor → null', () => {
    const placement = resolveRestoredPlacement({
      saved: bounds({ x: PRIMARY.x + PRIMARY.width - (MIN_VISIBLE_WIDTH_PX - 1) }),
      workAreas: [PRIMARY],
      minSize: MIN_SIZE,
    });
    expect(placement).toBeNull();
  });

  test('title bar above the work area top → null (unreachable drag handle)', () => {
    const placement = resolveRestoredPlacement({
      saved: bounds({ y: PRIMARY.y - 1 }),
      workAreas: [PRIMARY],
      minSize: MIN_SIZE,
    });
    expect(placement).toBeNull();
  });

  test('title bar below the reachable strip at the bottom → null', () => {
    const placement = resolveRestoredPlacement({
      saved: bounds({ y: PRIMARY.y + PRIMARY.height - (TITLE_BAR_REACH_PX - 1) }),
      workAreas: [PRIMARY],
      minSize: MIN_SIZE,
    });
    expect(placement).toBeNull();
  });

  test('sub-minimum saved size clamps up to the window class floor', () => {
    const placement = resolveRestoredPlacement({
      saved: bounds({ width: 200, height: 100 }),
      workAreas: [PRIMARY],
      minSize: MIN_SIZE,
    });
    expect(placement?.bounds.width).toBe(MIN_SIZE.width);
    expect(placement?.bounds.height).toBe(MIN_SIZE.height);
  });

  test('maximize / fullscreen flags pass through', () => {
    expect(
      resolveRestoredPlacement({
        saved: bounds({ isMaximized: true }),
        workAreas: [PRIMARY],
        minSize: MIN_SIZE,
      })?.maximize,
    ).toBe(true);
    expect(
      resolveRestoredPlacement({
        saved: bounds({ isFullScreen: true }),
        workAreas: [PRIMARY],
        minSize: MIN_SIZE,
      })?.fullscreen,
    ).toBe(true);
  });

  test('negative coordinates on a display arranged left/above restore fine', () => {
    const LEFT_DISPLAY = { x: -1920, y: -500, width: 1920, height: 1080 };
    const placement = resolveRestoredPlacement({
      saved: bounds({ x: -1600, y: -400 }),
      workAreas: [LEFT_DISPLAY, PRIMARY],
      minSize: MIN_SIZE,
    });
    expect(placement?.bounds).toEqual({ x: -1600, y: -400, width: 1280, height: 800 });
  });
});

describe('sortWindowsByFocusSequence', () => {
  const proj = (brainPath: string): RestoredWindow => ({ kind: 'project', projectPath: brainPath });
  const file = (filePath: string): RestoredWindow => ({ kind: 'file', filePath });

  test('orders least → most recently focused, across brains and loose files', () => {
    const seq = new Map([
      ['/a', 3],
      ['/notes/todo.md', 9],
      ['/c', 5],
    ]);
    expect(
      sortWindowsByFocusSequence([proj('/a'), file('/notes/todo.md'), proj('/c')], seq),
    ).toEqual([proj('/a'), proj('/c'), file('/notes/todo.md')]);
  });

  test('never-focused windows sort first, preserving relative order', () => {
    const seq = new Map([['/focused', 4]]);
    expect(sortWindowsByFocusSequence([proj('/x'), proj('/focused'), file('/y.md')], seq)).toEqual([
      proj('/x'),
      file('/y.md'),
      proj('/focused'),
    ]);
  });

  test('does not mutate the input', () => {
    const windows = [proj('/b'), proj('/a')];
    sortWindowsByFocusSequence(
      windows,
      new Map([
        ['/a', 1],
        ['/b', 2],
      ]),
    );
    expect(windows).toEqual([proj('/b'), proj('/a')]);
  });

  test('empty input → empty output', () => {
    expect(sortWindowsByFocusSequence([], new Map())).toEqual([]);
  });
});

const CURSOR = { x: 4480, y: 0, width: 1600, height: 1000 };

function placementRig(platform: NodeJS.Platform = 'darwin') {
  const primary = { id: 1, bounds: PRIMARY, workArea: PRIMARY };
  const secondary = { id: 2, bounds: SECONDARY_RIGHT, workArea: SECONDARY_RIGHT };
  const cursor = { id: 3, bounds: CURSOR, workArea: CURSOR };
  const shown = new Set<object>();
  const elsewhere = new Set<object>();
  const moves: string[] = [];
  const spaces: MacosSpacesBridge = {
    available: true,
    canMoveSpaces: true,
    captureSpace: () => null,
    isOnActiveSpace: (win) => (shown.has(win) ? !elsewhere.has(win) : null),
    isAssignedToSpace: () => ({ assigned: true, spaceCount: 1 }),
    moveToSpaceUuid: (_win, target) => {
      moves.push(target.spaceUuid);
      return { outcome: 'moved' };
    },
  };
  const restoreSpaces = createRestoreSpaceCoordinator({
    bridge: spaces,
    mayRaise: () => false,
    report: () => {},
  });
  onTestFinished(() => restoreSpaces.dispose());
  const placement = createWindowPlacement({
    platform,
    screen: {
      on: () => {},
      getAllDisplays: () => [primary, secondary, cursor],
      getPrimaryDisplay: () => primary,
      getDisplayMatching: ({ x }) =>
        x >= CURSOR.x ? cursor : x >= SECONDARY_RIGHT.x ? secondary : primary,
    },
    cursorDisplay: () => cursor,
    spaces,
    focused: () => null,
    restoreSpaces,
  });
  function open(
    kind: 'main' | 'lone-file',
    saved: PersistedWindowBounds | null,
    {
      display,
      restore,
      hidden = false,
    }: { display?: number; restore?: WindowIdentity; hidden?: boolean } = {},
  ) {
    const win = Object.assign(new EventEmitter(), {
      frame: { x: 0, y: 25, width: 1280, height: 800 },
      fullscreen: false,
      webContents: new EventEmitter(),
      getNativeWindowHandle: () => Buffer.alloc(8),
      focus: vi.fn(),
      maximize: vi.fn(),
      getBounds: () => win.frame,
      getNormalBounds: () => win.frame,
      setBounds: (rect: typeof win.frame) => {
        win.frame = rect;
      },
      setFullScreen: (value: boolean) => {
        win.fullscreen = value;
      },
      isVisible: () => shown.has(win),
      isFullScreen: () => win.fullscreen,
      isMaximized: () => false,
      isMinimized: () => false,
      isDestroyed: () => false,
      show() {
        shown.add(win);
        win.emit('show');
      },
    });
    placement.placeAppWindow(win, saved, MIN_SIZE, {
      kind,
      restore,
      externalOpen: display === undefined ? undefined : { preferredDisplayId: display },
    });
    if (!hidden) win.show();
    return win;
  }
  return { open, elsewhere, moves, boundsOf: placement.boundsOf };
}

test.each(['main', 'lone-file'] as const)(
  'an external %s window centers on its display unless a peer on this Space can anchor it',
  (kind) => {
    const r = placementRig();
    r.open('main', bounds());
    const peer = r.open('lone-file', bounds({ x: 2010, y: 90 }));
    expect(peer.frame).toEqual({ x: 2010, y: 90, width: 1280, height: 800 });
    const centered = { x: 2320, y: 157, width: 1760, height: 1100 };
    r.elsewhere.add(peer);
    const local = r.open(kind, null, { display: 2 });
    expect(local.frame).toEqual(centered);
    r.elsewhere.add(local);
    r.elsewhere.delete(peer);
    expect(r.open(kind, null, { display: 2, hidden: true }).frame).toMatchObject({
      x: 2038,
      y: 118,
    });
    expect(r.open(kind, null, { display: 42 }).frame).toEqual({
      x: 4624,
      y: 90,
      width: 1312,
      height: 820,
    });
  },
);

test.each([
  ['minimized', { isMinimized: () => true }],
  ['fullscreen', { isFullScreen: () => true }],
] as const)('a %s peer does not anchor an external window', (_state, state) => {
  const r = placementRig();
  Object.assign(r.open('main', bounds({ x: 2010, y: 90 })), state);
  expect(r.open('main', null, { display: 2 }).frame).toMatchObject({ x: 2320, y: 157 });
});

test('a window still returning to another Space does not anchor an external window', () => {
  const r = placementRig();
  r.open('main', bounds({ x: 2010, y: 90 }), {
    restore: { spatial: { macos: { spaceUuid: 'west' } } },
    hidden: true,
  });
  expect(r.open('main', null, { display: 2 }).frame).toMatchObject({ x: 2320, y: 157 });
});

test.each([
  ['main', undefined],
  ['lone-file', undefined],
  ['main', 2],
  ['lone-file', 2],
] as const)(
  '%s windows opened together for display %s step apart before any of them shows',
  (kind, display) => {
    const r = placementRig();
    const [first, second, third] = [1, 2, 3].map(
      () => r.open(kind, null, { display, hidden: true }).frame,
    );
    expect(second).toMatchObject({ x: first.x + 28, y: first.y + 28 });
    expect(third).toMatchObject({ x: first.x + 56, y: first.y + 56 });
  },
);

test('placing a restored window returns it to its saved Space, or to fullscreen', ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const r = placementRig();
  r.open('main', bounds(), { restore: { spatial: { macos: { spaceUuid: 'west' } } } });
  const fullscreen = r.open('main', bounds({ isFullScreen: true }), { restore: {} });
  vi.runAllTimers();
  expect(r.moves).toEqual(['west']);
  expect(fullscreen.fullscreen).toBe(true);
});

test('quitting before a restored window goes fullscreen saves it as fullscreen, and an ordinary one as ordinary', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const r = placementRig();
  const restore = { spatial: { macos: { spaceUuid: 'west' } } };
  const ordinary = r.open('main', bounds(), { restore, hidden: true });
  const saved = bounds({ isFullScreen: true });
  const fullscreen = r.open('main', saved, { restore, hidden: true });
  const expectSaved = () => {
    expect(r.boundsOf(fullscreen)).toEqual(saved);
    expect(r.boundsOf(ordinary)).toEqual(bounds());
  };
  expectSaved();
  fullscreen.show();
  vi.advanceTimersByTime(1000);
  expect(fullscreen.fullscreen).toBe(false);
  expectSaved();
  ordinary.show();
  vi.runAllTimers();
  expect(fullscreen.fullscreen).toBe(true);
  expectSaved();
});

interface WindowsScreen {
  readonly id: number;
  readonly scaleFactor: number;
  readonly pixels: PlacementRect;
  readonly bounds: PlacementRect;
  readonly workArea: PlacementRect;
}

function windowsScreen(
  id: number,
  percent: number,
  pixels: PlacementRect,
  taskbar: number,
  left = 0,
): WindowsScreen {
  const scaleFactor = percent / 100;
  const width = pixels.width / scaleFactor;
  return {
    id,
    scaleFactor,
    pixels,
    bounds: { x: left, y: 0, width, height: pixels.height / scaleFactor },
    workArea: { x: left, y: 0, width, height: (pixels.height - taskbar) / scaleFactor },
  };
}

function overlap(a: PlacementRect, b: PlacementRect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(width, 0) * Math.max(height, 0);
}

function mostlyOn(
  rect: PlacementRect,
  screens: readonly WindowsScreen[],
  units: 'pixels' | 'bounds',
): WindowsScreen {
  return screens.reduce((best, screen) =>
    overlap(rect, screen[units]) > overlap(rect, best[units]) ? screen : best,
  );
}

const UNSEEN_BORDER = 7;

function roundAwayFromZero(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value));
}

function scaledSize(start: number, length: number, scale: number): number {
  const factor = Math.fround(scale);
  return (
    Math.ceil(Math.fround((start + length) * factor)) - Math.floor(Math.fround(start * factor))
  );
}

function windowsDesktop(...initial: [WindowsScreen, ...WindowsScreen[]]) {
  let screens = initial;
  const display = Object.assign(new EventEmitter(), {
    getAllDisplays: () => screens,
    getPrimaryDisplay: () => screens[0],
    getDisplayMatching: (rect: PlacementRect) => mostlyOn(rect, screens, 'bounds'),
  });
  const spaces: MacosSpacesBridge = {
    available: false,
    canMoveSpaces: false,
    captureSpace: () => null,
    isOnActiveSpace: () => null,
    isAssignedToSpace: () => null,
    moveToSpaceUuid: () => ({ outcome: 'unavailable' }),
  };
  function startApp() {
    const restoreSpaces = createRestoreSpaceCoordinator({
      bridge: spaces,
      mayRaise: () => false,
      report: () => {},
    });
    onTestFinished(() => restoreSpaces.dispose());
    const placement = createWindowPlacement({
      platform: 'win32',
      screen: display,
      cursorDisplay: () => screens[0],
      spaces,
      focused: () => null,
      restoreSpaces,
    });
    function open(kind: 'main' | 'lone-file' | 'note', saved: PersistedWindowBounds | null) {
      let scale = screens[0].scaleFactor;
      const win = Object.assign(new EventEmitter(), {
        pixels: { x: 0, y: 0, width: 0, height: 0 },
        webContents: new EventEmitter(),
        getNativeWindowHandle: () => Buffer.alloc(8),
        focus: vi.fn(),
        isVisible: () => !win.closed && !win.minimized,
        setFullScreen(value: boolean) {
          win.fullScreen = value;
        },
        maximize() {
          win.maximized = true;
        },
        minimized: false,
        maximized: false,
        fullScreen: false,
        closed: false,
        getBounds: () => {
          const on = mostlyOn(win.pixels, screens, 'pixels');
          const { x, y, width, height } = win.pixels;
          return {
            x: roundAwayFromZero(on.bounds.x + (x - on.pixels.x) / on.scaleFactor) + UNSEEN_BORDER,
            y: roundAwayFromZero(on.bounds.y + (y - on.pixels.y) / on.scaleFactor),
            width: scaledSize(x, width, 1 / on.scaleFactor) - 2 * UNSEEN_BORDER,
            height: scaledSize(y, height, 1 / on.scaleFactor) - UNSEEN_BORDER,
          };
        },
        getNormalBounds: () => win.getBounds(),
        setBounds: (rect: PlacementRect) => {
          const to = mostlyOn(rect, screens, 'bounds');
          const x = rect.x - UNSEEN_BORDER;
          win.pixels = {
            x: roundAwayFromZero(to.pixels.x + (x - to.bounds.x) * to.scaleFactor),
            y: roundAwayFromZero(to.pixels.y + (rect.y - to.bounds.y) * to.scaleFactor),
            width: scaledSize(x, rect.width + 2 * UNSEEN_BORDER, to.scaleFactor),
            height: scaledSize(rect.y, rect.height + UNSEEN_BORDER, to.scaleFactor),
          };
          const now = mostlyOn(win.pixels, screens, 'pixels').scaleFactor;
          if (now === scale) return;
          win.pixels.width = Math.round((win.pixels.width * now) / scale);
          win.pixels.height = Math.round((win.pixels.height * now) / scale);
          scale = now;
        },
        isFullScreen: () => win.fullScreen,
        isMaximized: () => win.maximized,
        isMinimized: () => win.minimized,
        isDestroyed: () => win.closed,
        close() {
          win.closed = true;
          win.emit('closed');
        },
      });
      const { workArea } = screens[0];
      win.setBounds({
        x: 0,
        y: 0,
        width: Math.min(1280, workArea.width),
        height: Math.min(800, workArea.height),
      });
      placement.placeAppWindow(win, saved, MIN_SIZE, { kind });
      return win;
    }
    return { open, boundsOf: placement.boundsOf };
  }
  function changeScreens(...next: [WindowsScreen, ...WindowsScreen[]]) {
    const event =
      next.length === screens.length
        ? 'display-metrics-changed'
        : next.length > screens.length
          ? 'display-added'
          : 'display-removed';
    screens = next;
    display.emit(event);
  }
  return { startApp, changeScreens };
}

const LAPTOP_AT_150 = windowsScreen(1, 150, { x: 0, y: 0, width: 1920, height: 1080 }, 72);
const LAPTOP_AT_200 = windowsScreen(1, 200, { x: 0, y: 0, width: 1920, height: 1080 }, 96);
const LAPTOP_AT_125 = windowsScreen(1, 125, { x: 0, y: 0, width: 1920, height: 1080 }, 60);
const LAPTOP_AT_100 = windowsScreen(1, 100, { x: 0, y: 0, width: 1920, height: 1080 }, 48);
const SECOND_PIXELS = { x: 1920, y: 0, width: 2560, height: 1440 };
const SECOND_AT_125 = windowsScreen(2, 125, SECOND_PIXELS, 60, 1280);
const SECOND_AT_150 = windowsScreen(2, 150, SECOND_PIXELS, 72, 1920);
const SECOND_ABOVE: WindowsScreen = {
  id: 2,
  scaleFactor: 1.25,
  pixels: { x: 0, y: -1440, width: 2560, height: 1440 },
  bounds: { x: 0, y: -1152, width: 2048, height: 1152 },
  workArea: { x: 0, y: -1152, width: 2048, height: 1104 },
};

const READ_BACK_LARGER = 4;

function expectInside(rect: PlacementRect, area: PlacementRect) {
  expect(rect.x).toBeGreaterThanOrEqual(area.x);
  expect(rect.y).toBeGreaterThanOrEqual(area.y);
  expect(rect.x + rect.width).toBeLessThanOrEqual(area.x + area.width + READ_BACK_LARGER);
  expect(rect.y + rect.height).toBeLessThanOrEqual(area.y + area.height + READ_BACK_LARGER);
}

function expectSize(rect: PlacementRect, size: { width: number; height: number }) {
  for (const side of ['width', 'height'] as const) {
    expect(rect[side]).toBeGreaterThanOrEqual(size[side]);
    expect(rect[side]).toBeLessThanOrEqual(size[side] + READ_BACK_LARGER);
  }
}

test.each([
  ['150 %', LAPTOP_AT_150],
  ['125 %', LAPTOP_AT_125],
  ['100 %', LAPTOP_AT_100],
])(
  'a file opened beside a brain window on a Windows laptop at %s stays inside the free space',
  (_scale, laptop) => {
    const app = windowsDesktop(laptop).startApp();
    app.open('main', null);
    const file = app.open('lone-file', null);
    expectInside(file.getBounds(), laptop.workArea);
    expectSize(file.getBounds(), {
      width: Math.min(1280, laptop.workArea.width),
      height: Math.min(800, laptop.workArea.height),
    });
  },
);

test.each([
  {
    where: 'on a second screen at 125 % beside a laptop at 150 %',
    screens: [LAPTOP_AT_150, SECOND_AT_125],
    pixels: { x: 2394, y: 114, width: 1618, height: 849 },
  },
  {
    where: 'on a second screen at 150 % beside a laptop at 100 %',
    screens: [LAPTOP_AT_100, SECOND_AT_150],
    pixels: { x: 2394, y: 114, width: 1618, height: 849 },
  },
  {
    where: 'across both screens, a sliver on the laptop at 150 %',
    screens: [LAPTOP_AT_150, SECOND_AT_125],
    pixels: { x: 1837, y: 115, width: 1618, height: 918 },
  },
  {
    where: 'across both screens, a sixth on the laptop at 150 %',
    screens: [LAPTOP_AT_150, SECOND_AT_125],
    pixels: { x: 1694, y: 118, width: 1351, height: 708 },
  },
  {
    where: 'on the laptop at 150 % beside a second screen at 125 %',
    screens: [LAPTOP_AT_150, SECOND_AT_125],
    pixels: { x: 140, y: 60, width: 1618, height: 849 },
  },
] as const)(
  'a window $where comes back in the same size at every start, however often it is moved in between',
  ({ screens: [laptop, second], pixels }) => {
    const desktop = windowsDesktop(laptop, second);
    let app = desktop.startApp();
    let win = app.open('main', bounds());
    win.pixels = { ...pixels };
    win.emit('resized');
    for (let start = 0; start < 6; start += 1) {
      const saved = app.boundsOf(win);
      app = desktop.startApp();
      win = app.open('main', saved);
      expect(app.boundsOf(win)).toEqual(saved);
      for (const side of ['width', 'height'] as const) {
        expect(win.pixels[side]).toBeGreaterThanOrEqual(pixels[side]);
        expect(win.pixels[side]).toBeLessThanOrEqual(pixels[side] + 3);
      }
      win.pixels.x += 1;
      win.pixels.y += 1;
      win.emit('moved');
    }
  },
);

test.each([
  { width: 1180, height: 600 },
  { width: 1181, height: 601 },
])(
  'a window of $width x $height across a laptop at 100 % and a second screen at 150 % is not shrunk after Windows scaled it',
  (size) => {
    const app = windowsDesktop(LAPTOP_AT_100, SECOND_AT_150).startApp();
    expectSize(app.open('main', bounds({ x: 1360, y: 450, ...size })).getBounds(), size);
  },
);

test.each(['main', 'lone-file'] as const)(
  'a new %s window beside one on a second screen at 125 % opens there in its size, not five sixths of it',
  (kind) => {
    const app = windowsDesktop(LAPTOP_AT_150, SECOND_AT_125).startApp();
    app.open('main', bounds({ x: 1300, y: 40, width: 1000, height: 600 }));
    const opened = app.open(kind, null).getBounds();
    expectInside(opened, SECOND_AT_125.workArea);
    expectSize(
      opened,
      kind === 'main' ? { width: 1448, height: 905 } : { width: 1280, height: 672 },
    );
  },
);

describe('when the screens of a Windows computer change', () => {
  const FILLS_THE_LAPTOP = { x: -11, y: 0, width: 1942, height: 1019 };
  const PUSHED_UNDER_THE_TASKBAR = { x: -11, y: -11, width: 1942, height: 1102 };

  function laptopApp() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const desktop = windowsDesktop(LAPTOP_AT_150);
    const app = desktop.startApp();
    const win = app.open('main', null);
    expect(win.pixels).toEqual(FILLS_THE_LAPTOP);
    return { ...desktop, ...app, win };
  }

  test.each([
    ['to the right', SECOND_AT_125],
    ['above', SECOND_ABOVE],
  ])(
    'a window that Windows pushed under the taskbar for a second screen %s comes back into the free space, once they stand still',
    (_where, second) => {
      const { win, changeScreens } = laptopApp();
      win.pixels = { ...PUSHED_UNDER_THE_TASKBAR };
      changeScreens(LAPTOP_AT_150);
      vi.advanceTimersByTime(900);
      changeScreens(LAPTOP_AT_150, second);
      vi.advanceTimersByTime(900);
      expect(win.pixels).toEqual(PUSHED_UNDER_THE_TASKBAR);
      vi.runAllTimers();
      expect(win.pixels).toEqual(FILLS_THE_LAPTOP);
    },
  );

  test.each([
    {
      change: 'the taskbar gets taller',
      laptop: windowsScreen(1, 150, LAPTOP_AT_150.pixels, 144),
      pixels: FILLS_THE_LAPTOP,
    },
    {
      change: 'the scale goes from 150 to 200 %',
      laptop: LAPTOP_AT_200,
      pixels: { x: -14, y: 0, width: 2589, height: 1359 },
    },
  ])('a window comes back into the free space when $change', ({ laptop, pixels }) => {
    const { win, changeScreens } = laptopApp();
    win.pixels = { ...pixels };
    changeScreens(laptop);
    vi.runAllTimers();
    expectInside(win.getBounds(), laptop.workArea);
  });

  test('a window snapped to the right half stays, though its size reads back a little too large', () => {
    const { win, changeScreens } = laptopApp();
    const snapped = { x: 949, y: 0, width: 982, height: 1019 };
    win.pixels = { ...snapped };
    expect(win.getBounds()).toEqual({ x: 640, y: 0, width: 642, height: 673 });
    changeScreens(LAPTOP_AT_150);
    vi.runAllTimers();
    expect(win.pixels).toEqual(snapped);
  });

  test.each(['maximized', 'fullScreen', 'minimized'] as const)(
    'a %s window is left to Windows',
    (state) => {
      const { win, changeScreens } = laptopApp();
      win[state] = true;
      win.pixels = { ...PUSHED_UNDER_THE_TASKBAR };
      changeScreens(LAPTOP_AT_150, SECOND_AT_125);
      vi.runAllTimers();
      expect(win.pixels).toEqual(PUSHED_UNDER_THE_TASKBAR);
    },
  );

  test('a window that was minimized while a screen went comes inside once it is restored', () => {
    const { win, changeScreens } = laptopApp();
    win.minimized = true;
    changeScreens(LAPTOP_AT_150, SECOND_AT_125);
    vi.runAllTimers();
    changeScreens(LAPTOP_AT_150);
    vi.runAllTimers();
    win.minimized = false;
    win.pixels = { ...PUSHED_UNDER_THE_TASKBAR };
    win.emit('restore');
    vi.runAllTimers();
    expect(win.pixels).toEqual(FILLS_THE_LAPTOP);
  });

  test('a window across two screens stays there while both are there, and comes inside in its size when one is gone', () => {
    const { open, boundsOf, changeScreens } = laptopApp();
    const win = open('main', bounds({ x: 101, y: 41, width: 901, height: 491 }));
    changeScreens(LAPTOP_AT_150, SECOND_AT_125);
    win.pixels.x = 900;
    win.emit('moved');
    const across = { ...win.pixels };
    changeScreens(LAPTOP_AT_150, SECOND_AT_125);
    vi.runAllTimers();
    expect(win.pixels).toEqual(across);
    changeScreens(LAPTOP_AT_150);
    vi.runAllTimers();
    expect(boundsOf(win)).toMatchObject({ x: 379, y: 41, width: 901, height: 491 });
  });

  test('a window that somebody hung over the edge stays, whether before or after the change', () => {
    const { win, changeScreens } = laptopApp();
    const hung = { x: 1200, y: 90, width: 1351, height: 708 };
    win.pixels = { ...hung };
    win.emit('moved');
    changeScreens(LAPTOP_AT_150);
    vi.runAllTimers();
    expect(win.pixels).toEqual(hung);

    win.pixels = { ...PUSHED_UNDER_THE_TASKBAR };
    changeScreens(LAPTOP_AT_150);
    win.pixels = { ...hung, y: 300 };
    win.emit('resized');
    vi.runAllTimers();
    expect(win.pixels).toEqual({ ...hung, y: 300 });
  });

  test('a window left over the edge of the second screen stays there when only the scale of the laptop changes', () => {
    const { win, changeScreens } = laptopApp();
    changeScreens(LAPTOP_AT_150, SECOND_AT_125);
    const hung = { x: 4000, y: 90, width: 1351, height: 708 };
    win.pixels = { ...hung };
    win.emit('moved');
    changeScreens(LAPTOP_AT_125, windowsScreen(2, 125, SECOND_PIXELS, 60, 1536));
    vi.runAllTimers();
    expect(win.pixels).toEqual(hung);
  });

  test('a window left over the edge comes inside when its screen got smaller under it', () => {
    const { win, changeScreens } = laptopApp();
    const smaller = windowsScreen(1, 150, { x: 0, y: 0, width: 1440, height: 1080 }, 72);
    win.pixels = { x: 1200, y: 90, width: 1351, height: 708 };
    win.emit('moved');
    changeScreens(smaller);
    vi.runAllTimers();
    expectInside(win.getBounds(), smaller.workArea);
  });

  describe('a note window left over the edge, put away with its brain and brought back', () => {
    const BRAIN = BrainIdentitySchema.parse({
      host: 'device',
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
    });

    function noteLeftOverTheEdge() {
      const app = laptopApp();
      const notes: ReturnType<typeof app.open>[] = [];
      let tell: (change: BrainShownChange) => void = () => {};
      const noteWindows = installNoteWindows<(typeof notes)[number]>({
        presence: {
          shownBrains: () => [],
          showing: () => [],
          onBrainShown(listener) {
            tell = listener;
            return () => {};
          },
        },
        openWindow({ placement }) {
          const window = app.open(
            'note',
            placement.kind === 'where-it-was' ? placement.bounds : null,
          );
          return { id: notes.push(window) as AppWindowId, window };
        },
        focusWindow: () => {},
        identityOf: () => ({}),
        boundsOf: app.boundsOf,
        deliverMainAction: () => {},
      });
      noteWindows.open({ brain: BRAIN, path: storedDocumentPath('notes/alpha.md') });
      const shownNote = () => {
        const note = notes.findLast((window) => !window.closed);
        if (note === undefined) throw new Error('no note window is open');
        return note;
      };
      shownNote().pixels.x = 1200;
      shownNote().emit('moved');
      return {
        ...app,
        shownNote,
        switchAwayAndBack(meanwhile: () => void = () => {}) {
          const before = shownNote();
          tell({ brain: BRAIN, shown: false });
          expect(before.closed).toBe(true);
          meanwhile();
          tell({ brain: BRAIN, shown: true });
        },
      };
    }

    test('is where it was, each time, and stays there when the screens report a change', () => {
      const { boundsOf, changeScreens, shownNote, switchAwayAndBack } = noteLeftOverTheEdge();
      const left = boundsOf(shownNote());
      expect(left.x + left.width).toBeGreaterThan(LAPTOP_AT_150.workArea.width + 100);
      switchAwayAndBack();
      expect(boundsOf(shownNote())).toEqual(left);
      changeScreens(LAPTOP_AT_150);
      vi.runAllTimers();
      switchAwayAndBack();
      expect(boundsOf(shownNote())).toEqual(left);
    });

    test('comes inside when its screen got smaller meanwhile', () => {
      const { changeScreens, shownNote, switchAwayAndBack } = noteLeftOverTheEdge();
      const smaller = windowsScreen(1, 150, { x: 0, y: 0, width: 1600, height: 1080 }, 72);
      switchAwayAndBack(() => changeScreens(smaller));
      expectInside(shownNote().getBounds(), smaller.workArea);
    });
  });

  test('a window left over the edge of a second screen comes inside when Windows puts it at the same place of a laptop of that size', () => {
    const { win, changeScreens } = laptopApp();
    const left = { x: 80, y: 700, width: 1351, height: 918 };
    changeScreens(
      LAPTOP_AT_150,
      windowsScreen(2, 150, { ...LAPTOP_AT_150.pixels, x: 1920 }, 72, 1280),
    );
    win.pixels = { ...left, x: 1920 + left.x };
    win.emit('moved');
    win.pixels = { ...left };
    changeScreens(LAPTOP_AT_150);
    vi.runAllTimers();
    expectInside(win.getBounds(), LAPTOP_AT_150.workArea);
  });

  test.each([
    ['will-move', 'moved'],
    ['will-resize', 'resized'],
  ])(
    'a window in somebody’s hand (%s) is not moved, and is looked after again once they let go (%s)',
    (taken, letGo) => {
      const { win, changeScreens } = laptopApp();
      const held = { x: 1200, y: 90, width: 1351, height: 708 };
      changeScreens(LAPTOP_AT_150);
      win.emit(taken);
      win.pixels = { ...held };
      vi.runAllTimers();
      expect(win.pixels).toEqual(held);
      win.emit(letGo);
      changeScreens(LAPTOP_AT_150);
      vi.runAllTimers();
      expect(win.pixels).toEqual(held);

      win.pixels = { ...PUSHED_UNDER_THE_TASKBAR };
      changeScreens(LAPTOP_AT_150, SECOND_AT_125);
      vi.runAllTimers();
      expectInside(win.getBounds(), LAPTOP_AT_150.workArea);
    },
  );
});

test('a window that somebody made a few units wider comes back that wide', () => {
  const app = windowsDesktop(LAPTOP_AT_150).startApp();
  const win = app.open('main', bounds({ x: 100, y: 40, width: 1000, height: 600 }));
  win.pixels.width += 6;
  win.emit('resized');
  expect(app.boundsOf(win).width).toBe(win.getBounds().width);
});

describe('a saved place that reaches out of the screen', () => {
  test.each([
    { saved: { x: 1122, y: 59, width: 1067, height: 608 }, left: 1673 },
    { saved: { x: 1106, y: 94, width: 889, height: 481 }, left: 1649 },
  ])(
    'on Windows, a window that lay across two screens at $saved.x comes back whole on the only one left, and stays with both',
    ({ saved, left }) => {
      const open = (...screens: Parameters<typeof windowsDesktop>) =>
        windowsDesktop(...screens)
          .startApp()
          .open('main', bounds(saved));
      expect(open(LAPTOP_AT_150, SECOND_AT_125).getBounds()).toMatchObject({
        x: saved.x,
        y: saved.y,
      });
      const alone = open(LAPTOP_AT_150);
      expect(alone.pixels.x).toBeLessThan(left);
      expectInside(alone.getBounds(), LAPTOP_AT_150.workArea);
      expectSize(alone.getBounds(), saved);
    },
  );

  test('on Windows, a window brought back 28 units further than a neighbour that filled the screen opens inside it', () => {
    const app = windowsDesktop(LAPTOP_AT_150).startApp();
    const neighbour = app.open('main', null);
    const place = app.boundsOf(neighbour);
    expect(place).toMatchObject(LAPTOP_AT_150.workArea);
    const extra = app.open('main', { ...place, x: place.x + 28, y: place.y + 28 });
    expect(extra.pixels).toEqual(neighbour.pixels);
  });

  test.each(['darwin', 'linux'] as const)(
    'on %s, a window comes back exactly where it was, and is saved exactly as it is read',
    (platform) => {
      const r = placementRig(platform);
      const saved = bounds({ x: 320, y: 300, width: 1300, height: 900 });
      const win = r.open('main', saved);
      expect(win.frame).toMatchObject({ x: 320, y: 300, width: 1300, height: 900 });
      win.frame = { ...win.frame, width: 1303 };
      expect(r.boundsOf(win)).toEqual({ ...saved, width: 1303 });
    },
  );
});
