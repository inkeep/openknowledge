import { PREVIEW_EMBED_STARTERS } from '@inkeep/openknowledge-core/constants/preview-embed-starters';
import { afterEach, describe, expect, test } from 'vitest';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { fillContrast, rgba } from '../../../tests/foundation/theme-contrast.test-helper';

type Entry = readonly [name: string, value: number];

const STARTER = PREVIEW_EMBED_STARTERS.find(({ id }) => id === 'chart')?.html ?? '';
const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const COLORS = ['red', 'green', 'blue', 'orange', 'purple'];
const COLOR_RULE = `<style>:root{${COLORS.map((color, i) => `--chart-${i + 1}:${color}`).join(';')}}</style>`;

let frame: HTMLIFrameElement | undefined;
afterEach(() => frame?.remove());

async function loadChart(entries?: readonly Entry[]) {
  const html = entries
    ? STARTER.replace(/var data = .*;/, `var data = ${JSON.stringify(entries)};`)
    : STARTER;
  const shown = document.createElement('iframe');
  frame = shown;
  shown.style.width = '600px';
  shown.style.height = '400px';
  shown.srcdoc = COLOR_RULE + html;
  const loaded = new Promise((resolve) => shown.addEventListener('load', resolve, { once: true }));
  document.body.append(shown);
  await loaded;
  const page = shown.contentDocument;
  const view = shown.contentWindow;
  if (!page || !view) throw new Error('the chart did not load');
  return [...page.querySelectorAll<HTMLElement>('#bars div')]
    .map((element) => ({
      box: element.getBoundingClientRect(),
      style: view.getComputedStyle(element),
    }))
    .filter(({ box, style }) => box.height > 0 && rgba(style.backgroundColor)[3] > 0);
}

const drawnBars = async (entries?: readonly Entry[]) =>
  (await loadChart(entries)).map(({ box }) => box);

function shownNumbers(): DOMRect[] {
  const shown = frame?.contentDocument;
  if (!shown) throw new Error('no chart is shown');
  return [...shown.querySelectorAll('#bars div')]
    .filter(({ childElementCount, textContent }) => childElementCount === 0 && textContent)
    .map((number) => {
      const text = shown.createRange();
      text.selectNodeContents(number);
      return text.getBoundingClientRect();
    });
}

describe('the chart from the slash menu', () => {
  test('draws every bar of its own example in proportion to its number', async () => {
    const heights = (await drawnBars()).map(({ height }) => height);
    const perUnit = heights[4] / 80;
    expect(heights).toHaveLength(5);
    for (const [i, value] of [42, 58, 71, 64, 80].entries()) {
      expect(heights[i] / perUnit).toBeCloseTo(value, 0);
    }
  });

  test('draws a line around every bar under a contrast theme, where all of them have the color of the page', async () => {
    await emulateForcedColors('light');
    const bars = await loadChart();
    expect(bars).toHaveLength(5);
    for (const { style } of bars) {
      expect(style.outlineStyle).toBe('solid');
      expect(
        fillContrast(rgba(style.outlineColor), rgba(style.backgroundColor)),
      ).toBeGreaterThanOrEqual(3);
    }
  });

  test('draws a bar for every day of a week', async () => {
    const bars = await drawnBars(WEEK.map((day, i): Entry => [day, 10 + i]));
    expect(bars).toHaveLength(WEEK.length);
  });

  test('keeps the numbers of many bars apart', async () => {
    await drawnBars(Array.from({ length: 20 }, (_, i): Entry => [`${i + 1}`, 41_250 + i]));
    const numbers = shownNumbers();
    expect(numbers).toHaveLength(20);
    for (const [i, number] of numbers.slice(1).entries()) {
      expect(number.left).toBeGreaterThan(numbers[i].right);
    }
  });

  test('sets the numbers of a chart of zeros on its line', async () => {
    await drawnBars([
      ['East', 0],
      ['West', 8],
    ]);
    const [besideARise] = shownNumbers();
    frame?.remove();
    await drawnBars([
      ['East', 0],
      ['West', 0],
    ]);
    const zeros = shownNumbers();
    expect(zeros).toHaveLength(2);
    for (const { bottom } of zeros) expect(bottom).toBeCloseTo(besideARise.bottom, 0);
  });

  test('hangs a fall below the line on which a rise stands', async () => {
    const [rise, fall, small, last] = await drawnBars([
      ['East', 23],
      ['West', -11],
      ['North', 6],
      ['South', -8],
    ]);
    expect(small.bottom).toBeCloseTo(rise.bottom, 0);
    expect(fall.top).toBeCloseTo(rise.bottom, 0);
    expect(last.top).toBeCloseTo(rise.bottom, 0);
    expect(fall.height / rise.height).toBeCloseTo(11 / 23, 1);
  });

  test('lets the largest of several falls reach furthest', async () => {
    const heights = (
      await drawnBars([
        ['Q1', -4],
        ['Q2', -28],
        ['Q3', -14],
      ])
    ).map(({ height }) => height);
    expect(heights[1] / heights[0]).toBeCloseTo(7, 0);
    expect(heights[1] / heights[2]).toBeCloseTo(2, 0);
  });
});
