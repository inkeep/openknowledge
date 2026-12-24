import type { Locator, Page } from '@playwright/test';
import {
  type ApiHelpers,
  centerOf,
  expect,
  test,
  type WorkerServer,
  waitForActiveProviderSynced,
} from './_helpers';

// WARN: trace DOM snapshots force layouts that this file's LayoutCount assertion counts.
test.use({ trace: 'off' });

const LONG_TABLE_MARKDOWN = `# Metric Tracker

| Metric | Count | Revenue | Growth |
|--------|-------|---------|--------|
| Alpha | 100 | 1250 | 42.0% |
| Beta | 107 | 1293 | 44.0% |
| Gamma | 114 | 1336 | 46.0% |
| Delta | 121 | 1379 | 48.0% |
| Epsilon | 128 | 1422 | 50.0% |
| Zeta | 135 | 1465 | 52.0% |
| Eta | 142 | 1508 | 54.0% |
| Theta | 149 | 1551 | 56.0% |
| Iota | 156 | 1594 | 58.0% |
| Kappa | 163 | 1637 | 60.0% |
| Lambda | 170 | 1680 | 62.0% |
| Mu | 177 | 1723 | 64.0% |
| Nu | 184 | 1766 | 66.0% |
| Xi | 191 | 1809 | 68.0% |
| Omicron | 198 | 1852 | 70.0% |
| Pi | 205 | 1895 | 72.0% |
| Rho | 212 | 1938 | 74.0% |
| Sigma | 219 | 1981 | 76.0% |
| Tau | 226 | 2024 | 78.0% |
| Upsilon | 233 | 2067 | 80.0% |
| Phi | 240 | 2110 | 82.0% |
| Chi | 247 | 2153 | 84.0% |
| Psi | 254 | 2196 | 86.0% |
| Omega | 261 | 2239 | 88.0% |
| Alpha-2 | 268 | 2282 | 90.0% |

## Notes

${Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} of trailing prose so the table can scroll fully out of view.`).join('\n\n')}
`;

const WIDE_TABLE_MARKDOWN = `# Monthly KPIs

| Metric | January | February | March | April | May | Total |
|--------|---------|----------|-------|-------|-----|-------|
| Alpha | 100 | 105 | 110 | 115 | 120 | 550 |
| Beta | 112 | 117 | 122 | 127 | 132 | 610 |
| Gamma | 124 | 129 | 134 | 139 | 144 | 670 |
| Delta | 136 | 141 | 146 | 151 | 156 | 730 |
| Epsilon | 148 | 153 | 158 | 163 | 168 | 790 |
| Zeta | 160 | 165 | 170 | 175 | 180 | 850 |
| Eta | 172 | 177 | 182 | 187 | 192 | 910 |
| Theta | 184 | 189 | 194 | 199 | 204 | 970 |
`;

const TALL_WIDE_TABLE_MARKDOWN = `# Yearly Grid

| ${Array.from({ length: 16 }, (_, i) => `Week ${i + 1}`).join(' | ')} |
|${'---|'.repeat(16)}
${Array.from({ length: 30 }, (_, r) => `| ${Array.from({ length: 16 }, (_, c) => `R${r + 1} C${c + 1}`).join(' | ')} |`).join('\n')}
`;

const SHORT_LAST_ROW_TABLE_MARKDOWN = `# Open Tasks

| Task | Owner | Status |
|------|-------|--------|
${Array.from({ length: 30 }, (_, i) => `| Task ${i + 1} | Dima | Open |`).join('\n')}
| Total |

${Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1} below the table.`).join('\n\n')}
`;

const TALL_ROW_TABLE_MARKDOWN = `# Release Log

| Version | Notes |
|---------|-------|
| One | Short |
| Two | ${Array.from({ length: 60 }, (_, i) => `Line ${i + 1}`).join('<br>')} |
| Three | Short |
| Four | Short |
`;

const TABLE_AND_CHART_MARKDOWN = `# Flow

| Step | Owner |
|------|-------|
| Draft | Dima |
| Review | Dima |
| Publish | Dima |

\`\`\`mermaid
flowchart LR
  Draft --> Review --> Publish
\`\`\`
`;

const VIRTUALIZED_TABLE_MARKDOWN = `# Long Report

${Array.from({ length: 40 }, (_, i) => `Intro paragraph ${i + 1} above the table.`).join('\n\n')}

## Data

| Metric | One | Two | Three | Four | Five |
|--------|-----|-----|-------|------|------|
${Array.from({ length: 200 }, (_, i) => `| Row-${i + 1} | ${i} | ${i * 2} | ${i * 3} | ${i * 4} | ${i * 5} |`).join('\n')}

## Appendix

${Array.from({ length: 40 }, (_, i) => `Closing paragraph ${i + 1} below the table.`).join('\n\n')}
`;

const PROSE_ABOVE_MARKDOWN = `# Spec Doc

## Background

${Array.from({ length: 28 }, (_, i) => `Background paragraph ${i + 1} with enough words to take a realistic amount of vertical space in the document flow.`).join('\n\n')}

## Risk Table

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|------------|--------|------------|
${Array.from({ length: 12 }, (_, i) => `| R${i + 1} | Agent markdown write path ${i + 1} has higher latency than direct construction in the editor | LOW | LOW | Agent writes are at section level, parse and update adds only a few milliseconds which is negligible at realistic intervals ${i + 1} |`).join('\n')}

## Appendix

${Array.from({ length: 28 }, (_, i) => `Appendix paragraph ${i + 1} below the table so the document keeps scrolling.`).join('\n\n')}
`;

const TRACKER_WORDS = [
  'status',
  'owner',
  'cloud',
  'editor',
  'shipped',
  'blocked',
  'review',
  'tracker',
  'launch',
  'sidebar',
];
const trackerWords = (count: number, seed: number) =>
  Array.from({ length: count }, (_, i) => TRACKER_WORDS[(i * 7 + seed) % 10]).join(' ');
const trackerTable = (seed: number) =>
  [
    '| Col 1 | Col 2 | Col 3 | Col 4 | Col 5 |',
    '| --- | --- | --- | --- | --- |',
    ...Array.from(
      { length: 20 },
      (_, r) =>
        `| Item ${seed}-${r} | ${[1, 2, 3, 4].map((c) => trackerWords(4 + ((r + c) % 4), r + c)).join(' | ')} |`,
    ),
  ].join('\n');
const trackerParagraphs = (count: number, seed: number) =>
  Array.from({ length: count }, (_, i) => `${trackerWords(30, i + seed)}.`).join('\n\n');
const TWO_TABLE_TRACKER_MARKDOWN = `# Tracker

${trackerParagraphs(6, 1)}

## A

${trackerTable(1)}

${trackerParagraphs(8, 2)}

## B

${trackerTable(2)}

${trackerParagraphs(8, 3)}
`;

const SCROLL_SELECTOR = '[data-testid="editor-scroll-container"]';

async function hoverHeaderBorder(
  page: Parameters<typeof test>[1]['page'],
  colIndex: number,
): Promise<{ x: number; y: number }> {
  const border = await page.evaluate((idx) => {
    const row = document
      .querySelector('.ProseMirror .tableWrapper > table > tbody')
      ?.querySelector('tr') as HTMLTableRowElement | null;
    const r = row?.cells[idx]?.getBoundingClientRect();
    return r ? { x: r.right - 1, y: r.top + r.height / 2 } : null;
  }, colIndex);
  if (!border) throw new Error(`no header cell at index ${colIndex}`);
  await page.mouse.move(border.x, border.y);
  await page.mouse.move(border.x, border.y);
  await page.locator('.column-resize-handle').first().waitFor({ state: 'attached' });
  return border;
}

test.setTimeout(60_000);

const twoFrames = (page: Parameters<typeof test>[1]['page']) =>
  page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );

async function waitForQuiescence(
  page: Parameters<typeof test>[1]['page'],
  selector: string,
): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __okPrevH?: number; __okStable?: number };
    w.__okPrevH = undefined;
    w.__okStable = 0;
  });
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return false;
      const w = window as unknown as { __okPrevH?: number; __okStable?: number };
      const h = el.scrollHeight;
      if (w.__okPrevH === h) {
        w.__okStable = (w.__okStable ?? 0) + 1;
      } else {
        w.__okStable = 0;
        w.__okPrevH = h;
      }
      return (w.__okStable ?? 0) >= 4;
    },
    selector,
    { timeout: 20_000, polling: 120 },
  );
}

async function showTable(page: Parameters<typeof test>[1]['page'], index = 0): Promise<void> {
  await page
    .locator('.ProseMirror .tableWrapper > table')
    .nth(index)
    .evaluate((table) => table.scrollIntoView({ block: 'start' }));
  await waitForQuiescence(page, SCROLL_SELECTOR);
}

async function scrollAndReadFreeze(
  page: Parameters<typeof test>[1]['page'],
  top: number,
): Promise<{
  frozen: boolean;
  shiftPx: number;
  pinErrorPx: number;
  syncShiftErrorPx: number | null;
}> {
  const settled = await page.evaluate(
    ({ sel, top }) =>
      new Promise<{ shiftPx: number; pinErrorPx: number }>((resolve) => {
        const scrollEl = document.querySelector(sel) as HTMLElement | null;
        scrollEl?.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
        const started = performance.now();
        const tick = (): void => {
          const firstRow = document
            .querySelector('.ProseMirror .tableWrapper > table > tbody')
            ?.querySelector('tr') as HTMLTableRowElement | null;
          const cell = firstRow?.cells[0];
          if (!scrollEl || !cell) {
            resolve({ shiftPx: Number.NaN, pinErrorPx: Number.NaN });
            return;
          }
          const t = getComputedStyle(cell).transform;
          const shiftPx = t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
          const expectedTop = scrollEl.getBoundingClientRect().top;
          const pinErrorPx = Math.abs(cell.getBoundingClientRect().top - expectedTop);
          if (pinErrorPx < 2 || performance.now() - started > 5_000) {
            resolve({ shiftPx, pinErrorPx });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { sel: SCROLL_SELECTOR, top },
  );

  let syncShiftErrorPx = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 3 && !(syncShiftErrorPx < 1.5); attempt++) {
    syncShiftErrorPx = await page.evaluate(
      ({ sel, step }) =>
        new Promise<number>((resolve) => {
          const scrollEl = document.querySelector(sel) as HTMLElement | null;
          const cell = (
            document.querySelector(
              '.ProseMirror .tableWrapper > table > tbody tr',
            ) as HTMLTableRowElement | null
          )?.cells[0];
          if (!scrollEl || !cell) {
            resolve(Number.NaN);
            return;
          }
          const read = (): number => {
            const t = getComputedStyle(cell).transform;
            return t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
          };
          const beforeShift = read();
          const beforeTop = scrollEl.scrollTop;
          scrollEl.scrollTo({ top: beforeTop + step, behavior: 'instant' as ScrollBehavior });
          requestAnimationFrame(() => {
            const scrolled = scrollEl.scrollTop - beforeTop;
            resolve(Math.abs(read() - beforeShift - scrolled));
          });
        }),
      { sel: SCROLL_SELECTOR, step: 40 },
    );
  }

  const final = await page.evaluate(
    ({ sel }) =>
      new Promise<{ shiftPx: number; pinErrorPx: number }>((resolve) => {
        const scrollEl = document.querySelector(sel) as HTMLElement | null;
        const started = performance.now();
        const tick = (): void => {
          const firstRow = document
            .querySelector('.ProseMirror .tableWrapper > table > tbody')
            ?.querySelector('tr') as HTMLTableRowElement | null;
          const cell = firstRow?.cells[0];
          if (!scrollEl || !cell) {
            resolve({ shiftPx: Number.NaN, pinErrorPx: Number.NaN });
            return;
          }
          const t = getComputedStyle(cell).transform;
          const shiftPx = t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
          const expectedTop = scrollEl.getBoundingClientRect().top;
          const pinErrorPx = Math.abs(cell.getBoundingClientRect().top - expectedTop);
          if (pinErrorPx < 2 || performance.now() - started > 5_000) {
            resolve({ shiftPx, pinErrorPx });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { sel: SCROLL_SELECTOR },
  );

  return {
    frozen: final.shiftPx > 0.5,
    shiftPx: final.shiftPx,
    pinErrorPx: Math.max(settled.pinErrorPx, final.pinErrorPx),
    syncShiftErrorPx,
  };
}

test('no freeze before the table reaches the tab row', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('ok-acp-follow-file-v1', '0');
  });
  await api.seedDocs([{ name: 'frozen-hdr-long-1', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-1.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await twoFrames(page);
  const shiftPx = await page.evaluate(() => {
    const cell = document.querySelector('.ProseMirror .tableWrapper > table > tbody tr > th');
    if (!cell) return Number.NaN;
    const t = getComputedStyle(cell).transform;
    return t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
  });
  expect(shiftPx).toBe(0);
  const occluderOpacity = await page.evaluate(() => {
    const cell = document.querySelector('.ProseMirror .tableWrapper > table > tbody tr > th');
    return cell ? getComputedStyle(cell, '::before').opacity : '';
  });
  expect(occluderOpacity).toBe('0');
  const unfrozenStacking = await page.evaluate(() => {
    const row = document.querySelector(
      '.ProseMirror .tableWrapper > table > tbody > tr',
    ) as HTMLTableRowElement | null;
    if (!row) return null;
    return {
      cornerZ: getComputedStyle(row.cells[0]).zIndex,
      headerZ: getComputedStyle(row.cells[1]).zIndex,
    };
  });
  expect(unfrozenStacking).toEqual({ cornerZ: '4', headerZ: '2' });
  await hoverHeaderBorder(page, 1);
  const resizeStacking = await page.evaluate(() => {
    const row = document.querySelector(
      '.ProseMirror .tableWrapper > table > tbody > tr',
    ) as HTMLTableRowElement;
    return {
      handleInHovered: row.cells[1].querySelector(':scope > .column-resize-handle') !== null,
      hoveredZ: getComputedStyle(row.cells[1]).zIndex,
      nextZ: getComputedStyle(row.cells[2]).zIndex,
    };
  });
  expect(resizeStacking).toEqual({ handleInHovered: true, hoveredZ: '3', nextZ: '2' });
  const mixedRowStacking = await page.evaluate(() => {
    const host = document.createElement('div');
    host.className = 'ProseMirror';
    host.innerHTML =
      '<div class="tableWrapper"><table><tbody>' +
      '<tr><th>a</th><td>b<div class="column-resize-handle"></div></td><td>c</td></tr>' +
      '<tr><th>d</th><td>e</td><td>f</td></tr>' +
      '</tbody></table></div>' +
      '<div class="tableWrapper"><table><tbody>' +
      '<tr><td>g</td><td>h</td></tr><tr><td>i</td><td>j</td></tr>' +
      '</tbody></table></div>';
    document.body.append(host);
    const z = (el: Element | null | undefined) => (el ? getComputedStyle(el).zIndex : 'missing');
    const [mixed, plain] = Array.from(host.querySelectorAll('table'));
    const result = {
      mixedCorner: z(mixed.rows[0].cells[0]),
      mixedHandleCell: z(mixed.rows[0].cells[1]),
      mixedFrozenTd: z(mixed.rows[0].cells[2]),
      mixedBodyTd: z(mixed.rows[1].cells[2]),
      mixedFrozenTdOccluder: getComputedStyle(mixed.rows[0].cells[2], '::before').content,
      mixedFrozenTdBackground: getComputedStyle(mixed.rows[0].cells[2]).backgroundColor,
      plainFirstRowTd: z(plain.rows[0].cells[1]),
    };
    host.remove();
    return result;
  });
  const { mixedFrozenTdBackground, ...mixedStacking } = mixedRowStacking;
  expect(mixedStacking).toEqual({
    mixedCorner: '4',
    mixedHandleCell: '3',
    mixedFrozenTd: '2',
    mixedBodyTd: 'auto',
    mixedFrozenTdOccluder: '""',
    plainFirstRowTd: 'auto',
  });
  expect(mixedFrozenTdBackground).not.toBe('rgba(0, 0, 0, 0)');
  await page.screenshot({ path: testInfo.outputPath('unscrolled.png') });
});

test('header row pins below the tab row on mid-table scroll', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-long-2', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-2.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const state = await scrollAndReadFreeze(page, 260);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  const occluder = await page.evaluate(() => {
    const cell = (
      document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLTableRowElement
    ).cells[0];
    const s = getComputedStyle(cell, '::before');
    return s.opacity;
  });
  expect(occluder).toBe('1');
  await page.emulateMedia({ media: 'print' });
  const printed = await page.evaluate(() => {
    const cell = (
      document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLTableRowElement
    ).cells[0];
    return {
      transform: getComputedStyle(cell).transform,
      occluderOpacity: getComputedStyle(cell, '::before').opacity,
    };
  });
  await page.emulateMedia({ media: 'screen' });
  expect(printed).toEqual({ transform: 'none', occluderOpacity: '0' });
  await page.screenshot({ path: testInfo.outputPath('frozen-mid.png') });
});

async function pixelAt(
  page: Parameters<typeof test>[1]['page'],
  point: { x: number; y: number },
): Promise<[number, number, number]> {
  const png = (await page.screenshot({ clip: { ...point, width: 1, height: 1 } })).toString(
    'base64',
  );
  return page.evaluate(async (png) => {
    const img = new Image();
    img.src = `data:image/png;base64,${png}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    ctx.drawImage(img, 0, 0);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b] as [number, number, number];
  }, png);
}

async function cellInnerCornerPixel(
  page: Parameters<typeof test>[1]['page'],
  rowIndex: number,
  cellIndex: number,
): Promise<[number, number, number]> {
  const point = await page.evaluate(
    ({ rowIndex, cellIndex }) => {
      const row = document.querySelectorAll('.ProseMirror .tableWrapper > table > tbody tr')[
        rowIndex
      ] as HTMLTableRowElement;
      const r = row.cells[cellIndex].getBoundingClientRect();
      return { x: Math.round(r.right - 6), y: Math.round(r.bottom - 4) };
    },
    { rowIndex, cellIndex },
  );
  return pixelAt(page, point);
}

function expectSameColor(actual: [number, number, number], expected: [number, number, number]) {
  for (let channel = 0; channel < 3; channel++) {
    expect(Math.abs(actual[channel] - expected[channel])).toBeLessThan(3);
  }
}

async function dragSelectCells(
  page: Parameters<typeof test>[1]['page'],
  rowIndex: number,
  fromCell: number,
  toCell: number,
): Promise<void> {
  const cells = page
    .locator('.ProseMirror .tableWrapper > table > tbody tr')
    .nth(rowIndex)
    .locator('td');
  await cells.nth(fromCell).dragTo(cells.nth(toCell));
}

type Point = { x: number; y: number };

async function boxOf(locator: Locator): Promise<Point & { width: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${locator} has no box`);
  return box;
}

async function dragAlong(page: Page, [start, ...path]: [Point, ...Point[]]): Promise<void> {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const point of path) await page.mouse.move(point.x, point.y);
  await page.mouse.up();
}

async function dragCellsOutside(
  page: Page,
  cells: { first: Locator; second: Locator; last: Locator },
  outside: { x: number; y?: number } | { x?: number; y: number },
  movesAfterLast = 0,
): Promise<void> {
  const start = await centerOf(cells.first);
  const next = await centerOf(cells.second);
  const pointer = { ...start, ...outside };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  try {
    await page.mouse.move(next.x, next.y, { steps: 4 });
    await page.mouse.move(pointer.x, pointer.y, { steps: 4 });
    for (let step = 0; step < 160; step++) {
      if (await cells.last.evaluate((cell) => cell.classList.contains('selectedCell'))) break;
      await page.mouse.move(pointer.x + (step % 2), pointer.y);
    }
    await expect(cells.last).toHaveClass(/selectedCell/);
    for (let step = 0; step < movesAfterLast; step++) {
      await page.mouse.move(pointer.x + (step % 2), pointer.y);
    }
  } finally {
    await page.mouse.up();
  }
}

async function openTableDoc(
  { page, api, workerServer }: { page: Page; api: ApiHelpers; workerServer: WorkerServer },
  name: string,
  markdown: string,
): Promise<Locator> {
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`${workerServer.baseURL}/#/${name}.md`);
  await waitForActiveProviderSynced(page, { timeout: 30_000 });
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  return page.locator('.ProseMirror .tableWrapper > table > tbody tr');
}

async function pointAboveEditor(page: Page): Promise<number> {
  return (await boxOf(page.locator(SCROLL_SELECTOR))).y / 2;
}

async function pointBelowEditor(page: Page): Promise<number> {
  const scrollBox = await boxOf(page.locator(SCROLL_SELECTOR));
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('viewport size not available');
  const scrollBottom = scrollBox.y + scrollBox.height;
  expect(viewport.height - scrollBottom).toBeGreaterThan(8);
  return (scrollBottom + viewport.height) / 2;
}

async function scrollTopPlacingRow(
  page: Parameters<typeof test>[1]['page'],
  rowIndex: number,
  rowTopBelowToolbarPx: number,
): Promise<number> {
  return page.evaluate(
    ({ sel, rowIndex, offset }) => {
      const scrollEl = document.querySelector(sel) as HTMLElement;
      const row = document.querySelectorAll('.ProseMirror .tableWrapper > table > tbody tr')[
        rowIndex
      ] as HTMLTableRowElement;
      const bandTop = scrollEl.getBoundingClientRect().top;
      return scrollEl.scrollTop + row.getBoundingClientRect().top - bandTop - offset;
    },
    { sel: SCROLL_SELECTOR, rowIndex, offset: rowTopBelowToolbarPx },
  );
}

async function scrollToFrozen(
  page: Parameters<typeof test>[1]['page'],
  top: number,
): Promise<void> {
  await page.evaluate(
    ({ sel, top }) => {
      const scrollEl = document.querySelector(sel) as HTMLElement;
      scrollEl.scrollTo({ top, behavior: 'instant' as ScrollBehavior });
    },
    { sel: SCROLL_SELECTOR, top },
  );
  await expect
    .poll(() =>
      page.evaluate(
        ({ sel }) => {
          const scrollEl = document.querySelector(sel) as HTMLElement;
          const cell = (
            document.querySelector(
              '.ProseMirror .tableWrapper > table > tbody tr',
            ) as HTMLTableRowElement
          ).cells[0];
          const bandTop = scrollEl.getBoundingClientRect().top;
          return Math.abs(cell.getBoundingClientRect().top - bandTop) < 2;
        },
        { sel: SCROLL_SELECTOR },
      ),
    )
    .toBe(true);
  await twoFrames(page);
}

async function readHeaderAndBubbleMenu(page: Parameters<typeof test>[1]['page']): Promise<{
  header: { top: number; bottom: number };
  menu: { top: number; bottom: number } | null;
}> {
  return page.evaluate(() => {
    const row = document.querySelector(
      '.ProseMirror .tableWrapper > table > tbody tr',
    ) as HTMLTableRowElement;
    const h = row.cells[0].getBoundingClientRect();
    const menu = document.querySelector<HTMLElement>('[data-testid="bubble-menu-bar"]');
    const m = menu?.getBoundingClientRect();
    const shown = menu && m && m.height > 0 && getComputedStyle(menu).visibility === 'visible';
    return {
      header: { top: h.top, bottom: h.bottom },
      menu: shown ? { top: m.top, bottom: m.bottom } : null,
    };
  });
}

test('a table drag keeps the pressed cell as its anchor after a wheel scroll', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'table-drag-wheel-anchor', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/table-drag-wheel-anchor.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 200));

  const cells = page.locator('.ProseMirror .tableWrapper > table > tbody tr').nth(8).locator('td');
  const expectedSelection = await cells.evaluateAll((elements) => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const from = elements[0];
    const to = elements[3];
    if (!from || !to) throw new Error('table drag cells not found');
    return {
      type: 'cell',
      anchor: editor.state.doc.resolve(editor.view.posAtDOM(from, 0)).before(),
      head: editor.state.doc.resolve(editor.view.posAtDOM(to, 0)).before(),
    };
  });
  const source = await cells.nth(0).boundingBox();
  if (!source) throw new Error('table drag source not visible');
  const scroll = page.locator(SCROLL_SELECTOR);
  const scrollTop = await scroll.evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  try {
    await page.mouse.wheel(0, -scrollTop);
    await expect(scroll).toHaveJSProperty('scrollTop', 0);
    const target = await cells.nth(3).boundingBox();
    if (!target) throw new Error('table drag target not visible');
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
  } finally {
    await page.mouse.up();
  }
  const actualSelection = await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    return editor.state.selection.toJSON();
  });
  await testInfo.attach('drag-selection.json', {
    body: JSON.stringify({ expectedSelection, actualSelection }),
    contentType: 'application/json',
  });
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(4);
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveText([
    'Theta',
    '149',
    '1551',
    '56.0%',
  ]);
  expect(actualSelection).toEqual(expectedSelection);
});

test('a table drag stops when the pressed cell disappears', async ({ page, api, workerServer }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await api.seedDocs([{ name: 'table-drag-removed-anchor', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/table-drag-removed-anchor.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 200));

  const rows = page.locator('.ProseMirror .tableWrapper > table > tbody tr');
  const cells = rows.nth(8).locator('td');
  await expect(cells.nth(0)).toHaveText('Theta');
  await cells.nth(0).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const editor = window.__activeEditor;
        if (!editor) throw new Error('window.__activeEditor not set');
        return editor.isActive('table');
      }),
    )
    .toBe(true);
  const pressed = await cells.nth(0).elementHandle();
  if (!pressed) throw new Error('table drag source missing');
  const source = await cells.nth(0).boundingBox();
  if (!source) throw new Error('table drag source not visible');
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  try {
    const deleted = await page.evaluate(() => {
      const editor = window.__activeEditor;
      if (!editor) throw new Error('window.__activeEditor not set');
      return editor.commands.deleteRow();
    });
    expect(deleted).toBe(true);
    await expect.poll(() => pressed.evaluate((cell) => cell.isConnected)).toBe(false);
    await expect(rows).toHaveCount(25);
    await expect(cells.nth(0)).toHaveText('Iota');
    const target = await cells.nth(3).boundingBox();
    if (!target) throw new Error('table drag target not visible');
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
  } finally {
    await page.mouse.up();
  }
  await twoFrames(page);
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('a table drag below the editor scrolls down until it selects the last row', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-scroll-down',
    LONG_TABLE_MARKDOWN,
  );
  const firstCell = rows.nth(1).locator('td').first();
  const lastCell = rows.last().locator('td').first();
  await expect(firstCell).toHaveText('Alpha');
  await expect(lastCell).toHaveText('Alpha-2');
  await expect(lastCell).not.toBeInViewport();

  await dragCellsOutside(
    page,
    { first: firstCell, second: rows.nth(2).locator('td').first(), last: lastCell },
    { y: await pointBelowEditor(page) },
    20,
  );

  const selected = page.locator('.ProseMirror .selectedCell');
  await expect(selected).toHaveCount(25);
  await expect(selected.first()).toHaveText('Alpha');
  await expect(selected.last()).toHaveText('Alpha-2');
  const card = await boxOf(page.getByTestId('ask-ai-composer-card'));
  const end = await boxOf(lastCell);
  expect(end.y + end.height).toBeLessThanOrEqual(card.y);
});

test('a table drag keeps its rows when it crosses the bottom edge of the editor', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-cross-bottom',
    LONG_TABLE_MARKDOWN,
  );
  const scrollBox = await boxOf(page.locator(SCROLL_SELECTOR));
  const firstCell = await boxOf(rows.nth(3).locator('td').first());
  const besideTable = firstCell.x - 12;
  const bottom = scrollBox.y + scrollBox.height;
  const selected = page.locator('.ProseMirror .selectedCell');

  await page.mouse.move(firstCell.x + 20, firstCell.y + firstCell.height / 2);
  await page.mouse.down();
  await page.mouse.move(besideTable, bottom - 1, { steps: 8 });
  const inside = await selected.count();
  await page.mouse.move(besideTable, bottom + 1);
  const outside = await selected.count();
  await page.mouse.up();

  expect(inside).toBeGreaterThan(3);
  expect(outside).toBeGreaterThanOrEqual(inside);
});

test('a table drag above the editor scrolls up until it selects the header row', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-scroll-up',
    LONG_TABLE_MARKDOWN,
  );
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 20, 200));
  const firstCell = rows.nth(20).locator('td').first();
  const firstBodyRow = rows.nth(1);
  await expect(firstCell).toHaveText('Upsilon');
  await expect(firstBodyRow).not.toBeInViewport();

  await dragCellsOutside(
    page,
    {
      first: firstCell,
      second: rows.nth(19).locator('td').first(),
      last: rows.first().locator('th').first(),
    },
    { y: await pointAboveEditor(page) },
  );

  const selected = page.locator('.ProseMirror .selectedCell');
  await expect(selected).toHaveCount(21);
  await expect(selected.first()).toHaveText('Metric');
  await expect(selected.last()).toHaveText('Upsilon');
  await expect(firstBodyRow).toBeInViewport();
});

test('an upward table drag reaches the header of a table at a fractional offset', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-fractional-top',
    LONG_TABLE_MARKDOWN,
  );
  const scroll = page.locator(SCROLL_SELECTOR);
  const tableOffset = () =>
    scroll.evaluate((element) => {
      const table = element.querySelector('.ProseMirror .tableWrapper > table');
      if (!table) throw new Error('table not found');
      return (
        table.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop
      );
    });
  const offset = await tableOffset();
  await page.addStyleTag({
    content: `.ProseMirror h1 { padding-top: ${Math.ceil(offset) + 0.75 - offset}px !important; }`,
  });
  expect((await tableOffset()) % 1).toBeCloseTo(0.75, 1);
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 20, 200));

  await dragCellsOutside(
    page,
    {
      first: rows.nth(20).locator('td').first(),
      second: rows.nth(19).locator('td').first(),
      last: rows.first().locator('th').first(),
    },
    { y: await pointAboveEditor(page) },
  );
});

test('an upward table drag keeps the row it ends on below the frozen header', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-up-visible-end',
    LONG_TABLE_MARKDOWN,
  );
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 20, 200));

  await dragCellsOutside(
    page,
    {
      first: rows.nth(20).locator('td').first(),
      second: rows.nth(19).locator('td').first(),
      last: rows.nth(10).locator('td').first(),
    },
    { y: await pointAboveEditor(page) },
  );
  await twoFrames(page);

  const header = await boxOf(rows.first().locator('th').first());
  const end = await boxOf(page.locator('.ProseMirror .selectedCell').first());
  expect(end.y + end.height).toBeGreaterThan(header.y + header.height + 1);
});

test('a table drag down the pinned first column selects no column hidden behind it', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-pinned-column',
    TALL_WIDE_TABLE_MARKDOWN,
  );
  const pinned = rows.nth(1).locator('td').first();
  const covered = rows.nth(1).locator('td').nth(1);
  const { width: pinnedWidth } = await boxOf(pinned);
  await page
    .locator('.ProseMirror .tableWrapper')
    .first()
    .evaluate((wrapper, left) => {
      wrapper.scrollLeft = left;
    }, pinnedWidth);
  const pinnedCenter = await centerOf(pinned);
  expect(Math.abs((await centerOf(covered)).x - pinnedCenter.x)).toBeLessThan(pinnedWidth / 2);

  const belowEditor = await pointBelowEditor(page);
  const lastSelected = rows.last().locator('td.selectedCell').first();
  let hiddenColumnCells = 0;
  await page.mouse.move(pinnedCenter.x, pinnedCenter.y);
  await page.mouse.down();
  try {
    for (let step = 1; step < 200 && !(await lastSelected.isVisible()); step++) {
      const approach = pinnedCenter.y + ((belowEditor - pinnedCenter.y) * step) / 8;
      await page.mouse.move(pinnedCenter.x, step <= 8 ? approach : belowEditor - (step % 12));
      hiddenColumnCells += await page
        .locator('.ProseMirror tr > .selectedCell:not(:first-child)')
        .count();
    }
  } finally {
    await page.mouse.up();
  }

  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(30);
  expect(hiddenColumnCells).toBe(0);
});

test('a table drag scrolls down in a column outside the editor box', async ({
  page,
  api,
  workerServer,
}) => {
  await page.setViewportSize({ width: 2200, height: 720 });
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-breakout-column',
    TALL_WIDE_TABLE_MARKDOWN,
  );
  const editorBox = await boxOf(page.locator('.ProseMirror').first());
  const column = 15;
  const firstCell = rows.nth(1).locator('td').nth(column);
  const lastCell = rows.last().locator('td').nth(column);
  expect((await centerOf(firstCell)).x).toBeGreaterThan(editorBox.x + editorBox.width);

  await dragCellsOutside(
    page,
    { first: firstCell, second: rows.nth(2).locator('td').nth(column), last: lastCell },
    { y: await pointBelowEditor(page) },
  );

  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(30);
  await expect(lastCell).toBeInViewport();
});

test('a table drag scrolls past a row taller than the editor', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-tall-row',
    TALL_ROW_TABLE_MARKDOWN,
  );
  const scrollBox = await boxOf(page.locator(SCROLL_SELECTOR));
  const tallRow = await boxOf(rows.nth(2));
  expect(tallRow.height).toBeGreaterThan(scrollBox.height);
  const lastCell = rows.last().locator('td').first();

  await dragCellsOutside(
    page,
    {
      first: rows.nth(1).locator('td').first(),
      second: rows.nth(1).locator('td').nth(1),
      last: lastCell,
    },
    { y: await pointBelowEditor(page) },
  );

  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(4);
  await expect(lastCell).toBeInViewport();
});

test('a table drag reaches a last row that has fewer cells, and a cut there keeps the header', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-short-row',
    SHORT_LAST_ROW_TABLE_MARKDOWN,
  );
  const lastCell = rows.last().locator('td').first();
  await expect(lastCell).toHaveText('Total');

  await dragCellsOutside(
    page,
    {
      first: rows.nth(1).locator('td').nth(2),
      second: rows.nth(2).locator('td').nth(2),
      last: lastCell,
    },
    { y: await pointBelowEditor(page) },
  );

  await expect(lastCell).toBeInViewport();

  await page.keyboard.press('ControlOrMeta+x');
  await expect(lastCell).toHaveText('');
  await expect(rows.first().locator('th')).toHaveText(['Task', 'Owner', 'Status']);
});

test('a Shift-click outside the table does not extend its cell selection', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-shift-click-outside',
    LONG_TABLE_MARKDOWN,
  );
  const selected = page.locator('.ProseMirror .selectedCell');
  await rows.nth(3).locator('td').first().dragTo(rows.nth(5).locator('td').first());
  await expect(selected).toHaveCount(3);

  await page.keyboard.down('Shift');
  await page.locator('.ProseMirror h1').first().click();
  await page.keyboard.up('Shift');
  await twoFrames(page);

  await expect(selected).toHaveText(['Gamma']);
});

test('a table drag down selects a merged cell from its lower half', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-merged-cell',
    LONG_TABLE_MARKDOWN,
  );
  const merged = await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const tableRows = document.querySelectorAll('.ProseMirror .tableWrapper > table > tbody tr');
    const cellPos = (row: number) => {
      const cell = tableRows[row]?.querySelector('td');
      if (!cell) throw new Error('table cell not found');
      return editor.state.doc.resolve(editor.view.posAtDOM(cell, 0)).before();
    };
    editor.commands.setCellSelection({ anchorCell: cellPos(24), headCell: cellPos(25) });
    return editor.commands.mergeCells();
  });
  expect(merged).toBe(true);
  const mergedCell = rows.nth(24).locator('td').first();
  await expect(mergedCell).toHaveAttribute('rowspan', '2');

  await scrollToFrozen(page, await scrollTopPlacingRow(page, 23, 200));
  const start = await centerOf(rows.nth(23).locator('td').first());
  const box = await boxOf(mergedCell);
  const besideTable = box.x - 12;
  await dragAlong(page, [
    start,
    { x: besideTable, y: start.y },
    { x: besideTable, y: box.y + box.height * 0.75 },
  ]);

  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(2);
  await expect(mergedCell).toHaveClass(/selectedCell/);
});

test('a table drag beside body rows ignores the header of a nested table', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-nested-header',
    LONG_TABLE_MARKDOWN,
  );
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    const firstCell = document.querySelector('.ProseMirror th');
    if (!editor || !firstCell) throw new Error('table editor not ready');
    const inFirstCell = editor.view.posAtDOM(firstCell, 0);
    editor.commands.setTextSelection(inFirstCell + 1);
    editor.commands.toggleHeaderRow();
    editor.commands.insertContentAt(inFirstCell, {
      type: 'table',
      content: [
        { type: 'tableRow', content: [{ type: 'tableHeader', content: [{ type: 'paragraph' }] }] },
      ],
    });
  });
  await expect(page.locator('.ProseMirror td th')).toHaveCount(1);
  const scroll = page.locator(SCROLL_SELECTOR);
  await scroll.evaluate((element) => {
    element.scrollTop = 600;
  });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const startCell = rows.filter({ hasText: 'Upsilon' }).locator('td').first();
  const start = await centerOf(startCell);
  const besideTable = (await boxOf(startCell)).x - 12;
  await dragAlong(page, [
    start,
    { x: besideTable, y: start.y },
    { x: besideTable, y: (await boxOf(scroll)).y + 12 },
  ]);

  const selected = page.locator('.ProseMirror .selectedCell');
  await expect(selected.nth(3)).toBeVisible();
  await expect(selected.first()).toBeInViewport();
});

test('one fast move past the bottom edge scrolls a table drag', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-one-move',
    LONG_TABLE_MARKDOWN,
  );
  const start = await centerOf(rows.nth(1).locator('td').first());
  await dragAlong(page, [start, { x: start.x, y: await pointBelowEditor(page) }]);

  await expect(page.locator('.ProseMirror .selectedCell').nth(5)).toBeVisible();
  expect(
    await page.locator(SCROLL_SELECTOR).evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(0);
});

for (const { name, rowsAbove, cellCount } of [
  { name: 'sideways inside a low row', rowsAbove: 0, cellCount: 2 },
  { name: 'down to a low row', rowsAbove: 3, cellCount: 8 },
]) {
  test(`a table drag ${name} does not scroll while the Ask AI card is under the pointer`, async ({
    page,
    api,
    workerServer,
  }) => {
    const rows = await openTableDoc(
      { page, api, workerServer },
      `table-drag-low-row-${cellCount}`,
      LONG_TABLE_MARKDOWN,
    );
    const scroll = page.locator(SCROLL_SELECTOR);
    const lowRow = 15;
    const card = await boxOf(page.getByTestId('ask-ai-composer-card'));
    const lowCenter = await centerOf(rows.nth(lowRow));
    await scroll.evaluate((element, distance) => {
      element.scrollTop += distance;
    }, lowCenter.y - card.y);
    await waitForQuiescence(page, SCROLL_SELECTOR);
    const scrollTop = await scroll.evaluate((element) => element.scrollTop);
    const firstCell = await boxOf(
      rows
        .nth(lowRow - rowsAbove)
        .locator('td')
        .first(),
    );
    const secondCell = await centerOf(rows.nth(lowRow).locator('td').nth(1));
    const overCard = { x: secondCell.x, y: card.y + 8 };
    const cardIsAt = (point: Point) =>
      page.evaluate(
        ({ x, y }) =>
          Boolean(document.elementFromPoint(x, y)?.closest('[data-testid="ask-ai-composer-card"]')),
        point,
      );
    expect(await cardIsAt(overCard)).toBe(true);

    await page.mouse.move(firstCell.x + firstCell.width / 2, firstCell.y + 8);
    await page.mouse.down();
    await page.mouse.move(overCard.x, overCard.y, { steps: 12 });
    await page.mouse.move(overCard.x + 1, overCard.y);
    expect(await cardIsAt(overCard)).toBe(true);
    await page.mouse.up();

    await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(cellCount);
    expect(await scroll.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  });
}

test('a table drag released over a chart does not follow the pointer afterwards', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-release-on-chart',
    TABLE_AND_CHART_MARKDOWN,
  );
  const chart = page.locator('.ok-mermaid-svg svg').first();
  await chart.waitFor({ state: 'visible' });
  const first = await centerOf(rows.nth(1).locator('td').first());
  const second = await centerOf(rows.nth(2).locator('td').first());
  const release = await centerOf(chart);

  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  await page.mouse.move(second.x, second.y, { steps: 4 });
  await page.mouse.move(release.x, release.y, { steps: 4 });
  await page.mouse.up();
  const selected = page.locator('.ProseMirror .selectedCell');
  const atRelease = await selected.allTextContents();
  expect(atRelease.length).toBeGreaterThan(1);
  await page.mouse.move(first.x, first.y - 60, { steps: 6 });
  await twoFrames(page);

  expect(await selected.allTextContents()).toEqual(atRelease);
});

test('a table drag past the right edge of a wide table scrolls it until it selects the last column', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-scroll-right',
    TALL_WIDE_TABLE_MARKDOWN,
  );
  const cells = rows.nth(1).locator('td');
  const lastCell = cells.nth(15);
  const wrapper = await boxOf(page.locator('.ProseMirror .tableWrapper').first());
  await expect(lastCell).not.toBeInViewport();

  await dragCellsOutside(
    page,
    { first: cells.first(), second: cells.nth(1), last: lastCell },
    { x: wrapper.x + wrapper.width + 12 },
  );

  const selected = page.locator('.ProseMirror .selectedCell');
  await expect(selected).toHaveCount(16);
  await expect(selected.first()).toHaveText('R1 C1');
  await expect(selected.last()).toHaveText('R1 C16');
  await expect(lastCell).toBeInViewport();
});

test('a table drag past the left edge of a wide table scrolls back until it selects the first column', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-scroll-left',
    TALL_WIDE_TABLE_MARKDOWN,
  );
  const cells = rows.nth(1).locator('td');
  const wrapper = page.locator('.ProseMirror .tableWrapper').first();
  await wrapper.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  await expect(cells.nth(15)).toBeInViewport();

  await dragCellsOutside(
    page,
    { first: cells.nth(15), second: cells.nth(14), last: cells.first() },
    { x: (await boxOf(wrapper)).x - 12 },
  );

  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(16);
  const firstColumn = await boxOf(cells.first());
  const secondColumn = await boxOf(cells.nth(1));
  expect(secondColumn.x).toBeGreaterThanOrEqual(firstColumn.x + firstColumn.width - 2);
});

test('a table drag beside a wide table selects the frozen header at its height', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-beside-header',
    TALL_WIDE_TABLE_MARKDOWN,
  );
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 12, 200));
  const cells = rows.nth(12).locator('td');
  const header = rows.first().locator('th');
  const wrapper = await boxOf(page.locator('.ProseMirror .tableWrapper').first());

  await dragCellsOutside(
    page,
    { first: cells.first(), second: cells.nth(1), last: header.nth(15) },
    { x: wrapper.x + wrapper.width + 12, y: (await centerOf(header.first())).y },
  );

  await expect(header.and(page.locator('.selectedCell'))).toHaveCount(16);
});

test('a right-to-left table drag past the left edge selects each column as it scrolls into view', async ({
  page,
  api,
  workerServer,
}) => {
  const rows = await openTableDoc(
    { page, api, workerServer },
    'table-drag-right-to-left',
    TALL_WIDE_TABLE_MARKDOWN,
  );
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
  });
  const cells = rows.nth(1).locator('td');
  const middleCell = cells.nth(10);
  await expect(middleCell).not.toBeInViewport();
  expect((await centerOf(cells.nth(1))).x).toBeLessThan((await centerOf(cells.first())).x);
  const wrapper = await boxOf(page.locator('.ProseMirror .tableWrapper').first());

  await dragCellsOutside(
    page,
    { first: cells.first(), second: cells.nth(1), last: middleCell },
    { x: wrapper.x - 12 },
  );

  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(11);
  await expect(middleCell).toBeInViewport();
});

test('a selected row scrolled beneath the frozen header does not tint it', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-cell-selection', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-cell-selection.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const headerHeight = await page.evaluate(
    () =>
      (
        document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLElement
      ).getBoundingClientRect().height,
  );
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 200));
  await dragSelectCells(page, 8, 0, 3);
  await expect(page.locator('.ProseMirror .selectedCell')).toHaveCount(4);
  const clearHeader = await cellInnerCornerPixel(page, 0, 2);

  await scrollToFrozen(page, await scrollTopPlacingRow(page, 8, 0));
  const rowTop = await page.evaluate(
    () =>
      (
        document.querySelectorAll('.ProseMirror .tableWrapper > table > tbody tr')[8] as HTMLElement
      ).getBoundingClientRect().top,
  );
  const { header } = await readHeaderAndBubbleMenu(page);
  expect(rowTop).toBeLessThan(header.bottom - headerHeight / 2);
  const overSelectedRow = await cellInnerCornerPixel(page, 0, 2);
  await page.screenshot({ path: testInfo.outputPath('selected-row-under-frozen-header.png') });
  expectSameColor(overSelectedRow, clearHeader);
});

test('a selected cell scrolled beneath the sticky first column does not tint it', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-col-cell-selection', markdown: WIDE_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-col-cell-selection.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  for (const colIndex of [5, 4, 3, 2, 1, 0]) {
    const border = await hoverHeaderBorder(page, colIndex);
    await page.mouse.down();
    await page.mouse.move(border.x + 70, border.y, { steps: 6 });
    await page.mouse.up();
    await twoFrames(page);
  }
  await waitForQuiescence(page, SCROLL_SELECTOR);

  await dragSelectCells(page, 2, 1, 2);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(
          (
            document.querySelectorAll(
              '.ProseMirror .tableWrapper > table > tbody tr',
            )[2] as HTMLTableRowElement
          ).cells,
        ).map((cell) => cell.classList.contains('selectedCell')),
      ),
    )
    .toEqual([false, true, true, false, false, false, false]);
  await page.mouse.move(5, 5);
  const clearStickyCell = await cellInnerCornerPixel(page, 2, 0);
  const tintedCell = await cellInnerCornerPixel(page, 2, 1);
  const untintedCell = await cellInnerCornerPixel(page, 3, 1);
  expect(
    Math.max(...tintedCell.map((value, channel) => Math.abs(value - untintedCell[channel]))),
  ).toBeGreaterThanOrEqual(6);

  const scrolled = await page.evaluate(() => {
    const wrapper = document.querySelector('.ProseMirror .tableWrapper') as HTMLElement;
    wrapper.scrollLeft = 80;
    return wrapper.scrollLeft;
  });
  expect(scrolled).toBeGreaterThan(20);
  await twoFrames(page);
  const covered = await page.evaluate(() => {
    const row = document.querySelectorAll(
      '.ProseMirror .tableWrapper > table > tbody tr',
    )[2] as HTMLTableRowElement;
    const sticky = row.cells[0].getBoundingClientRect();
    const selected = row.cells[1].getBoundingClientRect();
    const probeX = Math.round(sticky.right - 6);
    return selected.left < probeX && probeX < selected.right;
  });
  expect(covered).toBe(true);
  const overSelectedCell = await cellInnerCornerPixel(page, 2, 0);
  await page.screenshot({ path: testInfo.outputPath('selected-cell-under-sticky-column.png') });
  expectSameColor(overSelectedCell, clearStickyCell);
});

test('the bubble menu stays off the frozen header and hides under it', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-bubble-menu', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-bubble-menu.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const word = page
    .locator('.ProseMirror .tableWrapper > table > tbody tr')
    .nth(12)
    .locator('td p');
  await word.first().dblclick({ position: { x: 6, y: 6 } });
  const menu = page.getByTestId('bubble-menu-bar');
  await expect(menu).toBeVisible();

  const headerHeight = await page.evaluate(
    () =>
      (
        document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLElement
      ).getBoundingClientRect().height,
  );
  await scrollToFrozen(page, await scrollTopPlacingRow(page, 12, headerHeight + 12));
  await expect
    .poll(async () => {
      const { header, menu } = await readHeaderAndBubbleMenu(page);
      return menu !== null && (menu.top >= header.bottom - 0.5 || menu.bottom <= header.top + 0.5);
    })
    .toBe(true);
  await page.screenshot({ path: testInfo.outputPath('bubble-menu-below-frozen-header.png') });

  await scrollToFrozen(page, await scrollTopPlacingRow(page, 12, 0));
  await expect.poll(async () => (await readHeaderAndBubbleMenu(page)).menu).toBeNull();
});

test('a document height change keeps the frozen header on its existing animations', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([{ name: 'frozen-hdr-long-grow', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-grow.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const before = await scrollAndReadFreeze(page, 260);
  expect(before.frozen).toBe(true);

  const scrollHeightGrowth = await page.evaluate(async (sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const cells = Array.from(
      (
        document.querySelector(
          '.ProseMirror .tableWrapper > table > tbody tr',
        ) as HTMLTableRowElement
      ).cells,
    );
    (window as unknown as { __okHeaderAnimations?: Animation[][] }).__okHeaderAnimations =
      cells.map((cell) => cell.getAnimations({ subtree: true }));
    const heightBefore = scrollEl.scrollHeight;
    const spacer = document.createElement('div');
    spacer.style.height = '600px';
    document.querySelector('.ProseMirror')?.parentElement?.append(spacer);
    await new Promise((r) => setTimeout(r, 250));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return scrollEl.scrollHeight - heightBefore;
  }, SCROLL_SELECTOR);
  expect(scrollHeightGrowth).toBeGreaterThanOrEqual(600);

  const after = await scrollAndReadFreeze(page, 300);
  expect(after.frozen).toBe(true);
  expect(after.pinErrorPx).toBeLessThan(2);
  const sameAnimations = await page.evaluate(() => {
    const saved = (window as unknown as { __okHeaderAnimations: Animation[][] })
      .__okHeaderAnimations;
    const cells = Array.from(
      (
        document.querySelector(
          '.ProseMirror .tableWrapper > table > tbody tr',
        ) as HTMLTableRowElement
      ).cells,
    );
    return cells.every((cell, i) => {
      const current = cell.getAnimations({ subtree: true });
      const prior = saved[i] ?? [];
      return (
        current.length > 0 &&
        current.length === prior.length &&
        current.every((animation) => prior.includes(animation))
      );
    });
  });
  expect(sameAnimations).toBe(true);
});

test('a window resize round trip leaves an on-screen frozen header pinned under the tab row', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await page.setViewportSize({ width: 1512, height: 656 });
  await api.seedDocs([{ name: 'frozen-hdr-resize', markdown: TWO_TABLE_TRACKER_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-resize.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await showTable(page, 1);
  const readSecondTable = (scroll: boolean) =>
    page.evaluate(
      ({ sel, scroll }) =>
        new Promise<{ shiftPx: number; pinErrorPx: number }>((resolve) => {
          const scrollEl = document.querySelector(sel) as HTMLElement;
          const table = document.querySelectorAll<HTMLTableElement>(
            '.ProseMirror .tableWrapper > table',
          )[1];
          if (scroll)
            scrollEl.scrollTo({
              top:
                scrollEl.scrollTop +
                table.getBoundingClientRect().top -
                scrollEl.getBoundingClientRect().top +
                300,
              behavior: 'instant' as ScrollBehavior,
            });
          const started = performance.now();
          const tick = (): void => {
            const cell = table.tBodies[0].rows[0].cells[0];
            const transform = getComputedStyle(cell).transform;
            const shiftPx = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m42;
            const expectedTop = scrollEl.getBoundingClientRect().top;
            const pinErrorPx = Math.abs(cell.getBoundingClientRect().top - expectedTop);
            if (pinErrorPx < 2 || performance.now() - started > 3_000) {
              resolve({ shiftPx, pinErrorPx });
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      { sel: SCROLL_SELECTOR, scroll },
    );
  const before = await readSecondTable(true);
  expect(before.shiftPx).toBeGreaterThan(0.5);
  expect(before.pinErrorPx).toBeLessThan(2);

  await page.setViewportSize({ width: 1000, height: 656 });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await page.setViewportSize({ width: 1512, height: 656 });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const after = await readSecondTable(false);
  await page.screenshot({ path: testInfo.outputPath('after-resize.png') });
  expect(after.shiftPx).toBeGreaterThan(0.5);
  expect(after.pinErrorPx).toBeLessThan(2);
});

test('a browser that rejects ViewTimeline construction still pins the header', async ({
  page,
  api,
  workerServer,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as { ViewTimeline?: unknown; __okViewTimelineThrows: number };
    w.__okViewTimelineThrows = 0;
    w.ViewTimeline = class {
      constructor() {
        w.__okViewTimelineThrows++;
        throw new TypeError('ViewTimeline is not supported');
      }
    };
  });
  await api.seedDocs([{ name: 'frozen-hdr-long-vt-reject', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-vt-reject.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const state = await scrollAndReadFreeze(page, 260);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  const throws = await page.evaluate(
    () => (window as unknown as { __okViewTimelineThrows: number }).__okViewTimelineThrows,
  );
  expect(throws).toBe(1);
});

test('header row stays pinned on deep scroll and releases past the table', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-long-3', markdown: LONG_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-long-3.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const state = await scrollAndReadFreeze(page, 620);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  await page.screenshot({ path: testInfo.outputPath('frozen-deep.png') });

  await page.evaluate((sel) => {
    const el = document.querySelector(sel) as HTMLElement | null;
    el?.scrollTo({ top: 5_000, behavior: 'instant' as ScrollBehavior });
  }, SCROLL_SELECTOR);
  await page.waitForFunction(
    () => {
      const table = document.querySelector('.ProseMirror .tableWrapper > table');
      const firstRow = table?.querySelector('tbody tr') as HTMLTableRowElement | null;
      const cell = firstRow?.cells[0];
      if (!table || !firstRow || !cell) return false;
      const maxShift =
        table.getBoundingClientRect().height - firstRow.getBoundingClientRect().height;
      const t = getComputedStyle(cell).transform;
      const shift = t === 'none' ? 0 : new DOMMatrixReadOnly(t).m42;
      return Math.abs(shift - Math.max(0, maxShift)) < 2;
    },
    undefined,
    { timeout: 5_000, polling: 'raf' },
  );
});

test('first column stays pinned during horizontal scroll after column resize', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-wide', markdown: WIDE_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-wide.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  for (const colIndex of [5, 4, 3, 2, 1, 0]) {
    const border = await hoverHeaderBorder(page, colIndex);
    await page.mouse.down();
    await page.mouse.move(border.x + 70, border.y, { steps: 6 });
    await page.mouse.up();
    await twoFrames(page);
  }
  const cellCenter = await page.evaluate(() => {
    const row = document
      .querySelector('.ProseMirror .tableWrapper > table > tbody')
      ?.querySelectorAll('tr')[2] as HTMLTableRowElement | undefined;
    const r = row?.cells[1]?.getBoundingClientRect();
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  });
  if (cellCenter) await page.mouse.move(cellCenter.x, cellCenter.y);
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const sticky = await page.evaluate(() => {
    const wrapper = document.querySelector('.tableWrapper') as HTMLElement | null;
    if (!wrapper) return null;
    const row = wrapper.querySelector('table > tbody > tr:nth-child(2)') as HTMLTableRowElement;
    const beforeFirst = row.cells[0].getBoundingClientRect().left;
    const beforeSecond = row.cells[1].getBoundingClientRect().left;
    const overflow = wrapper.scrollWidth - wrapper.clientWidth;
    wrapper.scrollLeft = Math.min(260, overflow);
    return {
      overflow,
      scrollLeft: wrapper.scrollLeft,
      stickyDriftPx: Math.abs(row.cells[0].getBoundingClientRect().left - beforeFirst),
      neighborShiftPx: beforeSecond - row.cells[1].getBoundingClientRect().left,
    };
  });
  expect(sticky).not.toBeNull();
  expect(sticky?.overflow ?? 0).toBeGreaterThan(100);
  expect(sticky?.scrollLeft ?? 0).toBeGreaterThan(100);
  expect(sticky?.stickyDriftPx ?? 99).toBeLessThan(2);
  expect(sticky?.neighborShiftPx ?? 0).toBeGreaterThan(100);
  await twoFrames(page);
  await page.screenshot({ path: testInfo.outputPath('horizontal.png') });
});

test('virtualized long doc: both freezes hold on a 200-row table', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-virtual', markdown: VIRTUALIZED_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-virtual.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'attached' });
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const chunkState = await page.evaluate(() => {
    const wrappers = document.querySelectorAll<HTMLElement>('.ProseMirror .ok-chunk-wrapper');
    const tableChunk = document.querySelector<HTMLElement>(
      '.ProseMirror .tableWrapper.ok-chunk-wrapper',
    );
    const deepRow = document.querySelectorAll<HTMLElement>(
      '.ProseMirror .tableWrapper > table > tbody > tr',
    )[150];
    return {
      total: wrappers.length,
      tableIsChunk: tableChunk != null,
      tableCv: tableChunk ? getComputedStyle(tableChunk).contentVisibility : 'n/a',
      deepRowSkipped: deepRow ? !deepRow.checkVisibility({ contentVisibilityAuto: true }) : null,
    };
  });
  console.log(`[virtualized] ${JSON.stringify(chunkState)}`);
  expect(chunkState.total).toBeGreaterThan(50);
  expect(chunkState.tableIsChunk).toBe(true);
  expect(chunkState.tableCv).toBe('auto');

  const tableDocTop = await page.evaluate((sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const table = document.querySelector('.ProseMirror .tableWrapper > table') as HTMLElement;
    const top =
      scrollEl.scrollTop + table.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
    scrollEl.scrollTo({ top: top - 160, behavior: 'instant' as ScrollBehavior });
    return top;
  }, SCROLL_SELECTOR);
  await twoFrames(page);
  await twoFrames(page);
  for (const colIndex of [4, 3, 2, 1, 0]) {
    const border = await hoverHeaderBorder(page, colIndex);
    await page.mouse.down();
    await page.mouse.move(border.x + 80, border.y, { steps: 6 });
    await page.mouse.up();
    await twoFrames(page);
  }
  await waitForQuiescence(page, SCROLL_SELECTOR);

  const vertical = await scrollAndReadFreeze(page, tableDocTop + 2_000);
  expect(vertical.frozen).toBe(true);
  expect(vertical.pinErrorPx).toBeLessThan(2);
  if (vertical.syncShiftErrorPx !== null) expect(vertical.syncShiftErrorPx).toBeLessThan(1.5);

  const combined = await page.evaluate(() => {
    const wrapper = document.querySelector('.tableWrapper') as HTMLElement | null;
    if (!wrapper) return null;
    const row = wrapper.querySelector('table > tbody > tr:nth-child(5)') as HTMLTableRowElement;
    const headerRow = wrapper.querySelector('table > tbody > tr') as HTMLTableRowElement;
    const beforeFirst = row.cells[0].getBoundingClientRect().left;
    const beforeSecond = row.cells[1].getBoundingClientRect().left;
    const overflow = wrapper.scrollWidth - wrapper.clientWidth;
    wrapper.scrollLeft = Math.min(200, overflow);
    return {
      overflow,
      scrollLeft: wrapper.scrollLeft,
      stickyDriftPx: Math.abs(row.cells[0].getBoundingClientRect().left - beforeFirst),
      neighborShiftPx: beforeSecond - row.cells[1].getBoundingClientRect().left,
      cornerZ: getComputedStyle(headerRow.cells[0]).zIndex,
      headerZ: getComputedStyle(headerRow.cells[1]).zIndex,
    };
  });
  expect(combined).not.toBeNull();
  expect(combined?.overflow ?? 0).toBeGreaterThan(100);
  expect(combined?.stickyDriftPx ?? 99).toBeLessThan(2);
  expect(combined?.neighborShiftPx ?? 0).toBeGreaterThan(100);
  expect(combined?.cornerZ).toBe('4');
  expect(combined?.headerZ).toBe('2');
  await twoFrames(page);
  await page.screenshot({ path: testInfo.outputPath('virtualized-combined.png') });
});

test('the header stays pinned in a prose-heavy document', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  await api.seedDocs([{ name: 'frozen-hdr-prose', markdown: PROSE_ABOVE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-prose.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'attached' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await showTable(page);

  const tableDocTop = await page.evaluate((sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const table = document.querySelector('.ProseMirror .tableWrapper > table') as HTMLElement;
    return (
      scrollEl.scrollTop + table.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top
    );
  }, SCROLL_SELECTOR);

  for (const delta of [120, 320, 520]) {
    const state = await scrollAndReadFreeze(page, tableDocTop + delta);
    expect(state.frozen).toBe(true);
    expect(state.pinErrorPx).toBeLessThan(2);
  }
  await page.screenshot({ path: testInfo.outputPath('prose-above-frozen.png') });
});

async function bodyPixelsAroundPinnedHeader(page: Parameters<typeof test>[1]['page']): Promise<{
  insideHeaderMaxDiff: number;
  belowHeaderMaxDiff: number;
}> {
  const box = await page.evaluate((sel) => {
    const scrollEl = document.querySelector<HTMLElement>(sel);
    const table = document.querySelector<HTMLElement>('.ProseMirror .tableWrapper > table');
    const headerCell = table?.querySelector<HTMLTableRowElement>('tbody tr')?.cells[0];
    if (!scrollEl || !table || !headerCell) throw new Error('no pinned table header to measure');
    const header = headerCell.getBoundingClientRect();
    const tableRect = table.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    const left = Math.ceil(Math.max(tableRect.left, scrollRect.left));
    const right = Math.floor(Math.min(tableRect.right, scrollRect.left + scrollEl.clientWidth));
    return {
      headerTop: header.top,
      headerBottom: header.bottom,
      clip: {
        x: left,
        y: Math.floor(header.top - 8),
        width: right - left,
        height: Math.ceil(header.bottom - header.top) + 128,
      },
    };
  }, SCROLL_SELECTOR);
  const shown = (await page.screenshot({ clip: box.clip })).toString('base64');
  const hideBodyContent = await page.addStyleTag({
    content:
      '.ProseMirror .tableWrapper > table > tbody > tr:not(:first-child) > :is(td, th) > * { visibility: hidden !important; }',
  });
  await twoFrames(page);
  const hidden = (await page.screenshot({ clip: box.clip })).toString('base64');
  await hideBodyContent.evaluate((style) => style.remove());
  await twoFrames(page);
  return page.evaluate(
    async ({ shown, hidden, box }) => {
      const decode = async (png: string): Promise<ImageData> => {
        const img = new Image();
        img.src = `data:image/png;base64,${png}`;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      };
      const a = await decode(shown);
      const b = await decode(hidden);
      const scale = a.width / box.clip.width;
      const maxDiff = (fromCss: number, toCss: number): number => {
        const from = Math.ceil((fromCss - box.clip.y) * scale);
        const to = Math.min(Math.floor((toCss - box.clip.y) * scale), a.height);
        let max = 0;
        for (let y = Math.max(from, 0); y < to; y++) {
          for (let x = 0; x < a.width; x++) {
            const i = (y * a.width + x) * 4;
            for (let c = 0; c < 3; c++)
              max = Math.max(max, Math.abs(a.data[i + c] - b.data[i + c]));
          }
        }
        return max;
      };
      return {
        insideHeaderMaxDiff: maxDiff(box.headerTop - 8, box.headerBottom),
        belowHeaderMaxDiff: maxDiff(box.headerBottom + 4, box.clip.y + box.clip.height),
      };
    },
    { shown, hidden, box },
  );
}

for (const deviceScaleFactor of [1, 2]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test.describe(`at device scale ${deviceScaleFactor} in the ${colorScheme} theme`, () => {
      test.use({ deviceScaleFactor, colorScheme });

      test('body text never shows through the pinned header edges', async ({
        page,
        api,
        workerServer,
      }) => {
        const doc = `frozen-hdr-edges-${deviceScaleFactor}x-${colorScheme}`;
        await api.seedDocs([{ name: doc, markdown: PROSE_ABOVE_MARKDOWN }]);
        await page.goto(`${workerServer.baseURL}/#/${doc}.md`);
        await waitForActiveProviderSynced(page);
        await page.locator('table').first().waitFor({ state: 'attached' });
        await waitForQuiescence(page, SCROLL_SELECTOR);
        await expect
          .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')))
          .toBe(colorScheme === 'dark');
        await expect(page.locator('.ok-agent-insert-flash')).toHaveCount(0);
        await showTable(page);

        const tableDocTop = await page.evaluate((sel) => {
          const scrollEl = document.querySelector<HTMLElement>(sel);
          const table = document.querySelector<HTMLElement>('.ProseMirror .tableWrapper > table');
          if (!scrollEl || !table) throw new Error('no table in the editor scroll container');
          return (
            scrollEl.scrollTop +
            table.getBoundingClientRect().top -
            scrollEl.getBoundingClientRect().top
          );
        }, SCROLL_SELECTOR);

        for (let step = 0; step < 12; step++) {
          const top = Math.round(tableDocTop + 300 + step * 2.5);
          await page.evaluate(
            ({ sel, top }) =>
              document.querySelector<HTMLElement>(sel)?.scrollTo({
                top,
                behavior: 'instant' as ScrollBehavior,
              }),
            { sel: SCROLL_SELECTOR, top },
          );
          await page.waitForFunction(
            ({ sel }) => {
              const scrollEl = document.querySelector<HTMLElement>(sel);
              const cell = document.querySelector<HTMLTableRowElement>(
                '.ProseMirror .tableWrapper > table > tbody tr',
              )?.cells[0];
              if (!scrollEl || !cell) return false;
              const pinnedTop = scrollEl.getBoundingClientRect().top;
              return Math.abs(cell.getBoundingClientRect().top - pinnedTop) < 2;
            },
            { sel: SCROLL_SELECTOR },
            { timeout: 5_000, polling: 'raf' },
          );
          await twoFrames(page);
          const pixels = await bodyPixelsAroundPinnedHeader(page);
          expect(
            pixels.belowHeaderMaxDiff,
            `no body text found below the header at scrollTop ${top}`,
          ).toBeGreaterThan(100);
          expect(
            pixels.insideHeaderMaxDiff,
            `body text shows inside the pinned header at scrollTop ${top}`,
          ).toBeLessThanOrEqual(8);
        }
      });
    });
  }
}

const MANY_TABLES_MARKDOWN = `# Quarterly Review

${Array.from(
  { length: 15 },
  (_, t) => `## Region ${t + 1}

${Array.from({ length: 3 }, (_, p) => `Region ${t + 1} summary paragraph ${p + 1}, long enough to wrap at a narrower editor width and push the next table down.`).join('\n\n')}

| Metric | One | Two | Three | Four |
|--------|-----|-----|-------|------|
${Array.from({ length: 10 }, (_, r) => `| Row-${t + 1}-${r + 1} | ${r} | ${r * 2} | ${r * 3} | ${r * 4} |`).join('\n')}`,
).join('\n\n')}
`;

test('an editor width change lays out once, not once per table in a skipped chunk', async ({
  page,
  api,
  workerServer,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await api.seedDocs([{ name: 'frozen-hdr-many', markdown: MANY_TABLES_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-many.md`);
  await waitForActiveProviderSynced(page);
  await page.locator('table').first().waitFor({ state: 'attached' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  await twoFrames(page);

  const skippedTables = await page.evaluate(
    () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('.ProseMirror .tableWrapper > table'),
      ).filter((table) => !table.checkVisibility({ contentVisibilityAuto: true })).length,
  );
  expect(skippedTables).toBeGreaterThanOrEqual(10);

  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('window.__activeEditor not set');
    const PluginCtor = editor.state.plugins[0].constructor as new (spec: object) => never;
    editor.registerPlugin(new PluginCtor({}));
  });
  await twoFrames(page);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const layoutCount = async (): Promise<number> => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return metrics.find((m) => m.name === 'LayoutCount')?.value ?? Number.NaN;
  };

  const before = await layoutCount();
  await page.evaluate(
    (sel) =>
      new Promise<void>((resolve) => {
        const scrollEl = document.querySelector(sel) as HTMLElement;
        scrollEl.style.width = `${scrollEl.clientWidth - 240}px`;
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      }),
    SCROLL_SELECTOR,
  );
  const layouts = (await layoutCount()) - before;
  await cdp.detach();
  expect(layouts, `one width change ran ${layouts} layouts`).toBeLessThan(skippedTables / 2);

  const misplacedBars = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('.ProseMirror .tableWrapper')).flatMap(
      (wrapper, index) => {
        const controls = Array.from(
          document.querySelectorAll<HTMLElement>('.ok-table-insert-controls'),
        )[index];
        const table = wrapper.getBoundingClientRect();
        const column = controls?.querySelector('.ok-table-insert-column')?.getBoundingClientRect();
        const row = controls?.querySelector('.ok-table-insert-row')?.getBoundingClientRect();
        if (!column || !row) return [`table ${index}: no insert bars`];
        const errors = {
          columnLeft: column.left - table.right,
          columnTop: column.top - table.top,
          columnHeight: column.height - table.height,
          rowLeft: row.left - table.left,
          rowTop: row.top - table.bottom,
          rowWidth: row.width - table.width,
        };
        return Object.entries(errors)
          .filter(([, delta]) => Math.abs(delta) > 1)
          .map(([edge, delta]) => `table ${index}: ${edge} off by ${delta}px`);
      },
    ),
  );
  expect(misplacedBars).toEqual([]);
});

const ACCORDION_TABLE_MARKDOWN = LONG_TABLE_MARKDOWN.replace(
  '| Metric | Count |',
  '<Accordion title="Metrics" defaultOpen>\n\n| Metric | Count |',
).replace('\n\n## Notes', '\n\n</Accordion>\n\n## Notes');

async function scrollIntoAccordionTable(
  page: Parameters<typeof test>[1]['page'],
): Promise<Awaited<ReturnType<typeof scrollAndReadFreeze>>> {
  await page.locator('.accordion table').first().waitFor({ state: 'visible' });
  await waitForQuiescence(page, SCROLL_SELECTOR);
  const top = await page.evaluate((sel) => {
    const scrollEl = document.querySelector(sel) as HTMLElement;
    const table = document.querySelector('.ProseMirror .accordion .tableWrapper > table');
    if (!table) return Number.NaN;
    const offset = table.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
    return Math.round(scrollEl.scrollTop + offset + 200);
  }, SCROLL_SELECTOR);
  expect(top).not.toBeNaN();
  return scrollAndReadFreeze(page, top);
}

const headerTimelineKinds = (page: Parameters<typeof test>[1]['page']) =>
  page.evaluate(() => {
    const cell = (
      document.querySelector('.ProseMirror .tableWrapper > table > tbody tr') as HTMLTableRowElement
    ).cells[0];
    return cell.getAnimations().map((animation) => animation.timeline?.constructor.name ?? 'none');
  });

test('a table inside an accordion freezes on the compositor like any other', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([{ name: 'frozen-hdr-accordion', markdown: ACCORDION_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-accordion.md`);
  await waitForActiveProviderSynced(page);
  const state = await scrollIntoAccordionTable(page);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  expect(await headerTimelineKinds(page)).toEqual(['ViewTimeline', 'ViewTimeline']);
});

test('a table inside another scroll container still pins its header', async ({
  page,
  api,
  workerServer,
}) => {
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '.accordion { overflow: hidden !important; }';
      document.head.append(style);
    });
  });
  await api.seedDocs([{ name: 'frozen-hdr-nested-scroller', markdown: ACCORDION_TABLE_MARKDOWN }]);
  await page.goto(`${workerServer.baseURL}/#/frozen-hdr-nested-scroller.md`);
  await waitForActiveProviderSynced(page);
  const state = await scrollIntoAccordionTable(page);
  expect(state.frozen).toBe(true);
  expect(state.pinErrorPx).toBeLessThan(2);
  if (state.syncShiftErrorPx !== null) expect(state.syncShiftErrorPx).toBeLessThan(1.5);
  expect(await headerTimelineKinds(page)).not.toContain('ViewTimeline');
});
