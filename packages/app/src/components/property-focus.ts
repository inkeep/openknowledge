import type { SyntheticEvent } from 'react';
import { focusDestinationEditor } from '@/components/editor-destination-focus';
import { editorScrollContainerOf } from '@/editor/editor-cache';

const ADD_PROPERTIES = '[data-testid="add-properties-button"]';
const PROPERTIES = `[data-testid="property-panel"], ${ADD_PROPERTIES}`;
export function isInProperties(target: EventTarget | null | undefined): boolean {
  return target instanceof Element && target.closest(PROPERTIES) !== null;
}

const LIST = '[data-testid="list-widget"], [data-testid="array-of-objects-widget"]';
const REMOVE_ENTRY = '[data-testid="list-chip-remove"], [data-testid="array-item-remove"]';
const REMOVE_PROPERTY = '[data-testid="property-remove-button"]';
const CONTROL = 'button, input, textarea';
const ROW = '[data-testid="property-row"]';

function controlAfterRemoval(removeButton: HTMLElement, panel: HTMLElement) {
  const list = removeButton.closest(LIST);
  const entriesLeft = () =>
    [...(list?.querySelectorAll<HTMLElement>(REMOVE_ENTRY) ?? [])].filter(
      (button) => button.isConnected && button.closest(LIST) === list,
    );
  const place = entriesLeft().indexOf(removeButton);
  const buttons = [...panel.querySelectorAll<HTMLElement>('button:enabled')];
  const at = buttons.indexOf(removeButton);
  return () => {
    const entries = place === -1 ? [] : entriesLeft();
    const others = [...buttons.slice(at + 1), ...buttons.slice(0, at).reverse()];
    return (
      entries[place] ??
      entries.at(-1) ??
      others.find((button) => button.isConnected && !button.matches(REMOVE_PROPERTY))
    );
  };
}

export function keepKeyboardInProperties({
  currentTarget: panel,
  target,
}: SyntheticEvent<HTMLElement>): void {
  if (!(target instanceof Element && panel.contains(target))) return;
  if (target.closest(CONTROL) === null) return;
  const page = editorScrollContainerOf(panel);
  const removeButton = target.closest<HTMLElement>(`${REMOVE_ENTRY}, ${REMOVE_PROPERTY}`);
  const nextControl = removeButton && controlAfterRemoval(removeButton, panel);
  const rows = () => [...panel.querySelectorAll<HTMLElement>(ROW)];
  const rowsBefore = rows();
  const place = rowsBefore.findLastIndex(
    (row) => target.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING,
  );
  const editedRow = () => rows().find((row) => !rowsBefore.includes(row)) ?? rows().at(place);
  queueMicrotask(() => {
    if (document.activeElement !== document.body) return;
    if (panel.isConnected) (nextControl?.() ?? editedRow())?.focus({ preventScroll: true });
    else if (page) focusDestinationEditor(page);
  });
}
