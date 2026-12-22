import { EventEmitter } from 'node:events';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { MacosSpacesBridge } from './macos-spaces.ts';
import { createRestoreSpaceCoordinator } from './restore-space-coordinator.ts';
import type { PersistedWindowBounds, RestoredWindow, WindowIdentity } from './state-store.ts';
import {
  createWindowPlacement,
  MIN_VISIBLE_WIDTH_PX,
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
      setPosition: (x: number, y: number) => {
        win.frame = { ...win.frame, x, y };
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
