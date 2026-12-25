import { EventEmitter } from 'node:events';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { MacosSpacesBridge } from './macos-spaces.ts';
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

function placementRig() {
  const primary = { id: 1, workArea: PRIMARY };
  const secondary = { id: 2, workArea: SECONDARY_RIGHT };
  const cursor = { id: 3, workArea: CURSOR };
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
    screen: {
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

function windowsDesktop(...screens: [WindowsScreen, ...WindowsScreen[]]) {
  const display = {
    getAllDisplays: () => screens,
    getPrimaryDisplay: () => screens[0],
    getDisplayMatching: (rect: PlacementRect) => mostlyOn(rect, screens, 'bounds'),
  };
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
      screen: display,
      cursorDisplay: () => screens[0],
      spaces,
      focused: () => null,
      restoreSpaces,
    });
    function open(kind: 'main' | 'lone-file', saved: PersistedWindowBounds | null) {
      let scale = screens[0].scaleFactor;
      const win = Object.assign(new EventEmitter(), {
        pixels: {
          x: 0,
          y: 0,
          width: Math.min(1280, screens[0].workArea.width) * scale,
          height: Math.min(800, screens[0].workArea.height) * scale,
        },
        getBounds: () => {
          const on = mostlyOn(win.pixels, screens, 'pixels');
          return {
            x: Math.round(on.bounds.x + (win.pixels.x - on.pixels.x) / on.scaleFactor),
            y: Math.round(on.bounds.y + (win.pixels.y - on.pixels.y) / on.scaleFactor),
            width: Math.ceil(win.pixels.width / on.scaleFactor),
            height: Math.ceil(win.pixels.height / on.scaleFactor),
          };
        },
        getNormalBounds: () => win.getBounds(),
        setBounds: (rect: PlacementRect) => {
          const to = mostlyOn(rect, screens, 'bounds');
          win.pixels = {
            x: Math.round(to.pixels.x + (rect.x - to.bounds.x) * to.scaleFactor),
            y: Math.round(to.pixels.y + (rect.y - to.bounds.y) * to.scaleFactor),
            width: Math.ceil(rect.width * to.scaleFactor),
            height: Math.ceil(rect.height * to.scaleFactor),
          };
          const now = mostlyOn(win.pixels, screens, 'pixels').scaleFactor;
          if (now === scale) return;
          win.pixels.width = Math.round((win.pixels.width * now) / scale);
          win.pixels.height = Math.round((win.pixels.height * now) / scale);
          scale = now;
        },
        isFullScreen: () => false,
        isMaximized: () => false,
        isMinimized: () => false,
        isDestroyed: () => false,
      });
      placement.placeAppWindow(win, saved, MIN_SIZE, { kind });
      return win;
    }
    return { open, boundsOf: placement.boundsOf };
  }
  return { startApp };
}

const LAPTOP_AT_150 = windowsScreen(1, 150, { x: 0, y: 0, width: 1920, height: 1080 }, 72);
const LAPTOP_AT_125 = windowsScreen(1, 125, { x: 0, y: 0, width: 1920, height: 1080 }, 60);
const LAPTOP_AT_100 = windowsScreen(1, 100, { x: 0, y: 0, width: 1920, height: 1080 }, 48);
const SECOND_PIXELS = { x: 1920, y: 0, width: 2560, height: 1440 };
const SECOND_AT_125 = windowsScreen(2, 125, SECOND_PIXELS, 60, 1280);
const SECOND_AT_150 = windowsScreen(2, 150, SECOND_PIXELS, 72, 1920);

function expectInside(rect: PlacementRect, area: PlacementRect) {
  expect(rect.x).toBeGreaterThanOrEqual(area.x);
  expect(rect.y).toBeGreaterThanOrEqual(area.y);
  expect(rect.x + rect.width).toBeLessThanOrEqual(area.x + area.width);
  expect(rect.y + rect.height).toBeLessThanOrEqual(area.y + area.height);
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
    expect(file.getBounds()).toMatchObject({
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
  'a window $where comes back in its size, rounding aside, after every quit and start',
  ({ screens: [laptop, second], pixels }) => {
    const desktop = windowsDesktop(laptop, second);
    let app = desktop.startApp();
    let win = app.open('main', bounds());
    win.pixels = { ...pixels };
    for (let start = 0; start < 3; start += 1) {
      const saved = app.boundsOf(win);
      app = desktop.startApp();
      win = app.open('main', saved);
      expect(app.boundsOf(win)).toMatchObject({ x: saved.x, y: saved.y });
      const rounding = 2 * (start + 1);
      expect(Math.abs(win.pixels.width - pixels.width)).toBeLessThanOrEqual(rounding);
      expect(Math.abs(win.pixels.height - pixels.height)).toBeLessThanOrEqual(rounding);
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
    const { width, height } = app.open('main', bounds({ x: 1360, y: 450, ...size })).getBounds();
    expect(width - size.width).toBeOneOf([0, 1]);
    expect(height - size.height).toBeOneOf([0, 1]);
  },
);

test.each(['main', 'lone-file'] as const)(
  'a new %s window beside one on a second screen at 125 % opens there in its size, not five sixths of it',
  (kind) => {
    const app = windowsDesktop(LAPTOP_AT_150, SECOND_AT_125).startApp();
    app.open('main', bounds({ x: 1300, y: 40, width: 1000, height: 600 }));
    const opened = app.open(kind, null).getBounds();
    expectInside(opened, SECOND_AT_125.workArea);
    expect(opened).toMatchObject(
      kind === 'main' ? { width: 1448, height: 906 } : { width: 1280, height: 672 },
    );
  },
);
