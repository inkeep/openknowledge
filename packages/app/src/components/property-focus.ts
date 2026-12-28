const ADD_PROPERTIES = '[data-testid="add-properties-button"]';
const PROPERTIES = `[data-testid="property-panel"], ${ADD_PROPERTIES}`;

export function isInProperties(target: EventTarget | null | undefined): boolean {
  return target instanceof Element && target.closest(PROPERTIES) !== null;
}
