import type { AppState } from './state-store.ts';

export function shouldRevealInactiveNow(state: {
  restoreInProgress: boolean;
  appHasEverBeenActive: boolean;
  appIsActive: boolean;
  updateRelaunchQuiet: boolean;
}): boolean {
  if (state.appIsActive) return false;
  if (state.appHasEverBeenActive) return state.restoreInProgress;
  return state.updateRelaunchQuiet;
}

export function recordUpdateRelaunch(state: AppState): AppState {
  return { ...state, relaunchedForUpdate: true };
}

export function takeUpdateRelaunch(
  state: AppState,
  save: (next: AppState) => boolean,
): {
  state: AppState;
  relaunchedForUpdate: boolean;
  saveFailed: boolean;
} {
  if (!state.relaunchedForUpdate) {
    return { state, relaunchedForUpdate: false, saveFailed: false };
  }
  const next = { ...state, relaunchedForUpdate: false };
  return { state: next, relaunchedForUpdate: true, saveFailed: !save(next) };
}

export interface RevealableWindow {
  isDestroyed?(): boolean;
  isVisible?(): boolean;
  once(event: 'show' | 'restore', listener: () => void): void;
}

export interface RestoreFocusDeps {
  setTimeout: (cb: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  timeoutMs: number;
}

export function whenWindowRevealed(win: RevealableWindow, deps: RestoreFocusDeps): Promise<void> {
  return new Promise<void>((resolve) => {
    if (win.isDestroyed?.() === true || win.isVisible?.() === true) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (handle !== undefined) deps.clearTimeout(handle);
      resolve();
    };
    const handle = deps.setTimeout(finish, deps.timeoutMs);
    win.once('show', finish);
    win.once('restore', finish);
  });
}
