import { PREVIEW_THEME_TOKENS } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { cssColorToHex } from './css-color-to-hex';
import { THEME_COLOR_PROPERTIES } from './theme-color-properties';

test('a CSS Color 4 color keeps its alpha when it becomes a hex color', () => {
  expect(cssColorToHex('oklch(1 0 0)', { alpha: true })).toBe('#ffffffff');
  expect(cssColorToHex('color(srgb 1 0 0 / 0.5)', { alpha: true })).toBe('#ff000080');
});

test('the registered theme color tokens accept both preview mode values', () => {
  const invalid = PREVIEW_THEME_TOKENS.filter(
    (token) =>
      THEME_COLOR_PROPERTIES.includes(token.name) &&
      (!CSS.supports('color', token.light) || !CSS.supports('color', token.dark)),
  ).map((token) => token.name);
  expect(invalid).toEqual([]);
});
