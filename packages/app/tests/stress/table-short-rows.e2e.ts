import type { Locator, Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const SHORT_ROWS_MARKDOWN = `# Team tasks

| Task | Owner | Status |
|------|-------|--------|
| Prep | Ada |
| Draft |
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
  await expect(page.locator(ROWS)).toHaveCount(8);
});

test('Tab from the last cell of a short final row starts the next row', async ({ page }) => {
  await cellWith(page, 'Total').click();
  await page.keyboard.press('Tab');
  await page.keyboard.type('Next');

  await expect(page.locator(ROWS)).toHaveCount(9);
  await expect(page.locator(ROWS).last().locator('td')).toHaveText(['Next', '', '']);
  await expect(page.locator(ROWS).nth(7).locator('td')).toHaveText(['Total', '', '']);
});

test('deleting the first of two short rows keeps the header and the next row in place', async ({
  page,
}) => {
  await openHandleMenu(page, 'Prep', 'Row options');
  await page.getByRole('menuitem', { name: 'Delete row' }).click();

  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Draft', '', ''],
      ['Plan', 'Dima', 'First'],
      ['Break', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});

test('Shift+Down steps over a missing cell, and Cut changes only the selected cells', async ({
  page,
}) => {
  const plan = page.locator(ROWS).filter({ hasText: 'Plan' }).locator('td');
  await plan.nth(1).dragTo(plan.nth(2));
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(() => selectedText(page)).toEqual(['Dima', 'First', 'Dima', 'Second']);

  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('ControlOrMeta+x');

  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Prep', 'Ada', ''],
      ['Draft', '', ''],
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
      ['Prep', 'Ada', ''],
      ['Draft', '', ''],
      ['Plan', 'Dima', 'First'],
      ['Break', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
    ]);
});

test('the column handle selects only its column when the last row is short', async ({ page }) => {
  await openHandleMenu(page, 'Third', 'Column options');

  expect(await selectedText(page)).toEqual(['Status', 'First', 'Second', 'Third']);
  await page.getByRole('menuitem', { name: 'Delete column' }).click();
  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner'],
      ['Prep', 'Ada'],
      ['Draft', ''],
      ['Plan', 'Dima'],
      ['Break', ''],
      ['Build', 'Dima'],
      ['Review', 'Dima'],
      ['Total', ''],
    ]);
});

test('inserting a column shifts the values below a short row with their heading', async ({
  page,
}) => {
  await openHandleMenu(page, 'Third', 'Column options');
  await page.getByRole('menuitem', { name: 'Insert column left' }).click();
  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', '', 'Status'],
      ['Prep', 'Ada', '', ''],
      ['Draft', '', '', ''],
      ['Plan', 'Dima', '', 'First'],
      ['Break', '', '', ''],
      ['Build', 'Dima', '', 'Second'],
      ['Review', 'Dima', '', 'Third'],
      ['Total', '', '', ''],
    ]);
});

test('inserting below a short row adds one full row', async ({ page }) => {
  await openHandleMenu(page, 'Break', 'Row options');
  await page.getByRole('menuitem', { name: 'Insert row below' }).click();
  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Prep', 'Ada', ''],
      ['Draft', '', ''],
      ['Plan', 'Dima', 'First'],
      ['Break', '', ''],
      ['', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});

test('pasting across a short row preserves cells outside the selected columns', async ({
  page,
}) => {
  const build = page.locator(ROWS).filter({ hasText: 'Build' }).locator('td');
  await build.nth(1).dragTo(cellWith(page, 'Third'));
  await page.keyboard.press('ControlOrMeta+c');
  await cellWith(page, 'Plan').dragTo(build.nth(1));
  await page.keyboard.press('ControlOrMeta+v');
  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Prep', 'Ada', ''],
      ['Draft', '', ''],
      ['Dima', 'Second', 'First'],
      ['Dima', 'Third', ''],
      ['Dima', 'Second', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});

test('Shift+Right toward a missing cell keeps the selection', async ({ page }) => {
  await cellWith(page, 'Plan').dragTo(cellWith(page, 'Break'));
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ControlOrMeta+x');

  await expect
    .poll(() => tableText(page))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Prep', 'Ada', ''],
      ['Draft', '', ''],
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
  const firstOwner = page.locator(ROWS).filter({ hasText: 'Plan' }).locator('td').nth(1);
  const lastStatus = page.locator(ROWS).filter({ hasText: 'Review' }).locator('td').nth(2);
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
      ['Prep', 'Ada', ''],
      ['Draft', '', ''],
      ['Plan', 'Dima', 'First'],
      ['Break', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});
