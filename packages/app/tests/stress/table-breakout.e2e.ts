import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const MARKDOWN = `# Initiatives

Prose stays in its reading column.

| Initiative | Purpose | Owner | Status | Evidence | Next step |
| --- | --- | --- | --- | --- | --- |
| Alpha | Make project knowledge easy to find | Research team | Ready for review | Search results connect related documents | Review the onboarding guide |
| Beta | Keep collaborators aligned on decisions | Product team | In progress | Shared notes preserve the decision context | Gather feedback from the team |
`;

async function readBoxes(page: Page) {
  return page
    .locator('.tiptap-editor .ProseMirror > .tableWrapper')
    .first()
    .evaluate((wrapper) => {
      const pane = wrapper.closest('[data-testid="editor-scroll-container"]');
      const prose = wrapper.parentElement?.querySelector(':scope > p');
      if (!pane || !prose) throw new Error('the page has no pane or paragraph');
      const edges = (element: Element) => {
        const { left, right } = element.getBoundingClientRect();
        return { left: Math.round(left), right: Math.round(right) };
      };
      return {
        table: edges(wrapper),
        pane: edges(pane),
        prose: edges(prose),
        scrollsSideways:
          pane.scrollWidth > pane.clientWidth + 1 ||
          document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    });
}

test('a wide table fits its own pane in a window, beside a split and on paper', async ({
  page,
  api,
}) => {
  await page.setViewportSize({ width: 2200, height: 1000 });
  await api.seedDocs([{ name: 'initiatives', markdown: MARKDOWN }]);
  await page.goto('/#/initiatives.md');
  await waitForActiveProviderSynced(page);
  const expectInsidePane = () =>
    expect
      .poll(async () => {
        const { table, pane, prose, scrollsSideways } = await readBoxes(page);
        return {
          insidePane: table.left >= pane.left && table.right <= pane.right,
          widerThanText: table.left < prose.left && table.right > prose.right,
          scrollsSideways,
        };
      })
      .toEqual({ insidePane: true, widerThanText: true, scrollsSideways: false });
  await expectInsidePane();
  const alone = (await readBoxes(page)).pane;

  await page.getByTestId('editor-new-tab-button').click();
  await page.locator('[data-editor-tab-sortable]').first().click({ button: 'right' });
  await page.getByTestId('editor-tab-context-split-right').click();
  await expect(page.locator('[data-editor-pane-tabs]')).toHaveCount(2);
  await expect
    .poll(async () => {
      const { pane } = await readBoxes(page);
      return pane.right - pane.left;
    })
    .toBeLessThan((alone.right - alone.left) / 1.5);
  await expectInsidePane();

  await page.emulateMedia({ media: 'print' });
  const { table, prose } = await readBoxes(page);
  expect(table).toEqual(prose);
});
