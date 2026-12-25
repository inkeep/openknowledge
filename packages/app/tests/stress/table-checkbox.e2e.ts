import { randomUUID } from 'node:crypto';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

test('a comment across rows keeps its checkbox and stays attached through toggle and undo', async ({
  page,
  api,
}) => {
  const name = `commented-table-${randomUUID()}`;
  const markdown =
    '| Done | Item | Owner |\n| --- | --- | --- |\n| [ ] | Review release notes | Sam |\n| [ ] | Verify the build | Lee |\n| [X] | Publish | Alex |\n';
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const table = page.locator('.ProseMirror table');
  await expect(table.getByText('Verify the build')).toBeVisible();
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('No active editor');
    let from = -1;
    let to = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.text === 'Review release notes') from = pos;
      if (node.text === 'Lee') to = pos + node.nodeSize;
    });
    if (from < 0 || to <= from) throw new Error('Missing comment endpoints');
    editor.chain().focus().setTextSelection({ from, to }).run();
  });
  await page.getByTestId('comment-bubble-button').click();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .fill('Check both rows');
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).click();
  const cell = table
    .getByRole('row')
    .filter({ hasText: 'Verify the build' })
    .getByRole('cell')
    .first();
  const highlight = cell.locator('[data-comment-thread]').first();
  await expect(highlight).toHaveAttribute('data-comment-thread', /.+/);
  const id = await highlight.getAttribute('data-comment-thread');
  if (!id) throw new Error('Missing thread id');
  const box = cell.getByRole('checkbox');
  await expect(box).toBeVisible();
  await expect(cell).not.toHaveAccessibleName(/\[ \]/);
  await expect(box).not.toBeChecked();
  const source = () =>
    page.evaluate(() => window.__activeProvider?.document?.getText('source').toString());
  await box.click();
  await expect.poll(source).toBe(markdown.replace('[ ] | Verify', '[x] | Verify'));
  await expect(highlight).toHaveAttribute('data-comment-thread', id);
  await expect(highlight).toHaveText('[x]');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(source).toBe(markdown);
  await expect(highlight).toHaveAttribute('data-comment-thread', id);
  await expect(highlight).toHaveText('[ ]');
  await expect(box).not.toBeChecked();
  await box.click();
  await expect.poll(source).toBe(markdown.replace('[ ] | Verify', '[x] | Verify'));
  await page.waitForFunction(() => window.__activeProvider?.hasUnsyncedChanges === false);
  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect(box).toBeChecked();
  await expect(cell).not.toHaveAccessibleName(/\[x\]/);
  await expect(highlight).toHaveAttribute('data-comment-thread', id);
  await expect(highlight).toHaveText('[x]');
  await table.getByText('Verify the build').click();
  await expect(page.locator('#panel-comments')).toContainText('Check both rows');
});
