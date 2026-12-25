import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { type PropertyPlace, propertyRowPlace } from './property-address';

const FIELD = 'textarea, input, [role="checkbox"]';
const CONTROL = 'a[href], button';

export function pageHostOf(documentPath: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-ok-activity-host="${CSS.escape(documentPath)}"]`,
  );
}

export function findPropertyRow(
  { key, path }: PropertyPlace,
  root: ParentNode,
): HTMLElement | null {
  const steps = [key, ...path];
  for (let shown = steps.length; shown > 0; shown -= 1) {
    const place = CSS.escape(propertyRowPlace(steps.slice(0, shown)));
    const row = root.querySelector<HTMLElement>(`[data-property-place="${place}"]`);
    if (row !== null) return row;
  }
  return null;
}

export function propertyControl(row: HTMLElement): HTMLElement {
  const value = row.querySelector('[data-slot="property-value"]');
  const field =
    row.dataset.complexValue === undefined ? value?.querySelector<HTMLElement>(FIELD) : null;
  return field ?? value?.querySelector<HTMLElement>(CONTROL) ?? row;
}

export function findPropertyPanel(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="property-panel"]');
}

export function propertyRowRect(place: PropertyPlace, root: ParentNode): DOMRect | null {
  const row = findPropertyRow(place, root);
  if (row === null) return null;
  const rect = row.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0) return null;
  const dragged = new DOMMatrixReadOnly(getComputedStyle(row).transform);
  return new DOMRect(rect.x - dragged.m41, rect.y - dragged.m42, rect.width, rect.height);
}

export function scrollPropertyRowIntoView(
  place: PropertyPlace,
  { instant = false, root }: { readonly instant?: boolean; readonly root: ParentNode | null },
): HTMLElement | null {
  const row = root && findPropertyRow(place, root);
  row?.scrollIntoView({
    block: 'center',
    behavior: instant ? 'auto' : smoothScrollBehavior(),
  });
  return row;
}
