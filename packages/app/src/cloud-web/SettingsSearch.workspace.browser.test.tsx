import { screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  ACME,
  handbook,
  highlighted,
  pageNamed,
  resultsPane,
  resultsSettled,
  searchField,
  searchFor,
  shownPages,
  sidebar,
  sidebarLink,
} from './settings-search.test-helper';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

async function openWorkspaceSettings() {
  const shell = renderCloudWebAt('/acme/~/settings/general', {
    workspaces: [ACME],
    brains: [handbook('owner')],
  });
  await shell.shownAt('/acme/~/settings/general');
  await screen.findByRole('heading', { level: 1, name: 'General' });
  return shell;
}

test('a search shows the matching settings of every page that has one, under its level and page', async () => {
  await openWorkspaceSettings();

  await searchFor('name');

  const pane = await resultsSettled();
  expect(within(pane).getByRole('heading', { level: 1, name: 'Search results' })).toBeVisible();
  expect(within(pane).getByRole('status')).toHaveTextContent('2 settings found');
  expect(shownPages(pane)).toEqual(['You › Profile', 'Workspace › General']);
  expect(
    within(pageNamed(pane, 'You › Profile')).getByRole('button', { name: 'Edit name' }),
  ).toBeVisible();
  expect(
    within(pageNamed(pane, 'Workspace › General')).getByRole('button', { name: 'Edit name' }),
  ).toBeVisible();
  expect(within(pane).queryByRole('button', { name: 'Delete workspace' })).toBeNull();
  expect(highlighted(pane)).toEqual(['Name', 'Name']);
});

test('a setting name with a partial match reads as one word, with no gap after the highlight', async () => {
  await openWorkspaceSettings();

  await searchFor('nam');

  const pane = await resultsSettled();
  expect(highlighted(pane)).toEqual(['Nam', 'Nam']);
  for (const mark of pane.querySelectorAll('[data-slot="settings-search-match"]')) {
    const texts = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
    texts.currentNode = mark;
    let rest = texts.nextNode();
    while (rest !== null && mark.contains(rest)) rest = texts.nextNode();
    if (rest === null) throw new Error('The highlight has no text after it.');
    const after = document.createRange();
    after.setStart(rest, 0);
    after.setEnd(rest, 1);
    expect(after.toString()).toBe('e');
    expect(
      Math.abs(after.getBoundingClientRect().left - mark.getBoundingClientRect().right),
    ).toBeLessThan(1);
  }
});

test('the sidebar counts the matches on each page and dims the pages with none', async () => {
  await openWorkspaceSettings();

  await searchFor('name');
  await resultsSettled();

  expect(sidebarLink('Profile 1 match')).toBeVisible();
  expect(sidebarLink('General 1 match')).toBeVisible();
  const members = sidebarLink('Members');
  const profile = sidebarLink('Profile 1 match');
  expect(getComputedStyle(members).color).not.toBe(getComputedStyle(profile).color);
});

test('a setting changed in the results saves like it does on its page', async () => {
  const { fake } = await openWorkspaceSettings();
  const before = (await fake.accountSettings()).settings['editor.wordWrap'].value;

  await searchFor('wrap');
  const pane = await resultsSettled();
  const wrap = within(pageNamed(pane, 'You › Appearance and editing')).getByRole('switch', {
    name: 'Word wrap',
  });
  await userEvent.click(wrap);

  await waitFor(async () =>
    expect((await fake.accountSettings()).settings['editor.wordWrap'].value).toBe(!before),
  );
  expect(wrap).toHaveAttribute('aria-checked', String(!before));
});

test('a query that matches nothing says so', async () => {
  await openWorkspaceSettings();

  await searchFor('qqzz');

  const pane = await resultsSettled();
  expect(within(pane).getByText('No settings match "qqzz"')).toBeVisible();
  expect(within(pane).getByText('Check the spelling, or try a broader word.')).toBeVisible();
  expect(within(pane).getByRole('status')).toHaveTextContent('0 settings found');
  expect(shownPages(pane)).toEqual([]);
});

test('with a query nothing matches, no setting of any reachable page is drawn: every row is reached through a search entry', async () => {
  await openWorkspaceSettings();

  await searchFor('qqzz');

  const pane = await resultsSettled();
  const pages = [...pane.querySelectorAll<HTMLElement>('[data-slot="settings-search-page"]')];
  expect(pages.length).toBeGreaterThanOrEqual(8);
  for (const block of pages) expect(block.textContent).toBe('');
});

test('the search field always shows, is reached with Tab, and Escape clears it and keeps the focus', async () => {
  await openWorkspaceSettings();
  const field = await searchField();
  expect(within(sidebar()).queryByRole('button', { name: 'Search settings' })).toBeNull();
  const back = within(sidebar()).getByRole('link', { name: 'Back to app' });
  back.focus();

  await userEvent.tab();
  expect(field).toHaveFocus();

  await userEvent.keyboard('wrap');
  await resultsSettled();
  expect(within(resultsPane()).getByRole('status')).toHaveTextContent('1 setting found');

  await userEvent.keyboard('{Escape}');
  expect(field).toHaveValue('');
  expect(field).toHaveFocus();
  expect(await screen.findByRole('heading', { level: 1, name: 'General' })).toBeVisible();
  expect(within(sidebar()).queryByRole('button', { name: 'Clear' })).toBeNull();

  await userEvent.keyboard('wrap');
  await resultsSettled();
  await userEvent.click(within(sidebar()).getByRole('button', { name: 'Clear' }));
  expect(field).toHaveValue('');
  expect(field).toHaveFocus();
  expect(await screen.findByRole('heading', { level: 1, name: 'General' })).toBeVisible();
});

test('a collapsed sidebar keeps the search field as an icon box inside the rail, and a click on it opens the sidebar with the field focused', async () => {
  await openWorkspaceSettings();
  const field = await searchField();
  const group = field.closest<HTMLElement>('[data-slot="input-group"]');
  if (group === null) throw new Error('The search field has no input group.');
  const wide = group.getBoundingClientRect().width;
  const heading = screen.getByRole('heading', { level: 1, name: 'General' });
  const docked = heading.getBoundingClientRect().left;

  await userEvent.click(screen.getByRole('button', { name: 'Workspace sidebar' }));
  await waitFor(() => expect(heading.getBoundingClientRect().left).toBeLessThan(docked));

  await waitFor(() => expect(group.getBoundingClientRect().width).toBeLessThan(wide / 2));
  await waitFor(() => {
    const rail = sidebar().getBoundingClientRect();
    const box = group.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(rail.left);
    expect(box.right).toBeLessThanOrEqual(rail.right);
  });
  expect(getComputedStyle(group).overflow).toBe('hidden');
  expect(within(sidebar()).queryByRole('button', { name: 'Search settings' })).toBeNull();

  await userEvent.click(group);

  await waitFor(() => expect(field).toHaveFocus());
  await waitFor(() => expect(group.getBoundingClientRect().width).toBe(wide));
  await waitFor(() => expect(heading.getBoundingClientRect().left).toBe(docked));
});

test('/ moves the focus to the search field right after Settings opens', async () => {
  const shell = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [handbook('owner')] });
  await shell.shownAt('/acme');
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
  );
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Workspace settings' }));
  await screen.findByRole('heading', { level: 1, name: 'General' });
  const field = await searchField();
  expect(field).not.toHaveFocus();

  await userEvent.keyboard('/');

  await waitFor(() => expect(field).toHaveFocus());
  expect(field).toHaveValue('');
});

test.each([
  { place: 'a link in the sidebar', target: () => sidebarLink('Members') },
  {
    place: 'a button on the page',
    target: () => screen.getByRole('button', { name: 'Edit name' }),
  },
])('/ moves the focus from $place to the search field', async ({ target }) => {
  await openWorkspaceSettings();
  const field = await searchField();
  await screen.findByRole('button', { name: 'Edit name' });
  target().focus();
  expect(target()).toHaveFocus();

  await userEvent.keyboard('/');

  await waitFor(() => expect(field).toHaveFocus());
  expect(field).toHaveValue('');
});

test('/ from the page unfolds a collapsed sidebar and moves the focus to the search field', async () => {
  await openWorkspaceSettings();
  const field = await searchField();
  const heading = screen.getByRole('heading', { level: 1, name: 'General' });
  const docked = heading.getBoundingClientRect().left;
  await userEvent.click(screen.getByRole('button', { name: 'Workspace sidebar' }));
  await waitFor(() => expect(sidebar()).toHaveAttribute('data-state', 'collapsed'));
  await waitFor(() => expect(heading.getBoundingClientRect().left).toBeLessThan(docked));
  heading.focus();

  await userEvent.keyboard('/');

  await waitFor(() => expect(heading.getBoundingClientRect().left).toBe(docked));
  expect(sidebar()).toHaveAttribute('data-state', 'expanded');
  expect(field).toHaveFocus();
  expect(field).toHaveValue('');
});

test('turning off Search settings with / removes the hint and leaves the focus where it was, and turning it on brings both back', async () => {
  onTestFinished(() => localStorage.removeItem('ok-settings-slash-shortcut-v1'));
  await openWorkspaceSettings();
  await searchField();
  const hint = () => within(sidebar()).queryByText('/');
  expect(hint()).toBeVisible();
  await userEvent.click(sidebarLink('Appearance and editing'));
  const toggle = await screen.findByRole('switch', { name: 'Search settings with /' });
  expect(toggle).toBeChecked();

  await userEvent.click(toggle);
  await waitFor(() => expect(hint()).toBeNull());
  expect(toggle).not.toBeChecked();
  toggle.focus();
  await userEvent.keyboard('/');
  expect(toggle).toHaveFocus();

  await userEvent.click(toggle);
  await waitFor(() => expect(hint()).toBeVisible());
  await userEvent.keyboard('/');
  await waitFor(async () => expect(await searchField()).toHaveFocus());
});

test('/ in an open dialog stays in the dialog: a text field gets the character and a button keeps the focus', async () => {
  await openWorkspaceSettings();
  const field = await searchField();
  await userEvent.click(await screen.findByRole('button', { name: 'Edit name' }));
  const dialog = await screen.findByRole('dialog', { name: 'Edit name' });
  const name = within(dialog).getByRole('textbox');
  await waitFor(() => expect(name).toHaveFocus());
  await userEvent.clear(name);

  await userEvent.keyboard('a/b');
  expect(name).toHaveValue('a/b');
  expect(name).toHaveFocus();

  const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
  cancel.focus();
  await userEvent.keyboard('/');
  expect(cancel).toHaveFocus();
  expect(field).toHaveValue('');
});

test('choosing a page in the sidebar during a search ends the search and opens that page', async () => {
  const { shownAt } = await openWorkspaceSettings();
  await searchFor('name');
  await resultsSettled();

  await userEvent.click(sidebarLink('Members'));

  await shownAt('/acme/~/settings/members');
  expect(await screen.findByRole('heading', { level: 1, name: 'Members' })).toBeVisible();
  expect(await searchField()).toHaveValue('');
});

test('leaving the open workspace from the Workspaces result lands in a workspace you still belong to', async () => {
  const shell = renderCloudWebAt('/acme/~/settings/storage', {
    workspaces: [
      { ...ACME, role: 'member' },
      { workspaceId: 'ws_globex', name: 'Globex', alias: 'globex', role: 'member', kind: 'team' },
    ],
    brains: [handbook('editor')],
  });
  await shell.shownAt('/acme/~/settings/storage');
  await screen.findByRole('heading', { level: 1, name: 'Storage' });

  await searchFor('your workspaces');
  const workspaces = pageNamed(await resultsSettled(), 'You › Workspaces');
  await userEvent.click(within(workspaces).getByRole('button', { name: 'Leave Acme' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Leave', exact: true }));

  await shell.shownAt('/globex');
});
