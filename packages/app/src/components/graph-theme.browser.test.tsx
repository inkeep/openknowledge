import { render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { COLOR_THEME_ATTRIBUTE } from '@/lib/use-apply-config-color-theme';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { fillContrast, rgba } from '../../tests/foundation/theme-contrast.test-helper';
import { useGraphPalette } from './graph-theme';

withAppStylesheet();

function Palette() {
  const palette = useGraphPalette();
  const { background, primary, clusters, foreground, muted } = palette;
  return (
    <>
      <output data-testid="palette">{[primary, ...clusters].join(' ')}</output>
      <output data-testid="page and words">{[background, foreground, muted].join(' ')}</output>
    </>
  );
}

const colorsOf = (testId: string) =>
  (screen.getByTestId(testId).textContent ?? '').split(' ').map(rgba);

afterEach(() => {
  const root = document.documentElement;
  root.removeAttribute(COLOR_THEME_ATTRIBUTE);
  root.style.removeProperty('--primary');
  root.style.removeProperty('--chart-1');
});

test('an open graph takes the new theme colors as authored when the theme changes, however faint', async () => {
  const root = document.documentElement;
  root.style.setProperty('--primary', '#112233');
  root.style.setProperty('--chart-1', '#445566');
  render(<Palette />);
  expect(screen.getByTestId('palette').textContent).toContain('#112233');
  expect(screen.getByTestId('palette').textContent).toContain('#445566');

  root.style.setProperty('--primary', '#ffe0cc');
  root.style.setProperty('--chart-1', '#cce0ff');
  root.setAttribute(COLOR_THEME_ATTRIBUTE, 'graph-palette-test');

  await expect.poll(() => screen.getByTestId('palette').textContent).toContain('#ffe0cc');
  expect(screen.getByTestId('palette').textContent).toContain('#cce0ff');
});

function expectVisibleGraph() {
  const [page, ...words] = colorsOf('page and words');
  for (const text of words) expect(fillContrast(text, page)).toBeGreaterThanOrEqual(4.5);
  for (const drawn of colorsOf('palette'))
    expect(fillContrast(drawn, page)).toBeGreaterThanOrEqual(3);
}

test.each([
  ['light', undefined],
  ['dark', undefined],
  ['light', 'dracula'],
] as const)(
  'a graph opened under a %s contrast theme stands out from the page, with the color theme %s',
  async (scheme, colorTheme) => {
    if (colorTheme) document.documentElement.setAttribute(COLOR_THEME_ATTRIBUTE, colorTheme);
    await emulateForcedColors(scheme);
    render(<Palette />);
    expectVisibleGraph();
  },
);

test('an open graph takes the colors of a contrast theme as soon as it is switched on', async () => {
  expect(document.documentElement).not.toHaveClass('dark');
  render(<Palette />);
  const colors = () => screen.getByTestId('palette').textContent;
  const before = colors();

  await emulateForcedColors('light');

  await expect.poll(colors).not.toBe(before);
  expectVisibleGraph();
});
