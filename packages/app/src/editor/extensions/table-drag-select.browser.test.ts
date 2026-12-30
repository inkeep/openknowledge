import { CellSelection } from '@tiptap/pm/tables';
import { assert, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { fillContrast, rgba } from '../../../tests/foundation/theme-contrast.test-helper';
import {
  centerOf,
  dragUntilSelected,
  holdUntilSelected,
  openTableEditor,
  scrollRowBelowPaneTop,
  type TableEditor,
  twoFrames,
} from './table-editor.test-helper';

const PANE = { width: 900, height: 480 };
const ABOVE_PANE = 2;
const BELOW_PANE = 610;
const FAR_RIGHT = 1270;
const FAR_LEFT = 2;

const LONG_TABLE = `# Metrics

| Metric | Count | Revenue | Growth |
| --- | --- | --- | --- |
${Array.from({ length: 25 }, (_, i) => `| Row ${i + 1} | ${100 + i} | ${1250 + i} | ${40 + i}% |`).join('\n')}

${Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} below the table.`).join('\n\n')}
`;

const WIDE_TABLE = `# Weeks

| ${Array.from({ length: 16 }, (_, i) => `Week ${i + 1}`).join(' | ')} |
|${' --- |'.repeat(16)}
${Array.from({ length: 30 }, (_, row) => `| ${Array.from({ length: 16 }, (_, column) => `R${row + 1} C${column + 1}`).join(' | ')} |`).join('\n')}
`;

const texts = (cells: HTMLTableCellElement[]) => cells.map((cell) => cell.textContent);

function shows({ pane, wrapper, cell }: TableEditor, target: Element): boolean {
  const { left, right } = wrapper.getBoundingClientRect();
  const { bottom } = pane.getBoundingClientRect();
  const top = cell(0).getBoundingClientRect().bottom;
  const box = target.getBoundingClientRect();
  return (
    box.bottom > Math.max(top, 0) + 1 && box.top < bottom && box.right > left && box.left < right
  );
}

beforeEach(async () => {
  await page.viewport(1280, 620);
  onTestFinished(async () => {
    await commands.mouse(['up']);
  });
});

test('a drag below the page selects down to the last row and stops it above the Ask AI card', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  table.pane.style.setProperty('--ask-composer-height', '120px');
  const start = centerOf(table.cell(1));
  const last = table.cell(25);
  const bottom = table.pane.getBoundingClientRect().bottom;
  expect(shows(table, last)).toBe(false);

  await commands.mouse([{ to: start }, 'down', { to: { x: 45, y: bottom - 1 }, steps: 3 }]);
  const inside = table.selected().length;
  await commands.mouse([{ to: { x: 45, y: bottom + 1 } }]);
  expect(inside).toBeGreaterThan(3);
  expect(table.selected().length).toBeGreaterThanOrEqual(inside);
  await commands.mouse(['up']);

  table.pane.scrollTop = 0;
  await twoFrames();
  const below = { x: start.x, y: BELOW_PANE };
  await commands.mouse([{ to: centerOf(table.cell(1)) }, 'down', { to: below }]);
  expect(table.pane.scrollTop, 'one fast move already scrolls').toBeGreaterThan(0);
  expect(table.selected().length).toBeGreaterThan(5);
  await holdUntilSelected(below, last);
  await commands.mouse(
    Array.from({ length: 4 }, (_, step) => ({ to: { x: start.x + (step % 2), y: BELOW_PANE } })),
  );
  await commands.mouse(['up']);
  expect(texts(table.selected())).toEqual(Array.from({ length: 25 }, (_, i) => `Row ${i + 1}`));
  expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottom - 120);
  expect(last.getBoundingClientRect().top).toBeGreaterThan(table.pane.getBoundingClientRect().top);
});

test.each([
  ['Undo and Redo of emptied cells in a long table', LONG_TABLE, 3, 0, 2],
  [
    'Undo of emptied cells, the last one empty before,',
    LONG_TABLE.replace('3 | 102', '3 |'),
    3,
    0,
    1,
  ],
  ['Undo and Redo of emptied cells in a wide table', WIDE_TABLE, 3, 1, 2],
])('%s shows the cells again', async (_, source, row, column, steps) => {
  const table = await openTableEditor(source, PANE);
  const cells = [table.cell(row, column), table.cell(row, column + 1)];
  const undoAndRedo: [string, string[]][] = [
    ['{ControlOrMeta>}z{/ControlOrMeta}', texts(cells)],
    ['{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}', ['', '']],
  ];
  await commands.mouse([{ to: centerOf(cells[0]) }, 'down', { to: centerOf(cells[1]) }, 'up']);
  await userEvent.keyboard('{Delete}');
  for (const [keys, after] of undoAndRedo.slice(0, steps)) {
    table.pane.scrollTop = table.pane.scrollHeight;
    table.wrapper.scrollLeft = table.wrapper.scrollWidth;
    await twoFrames();
    await userEvent.keyboard(keys);
    await twoFrames();
    const undone = table.cell(row, column + 1);
    expect(texts([table.cell(row, column), undone])).toEqual(after);
    expect(shows(table, undone)).toBe(true);
  }
});

test('in a contrast theme every selected cell has a frame and its words stay uncovered', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  const [first, second] = [table.cell(1), table.cell(2)];
  table.editor.view.dispatch(
    table.editor.state.tr.setSelection(
      CellSelection.create(
        table.editor.state.doc,
        table.editor.view.posAtDOM(first, 0) - 1,
        table.editor.view.posAtDOM(second, 0) - 1,
      ),
    ),
  );
  await emulateForcedColors('light');

  for (const cell of [first, second]) {
    const mark = getComputedStyle(cell, '::after');
    expect(mark.borderTopStyle).toBe('solid');
    expect(mark.opacity).toBe('1');
    expect(rgba(mark.backgroundColor)[3]).toBe(0);
    expect(
      fillContrast(
        rgba(mark.borderTopColor),
        rgba(getComputedStyle(document.body).backgroundColor),
      ),
    ).toBeGreaterThanOrEqual(3);
  }
});

test('a drag above the page selects up to the pinned header and shows each row it reaches', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  const offset = () =>
    table.wrapper.getBoundingClientRect().top -
    table.pane.getBoundingClientRect().top +
    table.pane.scrollTop;
  const style = document.createElement('style');
  style.textContent = `.ProseMirror h1 { padding-top: ${1.75 - (offset() % 1)}px !important; }`;
  document.head.append(style);
  onTestFinished(() => style.remove());
  await twoFrames();
  expect(offset() % 1, 'the table starts between two pixels').toBeCloseTo(0.75, 1);
  await scrollRowBelowPaneTop(table, 16, 200);
  expect(shows(table, table.cell(1))).toBe(false);
  const start = centerOf(table.cell(16));
  const above = { x: start.x, y: ABOVE_PANE };
  await dragUntilSelected([start, above], table.cell(9));
  const end = table.selected()[0]?.getBoundingClientRect();
  expect(end?.bottom).toBeGreaterThan(table.cell(0).getBoundingClientRect().bottom + 1);
  await holdUntilSelected(above, table.cell(0));
  await commands.mouse(['up']);
  expect(shows(table, table.cell(1))).toBe(true);
  expect(texts(table.selected())).toEqual([
    'Metric',
    ...Array.from({ length: 16 }, (_, i) => `Row ${i + 1}`),
  ]);
});

test('a drag past either side of a wide table scrolls to its last and first column', async () => {
  const table = await openTableEditor(WIDE_TABLE, PANE);
  const row = Array.from({ length: 16 }, (_, i) => `R1 C${i + 1}`);
  const start = centerOf(table.cell(1));
  expect(shows(table, table.cell(1, 15))).toBe(false);
  await dragUntilSelected([start, { x: FAR_RIGHT, y: start.y }], table.cell(1, 15));
  await commands.mouse(['up']);
  expect(texts(table.selected())).toEqual(row);
  expect(shows(table, table.cell(1, 15))).toBe(true);

  const end = centerOf(table.cell(1, 15));
  await dragUntilSelected([end, { x: FAR_LEFT, y: end.y }], table.cell(1));
  await commands.mouse(['up']);
  expect(texts(table.selected())).toEqual(row);
  expect(table.cell(1, 1).getBoundingClientRect().left).toBeGreaterThanOrEqual(
    table.cell(1).getBoundingClientRect().right - 2,
  );
});

test('a drag down the pinned first column never selects the column scrolled behind it', async () => {
  const table = await openTableEditor(WIDE_TABLE, PANE);
  table.wrapper.scrollLeft = table.cell(1).getBoundingClientRect().width;
  const start = centerOf(table.cell(1));
  expect(Math.abs(centerOf(table.cell(1, 1)).x - start.x)).toBeLessThan(
    table.cell(1).getBoundingClientRect().width / 2,
  );
  const last = table.cell(30);
  let hidden = 0;
  await commands.mouse([{ to: start }, 'down', { to: { x: start.x, y: BELOW_PANE }, steps: 3 }]);
  for (let step = 0; step < 160 && !last.classList.contains('selectedCell'); step++) {
    await commands.mouse([{ to: { x: start.x, y: BELOW_PANE - (step % 2) } }]);
    hidden += table.selected().filter((cell) => cell.cellIndex > 0).length;
  }
  await commands.mouse(['up']);
  expect(table.selected()).toHaveLength(30);
  expect(hidden).toBe(0);
});

test('a drag scrolls down in a column that hangs outside the text column', async () => {
  await page.viewport(2000, 620);
  const table = await openTableEditor(WIDE_TABLE, { width: 1900, height: 480 });
  const start = centerOf(table.cell(1, 15));
  expect(start.x).toBeGreaterThan(table.editor.view.dom.getBoundingClientRect().right);
  await dragUntilSelected([start, { x: start.x, y: BELOW_PANE }], table.cell(30, 15));
  await commands.mouse(['up']);
  expect(table.selected()).toHaveLength(30);
  expect(shows(table, table.cell(30, 15))).toBe(true);
});

test('a drag gets past a row taller than the page', async () => {
  const table = await openTableEditor(
    [
      '| Version | Notes |',
      '| --- | --- |',
      '| One | Short |',
      `| Two | ${Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join('<br>')} |`,
      '| Three | Short |',
      '| Four | Short |',
    ].join('\n'),
    PANE,
  );
  expect(table.cell(2).getBoundingClientRect().height).toBeGreaterThan(PANE.height);
  const start = centerOf(table.cell(1));
  await dragUntilSelected([start, { x: start.x, y: BELOW_PANE }], table.cell(4));
  await commands.mouse(['up']);
  expect(texts(table.selected())).toEqual(['One', 'Two', 'Three', 'Four']);
  expect(shows(table, table.cell(4))).toBe(true);
});

test('a drag from the last column reaches a last row that is missing it, and Cut there keeps the header', async () => {
  const table = await openTableEditor(
    [
      '| Task | Owner | Status |',
      '| --- | --- | --- |',
      ...Array.from({ length: 20 }, (_, i) => `| Task ${i + 1} | Dima | Open |`),
      '| Total |',
    ].join('\n'),
    PANE,
  );
  const start = centerOf(table.cell(1, 2));
  await dragUntilSelected([start, { x: start.x, y: BELOW_PANE }], table.cell(21));
  await commands.mouse(['up']);
  expect(shows(table, table.cell(21))).toBe(true);
  table.editor.view.dom.dispatchEvent(
    new ClipboardEvent('cut', {
      clipboardData: new DataTransfer(),
      bubbles: true,
      cancelable: true,
    }),
  );
  await expect.poll(() => table.cell(21).textContent).toBe('');
  expect(texts([...(table.rows()[0]?.cells ?? [])])).toEqual(['Task', 'Owner', 'Status']);
});

test('a drag beside a wide table selects the pinned header at its height', async () => {
  const table = await openTableEditor(WIDE_TABLE, PANE);
  await scrollRowBelowPaneTop(table, 12, 200);
  await dragUntilSelected(
    [centerOf(table.cell(12)), { x: FAR_RIGHT, y: centerOf(table.cell(0)).y }],
    table.cell(0, 15),
  );
  await commands.mouse(['up']);
  expect(table.selected().filter((cell) => cell.nodeName === 'TH')).toHaveLength(16);
});

test('a drag past the left edge in a right-to-left page selects each column as it scrolls in', async () => {
  const table = await openTableEditor(WIDE_TABLE, PANE);
  document.documentElement.dir = 'rtl';
  onTestFinished(() => document.documentElement.removeAttribute('dir'));
  await twoFrames();
  const start = centerOf(table.cell(1));
  expect(centerOf(table.cell(1, 1)).x).toBeLessThan(start.x);
  const { left } = table.wrapper.getBoundingClientRect();
  expect(shows(table, table.cell(1, 10))).toBe(false);
  await dragUntilSelected([start, { x: left - 12, y: start.y }], table.cell(1, 10));
  await commands.mouse(['up']);
  expect(shows(table, table.cell(1, 10))).toBe(true);
  expect(texts(table.selected())).toEqual(Array.from({ length: 11 }, (_, i) => `R1 C${i + 1}`));
});

test('a drag beside the table selects a merged cell from its lower half', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  const position = (row: number) =>
    table.editor.state.doc.resolve(table.editor.view.posAtDOM(table.cell(row), 0)).before();
  table.editor.commands.setCellSelection({ anchorCell: position(4), headCell: position(5) });
  expect(table.editor.commands.mergeCells()).toBe(true);
  const merged = table.cell(4);
  expect(merged.rowSpan).toBe(2);
  await twoFrames();
  const start = centerOf(table.cell(3));
  const box = merged.getBoundingClientRect();
  await commands.mouse([
    { to: start },
    'down',
    { to: { x: box.left - 12, y: start.y } },
    { to: { x: box.left - 12, y: box.top + box.height * 0.75 } },
    'up',
  ]);
  expect(table.selected()).toEqual([table.cell(3), merged]);
});

test('a drag keeps the pressed cell as its start after the page scrolls under it', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  await scrollRowBelowPaneTop(table, 8, 200);
  await commands.mouse([{ to: centerOf(table.cell(8)) }, 'down']);
  table.pane.scrollTop = 0;
  await twoFrames();
  await commands.mouse([{ to: centerOf(table.cell(8, 3)), steps: 2 }, 'up']);
  expect(texts(table.selected())).toEqual(['Row 8', '107', '1257', '47%']);
  const { selection } = table.editor.state;
  assert(selection instanceof CellSelection);
  expect(selection.$anchorCell.nodeAfter?.textContent).toBe('Row 8');
});

test('a drag stops when the row it started in is deleted', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  await userEvent.click(table.cell(8));
  const pressed = table.cell(8);
  await commands.mouse([{ to: centerOf(pressed) }, 'down']);
  expect(table.editor.commands.deleteRow()).toBe(true);
  expect(pressed.isConnected).toBe(false);
  await commands.mouse([{ to: centerOf(table.cell(8, 3)), steps: 2 }, 'up']);
  expect(table.selected()).toEqual([]);
});

test('a Shift-click outside the table does not extend its cell selection', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  await commands.mouse([
    { to: centerOf(table.cell(3)) },
    'down',
    { to: centerOf(table.cell(5)) },
    'up',
  ]);
  expect(table.selected()).toHaveLength(3);
  const heading = table.pane.querySelector('h1');
  if (!heading) throw new Error('the page has a heading');
  await userEvent.keyboard('{Shift>}');
  await userEvent.click(heading);
  await userEvent.keyboard('{/Shift}');
  expect(texts(table.selected())).toEqual(['Row 3']);
});

test.for([
  { drag: 'sideways inside a low row', rowsAbove: 0, cells: 2 },
  { drag: 'down to a low row', rowsAbove: 3, cells: 8 },
])(
  'a drag $drag does not scroll while the Ask AI card is under the pointer',
  async ({ rowsAbove, cells }) => {
    const table = await openTableEditor(LONG_TABLE, PANE);
    table.pane.style.setProperty('--ask-composer-height', '120px');
    const paneBox = table.pane.getBoundingClientRect();
    const card = document.createElement('div');
    card.style.cssText = `position:fixed;left:${paneBox.left}px;width:${paneBox.width}px;top:${paneBox.bottom - 120}px;height:120px`;
    document.body.append(card);
    onTestFinished(() => card.remove());
    const lowRow = 10;
    table.pane.scrollTop += centerOf(table.cell(lowRow)).y - card.getBoundingClientRect().top;
    await twoFrames();
    const { scrollTop } = table.pane;
    const from = table.cell(lowRow - rowsAbove).getBoundingClientRect();
    const over = { x: centerOf(table.cell(lowRow, 1)).x, y: card.getBoundingClientRect().top + 8 };
    expect(document.elementFromPoint(over.x, over.y)).toBe(card);
    await commands.mouse([
      { to: { x: from.left + from.width / 2, y: from.top + 8 } },
      'down',
      { to: over, steps: 4 },
      { to: { x: over.x + 1, y: over.y } },
      'up',
    ]);
    expect(table.selected()).toHaveLength(cells);
    expect(table.pane.scrollTop).toBe(scrollTop);
  },
);

test('a drag beside the rows ignores the header of a table inside the first cell', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  const inFirstCell = table.editor.view.posAtDOM(table.cell(0), 0);
  table.editor.commands.setTextSelection(inFirstCell + 1);
  table.editor.commands.toggleHeaderRow();
  table.editor.commands.insertContentAt(inFirstCell, {
    type: 'table',
    content: [
      { type: 'tableRow', content: [{ type: 'tableHeader', content: [{ type: 'paragraph' }] }] },
    ],
  });
  expect(table.pane.querySelectorAll('td th')).toHaveLength(1);
  table.pane.scrollTop = 600;
  await twoFrames();
  const top = table.pane.getBoundingClientRect().top;
  const from = table.cell(20).getBoundingClientRect();
  const beside = from.left - 12;
  await commands.mouse([
    { to: centerOf(table.cell(20)) },
    'down',
    { to: { x: beside, y: from.top + 8 } },
    { to: { x: beside, y: top + 12 } },
    'up',
  ]);
  expect(table.selected().length).toBeGreaterThan(3);
  expect(table.selected()[0]?.getBoundingClientRect().bottom).toBeGreaterThan(top);
});

test('a drag let go over something that keeps the release to itself, as a chart does, stops following the pointer', async () => {
  const table = await openTableEditor(LONG_TABLE, PANE);
  const chart = document.createElement('div');
  chart.style.cssText = 'position:fixed;left:1000px;top:200px;width:100px;height:100px';
  chart.addEventListener('mouseup', (event) => event.stopPropagation());
  document.body.append(chart);
  onTestFinished(() => chart.remove());
  await commands.mouse([
    { to: centerOf(table.cell(1)) },
    'down',
    { to: centerOf(table.cell(2)) },
    { to: centerOf(chart) },
    'up',
  ]);
  const released = texts(table.selected());
  expect(released.length).toBeGreaterThan(1);
  await commands.mouse([{ to: centerOf(table.cell(1)), steps: 2 }]);
  expect(texts(table.selected())).toEqual(released);
});
