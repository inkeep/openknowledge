import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openPaneWindow } from './pane-window.test-helper';

const filler = 'A day by the river.\n\n'.repeat(60);

test('switching tabs from a heading still returns to writing on the other page', async () => {
  await openPaneWindow({
    documents: ['draft.md', 'birds.md'],
    documentText: (path) =>
      path === 'draft.md' ? '# Draft' : `[Next](#migration)\n\n${filler}## Migration\n`,
  });
  await page.getByRole('treeitem', { name: 'draft.md', exact: true }).dblClick();
  await page.getByRole('heading', { name: 'Draft' }).click();
  await userEvent.keyboard('{End} one');
  await page.getByRole('treeitem', { name: 'birds.md', exact: true }).dblClick();
  await page.getByRole('link', { name: 'Next' }).click();
  await expect.element(page.getByRole('heading', { name: 'Migration' })).toBeInViewport();
  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.element(page.getByRole('heading', { name: 'Draft one' })).toBeVisible();
  await expect.poll(() => document.activeElement?.getAttribute('aria-label')).toBe('Page content');
  await userEvent.keyboard(' more');
  await expect.element(page.getByRole('heading', { name: 'Draft one more' })).toBeVisible();
});
