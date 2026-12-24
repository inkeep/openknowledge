import { act, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, onTestFinished, test } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { movePointerOnto } from '../../tests/foundation/native-pointer.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME, handbook } from './settings-search.test-helper';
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
import { setShellSidebarSavedOpen } from './shell-sidebar-preference';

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

async function showOpenSettingsSidebar() {
  onTestFinished(() => setShellSidebarSavedOpen(true));
  await showAt(1280);
  const row = (name: string) => workspaceSidebar.getByRole('link', { name, exact: true });
  const rows = {
    back: row('Back to app'),
    profile: row('Profile'),
    diagnostics: row('Diagnostics'),
    general: row('General'),
    storage: row('Storage'),
  };
  for (const shown of Object.values(rows)) await expect.element(shown).toBeVisible();
  expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'expanded');
  holdSidebarTimers();
  return rows;
}

test('the settings sidebar keeps its rows in place as it folds and peeks, and all its icons on one centre line while folded', async () => {
  const rows = await showOpenSettingsSidebar();
  const open = iconTops(rows);

  await sidebarToggle.click();
  outlastSidebarTimers();
  expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'collapsed');
  expect(iconTops(rows), 'while folded').toEqual(open);
  const marks = railMarks();
  expect(marks.length).toBeGreaterThan(5);
  expect(marks.filter(({ offCentre }) => offCentre !== 0)).toEqual([]);
  expect(railRowsWithoutAnIcon()).toEqual([]);

  await movePointerOnto(rows.profile.element());
  outlastSidebarTimers();
  expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'expanded');
  expect(iconTops(rows), 'while it peeks').toEqual(open);
  const content = shellContent().getBoundingClientRect();
  const surface = document
    .elementFromPoint(content.left + 60, content.top - 1)
    ?.closest('[data-slot="sidebar-inner"]');
  if (surface == null || !workspaceSidebar.element().contains(surface))
    throw new Error('The line along the top edge of the page shows above the peeking sidebar.');
  expect(getComputedStyle(surface).backgroundColor).not.toMatch(/transparent|\/ |rgba/);
  expect(getComputedStyle(workspaceSidebar.element()).opacity).toBe('1');
});

test('with reduced motion the settings sidebar folds with no movement or fade', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await showOpenSettingsSidebar();
  const slot = workspaceSidebar.element().closest('[data-slot="shell-sidebar-slot"]');
  const toggle = sidebarToggle.element();
  if (slot === null || !(toggle instanceof HTMLElement))
    throw new Error('The sidebar has no slot or no toggle.');
  const movingParts = () =>
    slot
      .getAnimations({ subtree: true })
      .flatMap((motion) =>
        motion instanceof CSSTransition && motion.effect instanceof KeyframeEffect
          ? [`${motion.effect.target?.getAttribute('data-slot')} ${motion.transitionProperty}`]
          : [],
      );
  act(() => toggle.click());
  expect(movingParts()).toContain('sidebar-gap width');
  outlastSidebarTimers();
  act(() => toggle.click());
  outlastSidebarTimers();

  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  act(() => toggle.click());
  expect(workspaceSidebar.element()).toHaveAttribute('data-state', 'collapsed');
  expect(movingParts()).toEqual([]);
});

test('in forced colors the folded settings sidebar paints no clipped group label', async () => {
  await showOpenSettingsSidebar();
  await emulateForcedColors('light');
  await sidebarToggle.click();
  outlastSidebarTimers();
  await movePointerOnto(shellContent());
  const label = workspaceSidebar.element().querySelector('[data-slot="sidebar-group-label"]');
  const text = label?.querySelector('span');
  if (label == null || text == null) throw new Error('The settings sidebar has no group label.');
  const captureLabel = () => page.screenshot({ element: label, save: false });

  const folded = await captureLabel();
  text.style.visibility = 'hidden';
  expect(await captureLabel(), 'the label with and without its text').toBe(folded);
  text.style.cssText = 'opacity: 1 !important';
  expect(await captureLabel(), 'a label whose text is painted').not.toBe(folded);
});
