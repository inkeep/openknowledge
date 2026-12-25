import { expect, test } from 'vitest';
import {
  computeLiveXtermTheme,
  XTERM_DARK_THEME,
  XTERM_LIGHT_THEME,
  xtermThemeForMode,
} from './terminal-theme';

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

test('the palette follows the mode, light until the mode is known, and its text reads at 4.5:1', () => {
  expect(xtermThemeForMode('dark')).toBe(XTERM_DARK_THEME);
  expect(xtermThemeForMode('light')).toBe(XTERM_LIGHT_THEME);
  expect(xtermThemeForMode(undefined)).toBe(XTERM_LIGHT_THEME);
  for (const { foreground, background } of [XTERM_DARK_THEME, XTERM_LIGHT_THEME])
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
});

test('colors the app theme sets replace those of the palette one by one, and the rest stay', () => {
  const tokens: Record<string, string> = {
    '--background': 'rgb(20, 24, 34)',
    '--foreground': 'rgb(220, 224, 234)',
    '--selection-soft': 'rgba(90, 120, 255, 0.3)',
    '--ansi-red': 'rgb(200, 0, 0)',
    '--ansi-bright-green': 'rgb(0, 220, 100)',
  };
  expect(computeLiveXtermTheme('dark', (token) => tokens[token] ?? null)).toEqual({
    ...XTERM_DARK_THEME,
    background: 'rgb(20, 24, 34)',
    cursorAccent: 'rgb(20, 24, 34)',
    foreground: 'rgb(220, 224, 234)',
    cursor: 'rgb(220, 224, 234)',
    selectionBackground: 'rgba(90, 120, 255, 0.3)',
    red: 'rgb(200, 0, 0)',
    brightGreen: 'rgb(0, 220, 100)',
  });
  expect(computeLiveXtermTheme('light', () => null)).toEqual(XTERM_LIGHT_THEME);
});
