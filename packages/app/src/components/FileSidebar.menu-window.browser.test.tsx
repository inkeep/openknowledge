import { beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openPaneWindow } from './pane-window.test-helper';

beforeEach(() => localStorage.clear());

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const nameField = page.getByRole('navigation', { name: 'File sidebar' }).getByRole('textbox');

async function nameItem(name: string) {
  await nameField.fill(name);
  await userEvent.keyboard('{Enter}');
}

test('the File and View menus act on the open page, its folder and the whole list', async () => {
  const { files, sendMenuAction } = await openPaneWindow({
    documents: ['home.md', 'notes/plan.md', 'archive/old.md'],
    documentText: (path) => `Text of ${path}`,
  });
  const paths = () => files.listed().map(({ path }) => path);
  const text = page.getByRole('textbox', { name: 'Page content' });

  sendMenuAction('expand-all-tree');
  await expect.element(row('plan.md')).toBeVisible();
  await expect.element(row('old.md')).toBeVisible();
  sendMenuAction('collapse-all-tree');
  await expect.element(row('plan.md')).not.toBeInTheDocument();
  await expect.element(row('old.md')).not.toBeInTheDocument();

  await row('notes').click();
  await row('plan.md').click();
  await expect.element(text).toHaveTextContent('Text of notes/plan.md');
  sendMenuAction('rename');
  await nameItem('ship');
  await expect.poll(paths).toContain('notes/ship.md');
  expect(paths()).not.toContain('notes/plan.md');
  await expect.element(row('ship.md')).toBeVisible();

  sendMenuAction('duplicate');
  await expect.poll(paths).toContain('notes/ship copy.md');

  await row('ship.md').click();
  await expect.element(text).toHaveTextContent('Text of notes/plan.md');
  sendMenuAction('new-folder');
  await nameItem('drafts');
  await expect.poll(paths).toContain('notes/drafts');
  await expect.poll(() => window.location.hash).toBe('#/notes/drafts/');

  await row('ship.md').click();
  await expect.element(text).toHaveTextContent('Text of notes/plan.md');
  sendMenuAction('new-doc');
  await nameItem('next');
  await expect.poll(paths).toContain('notes/next.md');

  const filesToggle = page.getByRole('button', { name: /^(Hide|Show) Files \(/ });
  sendMenuAction('toggle-sidebar');
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  sendMenuAction('toggle-sidebar');
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');

  await row('ship.md').click();
  await expect.element(text).toHaveTextContent('Text of notes/plan.md');
  sendMenuAction('move-to-trash');
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: /^(Move to Trash|Delete)$/ })
    .click();
  await expect.poll(paths).not.toContain('notes/ship.md');
  expect(paths()).toContain('notes/ship copy.md');
});
