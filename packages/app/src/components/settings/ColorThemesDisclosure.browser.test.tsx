import { screen, within } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { COLOR_THEMES, DEFAULT_CUSTOM_SCHEME } from '@/lib/color-themes';
import { openPersonalSettingsPage } from '@/settings/sections/personal-settings-page.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ColorThemePicker } from './ColorThemePicker';

reduceMotionInThisFile();

const OCEAN = {
  id: 'saved-ocean',
  scheme: {
    name: 'Ocean',
    author: null,
    variant: 'light' as const,
    palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#123456' },
  },
};
const LIGHT = { 'appearance.theme': 'light', 'appearance.language': 'en' };
const root = document.documentElement;

type SettingsPage = Awaited<ReturnType<typeof openPersonalSettingsPage>>;

async function press(h: SettingsPage, name: string) {
  await h.user.click(await screen.findByRole('button', { name }));
}

function holdNextChange(h: SettingsPage) {
  const held = h.holdNextChange();
  onTestFinished(() => held.release());
  return held;
}

const appearance = () => ({
  palette: root.getAttribute('data-color-theme'),
  mode: ['light', 'dark'].filter((mode) => root.classList.contains(mode)).join(' '),
});

function swatchBackground(name: string): string {
  const swatch = screen.getByRole('group', { name }).querySelector('[data-theme-swatch]');
  if (swatch === null) throw new Error(`${name} has no swatch`);
  return getComputedStyle(swatch).backgroundColor;
}

test('a palette picked for one mode is saved and painted for that mode alone, and a refused one is taken back', async () => {
  const h = await openPersonalSettingsPage('Cloud web', LIGHT, true, {
    themes: [OCEAN],
    themeProvider: true,
  });
  const trigger = await screen.findByRole('button', { name: 'Change color themes' });
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await h.user.click(trigger);
  await press(h, 'Use Dracula as the dark theme');
  await h.settled();
  await expect.poll(appearance).toEqual({ palette: null, mode: 'light' });
  await press(h, 'Use Ocean as the light theme');
  await h.settled();
  await expect.poll(appearance).toEqual({ palette: 'saved-ocean', mode: 'light' });
  expect(document.getElementById('ok-saved-theme')).toMatchTextContent('--background: #123456;');
  expect(h.writes).toEqual([
    { set: { 'appearance.colorThemeDark': 'dracula' } },
    { set: { 'appearance.colorThemeLight': 'saved-ocean' } },
  ]);
  expect(await screen.findByText('Saved')).toBeVisible();
  const slots = (name: string) =>
    within(screen.getByRole('group', { name }))
      .getAllByRole('button', { pressed: true })
      .map((button) => button.getAttribute('aria-label'));
  expect(slots('Ocean')).toEqual(['Use Ocean as the light theme']);
  expect(slots('Dracula')).toEqual(['Use Dracula as the dark theme']);
  await press(h, 'Use Ocean as the light theme');
  expect(slots('Ocean')).toEqual(['Use Ocean as the light theme']);
  expect(h.writes).toHaveLength(2);

  const defaultSwatch = swatchBackground('Default');
  const held = holdNextChange(h);
  h.refuseNextChange();
  await press(h, 'Use Dracula for the active light mode');
  await held.reached;
  await expect.poll(appearance).toEqual({ palette: 'dracula', mode: 'dark' });
  expect(slots('Dracula')).toHaveLength(2);
  expect(swatchBackground('Default')).toBe(defaultSwatch);
  held.release();
  await h.settled();
  await expect.poll(appearance).toEqual({ palette: 'saved-ocean', mode: 'light' });
  expect(await screen.findByRole('alert')).toMatchTextContent('Not saved');
});

test('Reset and Default give a mode its own colors back, and Reset names only what is stored', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    {
      'appearance.theme': 'dark',
      'appearance.language': 'en',
      'appearance.colorThemeLight': 42,
      'appearance.colorThemeDark': 'catppuccin-latte',
    },
    true,
    { themeProvider: true },
  );
  const latte = { palette: 'catppuccin-latte', mode: 'light' };
  await press(h, 'Change color themes');
  await expect.poll(appearance).toEqual(latte);
  const held = holdNextChange(h);
  await press(h, 'Reset Color theme to default');
  await held.reached;
  await expect.poll(appearance).toEqual({ palette: null, mode: 'dark' });
  held.release();
  await h.settled();
  await press(h, 'Reset Color theme to default');

  await press(h, 'Use Catppuccin Latte for the active dark mode');
  await h.settled();
  await expect.poll(appearance).toEqual(latte);
  await press(h, 'Use Default for the active dark mode');
  await h.settled();
  await expect.poll(appearance).toEqual({ palette: null, mode: 'dark' });
  await press(h, 'Reset Color theme to default');
  await h.settled();
  expect(h.writes).toEqual([
    { reset: ['appearance.colorThemeLight', 'appearance.colorThemeDark'] },
    { set: { 'appearance.colorThemeDark': 'catppuccin-latte' } },
    { set: { 'appearance.colorThemeDark': 'default' } },
    { reset: ['appearance.colorThemeDark'] },
  ]);
});

test('a signed-out desktop window lists the themes of this device, says why one cannot be used and changes only its own slot', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.theme': 'dark', 'appearance.language': 'en' },
    false,
    { themes: [OCEAN] },
  );
  const endpoint = h.desktop?.endpoint;
  endpoint?.answerLocal('me.settings.themes.list', () => ({
    ...endpoint.personalThemes.list(),
    unusable: [
      { id: 'saved-broken', reason: 'invalid', createdAt: null },
      { id: 'saved-enormous', reason: 'unreadable', createdAt: null },
    ],
  }));
  await press(h, 'Change color themes');
  const broken = await screen.findByRole('group', { name: 'broken' });
  expect(broken).toMatchTextContent('This isn’t a usable base16 theme');
  expect(within(broken).queryByRole('button')).toBeNull();
  expect(screen.getByRole('group', { name: 'enormous' })).toMatchTextContent(
    'This theme couldn’t be read',
  );

  await press(h, 'Use Ocean for the active dark mode');
  await h.settled();
  expect(h.writes).toEqual([{ set: { 'appearance.colorThemeDark': 'saved-ocean' } }]);
  expect(h.fake.requests.filter(({ operation }) => operation === 'me.settings.update')).toEqual([]);
  await expect.poll(() => appearance().palette).toBe('saved-ocean');
});

test('a palette shows the button of the mode it holds, and its others only while it is pointed at or focused', async () => {
  renderWithI18n(
    <>
      <p>Outside the palettes</p>
      <ColorThemePicker
        themes={COLOR_THEMES.filter(({ id }) => id === 'dracula' || id === 'monokai')}
        selection={{ light: 'default', dark: 'dracula' }}
        onAssign={() => {}}
      />
    </>,
  );
  const shown = (palette: string) =>
    ['light', 'dark'].filter((mode) =>
      screen
        .getByRole('button', { name: `Use ${palette} as the ${mode} theme` })
        .checkVisibility({ opacityProperty: true }),
    );
  await userEvent.hover(screen.getByText('Outside the palettes'));
  await expect.poll(() => [shown('Dracula'), shown('Monokai')]).toEqual([['dark'], []]);

  await userEvent.hover(screen.getByRole('group', { name: 'Monokai' }));
  await expect.poll(() => shown('Monokai')).toEqual(['light', 'dark']);

  await userEvent.hover(screen.getByText('Outside the palettes'));
  await expect.poll(() => shown('Monokai')).toEqual([]);
  screen.getByRole('button', { name: 'Use Monokai for the active light mode' }).focus();
  await expect.poll(() => shown('Monokai')).toEqual(['light', 'dark']);
});
