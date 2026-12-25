import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  DEFAULT_CUSTOM_SCHEME,
  defaultThemeTokens,
  generateColorThemesCss,
  relativeLuminance,
  resolveColorTheme,
  savedThemeScheme,
  savedThemesForAppearance,
  storedSlotIds,
} from './color-themes';

const here = dirname(fileURLToPath(import.meta.url));
test('a theme missing from the live list falls back to the built-in one, then to Default', () => {
  expect(resolveColorTheme('dracula').id).toBe('dracula');
  expect(resolveColorTheme('not-a-theme').id).toBe('default');
  expect(resolveColorTheme('dracula', [])).toMatchObject({ id: 'dracula', kind: 'dark' });
  expect(resolveColorTheme('not-a-theme', [])).toMatchObject({ id: 'default', kind: 'system' });
});

test('the Default swatch shows literal colors of its own mode', () => {
  const light = defaultThemeTokens('light');
  const dark = defaultThemeTokens('dark');
  for (const name of ['syntax-string', 'syntax-keyword', 'syntax-atom']) {
    expect([light[name], dark[name]], name).toEqual([expect.any(String), expect.any(String)]);
  }
  for (const name of ['sidebar', 'background', 'primary', 'border']) {
    expect(dark[name], name).not.toBe(light[name]);
  }
  expect(relativeLuminance(light.sidebar ?? '')).toBeGreaterThan(0.5);
  expect(relativeLuminance(dark.sidebar ?? '')).toBeLessThan(0.5);
  expect([...Object.values(light), ...Object.values(dark)].join()).not.toContain('var(');
});

test('color-themes.generated.css is in sync with the registry (run `pnpm run gen:color-themes`)', () => {
  const onDisk = readFileSync(resolve(here, '../color-themes.generated.css'), 'utf8');
  expect(onDisk).toBe(generateColorThemesCss());
});

describe('saved theme variant', () => {
  const palette = (background: string, text: string) => ({
    ...DEFAULT_CUSTOM_SCHEME.palette,
    base00: background,
    base05: text,
  });
  const record = (variant: string, background: string, text: string) => ({
    schemaVersion: 1 as const,
    id: 'saved-dusk',
    etag: '"dusk"',
    scheme: { name: 'Dusk', author: null, variant, palette: palette(background, text) },
    createdAt: '2026-10-01T00:00:00.000Z',
  });

  test('a variant this build does not know is read from the palette', () => {
    expect(savedThemeScheme(record('dim', '#101010', '#f0f0f0').scheme).variant).toBe('dark');
    expect(savedThemeScheme(record('dim', '#f0f0f0', '#101010').scheme).variant).toBe('light');
    expect(savedThemesForAppearance([record('dim', '#101010', '#f0f0f0')])).toEqual([
      expect.objectContaining({
        id: 'saved-dusk',
        kind: 'dark',
        scheme: expect.objectContaining({ variant: 'dark' }),
      }),
    ]);
  });

  test('a known variant is kept even when the palette suggests the other one', () => {
    expect(savedThemeScheme(record('light', '#101010', '#f0f0f0').scheme).variant).toBe('light');
  });
});

describe('storedSlotIds', () => {
  test('an unset appearance stores Default in both slots', () => {
    expect(storedSlotIds(undefined)).toEqual({ light: 'default', dark: 'default' });
  });

  test('each slot keeps its own leaf, even an id no palette matches', () => {
    expect(storedSlotIds({ colorThemeLight: 'saved-gone', colorThemeDark: 'dracula' })).toEqual({
      light: 'saved-gone',
      dark: 'dracula',
    });
  });
});
