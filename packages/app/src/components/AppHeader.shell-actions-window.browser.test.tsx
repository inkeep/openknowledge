import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { desktopWindowRouter } from '@/cloud-web/desktop-window/window-router';
import { openHeaderWindow } from './app-header-window.test-helper';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => 1234,
}));

function leftOf(element: Element): number {
  return element.getBoundingClientRect().left;
}

test('in a desktop window the top bar ends with Move to cloud, Resources, the divider, then Terminal and Agents, Tab follows that order, and leaving the brain for Home keeps one Resources', async () => {
  await openHeaderWindow({
    platform: 'darwin',
    locale: 'en',
    viewport: { width: 1280, height: 800 },
  });
  const banner = page.getByRole('banner', { name: 'Application', exact: true });
  const button = (name: string) => banner.getByRole('button', { name, exact: true });
  const names = ['Move to cloud', 'Resources', 'Terminal', 'Agents'];
  for (const name of names) await expect.element(button(name)).toBeVisible();
  expect(button('Resources').elements()).toHaveLength(1);
  const divider = banner.getByTestId('header-pane-divider');
  await expect.element(divider).toBeVisible();

  const placed = [
    ...names.map((name) => ({ name, left: leftOf(button(name).element()) })),
    { name: 'divider', left: leftOf(divider.element()) },
  ];
  expect(placed.toSorted((a, b) => a.left - b.left).map(({ name }) => name)).toEqual([
    'Move to cloud',
    'Resources',
    'divider',
    'Terminal',
    'Agents',
  ]);

  const controls = names.map((name) => ({ name, element: button(name).element() }));
  button('Search brain').element().focus();
  const reached: string[] = [];
  for (const _ of names) {
    await userEvent.tab();
    reached.push(
      controls.find(({ element }) => element === document.activeElement)?.name ??
        String(document.activeElement?.outerHTML),
    );
  }
  expect(reached).toEqual(names);

  await desktopWindowRouter().navigate({ to: '/this-device/' });
  await expect.poll(() => button('Terminal').query()).toBeNull();
  await expect.element(button('Resources')).toBeVisible();
  expect(button('Resources').elements(), 'Home shows Resources once').toHaveLength(1);
});

test('on Windows in English at the minimum window size nothing folds, and Resources stays in the bar once', async () => {
  await openHeaderWindow({ platform: 'win32', locale: 'en' });
  const banner = page.getByRole('banner', { name: 'Application', exact: true });
  for (const name of ['File', 'Edit', 'View', 'Terminal', 'Window', 'Help'])
    await expect.element(banner.getByRole('menuitem', { name, exact: true })).toBeVisible();
  await document.fonts.ready;
  for (const name of ['Search brain', 'Resources', 'Editor', 'Terminal', 'Agents'])
    await expect.element(banner.getByRole('button', { name, exact: true })).toBeVisible();
  expect(banner.getByRole('button', { name: 'Resources', exact: true }).elements()).toHaveLength(1);
  expect(banner.getByRole('button', { name: 'More actions', exact: true }).query()).toBeNull();
});
