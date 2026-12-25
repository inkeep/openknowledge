import type { Page } from '@playwright/test';
import { expect, selectText, test, waitForActiveProviderSynced } from './_helpers';

const PASSAGE = 'toast the pepitas';
const SEED = `Warm the bowl, then ${PASSAGE} until they pop.\n\nServe with the dressing on the side.`;
const COMMENT = 'Toast or roast? Say which.';
const REPLY = 'Dry heat, no oil.';

async function openPage(page: Page, documentPath: string, text: string) {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toContainText(text);
}

test('a comment on a passage is there after a reload and opens from its highlight, its margin marker, Find and Cmd+K', async ({
  page,
  api,
}) => {
  const run = crypto.randomUUID().slice(0, 8);
  const documentPath = `comment-journey-${run}`;
  const elsewhere = `comment-elsewhere-${run}`;
  await api.seedDocs([
    { name: documentPath, markdown: SEED },
    { name: elsewhere, markdown: 'Somewhere else entirely.' },
  ]);
  const editor = page.locator('.tiptap-editor .ProseMirror').first();
  const anyThread = page.locator('[data-comment-thread-card]');
  const thread = page.locator('#panel-comments [data-comment-thread-card]');
  const openMarker = page.getByRole('button', { name: 'Open comment', exact: true });
  const closeMarker = page.getByRole('button', { name: 'Close comment', exact: true });
  const panelToggle = page.locator('[data-doc-panel-toggle]');

  async function closePanel() {
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
    await panelToggle.click();
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
  }

  await test.step('comment on a passage and reload', async () => {
    await openPage(page, documentPath, 'Warm the bowl');
    await selectText(page, PASSAGE);
    await page.getByTestId('comment-bubble-button').click();
    await page
      .getByRole('textbox', { name: /add a comment/i })
      .last()
      .fill(COMMENT);
    await page.getByRole('button', { name: 'Add Comment (Enter)' }).click();
    await expect(thread).toContainText(COMMENT);
    await expect(page.locator('[data-outbox-card]')).toHaveCount(0);
    await page.waitForFunction(() => window.__activeProvider?.hasUnsyncedChanges === false);
    await page.reload();
    await waitForActiveProviderSynced(page);
    await expect(openMarker).toBeVisible();
    await expect(anyThread).toHaveCount(0);
  });

  await test.step('its highlight opens it in the panel, once', async () => {
    await editor.locator('[data-comment-thread]', { hasText: PASSAGE }).click();
    await expect(thread).toContainText(COMMENT);
    await expect(anyThread).toHaveCount(1);
    await expect(closeMarker).toBeVisible();
  });

  await test.step('a reply is posted once, in its thread', async () => {
    await thread.getByRole('textbox', { name: 'Reply', exact: true }).fill(REPLY);
    await thread.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(thread.getByRole('listitem').last()).toContainText(REPLY);
    await expect(page.locator('[data-outbox-card]')).toHaveCount(0);
    await expect(thread.getByText(REPLY, { exact: true })).toHaveCount(1);
    await expect(anyThread).toHaveCount(1);
  });

  await test.step('a click on other text closes it and leaves it listed', async () => {
    await editor.getByText('Serve with the dressing').click();
    await expect(openMarker).toBeVisible();
    await expect(closeMarker).toHaveCount(0);
    await expect(thread).toContainText(COMMENT);
  });

  await test.step('its margin marker opens the closed panel on it, and closes it again', async () => {
    await closePanel();
    await openMarker.click();
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(thread).toBeInViewport();
    await expect(anyThread).toHaveCount(1);
    await closeMarker.click();
    await expect(openMarker).toBeVisible();
    await expect(thread).toContainText(COMMENT);
  });

  await test.step('it is still open after leaving the page and coming back', async () => {
    await openMarker.click();
    await expect(closeMarker).toBeVisible();
    await openPage(page, elsewhere, 'Somewhere else entirely');
    await openPage(page, documentPath, 'Warm the bowl');
    await expect(closeMarker).toBeVisible();
    await closeMarker.click();
    await expect(openMarker).toBeVisible();
  });

  await test.step('Find opens the closed panel on it', async () => {
    await closePanel();
    await page.keyboard.press('ControlOrMeta+f');
    const bar = page.getByTestId('find-replace-bar');
    const findInput = bar.getByRole('textbox', { name: 'Find' });
    await expect(findInput).toBeFocused();
    await findInput.fill('toast');
    await expect(bar.getByRole('status')).toHaveText('1 / 2');
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(bar.getByRole('status')).toHaveText('2 / 2 in a comment');
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(thread).toBeInViewport();
    await expect(findInput).toBeFocused();
  });

  await test.step('Cmd+K finds it from another page', async () => {
    await openPage(page, elsewhere, 'Somewhere else entirely');
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
    await palette.getByRole('combobox').pressSequentially('comment:roast');
    await expect(palette.getByRole('option', { selected: true })).toContainText(COMMENT);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`#/${documentPath}\\.md`));
    await expect(thread).toBeInViewport();
  });
});
