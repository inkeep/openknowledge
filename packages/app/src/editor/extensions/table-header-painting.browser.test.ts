import { beforeEach, expect, onTestFinished, type TaskMeta, test } from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import {
  centerOf,
  headerOffset,
  openTableEditor,
  scrollRowBelowPaneTop,
  type TableEditor,
  twoFrames,
} from './table-editor.test-helper';

const PANE = { width: 900, height: 480 };

const SURVEY = [
  '# Survey',
  '',
  '| Station | Sector | Altitude | Sensor cluster | Inspection note | Window |',
  '| --- | --- | --- | --- | --- | --- |',
  ...Array.from(
    { length: 32 },
    (_, i) =>
      `| ${i + 1} | North west | Moderate | Field measurements ${i} | Calibration reading collected on site | Late morning |`,
  ),
  '',
  ...Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1} below the table.\n`),
].join('\n');

const WEEKS = [
  `| ${Array.from({ length: 16 }, (_, i) => `Week ${i + 1}`).join(' | ')} |`,
  `|${' --- |'.repeat(16)}`,
  ...Array.from(
    { length: 6 },
    (_, row) => `| ${Array.from({ length: 16 }, (_, i) => `R${row + 1} C${i + 1}`).join(' | ')} |`,
  ),
].join('\n');

beforeEach(() => page.viewport(1000, 620));

async function setDensity(deviceScaleFactor: number) {
  await cdp().send('Emulation.setDeviceMetricsOverride', {
    width: 0,
    height: 0,
    deviceScaleFactor,
    mobile: false,
  });
  onTestFinished(async () => {
    await cdp().send('Emulation.clearDeviceMetricsOverride');
  });
  await twoFrames();
  expect(devicePixelRatio).toBe(deviceScaleFactor);
}

async function zoomPage(zoom: number) {
  const frame = window.frameElement as HTMLElement | null;
  if (!frame) throw new Error('the page has no frame to zoom');
  frame.style.zoom = String(zoom);
  onTestFinished(() => {
    frame.style.zoom = '';
  });
  await twoFrames();
  expect(devicePixelRatio).toBeCloseTo(zoom, 3);
}

async function capturePaint({ x, y, width, height }: DOMRect) {
  const frame = window.frameElement?.getBoundingClientRect();
  const zoom = window.frameElement?.currentCSSZoom ?? 1;
  const { data } = await cdp().send('Page.captureScreenshot', {
    format: 'png',
    clip: {
      x: (frame?.left ?? 0) + x * zoom,
      y: (frame?.top ?? 0) + y * zoom,
      width: width * zoom,
      height: height * zoom,
      scale: 1,
    },
  });
  const bitmap = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${data}`)).blob(),
    {
      colorSpaceConversion: 'none',
    },
  );
  const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
  if (!context) throw new Error('no canvas to read the picture on');
  context.drawImage(bitmap, 0, 0);
  return { png: data, pixels: context.getImageData(0, 0, bitmap.width, bitmap.height) };
}

async function paintOf(clip: DOMRect) {
  return (await capturePaint(clip)).pixels;
}

function scrollRowTo({ pane, cell }: TableEditor, row: number) {
  pane.scrollTop += cell(row).getBoundingClientRect().top - pane.getBoundingClientRect().top;
  return twoFrames();
}

function largestDifference(a: ImageData, b: ImageData, fromRow = 0, toRow = a.height) {
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let value = 0;
  let index = fromRow * a.width * 4;
  for (let i = index; i < toRow * a.width * 4; i++) {
    const difference = Math.abs((a.data[i] ?? 0) - (b.data[i] ?? 0));
    if (difference > value) {
      value = difference;
      index = i;
    }
  }
  const pixel = Math.floor(index / 4);
  return { value, x: pixel % a.width, y: Math.floor(pixel / a.width), channel: 'RGBA'[index % 4] };
}

const cornerOf = (cell: Element) => {
  const { right, bottom } = cell.getBoundingClientRect();
  return paintOf(new DOMRect(Math.round(right - 6), Math.round(bottom - 4), 1, 1));
};

async function expectNoTextThroughHeader(
  table: TableEditor,
  meta: TaskMeta,
  density = 1,
  distances = [300, 302.5, 305, 307.5],
) {
  const { pane, wrapper } = table;
  const start =
    pane.scrollTop + wrapper.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  for (const distance of distances) {
    pane.scrollTop = start + distance;
    await expect.poll(() => Math.abs(headerOffset(table))).toBeLessThan(2);
    await twoFrames();
    const header = table.cell(0).getBoundingClientRect();
    const box = wrapper.getBoundingClientRect();
    const clip = new DOMRect(
      Math.ceil(box.left),
      Math.floor(header.top - 8),
      Math.floor(box.width),
      Math.ceil(header.height) + 100,
    );
    const scrollTop = pane.scrollTop;
    const shown = await capturePaint(clip);
    const afterShown = table.cell(0).getBoundingClientRect();
    const style = document.createElement('style');
    style.textContent =
      '.ProseMirror .tableWrapper > table > tbody > tr:not(:first-child) > :is(td, th) > * { visibility: hidden !important; }';
    document.head.append(style);
    onTestFinished(() => style.remove());
    const beforeHidden = table.cell(0).getBoundingClientRect();
    const hidden = await capturePaint(clip);
    const afterHidden = table.cell(0).getBoundingClientRect();
    style.remove();
    const headerEnd = Math.floor((header.bottom - clip.y) * density);
    let region = 'below';
    let peak: ReturnType<typeof largestDifference> | undefined;
    try {
      peak = largestDifference(shown.pixels, hidden.pixels, headerEnd + Math.ceil(4 * density));
      expect(peak.value, 'text shows below the header').toBeGreaterThan(100);
      region = 'header';
      peak = largestDifference(shown.pixels, hidden.pixels, 0, headerEnd);
      expect(
        peak.value,
        `text inside the header ${distance}px into the table at ${density} pixels per point`,
      ).toBeLessThanOrEqual(8);
    } catch (error) {
      Object.assign(meta, {
        headerPaint: {
          shown: shown.png,
          hidden: hidden.png,
          region,
          peak,
          scrollTop,
          distance,
          density,
          clip: clip.toJSON(),
          headerEnd,
          header: header.toJSON(),
          afterShown: afterShown.toJSON(),
          beforeHidden: beforeHidden.toJSON(),
          afterHidden: afterHidden.toJSON(),
        },
      });
      throw error;
    }
  }
}

test.for([
  { theme: 'light', densities: [1, 2, 2.625] },
  { theme: 'dark', densities: [1] },
])(
  'no text shows through the pinned header in the $theme theme, on any screen',
  async ({ theme, densities }, { task }) => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    onTestFinished(() => document.documentElement.classList.remove('dark'));
    const table = await openTableEditor(SURVEY, PANE);
    await expect.poll(() => document.documentElement.getAnimations()).toEqual([]);
    for (const density of densities) {
      await setDensity(density);
      await expectNoTextThroughHeader(table, task.meta, density);
    }
  },
);

test.for([0, 5])(
  'a first row pins with its only header in column %i and its plain cells cover the text too',
  async (column, { task }) => {
    const table = await openTableEditor(SURVEY, PANE);
    const { editor } = table;
    editor.commands.setTextSelection(editor.view.posAtDOM(table.cell(0), 0) + 1);
    editor.commands.toggleHeaderRow();
    await scrollRowTo(table, 10);
    expect(headerOffset(table)).toBeLessThan(-100);
    table.pane.scrollTop = 0;
    if (column === 0) {
      editor.commands.toggleHeaderColumn();
    } else {
      editor.commands.setTextSelection(editor.view.posAtDOM(table.cell(0, column), 0) + 1);
      editor.commands.toggleHeaderCell();
    }
    expect(table.cell(0, column).nodeName).toBe('TH');
    expect(table.cell(0, 1).nodeName).toBe('TD');
    await expectNoTextThroughHeader(table, task.meta, 1, [300]);
  },
);

function brightnessOf({ data, width }: ImageData, row = 0): number[] {
  return Array.from({ length: width }, (_, column) => {
    const i = (row * width + column) * 4;
    return ((data[i] ?? 0) + (data[i + 1] ?? 0) + (data[i + 2] ?? 0)) / 3;
  });
}

function showsLine(paint: ImageData): boolean {
  let rows = 0;
  for (let row = 0; row < paint.height; row++) {
    const line = brightnessOf(paint, row);
    const left = line[0] ?? 0;
    const right = line.at(-1) ?? 0;
    if (
      line.some((value) => value > Math.max(left, right) + 8 || value < Math.min(left, right) - 8)
    )
      rows++;
  }
  return rows >= paint.height * 0.9;
}

function dividerBeside(table: TableEditor) {
  const cell = table.cell(0, 2);
  const header = cell.getBoundingClientRect();
  const body = table
    .rows()
    .map((row) => row.cells[2]?.getBoundingClientRect())
    .find((box) => box !== undefined && box.top > header.bottom + 2);
  if (!body) throw new Error('no row shows below the header');
  expect(Math.abs(body.right - header.right)).toBeLessThan(1);
  const strip = (y: number, height: number) =>
    paintOf(new DOMRect(Math.floor(header.right) - 3, Math.floor(y), 6, height));
  const middle = header.top + header.height / 2;
  return {
    header: () => strip(middle - 3, 6),
    body: () => strip(body.top + 5, 6),
    headerLine: () => strip(middle, 1),
    bodyLine: () => strip(body.top + 8, 1),
  };
}

test('the line between two headers shows on a dense dark screen, with the header colour up to it on both sides', async () => {
  const { classList, dataset } = document.documentElement;
  classList.add('dark');
  dataset.colorTheme = 'solarized';
  onTestFinished(() => {
    classList.remove('dark');
    delete dataset.colorTheme;
  });
  await page.viewport(1000, 1400);
  await zoomPage(2.625);
  const table = await openTableEditor(SURVEY, { width: 400, height: 480 });
  await expect.poll(() => document.documentElement.getAnimations()).toEqual([]);
  table.wrapper.scrollLeft = 160;
  await twoFrames();
  const atRest = dividerBeside(table);
  expect(showsLine(await atRest.body()), 'between two rows').toBe(true);
  expect(showsLine(await atRest.header()), 'between two headers').toBe(true);

  await scrollRowBelowPaneTop(table, 6, 100);
  const pinned = dividerBeside(table);
  expect(showsLine(await pinned.body()), 'between two rows').toBe(true);
  expect(showsLine(await pinned.header()), 'between two pinned headers').toBe(true);

  const body = brightnessOf(await pinned.bodyLine());
  const header = brightnessOf(await pinned.headerLine());
  const first = body.findIndex((value) => value !== body[0]);
  const last = body.findLastIndex((value) => value !== body.at(-1));
  expect(first).toBeGreaterThan(0);
  expect(last).toBeLessThan(body.length - 1);
  expect(header[0]).not.toBe(body[0]);
  expect(header.at(-1)).not.toBe(body.at(-1));
  for (const fill of [header.slice(0, first), header.slice(last + 1)])
    expect(
      Math.max(...fill) - Math.min(...fill),
      'the header colour next to the line',
    ).toBeLessThan(6);
});

test('selected cells scrolled under the pinned header or first column leave them their colour', async () => {
  const select = (from: Element, to: Element) =>
    commands.mouse([
      { to: centerOf(from) },
      'down',
      { to: centerOf(to), steps: 2 },
      'up',
      { to: { x: 5, y: 5 } },
    ]);
  const long = await openTableEditor(SURVEY, PANE);
  await scrollRowBelowPaneTop(long, 8, 200);
  await select(long.cell(8), long.cell(8, 3));
  expect(long.selected()).toHaveLength(4);
  const header = await cornerOf(long.cell(0, 2));
  await scrollRowBelowPaneTop(long, 8, 0);
  expect(long.cell(8, 2).getBoundingClientRect().top).toBeLessThan(
    long.cell(0, 2).getBoundingClientRect().bottom - 10,
  );
  expect(largestDifference(await cornerOf(long.cell(0, 2)), header).value).toBeLessThan(3);

  const wide = await openTableEditor(WEEKS, PANE);
  await select(wide.cell(2, 1), wide.cell(2, 2));
  expect(wide.selected()).toEqual([wide.cell(2, 1), wide.cell(2, 2)]);
  expect(
    largestDifference(await cornerOf(wide.cell(2, 1)), await cornerOf(wide.cell(3, 1))).value,
    'a selected cell is tinted',
  ).toBeGreaterThanOrEqual(6);
  const column = await cornerOf(wide.cell(2));
  wide.wrapper.scrollLeft = 60;
  await twoFrames();
  const probe = wide.cell(2).getBoundingClientRect().right - 6;
  expect(wide.cell(2, 1).getBoundingClientRect().left).toBeLessThan(probe);
  expect(wide.cell(2, 1).getBoundingClientRect().right).toBeGreaterThan(probe);
  expect(largestDifference(await cornerOf(wide.cell(2)), column).value).toBeLessThan(3);
});
