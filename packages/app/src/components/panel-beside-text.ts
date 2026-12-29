const ADD_PROPERTIES = '[data-testid="add-properties-button"]';
const PROPERTIES = `[data-testid="property-panel"], ${ADD_PROPERTIES}`;
const COMMENTS = '[data-comments-tab], [data-comments-state]';

export function panelBesideText(
  target: EventTarget | null | undefined,
): 'properties' | 'comments' | null {
  if (!(target instanceof Element)) return null;
  if (target.closest(PROPERTIES)) return 'properties';
  return target.closest(COMMENTS) ? 'comments' : null;
}
