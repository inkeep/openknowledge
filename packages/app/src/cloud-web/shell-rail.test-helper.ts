import { act } from '@testing-library/react';
import { expect, onTestFinished, vi } from 'vitest';
import { commands, type Locator, page } from 'vitest/browser';

export const workspaceSidebar = page.getByRole('navigation', { name: 'Workspace', exact: true });
export const sidebarToggle = page.getByRole('button', { name: 'Workspace sidebar' });

export async function openWorkspaceSidebar(): Promise<void> {
  await sidebarToggle.click();
  await expect.element(sidebarToggle).toHaveAttribute('aria-expanded', 'true');
  await expect.element(workspaceSidebar).toBeVisible();
  const opening = workspaceSidebar.element().getAnimations();
  await Promise.all(opening.map((animation) => animation.finished));
}

export function holdSidebarTimers(): void {
  onTestFinished(async () => {
    vi.useRealTimers();
    await commands.parkPointerOutsideViewport();
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

export function outlastSidebarTimers(): void {
  for (let elapsed = 0; elapsed < 1_000; elapsed += 50)
    act(() => {
      vi.advanceTimersByTime(50);
    });
  for (const motion of document.getAnimations())
    if (motion instanceof CSSTransition) motion.finish();
}

export function shellContent(): HTMLElement {
  const content = document.querySelector<HTMLElement>('[data-slot="shell-content"]');
  if (content === null) throw new Error('The shell rendered no content area.');
  return content;
}

export function iconTops(rows: Readonly<Record<string, Locator>>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(rows).map(([name, row]) => {
      const icon = row.element().querySelector('svg, [data-slot="avatar"]');
      if (icon === null) throw new Error(`The ${name} row has no icon.`);
      return [name, icon.getBoundingClientRect().top];
    }),
  );
}

function onTheRail(element: Element): boolean {
  const edges = workspaceSidebar.element().getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return (
    box.width > 0 && box.left < edges.right && element.checkVisibility({ visibilityProperty: true })
  );
}

const ICON = 'svg, [data-slot="avatar"]';

export function railMarks(): { readonly mark: string; readonly offCentre: number }[] {
  const rail = workspaceSidebar.element();
  const edges = rail.getBoundingClientRect();
  return [...rail.querySelectorAll(`${ICON}, [data-slot="sidebar-separator"]`)]
    .filter(onTheRail)
    .map((mark) => {
      const box = mark.getBoundingClientRect();
      const row = mark.closest('a, button');
      return {
        mark: row?.getAttribute('aria-label') ?? row?.textContent ?? mark.outerHTML.slice(0, 90),
        offCentre: Math.round(box.left + box.width / 2 - (edges.left + edges.width / 2)),
      };
    });
}

export function railRowsWithoutAnIcon(): string[] {
  return [...workspaceSidebar.element().querySelectorAll('a, button')]
    .filter((row) => onTheRail(row) && ![...row.querySelectorAll(ICON)].some(onTheRail))
    .map((row) => row.getAttribute('aria-label') ?? row.textContent ?? '');
}
