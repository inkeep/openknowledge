import { expect, test, toggleMode } from './_helpers';

for (const [mode, key] of [
  ['visual', 'PageDown'],
  ['Markdown', 'Space'],
] as const) {
  test(`opening a page by address in ${mode} mode lets me read on with ${key}`, async ({
    page,
    api,
  }) => {
    const path = `journal-${mode}.md`;
    const markdown = Array.from({ length: 100 }, (_, i) => `Journal entry ${i}`).join('\n\n');
    await api.seedDocs([{ name: path, markdown }]);
    await page.goto(`/#/${path}`);
    if (mode === 'Markdown') {
      await toggleMode(page, 'source');
      await page.reload();
    }
    const editor = page.locator(
      mode === 'Markdown'
        ? '.source-editor .cm-content'
        : '.ProseMirror[aria-label="Page content"]',
    );
    await expect(editor).toBeVisible();
    await expect(editor).toContainText('Journal entry 0');
    const reader = page.getByRole('region', { name: path, exact: true });
    await expect(reader).toBeVisible();
    await page.keyboard.press(key);
    await expect.poll(() => reader.evaluate((pane) => pane.scrollTop)).toBeGreaterThan(0);
  });
}
