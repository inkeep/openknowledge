import type { BrowserWindow, Display } from 'electron';
import { cascadeBounds, fitIntoWorkArea } from './cascade-position.ts';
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

const EDGE_ROUNDING_PX = 3;

const LIES_ON_SCREEN_PX = 12;

const SCREENS_SETTLED_MS = 1000;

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

type PlacementWindow = Parameters<ReturnType<typeof createRestoreSpaceCoordinator>['register']>[0] &
  Pick<
    BrowserWindow,
    'getBounds' | 'getNormalBounds' | 'setBounds' | 'isMaximized' | 'isFullScreen' | 'maximize'
  > & {
    on(
      event: 'will-move' | 'will-resize' | 'moved' | 'resized' | 'closed',
      listener: () => void,
    ): unknown;
    once(event: 'restore', listener: () => void): unknown;
    off(event: 'restore', listener: () => void): Pick<PlacementWindow, 'once'>;
  };
type PlacementDisplay = Pick<Display, 'id' | 'bounds' | 'workArea'>;

type Size = Pick<PlacementRect, 'width' | 'height'>;

function sameSize(a: Size, b: Size): boolean {
  return (
    Math.abs(a.width - b.width) <= SIZE_ROUNDING_PX &&
    Math.abs(a.height - b.height) <= SIZE_ROUNDING_PX
  );
}

interface PlaceOnDisplay extends PlacementRect {
  readonly displayId: number;
  readonly displaySize: Size;
}

function samePlace(a: PlacementRect, b: PlacementRect): boolean {
  return (['x', 'y', 'width', 'height'] as const).every(
    (side) => Math.abs(a[side] - b[side]) <= EDGE_ROUNDING_PX,
  );
}

function liesOn(rect: PlacementRect, area: PlacementRect): boolean {
  const width = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const height = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  return width >= LIES_ON_SCREEN_PX && height >= LIES_ON_SCREEN_PX;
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
function setBoundsOnItsDisplay(win: PlacementWindow, bounds: PlacementRect): void {
  win.setBounds(bounds);
  if (!sameSize(win.getBounds(), bounds)) win.setBounds(bounds);
}

export function createWindowPlacement(deps: {
  platform: NodeJS.Platform;
  screen: {
    getAllDisplays(): readonly PlacementDisplay[];
    getPrimaryDisplay(): PlacementDisplay;
    getDisplayMatching(rect: PlacementRect): PlacementDisplay;
    on(
      event: 'display-added' | 'display-removed' | 'display-metrics-changed',
      listener: () => void,
    ): void;
  };
  focused(): PlacementWindow | null;
  cursorDisplay(): PlacementDisplay;
  spaces: MacosSpacesBridge;
  restoreSpaces: Pick<
    ReturnType<typeof createRestoreSpaceCoordinator>,
    'register' | 'isRestoringUnsettled' | 'isFullScreenPending'
  >;
}) {
  const { screen, restoreSpaces } = deps;
  const cascadeOrder: PlacementWindow[] = [];
  const askedSize = new WeakMap<PlacementWindow, Size>();
  const inHand = new WeakSet<PlacementWindow>();
  const hungOverTheEdge = new WeakMap<PlacementWindow | PersistedWindowBounds, PlaceOnDisplay>();
  let settling: ReturnType<typeof setTimeout> | undefined;

  function place(win: PlacementWindow, bounds: PlacementRect): void {
    setBoundsOnItsDisplay(win, bounds);
    if (deps.platform === 'win32')
      askedSize.set(win, { width: bounds.width, height: bounds.height });
  }

  function withAskedSize(win: PlacementWindow, bounds: PlacementRect): PlacementRect {
    const asked = askedSize.get(win);
    return asked !== undefined && sameSize(asked, bounds) ? { ...bounds, ...asked } : bounds;
  }

  function insideItsScreen(bounds: PlacementRect): PlacementRect {
    const screensUnder = screen
      .getAllDisplays()
      .filter((display) => liesOn(bounds, display.bounds));
    if (screensUnder.length > 1) return bounds;
    const inside = fitIntoWorkArea(bounds, screen.getDisplayMatching(bounds).workArea);
    return samePlace(inside, bounds) ? bounds : inside;
  }

  function measurePlaceOnDisplay(bounds: PlacementRect): PlaceOnDisplay {
    const { id: displayId, bounds: area } = screen.getDisplayMatching(bounds);
    return {
      ...bounds,
      displayId,
      displaySize: area,
      x: bounds.x - area.x,
      y: bounds.y - area.y,
    };
  }

  function hangsWhereHandsLeftIt(win: PlacementWindow, bounds: PlacementRect): boolean {
    const hung = hungOverTheEdge.get(win);
    if (hung === undefined) return false;
    const now = measurePlaceOnDisplay(bounds);
    return (
      hung.displayId === now.displayId &&
      sameSize(hung.displaySize, now.displaySize) &&
      samePlace(hung, now)
    );
  }

  function passOnWhereHandsLeftIt(
    from: PlacementWindow | PersistedWindowBounds,
    to: PlacementWindow | PersistedWindowBounds,
  ): void {
    const hung = hungOverTheEdge.get(from);
    if (hung !== undefined) hungOverTheEdge.set(to, hung);
  }

  function rememberWhereHandsLeave(win: PlacementWindow): void {
    const taken = () => {
      inHand.add(win);
    };
    const letGo = () => {
      inHand.delete(win);
      const bounds = withAskedSize(win, win.getBounds());
      if (insideItsScreen(bounds) === bounds) hungOverTheEdge.delete(win);
      else hungOverTheEdge.set(win, measurePlaceOnDisplay(bounds));
    };
    win.on('will-move', taken);
    win.on('will-resize', taken);
    win.on('moved', letGo);
    win.on('resized', () => {
      askedSize.delete(win);
      letGo();
    });
  }

  function bringWindowsBackInside(): void {
    for (const win of cascadeOrder) {
      if (win.isDestroyed()) continue;
      if (win.isMinimized()) win.off('restore', screensChanged).once('restore', screensChanged);
      if (win.isMinimized() || win.isMaximized() || win.isFullScreen()) continue;
      if (inHand.has(win)) continue;
      const bounds = withAskedSize(win, win.getBounds());
      if (hangsWhereHandsLeftIt(win, bounds)) continue;
      const inside = insideItsScreen(bounds);
      if (inside !== bounds) place(win, inside);
    }
  }

  function screensChanged(): void {
    clearTimeout(settling);
    settling = setTimeout(bringWindowsBackInside, SCREENS_SETTLED_MS);
  }

  if (deps.platform === 'win32') {
    screen.on('display-added', screensChanged);
    screen.on('display-removed', screensChanged);
    screen.on('display-metrics-changed', screensChanged);
  }

  function pickCascadeAnchor(display?: PlacementDisplay): PlacementWindow | undefined {
    const eligible = (win: PlacementWindow) =>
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

  function registerCascadeAnchor(win: PlacementWindow): void {
    cascadeOrder.push(win);
    if (deps.platform === 'win32') rememberWhereHandsLeave(win);
    win.on('closed', () => {
      const idx = cascadeOrder.indexOf(win);
      if (idx !== -1) cascadeOrder.splice(idx, 1);
    });
  }

  function applyCascadePosition(win: PlacementWindow): void {
    const anchor = pickCascadeAnchor();
    if (anchor) {
      const anchorBounds = anchor.getBounds();
      const { width, height } = win.getBounds();
      const bounds = cascadeBounds({
        anchor: { x: anchorBounds.x, y: anchorBounds.y },
        size: { width, height },
        workArea: screen.getDisplayMatching(anchorBounds).workArea,
      });
      if (bounds) place(win, bounds);
    }
    registerCascadeAnchor(win);
  }

  function placeNewMainWindow(win: PlacementWindow, preferredDisplayId?: number): void {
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
    place(win, newMainWindowBounds({ anchor: anchorBounds, workArea: display.workArea }));
    registerCascadeAnchor(win);
  }

  function placeAppWindow(
    win: PlacementWindow,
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
    if (bounds !== null) passOnWhereHandsLeftIt(bounds, win);
    const stays = deps.platform !== 'win32' || hangsWhereHandsLeftIt(win, placement.bounds);
    place(win, stays ? placement.bounds : insideItsScreen(placement.bounds));
    if (placement.fullscreen ? !options.restore : placement.maximize) {
      win.once('show', () => {
        if (win.isDestroyed()) return;
        if (placement.fullscreen) win.setFullScreen(true);
        else win.maximize();
      });
    }
    registerCascadeAnchor(win);
  }

  function boundsOf(win: PlacementWindow): PersistedWindowBounds {
    const bounds = {
      ...withAskedSize(win, win.getNormalBounds()),
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen() || restoreSpaces.isFullScreenPending(win),
    };
    passOnWhereHandsLeftIt(win, bounds);
    return bounds;
  }

  return { placeAppWindow, applyCascadePosition, boundsOf };
}
