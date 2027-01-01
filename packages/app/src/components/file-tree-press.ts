import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  SyntheticEvent,
} from 'react';
import {
  findTreeItemElement,
  isFileTreeMenuButton,
  noteFileTreePointer,
} from '@/components/file-tree-touch';

type RowIdentity = (path: string) => string | undefined;

const KEYBOARD = -1;
const presses = new WeakMap<EventTarget, { by: number; row: string | undefined }>();
const byPath: RowIdentity = (path) => path;

function rowUnder(event: SyntheticEvent, identityOf: RowIdentity): string | undefined {
  const row = isFileTreeMenuButton(event.nativeEvent)
    ? event.currentTarget.shadowRoot?.querySelector<HTMLElement>(
        '[data-item-has-context-menu-trigger]',
      )
    : findTreeItemElement(event.nativeEvent);
  const path = row?.dataset.itemPath;
  return path === undefined ? undefined : identityOf(path);
}

function hold(
  event: SyntheticEvent,
  by: number,
  identityOf: RowIdentity,
  endings: readonly ('pointerup' | 'pointercancel' | 'drop' | 'dragend' | 'keyup' | 'blur')[],
): void {
  const press = { by, row: rowUnder(event, identityOf) };
  presses.set(event.currentTarget, press);
  const listening = new AbortController();
  const end = (ended: PointerEvent | DragEvent | KeyboardEvent | FocusEvent) => {
    if (ended instanceof KeyboardEvent && ended.key !== ' ') return;
    if (ended instanceof PointerEvent && ended.pointerId !== by) return;
    if (ended instanceof FocusEvent && ended.target !== window) return;
    listening.abort();
    setTimeout(() => {
      press.row = undefined;
    });
  };
  for (const ending of endings)
    window.addEventListener(ending, end, { capture: true, signal: listening.signal });
}

export function noteFileTreePress(event: ReactPointerEvent, identityOf = byPath): void {
  noteFileTreePointer(event);
  const clicksInTheSameTask = event.pointerType === 'mouse';
  hold(
    event,
    event.pointerId,
    identityOf,
    clicksInTheSameTask ? ['pointerup', 'pointercancel', 'drop', 'dragend'] : [],
  );
}

export function noteFileTreeKey(event: ReactKeyboardEvent, identityOf = byPath): void {
  const { altKey, ctrlKey, metaKey, shiftKey, key } = event;
  const historyArrow = key === 'ArrowLeft' || key === 'ArrowRight';
  if (historyArrow && altKey && !ctrlKey && !metaKey && !shiftKey) event.stopPropagation();
  if (key === ' ' && !event.repeat) hold(event, KEYBOARD, identityOf, ['keyup', 'blur']);
}

export function activeFileTreeRow(shadow: ShadowRoot): HTMLElement | null {
  return shadow.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]');
}

export function keepSearchOpenForMenu(
  event: ReactMouseEvent,
  model: { isSearchOpen: () => boolean },
): void {
  const opensMenu = event.button === 2 || (event.ctrlKey && /Mac/.test(navigator.platform));
  if (opensMenu && model.isSearchOpen()) event.preventDefault();
}

// UPSTREAM(@pierre/trees@1.0.0-beta.4): a row's button is reused for another path during a press; 1.2.0 cancels that click by path, not by brain id.
export function cancelClickOnAnotherRow(event: ReactMouseEvent, identityOf = byPath): boolean {
  const press = presses.get(event.currentTarget);
  if (press?.row === undefined) return false;
  const { detail, nativeEvent } = event;
  const by =
    detail === 0
      ? KEYBOARD
      : nativeEvent instanceof PointerEvent
        ? nativeEvent.pointerId
        : press.by;
  if (by !== press.by || press.row === rowUnder(event, identityOf)) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}
