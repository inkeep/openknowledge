import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';

function escapeAttr(value: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value;
}

export function findPropertyRow(key: string, root: ParentNode = document): HTMLElement | null {
  if (key === '') return null;
  return root.querySelector<HTMLElement>(
    `[data-testid="property-row"][data-key="${escapeAttr(key)}"]`,
  );
}

export function findPropertyPanel(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="property-panel"]');
}

export function propertyRowRect(key: string, root?: ParentNode): DOMRect | null {
  const row = findPropertyRow(key, root);
  if (row === null) return null;
  const rect = row.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0) return null;
  const dragged = new DOMMatrixReadOnly(getComputedStyle(row).transform);
  return new DOMRect(rect.x - dragged.m41, rect.y - dragged.m42, rect.width, rect.height);
}

export function scrollPropertyRowIntoView(
  key: string,
  { instant = false, root }: { readonly instant?: boolean; readonly root?: ParentNode | null } = {},
): HTMLElement | null {
  const row = findPropertyRow(key, root ?? document);
  row?.scrollIntoView({
    block: 'center',
    behavior: instant ? 'auto' : smoothScrollBehavior(),
  });
  return row;
}
