import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import {
  acpCatalogBody,
  blockMarker,
  expect,
  generateTallDoc,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const PANE = '[data-testid="editor-scroll-container"]';
const COMPOSER = '[data-testid="ask-ai-composer-card"]';

async function expectClearOfPaneEdges(page: Page, surface: Locator): Promise<void> {
  await expect(surface).toBeVisible();
  await expect
    .poll(async () => {
      const box = await surface.boundingBox();
      const pane = await page.locator(PANE).filter({ visible: true }).boundingBox();
      const composer = await page.locator(COMPOSER).boundingBox();
      if (!box || !pane || !composer) return null;
      return {
        left: Math.max(0, Math.round(pane.x - box.x)),
        right: Math.max(0, Math.round(box.x + box.width - (pane.x + pane.width))),
        above: Math.max(0, Math.round(pane.y - box.y)),
        underTheComposer: Math.max(0, Math.round(box.y + box.height - composer.y)),
      };
    })
    .toEqual({ left: 0, right: 0, above: 0, underTheComposer: 0 });
}

async function scrollToJustAboveTheComposer(target: Locator): Promise<void> {
  await target.evaluate(
    (element, { paneSelector, composerSelector }) => {
      const pane = element.closest(paneSelector);
      const composer = document.querySelector(composerSelector);
      if (!pane || !composer) throw new Error('The editor pane or the composer is not on screen');
      pane.scrollTop +=
        element.getBoundingClientRect().bottom - (composer.getBoundingClientRect().top - 20);
    },
    { paneSelector: PANE, composerSelector: COMPOSER },
  );
}

test('beside the file sidebar and above the Ask AI composer, the formatting toolbar, the comment box and the slash menu stay inside a small editor pane', async ({
  page,
  api,
}) => {
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([]) }),
  );
  await page.setViewportSize({ width: 900, height: 640 });
  const name = `surfaces-in-pane-${randomUUID()}`;
  await api.seedDocs([{ name, markdown: generateTallDoc({ blockCount: 60 }).markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(COMPOSER)).toBeVisible();

  const first = page.locator(EDITOR).getByText(blockMarker(5));
  const last = page.locator(EDITOR).getByText(blockMarker(40));
  await first.click();
  await scrollToJustAboveTheComposer(last);
  await last.click({ modifiers: ['Shift'] });
  await expectClearOfPaneEdges(page, page.getByTestId('bubble-menu-bar'));

  await page.getByTestId('comment-bubble-button').click();
  await expectClearOfPaneEdges(page, page.getByTestId('comment-composer'));
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('comment-composer')).toBeHidden();

  await last.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' /');
  await expectClearOfPaneEdges(page, page.locator('[data-suggestion-popup="slash-command"]'));
});
