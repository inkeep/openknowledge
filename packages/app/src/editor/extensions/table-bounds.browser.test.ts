import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { expectInsidePane, INITIATIVES, proseBox, widenColumns } from './table-bounds.test-helper';
import { openTableEditor, twoFrames } from './table-editor.test-helper';

test('a wide table uses the room beside the text and never leaves its page, at any page width', async () => {
  await page.viewport(2000, 800);
  const table = await openTableEditor(INITIATIVES, { width: 1800, height: 700 });
  await expectInsidePane(table);
  expect(table.wrapper.getBoundingClientRect().left).toBeLessThan(proseBox(table).left - 100);
  expect(table.wrapper.getBoundingClientRect().right).toBeGreaterThan(proseBox(table).right + 100);

  expect(table.cell(1, 4).offsetWidth, 'a column is as wide as its text').toBeGreaterThan(
    table.cell(1).offsetWidth * 1.5,
  );

  const tiny = table.pane.querySelectorAll('.ProseMirror > .tableWrapper')[1];
  expect(tiny?.getBoundingClientRect().left).toBeCloseTo(proseBox(table).left, 0);
  expect(tiny?.getBoundingClientRect().width).toBeLessThan(250);
  const quote = table.pane.querySelector('blockquote');
  const nested = quote?.querySelector('.tableWrapper')?.getBoundingClientRect();
  expect(nested?.left).toBeGreaterThanOrEqual(quote?.getBoundingClientRect().left ?? Infinity);
  expect(nested?.right).toBeLessThanOrEqual(quote?.getBoundingClientRect().right ?? 0);

  table.pane.style.width = '560px';
  await expectInsidePane(table);
  expect(table.wrapper.getBoundingClientRect().left).toBeGreaterThanOrEqual(proseBox(table).left);
  expect(table.wrapper.getBoundingClientRect().right).toBeLessThanOrEqual(proseBox(table).right);

  const addColumn = page.getByRole('button', { name: 'Add column', exact: true }).first();
  await addColumn.click();
  expect(table.rows()[0]?.cells).toHaveLength(7);
  await expectInsidePane(table);

  table.pane.style.width = '1000px';
  await widenColumns(table, 320);
  await expectInsidePane(table);
  expect(table.wrapper.scrollWidth - table.wrapper.clientWidth).toBeGreaterThan(100);
  table.wrapper.scrollLeft = table.wrapper.scrollWidth;
  await addColumn.click();
  expect(table.rows()[0]?.cells).toHaveLength(8);
  await expectInsidePane(table);
});

test('many columns and a long address scroll inside the table, not the page', async () => {
  await page.viewport(1000, 700);
  const row = (cell: (index: number) => string) =>
    `| ${Array.from({ length: 20 }, (_, index) => cell(index)).join(' | ')} |`;
  const table = await openTableEditor(
    [
      '# Numbers',
      '',
      'Prose stays in its reading column.',
      '',
      row((index) => `N${index}`),
      row(() => '---'),
      row((index) =>
        index === 1 ? `https://example.com/${'long-path-'.repeat(40)}` : String(index * 123),
      ),
    ].join('\n'),
    { width: 900, height: 600 },
  );
  await expectInsidePane(table);
  expect(table.wrapper.scrollWidth - table.wrapper.clientWidth).toBeGreaterThan(100);
});

test('a wide table stays inside its page when the page reads right to left', async () => {
  document.documentElement.dir = 'rtl';
  onTestFinished(() => document.documentElement.removeAttribute('dir'));
  await page.viewport(1400, 700);
  const table = await openTableEditor(INITIATIVES, { width: 1300, height: 600 });
  await expectInsidePane(table);
  await widenColumns(table, 320);
  table.wrapper.scrollLeft = -120;
  await twoFrames();
  expect(table.wrapper.scrollLeft).toBe(-120);
  await expectInsidePane(table);
});
