import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { textPosition } from '../editor-rig.test-helper';
import { topmostVisiblePos, wysiwygTargetMetrics } from '../mode-switch-landing';
import { appendToParagraph, applyRemoteChange } from '../pattern-d-provider.test-helper';
import {
  centerOf,
  headerOffset,
  openTableEditor,
  scrollRowBelowPaneTop,
  type TableEditor,
  twoFrames,
} from './table-editor.test-helper';

const viewTimelines = vi.hoisted(() => {
  const state = { rejected: false, rejections: 0 };
  const Native = globalThis.ViewTimeline;
  globalThis.ViewTimeline = class ViewTimeline extends Native {
    constructor(options?: ViewTimelineOptions) {
      if (state.rejected) {
        state.rejections++;
        throw new TypeError('ViewTimeline is not supported');
      }
      super(options);
    }
  };
  return state;
});

const PANE = { width: 900, height: 480 };
const prose = (name: string, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `${name} ${i + 1}, long enough to wrap when narrow.`,
  ).join('\n\n');
const tableOf = (name: string, rows: number, columns = 3) =>
  [
    `| ${Array.from({ length: columns }, (_, i) => `${name} ${i + 1}`).join(' | ')} |`,
    `|${' --- |'.repeat(columns)}`,
    ...Array.from(
      { length: rows },
      (_, row) =>
        `| ${Array.from({ length: columns }, (_, i) => `R${row + 1} C${i + 1}`).join(' | ')} |`,
    ),
  ].join('\n');
const pageOf = (table: string) => `${prose('Before', 40)}\n\n${table}\n\n${prose('After', 40)}`;
const LONG_PAGE = pageOf(tableOf('Head', 40));
const ACCORDION_PAGE = `<Accordion title="Metrics" defaultOpen>\n\n${tableOf('Head', 25)}\n\n</Accordion>\n\n${prose('After', 40)}`;

beforeEach(() => page.viewport(1000, 620));

async function scrollIntoTable(table: TableEditor, distance: number) {
  const missing = () =>
    table.wrapper.getBoundingClientRect().top - table.pane.getBoundingClientRect().top + distance;
  await expect
    .poll(async () => {
      table.pane.scrollTop += missing();
      await twoFrames();
      return Math.abs(missing());
    })
    .toBeLessThan(1);
}

const expectPinned = (table: TableEditor) =>
  expect.poll(() => Math.abs(headerOffset(table))).toBeLessThan(2);

async function expectFollowsScroll(table: TableEditor) {
  await expectPinned(table);
  for (let step = 1; step <= 2; step++) {
    table.pane.scrollTop += 40;
    await twoFrames();
    expect(Math.abs(headerOffset(table)), 'the header keeps up with the scroll').toBeLessThan(2);
  }
}

const timelineOf = (table: TableEditor) =>
  table.cell(0).getAnimations()[0]?.timeline?.constructor.name;

test('the header of a long table waits for its rows to reach the top, stays there while they scroll, and leaves with the last one', async () => {
  const table = await openTableEditor(pageOf(tableOf('Head', 90, 14)), PANE);
  expect(table.cell(0).checkVisibility({ contentVisibilityAuto: true }), 'not drawn yet').toBe(
    false,
  );
  await scrollIntoTable(table, -100);
  expect(Math.abs(headerOffset(table) - 100)).toBeLessThan(2);
  expect(getComputedStyle(table.cell(0), '::before').opacity).toBe('0');
  for (const distance of [2, 260, 2_600]) {
    await scrollIntoTable(table, distance);
    await expectFollowsScroll(table);
  }
  expect(timelineOf(table), 'the header moves with the scroll, not after it').toBe('ViewTimeline');

  table.wrapper.scrollLeft = 300;
  await twoFrames();
  await expectPinned(table);
  const { left } = table.wrapper.getBoundingClientRect();
  for (const row of [0, 80]) {
    expect(Math.abs(table.cell(row).getBoundingClientRect().left - left)).toBeLessThan(2);
    expect(table.cell(row, 1).getBoundingClientRect().left).toBeLessThan(left);
  }
  const corner = centerOf(table.cell(0));
  expect(table.cell(0).contains(document.elementFromPoint(corner.x, corner.y))).toBe(true);

  await scrollIntoTable(table, table.wrapper.getBoundingClientRect().height - 10);
  const end = table.cell(-1).getBoundingClientRect().bottom;
  expect(end).toBeLessThan(table.pane.getBoundingClientRect().top + 11);
  expect(Math.abs(table.cell(0).getBoundingClientRect().bottom - end)).toBeLessThan(2);
});

test('the row right under a pinned header is the one being read, and landing on it keeps it there', async () => {
  const table = await openTableEditor(LONG_PAGE, PANE);
  const { view } = table.editor;
  await scrollIntoTable(table, 260);
  await expectPinned(table);
  const gap = () =>
    table.cell(20).getBoundingClientRect().top - table.cell(0).getBoundingClientRect().bottom;
  await expect
    .poll(async () => {
      table.pane.scrollTop += gap();
      await twoFrames();
      return Math.abs(gap());
    })
    .toBeLessThan(1);

  const reading = topmostVisiblePos(view, table.pane) ?? -1;
  expect(table.cell(20).contains(view.domAtPos(reading).node)).toBe(true);
  const landsAt = wysiwygTargetMetrics(view, table.pane, reading)?.top ?? 0;
  expect(Math.abs(landsAt - table.pane.scrollTop)).toBeLessThan(2);
});

const pointerReleased = (table: TableEditor) =>
  expect.poll(() => table.pane.style.scrollPaddingBottom).toBe('');

const caretOf = ({ editor: { view } }: TableEditor) => view.coordsAtPos(view.state.selection.head);

function placeCaret({ editor }: TableEditor, before: string, offset = 0): void {
  editor.commands.setTextSelection(textPosition(editor, before) + offset);
  editor.view.focus();
}

function selectionBox(): DOMRect {
  const range = document.getSelection()?.getRangeAt(0);
  if (!range) throw new Error('Nothing is selected');
  return range.getBoundingClientRect();
}

async function expectInView(
  table: TableEditor,
  box: () => Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
) {
  await expectPinned(table);
  const { left, right, top, bottom } = box();
  const corner = table.cell(0).getBoundingClientRect();
  expect.soft(top).toBeGreaterThanOrEqual(corner.bottom);
  expect.soft(bottom).toBeLessThanOrEqual(table.pane.getBoundingClientRect().bottom);
  expect.soft(left).toBeGreaterThanOrEqual(corner.right);
  expect(right).toBeLessThanOrEqual(table.wrapper.getBoundingClientRect().right);
}

test('Arrow Up and Shift+Tab reveal the text behind a pinned heading and first column', async () => {
  const table = await openTableEditor(tableOf('Head', 40, 14), PANE);
  await scrollRowBelowPaneTop(table, 20, table.cell(0).offsetHeight - table.cell(20).offsetHeight);
  table.wrapper.scrollLeft = table.cell(20).offsetWidth;
  await userEvent.click(table.cell(21, 2));
  await pointerReleased(table);
  await userEvent.keyboard('{ArrowUp}');
  await expectInView(table, () => caretOf(table));
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');

  expect(table.editor.state.selection.$head.parent.textContent).toBe('R20 C2');
  await expectInView(table, selectionBox);
});

test('clicking and typing in the pinned column holds the table still until Tab reveals the next cell', async () => {
  const table = await openTableEditor(tableOf('Head', 5, 14), PANE);
  table.wrapper.scrollLeft = 120;
  await commands.mouse([{ to: centerOf(table.cell(2)) }, 'down', 'up']);
  expect.soft(table.wrapper.scrollLeft).toBe(120);
  await pointerReleased(table);
  await userEvent.keyboard('abc');
  expect(table.cell(2).textContent).toContain('abc');
  expect(table.wrapper.scrollLeft).toBe(120);
  await userEvent.keyboard('{Tab}');
  expect(selectionBox().left).toBeGreaterThanOrEqual(table.cell(2).getBoundingClientRect().right);
});

test('in a right-to-left page a wide table moves only for a cell that is out of view', async () => {
  document.documentElement.dir = 'rtl';
  onTestFinished(() => document.documentElement.removeAttribute('dir'));
  const table = await openTableEditor(tableOf('Head', 5, 14), PANE);
  const { editor, wrapper } = table;
  const { left, right } = wrapper.getBoundingClientRect();
  const firstColumn = () => table.cell(2).getBoundingClientRect().right;
  expect(Math.abs(firstColumn() - right), 'the first column is at the right end').toBeLessThan(2);
  expect(table.cell(2, 13).getBoundingClientRect().right).toBeLessThan(left);

  await userEvent.click(table.cell(2, 2));
  await pointerReleased(table);
  await userEvent.keyboard('x');
  expect(table.cell(2, 2).textContent).toContain('x');
  expect.soft(wrapper.scrollLeft, 'after typing').toBe(0);
  const { head } = editor.state.selection;
  await userEvent.keyboard('{ArrowLeft}');
  await expect.poll(() => editor.state.selection.head).not.toBe(head);
  expect.soft(wrapper.scrollLeft, 'after an arrow key').toBe(0);
  expect.soft(Math.abs(firstColumn() - right)).toBeLessThan(2);

  for (let column = 3; column < 14; column++) {
    await userEvent.keyboard('{Tab}');
    expect(editor.state.selection.$head.parent.textContent).toBe(`R2 C${column + 1}`);
    expect.soft(selectionBox().left, `column ${column + 1}`).toBeGreaterThanOrEqual(left);
    expect.soft(selectionBox().right, `column ${column + 1}`).toBeLessThanOrEqual(right);
  }
  const { scrollLeft } = wrapper;
  expect(scrollLeft).toBeLessThan(0);
  await userEvent.keyboard('y');
  expect(table.cell(2, 13).textContent).toBe('y');
  expect(wrapper.scrollLeft).toBe(scrollLeft);
});

test('Find reveals a match behind the first column while focus is outside the editor', async () => {
  const table = await openTableEditor(tableOf('Head', 5, 14), PANE);
  table.wrapper.scrollLeft = table.cell(1).offsetWidth;
  table.editor.commands.setFindQuery('R2 C2');
  table.editor.commands.selectNextFindMatch();
  const match = table.pane.querySelector('.ok-find-match-active');
  expect(match?.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    table.cell(2).getBoundingClientRect().right,
  );
});

async function openWidenedColumn() {
  const table = await openTableEditor(
    '| Name | Notes | Owner |\n| - | - | - |\n| Ada | Ask them about the new invoice | Bo |',
    { width: 370, height: 300 },
  );
  table.editor.commands.setTextSelection(textPosition(table.editor, 'Notes'));
  table.editor.commands.setCellAttribute('colwidth', [420]);
  await twoFrames();
  const text = new Range();
  text.selectNodeContents(table.editor.view.domAtPos(textPosition(table.editor, 'Ask')).node);
  const { width } = text.getBoundingClientRect();
  const { clientWidth } = table.wrapper;
  expect(width, 'the text is wider than the space beside the first column').toBeGreaterThan(
    clientWidth - table.cell(1).offsetWidth,
  );
  expect(width, 'and narrower than the table’s window').toBeLessThan(clientWidth);
  return table;
}

test('typing at the start of a long text keeps the cursor in view beside the first column', async () => {
  const table = await openWidenedColumn();
  placeCaret(table, 'Ask them');
  expect(table.wrapper.scrollLeft).toBe(0);
  await userEvent.keyboard('x');
  expect(table.cell(1, 1).textContent).toContain('xAsk them');
  expect(caretOf(table).left).toBeGreaterThanOrEqual(table.cell(1).getBoundingClientRect().right);
});

test('typing beside a first column that is too wide to stay pinned shows the whole text', async () => {
  const table = await openWidenedColumn();
  const { editor, wrapper } = table;
  editor.commands.setTextSelection(textPosition(editor, 'Name'));
  editor.commands.setCellAttribute('colwidth', [160]);
  await expect.poll(() => getComputedStyle(table.cell(1)).position).toBe('relative');
  const text = new Range();
  const visibleTo = wrapper.getBoundingClientRect().right;
  placeCaret(table, 'Ask them');
  await userEvent.keyboard('x');
  text.selectNodeContents(editor.view.domAtPos(editor.state.selection.head).node);
  expect(text.toString()).toBe('xAsk them about the new invoice');
  expect(text.getBoundingClientRect().right).toBeLessThanOrEqual(visibleTo);
  expect(caretOf(table).left).toBeGreaterThanOrEqual(wrapper.getBoundingClientRect().left);
});

test.each([
  { column: 'pinned', width: 90, position: 'sticky' },
  { column: 'too wide to stay pinned', width: 160, position: 'relative' },
])(
  'Find shows the beginning of a match in a long text beside a first column that is $column',
  async ({ width, position }) => {
    const table = await openWidenedColumn();
    const { editor, wrapper } = table;
    editor.commands.setTextSelection(textPosition(editor, 'Name'));
    editor.commands.setCellAttribute('colwidth', [width]);
    const first = table.cell(1);
    await expect.poll(() => getComputedStyle(first).position).toBe(position);
    const start = editor.view.coordsAtPos(textPosition(editor, 'them about')).left;
    const visibleFrom = () =>
      position === 'sticky'
        ? first.getBoundingClientRect().right
        : wrapper.getBoundingClientRect().left;
    wrapper.scrollLeft = start - visibleFrom() + 20;
    editor.commands.setFindQuery('them about');
    editor.commands.selectNextFindMatch();
    const match = table.pane.querySelector('.ok-find-match-active')?.getBoundingClientRect();
    expect(match?.left).toBeGreaterThanOrEqual(visibleFrom());
    expect(match?.right).toBeLessThanOrEqual(wrapper.getBoundingClientRect().right);
  },
);

test('an edit by somebody else leaves a table where its reader scrolled it', async () => {
  const table = await openTableEditor(`${tableOf('Head', 40, 14)}\n\nBelow`, PANE);
  await userEvent.click(table.cell(5, 1));
  await pointerReleased(table);
  await scrollRowBelowPaneTop(table, 5, table.cell(0).offsetHeight - table.cell(5).offsetHeight);
  table.wrapper.scrollLeft = table.cell(5, 1).offsetWidth;
  const { scrollTop } = table.pane;
  const { scrollLeft } = table.wrapper;
  applyRemoteChange(table.ydoc, (theirs) =>
    appendToParagraph(theirs.getXmlFragment('default'), 1, ' the table'),
  );
  expect(table.editor.state.doc.textContent).toContain('Below the table');
  expect(table.editor.view.hasFocus()).toBe(true);
  expect.soft(table.pane.scrollTop).toBe(scrollTop);
  expect(table.wrapper.scrollLeft).toBe(scrollLeft);
});

test('Tab shows the text it selects above the bar at the bottom', async () => {
  const table = await openTableEditor(tableOf('Head', 40), PANE);
  table.pane.style.setProperty('--ask-composer-height', '60px');
  const bottom = table.pane.getBoundingClientRect().bottom;
  table.pane.scrollTop += table.cell(21).getBoundingClientRect().top - (bottom - 45);
  placeCaret(table, 'R20 C3');
  await userEvent.keyboard('{Tab}');
  expect(table.editor.state.selection.$head.parent.textContent).toBe('R21 C1');
  expect(selectionBox().bottom).toBeLessThanOrEqual(bottom - 60);
});

test('moving in a cell taller than the window keeps the line with the cursor in view', async () => {
  const text = `${'word '.repeat(800)}end`;
  const table = await openTableEditor(`| Name | Notes |\n| - | - |\n| Ada | ${text} |`, PANE);
  expect(table.cell(1, 1).offsetHeight).toBeGreaterThan(PANE.height);
  placeCaret(table, 'end', 'end'.length);
  await userEvent.keyboard('{ArrowUp}{ArrowUp}');
  await expect
    .poll(() => table.cell(1, 1).getBoundingClientRect().bottom - caretOf(table).bottom)
    .toBeGreaterThan(40);
  await expectInView(table, () => caretOf(table));
});

test.each([
  { corner: 'top left', row: 2, column: 1, seen: 0, away: 1 },
  { corner: 'bottom right', row: 39, column: 13, seen: 1, away: 0 },
])(
  'Undo brings the edited line back to view from the other end of the table, at the $corner',
  async (at) => {
    const table = await openTableEditor(tableOf('Head', 40, 14), PANE);
    const scrollToEnd = async (end: number) => {
      table.pane.scrollTop = end * table.pane.scrollHeight;
      table.wrapper.scrollLeft = end * table.wrapper.scrollWidth;
      await twoFrames();
    };
    const cell = table.cell(at.row, at.column);
    const text = cell.textContent;
    await scrollToEnd(at.seen);
    await userEvent.click(cell);
    await userEvent.keyboard('x');
    expect(cell.textContent).toContain('x');
    await scrollToEnd(at.away);
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

    expect(table.cell(at.row, at.column).textContent).toBe(text);
    await expectInView(table, () => caretOf(table));
  },
);

test.each([
  { which: 'first', row: 1, away: 1 },
  { which: 'last', row: 40, away: 0 },
])(
  'Undo brings back into view the $which of many rows that look the same',
  async ({ row, away }) => {
    const table = await openTableEditor(
      `| Name | Notes |\n| - | - |\n${'|  |  |\n'.repeat(40)}`,
      PANE,
    );
    const { editor, pane } = table;
    pane.scrollTop = (1 - away) * pane.scrollHeight;
    await twoFrames();
    await userEvent.click(table.cell(row, 1));
    await pointerReleased(table);
    editor.commands.deleteRow();
    expect(table.rows()).toHaveLength(40);
    pane.scrollTop = away * pane.scrollHeight;
    await twoFrames();
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

    expect(table.rows()).toHaveLength(41);
    expect(editor.view.domAtPos(editor.state.selection.head).node).toSatisfy((node: Node) =>
      table.cell(row, 1).contains(node),
    );
    await expectInView(table, () => caretOf(table));
  },
);

test('Redo stays at the cell it changes when it selects an old Find match in the first column again', async () => {
  const table = await openTableEditor(
    tableOf('Head', 40, 14).replace('| R35 C1 |', '| Box 41 |'),
    PANE,
  );
  await userEvent.click(table.cell(5, 1));
  await userEvent.keyboard('x');
  const typed = table.cell(5, 1).textContent;
  expect(typed).toContain('x');
  table.editor.commands.setFindQuery('Box 41');
  table.editor.commands.selectNextFindMatch();
  table.editor.view.focus();
  expect(table.pane.scrollTop).toBeGreaterThan(table.cell(5).offsetTop);
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(table.cell(5, 1).textContent).toBe('R5 C2');
  await expectInView(table, () => caretOf(table));
  const { scrollTop } = table.pane;
  const { scrollLeft } = table.wrapper;

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  expect(table.cell(5, 1).textContent).toBe(typed);
  expect(table.editor.state.selection.$head.parent.textContent).toBe('Box 41');
  await twoFrames();
  expect.soft(table.pane.scrollTop).toBe(scrollTop);
  expect(table.wrapper.scrollLeft).toBe(scrollLeft);
});

test('a pinned header prints at the top of its table', async () => {
  const table = await openTableEditor(LONG_PAGE, PANE);
  await scrollIntoTable(table, 260);
  await expectPinned(table);
  await cdp().send('Emulation.setEmulatedMedia', { media: 'print' });
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { media: '' });
  });
  expect(getComputedStyle(table.cell(0)).transform).toBe('none');
  expect(getComputedStyle(table.cell(0), '::before').opacity).toBe('0');
});

test('the pinned header does not move while the page grows, gains a row or changes size', async () => {
  const table = await openTableEditor(LONG_PAGE, PANE);
  await scrollIntoTable(table, 260);
  await expectPinned(table);
  const animations = () => table.cell(0).getAnimations({ subtree: true });

  const before = animations();
  const height = table.pane.scrollHeight;
  table.editor.commands.insertContentAt(table.editor.state.doc.content.size, {
    type: 'paragraph',
    content: [{ type: 'text', text: 'More. '.repeat(400) }],
  });
  await expect.poll(() => table.pane.scrollHeight).toBeGreaterThan(height);
  await expectPinned(table);
  expect(before).toHaveLength(3);
  expect(
    animations().every((animation, i) => animation === before[i]),
    'a change below the table leaves its header running',
  ).toBe(true);

  table.editor.commands.setTextSelection(table.editor.view.posAtDOM(table.cell(20), 0));
  table.editor.commands.addRowAfter();
  expect(
    animations().map(({ pending }) => pending),
    'no frame is drawn without the header',
  ).toEqual([false, false, false]);
  await expectPinned(table);

  for (const size of [{ width: '560px' }, { width: '900px' }, { height: '300px' }]) {
    Object.assign(table.pane.style, size);
    await twoFrames();
    expect(table.wrapper.getBoundingClientRect().top).toBeLessThan(
      table.pane.getBoundingClientRect().top - 100,
    );
    await expectPinned(table);
  }
});

test('the header of a table inside an open accordion pins, also when the accordion clips its content', async () => {
  const table = await openTableEditor(ACCORDION_PAGE, PANE);
  await scrollIntoTable(table, 200);
  await expectFollowsScroll(table);
  expect(timelineOf(table)).toBe('ViewTimeline');

  const style = document.createElement('style');
  style.textContent = '.accordion { overflow: hidden !important; }';
  document.head.append(style);
  onTestFinished(() => style.remove());
  const clipped = await openTableEditor(ACCORDION_PAGE, PANE);
  await scrollIntoTable(clipped, 200);
  await expectFollowsScroll(clipped);
  expect(timelineOf(clipped)).not.toBe('ViewTimeline');
});

test('a width change lays the page out once, not once for each table that is off screen', async () => {
  const tables = 15;
  const markdown = Array.from(
    { length: tables },
    (_, i) => `## Region ${i + 1}\n\n${prose('Summary', 3)}\n\n${tableOf(`T${i + 1}`, 10)}`,
  ).join('\n\n');
  const table = await openTableEditor(markdown, PANE);
  const wrappers = Array.from(table.pane.querySelectorAll('.ProseMirror .tableWrapper'));
  const skipped = wrappers.filter(
    (wrapper) => !wrapper.firstElementChild?.checkVisibility({ contentVisibilityAuto: true }),
  );
  expect(skipped.length).toBeGreaterThanOrEqual(10);

  await cdp().send('Performance.enable');
  onTestFinished(async () => {
    await cdp().send('Performance.disable');
  });
  const layouts = async () => {
    const { metrics } = await cdp().send('Performance.getMetrics');
    return metrics.find(({ name }) => name === 'LayoutCount')?.value ?? Number.NaN;
  };
  const before = await layouts();
  table.pane.style.width = '660px';
  await twoFrames();
  await twoFrames();
  expect((await layouts()) - before).toBeLessThan(skipped.length / 2);

  const bars = Array.from(table.pane.querySelectorAll('.ok-table-insert-controls'));
  expect(bars).toHaveLength(tables);
  for (const [index, wrapper] of wrappers.entries()) {
    const box = wrapper.getBoundingClientRect();
    const column = bars[index]?.querySelector('.ok-table-insert-column')?.getBoundingClientRect();
    const row = bars[index]?.querySelector('.ok-table-insert-row')?.getBoundingClientRect();
    expect(column?.left, `Add column beside table ${index + 1}`).toBeCloseTo(box.right, 0);
    expect(column?.top).toBeCloseTo(box.top, 0);
    expect(column?.height).toBeCloseTo(box.height, 0);
    expect(row?.top, `Add row below table ${index + 1}`).toBeCloseTo(box.bottom, 0);
    expect(row?.left).toBeCloseTo(box.left, 0);
    expect(row?.width).toBeCloseTo(box.width, 0);
  }
});

test('the header still pins in a browser that refuses to start its animations by hand', async () => {
  const refused = vi.spyOn(Animation.prototype, 'startTime', 'set').mockImplementation(() => {
    throw new TypeError('percentage start time is not supported on this timeline');
  });
  onTestFinished(() => refused.mockRestore());
  const table = await openTableEditor(ACCORDION_PAGE, PANE);
  await scrollIntoTable(table, 200);
  await expectPinned(table);
  expect(refused).toHaveBeenCalled();
});

test('typing on a page without a table measures nothing until one is added', async () => {
  const table = await openTableEditor(tableOf('Head', 2), PANE);
  table.editor.commands.deleteTable();
  table.editor.commands.setContent('Plain text');
  await twoFrames();
  const measure = vi.spyOn(table.pane, 'getBoundingClientRect');
  table.editor.commands.insertContentAt(1, 'x');
  expect(table.editor.state.doc.textContent).toBe('xPlain text');
  expect(measure).not.toHaveBeenCalled();
  table.editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: true });
  expect(measure).toHaveBeenCalled();
});

test('Find shows its match in a table that was not drawn yet, below the pinned header', async () => {
  const table = await openTableEditor(LONG_PAGE.replace('R30 C1', 'Needle'), PANE);
  expect(table.cell(0).checkVisibility({ contentVisibilityAuto: true })).toBe(false);
  table.editor.commands.setFindQuery('Needle');
  expect(table.editor.commands.selectNextFindMatch()).toBe(true);
  const match = table.pane.querySelector('.ok-find-match-active');
  if (!match) throw new Error('Find marked no match');
  match.scrollIntoView({ block: 'center', behavior: 'instant' });
  await expectPinned(table);
  const found = match.getBoundingClientRect();
  expect(found.top).toBeGreaterThanOrEqual(table.cell(0).getBoundingClientRect().bottom);
  expect(found.bottom).toBeLessThanOrEqual(table.pane.getBoundingClientRect().bottom);
});

test('the header of a table that was not drawn yet pins once a program reads the page by line', async () => {
  const table = await openTableEditor(LONG_PAGE, PANE);
  expect(table.cell(0).checkVisibility({ contentVisibilityAuto: true })).toBe(false);
  onTestFinished(() => document.documentElement.removeAttribute('data-text-read-by-line'));

  document.documentElement.toggleAttribute('data-text-read-by-line', true);

  await expect
    .poll(() => table.cell(0).checkVisibility({ contentVisibilityAuto: true }))
    .toBe(true);
  await scrollIntoTable(table, 260);
  await expectPinned(table);
});

test('the header still pins in a browser that refuses to build a ViewTimeline', async () => {
  viewTimelines.rejected = true;
  onTestFinished(() => {
    viewTimelines.rejected = false;
  });
  const table = await openTableEditor(LONG_PAGE, PANE);
  await scrollIntoTable(table, 260);
  await expectFollowsScroll(table);
  expect(viewTimelines.rejections).toBe(1);
});
