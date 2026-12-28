import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  assetItem,
  documentItem,
  filesListedAt,
  withAncestorFolders,
} from '@/test-utils/file-items.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { openBrainWindowWithTabs } from './brain-window-tabs.test-helper';

const VIEWPORT = { width: 1440, height: 900 };

function filesAnswer(url: URL, paths: readonly string[]): Response {
  const items = paths.map((path) =>
    path.endsWith('.png') ? assetItem(path, { mediaKind: 'image' }) : documentItem(path),
  );
  return Response.json(filesListedAt(withAncestorFolders(items), url));
}

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const button = (name: string) => page.getByRole('main').getByRole('button', { name, exact: true });
const newTab = button('New tab');
const blankTab = button('Activate new tab');
const closeBlankTab = button('Close new tab');
const emptyState = page.getByTestId('empty-editor-state');

function tabStrip(): string[] {
  return [...document.querySelectorAll('[data-editor-tab-sortable]')].map((tab) => {
    const label = tab.querySelector('button[aria-label]')?.getAttribute('aria-label') ?? '';
    const name = label === 'Activate new tab' ? 'blank' : label;
    const shown = tab.hasAttribute('data-preview-tab') ? `${name} (preview)` : name;
    return tab.getAttribute('aria-current') === 'page' ? `> ${shown}` : shown;
  });
}

const expectTabs = (...tabs: string[]) => expect.poll(tabStrip).toEqual(tabs);

test('a page, folder or blank tab opens where it was asked for, and closing it returns to the tab it came from', async () => {
  await openBrainWindowWithTabs(
    {
      viewport: VIEWPORT,
      documents: ['first.md'],
      answerRequest: (url) =>
        url.pathname.endsWith('/files')
          ? filesAnswer(url, ['first.md', 'last.md', 'opened.mdx', 'guides/one.md', 'photo.png'])
          : undefined,
    },
    ['first.md', 'last.md'],
    'first.md',
  );
  await expect.element(row('first.md')).toHaveAttribute('aria-selected', 'true');

  await newTab.click();
  await expectTabs('first.md', 'last.md', '> blank');
  await expect.element(row('first.md')).not.toHaveAttribute('aria-selected', 'true');
  await closeBlankTab.click();
  await expectTabs('> first.md', 'last.md');

  await newTab.click();
  await row('opened.mdx').click();
  await expectTabs('first.md', 'last.md', '> opened.mdx (preview)');
  await button('Close opened.mdx').click();
  await expectTabs('> first.md', 'last.md');

  await row('opened.mdx').click();
  await expectTabs('first.md', 'last.md', '> opened.mdx (preview)');
  await button('first.md').click();
  await expectTabs('> first.md', 'last.md', 'opened.mdx (preview)');
  await row('opened.mdx').click();
  await expectTabs('first.md', 'last.md', '> opened.mdx (preview)');
  await row('first.md').click();
  await expectTabs('> first.md', 'last.md', 'opened.mdx (preview)');

  await row('guides').click();
  await expectTabs('first.md', 'last.md', '> guides/ (preview)');
  await expect.poll(() => window.location.hash).toBe('#/guides/');
  await row('photo.png').click();
  await expectTabs('first.md', 'last.md', '> photo.png (preview)');
});

test('blank tabs are filled, chosen and closed one at a time, and closing the last tab leaves the empty state', async () => {
  await openBrainWindowWithTabs(
    { viewport: VIEWPORT, documents: ['first.md', 'opened.mdx'] },
    ['first.md'],
    'first.md',
  );
  for (let count = 0; count < 3; count += 1) await newTab.click();
  await expectTabs('first.md', 'blank', 'blank', '> blank');
  await row('opened.mdx').click();
  await expectTabs('first.md', 'blank', 'blank', '> opened.mdx (preview)');
  await button('Close opened.mdx').click();
  await expectTabs('first.md', 'blank', '> blank');
  await blankTab.nth(0).click();
  await expectTabs('first.md', '> blank', 'blank');
  await blankTab.nth(1).hover();
  await closeBlankTab.nth(1).click();
  await expectTabs('first.md', '> blank');
  await closeBlankTab.click();
  await expectTabs('> first.md');
  await button('Close first.md').click();
  await expect.element(emptyState).toBeVisible();
  await expectTabs();

  window.location.hash = '#/__skills__';
  await expectTabs('> blank');
  await newTab.click();
  await expectTabs('blank', '> blank');
  await blankTab.nth(0).click();
  await expectTabs('> blank', 'blank');
  await closeBlankTab.nth(0).click();
  await expectTabs('> blank');
  await closeBlankTab.click();
  await expect.element(emptyState).toBeVisible();
  await expectTabs();
});

test('a tab menu opened before the file list arrives stays open when it does, and the tab it pins outlasts Close all', async () => {
  const documents = ['kept.md', 'other.md'];
  const listed = Promise.withResolvers<void>();
  const opening = openBrainWindowWithTabs(
    {
      viewport: VIEWPORT,
      documents,
      answerRequest: (url) =>
        url.pathname.endsWith('/files')
          ? listed.promise.then(() => filesAnswer(url, documents))
          : undefined,
    },
    documents,
    'other.md',
  );
  const pin = page.getByRole('menuitem', { name: 'Pin tab', exact: true });
  await button('kept.md').click({ button: 'right' });
  await expect.element(pin).toBeVisible();
  const menuItem = pin.element();
  listed.resolve();
  await expect
    .poll(() => Object.values(localStorage).some((saved) => saved.includes('"tabAddresses"')))
    .toBe(true);
  expect(pin.element()).toBe(menuItem);
  await pin.click();
  await opening;
  await expect.element(button('Unpin kept.md')).toBeVisible();
  await expect.element(button('Close kept.md')).not.toBeInTheDocument();

  await button('other.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Close all unpinned', exact: true }).click();
  await expectTabs('> kept.md');
  await row('other.md').click();
  await expectTabs('kept.md', '> other.md (preview)');

  await button('Unpin kept.md').click();
  await expect.element(button('Close kept.md')).toBeInTheDocument();
});

test('a tab shortcut returns the keyboard to a page one has written in, and leaves one alone that was only read or has words marked', async () => {
  await openBrainWindow({
    viewport: VIEWPORT,
    documents: ['read.md', 'written.md', 'marked.md'],
    documentText: (path) =>
      path === 'read.md' ? 'Noon' : path === 'written.md' ? 'Morning' : 'Evening',
  });
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  await row('read.md').dblClick();
  await text.getByText('Noon').click();
  await row('written.md').dblClick();
  await text.getByText('Morning').click();
  await userEvent.keyboard('{End} walk');
  await row('marked.md').dblClick();
  await text.getByText('Evening').click();
  await userEvent.keyboard('{End} swim{Shift>}{Home}{/Shift}');

  const typesNothing = async (words: string) => {
    await expect.element(text.getByText(words)).toBeVisible();
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))),
    );
    expect(text.element()).not.toHaveFocus();
    await userEvent.keyboard('x');
  };

  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await typesNothing('Noon');

  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.element(text.getByText('Morning walk')).toBeVisible();
  await expect.element(text).toHaveFocus();
  await userEvent.keyboard('!');
  expect(text.element()).toMatchTextContent(/^Morning walk!$/);

  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await typesNothing('Evening swim');

  await button('read.md').click();
  await expect.element(text).toMatchTextContent(/^Noon$/);
  await button('marked.md').click();
  await expect.element(text).toMatchTextContent(/^Evening swim$/);
});
