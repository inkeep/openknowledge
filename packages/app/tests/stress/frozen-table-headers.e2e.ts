import { centerOf, expect, settleFrames, test, waitForActiveProviderSynced } from './_helpers';

const LONG_TABLE = `# Metric tracker

| Metric | Count | Revenue | Growth |
| --- | --- | --- | --- |
${Array.from({ length: 25 }, (_, i) => `| Metric-${i + 1} | ${100 + i} | ${1250 + i} | ${40 + i}% |`).join('\n')}

## Notes

${Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} below the table.`).join('\n\n')}
`;

test('a pinned table header, the formatting menu and the Ask AI card keep clear of the cells in use', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'long-table', markdown: LONG_TABLE }]);
  await page.goto('/#/long-table.md');
  await waitForActiveProviderSynced(page);
  const pane = page.getByTestId('editor-scroll-container');
  const rows = pane.locator('.tableWrapper > table > tbody > tr');
  const header = rows.first().locator('th').first();
  const cell = (row: number) => rows.nth(row).locator('td').first();
  const boxOf = async (locator: typeof pane) => {
    const box = await locator.boundingBox();
    if (!box) throw new Error(`${locator} is not on the page`);
    return { ...box, bottom: box.y + box.height };
  };
  const scrollRowTo = async (row: number, belowPaneTop: number) => {
    const distance = (await boxOf(rows.nth(row))).y - (await boxOf(pane)).y - belowPaneTop;
    await pane.evaluate(
      (element, by) => element.scrollBy({ top: by, behavior: 'instant' }),
      distance,
    );
    await expectPinned();
  };
  const expectPinned = async () => {
    await expect
      .poll(async () => Math.abs((await boxOf(header)).y - (await boxOf(pane)).y))
      .toBeLessThan(2);
    await settleFrames(page);
  };
  await expect(cell(1)).toHaveText('Metric-1');

  const start = await centerOf(cell(1));
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('the page has no size');
  const belowPane = ((await boxOf(pane)).bottom + viewport.height) / 2;
  expect(belowPane).toBeGreaterThan((await boxOf(pane)).bottom + 4);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const card = page.getByTestId('ask-ai-composer-card');
  await expect(async () => {
    await page.mouse.move(start.x + 1, belowPane);
    await page.mouse.move(start.x, belowPane);
    expect((await boxOf(cell(25))).bottom).toBeLessThanOrEqual((await boxOf(card)).y);
  }).toPass({ intervals: [0], timeout: 15_000 });
  await page.mouse.up();
  await expect(pane.locator('.selectedCell')).toHaveCount(25);

  await scrollRowTo(12, 200);
  await cell(12)
    .locator('p')
    .dblclick({ position: { x: 6, y: 6 } });
  const menu = page.getByTestId('bubble-menu-bar');
  await expect(menu).toBeVisible();
  await expect(page.getByRole('button', { name: 'Row options', exact: true })).toBeVisible();
  const headerHeight = (await boxOf(header)).height;
  await scrollRowTo(12, headerHeight + 12);
  await expect
    .poll(async () => {
      const bar = await boxOf(menu);
      const pinned = await boxOf(header);
      return bar.y >= pinned.bottom - 0.5 || bar.bottom <= pinned.y + 0.5;
    })
    .toBe(true);
  await expect(menu).toBeVisible();
  await scrollRowTo(12, 0);
  await expect(menu).toBeHidden();

  await page.setViewportSize({ width: 900, height: viewport.height });
  await expectPinned();
  await page.setViewportSize(viewport);
  await expectPinned();
});
