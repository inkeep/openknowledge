import { isEditableKeyboardTarget } from '@/components/file-tree-path-helpers';
import { panelBesideText } from '@/components/panel-beside-text';
import { type FileOpDirection, hasFileOp, undoOrRedoFileOp } from '@/lib/content-trash';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { containsComposed, deepActiveElement } from '@/lib/focus-return';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';

const MERMAID_DOC_EDITOR_SELECTOR = '[data-mermaid-doc-editor]';

// precedent #project-scope-as-one-unit app-wide: the mounted file tree's DOM host; the tree unregisters it on unmount, before a project switch
let fileTreeHost: Element | null = null;

export function registerFileOpTreeHost(host: Element): () => void {
  fileTreeHost = host;
  return () => {
    if (fileTreeHost === host) fileTreeHost = null;
  };
}

function chordDirection(event: KeyboardEvent): FileOpDirection | null {
  if (matchesKeyboardShortcut(event, 'file-tree-undo')) return 'undo';
  if (matchesKeyboardShortcut(event, 'file-tree-redo')) return 'redo';
  return null;
}

function fileTreeTakesHistory(
  direction: FileOpDirection,
  origin: EventTarget | null | undefined,
  focus: readonly (EventTarget | null | undefined)[],
  treeHost: Element | null,
): boolean {
  if (isEditableKeyboardTarget(origin ?? null)) return false;
  if (focus.some((node) => panelBesideText(node) !== null)) return false;
  if (treeHost !== null && focus.some((node) => containsComposed(treeHost, node))) return true;
  return hasFileOp(direction) && document.querySelector(MERMAID_DOC_EDITOR_SELECTOR) === null;
}

export function historyShortcutDirection(event: KeyboardEvent): FileOpDirection | null {
  const direction = event.defaultPrevented ? null : chordDirection(event);
  return direction === null || isOverlayLayerOpen() ? null : direction;
}

export function fileOpShortcutDirection(
  event: KeyboardEvent,
  treeHost: Element | null,
): FileOpDirection | null {
  const direction = historyShortcutDirection(event);
  if (direction === null) return null;
  const origin = event.composedPath()[0] ?? event.target;
  return fileTreeTakesHistory(
    direction,
    origin,
    [origin, event.target, deepActiveElement()],
    treeHost,
  )
    ? direction
    : null;
}

export function performEditHistory(
  direction: FileOpDirection,
  focused: Element | null,
  textHistory: (direction: FileOpDirection) => void,
): void {
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  const pageStep = new InputEvent('beforeinput', {
    inputType: direction === 'undo' ? 'historyUndo' : 'historyRedo',
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  if (focused?.dispatchEvent(pageStep) === false) return;
  if (fileTreeTakesHistory(direction, focused, [focused], fileTreeHost)) {
    void undoOrRedoFileOp(direction);
    return;
  }
  textHistory(direction);
}

export function installEditHistoryMenuRoute(
  menu: NonNullable<OkDesktopBridge['menu']>,
): () => void {
  const textHistory = (role: FileOpDirection) => {
    void menu.dispatch({ kind: 'role', role }).catch(() => {});
  };
  return subscribeLocalMenuAction(['undo', 'redo'], (direction) =>
    isOverlayLayerOpen()
      ? textHistory(direction)
      : performEditHistory(direction, deepActiveElement(), textHistory),
  );
}
