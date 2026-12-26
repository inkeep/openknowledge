const OPEN_OVERLAY_LAYER_SELECTOR =
  '[data-state="open"][role="dialog"], ' +
  '[data-state="open"][role="alertdialog"], ' +
  '[data-state="open"][role="menu"], ' +
  '[data-state="open"][role="listbox"], ' +
  '[data-radix-popper-content-wrapper] [data-state="open"], ' +
  '[data-open]:is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="grid"]), ' +
  '[data-open][role="presentation"]:has(> [role="listbox"], > [role="grid"])';

const OPEN_TOOLTIP_SELECTOR = '[data-slot="tooltip-content"][data-open]:not([data-ok-parked] *)';

function isShown(layer: Element): boolean {
  return typeof layer.checkVisibility !== 'function' || layer.checkVisibility();
}

function ownsKeyboard(layer: Element, key?: 'Escape'): boolean {
  const passive = layer.closest('[data-ok-declines-keyboard]');
  if (passive === null) return isShown(layer);
  return key === 'Escape' && passive.hasAttribute('data-ok-owns-escape') && isShown(layer);
}

export function isOverlayLayerOpen(key?: 'Escape'): boolean {
  if (typeof document === 'undefined') return false;
  for (const layer of document.querySelectorAll(OPEN_OVERLAY_LAYER_SELECTOR)) {
    if (ownsKeyboard(layer, key)) return true;
  }
  return false;
}

export function openLayerAround(element: Element | null): Element | null {
  return element?.closest(OPEN_OVERLAY_LAYER_SELECTOR) ?? null;
}

export function isAlertDialogOpen(): boolean {
  return document.querySelector('[role="alertdialog"][data-open]') !== null;
}

export function isTooltipOpen(): boolean {
  return document.querySelector(OPEN_TOOLTIP_SELECTOR) !== null;
}
