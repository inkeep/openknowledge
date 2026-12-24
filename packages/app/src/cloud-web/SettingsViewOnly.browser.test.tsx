import { act, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME, handbook } from './settings-search.test-helper';

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

async function openPeople(role: 'owner' | 'editor') {
  const shell = renderCloudWebAt('/acme/handbook/?settings=people', {
    workspaces: [ACME],
    brains: [handbook(role)],
  });
  await shell.shownAt('/acme/handbook/');
  await screen.findByRole('dialog', { name: 'People and access' });
}

test('an editor sees Workspace access as text with no View only marker', async () => {
  await openPeople('editor');

  const row = await screen.findByRole('group', { name: 'Workspace access' });
  expect(within(row).queryByRole('combobox')).toBeNull();
  expect(row).not.toHaveAccessibleDescription(/View only/);
  expect(within(row).queryByText('View only')).toBeNull();
});

test('an owner who can change Workspace access sees no View only marker', async () => {
  await openPeople('owner');

  expect(await screen.findByRole('combobox', { name: 'Workspace access' })).toBeVisible();
  expect(screen.queryByText('View only')).toBeNull();
});

test('a Viewer reads the General and Files and links settings of a brain as text, with no control and no View only marker', async () => {
  const { shownAt } = renderCloudWebAt('/acme/handbook/?settings=general', {
    workspaces: [{ ...ACME, role: 'member' }],
    brains: [{ ...handbook('editor'), role: 'viewer', audience: 'restricted' }],
  });
  await shownAt('/acme/handbook/');
  const settings = page.getByTestId('brain-settings-dialog');
  const expectTextRows = async (rows: readonly string[]) => {
    for (const name of rows) {
      const row = settings.getByRole('group', { name, exact: true });
      await expect.element(row).toBeVisible();
      expect(row.element()).not.toHaveAccessibleDescription(/View only/);
    }
    expect(settings.getByText('View only').elements()).toEqual([]);
    expect(settings.getByRole('button', { name: /^Edit / }).elements()).toEqual([]);
    expect(settings.getByRole('combobox').elements()).toEqual([]);
  };

  await expectTextRows(['Name', 'URL']);
  await settings.getByRole('link', { name: 'Files and links' }).click();
  await expect.element(page.getByRole('dialog', { name: 'Files and links' })).toBeVisible();
  await expectTextRows(['Broken internal links', 'Location']);
});

test('a workspace Member opens Members from Workspace settings, is offered neither General nor Brains, and is refused General at its own address', async () => {
  const { router, shownAt } = renderCloudWebAt('/acme', {
    workspaces: [{ ...ACME, role: 'member' }],
  });
  await page.getByRole('button', { name: 'Workspace: Acme. Switch workspace' }).click();
  await page.getByRole('menuitem', { name: 'Workspace settings' }).click();
  await shownAt('/acme/~/settings/members');
  await expect.element(page.getByRole('heading', { level: 1, name: 'Members' })).toBeVisible();
  const settingsPages = page.getByRole('navigation', { name: 'Workspace' });
  await expect.element(settingsPages.getByRole('link', { name: 'Storage' })).toBeVisible();
  for (const name of ['General', 'Brains'])
    expect(settingsPages.getByRole('link', { name }).elements()).toEqual([]);

  await act(() =>
    router.navigate({
      to: '/$workspace/~/settings/$',
      params: { workspace: ACME.alias, _splat: 'general' },
    }),
  );
  await expect.element(page.getByRole('heading', { level: 1, name: 'General' })).toBeVisible();
  await expect.element(page.getByText("You don't have access to this page")).toBeVisible();
  await expect
    .element(page.getByRole('main'))
    .toMatchTextContent(
      "Your role in Acme doesn't include this page. Ask an owner or admin if you need it.",
    );
  expect(router.state.resolvedLocation?.pathname).toBe('/acme/~/settings/general');
  await expect
    .element(settingsPages.getByRole('link', { name: 'General' }))
    .toHaveAttribute('aria-current', 'page');

  await settingsPages.getByRole('link', { name: 'Workspaces' }).click();
  await shownAt('/~/account/workspaces');
  await expect.element(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toHaveFocus();
});
