import { act, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { deepActiveElement } from '@/lib/focus-return';
import {
  clickWithPointer,
  movePointerOnto,
} from '../../tests/foundation/native-pointer.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { sidebarBrainRow, sidebarBrainRowLocator } from './shell-brain-tree.test-helper';
import {
  ACME,
  closeShell,
  DOCS,
  LAUNCH,
  openShellAt,
  ROADMAP,
} from './shell-notification-toasts.test-helper';
import {
  holdSidebarTimers,
  iconTops,
  outlastSidebarTimers,
  railMarks,
  railRowsWithoutAnIcon,
  shellContent,
  sidebarToggle,
  workspaceSidebar,
} from './shell-rail.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
  await commands.parkPointerOutsideViewport();
});

const SAVED_SIDEBAR_OPEN = 'ok-shell-sidebar-open-v1';
const ARCHIVE = 'archive';

const workspacePicker = workspaceSidebar.getByRole('button', { name: /Switch workspace$/ });
const home = workspaceSidebar.getByRole('link', { name: 'Home', exact: true });
const accountMenu = workspaceSidebar.getByRole('button', { name: /^Account menu for / });

afterEach(async () => {
  await closeShell();
  act(() => switchBrainScope(getBrainScope()));
});

function sidebarExpanded(): string | null {
  return screen.getByRole('button', { name: 'Workspace sidebar' }).getAttribute('aria-expanded');
}

test('inside a brain the sidebar starts collapsed on every entry, one after leaving from a peek included, and opening it there leaves the saved workspace layout alone', async () => {
  const { router } = await openShellAt('/acme');
  await screen.findByRole('button', { name: 'Workspace sidebar' });
  expect(sidebarExpanded()).toBe('true');

  const openBrain = () =>
    act(() =>
      router.navigate({
        to: '/$workspace/$brain/',
        params: { workspace: ACME.alias, brain: ARCHIVE },
      }),
    );
  await openBrain();
  await waitFor(() => expect(sidebarExpanded()).toBe('false'));

  await userEvent.click(screen.getByRole('button', { name: 'Workspace sidebar' }));
  await waitFor(() => expect(sidebarExpanded()).toBe('true'));
  expect(localStorage.getItem(SAVED_SIDEBAR_OPEN)).toBeNull();

  await act(() => router.navigate({ to: '/$workspace', params: { workspace: ACME.alias } }));
  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe('/acme'));
  expect(sidebarExpanded()).toBe('true');

  await openBrain();
  await waitFor(() => expect(sidebarExpanded()).toBe('false'));

  await home.hover();
  await waitFor(() => expect(sidebarExpanded()).toBe('true'));
  await home.click();
  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe('/acme'));
  await openBrain();
  await waitFor(() => expect(sidebarExpanded()).toBe('false'));
});

function railBrain(): Element | null {
  return workspaceSidebar
    .element()
    .querySelector('[data-slot="sidebar-group"][aria-hidden="true"] svg');
}

async function openBrainWithFoldedSidebar(): Promise<void> {
  onTestFinished(cleanupCloudWeb);
  const previewPath = `/v1/workspaces/${ACME.workspaceId}/brain-aliases/preview`;
  renderCloudWebAt(
    `/acme/${ROADMAP.alias}/`,
    { workspaces: [ACME, DOCS], brains: [ROADMAP, LAUNCH] },
    (url) =>
      url.pathname === previewPath
        ? Promise.resolve(Response.json({ alias: 'peek-draft' }))
        : undefined,
  );
  await expect.element(page.getByRole('heading', { name: ROADMAP.name, level: 1 })).toHaveFocus();
  await expect.element(workspacePicker).toBeVisible();
  await expect.element(home).toBeVisible();
  await expect.element(accountMenu).toBeVisible();
  await expect.poll(railBrain).toBeVisible();
  expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'collapsed');
  holdSidebarTimers();
}

async function peekAt(target: Element): Promise<void> {
  outlastSidebarTimers();
  await movePointerOnto(target);
  outlastSidebarTimers();
  expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'expanded');
}

test('resting the pointer on the folded sidebar opens it with no tooltip on the way', async () => {
  await openBrainWithFoldedSidebar();
  for (const item of [page.getByTestId('onboarding-progress-ring'), home]) {
    await movePointerOnto(shellContent());
    outlastSidebarTimers();
    await expect.element(item).toBeVisible();
    await movePointerOnto(item.element());
    const tooltips = new Set<string | null>();
    for (let elapsed = 0; elapsed < 1_000; elapsed += 50) {
      act(() => {
        vi.advanceTimersByTime(50);
      });
      for (const tooltip of document.querySelectorAll('[data-slot="tooltip-content"]'))
        tooltips.add(tooltip.textContent);
    }
    expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'expanded');
    expect([...tooltips]).toEqual([]);
  }
});

test('on a brain page the folded sidebar keeps its icons on one centre line and its rows in place as it peeks, opens and folds, and trades the brains list for one brain icon', async () => {
  await openBrainWithFoldedSidebar();
  const rows = { workspace: workspacePicker, home, account: accountMenu };
  const folded = iconTops(rows);
  const marks = railMarks();
  expect(marks.length).toBeGreaterThan(5);
  expect(marks.filter(({ offCentre }) => offCentre !== 0)).toEqual([]);
  expect(railRowsWithoutAnIcon()).toEqual([]);

  await peekAt(workspacePicker.element());
  await expect.element(sidebarBrainRowLocator(LAUNCH.name)).toBeVisible();
  expect(railBrain()).toBeNull();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(iconTops(rows), 'while it peeks').toEqual(folded);

  await sidebarToggle.click();
  await movePointerOnto(shellContent());
  outlastSidebarTimers();
  expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'expanded');
  expect(iconTops(rows), 'while it is open').toEqual(folded);

  await sidebarToggle.click();
  outlastSidebarTimers();
  expect(railBrain()).toBeVisible();
  await expect.element(sidebarBrainRowLocator(LAUNCH.name)).not.toBeInTheDocument();
  expect(iconTops(rows), 'after it folds').toEqual(folded);
});

test('with reduced motion, folding the sidebar on a brain page shows the brain icon at once', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await openBrainWithFoldedSidebar();
  const toggle = sidebarToggle.element();
  if (!(toggle instanceof HTMLElement)) throw new Error('The sidebar toggle is not an element.');

  act(() => toggle.click());
  expect(railBrain()).toBeNull();
  act(() => toggle.click());
  expect(railBrain()).toBeVisible();
});

test('a peeking sidebar stays open while the pointer is in a menu or dialog opened from it, and folds once that closes', async () => {
  await openBrainWithFoldedSidebar();
  const sidebar = workspaceSidebar.element();

  await peekAt(home.element());
  await workspacePicker.click();
  const switcher = page.getByRole('menu', { name: 'Switch workspace' });
  await switcher.getByRole('menuitem', { name: /Docs/ }).hover();
  outlastSidebarTimers();
  expect(sidebar, 'with the pointer in the workspace list').toHaveAttribute(
    'data-state',
    'expanded',
  );
  await clickWithPointer(shellContent());
  await expect.element(switcher).not.toBeInTheDocument();
  await movePointerOnto(shellContent());
  outlastSidebarTimers();
  expect(sidebar, 'after the workspace list closed').toHaveAttribute('data-state', 'collapsed');

  await peekAt(home.element());
  await userEvent.hover(sidebarBrainRowLocator(LAUNCH.name));
  await workspaceSidebar
    .getByRole('button', { name: `More actions for ${LAUNCH.name}`, exact: true })
    .click();
  const brainMenu = page.getByRole('menu');
  await expect.element(brainMenu).toBeVisible();
  await movePointerOnto(shellContent());
  outlastSidebarTimers();
  expect(sidebar, 'with a brain menu open').toHaveAttribute('data-state', 'expanded');
  await expect.element(brainMenu).toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(sidebar, 'when Escape closes the brain menu').toHaveAttribute('data-state', 'expanded');
  await expect.element(brainMenu).not.toBeInTheDocument();

  await peekAt(home.element());
  await userEvent.hover(sidebarBrainRowLocator(LAUNCH.name));
  await workspaceSidebar.getByRole('button', { name: 'New brain', exact: true }).click();
  const name = page.getByRole('dialog', { name: 'Create new brain' }).getByLabelText('Brain name');
  await name.fill('Peek draft');
  await movePointerOnto(name.element());
  outlastSidebarTimers();
  await expect.element(name).toHaveValue('Peek draft');
});

test('the keyboard reaches the folded sidebar from the page, and Escape hands focus to the sidebar button only when the focused brain folds away, and in Find a brain folds nothing', async () => {
  await openBrainWithFoldedSidebar();
  const sidebar = workspaceSidebar.element();
  act(() => shellContent().focus());
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(sidebar.contains(document.activeElement)).toBe(true);
  outlastSidebarTimers();
  expect(sidebar, 'after Shift+Tab from the page').toHaveAttribute('data-state', 'expanded');
  act(() => shellContent().focus());
  outlastSidebarTimers();
  expect(sidebar, 'after focus came back to the page').toHaveAttribute('data-state', 'collapsed');
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();

  await peekAt(home.element());
  await userEvent.keyboard('{Escape}');
  expect(sidebar).toHaveAttribute('data-state', 'collapsed');
  expect(document.activeElement).toBe(document.body);

  await movePointerOnto(shellContent());
  await peekAt(home.element());
  await expect.element(sidebarBrainRowLocator(LAUNCH.name)).toBeVisible();
  act(() => sidebarBrainRow(LAUNCH.name).focus());
  await userEvent.keyboard('{Escape}');
  expect(sidebar).toHaveAttribute('data-state', 'collapsed');
  await expect.element(sidebarToggle).toHaveFocus();

  await movePointerOnto(shellContent());
  await peekAt(home.element());
  await userEvent.hover(sidebarBrainRowLocator(LAUNCH.name));
  await workspaceSidebar.getByRole('button', { name: 'Find a brain' }).click();
  const field = page.getByRole('textbox', { name: 'Find a brain' });
  await expect.element(field).toBeVisible();
  await expect.poll(deepActiveElement).toBe(field.element());
  await userEvent.keyboard('{Escape}');
  outlastSidebarTimers();
  expect(sidebar).toHaveAttribute('data-state', 'expanded');
});
