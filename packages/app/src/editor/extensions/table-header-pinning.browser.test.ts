import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { topmostVisiblePos, wysiwygTargetMetrics } from '../mode-switch-landing';
import {
  centerOf,
  headerOffset,
  openTableEditor,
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
