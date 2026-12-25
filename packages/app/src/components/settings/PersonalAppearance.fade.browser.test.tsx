import { act, screen } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { AccountPreferencesSection } from '@/settings/sections/AccountPreferencesSection';
import { preferMotion } from '../../../tests/foundation/preferred-motion.test-helper';

const root = document.documentElement;

function colorFades(): CSSTransition[] {
  return root
    .getAnimations()
    .filter((animation): animation is CSSTransition => animation instanceof CSSTransition);
}

const lightPalette = (label: string) =>
  screen.findByRole('button', { name: `Use ${label} for the active light mode` });

async function expectSettledOn(palette: string, background: string) {
  await vi.waitFor(() => {
    expect(root).toHaveAttribute('data-color-theme', palette);
    expect(getComputedStyle(root).getPropertyValue('--background')).toBe(background);
    expect(colorFades()).toEqual([]);
    expect(root).not.toHaveAttribute('data-theme-color-fading');
  });
}

test('a page opens on its palette without a fade, a pick fades to the last palette chosen, and reduced motion switches at once', async ({
  signal,
}) => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await preferMotion('no-preference');
  const fades: CSSTransition[] = [];
  root.addEventListener(
    'transitionrun',
    ({ target, propertyName }) => {
      if (target !== root || propertyName !== '--background') return;
      const fade = colorFades().find((item) => item.transitionProperty === propertyName);
      if (fade === undefined) return;
      if (fades.length === 0) {
        fade.pause();
        fade.currentTime = 100;
      }
      fades.push(fade);
    },
    { signal },
  );
  onTestFinished(() => {
    for (const fade of fades) fade.cancel();
  });
  const settings = mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <AccountPreferencesSection
          location="Preferences"
          open={() => {}}
          unavailable={() => null}
        />
      </ShellAccountSettings>
    ),
    { settings: { 'appearance.theme': 'light', 'appearance.colorThemeLight': 'dracula' } },
  );
  await settings.user.click(await screen.findByRole('button', { name: 'Change color themes' }));
  await expectSettledOn('dracula', 'rgb(40, 42, 54)');
  expect(fades).toEqual([]);

  await settings.user.click(await lightPalette('Monokai'));
  await vi.waitFor(() => expect(fades[0]?.playState).toBe('paused'));
  await settings.user.click(await lightPalette('Gruvbox'));
  await vi.waitFor(() => expect(fades).toHaveLength(2));
  await expectSettledOn('gruvbox', 'rgb(40, 40, 40)');

  await preferMotion('reduce');
  const monokai = await lightPalette('Monokai');
  act(() => monokai.click());
  await expectSettledOn('monokai', 'rgb(39, 40, 34)');
  expect(fades).toHaveLength(2);
  await settings.settled();
});
