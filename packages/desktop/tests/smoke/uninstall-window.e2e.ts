import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { seedPersonalAppearance } from './_helpers/personal-settings.test-helper';
import { SMOKE_ENABLED, userDataDirFor } from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const DARWIN = process.platform === 'darwin';

async function openFolderPicker(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  theme: 'dark' | 'light',
): Promise<{ app: ElectronApplication; picker: Page }> {
  const home = mkdtempSync(join(tmpdir(), 'ok-uninstall-window-'));
  seedPersonalAppearance(home, { theme });
  const app = await launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      env: { OK_UNINSTALL_UI_PREVIEW: 'picker' },
    }),
  );
  captureStderrFor(app, { home, cleanupDirs: [home] });
  const shown = () => app.windows().find((page) => page.url().includes('/uninstall.html'));
  await expect
    .poll(() => shown() !== undefined, {
      timeout: 20_000,
      message: 'the app never opened its uninstall window',
    })
    .toBe(true);
  const picker = shown();
  if (picker === undefined) throw new Error('the uninstall window closed on its own');
  await expect(picker.getByRole('heading', { name: 'Uninstall OpenKnowledge?' })).toBeVisible();
  return { app, picker };
}

test.describe('the uninstall window on this Mac', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!DARWIN, 'macOS uninstall handoff');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('closing the folder picker calls the uninstall off', async ({ captureStderrFor }) => {
    const { app, picker } = await openFolderPicker(captureStderrFor, 'dark');

    await test.step('the window carries only the uninstall bridge, the app’s font and its theme', async () => {
      const main = await waitForWindowByMode(app, 'main');
      const bridges = (page: Page) =>
        page.evaluate(() => ({
          uninstall: Object.keys(Reflect.get(window, 'okUninstall') ?? {}).sort(),
          desktop: 'okDesktop' in window,
        }));
      expect(await bridges(main)).toEqual({ uninstall: [], desktop: true });
      expect(await bridges(picker)).toEqual({ uninstall: ['ready', 'send'], desktop: false });
      expect(
        await picker.evaluate(async () => {
          await document.fonts.ready;
          return [...document.fonts]
            .filter((face) => face.family.replace(/["']/g, '') === 'Inter Variable')
            .map((face) => face.status);
        }),
      ).toContain('loaded');
      await expect(picker.locator('html')).toHaveClass(/\bdark\b/);
    });

    const next = app.waitForEvent('window', { timeout: 20_000 });
    await picker.close();
    await expect((await next).getByRole('heading')).toHaveText('Picker cancelled');
  });

  test('the folders ticked in the picker are the ones main takes, and no others', async ({
    captureStderrFor,
  }) => {
    const { app, picker } = await openFolderPicker(captureStderrFor, 'light');

    await expect(picker.locator('html')).not.toHaveClass(/\bdark\b/);
    await expect(picker.getByRole('checkbox', { name: /^Remove OpenKnowledge from / })).toHaveCount(
      3,
    );
    await picker
      .getByRole('checkbox', { name: /^Remove OpenKnowledge from .*\/Work\/Team Handbook$/ })
      .click();
    const next = app.waitForEvent('window', { timeout: 20_000 });
    await picker.getByRole('button', { name: 'Uninstall OpenKnowledge' }).click();
    await expect((await next).getByRole('heading')).toHaveText(
      /^Picker confirmed: [^,]*\/Work\/Team Handbook$/,
    );
    expect(picker.isClosed()).toBe(true);
  });
});
