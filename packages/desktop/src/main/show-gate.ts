import type { BrowserWindow } from 'electron';
import type { OkDesktopWindowKind } from '../shared/bridge-contract.ts';
import type { BrowserWindowLike } from './window-manager.ts';

type StackedWindow = Pick<BrowserWindow, 'getMediaSourceId' | 'moveAbove'>;
type ShowWindow = StackedWindow &
  Pick<BrowserWindowLike, 'once' | 'focus' | 'show' | 'showInactive' | 'isVisible' | 'isDestroyed'>;
type ClaimingWindow = Pick<ShowWindow, 'focus'>;

interface ShowGateLogger {
  warn(obj: object, msg: string): void;
}

interface ShowGateRegistryDeps {
  log?: ShowGateLogger;
  setTimeout: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  timeoutMs?: number;
  onClaimForeground?: (window: ClaimingWindow) => void;
  onShown?: (kind: OkDesktopWindowKind) => void;
  shouldRevealInactive?: () => boolean;
  keepInFront: () => StackedWindow | null;
}

export interface ShowGateRegistry {
  register(
    window: ShowWindow,
    opts: { kind: OkDesktopWindowKind; focusAllowed?: boolean },
  ): () => void;
  fireThemeApplied(window: ShowWindow): void;
}

export interface ShowGateController extends ShowGateRegistry {
  claimForeground(window: ClaimingWindow): void;
}

interface PerWindowGateState {
  readyToShow: boolean;
  themeApplied: boolean;
  shown: boolean;
  focusAllowed: boolean;
  kind: OkDesktopWindowKind;
  timerHandle: unknown;
}

export function createShowGateRegistry(deps: ShowGateRegistryDeps): ShowGateController {
  const states = new Map<ShowWindow, PerWindowGateState>();
  const timeoutMs = deps.timeoutMs ?? 5_000;

  function clearTimer(state: PerWindowGateState): void {
    if (state.timerHandle === undefined) return;
    deps.clearTimeout?.(state.timerHandle);
    state.timerHandle = undefined;
  }

  function placeBehindFront(window: ShowWindow): void {
    const front = deps.keepInFront();
    if (front === null) return;
    window.moveAbove(front.getMediaSourceId());
    front.moveAbove(window.getMediaSourceId());
  }

  function revealWindow(window: ShowWindow, state: PerWindowGateState): void {
    const { kind } = state;
    let inactive = !state.focusAllowed;
    try {
      inactive ||= deps.shouldRevealInactive?.() === true;
    } catch (err) {
      deps.log?.warn(
        { event: 'show-gate-reveal-predicate-failed', windowKind: kind, err },
        'shouldRevealInactive threw — falling back to a focusing show()',
      );
    }
    if (inactive && window.showInactive !== undefined) {
      window.showInactive();
      if (kind !== 'note') placeBehindFront(window);
      return;
    }
    window.show?.();
  }

  function markShown(state: PerWindowGateState): void {
    state.shown = true;
    try {
      deps.onShown?.(state.kind);
    } catch (cbErr) {
      deps.log?.warn(
        {
          event: 'show-gate-on-shown-failed',
          windowKind: state.kind,
          err: cbErr,
        },
        'show-gate onShown callback threw',
      );
    }
  }

  function safeShow(window: ShowWindow, state: PerWindowGateState): void {
    try {
      revealWindow(window, state);
      markShown(state);
    } catch (err) {
      deps.log?.warn(
        {
          event: 'show-gate-show-failed',
          windowKind: state.kind,
          err,
        },
        'window.show() threw past the destroyed-window guard',
      );
    }
  }

  function maybeShow(window: ShowWindow, state: PerWindowGateState): void {
    if (state.shown) return;
    if (!(state.readyToShow && state.themeApplied)) return;
    if (window.isDestroyed?.() === true) {
      clearTimer(state);
      states.delete(window);
      return;
    }
    if (window.isVisible?.() === true) {
      clearTimer(state);
      markShown(state);
      states.delete(window);
      return;
    }
    clearTimer(state);
    safeShow(window, state);
    states.delete(window);
  }

  function fireTimeout(window: ShowWindow, state: PerWindowGateState): void {
    state.timerHandle = undefined;
    if (state.shown) {
      states.delete(window);
      return;
    }
    if (window.isDestroyed?.() === true) {
      states.delete(window);
      return;
    }
    if (window.isVisible?.() === true) {
      markShown(state);
      states.delete(window);
      return;
    }
    const missing: 'both' | 'ready-to-show' | 'theme-applied' =
      !state.readyToShow && !state.themeApplied
        ? 'both'
        : !state.readyToShow
          ? 'ready-to-show'
          : 'theme-applied';
    deps.log?.warn(
      { event: 'show-gate-timeout', missing, windowKind: state.kind },
      'show gate timed out before both signals arrived — falling back',
    );
    safeShow(window, state);
    states.delete(window);
  }

  return {
    claimForeground(window) {
      deps.onClaimForeground?.(window);
      for (const [pending, state] of states) {
        state.focusAllowed = pending === window;
      }
    },
    register(window, opts) {
      const { kind } = opts;
      const state: PerWindowGateState = {
        readyToShow: false,
        themeApplied: false,
        shown: false,
        focusAllowed: opts.focusAllowed ?? true,
        kind,
        timerHandle: undefined,
      };
      states.set(window, state);
      window.once('ready-to-show', () => {
        const s = states.get(window);
        if (!s) return;
        s.readyToShow = true;
        maybeShow(window, s);
      });
      state.timerHandle = deps.setTimeout(() => {
        const s = states.get(window);
        if (!s) return;
        fireTimeout(window, s);
      }, timeoutMs);
      return () => {
        clearTimer(state);
        states.delete(window);
      };
    },
    fireThemeApplied(window) {
      const s = states.get(window);
      if (!s) return;
      s.themeApplied = true;
      maybeShow(window, s);
    },
  };
}

export type { BrowserWindowLike };
