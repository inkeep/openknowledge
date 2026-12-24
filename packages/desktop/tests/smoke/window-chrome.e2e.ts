import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, JSHandle } from '@playwright/test';
import { CHROME_BG } from '../../src/main/window-chrome.ts';
import { editorWindowMinSize } from '../../src/main/window-min-size.ts';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { BOOT_LOG_CAP_MS, waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const DARWIN = process.platform === 'darwin';

const HEADER_SETTLE_FRAMES = 4;

const MACOS_WINDOW_BUTTONS_WIDTH_PX = 60;

interface SeededHome {
  tmpHome: string;
  projectDir: string;
}

function seedHomeWithBrainFolder(): SeededHome {
  const tmpHome = mkdtempSync(join(tmpdir(), 'ok-window-chrome-'));
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-window-chrome-project-'));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  return { tmpHome, projectDir: brainDir };
}

function launchApp(
  tmpHome: string,
  extraEnv: Record<string, string> = {},
): Promise<ElectronApplication> {
  return launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
      timeout: 30_000,
      env: { OK_DESKTOP_E2E_SMOKE: '1', ...extraEnv },
    }),
  );
}

interface HeaderFitReading {
  headerHeight: number;
  outsideRow: string[];
  outsideWindow: string[];
  overlapping: string[];
  paneControls: string[];
  underWindowControls: string[];
}

function readSettledHeaderFit(frames: number): Promise<HeaderFitReading | null> {
  const read = (): HeaderFitReading | null => {
    const header = document.querySelector<HTMLElement>('header[data-app-header]');
    if (!header) return null;
    const headerRect = header.getBoundingClientRect();
    const isShown = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== 'hidden';
    };
    const labelOf = (element: Element) =>
      element.getAttribute('aria-label') ??
      element.getAttribute('data-testid') ??
      (element.textContent ?? '').trim().slice(0, 32);
    const controls = [
      ...header.querySelectorAll(
        'button, a[href], [data-slot="badge"], [data-testid$="-badge"], [data-testid="header-pane-divider"]',
      ),
    ]
      .filter(isShown)
      .map((element) => ({
        element,
        label: labelOf(element),
        rect: element.getBoundingClientRect(),
      }));
    const overlapping: string[] = [];
    for (const [index, a] of controls.entries()) {
      for (const b of controls.slice(index + 1)) {
        if (a.element.contains(b.element) || b.element.contains(a.element)) continue;
        const across = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const down = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (across > 0.5 && down > 0.5) overlapping.push(`${a.label} x ${b.label}`);
      }
    }
    const overlay = (
      navigator as Navigator & {
        windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect(): DOMRect };
      }
    ).windowControlsOverlay;
    const titlebar = overlay?.visible === true ? overlay.getTitlebarAreaRect() : null;
    return {
      headerHeight: Math.round(headerRect.height),
      outsideRow: controls
        .filter(
          ({ rect }) => rect.top < headerRect.top - 0.5 || rect.bottom > headerRect.bottom + 0.5,
        )
        .map(({ label }) => label),
      outsideWindow: controls
        .filter(({ rect }) => rect.left < -0.5 || rect.right > window.innerWidth + 0.5)
        .map(({ label }) => label),
      overlapping,
      paneControls: [
        ...header.querySelectorAll(
          '[data-testid="header-pane-divider"], [data-testid^="header-pane-button-"]',
        ),
      ]
        .filter(isShown)
        .map((element) => element.getAttribute('data-testid') ?? ''),
      underWindowControls:
        titlebar === null
          ? []
          : controls
              .filter(
                ({ rect }) =>
                  rect.left < titlebar.x - 0.5 || rect.right > titlebar.x + titlebar.width + 0.5,
              )
              .map(({ label }) => label),
    };
  };
  return new Promise((resolve) => {
    const readings = [JSON.stringify(read())];
    const sample = () => {
      readings.push(JSON.stringify(read()));
      if (readings.length > frames) {
        const settled = readings.every((reading) => reading === readings[0]);
        resolve(settled ? read() : null);
        return;
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

test.describe('Windows/Linux window chrome smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(DARWIN, 'macOS composes its own vibrancy/hiddenInset chrome, not this branch.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a main window applies the non-darwin chrome: solid background, overlay controls, hidden menu bar', {
    tag: '@packaged',
  }, async ({ captureStderrFor }) => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-window-chrome-'));
    const app = await launchApp(tmpHome);
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome] });

    const main = await waitForWindowByMode(app, 'main');
    const winHandle: JSHandle = await app.browserWindow(main);

    const isDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);

    const chrome = await winHandle.evaluate((win: unknown) => {
      const w = win as { getBackgroundColor: () => string; isMenuBarAutoHide: () => boolean };
      return { backgroundColor: w.getBackgroundColor(), menuBarAutoHide: w.isMenuBarAutoHide() };
    });

    expect(chrome.backgroundColor.toLowerCase()).toBe(isDark ? CHROME_BG.dark : CHROME_BG.light);
    expect(chrome.menuBarAutoHide).toBe(true);

    const overlay = await main.evaluate(() => {
      const wco = (navigator as Navigator & { windowControlsOverlay?: { visible: boolean } })
        .windowControlsOverlay;
      return { supported: wco !== undefined, visible: wco?.visible ?? false };
    });
    expect(overlay.supported).toBe(true);

    await expect(main).toHaveURL(/\/this-device\/?$/, { timeout: BOOT_LOG_CAP_MS });
    await expect(main.locator('header[data-app-header]')).toBeVisible();
    await expect
      .poll(() =>
        main.evaluate(
          () =>
            (navigator as Navigator & { windowControlsOverlay?: { visible: boolean } })
              .windowControlsOverlay?.visible === true,
        ),
      )
      .toBe(true);
    const readHeights = () =>
      main.evaluate(() => {
        const wco = (
          navigator as Navigator & { windowControlsOverlay?: { getTitlebarAreaRect(): DOMRect } }
        ).windowControlsOverlay;
        const header = document.querySelector('header[data-app-header]');
        const titlebarArea = wco?.getTitlebarAreaRect().height ?? Number.NaN;
        const appHeader = header?.getBoundingClientRect().height ?? Number.NaN;
        return { titlebarArea, appHeader, fits: Math.abs(titlebarArea - appHeader) <= 1 };
      });
    const sidebarToggle = main.getByRole('button', { name: 'Workspace sidebar', exact: true });
    const toggleStartInMacLayout = () =>
      sidebarToggle.evaluate((toggle, platformClass) => {
        const root = document.documentElement;
        root.classList.replace(platformClass, 'electron-platform-darwin');
        const { left } = toggle.getBoundingClientRect();
        root.classList.replace('electron-platform-darwin', platformClass);
        const leadingPadding = 10;
        return (left - leadingPadding) * window.devicePixelRatio;
      }, `electron-platform-${process.platform}`);
    const unzoomedStart = await toggleStartInMacLayout();
    const pixelRatio = () => main.evaluate(() => window.devicePixelRatio);
    const unzoomedPixelRatio = await pixelRatio();
    const expectPageZoom = (level: number) =>
      expect.poll(pixelRatio).toBeCloseTo(unzoomedPixelRatio * 1.2 ** level, 2);
    const zoomedSteps: Array<{ zoom: 'zoomOut' | 'zoomIn' | 'resetZoom'; level: number }> = [
      { zoom: 'zoomOut', level: -0.5 },
      { zoom: 'resetZoom', level: 0 },
      { zoom: 'zoomIn', level: 0.5 },
      { zoom: 'resetZoom', level: 0 },
    ];
    expect(await readHeights()).toEqual({ titlebarArea: 44, appHeader: 44, fits: true });
    for (const { zoom, level } of zoomedSteps) {
      await main.evaluate((role) => window.okDesktop?.menu?.dispatch({ kind: 'role', role }), zoom);
      await expectPageZoom(level);
      await expect
        .poll(readHeights, {
          message: `the window controls should stay the height of the header after ${zoom}`,
        })
        .toMatchObject({ fits: true })
        .catch(async (error: unknown) => {
          throw new Error(
            `the window controls did not match the header after ${zoom}: ${JSON.stringify(await readHeights())}`,
            { cause: error },
          );
        });
      await expect
        .poll(toggleStartInMacLayout, {
          message: `the sidebar button should stay as far from the macOS window buttons after ${zoom}`,
        })
        .toBeCloseTo(unzoomedStart, 0);
    }
    await main.evaluate(() => window.okDesktop?.menu?.dispatch({ kind: 'role', role: 'zoomOut' }));
    await expectPageZoom(-0.5);
    await main.reload();
    await expectPageZoom(-0.5);
    await expect(sidebarToggle).toBeVisible();
    await expect
      .poll(toggleStartInMacLayout, {
        message: 'a page that loads zoomed out should clear the macOS window buttons',
      })
      .toBeCloseTo(unzoomedStart, 0);
  });
});

test.describe('a main window showing a brain', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('stops shrinking at its minimum size with every header control in one row and clear of the window controls, and tells the page when it enters and leaves fullscreen', async ({
    captureStderrFor,
  }) => {
    const { tmpHome, projectDir: brainDir } = seedHomeWithBrainFolder();
    const app = await launchApp(tmpHome, pickedFoldersEnv(brainDir));
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });

    const editor = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(editor, brainDir);
    const appHeader = editor.getByRole('banner', { name: 'Application' });
    await expect(appHeader.getByRole('button', { name: 'Agents', exact: true })).toBeVisible({
      timeout: 20_000,
    });
    const nativeWindow = await app.browserWindow(editor);

    await test.step('it is resizable down to its minimum size', async () => {
      const { width, height } = editorWindowMinSize(process.platform);
      const resizable = await nativeWindow.evaluate((win: Electron.BrowserWindow) => {
        win.setSize(200, 200, false);
        return win.isResizable();
      });
      expect(resizable).toBe(true);
      await expect
        .poll(() => nativeWindow.evaluate((win: Electron.BrowserWindow) => win.getSize()), {
          timeout: 10_000,
        })
        .toEqual([width, height]);
      await expect
        .poll(() => editor.evaluate(() => window.innerWidth), {
          timeout: 10_000,
          message: 'the page never narrowed to the window’s minimum width',
        })
        .toBeLessThanOrEqual(width);
    });

    await test.step('its header keeps one row with every control in view', async () => {
      const ptyAvailable = await editor.evaluate(
        () => window.okDesktop?.config.ptyAvailable === true,
      );
      await expect
        .poll(() => editor.evaluate(readSettledHeaderFit, HEADER_SETTLE_FRAMES), {
          timeout: 10_000,
          message: 'the app header did not settle into one clean row at the minimum width',
        })
        .toEqual({
          headerHeight: 44,
          outsideRow: [],
          outsideWindow: [],
          overlapping: [],
          paneControls: [
            'header-pane-divider',
            'header-pane-button-editor',
            ...(ptyAvailable ? ['header-pane-button-terminal'] : []),
            'header-pane-button-agents',
          ],
          underWindowControls: [],
        });
    });

    await test.step('the page knows it is fullscreen, also after a reload, and that it no longer is', async () => {
      const firstControl = appHeader.getByRole('button', {
        name: 'Workspace sidebar',
        exact: true,
      });
      const readHeader = async () => ({
        fullscreen: await editor.evaluate(() =>
          document.documentElement.hasAttribute('data-native-fullscreen'),
        ),
        clearsWindowButtons: await firstControl.evaluate(
          (button, width) => button.getBoundingClientRect().left >= width,
          MACOS_WINDOW_BUTTONS_WIDTH_PX,
        ),
      });
      const setFullscreen = (enter: boolean) =>
        nativeWindow.evaluate((win: Electron.BrowserWindow, entering) => {
          const changed = new Promise<boolean>((resolve) => {
            const readState = () => resolve(win.isFullScreen());
            if (entering) win.once('enter-full-screen', readState);
            else win.once('leave-full-screen', readState);
          });
          win.setFullScreen(entering);
          return changed;
        }, enter);

      const windowed = { fullscreen: false, clearsWindowButtons: DARWIN };
      const fullscreen = { fullscreen: true, clearsWindowButtons: false };
      await expect.poll(readHeader).toEqual(windowed);
      expect(await setFullscreen(true)).toBe(true);
      await expect.poll(readHeader).toEqual(fullscreen);
      await editor.reload();
      await expect(firstControl).toBeVisible();
      await expect.poll(readHeader).toEqual(fullscreen);
      expect(await setFullscreen(false)).toBe(false);
      await expect.poll(readHeader).toEqual(windowed);
    });
  });
});
