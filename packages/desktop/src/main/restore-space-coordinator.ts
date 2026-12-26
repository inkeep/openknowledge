import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import type { WindowPlacementRequest } from './landing/landing.ts';
import type { MacosSpacesBridge, MoveSpaceOutcome } from './macos-spaces.ts';
import type { PersistedMacosWindowSpatial, WindowIdentity } from './state-store.ts';

type RestoreEvent = 'show' | 'closed' | 'minimize' | 'will-move' | 'enter-full-screen';
type RestoreWindow = Pick<
  BrowserWindow,
  'isDestroyed' | 'isVisible' | 'isMinimized' | 'focus' | 'setFullScreen' | 'getNativeWindowHandle'
> & {
  once(event: RestoreEvent, listener: () => void): unknown;
  off(event: RestoreEvent, listener: () => void): unknown;
  readonly webContents: {
    once(event: 'destroyed', listener: () => void): unknown;
    off(event: 'destroyed', listener: () => void): unknown;
  };
};
type Outcome = MoveSpaceOutcome['outcome'] | 'skipped' | 'timed-out' | 'cancelled';

const ASSIGNMENT_POLL_MS = 15;
const ASSIGNMENT_TIMEOUT_MS = 750;
const FULLSCREEN_BARRIER_MS = 1500;
const RESTORE_TIMEOUT_MS = 6000;

interface Entry {
  readonly win: RestoreWindow;
  readonly fullscreen: boolean;
  readonly deferred: boolean;
  readonly target?: PersistedMacosWindowSpatial;
  readonly cleanup: () => void;
  deadline: number;
  shown: boolean;
}

export function createRestoreSpaceCoordinator(deps: {
  bridge: MacosSpacesBridge;
  mayRaise(): boolean;
  report(outcome: Outcome): void;
}) {
  const { bridge } = deps;
  const identities = new WeakMap<RestoreWindow, string>();
  const pending = new Map<Pick<RestoreWindow, 'focus'>, Entry>();
  const focusOrders = new Map<RestoreWindow, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let raisePending = true;
  function cancelTrailingRaise() {
    raisePending = false;
    focusOrders.clear();
  }
  function withdraw(entry: Entry) {
    settle(entry, 'cancelled');
    if (pending.size === 0 && !raisePending) clearTimeout(timer);
    else schedule(0);
  }
  function cancelMove(win: Pick<RestoreWindow, 'focus'>) {
    const entry = pending.get(win);
    if (entry && !entry.fullscreen) withdraw(entry);
  }

  function settle(entry: Entry, outcome: Outcome) {
    pending.delete(entry.win);
    entry.cleanup();
    if (outcome === 'attempted-unconfirmed' || outcome === 'cancelled')
      focusOrders.delete(entry.win);
    if (entry.target) deps.report(outcome);
  }

  function schedule(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(step, ms);
  }

  function step() {
    const now = performance.now();
    const expired = (entry: Entry) => now >= entry.deadline;
    const ready: Entry[] = [];
    let waiting = false;
    for (const entry of pending.values()) {
      if (entry.win.isDestroyed()) settle(entry, 'cancelled');
      else if (!entry.shown) {
        if (expired(entry)) settle(entry, 'timed-out');
      } else if (!entry.fullscreen) {
        if (!entry.target) settle(entry, 'skipped');
        else {
          const membership = bridge.isAssignedToSpace(entry.win);
          if (!membership) settle(entry, 'unavailable');
          else if (membership.spaceCount > 1) settle(entry, 'ineligible');
          else if (membership.assigned) ready.push(entry);
          else if (expired(entry)) settle(entry, 'timed-out');
          else if (!entry.deferred) waiting = true;
        }
      }
    }
    for (const entry of ready) {
      if (waiting && !entry.deferred && !expired(entry)) continue;
      if (!entry.target || !pending.has(entry.win)) continue;
      const { outcome } = bridge.moveToSpaceUuid(entry.win, entry.target);
      if (!pending.has(entry.win)) continue;
      if (outcome !== 'not-assigned') settle(entry, outcome);
      else if (expired(entry)) settle(entry, 'timed-out');
    }
    for (const entry of pending.values()) {
      if (!entry.fullscreen || !entry.shown) continue;
      const ordinary = entry.deferred
        ? []
        : [...pending.values()].filter((peer) => peer.target && !peer.deferred);
      if (ordinary.length > 0 && !expired(entry)) continue;
      for (const peer of ordinary) settle(peer, 'timed-out');
      settle(entry, 'skipped');
      entry.win.setFullScreen(true);
    }
    const remaining = [...pending.values()];
    if (remaining.length > 0) {
      const next = Math.min(...remaining.map((entry) => entry.deadline));
      const interval = remaining.some((entry) => entry.shown && entry.target)
        ? ASSIGNMENT_POLL_MS
        : Infinity;
      schedule(Math.max(1, Math.min(interval, Math.ceil(next - performance.now()))));
    }
    if (finished && raisePending && remaining.every((entry) => entry.deferred)) {
      const lastUsedFirst = [...focusOrders].sort(([, a], [, b]) => a - b);
      cancelTrailingRaise();
      if (!deps.mayRaise()) return;
      lastUsedFirst
        .map(([win]) => win)
        .find(
          (win) =>
            !win.isDestroyed() &&
            win.isVisible() &&
            !win.isMinimized() &&
            (!bridge.available || bridge.isOnActiveSpace(win) === true),
        )
        ?.focus();
    }
  }

  return {
    capture(win: RestoreWindow): WindowIdentity {
      const id = identities.get(win) ?? randomUUID();
      identities.set(win, id);
      const macos = pending.get(win)?.target ?? bridge.captureSpace(win);
      return macos === null ? { id } : { id, spatial: { macos } };
    },
    cancelTrailingRaise,
    claimForeground(win: Pick<RestoreWindow, 'focus'>) {
      cancelTrailingRaise();
      cancelMove(win);
    },
    register(
      win: RestoreWindow,
      options: {
        restore: NonNullable<WindowPlacementRequest['restore']>;
        fullscreen: boolean;
        deferred?: boolean;
      },
    ) {
      const { id, focusOrder } = options.restore;
      if (id) identities.set(win, id);
      const show = () => {
        entry.shown = true;
        entry.deadline = Math.min(
          entry.deadline,
          performance.now() + (entry.fullscreen ? FULLSCREEN_BARRIER_MS : ASSIGNMENT_TIMEOUT_MS),
        );
        schedule(0);
      };
      const cancel = () => withdraw(entry);
      const contents = win.webContents;
      const entry: Entry = {
        win,
        shown: false,
        fullscreen: options.fullscreen,
        deferred: options.deferred === true,
        target:
          options.fullscreen || !bridge.canMoveSpaces ? undefined : options.restore.spatial?.macos,
        deadline: performance.now() + RESTORE_TIMEOUT_MS,
        cleanup() {
          win.off('show', show);
          win.off('closed', cancel);
          win.off('minimize', cancel);
          win.off('will-move', cancel);
          win.off('enter-full-screen', cancel);
          contents.off('destroyed', cancel);
        },
      };
      pending.set(win, entry);
      if (raisePending && focusOrder !== undefined) focusOrders.set(win, focusOrder);
      win.once('closed', cancel);
      win.once('minimize', cancel);
      win.once('will-move', cancel);
      win.once('enter-full-screen', cancel);
      contents.once('destroyed', cancel);
      if (win.isVisible()) show();
      else {
        win.once('show', show);
        schedule(0);
      }
    },
    isRestoringUnsettled: (win: RestoreWindow) => pending.has(win),
    isFullScreenPending: (win: RestoreWindow) => pending.get(win)?.fullscreen === true,
    dispose() {
      cancelTrailingRaise();
      for (const entry of pending.values()) settle(entry, 'cancelled');
      clearTimeout(timer);
    },
    finishBatch() {
      finished = true;
      schedule(0);
    },
  };
}
