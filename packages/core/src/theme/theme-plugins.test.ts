import { describe, expect, test } from 'vitest';
import { BASE16_SLOTS, type Base16Scheme, base16ToTokens, contrastRatio } from './base16.ts';
import {
  colorThemeMode,
  deriveSavedThemeId,
  deriveSavedThemeName,
  generateColorThemesCss,
  isDarkTheme,
  parseSavedThemeId,
  renderThemeBlock,
  resolveColorThemeSelection,
  resolveModePreference,
  resolveThemePlugin,
  SAVED_THEME_ID_PREFIX,
  THEME_ID_PATTERN,
  THEME_PLUGIN_IDS,
  THEME_PLUGINS,
} from './theme-plugins.ts';

const NON_STATIC = new Set(['default']);

const HEX = /^#[0-9a-f]{6}$/;

const AVATAR_COLORS = ['avatar-1', 'avatar-2', 'avatar-3', 'avatar-4', 'avatar-5', 'avatar-6'];

const MID_TONE_SCHEME: Base16Scheme = {
  name: 'Mid tone',
  variant: 'dark',
  palette: {
    base00: '#4b5563',
    base01: '#1e293b',
    base02: '#334155',
    base03: '#64748b',
    base04: '#94a3b8',
    base05: '#e2e8f0',
    base06: '#f1f5f9',
    base07: '#f8fafc',
    base08: '#e5534b',
    base09: '#db8d3f',
    base0A: '#d29922',
    base0B: '#3fb950',
    base0C: '#22d3ee',
    base0D: '#93c5fd',
    base0E: '#a78bfa',
    base0F: '#c2703f',
  },
};

const LIGHT_MID_TONE_SCHEME: Base16Scheme = {
  name: 'Light mid tone',
  variant: 'light',
  palette: {
    base00: '#7c7c7c',
    base01: '#858585',
    base02: '#909090',
    base03: '#5a5a5a',
    base04: '#444444',
    base05: '#2e2e2e',
    base06: '#222222',
    base07: '#111111',
    base08: '#b91c1c',
    base09: '#c2410c',
    base0A: '#a16207',
    base0B: '#15803d',
    base0C: '#0e7490',
    base0D: '#1d4ed8',
    base0E: '#7e22ce',
    base0F: '#9a3412',
  },
};

function avatarColors(label: string, tokens: Record<string, string>): string[] {
  return AVATAR_COLORS.map((name) => {
    expect(tokens[name], `${label} ${name}`).toEqual(expect.stringMatching(HEX));
    return tokens[name];
  });
}

describe('THEME_PLUGINS registry', () => {
  test('default is first and the only system-kind (non-static) theme', () => {
    expect(THEME_PLUGINS[0]?.id).toBe('default');
    expect(THEME_PLUGINS[0]?.scheme).toBeUndefined();
    const systemThemes = THEME_PLUGINS.filter((t) => t.kind === 'system');
    expect(systemThemes.map((t) => t.id)).toEqual(['default']);
  });

  test('every static theme carries a full base16 scheme + a toTokens behavior', () => {
    for (const theme of THEME_PLUGINS) {
      if (NON_STATIC.has(theme.id)) continue;
      expect(['dark', 'light']).toContain(theme.kind);
      expect(theme.kind, theme.id).toBe(theme.scheme?.variant);
      expect(theme.scheme).toBeDefined();
      expect(typeof theme.toTokens).toBe('function');
      const palette = theme.scheme?.palette;
      expect(Object.keys(palette ?? {}).sort()).toEqual([...BASE16_SLOTS].sort());
      for (const slot of BASE16_SLOTS) {
        expect(palette?.[slot], `${theme.id}.${slot}`).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
  });

  test('ids are unique', () => {
    const ids = THEME_PLUGINS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('no built-in id begins with the reserved saved-theme prefix', () => {
    for (const theme of THEME_PLUGINS) {
      expect(theme.id.startsWith(SAVED_THEME_ID_PREFIX), theme.id).toBe(false);
    }
  });
});

describe('deriveSavedThemeName', () => {
  test('keeps the display name and derives a natural id from punctuation and spaces', () => {
    expect(deriveSavedThemeName("  John's theme  ")).toEqual({
      ok: true,
      name: "John's theme",
      stem: 'johns-theme',
      id: 'saved-johns-theme',
    });
    expect(deriveSavedThemeName('John’s theme')).toMatchObject({
      ok: true,
      stem: 'johns-theme',
      id: 'saved-johns-theme',
    });
  });

  test('folds Latin diacritics into an ASCII filename id', () => {
    expect(deriveSavedThemeName('Café Noir')).toEqual({
      ok: true,
      name: 'Café Noir',
      stem: 'cafe-noir',
      id: 'saved-cafe-noir',
    });
  });

  test('gives non-ASCII and overlong names stable ids within the grammar', () => {
    const nonAscii = deriveSavedThemeName('夜空 🌙');
    const overlong = deriveSavedThemeName('This is a particularly long custom theme name');
    expect(nonAscii).toMatchObject({ ok: true, name: '夜空 🌙' });
    expect(overlong).toMatchObject({
      ok: true,
      name: 'This is a particularly long custom theme name',
    });
    if (nonAscii.ok) expect(THEME_ID_PATTERN.test(nonAscii.id)).toBe(true);
    if (overlong.ok) expect(THEME_ID_PATTERN.test(overlong.id)).toBe(true);
    expect(deriveSavedThemeName('夜空 🌙')).toEqual(nonAscii);
    expect(deriveSavedThemeName('This is a particularly long custom theme name')).toEqual(overlong);
  });

  test('refuses only an empty display name', () => {
    expect(deriveSavedThemeName('   ')).toEqual({ ok: false, code: 'empty' });
  });
});

describe('deriveSavedThemeId', () => {
  test('prefixes the stem and stays inside the theme-id grammar', () => {
    const result = deriveSavedThemeId('midnight');
    expect(result).toEqual({ ok: true, id: 'saved-midnight' });
    if (result.ok) expect(THEME_ID_PATTERN.test(result.id)).toBe(true);
  });

  test('refuses an over-length stem with a distinct code rather than truncating', () => {
    const stem = 'a'.repeat(27);
    expect(deriveSavedThemeId(stem)).toEqual({ ok: false, code: 'too-long' });
    expect(deriveSavedThemeId('a'.repeat(26))).toEqual({ ok: true, id: `saved-${'a'.repeat(26)}` });
  });

  test('refuses characters outside the grammar rather than rewriting them', () => {
    for (const stem of ['My Theme', 'café', 'sub/dir', 'UPPER']) {
      expect(deriveSavedThemeId(stem)).toEqual({ ok: false, code: 'invalid-chars' });
    }
  });

  test('refuses an empty stem', () => {
    expect(deriveSavedThemeId('')).toEqual({ ok: false, code: 'empty' });
  });

  test('a stem that already carries the prefix doubles it, unambiguously', () => {
    expect(deriveSavedThemeId('saved-theme')).toEqual({ ok: true, id: 'saved-saved-theme' });
  });
});

describe('parseSavedThemeId', () => {
  test('recovers the stem from a well-formed saved-theme id (round-trips deriveSavedThemeId)', () => {
    for (const stem of ['midnight', 'a', 'my-theme', 'saved-theme', 'a'.repeat(26)]) {
      const derived = deriveSavedThemeId(stem);
      expect(derived.ok).toBe(true);
      if (derived.ok) expect(parseSavedThemeId(derived.id)).toEqual({ ok: true, stem });
    }
  });

  test('refuses a built-in id (no reserved prefix)', () => {
    for (const id of ['dracula', 'default', 'catppuccin-latte']) {
      expect(parseSavedThemeId(id)).toEqual({ ok: false });
    }
  });

  test('refuses a bare prefix with an empty stem', () => {
    expect(parseSavedThemeId('saved-')).toEqual({ ok: false });
  });

  test('refuses an id outside the grammar', () => {
    for (const id of ['saved-My Theme', 'saved-sub/dir', '', `saved-${'a'.repeat(27)}`]) {
      expect(parseSavedThemeId(id)).toEqual({ ok: false });
    }
  });
});

describe('built-in id list derives from the registry', () => {
  test('THEME_PLUGIN_IDS is exactly the registry ids, in order', () => {
    expect([...THEME_PLUGIN_IDS]).toEqual(THEME_PLUGINS.map((t) => t.id));
  });
});

describe('resolveThemePlugin / isDarkTheme', () => {
  test('resolveThemePlugin falls back to default for unknown / missing ids', () => {
    expect(resolveThemePlugin(undefined).id).toBe('default');
    expect(resolveThemePlugin('not-a-theme').id).toBe('default');
    expect(resolveThemePlugin('dracula').id).toBe('dracula');
  });

  test('isDarkTheme is true for dark palettes, false for default and light palettes', () => {
    expect(isDarkTheme('default')).toBe(false);
    expect(isDarkTheme(undefined)).toBe(false);
    expect(isDarkTheme('catppuccin-frappe')).toBe(true);
    expect(isDarkTheme('catppuccin-latte')).toBe(false);
  });

  test('colorThemeMode forces a palette mode and defers for system themes', () => {
    expect(colorThemeMode('catppuccin-frappe')).toBe('dark');
    expect(colorThemeMode('catppuccin-latte')).toBe('light');
    expect(colorThemeMode('default')).toBeUndefined();
    expect(colorThemeMode(undefined)).toBeUndefined();
  });
});

describe('token mapping + generateColorThemesCss', () => {
  test("a descriptor's toTokens matches mapping its scheme directly", () => {
    for (const theme of THEME_PLUGINS) {
      if (!theme.scheme || !theme.toTokens) continue;
      expect(theme.toTokens(), theme.id).toEqual(base16ToTokens(theme.scheme));
    }
  });

  test('every generated palette theme keeps status icons visible on the page, cards and menus', () => {
    for (const theme of THEME_PLUGINS) {
      if (!theme.toTokens) continue;
      const tokens = theme.toTokens();
      for (const status of ['success', 'warning', 'info', 'destructive'] as const) {
        for (const surface of ['background', 'card', 'popover'] as const) {
          expect(
            contrastRatio(tokens[status] ?? '', tokens[surface] ?? ''),
            `${theme.id} ${status} on ${surface}`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  test('every generated palette theme keeps quieter text and the delete icon visible on highlighted rows', () => {
    for (const theme of THEME_PLUGINS) {
      if (!theme.toTokens) continue;
      const tokens = theme.toTokens();
      for (const [row, mark] of [
        ['sidebar-hover', 'sidebar-hover-muted-foreground'],
        ['sidebar-hover', 'sidebar-hover-destructive-foreground'],
        ['sidebar-selected', 'sidebar-selected-muted-foreground'],
        ['sidebar-selected', 'sidebar-selected-destructive-foreground'],
        ['popover-current', 'popover-current-muted-foreground'],
        ['popover-current-highlight', 'popover-current-muted-foreground'],
      ] as const) {
        expect(
          contrastRatio(tokens[mark] ?? '', tokens[row] ?? ''),
          `${theme.id} ${mark} on ${row}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  test('every generated palette theme brings six avatar colors of its own, none of them its page color', () => {
    const sets: string[] = [];
    for (const theme of THEME_PLUGINS) {
      if (!theme.scheme || !theme.toTokens) continue;
      const colors = avatarColors(theme.id, theme.toTokens());
      expect(new Set(colors).size, theme.id).toBe(6);
      expect(colors, theme.id).not.toContain(theme.scheme.palette.base00);
      sets.push(colors.join(' '));
    }
    expect(new Set(sets).size).toBe(sets.length);
  });

  test('each avatar color follows exactly one accent slot of its theme', () => {
    const accents = [
      'base08',
      'base09',
      'base0A',
      'base0B',
      'base0C',
      'base0D',
      'base0E',
      'base0F',
    ] as const;
    const schemes = [
      ...THEME_PLUGINS.flatMap((theme) => (theme.scheme ? [theme.scheme] : [])),
      MID_TONE_SCHEME,
      LIGHT_MID_TONE_SCHEME,
    ];
    for (const scheme of schemes) {
      const before = base16ToTokens(scheme);
      const moved = accents.flatMap((slot) => {
        const changed = new Set<string>();
        for (const substitute of ['#000000', '#ffffff']) {
          const after = base16ToTokens({
            ...scheme,
            palette: { ...scheme.palette, [slot]: substitute },
          });
          for (const name of AVATAR_COLORS) if (after[name] !== before[name]) changed.add(name);
        }
        return [...changed];
      });
      expect(moved.toSorted(), scheme.name).toEqual(AVATAR_COLORS);
    }
  });

  test('renderThemeBlock emits the selector, color-scheme, and every token', () => {
    const block = renderThemeBlock('html[data-color-theme="x"]', 'light', {
      background: '#ffffff',
      'syntax-keyword': '#112233',
    });
    expect(block).toContain('html[data-color-theme="x"] {');
    expect(block).toContain('color-scheme: light;');
    expect(block).toContain('--background: #ffffff;');
    expect(block).toContain('--syntax-keyword: #112233;');
  });

  test('generated CSS emits one attribute rule per static theme; none for default', () => {
    const css = generateColorThemesCss();
    expect(css).not.toContain('data-color-theme="default"');
    for (const theme of THEME_PLUGINS) {
      if (NON_STATIC.has(theme.id)) continue;
      expect(css).toContain(`html[data-color-theme="${theme.id}"] {`);
    }
  });
});

describe('resolveColorThemeSelection', () => {
  test('reads the light/dark pair when set', () => {
    expect(
      resolveColorThemeSelection({
        colorThemeLight: 'catppuccin-latte',
        colorThemeDark: 'dracula',
      }),
    ).toEqual({ light: 'catppuccin-latte', dark: 'dracula' });
  });

  test('reads saved ids when the caller supplies the live palette registry', () => {
    const themes = [
      ...THEME_PLUGINS,
      { id: 'saved-day', label: 'Day', kind: 'light' as const },
      { id: 'saved-night', label: 'Night', kind: 'dark' as const },
    ];

    expect(
      resolveColorThemeSelection(
        { colorThemeLight: 'saved-day', colorThemeDark: 'saved-night' },
        themes,
      ),
    ).toEqual({ light: 'saved-day', dark: 'saved-night' });
  });

  test('an empty or unknown selection resolves to default in both slots', () => {
    expect(resolveColorThemeSelection(undefined)).toEqual({ light: 'default', dark: 'default' });
    expect(resolveColorThemeSelection({})).toEqual({ light: 'default', dark: 'default' });
    expect(
      resolveColorThemeSelection({ colorThemeLight: 'nope', colorThemeDark: 'also-nope' }),
    ).toEqual({
      light: 'default',
      dark: 'default',
    });
  });

  test('a slot left on the retired custom palette shows default and keeps the other slot', () => {
    expect(
      resolveColorThemeSelection({ colorThemeLight: 'dracula', colorThemeDark: 'custom' }),
    ).toEqual({ light: 'dracula', dark: 'default' });
    expect(
      resolveColorThemeSelection({ colorThemeLight: 'custom', colorThemeDark: 'gruvbox' }),
    ).toEqual({ light: 'default', dark: 'gruvbox' });
  });

  test('any palette is admissible in either slot', () => {
    expect(
      resolveColorThemeSelection({
        colorThemeLight: 'dracula',
        colorThemeDark: 'catppuccin-latte',
      }),
    ).toEqual({ light: 'dracula', dark: 'catppuccin-latte' });
  });
});

describe('resolveModePreference', () => {
  test('an explicit preference ignores the OS', () => {
    expect(resolveModePreference('light', true)).toBe('light');
    expect(resolveModePreference('dark', false)).toBe('dark');
  });

  test("'system', an absent value, and junk all follow the OS", () => {
    expect(resolveModePreference('system', true)).toBe('dark');
    expect(resolveModePreference('system', false)).toBe('light');
    expect(resolveModePreference(undefined, true)).toBe('dark');
    expect(resolveModePreference('nope', false)).toBe('light');
  });
});
