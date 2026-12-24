import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { brainOpenLink } from './_helpers/app-product.ts';
import { localBrainShownAt, openFolderInWindow } from './_helpers/brain-window';
import { expectCaptureHomeMatchesProcess } from './_helpers/capture-home.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { openNativeDeepLink } from './_helpers/native-deep-link.test-helper.ts';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import { launchAgainInHome } from './_helpers/second-launch';
import { seedFiles } from './_helpers/seed-files';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const DARWIN = process.platform === 'darwin';
const LINKED_PATH = storedDocumentPath('notes/meeting.md');

test.describe.configure({ lock: '-exclusive-' });

test.describe('a link opened while the app runs, handed over by open(1) on macOS and by a second launch on Windows and Linux', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('moves the window showing the brain to the linked file in a folder of that brain', async ({
    captureStderrFor,
  }) => {
    const tmpHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-deep-link-home-')));
    const brainDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-deep-link-')));
    seedFiles(brainDir, {
      'start.md': '# Start Doc\n\nWhere the window starts.\n',
      'notes/meeting.md': '# Meeting Notes\n\nNested doc smoke.\n',
    });
    const options = desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${join(tmpHome, 'electron-userdata')}`],
      timeout: 30_000,
      env: pickedFoldersEnv(brainDir),
    });
    const app = await launchDesktopInHome(tmpHome, options);
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });
    await expectCaptureHomeMatchesProcess(app);
    const page = await waitForWindowByMode(app, 'main');
    const { brainId } = await openFolderInWindow(page, brainDir);

    const link = brainOpenLink(brainDir, LINKED_PATH);
    if (DARWIN) await openNativeDeepLink(app, link, test.info().timeout);
    else await launchAgainInHome(tmpHome, options, [link]);

    await expect
      .poll(() => decodeURIComponent(new URL(page.url()).hash), {
        timeout: 15_000,
        message: 'the window showing the brain never moved to the linked document',
      })
      .toBe(`#/${LINKED_PATH}`);
    expect(localBrainShownAt(page.url())).toBe(brainId);
    await expect(page.getByRole('heading', { name: 'Meeting Notes' })).toBeVisible({
      timeout: 30_000,
    });

    if (DARWIN)
      await test.step('the page learns the app registered with macOS for a scheme, and that an unknown scheme has none', async () => {
        const name = await app.evaluate(
          async ({ app: electronApp }) =>
            (await electronApp.getApplicationInfoForProtocol('https://')).name,
        );
        expect(name).not.toBe('');
        const lookup = (scheme: string) =>
          page.evaluate((asked) => window.okDesktop?.shell.detectProtocol(asked), scheme);
        expect(await lookup('https')).toEqual({ installed: true, displayName: name });
        expect(await lookup(`ok-unregistered-${randomUUID()}`)).toEqual({ installed: false });
      });
  });
});
