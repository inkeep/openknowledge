import { expect, test } from 'vitest';
import { nextWheelReports, wheelReportPosition } from './terminal-wheel';

const [PIXELS, LINES, PAGES] = [0, 1, 2];
const UP = 64;
const DOWN = 65;
const OPTIONS = { cellHeight: 20, sensitivity: 1, maxRowsPerEvent: 4, viewportRows: 24 };

test.for([
  { turn: 'three rows down', delta: 60, unit: PIXELS, count: 3, button: DOWN, left: 0 },
  { turn: 'three rows up', delta: -60, unit: PIXELS, count: 3, button: UP, left: 0 },
  { turn: 'a quarter of a row', delta: 5, unit: PIXELS, count: 0, button: DOWN, left: 0.25 },
  { turn: 'far past the cap', delta: 205, unit: PIXELS, count: 4, button: DOWN, left: 0.25 },
  { turn: 'three lines', delta: 3, unit: LINES, count: 3, button: DOWN, left: 0 },
  { turn: 'a page', delta: 1, unit: PAGES, count: 4, button: DOWN, left: 0 },
])('a wheel turned $turn reports $count rows', ({ delta, unit, count, button, left }) => {
  expect(nextWheelReports(delta, unit, 0, OPTIONS)).toEqual({ count, button, accumulator: left });
});

test('small turns add up to what one big turn reports, and turning back takes from what was left', () => {
  let accumulator = 0;
  let rows = 0;
  for (let event = 0; event < 20; event++) {
    const turned = nextWheelReports(3, PIXELS, accumulator, OPTIONS);
    accumulator = turned.accumulator;
    rows += turned.count;
  }
  expect(rows).toBe(nextWheelReports(60, PIXELS, 0, OPTIONS).count);
  expect(nextWheelReports(-30, PIXELS, 0.5, OPTIONS)).toEqual({
    count: 1,
    button: UP,
    accumulator: 0,
  });
  expect(nextWheelReports(60, PIXELS, 0, { ...OPTIONS, sensitivity: 0.5 }).count).toBe(1);
});

const CELLS = { cellWidth: 10, cellHeight: 20, cols: 80, rows: 24, pixels: false };
test.for([
  { at: 'the first cell', x: 9.9, y: 19.9, cell: [1, 1], pixel: [10, 20] },
  { at: 'a cell further on', x: 505, y: 110, cell: [51, 6], pixel: [506, 111] },
  { at: 'the padding before it', x: -5, y: -5, cell: [1, 1], pixel: [1, 1] },
  { at: 'the scrollbar after it', x: 9999, y: 9999, cell: [80, 24], pixel: [800, 480] },
  { at: 'nowhere measurable', x: undefined, y: undefined, cell: [40, 12], pixel: [400, 240] },
])('a pointer at $at is reported at cell $cell, or pixel $pixel', ({ x, y, cell, pixel }) => {
  expect(wheelReportPosition(x, y, CELLS)).toEqual({ x: cell[0], y: cell[1] });
  expect(wheelReportPosition(x, y, { ...CELLS, pixels: true })).toEqual({
    x: pixel[0],
    y: pixel[1],
  });
});

test('a pointer over a terminal whose cell width cannot be read is reported halfway across', () => {
  expect(wheelReportPosition(505, 110, { ...CELLS, cellWidth: undefined })).toEqual({
    x: 40,
    y: 6,
  });
});
