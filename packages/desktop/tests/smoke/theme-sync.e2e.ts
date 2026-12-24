import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAVED_THEMES_DIRNAME } from '@inkeep/openknowledge-core';
import { _electron as electron, type Page } from '@playwright/test';
import { parse, stringify } from 'yaml';
import { smokeUserHomeDir } from './_helpers/app-product.ts';
import {
  desktopLaunchOptions,
  NOBODY_SIGNED_IN_SEED,
  resolveDesktopTarget,
  UNREACHABLE_CLOUD_ORIGIN,
} from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import {
  openAppearanceSettings,
  personalSettingsPath,
  seedPersonalAppearance,
} from './_helpers/personal-settings.test-helper';
import { homeEnv, userDataDirFor } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';

function createTestDirs(prefix: string): { tmpHome: string; projectDir: string } {
  return {
    tmpHome: realpathSync.native(mkdtempSync(join(tmpdir(), `${prefix}-home-`))),
    projectDir: realpathSync.native(mkdtempSync(join(tmpdir(), `${prefix}-project-`))),
  };
}

function savedDarkTheme(background: string): string {
  const palette = Object.fromEntries(
    Array.from('0123456789ABCDEF', (digit) => [
      `base0${digit}`,
      digit === '0' ? background : '#e8eef4',
    ]),
  );
  return stringify({ system: 'base16', name: 'Night', variant: 'dark', palette });
}

function paintedBackground(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.backgroundColor = 'var(--background)';
    document.body.append(probe);
    const { backgroundColor } = getComputedStyle(probe);
    probe.remove();
    return backgroundColor;
  });
}

test.describe('personal settings and native appearance smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('the app starts in the saved theme and follows Appearance, a palette and Reduce transparency', async ({
    captureStderrFor,
  }) => {
    const { tmpHome, projectDir: brainDir } = createTestDirs('ok-theme-sync');
    seedPersonalAppearance(tmpHome, { theme: 'dark', colorThemeDark: 'saved-night' });
    const themesDir = join(smokeUserHomeDir(tmpHome), SAVED_THEMES_DIRNAME);
    mkdirSync(themesDir, { recursive: true });
    writeFileSync(join(themesDir, 'night.yaml'), savedDarkTheme('#102030'));
    const app = await electron.launch(
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: {
          ...homeEnv(tmpHome),
          OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
          OK_CLOUD_TEST_CREDENTIAL_SEED: NOBODY_SIGNED_IN_SEED,
        },
        timeout: 30_000,
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });
    const page = await waitForWindowByMode(app, 'main');
    const html = page.locator('html');
    const themeSource = () => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
    const pick = (mode: 'Light' | 'Dark' | 'System') =>
      page.getByRole('radio', { name: mode, exact: true }).click();
    const media = await app.context().newCDPSession(page);
    const reduceTransparency = (value: 'reduce' | 'no-preference') =>
      media.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-transparency', value }],
      });

    expect(await themeSource()).toBe('dark');
    await page.emulateMedia({ colorScheme: null });
    await reduceTransparency('no-preference');
    await openAppearanceSettings(page);

    await test.step('a theme file kept on this computer paints the page', async () => {
      await expect(html).toHaveClass(/\belectron-mode\b/);
      await expect(html).toHaveClass(/\bdark\b/);
      await expect(html).toHaveAttribute('data-color-theme', 'saved-night');
      await expect.poll(() => paintedBackground(page)).toBe('rgb(16, 32, 48)');
    });

    await test.step('the app follows each pick in Appearance', async () => {
      for (const [mode, source] of [
        ['Light', 'light'],
        ['Dark', 'dark'],
        ['System', 'system'],
      ] as const) {
        await pick(mode);
        await expect
          .poll(themeSource, {
            timeout: 5_000,
            message: `the app never applied the ${source} theme picked in Appearance`,
          })
          .toBe(source);
      }
    });

    await test.step('a palette of the other mode repaints the page and leaves the app following the system', async () => {
      const systemDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
      const slot = systemDark ? 'dark' : 'light';
      const [palette, paletteId] = systemDark
        ? ['Catppuccin Latte', 'catppuccin-latte']
        : ['Dracula', 'dracula'];
      const dark = () => html.evaluate((root) => root.classList.contains('dark'));
      await expect.poll(dark).toBe(systemDark);
      await page.getByRole('button', { name: 'Change color themes' }).click();
      await page
        .getByRole('button', { name: `Use ${palette} as the ${slot} theme`, exact: true })
        .click();
      await expect(html).toHaveAttribute('data-color-theme', paletteId);
      await expect.poll(dark).toBe(!systemDark);
      expect(await themeSource()).toBe('system');

      await page
        .getByRole('button', { name: `Use Default as the ${slot} theme`, exact: true })
        .click();
      await expect(html).not.toHaveAttribute('data-color-theme');
      await expect.poll(dark).toBe(systemDark);
      expect(await themeSource()).toBe('system');
      expect(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(
        systemDark,
      );
    });

    await test.step('Reduce transparency takes the material off the window and gives it back', async () => {
      const window = await app.browserWindow(page);
      const materials = await window.evaluateHandle((win: Electron.BrowserWindow) => {
        const set = win.setVibrancy.bind(win);
        const seen: (string | null)[] = [];
        win.setVibrancy = (material) => {
          seen.push(material);
          set(material);
        };
        return seen;
      });
      await reduceTransparency('reduce');
      await expect.poll(() => materials.jsonValue()).toEqual([null]);
      await reduceTransparency('no-preference');
      await expect.poll(() => materials.jsonValue()).toEqual([null, 'sidebar']);
    });

    await test.step('quick picks settle on the last one, in the app and in the settings file', async () => {
      await pick('Light');
      await pick('System');
      await pick('Dark');
      await expect
        .poll(() => parse(readFileSync(personalSettingsPath(tmpHome), 'utf8')).appearance.theme, {
          message: 'the last pick never reached this computer’s settings file',
        })
        .toBe('dark');
      await expect.poll(themeSource, { timeout: 5_000 }).toBe('dark');
      await expect(page.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();
      await expect(html).toHaveClass(/\bdark\b/);
    });
  });

  test('a hand edit to this device’s settings sets the theme and menu language with no brain open', async ({
    captureStderrFor,
  }) => {
    const startedAt = performance.now();
    const { tmpHome, projectDir: brainDir } = createTestDirs('ok-theme-device-file');
    seedPersonalAppearance(tmpHome, { theme: 'light', language: 'en' });
    const settingsPath = personalSettingsPath(tmpHome);

    const pinned = desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
      env: {
        ...homeEnv(tmpHome),
        OK_CLOUD_ORIGIN: UNREACHABLE_CLOUD_ORIGIN,
        OK_CLOUD_TEST_CREDENTIAL_SEED: NOBODY_SIGNED_IN_SEED,
      },
      timeout: 30_000,
    });
    const { OPENKNOWLEDGE_LANG: _pinnedLanguage, ...unpinnedEnv } = pinned.env ?? {};
    const app = await electron.launch({ ...pinned, env: unpinnedEnv });
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });
    const main = await waitForWindowByMode(app, 'main');
    const menuLabels = () =>
      app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.items.map((item) => item.label) ?? []);

    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource))
      .toBe('light');
    await expect.poll(menuLabels).toContain('File');
    await expect
      .poll(
        () =>
          main.evaluate(
            () => window.okDesktop?.shellWindow?.localEndpoint.current().state ?? 'none',
          ),
        {
          timeout: 30_000,
          message: 'the background host never served this device’s settings to the app',
        },
      )
      .toBe('available');
    const spellingLanguages = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.webContents.session.getSpellCheckerLanguages(),
      );
    const checkedBefore = await spellingLanguages();

    const staged = `${settingsPath}.edit`;
    writeFileSync(staged, 'appearance:\n  theme: dark\n  language: fr\n');
    if (process.platform === 'win32') {
      const script = fileURLToPath(
        new URL('./_helpers/replace-settings.windows.py', import.meta.url),
      );
      const testInfo = test.info();
      const timeout =
        testInfo.timeout === 0
          ? undefined
          : Math.floor(testInfo.timeout - (performance.now() - startedAt));
      if (timeout !== undefined && timeout <= 0)
        throw new Error('Test deadline reached before replacing settings');
      const python = process.env.OK_PYTHON ?? 'python.exe';
      execFileSync(python, ['-I', '-S', script, staged, settingsPath], {
        timeout,
        windowsHide: true,
      });
    } else {
      renameSync(staged, settingsPath);
    }

    await expect
      .poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), { timeout: 5_000 })
      .toBe('dark');
    await expect.poll(menuLabels, { timeout: 5_000 }).toContain('Fichier');
    expect(await spellingLanguages()).toEqual(checkedBefore);

    await main.reload();
    await main.getByRole('heading', { level: 1 }).first().waitFor();
    expect(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark');
  });
});
