import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { answerExampleSite, expect, test, waitForActiveProviderSynced } from './_helpers';

async function reachWithKeyboard(page: Page, from: Locator, target: Locator, key: string) {
  await from.focus();
  await expect(async () => {
    await page.keyboard.press(key);
    await expect(target).toBeFocused({ timeout: 250 });
  }).toPass({ timeout: 15_000 });
}

test('the toolbar of an embed shows while its link has keyboard focus', async ({ page, api }) => {
  const documentPath = `embed-toolbar-focus-${randomUUID().slice(0, 8)}`;
  await answerExampleSite(page);
  await api.seedDocs([
    { name: documentPath, markdown: '# Embed\n\n<Embed src="https://example.com/embedded" />\n' },
  ]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const open = page.getByRole('link', { name: 'Open embedded URL in a new tab or window' });
  const toolbar = page.locator('.jsx-component-chrome').filter({ has: open });
  await expect(open).toBeAttached();
  await page.mouse.move(0, 0);
  await expect(toolbar).toHaveCSS('opacity', '0');

  await reachWithKeyboard(
    page,
    page.locator('#doc-panel').getByRole('tab').first(),
    open,
    'Shift+Tab',
  );

  await expect(toolbar).toHaveCSS('opacity', '1');
});
