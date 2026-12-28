import { expect, onTestFinished } from 'vitest';
import { page, server, userEvent } from 'vitest/browser';
import { emitDocumentsChanged } from '@/lib/documents-events';
import type { BrainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';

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

export function focusedInTree(): string | null {
  const focused = document.querySelector('file-tree-container')?.shadowRoot?.activeElement;
  return focused?.getAttribute('aria-label') ?? null;
}

export async function focusRow(name: string): Promise<void> {
  await expect.element(treeRow(name)).toBeVisible();
  const row = treeRow(name).element();
  if (!(row instanceof HTMLElement)) throw new Error(`${name} has no row to focus`);
  row.focus();
  await eventually(focusedInTree).toBe(name);
}

export async function toggleFolderByCaret(name: string): Promise<void> {
  const caret = treeRow(name).element().querySelector('[data-item-section="icon"]');
  if (caret === null) throw new Error(`${name} has no caret`);
  await userEvent.click(caret);
}

export const HIGHLIGHTED_NAME_COLOR = 'rgb(4, 5, 6)';

export function markHighlightedNames(): void {
  const { style } = document.documentElement;
  style.setProperty('--accent-row-foreground', HIGHLIGHTED_NAME_COLOR);
  onTestFinished(() => {
    style.removeProperty('--accent-row-foreground');
  });
}

export function nameColor(row: Element): string {
  const name = row.querySelector('[data-item-section="content"]');
  if (name === null) throw new Error('The row shows no name');
  return getComputedStyle(name).color;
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

export async function scrollTreeBy(distance: number): Promise<number> {
  const scroller = await treeScroller();
  const root = await inTree('[data-file-tree-virtualized-root]');
  const from = scroller.scrollTop;
  await userEvent.wheel(scroller, { delta: { y: distance } });
  await eventually(() => scroller.scrollTop).not.toBe(from);
  await eventually(() => root.hasAttribute('data-is-scrolling')).toBe(false);
  return scroller.scrollTop;
}

export async function foldFromPinnedHeader(name: string, options?: { modifiers: ['Alt'] }) {
  const pinned = `[data-file-tree-sticky-row="true"][data-file-tree-sticky-path="${name}/"]`;
  await expect.element(treeRow(name)).toHaveAttribute('aria-expanded', 'true');
  await scrollTreeBy(600);
  await userEvent.click(await inTree(pinned), options);
  await eventually(() => findInTree(pinned)).toBeNull();
  await expect.element(treeRow(name)).toHaveAttribute('aria-expanded', 'false');
}

export async function pointBelowTheRows() {
  const scroller = await treeScroller();
  const pane = scroller.getBoundingClientRect();
  const rows = Array.from(scroller.querySelectorAll('[data-item-path]'), (row) =>
    row.getBoundingClientRect(),
  );
  expect(pane.bottom - 12, 'room below the last row').toBeGreaterThan(
    Math.max(pane.top, ...rows.map((row) => row.bottom)),
  );
  return { scroller, position: { x: pane.width / 2, y: pane.height - 12 } };
}

export async function clickBelowTheRows(): Promise<void> {
  const { scroller, position } = await pointBelowTheRows();
  await userEvent.click(scroller, { position });
}

export function anotherPersonAdds(files: BrainFilesStandIn, path: string): void {
  files.add(documentItem(path));
  emitDocumentsChanged(['files']);
}

export function anotherPersonTrashes(files: BrainFilesStandIn, path: string): void {
  const { id } = documentItem(path);
  const url = new URL(`/v1/brains/local/documents/${id}`, window.location.origin);
  if (files.answer(url, { method: 'DELETE' })?.status !== 200)
    throw new Error(`${path} was not there to trash`);
  emitDocumentsChanged(['files']);
}

export function twoFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

export async function changesHaveLanded(): Promise<void> {
  const tree = () => document.querySelector('file-tree-container')?.getAttribute('data-state');
  await eventually(tree).toBe('idle');
}

export async function trashQuestion(): Promise<string> {
  await userEvent.keyboard('{Delete}');
  const dialog = page.getByRole('alertdialog');
  await expect.element(dialog).toBeVisible();
  const question = dialog.getByRole('heading').element().textContent;
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  return question ?? '';
}

export function isListingOf(url: URL, folder: string, files: BrainFilesStandIn): boolean {
  if (!url.pathname.endsWith('/files') || url.searchParams.get('recursive') === 'true')
    return false;
  const folderId = url.searchParams.get('folderId');
  const path =
    url.searchParams.get('folderPath') ??
    files.listed().find((item) => item.id === folderId)?.path ??
    '';
  return path === folder;
}
