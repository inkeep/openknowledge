import { expect, test } from 'vitest';
import { cssColorToHex } from './css-color-to-hex';

test('the terminal keeps the transparency of a color, and window chrome drops it', () => {
  expect(cssColorToHex('rgba(80, 120, 255, 0.18)', { alpha: true })).toBe('#5078ff2e');
  expect(cssColorToHex('rgb(80, 120, 255)', { alpha: true })).toBe('#5078ffff');
  expect(cssColorToHex('rgba(80, 120, 255, 0)', { alpha: true })).toBe('#5078ff00');
  expect(cssColorToHex('rgba(80, 120, 255, 0.18)')).toBe('#5078ff');
});

test('space-separated and single-digit channels convert', () => {
  expect(cssColorToHex('rgb(250 9 250)')).toBe('#fa09fa');
});

test.each(['', 'var(--sidebar)', 'oklch(0.985 0 0)', 'rgb(300, 0, 0)', 'rgb(1, 2)'])(
  'without a canvas "%s" has no hex form',
  (value) => {
    expect(cssColorToHex(value)).toBeNull();
  },
);
