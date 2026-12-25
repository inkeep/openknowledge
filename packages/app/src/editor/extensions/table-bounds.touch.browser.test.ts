import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { expectInsidePane, INITIATIVES, widenColumns } from './table-bounds.test-helper';
import { openTableEditor } from './table-editor.test-helper';

test('on a phone a table scrolls inside itself, with columns wide enough to read unless someone set them', async () => {
  await page.viewport(390, 844);
  const table = await openTableEditor(INITIATIVES, { width: 350, height: 760 });
  await expectInsidePane(table);
  expect(table.cell(1).getBoundingClientRect().width).toBeGreaterThanOrEqual(96);
  await widenColumns(table, 80);
  await expect.poll(() => table.cell(1).getBoundingClientRect().width).toBeLessThan(96);
  await widenColumns(table, 120);
  await expect
    .poll(() => table.wrapper.scrollWidth - table.wrapper.clientWidth)
    .toBeGreaterThan(100);
  table.wrapper.scrollLeft = 120;
  expect(table.wrapper.scrollLeft).toBe(120);
  await expectInsidePane(table);
});
