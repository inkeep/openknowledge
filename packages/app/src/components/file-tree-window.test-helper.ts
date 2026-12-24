import { expect } from 'vitest';
import { page, server } from 'vitest/browser';

export function eventually<Value>(read: () => Value) {
  return expect.poll(read, { timeout: server.config.testTimeout / 3 });
}

export function treeRow(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

export function selectedRowNames(): (string | null)[] {
  return page
    .getByRole('treeitem', { selected: true })
    .elements()
    .map((row) => row.getAttribute('aria-label'));
}

export function findInTree(selector: string): HTMLElement | null {
  const tree = document.querySelector('file-tree-container')?.shadowRoot;
  return tree?.querySelector<HTMLElement>(selector) ?? null;
}

export async function inTree(selector: string): Promise<HTMLElement> {
  await eventually(() => findInTree(selector)).not.toBeNull();
  const found = findInTree(selector);
  if (found === null) throw new Error(`${selector} left the file tree`);
  return found;
}

export function treeScroller(): Promise<HTMLElement> {
  return inTree('[data-file-tree-virtualized-scroll]');
}

export function twoFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}
