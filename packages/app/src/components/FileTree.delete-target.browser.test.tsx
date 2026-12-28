import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { documentItem } from '@/test-utils/file-items.test-helper';
import {
  anotherPersonAdds,
  changesHaveLanded,
  eventually,
  focusedInTree,
  focusRow,
  foldFromPinnedHeader,
  isListingOf,
  selectedRowNames,
  toggleFolderByCaret,
  trashQuestion,
  treeRow,
} from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const CONTROL_OR_META = { modifiers: ['ControlOrMeta' as const] };

function documentText(path: string): string {
  return `The text of ${path}`;
}

async function pageIsOpen(path: string): Promise<void> {
  await expect.element(page.getByText(documentText(path), { exact: true })).toBeVisible();
}

function openTreeWindow(documents: readonly string[], items: readonly string[] = []) {
  return openPaneWindow({
    documents,
    items: items.map((path) => documentItem(path)),
    documentText,
  });
}

test('Delete asks about the row in focus while Files only follows the open page, and about the chosen rows once a person chose, until another page opens', async () => {
  let listing: Promise<void> | undefined;
  const arrival = Promise.withResolvers<void>();
  onTestFinished(() => arrival.resolve());
  const { files } = await openPaneWindow({
    documents: ['Overview.md', 'Drafts/One.md', 'Atlas/Plan.md'],
    documentText,
    answerRequest: (url, init, files) => {
      if (listing === undefined || !isListingOf(url, 'Atlas', files)) return undefined;
      return listing.then(() => files.answer(url, init) ?? Response.error());
    },
  });
  listing = arrival.promise;
  window.location.hash = '#/Atlas/Plan.md';
  await pageIsOpen('Atlas/Plan.md');
  await focusRow('Drafts');
  expect(selectedRowNames()).toEqual([]);

  expect(await trashQuestion()).toBe('Move Drafts/ to the Trash');

  await eventually(focusedInTree).toBe('Drafts');
  arrival.resolve();
  await eventually(selectedRowNames).toEqual(['Plan.md']);
  await eventually(focusedInTree).toBe('Drafts');
  expect(await trashQuestion()).toBe('Move Drafts/ to the Trash');

  await treeRow('Plan.md').click();
  await focusRow('Drafts');
  expect(selectedRowNames()).toEqual(['Plan.md']);
  expect(await trashQuestion()).toBe('Move Plan.md to the Trash');

  await treeRow('Drafts').click(CONTROL_OR_META);
  await focusRow('Overview.md');
  expect(selectedRowNames()).toEqual(['Plan.md', 'Drafts']);
  expect(await trashQuestion()).toBe('Move selected items to the Trash');

  await eventually(focusedInTree).toBe('Overview.md');
  expect(selectedRowNames()).toEqual(['Plan.md', 'Drafts']);
  anotherPersonAdds(files, 'Newer.md');
  await expect.element(treeRow('Newer.md')).toBeVisible();
  expect(selectedRowNames()).toEqual(['Plan.md', 'Drafts']);
  expect(await trashQuestion()).toBe('Move selected items to the Trash');

  window.location.hash = '#/Overview.md';
  await pageIsOpen('Overview.md');
  await eventually(selectedRowNames).toEqual(['Overview.md']);
});

test('Ctrl-click adds a row to the one Files shows for the open page', async () => {
  await openTreeWindow(['Overview.md', 'Reference.md']);
  window.location.hash = '#/Overview.md';
  await eventually(selectedRowNames).toEqual(['Overview.md']);

  await treeRow('Reference.md').click(CONTROL_OR_META);

  await eventually(selectedRowNames).toEqual(['Overview.md', 'Reference.md']);
  expect(await trashQuestion()).toBe('Move selected items to the Trash');
});

test('an open page hidden in a folded folder is never part of what Delete moves to the Trash', async () => {
  const { files } = await openTreeWindow(['Overview.md', 'Reference.md', 'Atlas/Plan.md']);
  const openPlanThenFoldAtlas = async (choice: 'a click on its row' | 'a link to it') => {
    if (choice === 'a link to it') window.location.hash = '#/Atlas/Plan.md';
    else {
      await toggleFolderByCaret('Atlas');
      await treeRow('Plan.md').click();
    }
    await pageIsOpen('Atlas/Plan.md');
    await eventually(selectedRowNames).toEqual(['Plan.md']);
    await toggleFolderByCaret('Atlas');
    await expect.element(treeRow('Atlas')).toHaveAttribute('aria-expanded', 'false');
    await expect.element(treeRow('Plan.md')).not.toBeInTheDocument();
    await eventually(focusedInTree).toBe('Atlas');
    await pageIsOpen('Atlas/Plan.md');
  };
  const openOverview = async () => {
    window.location.hash = '#/Overview.md';
    await pageIsOpen('Overview.md');
    await eventually(selectedRowNames).toEqual(['Overview.md']);
  };

  await openPlanThenFoldAtlas('a click on its row');
  await userEvent.keyboard('{ArrowDown}');
  await eventually(focusedInTree).toBe('Overview.md');
  expect(await trashQuestion()).toBe('Move Overview.md to the Trash');
  await treeRow('Overview.md').click(CONTROL_OR_META);
  await eventually(selectedRowNames).toEqual(['Overview.md']);
  expect(await trashQuestion()).toBe('Move Overview.md to the Trash');

  await openOverview();
  await openPlanThenFoldAtlas('a link to it');
  await focusRow('Overview.md');
  await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
  await eventually(selectedRowNames).toEqual(['Reference.md']);
  expect(focusedInTree()).toBe('Reference.md');
  expect(await trashQuestion()).toBe('Move Reference.md to the Trash');

  await openOverview();
  await openPlanThenFoldAtlas('a link to it');
  await treeRow('Overview.md').click(CONTROL_OR_META);
  await eventually(selectedRowNames).toEqual(['Overview.md']);
  expect(focusedInTree()).toBe('Overview.md');
  await userEvent.keyboard('{Delete}');
  const question = page.getByRole('alertdialog', { name: 'Move Overview.md to the Trash' });
  await question.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect
    .element(page.getByText('Moved Overview.md to the Trash', { exact: true }))
    .toBeVisible();
  await expect.element(treeRow('Overview.md')).not.toBeInTheDocument();
  expect(files.listed().map((item) => item.path)).toEqual([
    'Reference.md',
    'Atlas',
    'Atlas/Plan.md',
  ]);
  await toggleFolderByCaret('Atlas');
  await expect.element(treeRow('Plan.md')).toBeVisible();
  await changesHaveLanded();
});

test('after a folder is folded from its pinned header, Delete asks about the row in focus', async () => {
  await openTreeWindow(
    ['Overview.md'],
    Array.from({ length: 60 }, (_, index) => `Atlas/Plan-${String(index).padStart(2, '0')}.md`),
  );
  const foldAndMoveDown = async () => {
    await expect.element(treeRow('Plan-00.md')).toBeVisible();
    await foldFromPinnedHeader('Atlas');
    await eventually(focusedInTree).toBe('Atlas');
    await userEvent.keyboard('{ArrowDown}');
    await eventually(focusedInTree).toBe('Overview.md');
  };
  await toggleFolderByCaret('Atlas');
  await treeRow('Plan-00.md').click();
  await pageIsOpen('Atlas/Plan-00.md');
  await foldAndMoveDown();
  expect(await trashQuestion()).toBe('Move Overview.md to the Trash');

  window.location.hash = '#/Atlas/';
  await eventually(selectedRowNames).toEqual(['Atlas']);
  await toggleFolderByCaret('Atlas');
  await foldAndMoveDown();
  expect(window.location.hash).toBe('#/Atlas/');
  expect(selectedRowNames()).toEqual(['Atlas']);
  expect(await trashQuestion()).toBe('Move Overview.md to the Trash');
});

test('a file picked with Enter in Files search is what Delete asks about, unless that Enter only confirmed a typed word', async () => {
  await openTreeWindow(['needle.md', 'neighbor.md']);
  window.location.hash = '#/needle.md';
  await eventually(selectedRowNames).toEqual(['needle.md']);
  const search = page.getByRole('textbox', { name: 'Search files', exact: true });
  const searchFor = async (text: string) => {
    await page.getByRole('button', { name: 'Search files', exact: true }).click();
    await eventually(focusedInTree).toBe('Search files');
    await userEvent.keyboard(text);
    await expect.element(treeRow('neighbor.md')).not.toBeInTheDocument();
    expect(selectedRowNames()).toEqual(['needle.md']);
  };

  await searchFor('needle');
  search.element().dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      isComposing: true,
      bubbles: true,
      composed: true,
      cancelable: true,
    }),
  );
  await eventually(focusedInTree).toBe('Search files');
  expect(treeRow('neighbor.md').elements()).toHaveLength(0);
  await userEvent.keyboard('{Escape}');
  await expect.element(search).not.toBeInTheDocument();
  await focusRow('neighbor.md');
  expect(selectedRowNames()).toEqual(['needle.md']);
  expect(await trashQuestion()).toBe('Move neighbor.md to the Trash');

  await searchFor('needle');
  await userEvent.keyboard('{Enter}');
  await expect.element(search).not.toBeInTheDocument();
  await focusRow('neighbor.md');
  expect(selectedRowNames()).toEqual(['needle.md']);
  expect(await trashQuestion()).toBe('Move needle.md to the Trash');
});

test('while the open page is being renamed from its tab, Delete still asks about the row in focus', async () => {
  const moved = Promise.withResolvers<void>();
  onTestFinished(() => moved.resolve());
  let asked = false;
  await openPaneWindow({
    documents: ['needle.md', 'neighbor.md'],
    documentText,
    answerRequest: (url, init, files) => {
      if (!url.pathname.endsWith('/move')) return undefined;
      asked = true;
      return moved.promise.then(() => files.answer(url, init) ?? Response.error());
    },
  });
  window.location.hash = '#/needle.md';
  await eventually(selectedRowNames).toEqual(['needle.md']);
  await page.getByRole('button', { name: 'needle.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Rename/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('renamed.md');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await eventually(() => asked).toBe(true);
  await eventually(selectedRowNames).toEqual(['renamed.md']);
  expect(treeRow('needle.md').elements()).toEqual([]);

  await focusRow('neighbor.md');

  expect(selectedRowNames()).toEqual(['renamed.md']);
  expect(await trashQuestion()).toBe('Move neighbor.md to the Trash');
});

test.each(['{Shift>}{F10}{/Shift}', '{ContextMenu}'])(
  '%s and Delete ask about the marked page, while right-click targets its own row',
  async (key) => {
    await openTreeWindow(['Index.md', 'Oak.md', 'Pine.md']);
    await focusRow('Index.md');
    await userEvent.keyboard('{End} ');
    await eventually(selectedRowNames).toEqual(['Pine.md']);
    await userEvent.keyboard('{ArrowUp}');
    await eventually(focusedInTree).toBe('Oak.md');
    const question = await trashQuestion();
    expect(question).toBe('Move Pine.md to the Trash');
    await userEvent.keyboard(key);
    await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect.element(dialog).toBeVisible();
    expect(dialog.getByRole('heading').element().textContent).toBe(question);
    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
    await treeRow('Oak.md').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
    await expect.element(dialog.getByRole('heading')).toHaveTextContent('Move Oak.md to the Trash');
  },
);

test.each(['{Shift>}{F10}{/Shift}', '{ContextMenu}'])(
  '%s in Search files asks to trash the result even after another page was selected',
  async (key) => {
    await openTreeWindow(['Index.md', 'Pine.md']);
    await treeRow('Index.md').click();
    await eventually(selectedRowNames).toEqual(['Index.md']);
    await page.getByRole('button', { name: 'Search files', exact: true }).click();
    await eventually(focusedInTree).toBe('Search files');
    await userEvent.keyboard('pine');
    await expect.element(treeRow('Index.md')).not.toBeInTheDocument();
    await expect.element(treeRow('Pine.md')).toBeVisible();
    await userEvent.keyboard(key);
    await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
    const dialog = page.getByRole('alertdialog');
    await expect.element(dialog).toBeVisible();
    expect(dialog.getByRole('heading').element().textContent).toBe('Move Pine.md to the Trash');
  },
);
