import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { COLOR_THEMES, type ColorTheme, DEFAULT_CUSTOM_SCHEME } from './color-themes';
import {
  type ApplyColorThemeInput,
  COLOR_THEME_ATTRIBUTE,
  COLOR_THEME_PAIR_STORAGE_KEY,
  SAVED_THEME_STYLE_ID,
  useApplyConfigColorTheme,
} from './use-apply-config-color-theme';

function Theme(input: ApplyColorThemeInput) {
  useApplyConfigColorTheme(input);
  return null;
}

const root = document.documentElement;
const paintedTheme = () => root.getAttribute(COLOR_THEME_ATTRIBUTE);
const paintedBackground = () => getComputedStyle(root).getPropertyValue('--background').trim();
const keptForFirstPaint = (): unknown =>
  JSON.parse(localStorage.getItem(COLOR_THEME_PAIR_STORAGE_KEY) ?? 'null');

function savedTheme(id: string, kind: 'light' | 'dark', background: string): ColorTheme {
  return {
    id,
    label: id,
    kind,
    scheme: {
      ...DEFAULT_CUSTOM_SCHEME,
      name: id,
      variant: kind,
      palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: background },
    },
  };
}

afterEach(() => {
  cleanup();
  root.removeAttribute(COLOR_THEME_ATTRIBUTE);
  document.getElementById(SAVED_THEME_STYLE_ID)?.remove();
  localStorage.removeItem(COLOR_THEME_PAIR_STORAGE_KEY);
});

test('the palette follows the mode on screen, and both are kept for a first paint in either mode', () => {
  const input: ApplyColorThemeInput = {
    selection: { light: 'catppuccin-latte', dark: 'dracula' },
    modePreference: 'system',
    slotMode: 'dark',
  };
  const kept = {
    pref: 'system',
    light: { id: 'catppuccin-latte', dark: false },
    dark: { id: 'dracula', dark: true },
  };
  const view = render(<Theme {...input} />);
  expect(paintedTheme()).toBe('dracula');
  expect(keptForFirstPaint()).toEqual(kept);

  view.rerender(<Theme {...input} slotMode="light" />);
  expect(paintedTheme()).toBe('catppuccin-latte');
  expect(keptForFirstPaint()).toEqual(kept);
});

test('a palette a person saved paints its own colors in its mode, and none of them once another palette takes over', () => {
  const input: ApplyColorThemeInput = {
    selection: { light: 'saved-day', dark: 'saved-night' },
    modePreference: 'system',
    slotMode: 'light',
    themes: [
      ...COLOR_THEMES,
      savedTheme('saved-day', 'light', '#fafafa'),
      savedTheme('saved-night', 'dark', '#08090a'),
    ],
  };
  const view = render(<Theme {...input} />);
  expect(paintedTheme()).toBe('saved-day');
  expect(paintedBackground()).toBe('#fafafa');
  expect(keptForFirstPaint()).toMatchObject({
    light: { css: expect.stringContaining('--background: #fafafa;') },
    dark: { css: expect.stringContaining('--background: #08090a;') },
  });

  view.rerender(<Theme {...input} slotMode="dark" />);
  expect(paintedTheme()).toBe('saved-night');
  expect(paintedBackground()).toBe('#08090a');

  view.rerender(<Theme {...input} selection={{ light: 'dracula', dark: 'dracula' }} />);
  expect(paintedTheme()).toBe('dracula');
  expect(paintedBackground()).not.toMatch(/^#(fafafa|08090a)$/);
});

test('the default look paints no palette, keeps the mode it stands for, and is forgotten once both modes use it', () => {
  const input = { modePreference: 'light', slotMode: 'light' } as const;
  const view = render(<Theme {...input} selection={{ light: 'default', dark: 'dracula' }} />);
  expect(paintedTheme()).toBeNull();
  expect(keptForFirstPaint()).toMatchObject({
    light: { id: 'default', dark: false },
    dark: { id: 'dracula', dark: true },
  });

  view.rerender(<Theme {...input} selection={{ light: 'dracula', dark: 'default' }} />);
  expect(paintedTheme()).toBe('dracula');
  expect(keptForFirstPaint()).toMatchObject({
    light: { id: 'dracula', dark: true },
    dark: { id: 'default', dark: true },
  });

  view.rerender(<Theme {...input} selection={{ light: 'default', dark: 'default' }} />);
  expect(paintedTheme()).toBeNull();
  expect(keptForFirstPaint()).toBeNull();
});

test('the palette of the first paint stands until the settings and saved themes are read', () => {
  root.setAttribute(COLOR_THEME_ATTRIBUTE, 'saved-prepaint');
  const style = document.createElement('style');
  style.id = SAVED_THEME_STYLE_ID;
  style.textContent = 'html[data-color-theme="saved-prepaint"] { --background: #123456; }';
  document.head.append(style);

  render(
    <Theme
      selection={{ light: 'default', dark: 'default' }}
      modePreference="dark"
      slotMode="dark"
      ready={false}
    />,
  );

  expect(paintedTheme()).toBe('saved-prepaint');
  expect(paintedBackground()).toBe('#123456');
});
