import type { KeyboardEvent } from 'electron';
import type {
  OkDesktopWindowKind,
  OkMenuAction,
  OkMenuActionOrigin,
  OkMenuDispatchRequest,
} from '../shared/bridge-contract.ts';

interface MenuActionTargetDeps<TSender, TWindow> {
  action: OkMenuAction;
  windowKind: (window: TWindow) => OkDesktopWindowKind | undefined;
  openMainWindow: () => TWindow | null;
  fromWebContents: (sender: TSender) => TWindow | null;
  getFocusedWindow: () => TWindow | null;
  getAllWindows: () => readonly TWindow[];
}

export function resolveMenuActionTarget<TSender, TWindow>(
  sender: TSender | null,
  deps: MenuActionTargetDeps<TSender, TWindow>,
): TWindow | null {
  const target =
    (sender === null ? null : deps.fromWebContents(sender)) ??
    deps.getFocusedWindow() ??
    deps.getAllWindows()[0] ??
    null;
  if (deps.action !== 'new-project') return target;
  return target !== null && deps.windowKind(target) === 'main' ? target : deps.openMainWindow();
}

interface CloseCommandDeps<TContents> {
  hasNoPage: (contents: TContents) => boolean;
  runsAppRenderer: (contents: TContents) => boolean;
}

export function closesWindowItself<TContents>(
  action: OkMenuAction,
  target: { readonly webContents: TContents; isFocused: () => boolean },
  deps: CloseCommandDeps<TContents>,
): boolean {
  return (
    action === 'close-active-tab-or-window' &&
    target.isFocused() &&
    (deps.hasNoPage(target.webContents) || !deps.runsAppRenderer(target.webContents))
  );
}

export type RoutedEditCommand = 'undo' | 'redo' | 'pasteAndMatchStyle';

interface EditCommandRouteDeps<TContents> {
  runsAppRenderer: (contents: TContents) => boolean;
  sendToAppRenderer: (command: RoutedEditCommand, contents: TContents | null) => void;
}

export function routeEditCommand<TContents extends Record<RoutedEditCommand, () => void>>(
  command: RoutedEditCommand,
  focused: TContents | null,
  deps: EditCommandRouteDeps<TContents>,
): void {
  if (focused !== null && !deps.runsAppRenderer(focused)) {
    focused[command]();
    return;
  }
  deps.sendToAppRenderer(command, focused);
}

export const LAUNCHER_FREE_ORIGIN: OkMenuActionOrigin = Object.freeze({ launcherBorne: false });

export const LAUNCHER_BORNE_ORIGIN: OkMenuActionOrigin = Object.freeze({ launcherBorne: true });

const SHORTCUT_ORIGIN: OkMenuActionOrigin = Object.freeze({
  launcherBorne: false,
  yieldsToOverlay: true,
});

export function menuItemOrigin(event?: KeyboardEvent): OkMenuActionOrigin {
  const pressedShortcut =
    event?.triggeredByAccelerator === true && (event.metaKey === true || event.ctrlKey === true);
  return pressedShortcut ? SHORTCUT_ORIGIN : LAUNCHER_FREE_ORIGIN;
}

const ORIGIN_BY_DISPATCH_KIND = {
  query: LAUNCHER_FREE_ORIGIN,
  'menu-action': LAUNCHER_BORNE_ORIGIN,
  command: LAUNCHER_FREE_ORIGIN,
  role: LAUNCHER_FREE_ORIGIN,
  'spelling-languages-query': LAUNCHER_FREE_ORIGIN,
  'notification-show': LAUNCHER_FREE_ORIGIN,
  'notification-withdraw': LAUNCHER_FREE_ORIGIN,
} satisfies Record<OkMenuDispatchRequest['kind'], OkMenuActionOrigin>;

export const MENU_DISPATCH_KINDS = Object.keys(
  ORIGIN_BY_DISPATCH_KIND,
) as OkMenuDispatchRequest['kind'][];

export function originForMenuDispatch(kind: OkMenuDispatchRequest['kind']): OkMenuActionOrigin {
  return ORIGIN_BY_DISPATCH_KIND[kind];
}
