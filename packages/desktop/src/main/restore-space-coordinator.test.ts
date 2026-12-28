import { EventEmitter } from 'node:events';
import { beforeEach, expect, test, vi } from 'vitest';
import type { MacosSpacesBridge, MoveSpaceOutcome } from './macos-spaces.ts';
import { createRestoreSpaceCoordinator } from './restore-space-coordinator.ts';
import { createShowGateRegistry } from './show-gate.ts';

beforeEach(({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
});

function fixture() {
  const moves: string[] = [];
  const focused: number[] = [];
  const reports: string[] = [];
  const space = { spaceUuid: 'east', displayUuid: 'monitor' };
  const active = new Set<object>();
  const waiting = new Set<object>();
  const answers: MoveSpaceOutcome['outcome'][] = [];
  const bridge: MacosSpacesBridge = {
    available: true,
    canMoveSpaces: true,
    isOnActiveSpace: (win) => active.has(win),
    captureSpace: () => space,
    isAssignedToSpace: (win) =>
      waiting.has(win) ? { assigned: false, spaceCount: 0 } : { assigned: true, spaceCount: 1 },
    moveToSpaceUuid: (_win, target) => {
      moves.push(target.spaceUuid);
      return { outcome: answers.shift() ?? 'moved' };
    },
  };
  let allowFocus = true;
  const fromBack: number[] = [];
  const toFront = (id: number) => {
    if (fromBack.includes(id)) fromBack.splice(fromBack.indexOf(id), 1);
    fromBack.push(id);
  };
  const sourceId = (id: number) => `window:${id}:0`;
  let inUse: ReturnType<Parameters<typeof createShowGateRegistry>[0]['keepInFront']> = null;
  const restore = createRestoreSpaceCoordinator({
    bridge,
    mayRaise: () => allowFocus,
    report: (outcome) => reports.push(outcome),
  });
  const gate = createShowGateRegistry({
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    onClaimForeground: restore.claimForeground,
    keepInFront: () => inUse,
  });
  const open = (
    id: number,
    target?: string,
    {
      fullscreen = false,
      deferred = false,
      savedId,
      focusOrder = deferred ? undefined : -id,
    }: {
      fullscreen?: boolean;
      deferred?: boolean;
      savedId?: string;
      focusOrder?: number;
    } = {},
  ) => {
    const win = Object.assign(new EventEmitter(), {
      id,
      visible: false,
      fullscreen: false,
      destroyed: false,
      isDestroyed: () => win.destroyed,
      isVisible: () => win.visible,
      isMinimized: () => false,
      getNativeWindowHandle: () => Buffer.alloc(8),
      showInactive() {
        win.visible = true;
        toFront(id);
        win.emit('show');
      },
      show() {
        win.showInactive();
        win.focus();
      },
      focus() {
        focused.push(id);
        toFront(id);
        inUse = win;
      },
      getMediaSourceId: () => sourceId(id),
      moveAbove(other: string) {
        fromBack.splice(fromBack.indexOf(id), 1);
        fromBack.splice(fromBack.findIndex((below) => sourceId(below) === other) + 1, 0, id);
      },
      setFullScreen(value: boolean) {
        win.fullscreen = value;
      },
      webContents: new EventEmitter(),
    });
    restore.register(win, {
      fullscreen,
      deferred,
      restore: {
        id: savedId,
        ...(target && { spatial: { macos: { spaceUuid: target } } }),
        focusOrder,
      },
    });
    gate.register(win, {
      kind: deferred ? 'note' : 'main',
      focusAllowed: !restore.isRestoringUnsettled(win),
    });
    return Object.assign(win, {
      reveal() {
        win.emit('ready-to-show');
        gate.fireThemeApplied(win);
      },
    });
  };
  return {
    moves,
    focused,
    reports,
    answers,
    waiting,
    active,
    open,
    restore,
    gate,
    bridge,
    fromBack,
    quiet: () => {
      allowFocus = false;
    },
    useAnotherApp: () => {
      inUse = null;
    },
  };
}

test('waits for show and assignment across revealed peers before moving and focusing an active main', () => {
  const r = fixture();
  const a = r.open(1, 'east');
  const b = r.open(2, 'west');
  r.waiting.add(b);
  r.active.add(a);
  r.restore.finishBatch();
  vi.advanceTimersByTime(60);
  expect(r.moves).toEqual([]);
  a.reveal();
  b.reveal();
  expect(a.visible && b.visible).toBe(true);
  vi.advanceTimersByTime(60);
  expect(r.moves).toEqual([]);
  expect(r.focused).toEqual([]);
  r.waiting.delete(b);
  vi.advanceTimersByTime(15);
  expect(r.moves).toEqual(['east', 'west']);
  expect(r.focused).toEqual([1]);
  expect(vi.getTimerCount()).toBe(0);
});

test.each([
  'moved',
  'already-there',
  'ineligible',
  'target-missing',
  'unavailable',
  'attempted-unconfirmed',
] as const)(
  'only initial nonassignment retries before %s and an uncertain move cannot claim focus',
  (outcome) => {
    const r = fixture();
    const win = r.open(1, 'east');
    r.active.add(win);
    r.answers.push('not-assigned', outcome);
    r.restore.finishBatch();
    win.reveal();
    vi.advanceTimersByTime(6000);
    expect(r.moves).toEqual(['east', 'east']);
    expect(r.reports).toEqual([outcome]);
    expect(r.focused).toEqual(outcome === 'attempted-unconfirmed' ? [] : [1]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.each(['closed', 'destroyed', 'minimize', 'will-move', 'enter-full-screen', 'claim'] as const)(
  '%s withdraws the pending move before the next poll',
  (event) => {
    const r = fixture();
    const win = r.open(1, 'east');
    r.active.add(win);
    r.waiting.add(win);
    r.restore.finishBatch();
    win.reveal();
    vi.advanceTimersByTime(30);
    expect(r.restore.isRestoringUnsettled(win)).toBe(true);
    if (event === 'claim') r.gate.claimForeground(win);
    else if (event === 'destroyed') win.webContents.emit('destroyed');
    else win.emit(event);
    expect(r.restore.isRestoringUnsettled(win)).toBe(false);
    r.waiting.delete(win);
    vi.runAllTimers();
    expect(r.moves).toEqual([]);
    expect(r.focused).toEqual([]);
    expect(r.reports).toEqual(['cancelled']);
    expect(win.eventNames()).toEqual([]);
  },
);

test('fullscreen waits for ordinary moves and never takes a Space target itself', () => {
  const r = fixture();
  const fullscreen = r.open(1, 'west', { fullscreen: true });
  const ordinary = r.open(2, 'east');
  r.waiting.add(ordinary);
  r.restore.finishBatch();
  fullscreen.reveal();
  ordinary.reveal();
  vi.advanceTimersByTime(45);
  expect(fullscreen.fullscreen).toBe(false);
  expect(r.moves).toEqual([]);
  r.waiting.delete(ordinary);
  vi.advanceTimersByTime(15);
  expect(r.moves).toEqual(['east']);
  expect(fullscreen.fullscreen).toBe(true);
  expect(r.focused).toEqual([]);
});

test.each(['hidden', 'waiting for another window'] as const)(
  'a link that claims a fullscreen window while it is %s leaves it fullscreen',
  (when) => {
    const r = fixture();
    const full = r.open(1, undefined, { fullscreen: true });
    const ordinary = r.open(2, 'east');
    r.waiting.add(ordinary);
    if (when === 'hidden') r.gate.claimForeground(full);
    full.reveal();
    ordinary.reveal();
    vi.advanceTimersByTime(30);
    expect(full.fullscreen).toBe(false);
    if (when !== 'hidden') r.gate.claimForeground(full);
    r.waiting.delete(ordinary);
    vi.runAllTimers();
    expect(full.fullscreen).toBe(true);
    expect(r.moves).toEqual(['east']);
  },
);

test('a missing show cannot indefinitely delay fullscreen or cause a late conflicting move', () => {
  const r = fixture();
  const hidden = r.open(1, 'east');
  const full = r.open(2, 'west', { fullscreen: true });
  full.reveal();
  r.restore.finishBatch();
  vi.advanceTimersByTime(1499);
  expect(full.fullscreen).toBe(false);
  vi.advanceTimersByTime(1);
  expect(full.fullscreen).toBe(true);
  hidden.reveal();
  vi.runAllTimers();
  expect(r.moves).toEqual([]);
  expect(r.reports).toEqual(['timed-out']);
});

test('no show and no assignment have separate ceilings and leave no work behind', () => {
  const r = fixture();
  const hidden = r.open(1, 'east');
  hidden.showInactive = () => {};
  const waiting = r.open(2, 'west');
  r.waiting.add(waiting);
  waiting.reveal();
  r.restore.finishBatch();
  vi.advanceTimersByTime(750);
  expect(r.reports).toEqual(['timed-out']);
  expect(r.restore.isRestoringUnsettled(hidden)).toBe(true);
  vi.advanceTimersByTime(5250);
  expect(r.reports).toEqual(['timed-out', 'timed-out']);
  expect(r.moves).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test('a window ready to move still moves when the last poll before its deadline fires late', ({
  onTestFinished,
}) => {
  const r = fixture();
  const ready = r.open(1, 'east');
  const stuck = r.open(2, 'west');
  r.waiting.add(stuck);
  ready.reveal();
  stuck.reveal();
  vi.advanceTimersByTime(720);
  expect(r.moves).toEqual([]);
  const onTime = performance.now.bind(performance);
  const late = vi.spyOn(performance, 'now').mockImplementation(() => onTime() + 40);
  onTestFinished(() => late.mockRestore());
  vi.advanceTimersByTime(15);
  expect(r.moves).toEqual(['east']);
  expect(r.reports.toSorted()).toEqual(['moved', 'timed-out']);
});

test.each(['quiet', 'claimed', 'unavailable', 'active'] as const)(
  'trailing focus respects %s state at settlement',
  (mode) => {
    const r = fixture();
    if (mode === 'unavailable') Object.assign(r.bridge, { available: false, canMoveSpaces: false });
    const old = r.open(1);
    const recent = r.open(2);
    if (mode !== 'unavailable') {
      r.active.add(old);
      r.active.add(recent);
    }
    r.restore.finishBatch();
    recent.reveal();
    vi.advanceTimersByTime(15);
    expect(r.focused).toEqual([]);
    if (mode === 'quiet') r.quiet();
    if (mode === 'claimed') r.restore.cancelTrailingRaise();
    old.reveal();
    vi.runAllTimers();
    expect(r.focused).toEqual(mode === 'active' || mode === 'unavailable' ? [2] : []);
  },
);

test('a deferred note cannot block a ready startup window or claim its focus', () => {
  const r = fixture();
  const main = r.open(1, 'east');
  r.active.add(main);
  const note = r.open(2, 'west', { deferred: true });
  r.waiting.add(note);
  r.restore.finishBatch();
  main.reveal();
  note.reveal();
  vi.advanceTimersByTime(15);
  expect(r.moves).toEqual(['east']);
  expect(r.focused).toEqual([1]);
  r.waiting.delete(note);
  vi.advanceTimersByTime(15);
  expect(r.moves).toEqual(['east', 'west']);
  expect(r.focused).toEqual([1]);
});

test('the physical window keeps its ID but quit captures its live Space, separate from a displaced reopen', () => {
  const r = fixture();
  const id = '17bf8d0b-4c7d-4ff9-99c3-e9a4dc695aed';
  const main = r.open(1, 'west', { savedId: id });
  const extra = r.open(2);
  r.restore.finishBatch();
  main.reveal();
  extra.reveal();
  vi.runAllTimers();
  expect(r.restore.capture(main)).toEqual({
    id,
    spatial: { macos: { spaceUuid: 'east', displayUuid: 'monitor' } },
  });
  const displaced = r.restore.capture(extra);
  expect(displaced.id).toEqual(expect.any(String));
  expect(displaced.id).not.toBe(id);
  expect(r.restore.capture(extra).id).toBe(displaced.id);
});

test('quitting before a window settles saves the Space it is returning to', () => {
  const r = fixture();
  const win = r.open(1, 'west');
  r.waiting.add(win);
  const returning = { macos: { spaceUuid: 'west' } };
  expect(r.restore.capture(win).spatial).toEqual(returning);
  win.reveal();
  vi.advanceTimersByTime(30);
  expect(r.restore.capture(win).spatial).toEqual(returning);
  r.waiting.delete(win);
  vi.runAllTimers();
  expect(r.restore.capture(win).spatial).toEqual({
    macos: { spaceUuid: 'east', displayUuid: 'monitor' },
  });
});

test.each([
  ['here', [1]],
  ['on another Space', [2]],
] as const)(
  'with the window used last %s, the final focus goes by last use, not by which window opens last',
  (last, focused) => {
    const r = fixture();
    for (const id of [3, 1, 2, 4]) {
      const win = r.open(id, undefined, { focusOrder: id });
      if (id !== 1 || last === 'here') r.active.add(win);
      win.reveal();
    }
    r.restore.finishBatch();
    vi.runAllTimers();
    expect(r.focused).toEqual(focused);
  },
);

test('the final focus waits for a window revealed by the gate timeout, then goes to the one used last', () => {
  const r = fixture();
  const main = r.open(1, undefined, { focusOrder: 0 });
  const file = r.open(2, undefined, { focusOrder: 1 });
  r.active.add(main);
  r.active.add(file);
  main.reveal();
  r.restore.finishBatch();
  vi.advanceTimersByTime(4999);
  expect(r.focused).toEqual([]);
  vi.runAllTimers();
  expect(file.visible).toBe(true);
  expect(r.focused).toEqual([1]);
});

test('an empty restore finishes without a focus target', () => {
  const r = fixture();
  r.restore.finishBatch();
  vi.runAllTimers();
  expect(r.focused).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test('a destroyed main is ignored when a sibling reaches the end of restore', () => {
  const r = fixture();
  const surviving = r.open(1);
  const lost = r.open(2);
  r.active.add(lost);
  r.active.add(surviving);
  lost.reveal();
  vi.advanceTimersByTime(1);
  lost.destroyed = true;
  surviving.reveal();
  r.restore.finishBatch();
  vi.runAllTimers();
  expect(r.focused).toEqual([1]);
});

test.each(['after', 'before'])(
  'a window that opens again stays behind the one in use, and a pop-out note that comes %s the last window in front of it',
  (noteComes) => {
    const r = fixture();
    const [early, page, late] = [1, 2, 3].map((id) => r.open(id));
    const note = r.open(4, undefined, { deferred: true });
    early.reveal();
    r.gate.claimForeground(page);
    page.show();
    for (const win of noteComes === 'before' ? [note, late] : [late, note]) win.reveal();
    expect(r.fromBack).toEqual([1, 3, 2, 4]);
    expect(r.focused).toEqual([2]);
  },
);

test('a window that opens again moves no other when none is to be kept in front, as with another app in use or off a Mac', () => {
  const r = fixture();
  const [page, late] = [1, 2].map((id) => r.open(id));
  r.gate.claimForeground(page);
  page.show();
  r.useAnotherApp();
  late.reveal();
  expect(r.fromBack).toEqual([1, 2]);
});
