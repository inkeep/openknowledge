import { screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME, handbook } from './settings-search.test-helper';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

afterEach(cleanupCloudWeb);

async function showAt(width: number) {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, 800);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(width < 768));
  const { shownAt } = renderCloudWebAt('/~/account/profile', {
    workspaces: [ACME],
    brains: [handbook('owner')],
  });
  await shownAt('/~/account/profile');
}

function leftOf(element: Element): number {
  return element.getBoundingClientRect().left;
}

function expectSearchAlignedWithSections(scope: HTMLElement) {
  const field = within(scope).getByRole<HTMLInputElement>('searchbox', { name: 'Search settings' });
  const group = field.closest('[data-slot="input-group"]');
  const searchIcon = group?.querySelector('[data-slot="input-group-addon"] svg');
  const section = within(scope).getByRole('link', { name: 'Appearance and editing' });
  const sectionIcon = section.querySelector('[data-slot="shell-sidebar-menu-icon"] svg');
  if (searchIcon == null || sectionIcon === null)
    throw new Error('The search field or the section row has no icon.');
  const back = within(scope).getByRole('link', { name: 'Back to app' });

  const searchTextLeft = leftOf(field) + Number.parseFloat(getComputedStyle(field).paddingLeft);
  const sectionTextLeft = leftOf(within(section).getByText('Appearance and editing'));
  expect(leftOf(searchIcon)).toBeCloseTo(leftOf(sectionIcon), 0);
  expect(searchTextLeft).toBeCloseTo(sectionTextLeft, 0);
  expect(leftOf(within(back).getByText('Back to app'))).toBeCloseTo(sectionTextLeft, 0);
}

test('the Search settings icon and text line up with the section icons and labels below them, and the whole field before the text focuses it', async () => {
  await showAt(1280);

  const field = await screen.findByRole<HTMLInputElement>('searchbox', { name: 'Search settings' });

  expectSearchAlignedWithSections(document.body);
  const group = field.closest<HTMLElement>('[data-slot="input-group"]');
  if (group === null) throw new Error('The search field has no input group.');
  const textLeft = leftOf(field) + Number.parseFloat(getComputedStyle(field).paddingLeft);
  const middle = group.getBoundingClientRect().height / 2;
  const unfocused: number[] = [];
  for (let x = Math.ceil(leftOf(group)) + 1.5; x < textLeft; x += 1) {
    field.blur();
    await userEvent.click(group, { position: { x: x - leftOf(group), y: middle } });
    if (document.activeElement !== field) unfocused.push(x - leftOf(group));
  }
  expect(unfocused).toEqual([]);
});

test('in the phone menu the Search settings icon and text line up with the section rows', async () => {
  await showAt(390);

  await userEvent.click(await screen.findByRole('button', { name: /sidebar/i }));
  const menu = await screen.findByRole('dialog');
  await within(menu).findByRole('searchbox', { name: 'Search settings' });

  await waitFor(() => expectSearchAlignedWithSections(menu));
});
