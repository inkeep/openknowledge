import type { Locator } from '@playwright/test';
import {
  dockSeam,
  expect,
  headerPaneButton,
  setHeaderPane,
  stubAgentCatalog,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const BOOT_TIMEOUT_MS = 30_000;

interface FocusLook {
  readonly focusVisible: boolean;
  readonly boxShadow: string;
}

async function readFocusLook(seam: Locator): Promise<FocusLook> {
  return await seam.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      focusVisible: element.matches(':focus-visible'),
      boxShadow: style.boxShadow,
    };
  });
}

test.describe('dock seams', () => {
  test('a seam shows a ring while it has keyboard focus', async ({ page, api }) => {
    const name = `dock-seam-focus-${test.info().workerIndex}`;
    await api.seedDocs([{ name, markdown: `# ${name}\n\nA document beside the Agents panel.\n` }]);
    await stubAgentCatalog(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${name}.md`);
    await waitForActiveProviderSynced(page);
    await expect(headerPaneButton(page, 'agents')).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
    await setHeaderPane(page, 'agents', true);

    const seam = dockSeam(page, 'agents');
    await seam.focus();
    await page.keyboard.press('Shift');
    await expect(seam).toBeFocused();

    const normal = await readFocusLook(seam);
    expect(normal.focusVisible).toBe(true);
    expect(normal.boxShadow).not.toBe('none');
  });
});
