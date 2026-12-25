import type { BrowserWindow, Display, Screen } from 'electron';
import { cascadeBounds } from './cascade-position.ts';
import type { WindowPlacementRequest } from './landing/landing.ts';
import type { MacosSpacesBridge } from './macos-spaces.ts';
import { newMainWindowBounds } from './main-window-size.ts';
import type { createRestoreSpaceCoordinator } from './restore-space-coordinator.ts';
import {
  type PersistedWindowBounds,
  type RestoredWindow,
  windowRestoreKey,
} from './state-store.ts';

export interface PlacementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MIN_VISIBLE_WIDTH_PX = 100;

export const TITLE_BAR_REACH_PX = 40;

const SIZE_ROUNDING_PX = 8;

export interface RestoredPlacement {
  bounds: PlacementRect;
  maximize: boolean;
  fullscreen: boolean;
}

export function resolveRestoredPlacement(input: {
  saved: PersistedWindowBounds | undefined;
  workAreas: readonly PlacementRect[];
  minSize: { width: number; height: number };
}): RestoredPlacement | null {
  const { saved, workAreas, minSize } = input;
  if (!saved) return null;
  const width = Math.max(saved.width, minSize.width);
  const height = Math.max(saved.height, minSize.height);
  const usable = workAreas.some((workArea) => {
    const overlapWidth =
      Math.min(saved.x + width, workArea.x + workArea.width) - Math.max(saved.x, workArea.x);
    const titleBarReachable =
      saved.y >= workArea.y && saved.y <= workArea.y + workArea.height - TITLE_BAR_REACH_PX;
    return overlapWidth >= MIN_VISIBLE_WIDTH_PX && titleBarReachable;
  });
  if (!usable) return null;
  return {
    bounds: { x: saved.x, y: saved.y, width, height },
    maximize: saved.isMaximized,
    fullscreen: saved.isFullScreen,
  };
}

export function sortWindowsByFocusSequence(
  windows: readonly RestoredWindow[],
  focusSeq: ReadonlyMap<string, number>,
): RestoredWindow[] {
  return [...windows].sort(
    (a, b) => (focusSeq.get(windowRestoreKey(a)) ?? 0) - (focusSeq.get(windowRestoreKey(b)) ?? 0),
  );
}

// UPSTREAM(electron/electron#10862): on Windows, setBounds onto a display with another scale resizes the window by the ratio of the two; a second call starts from that display and keeps the size, but would shrink a window that already has it.
function setBoundsOnItsDisplay(win: BrowserWindow, bounds: PlacementRect): void {
  win.setBounds(bounds);
  const { width, height } = win.getBounds();
  const resized =
    Math.abs(width - bounds.width) > SIZE_ROUNDING_PX ||
    Math.abs(height - bounds.height) > SIZE_ROUNDING_PX;
  if (resized) win.setBounds(bounds);
}

export function createWindowPlacement(deps: {
  screen: Pick<Screen, 'getAllDisplays' | 'getPrimaryDisplay' | 'getDisplayMatching'>;
  focused(): BrowserWindow | null;
  cursorDisplay(): Display;
  spaces: MacosSpacesBridge;
  restoreSpaces: Pick<
    ReturnType<typeof createRestoreSpaceCoordinator>,
    'register' | 'isRestoringUnsettled' | 'isFullScreenPending'
  >;
}) {
  const { screen, restoreSpaces } = deps;
  const cascadeOrder: BrowserWindow[] = [];

  function pickCascadeAnchor(display?: Display): BrowserWindow | undefined {
    const eligible = (win: BrowserWindow) =>
      !win.isDestroyed() &&
      !win.isMinimized() &&
      !win.isFullScreen() &&
      (!display ||
        (screen.getDisplayMatching(win.getBounds()).id === display.id &&
          !restoreSpaces.isRestoringUnsettled(win) &&
          deps.spaces.isOnActiveSpace(win) !== false));
    const focused = deps.focused();
    if (focused && cascadeOrder.includes(focused) && eligible(focused)) return focused;
    return cascadeOrder.findLast(eligible);
  }

  function registerCascadeAnchor(win: BrowserWindow): void {
    cascadeOrder.push(win);
    win.on('closed', () => {
      const idx = cascadeOrder.indexOf(win);
      if (idx !== -1) cascadeOrder.splice(idx, 1);
    });
  }

  function applyCascadePosition(win: BrowserWindow): void {
    const anchor = pickCascadeAnchor();
    if (anchor) {
      const anchorBounds = anchor.getBounds();
      const { width, height } = win.getBounds();
      const bounds = cascadeBounds({
        anchor: { x: anchorBounds.x, y: anchorBounds.y },
        size: { width, height },
        workArea: screen.getDisplayMatching(anchorBounds).workArea,
      });
      if (bounds) setBoundsOnItsDisplay(win, bounds);
    }
    registerCascadeAnchor(win);
  }

  function placeNewMainWindow(win: BrowserWindow, preferredDisplayId?: number): void {
    const preferred =
      preferredDisplayId === undefined
        ? undefined
        : (screen.getAllDisplays().find((display) => display.id === preferredDisplayId) ??
          deps.cursorDisplay());
    const anchorBounds = pickCascadeAnchor(preferred)?.getBounds() ?? null;
    const display =
      preferred ??
      (anchorBounds === null
        ? screen.getPrimaryDisplay()
        : screen.getDisplayMatching(anchorBounds));
    setBoundsOnItsDisplay(
      win,
      newMainWindowBounds({ anchor: anchorBounds, workArea: display.workArea }),
    );
    registerCascadeAnchor(win);
  }

  function placeAppWindow(
    win: BrowserWindow,
    bounds: PersistedWindowBounds | null,
    minSize: { readonly width: number; readonly height: number },
    options: {
      kind: 'main' | 'note' | 'lone-file';
      restore?: WindowPlacementRequest['restore'];
      externalOpen?: WindowPlacementRequest['externalOpen'];
      deferred?: boolean;
    },
  ): void {
    const placement =
      bounds === null
        ? null
        : resolveRestoredPlacement({
            saved: bounds,
            workAreas: screen.getAllDisplays().map((display) => display.workArea),
            minSize,
          });
    if (options.restore) {
      restoreSpaces.register(win, {
        restore: options.restore,
        deferred: options.deferred,
        fullscreen: placement?.fullscreen === true,
      });
    }
    if (placement === null) {
      const displayId = options.externalOpen?.preferredDisplayId;
      if (options.kind === 'main' || displayId !== undefined) placeNewMainWindow(win, displayId);
      else applyCascadePosition(win);
      return;
    }
    setBoundsOnItsDisplay(win, placement.bounds);
    if (placement.fullscreen ? !options.restore : placement.maximize) {
      win.once('show', () => {
        if (win.isDestroyed()) return;
        if (placement.fullscreen) win.setFullScreen(true);
        else win.maximize();
      });
    }
    registerCascadeAnchor(win);
  }

  function boundsOf(win: BrowserWindow): PersistedWindowBounds {
    return {
      ...win.getNormalBounds(),
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen() || restoreSpaces.isFullScreenPending(win),
    };
  }

  return { placeAppWindow, applyCascadePosition, boundsOf };
}
