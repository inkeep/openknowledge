import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  expect,
  focusEditor,
  placeCaretAtEndOfText,
  selectText,
  test,
  toggleMode,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

test('a typed link is saved to the file and opens its page in a new tab, and Cmd/Ctrl+K links words or searches', async ({
  page,
  api,
  workerServer,
}) => {
  const root = `parens-${randomUUID().slice(0, 8)}`;
  const link = '[Board](./Studio%20(Blue)/Board.md)';
  const opening = 'Links for the next meeting.';
  await api.seedDocs([
    { name: `${root}/Studio (Blue)/Board`, markdown: 'Board inside the blue studio\n' },
    { name: `${root}/Home`, markdown: `${opening}\n` },
  ]);
  await page.goto(`/#/${root}/Home.md`);
  await waitForActiveProviderSynced(page);

  await expect(page.locator(EDITOR)).toContainText(opening);
  await placeCaretAtEndOfText(page, opening);
  await page.keyboard.press('Enter');
  await page.keyboard.type(link);
  await expect(page.locator(`${EDITOR} span[data-link]`)).toHaveText('Board');
  await expect
    .poll(() => readFile(join(workerServer.contentDir, root, 'Home.md'), 'utf8'))
    .toBe(`${opening}\n\n${link}\n`);

  const palette = page.locator('[data-slot="command"]');
  const linkUrl = page.getByLabel('Link URL');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(palette).toBeVisible();
  await expect(linkUrl).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);

  await selectText(page, 'meeting');
  await focusEditor(page);
  await page.keyboard.press('ControlOrMeta+k');
  await expect(linkUrl).toBeFocused();
  await expect(palette).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(linkUrl).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(linkUrl).toBeHidden();
  await expect(page.locator(EDITOR)).toBeFocused();

  await toggleMode(page, 'source');
  const source = page.locator('.cm-content');
  await source.click();
  await expect(source).toBeFocused();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);

  const [destination] = await Promise.all([
    page.context().waitForEvent('page'),
    page
      .locator('.cm-content .cm-md-internal-link')
      .filter({ hasText: link })
      .click({ modifiers: ['ControlOrMeta'] }),
  ]);
  await waitForActiveProviderSynced(destination);
  await expect(
    destination.locator(`.cm-content, ${EDITOR}`).filter({ visible: true }),
  ).toContainText('Board inside the blue studio');
});
