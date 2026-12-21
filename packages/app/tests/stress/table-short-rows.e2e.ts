import type { Locator, Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const SHORT_ROWS_MARKDOWN = `# Team tasks

| Task | Owner | Status |
|------|-------|--------|
| Plan | Dima | First |
| Break |
| Build | Dima | Second |
| Review | Dima | Third |
| Total |
`;

const ROWS = '.ProseMirror .tableWrapper > table > tbody tr';

function cellWith(page: Page, text: string): Locator {
  return page.locator(ROWS).locator('th, td').getByText(text, { exact: true });
}

function tableText(page: Page): Promise<string[][]> {
  return page
    .locator(ROWS)
    .evaluateAll((rows) =>
      rows.map((row) => Array.from(row.children, (cell) => cell.textContent ?? '')),
    );
}

function selectedText(page: Page): Promise<string[]> {
  return page.locator('.ProseMirror .selectedCell').allTextContents();
}

async function openHandleMenu(page: Page, cellText: string, handle: string): Promise<void> {
  await cellWith(page, cellText).click();
  await page.getByRole('button', { name: handle, exact: true }).click();
  await expect(page.getByRole('menu')).toBeVisible();
}

test.beforeEach(async ({ page, api, workerServer }, testInfo) => {
  const name = `table-short-rows-${testInfo.testId}`;
  await api.seedDocs([{ name, markdown: SHORT_ROWS_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/${name}.md`);
  await waitForActiveProviderSynced(page, { timeout: 30_000 });
  await expect(page.locator(ROWS)).toHaveCount(6);
});

test('Shift+Down steps over a missing cell, and Cut changes only the selected cells', async ({
  page,
}) => {
  const firstRow = page.locator(ROWS).nth(1).locator('td');
  await firstRow.nth(1).dragTo(firstRow.nth(2));
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(() => selectedText(page)).toEqual(['Dima', 'First', 'Dima', 'Second']);

  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('ControlOrMeta+x');

  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Plan', '', ''],
      ['Break', '', ''],
      ['Build', '', ''],
      ['Review', '', ''],
      ['Total', '', ''],
    ]);
});

test('the row handle of a short row selects and deletes only that row', async ({ page }) => {
  await openHandleMenu(page, 'Total', 'Row options');
  expect(await selectedText(page)).toEqual(['Total']);
  await page.getByRole('menuitem', { name: 'Delete row' }).click();

  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Plan', 'Dima', 'First'],
      ['Break', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
    ]);
});

test('the column handle selects only its column when the last row is short', async ({ page }) => {
  await openHandleMenu(page, 'Third', 'Column options');

  expect(await selectedText(page)).toEqual(['Status', 'First', 'Second', 'Third']);
});

test('Shift+Right toward a missing cell keeps the selection', async ({ page }) => {
  await cellWith(page, 'Plan').dragTo(cellWith(page, 'Break'));
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ControlOrMeta+x');

  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['', 'Dima', 'First'],
      ['', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});

test('a Cut across a short row and a paste give back every value in its place', async ({
  page,
}) => {
  await page.evaluate(() => {
    document.addEventListener('cut', (event) => {
      document.body.dataset.cutText = event.clipboardData?.getData('text/plain');
      document.body.dataset.cutHtml = event.clipboardData?.getData('text/html');
    });
  });
  const firstOwner = page.locator(ROWS).nth(1).locator('td').nth(1);
  const lastStatus = page.locator(ROWS).nth(4).locator('td').nth(2);
  await firstOwner.dragTo(lastStatus);
  await page.keyboard.press('ControlOrMeta+x');

  await expect(lastStatus).toHaveText('');
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-cut-text', 'Dima\tFirst\n\t\nDima\tSecond\nDima\tThird');
  await expect(body).not.toHaveAttribute('data-cut-html', /Owner/);

  await firstOwner.dragTo(lastStatus);
  await page.keyboard.press('ControlOrMeta+v');

  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Plan', 'Dima', 'First'],
      ['Break', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});
