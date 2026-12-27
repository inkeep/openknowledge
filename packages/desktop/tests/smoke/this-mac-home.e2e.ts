import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { BACKGROUND_START_TRIES } from '../../src/main/background/start-tries';
import { clickAppMenuItem, focusAppWindow, focusWindowInMain } from './_helpers/app-menu';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { openFolderInWindow } from './_helpers/brain-window';
import {
  desktopLaunchOptions,
  resolveDesktopTarget,
  UNREACHABLE_CLOUD_ORIGIN,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { openFolderAsBrain, pickedFoldersEnv } from './_helpers/local-brains';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const LOCAL_ENDPOINT_WAIT_MS = BACKGROUND_START_TRIES * 26_000;

const TARGET = resolveDesktopTarget();
const unregisteredHomes = new Set<string>();

test.describe.configure({ lock: '-exclusive-' });

test.describe("This Mac's Home in a signed-out window", () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const homes = [...unregisteredHomes];
    unregisteredHomes.clear();
    await stopBackgroundHostsBeforeRemoving(homes);
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });

  test('a signed-out main window opens on Home, asks the Cloud nothing, refuses to open the home folder or a drive as a brain, and follows the application menu', async ({
    captureStderrFor,
  }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-this-mac-menu-')));
    unregisteredHomes.add(home);
    const brainDir = join(home, 'menu-brain');
    mkdirSync(brainDir);
    writeFileSync(join(brainDir, 'start.md'), '# Start\n');
    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        env: { OK_DESKTOP_E2E_SMOKE: '1', ...pickedFoldersEnv(home, parse(home).root, brainDir) },
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [home] });
    unregisteredHomes.delete(home);
    const cloudRequests: string[] = [];
    const pageOrigins = new Set<string>();
    app.context().on('request', (request) => {
      const { origin } = new URL(request.url());
      pageOrigins.add(origin);
      if (origin === UNREACHABLE_CLOUD_ORIGIN) cloudRequests.push(request.url());
    });
    const page = await waitForWindowByMode(app, 'main');
    await page.waitForFunction(
      () => window.okDesktop?.shellWindow?.localEndpoint.current().state === 'available',
      null,
      { timeout: LOCAL_ENDPOINT_WAIT_MS },
    );
    const homeAddress = /\/this-device\/?$/;
    await expect(page).toHaveURL(homeAddress);
    const homePage = page.getByRole('main');
    for (const action of [/^Sign in$/, /^New brain/, /^Open folder/, /^Open file/])
      await expect(homePage.getByRole('button', { name: action })).toBeVisible({ timeout: 30_000 });

    await test.step('the home folder and the top of a drive are refused as brains', async () => {
      for (const refusal of [
        /^This is your home directory, not a brain\./,
        /^This is the top of a drive, not a brain folder\./,
      ])
        expect(await openFolderAsBrain(page)).toEqual({
          kind: 'failed',
          failure: { kind: 'cannot-open', message: expect.stringMatching(refusal) },
        });
    });

    const { origin } = await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
    const brainPath = new URL(page.url()).pathname;
    const windowId = await focusAppWindow(app, page);
    const viewMenuState = async () => {
      if ((await app.evaluate(focusWindowInMain, windowId)) !== 'focused') return null;
      return app.evaluate(({ BrowserWindow, Menu }, windowId) => {
        if (BrowserWindow.getFocusedWindow()?.id !== windowId) return null;
        const items = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View')
          ?.submenu?.items;
        return {
          back: items?.find((item) => item.label === 'Back')?.enabled,
          showHiddenFiles: items?.find((item) => item.label === 'Show hidden files')?.enabled,
        };
      }, windowId);
    };

    await expect.poll(viewMenuState).toEqual({ back: true, showHiddenFiles: true });
    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await expect(page).toHaveURL(homeAddress);
    await expect.poll(viewMenuState).toEqual({ back: true, showHiddenFiles: false });

    const sidebar = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
    await expect(sidebar).toHaveAttribute('aria-expanded', 'true');
    await clickAppMenuItem(app, page, { label: 'Hide sidebar', accelerator: null });
    await expect(sidebar).toHaveAttribute('aria-expanded', 'false');
    await clickAppMenuItem(app, page, { label: 'Show sidebar', accelerator: null });
    await expect(sidebar).toHaveAttribute('aria-expanded', 'true');

    const documentTab = page.getByRole('button', { name: 'Close start.md', exact: true });
    await clickAppMenuItem(app, page, { label: 'Back', accelerator: null });
    await expect.poll(() => new URL(page.url()).pathname).toBe(brainPath);
    await expect(documentTab).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(homeAddress);
    await expect(sidebar).toBeVisible();
    await clickAppMenuItem(app, page, { label: 'Forward', accelerator: null });
    await expect.poll(() => new URL(page.url()).pathname).toBe(brainPath);
    await expect(documentTab).toBeVisible();

    expect([...pageOrigins]).toContain(origin);
    expect(cloudRequests).toEqual([]);
  });
});
