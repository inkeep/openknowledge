import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { editorBody } from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

test.describe('background-throttle smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a window opts out of Chromium background throttling while words typed in it are unsent, and back in once they are', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-bg-throttle-home-'));
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-bg-throttle-project-'));
    writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');

    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        timeout: 30_000,
        env: pickedFoldersEnv(brainDir),
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });

    const mainWindow = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(mainWindow, brainDir, storedDocumentPath('start.md'));
    const editor = editorBody(mainWindow);
    await editor.getByText('Seed document.').click();

    const nativeWindow = await app.browserWindow(mainWindow);
    await expect
      .poll(() =>
        nativeWindow.evaluate(
          ({ webContents }: Electron.BrowserWindow) => webContents.backgroundThrottling,
        ),
      )
      .toBe(true);
    const throttling = await nativeWindow.evaluateHandle(
      ({ webContents }: Electron.BrowserWindow) => {
        const seen = [webContents.backgroundThrottling];
        const setBackgroundThrottling = webContents.setBackgroundThrottling.bind(webContents);
        webContents.setBackgroundThrottling = (allowed) => {
          setBackgroundThrottling(allowed);
          seen.push(webContents.backgroundThrottling);
        };
        return seen;
      },
    );

    await mainWindow.keyboard.press('7');
    await expect(editor).toContainText('7');
    await expect
      .poll(
        async () => {
          const seen = await throttling.jsonValue();
          return { before: seen[0], wentOff: seen.includes(false), now: seen.at(-1) };
        },
        { message: 'throttling goes off while the typed character is unsent, then on again' },
      )
      .toEqual({ before: true, wentOff: true, now: true });
  });
});
