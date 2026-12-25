import { type MouseEvent, useEffect } from 'react';

const ADD_PROPERTIES = '[data-testid="add-properties-button"]';
const PROPERTIES = `[data-testid="property-panel"], ${ADD_PROPERTIES}`;
const REMOVES_SOMETHING =
  '[data-testid="property-remove-button"], [data-testid="list-chip"] button';

export function isInProperties(target: EventTarget | null | undefined): boolean {
  return target instanceof Element && target.closest(PROPERTIES) !== null;
}

function addPropertiesInBarOf(panel: HTMLElement): HTMLElement[] {
  const pane = panel.closest<HTMLElement>('[data-editor-pane-id]')?.dataset.editorPaneId;
  const bar = document.querySelector(`[data-pane-action-mount="${pane}"]`) ?? document;
  return [...bar.querySelectorAll<HTMLElement>(ADD_PROPERTIES)];
}

function takesFocus(control: HTMLElement): boolean {
  control.focus({ preventScroll: true });
  return document.activeElement === control;
}

export function keepKeyboardInProperties({
  currentTarget: panel,
  target,
}: MouseEvent<HTMLElement>): void {
  const buttons = [...panel.querySelectorAll('button')];
  const place = buttons.findIndex((button) => target instanceof Node && button.contains(target));
  if (place === -1) return;
  const others = [
    ...buttons.slice(place + 1),
    ...buttons.slice(0, place).reverse(),
    ...addPropertiesInBarOf(panel),
  ].filter((button) => !button.matches(REMOVES_SOMETHING));
  queueMicrotask(() => {
    if (buttons[place].isConnected || document.activeElement !== document.body) return;
    others.some(takesFocus);
  });
}

export function useHistoryStaysInProperties(): void {
  useEffect(() => {
    const keepFromPageText = (event: InputEvent) => {
      if (!event.inputType.startsWith('history') || isInProperties(event.target)) return;
      if (isInProperties(document.activeElement)) event.preventDefault();
    };
    document.addEventListener('beforeinput', keepFromPageText, true);
    return () => document.removeEventListener('beforeinput', keepFromPageText, true);
  }, []);
}
