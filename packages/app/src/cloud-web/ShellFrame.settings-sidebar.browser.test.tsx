import { act } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, page } from 'vitest/browser';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { movePointerOnto } from '../../tests/foundation/native-pointer.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { shellContent, sidebarToggle, workspaceSidebar } from './shell-rail.test-helper';
import { setShellSidebarSavedOpen } from './shell-sidebar-preference';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const ROADMAP = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const SAVED_SIDEBAR_OPEN = 'ok-shell-sidebar-open-v1';

const row = (name: string) => workspaceSidebar.getByRole('link', { name, exact: true });
const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true });

beforeEach(async () => {
  await page.viewport(1280, 800);
  await commands.parkPointerOutsideViewport();
});

afterEach(cleanupCloudWeb);

async function openShellWithSavedSidebar(path: string, open: boolean) {
  onTestFinished(() => setShellSidebarSavedOpen(true));
  setShellSidebarSavedOpen(open);
  const shell = renderCloudWebAt(path, { workspaces: [ACME], brains: [ROADMAP] });
  await shell.shownAt(path);
  await expect.element(sidebarToggle).toBeVisible();
  return shell;
}

async function openSettingsFromAccountMenu(): Promise<void> {
  await workspaceSidebar.getByRole('button', { name: /^Account menu for / }).click();
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await expect.element(heading('Profile')).toBeVisible();
  await movePointerOnto(shellContent());
}

async function expectSidebar(state: 'expanded' | 'collapsed'): Promise<void> {
  await expect
    .poll(() => [
      workspaceSidebar.element().getAttribute('data-state'),
      workspaceSidebar.element().hasAttribute('data-peek'),
    ])
    .toEqual([state, false]);
}

test.each([
  { place: 'Home', path: '/acme' },
  { place: 'a brain', path: '/acme/roadmap/' },
])(
  'with the sidebar folded, opening Settings from $place shows its named pages',
  async ({ path }) => {
    await openShellWithSavedSidebar(path, false);
    await expectSidebar('collapsed');

    await openSettingsFromAccountMenu();

    await expectSidebar('expanded');
    await expect.element(row('Appearance and editing')).toBeVisible();
  },
);

test('with the sidebar folded, Workspace settings opens with its named pages', async () => {
  const shell = await openShellWithSavedSidebar('/acme', false);
  await expectSidebar('collapsed');

  await workspaceSidebar.getByRole('button', { name: /Switch workspace$/ }).click();
  await page.getByRole('menuitem', { name: 'Workspace settings', exact: true }).click();
  await shell.shownAt('/acme/~/settings/general');
  await movePointerOnto(shellContent());

  await expectSidebar('expanded');
  await expect.element(row('Members')).toBeVisible();
});

test('with the sidebar folded, a link to a workspace settings page shows an open sidebar while it loads and after', async () => {
  onTestFinished(() => setShellSidebarSavedOpen(true));
  setShellSidebarSavedOpen(false);
  let lookup!: ReturnType<SettingsApiFake['hold']>;
  const shell = renderCloudWebAt(
    `/~/workspaces/${ACME.workspaceId}/settings/members`,
    { workspaces: [ACME], brains: [] },
    undefined,
    (fake) => {
      lookup = fake.hold('workspaces.list');
      onTestFinished(lookup.release);
    },
  );
  await lookup.reached;
  await expect
    .poll(() => document.querySelector('[data-slot="shell-frame-outline"]'))
    .not.toBeNull();
  await expectSidebar('expanded');

  lookup.release();
  await shell.shownAt('/acme/~/settings/members');
  await expect.element(heading('Members')).toBeVisible();
  await expectSidebar('expanded');
});

test('folding the sidebar in Settings lasts until Settings closes and leaves the saved layout alone', async () => {
  const { router, shownAt } = await openShellWithSavedSidebar('/~/account/profile', true);
  await expect.element(heading('Profile')).toBeVisible();
  await expectSidebar('expanded');

  await sidebarToggle.click();
  await movePointerOnto(shellContent());
  await expectSidebar('collapsed');
  await act(() => router.navigate({ to: '/~/account/appearance' }));
  await expect.element(heading('Appearance and editing')).toBeVisible();
  await expectSidebar('collapsed');
  expect(localStorage.getItem(SAVED_SIDEBAR_OPEN)).toBe('true');

  await act(() => router.navigate({ to: '/$workspace', params: { workspace: ACME.alias } }));
  await shownAt('/acme');
  await expectSidebar('expanded');

  await openSettingsFromAccountMenu();
  await expectSidebar('expanded');
});
