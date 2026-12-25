import { ACCOUNT_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import script from '../../prepaint/app-prepaint.js?raw';
import {
  COLOR_THEMES,
  type ColorTheme,
  type ColorThemeSelection,
  DEFAULT_CUSTOM_SCHEME,
} from './color-themes';
import {
  applyColorThemeToDom,
  COLOR_THEME_PAIR_STORAGE_KEY,
  SAVED_THEME_STYLE_ID,
} from './use-apply-config-color-theme';

function runPrePaint(prefersDark: boolean): void {
  vi.spyOn(MediaQueryList.prototype, 'matches', 'get').mockImplementation(function (
    this: MediaQueryList,
  ) {
    return prefersDark && this.media.includes('dark');
  });
  new Function(script)();
}

function clearPaint(): void {
  document.documentElement.classList.remove('dark');
  document.documentElement.removeAttribute('data-color-theme');
  document.getElementById(SAVED_THEME_STYLE_ID)?.remove();
}

function reset(): void {
  clearPaint();
  localStorage.removeItem(COLOR_THEME_PAIR_STORAGE_KEY);
  localStorage.removeItem('ok-theme-v1');
}

beforeEach(reset);
afterEach(() => {
  vi.restoreAllMocks();
  reset();
});

function seed(
  selection: ColorThemeSelection,
  modePreference: 'light' | 'dark' | 'system',
  slotMode: 'light' | 'dark',
  themes?: readonly ColorTheme[],
): void {
  applyColorThemeToDom({ selection, modePreference, slotMode, themes });
  clearPaint();
}

const state = () => ({
  attr: document.documentElement.getAttribute('data-color-theme'),
  dark: document.documentElement.classList.contains('dark'),
});

const SAVED_THEMES: readonly ColorTheme[] = [
  ...COLOR_THEMES,
  {
    id: 'saved-day',
    label: 'Day',
    kind: 'light',
    scheme: {
      ...DEFAULT_CUSTOM_SCHEME,
      name: 'Day',
      variant: 'light',
      palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#fafafa' },
    },
  },
  {
    id: 'saved-night',
    label: 'Night',
    kind: 'dark',
    scheme: {
      ...DEFAULT_CUSTOM_SCHEME,
      name: 'Night',
      palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#08090a' },
    },
  },
];

describe('pre-paint FOUC script', () => {
  const PAIR = { light: 'catppuccin-latte', dark: 'dracula' };

  test.each<
    [
      string,
      ColorThemeSelection,
      'light' | 'system',
      'light' | 'dark',
      { attr: string | null; dark: boolean },
    ]
  >([
    ['the dark slot under a dark OS', PAIR, 'system', 'dark', { attr: 'dracula', dark: true }],
    [
      'the light slot under a light OS',
      PAIR,
      'system',
      'light',
      { attr: 'catppuccin-latte', dark: false },
    ],
    [
      'the chosen mode, whatever the OS',
      PAIR,
      'light',
      'dark',
      { attr: 'catppuccin-latte', dark: false },
    ],
    [
      'a dark palette in the light slot as dark',
      { light: 'dracula', dark: 'dracula' },
      'light',
      'light',
      { attr: 'dracula', dark: true },
    ],
    [
      'a Default slot in the mode of the slot',
      { light: 'default', dark: 'dracula' },
      'system',
      'light',
      { attr: null, dark: false },
    ],
  ])(
    'paints %s, status bar included, from what the last session cached',
    (_name, selection, preference, os, painted) => {
      const meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
      onTestFinished(() => meta.remove());
      seed(selection, preference, preference === 'light' ? 'light' : 'dark');
      runPrePaint(os === 'dark');
      expect(state()).toEqual(painted);
      expect(meta.content).toBe(painted.dark ? '__OK_CHROME_BG_DARK__' : '__OK_CHROME_BG_LIGHT__');
    },
  );

  test('replays the saved stylesheet belonging to either active mode slot', () => {
    seed({ light: 'saved-day', dark: 'saved-night' }, 'system', 'dark', SAVED_THEMES);

    runPrePaint(false);
    expect(state()).toEqual({ attr: 'saved-day', dark: false });
    expect(document.getElementById(SAVED_THEME_STYLE_ID)?.textContent).toContain(
      '--background: #fafafa;',
    );

    clearPaint();
    runPrePaint(true);
    expect(state()).toEqual({ attr: 'saved-night', dark: true });
    expect(document.getElementById(SAVED_THEME_STYLE_ID)?.textContent).toContain(
      '--background: #08090a;',
    );
  });

  test('a saved slot with no CSS entry does not borrow the other slot stylesheet', () => {
    seed({ light: 'saved-day', dark: 'saved-night' }, 'system', 'dark', SAVED_THEMES);
    const cache = JSON.parse(localStorage.getItem(COLOR_THEME_PAIR_STORAGE_KEY) ?? '{}');
    delete cache.dark.css;
    localStorage.setItem(COLOR_THEME_PAIR_STORAGE_KEY, JSON.stringify(cache));

    runPrePaint(true);
    expect(state()).toEqual({ attr: null, dark: true });
    expect(document.getElementById(SAVED_THEME_STYLE_ID)).toBeNull();
  });

  test('no cache at all paints the base theme in the OS mode', () => {
    runPrePaint(true);
    expect(state()).toEqual({ attr: null, dark: true });
  });

  test('survives corrupt cache JSON without throwing or painting a palette', () => {
    localStorage.setItem(COLOR_THEME_PAIR_STORAGE_KEY, '{not json');
    expect(() => runPrePaint(false)).not.toThrow();
    expect(state()).toEqual({ attr: null, dark: false });
  });
});

const THEME_ID_CORPUS = [
  'a0-z9',
  'a'.repeat(32),
  'a'.repeat(33),
  '',
  'A',
  'has_underscore',
  'é',
  'a\n',
  '\na',
  'a"]',
];

describe('pre-paint and account theme-id grammar', () => {
  test.each(THEME_ID_CORPUS)('agrees on %j in both color slots', (id) => {
    const admissions = ['appearance.colorThemeLight', 'appearance.colorThemeDark'].map((name) => {
      const setting = ACCOUNT_SETTINGS.find((candidate) => candidate.name === name);
      assert(setting, `Missing account setting ${name}`);
      return setting.schema.safeParse(id).success;
    });
    expect(new Set(admissions).size).toBe(1);
    const expected = admissions[0] ? id : null;
    for (const mode of ['light', 'dark'] as const) {
      reset();
      seed({ light: 'catppuccin-latte', dark: 'dracula' }, mode, mode);
      const cache = JSON.parse(localStorage.getItem(COLOR_THEME_PAIR_STORAGE_KEY) ?? '{}');
      cache[mode].id = id;
      localStorage.setItem(COLOR_THEME_PAIR_STORAGE_KEY, JSON.stringify(cache));
      runPrePaint(mode === 'dark');
      expect(document.documentElement.getAttribute('data-color-theme'), mode).toBe(expected);
    }
  });
});
