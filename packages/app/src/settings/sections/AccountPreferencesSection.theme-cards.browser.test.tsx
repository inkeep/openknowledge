import { ACCOUNT_SETTINGS, createSettingsReader } from '@inkeep/openknowledge-core/settings';
import { DEFAULT_CUSTOM_SCHEME } from '@inkeep/openknowledge-core/theme/custom-theme';
import { screen, waitFor, within } from '@testing-library/react';
import { assert, beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

const root = document.documentElement;
const UNUSABLE = "The saved value can't be used, so the default is in effect.";
const LATTE = { palette: 'catppuccin-latte', mode: 'light', page: 'rgb(230, 233, 239)' };
const MONOKAI = { palette: 'monokai', mode: 'dark', page: 'rgb(56, 56, 48)' };
const HARBOR = {
  id: 'saved-harbor',
  scheme: {
    name: 'Harbor',
    author: null,
    variant: 'light' as const,
    palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#123456' },
  },
};

beforeEach(async () => {
  onTestFinished(async () => {
    root.classList.remove('light', 'dark');
    root.removeAttribute('data-color-theme');
    root.style.removeProperty('color-scheme');
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  });
  assert(matchMedia('(prefers-color-scheme: light)').matches, 'the page prefers light');
});

function appearance() {
  return {
    palette: root.getAttribute('data-color-theme'),
    mode: ['light', 'dark'].filter((mode) => root.classList.contains(mode)).join(' '),
    page: getComputedStyle(document.body).backgroundColor,
  };
}

async function themeCards() {
  return within(await screen.findByRole('radiogroup', { name: 'Theme' }));
}

function captionOf(card: HTMLElement): HTMLElement {
  const caption = card.querySelector<HTMLElement>('[data-mode-card-caption]');
  assert(caption, 'The theme card has no caption');
  return caption;
}

function paintedSurface(card: HTMLElement): string {
  const art = card.querySelector('[data-mode-card-art="painted"]');
  assert(art, 'The theme card has no painted window');
  return getComputedStyle(art).backgroundColor;
}

test('each card is named by its mode and described by its palettes, whose long names wrap in full', async () => {
  const viewport = { width: innerWidth, height: innerHeight };
  onTestFinished(() => page.viewport(viewport.width, viewport.height));
  await page.viewport(768, 800);
  const h = await openPersonalSettingsPage('Cloud web', {
    'appearance.theme': 'dark',
    'appearance.colorThemeLight': 'catppuccin-latte',
    'appearance.colorThemeDark': 'catppuccin-frappe',
  });
  const cards = await themeCards();
  const system = cards.getByRole('radio', { name: 'System' });
  const light = cards.getByRole('radio', { name: 'Light' });
  const dark = cards.getByRole('radio', { name: 'Dark' });
  expect(cards.getAllByRole('radio')).toEqual([system, light, dark]);
  expect(light).toHaveAccessibleDescription('Catppuccin Latte');
  expect(dark).toHaveAccessibleDescription('Catppuccin Frappé');
  expect(system).toHaveAccessibleDescription('Light: Catppuccin Latte. Dark: Catppuccin Frappé.');
  expect(captionOf(dark)).toBeVisible();
  expect(captionOf(dark)).toHaveTextContent('Catppuccin Frappé');
  expect(paintedSurface(dark)).toBe('rgb(48, 52, 70)');

  const caption = captionOf(system);
  expect(caption).toHaveTextContent('Catppuccin Latte / Catppuccin Frappé');
  const lineHeight = Number.parseFloat(getComputedStyle(caption).lineHeight);
  expect(caption.getBoundingClientRect().height).toBeGreaterThan(lineHeight * 1.5);
  expect(caption.scrollWidth).toBeLessThanOrEqual(caption.clientWidth);

  await h.user.click(screen.getByText('Theme', { selector: '[data-slot="field-label"]' }));
  expect(cards.getByRole('radio', { checked: true })).toBe(dark);
});

test('a saved palette is painted and named from the reading before the library answers', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    {
      'appearance.theme': 'light',
      'appearance.colorThemeLight': 'saved-harbor',
      'appearance.colorThemeDark': 'monokai',
    },
    true,
    { holdThemes: true, themes: [HARBOR], themeProvider: true },
  );
  const cards = await themeCards();
  const light = cards.getByRole('radio', { name: 'Light' });
  expect(light).toHaveAccessibleDescription('Harbor');
  expect(captionOf(light)).toHaveTextContent('Harbor');
  expect(paintedSurface(light)).toBe('rgb(18, 52, 86)');
  await expect.poll(appearance).toMatchObject({ palette: 'saved-harbor', mode: 'light' });
  expect(document.getElementById('ok-saved-theme')).toMatchTextContent('--background: #123456;');

  await h.user.click(cards.getByRole('radio', { name: 'Dark' }));
  await h.settled();
  await expect.poll(appearance).toEqual(MONOKAI);
});

test('a saved palette that is gone stays unnamed until the library confirms it is unavailable', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    { 'appearance.colorThemeDark': 'saved-harbor' },
    true,
    { holdThemes: true },
  );
  const cards = await themeCards();
  const dark = cards.getByRole('radio', { name: 'Dark' });
  expect(dark).not.toHaveAccessibleDescription();
  expect(dark.querySelector('[data-mode-card-art="pending"]')).not.toBeNull();
  expect(captionOf(dark)).toBeEmptyDOMElement();

  h.releaseThemes();

  const description = 'Saved theme harbor unavailable, showing Default';
  await expect.element(dark).toHaveAccessibleDescription(description);
  expect(captionOf(dark)).toHaveTextContent('Default');
  const notice = dark.querySelector<HTMLElement>('[data-mode-card-notice]');
  expect(notice).toBeVisible();
  expect(notice).toHaveTextContent(description);
  expect(notice?.closest('[aria-hidden="true"]')).not.toBeNull();
});

test('a theme list that fails to load keeps palettes named and usable, and Try again brings the saved themes', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    { 'appearance.theme': 'light', 'appearance.colorThemeDark': 'saved-gone' },
    true,
    { themeListFailure: true, themes: [HARBOR], themeProvider: true },
  );
  await h.user.click(await screen.findByRole('button', { name: 'Change color themes' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toMatchTextContent('Saved themes couldn’t load.');
  const dark = (await themeCards()).getByRole('radio', { name: 'Dark' });
  expect(dark).toHaveAccessibleDescription('gone');
  expect(captionOf(dark)).toHaveTextContent('gone');
  expect(screen.queryByText(/unavailable/)).toBeNull();

  await h.user.click(screen.getByRole('button', { name: 'Use Monokai as the light theme' }));
  await h.settled();
  expect(h.writes).toEqual([{ set: { 'appearance.colorThemeLight': 'monokai' } }]);
  await expect.poll(appearance).toEqual(MONOKAI);

  const retry = within(alert).getByRole('button', { name: 'Try again' });
  retry.addEventListener(
    'click',
    () => h.fake.failEvery('me.settings.themes.list', { status: 503 })(),
    { once: true, capture: true },
  );
  await h.user.click(retry);
  expect(await screen.findByRole('group', { name: 'Harbor' })).toBeVisible();
  await waitFor(() => expect(alert).not.toBeInTheDocument());
});

test('a mode paints its palette in one step as it is picked, and a refused pick paints the saved mode again', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    {
      'appearance.theme': 'light',
      'appearance.colorThemeLight': MONOKAI.palette,
      'appearance.colorThemeDark': LATTE.palette,
    },
    true,
    { themeProvider: true },
  );
  const cards = await themeCards();
  await expect.poll(appearance).toEqual(MONOKAI);
  const previews: ReturnType<typeof appearance>[] = [];
  const observer = new MutationObserver(() => previews.push(appearance()));
  onTestFinished(() => observer.disconnect());
  observer.observe(root, { attributeFilter: ['data-color-theme'] });

  h.refuseNextChange();
  const held = h.holdNextChange();
  onTestFinished(() => held.release());
  await h.user.click(cards.getByRole('radio', { name: 'Dark' }));
  await held.reached;
  await expect.poll(() => previews[0]).toEqual(LATTE);
  held.release();
  await h.settled();
  await expect.element(page.getByRole('main')).toMatchTextContent('Not saved');
  await expect.poll(appearance).toEqual(MONOKAI);

  await h.user.click(cards.getByRole('radio', { name: 'Dark' }));
  await h.settled();
  await expect.poll(appearance).toEqual(LATTE);
  expect(h.writes).toEqual([
    { set: { 'appearance.theme': 'dark' } },
    { set: { 'appearance.theme': 'dark' } },
  ]);
});

test('a refused Reset of the mode paints the palette of the mode saved meanwhile', async () => {
  const h = await openPersonalSettingsPage(
    'Cloud web',
    {
      'appearance.theme': 'not a usable value',
      'appearance.colorThemeLight': MONOKAI.palette,
      'appearance.colorThemeDark': LATTE.palette,
    },
    true,
    { themeProvider: true },
  );
  await themeCards();
  await expect.poll(appearance).toEqual(MONOKAI);
  h.refuseNextChange();
  const held = h.holdNextChange();
  onTestFinished(() => held.release());
  await h.user.click(screen.getByRole('button', { name: 'Reset to default Theme' }));
  await held.reached;
  await h.set({ 'appearance.theme': 'dark' });
  await h.refresh();
  expect(appearance()).toEqual(MONOKAI);

  held.release();
  await h.settled();
  await expect.element(page.getByRole('main')).toMatchTextContent('Not saved');
  await expect.poll(appearance).toEqual(LATTE);
});

test('a palette that cannot be used is explained on its card, and keys on its Reset leave the mode alone', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.colorThemeLight': 'dracula', 'appearance.colorThemeDark': 42 },
    false,
  );
  const cards = await themeCards();
  const dark = cards.getByRole('radio', { name: 'Dark' });
  expect(dark).toHaveAccessibleDescription(/Default.*The saved value can't be used/);
  const checked = cards.getByRole('radio', { checked: true });
  const reset = screen.getByRole('button', { name: 'Reset to default Dark' });
  reset.focus();
  for (const key of ['{ArrowRight}', '{ArrowLeft}', '{ArrowDown}', '{ArrowUp}']) {
    await h.user.keyboard(key);
    expect(reset).toHaveFocus();
    expect(cards.getByRole('radio', { checked: true })).toBe(checked);
  }

  await h.user.keyboard('{Enter}');
  await waitFor(() => expect(reset).not.toBeInTheDocument());
  await h.settled();
  expect(checked).toHaveFocus();
  expect(screen.queryByText(UNUSABLE)).toBeNull();
  expect(cards.getByRole('radio', { name: 'Light' })).toHaveAccessibleDescription('Dracula');
  await h.user.tab();
  await h.settled();
  expect(h.writes).toEqual([{ reset: ['appearance.colorThemeDark'] }]);
  expect(cards.getByRole('radio', { checked: true })).toBe(checked);
});

test('a Theme mode picked with arrow keys is saved once focus moves to the palette Reset', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.theme': 'light', 'appearance.colorThemeDark': 42 },
    false,
  );
  const light = await screen.findByRole('radio', { name: 'Light' });
  light.focus();
  await h.user.keyboard('{ArrowRight}');
  const dark = screen.getByRole('radio', { name: 'Dark' });
  expect(dark).toBeChecked();
  await h.user.tab();
  const reset = screen.getByRole('button', { name: 'Reset to default Dark' });
  expect(reset).toHaveFocus();
  await h.settled();
  expect(h.writes).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
  await h.user.keyboard('{Enter}');
  await h.settled();
  expect(h.writes).toEqual([
    { set: { 'appearance.theme': 'dark' } },
    { reset: ['appearance.colorThemeDark'] },
  ]);
  expect(screen.getByRole('radio', { checked: true })).toBe(
    screen.getByRole('radio', { name: 'Dark' }),
  );
});

const FILE = '/Users/alex/.openknowledge/settings.yml';

async function openPalettesOfFile({ blocked }: { readonly blocked: boolean }) {
  const h = await openPersonalSettingsPage('desktop', { 'appearance.colorThemeDark': 42 }, false);
  await themeCards();
  const problem = { file: FILE, message: 'Cannot write through an alias', line: 3, column: 1 };
  const reading = await createSettingsReader({
    settings: ACCOUNT_SETTINGS,
    source: {
      load: async (names) => ({
        kind: 'stored',
        values: { 'appearance.colorThemeDark': 42 },
        misplaced: ['appearance.colorThemeLight'],
        changeBlocked: blocked
          ? Object.fromEntries(
              names.filter((name) => name.startsWith('appearance.')).map((name) => [name, problem]),
            )
          : undefined,
      }),
    },
  }).read();
  h.setRead(() => reading);
  await h.refresh();
}

test('a palette written as one key in the settings file says how to nest it and offers no Reset', async () => {
  await openPalettesOfFile({ blocked: false });
  expect((await themeCards()).getByRole('radio', { name: 'Light' })).toHaveAccessibleDescription(
    /appearance.colorThemeLight is written as one key, so it isn't read. Write it nested instead: appearance: { colorThemeLight: <value> }/,
  );
  expect(screen.queryByRole('button', { name: 'Reset to default Light' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Reset to default Dark' })).toBeVisible();
});

test('palettes the settings file keeps the app from changing show as text with the line to fix', async () => {
  await openPalettesOfFile({ blocked: true });
  const repair = `To change this setting, fix line 3, column 1 of ${FILE}.`;
  for (const { label, message } of [
    { label: 'Light', message: repair },
    { label: 'Dark', message: `${UNUSABLE} ${repair}` },
  ]) {
    const palette = screen.getByText(label, { selector: 'dt' }).nextElementSibling;
    assert(palette instanceof HTMLElement);
    expect(palette.innerText.replace(/\s+/g, ' ').trim()).toBe(`Default ${message}`);
    expect(within(palette).queryByRole('button')).toBeNull();
  }
});
