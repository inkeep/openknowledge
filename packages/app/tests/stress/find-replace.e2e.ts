import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  expect,
  matchIsWithinReadableScrollport,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

function readSource(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

test('Find steps to a match out of sight, replaces one and then all, and gives the page back for typing', async ({
  page,
  api,
}) => {
  const documentPath = `test-find-replace-${randomUUID().slice(0, 8)}`;
  const filler = Array.from({ length: 80 }, (_, index) => `Filler paragraph ${index}.`).join(
    '\n\n',
  );
  const pageWith = (first: string, last: string) =>
    `# Find Replace\n\n${first} one ${first} two.\n\n${filler}\n\n${last} three.\n`;
  await api.seedDocs([{ name: documentPath, markdown: pageWith('needle', 'needle') }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await expect(editor).toContainText('needle one');

  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  await expect(bar.getByRole('textbox', { name: 'Find', exact: true })).toBeFocused();
  await page.keyboard.insertText('needle');
  await expect(bar).toContainText('1 / 3');
  await page.keyboard.press('Shift+Enter');
  await expect(bar).toContainText('3 / 3');
  await expect
    .poll(() => matchIsWithinReadableScrollport(page, '.ok-find-match-active'))
    .toBe(true);

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H');
  await bar.getByRole('textbox', { name: 'Replace', exact: true }).fill('marker');
  await bar.getByRole('button', { name: 'Replace current match' }).click();
  await expect.poll(() => readSource(page)).toBe(pageWith('needle', 'marker'));
  await expect(bar).toContainText('1 / 2');
  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  await expect.poll(() => readSource(page)).toBe(pageWith('marker', 'marker'));

  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await expect(editor).toBeFocused();
  await page.keyboard.press('Shift+KeyZ');
  await expect.poll(() => readSource(page)).toContain('Z');
  expect((await readSource(page)).replace('Z', '')).toBe(pageWith('marker', 'marker'));
});
