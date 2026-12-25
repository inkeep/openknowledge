import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_DEVICE_BRAIN_SETTINGS_PATH } from '@inkeep/openknowledge-core/local-api';
import { brainKey } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication } from '@playwright/test';
import { parseDocument } from 'yaml';
import { clickAppMenuItem } from './_helpers/app-menu.ts';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { personalSettingsPath } from './_helpers/personal-settings.test-helper';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function readMenuItem(app: ElectronApplication, menu: string, label: string) {
  return app.evaluate(
    ({ Menu }, wanted) => {
      const item = Menu.getApplicationMenu()
        ?.items.find((top) => top.label === wanted.menu)
        ?.submenu?.items.find((entry) => entry.label === wanted.label);
      return item && { enabled: item.enabled, checked: item.checked };
    },
    { menu, label },
  );
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('File and View menus of a brain window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('New file, New folder, Duplicate and Show hidden files act on the brain the page shows', async ({
    captureStderrFor,
  }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-native-menus-home-')));
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-native-menus-')));
    writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
    writeFileSync(join(brainDir, 'image.png'), PNG_BYTES);
    mkdirSync(join(brainDir, 'pictures'));

    const app = await launchDesktopInHome(
      home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(home)}`],
        timeout: 30_000,
        env: pickedFoldersEnv(brainDir),
      }),
    );
    captureStderrFor(app, { home, cleanupDirs: [brainDir, home] });
    const page = await waitForWindowByMode(app, 'main');
    const { brainId } = await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
    const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
    await expect(row('image.png')).toBeVisible({ timeout: 45_000 });

    const pictures = row('pictures');
    await pictures.focus();
    await pictures.press('ArrowRight');
    await expect(pictures).toHaveAttribute('aria-expanded', 'true');

    for (const { label, draft, name, created, arrive } of [
      {
        label: 'New file',
        draft: /rename Untitled\.md/i,
        name: 'menu-page',
        created: 'menu-page-kept.md',
        arrive: { row: 'photo.png', path: join('pictures', 'photo.png') },
      },
      {
        label: 'New folder',
        draft: /rename New Folder/i,
        name: 'menu-folder',
        created: 'menu-folder-kept',
        arrive: { row: 'aaa-arrival', path: join('aaa-arrival', 'child.md') },
      },
    ]) {
      await test.step(`File, ${label}: the typed name keeps focus while a file saved by another program appears`, async () => {
        await clickAppMenuItem(app, page, { label, accelerator: null });
        const input = page.getByRole('textbox', { name: draft });
        await expect(input).toBeFocused();
        await page.keyboard.type(name);

        const outside = join(brainDir, arrive.path);
        mkdirSync(dirname(outside), { recursive: true });
        writeFileSync(outside, PNG_BYTES);
        await expect(row(arrive.row)).toBeVisible({ timeout: 15_000 });

        await expect(input).toBeFocused();
        await page.keyboard.type('-kept');
        await expect(input).toHaveValue(created);
        await page.keyboard.press('Enter');
        await expect(input).toHaveCount(0);
        await expect(row(created)).toBeVisible();
        await expect.poll(() => existsSync(join(brainDir, created))).toBe(true);
      });
    }

    await test.step('File, Duplicate copies the image chosen in Files', async () => {
      await row('image.png').click();
      await expect(page).toHaveURL(/#\/__asset__\/image\.png$/);
      await clickAppMenuItem(app, page, { label: 'Duplicate', accelerator: null });
      await expect(row('image copy.png')).toBeVisible({ timeout: 30_000 });
      expect(readFileSync(join(brainDir, 'image copy.png'))).toEqual(PNG_BYTES);
    });

    await test.step('Duplicate greys for a brain that cannot duplicate, until the page reports what its own brain can do', async () => {
      const duplicateEnabled = async () => (await readMenuItem(app, 'File', 'Duplicate'))?.enabled;
      await row('start.md').click();
      await expect(page).toHaveURL(/#\/start\.md$/);
      await expect.poll(duplicateEnabled).toBe(true);
      await page.evaluate((capabilities) => {
        window.okDesktop?.editor?.notifyServerCapabilitiesChanged?.({
          fileOps: { ...capabilities, duplicate: false },
        });
      }, ALL_FILE_OPS_CAPABILITIES);
      await expect.poll(duplicateEnabled, { timeout: 30_000 }).toBe(false);
      await page.reload();
      await expect.poll(duplicateEnabled, { timeout: 30_000 }).toBe(true);
    });

    await test.step('View, Show hidden files takes its check back when the change is refused', async () => {
      const checked = async () => (await readMenuItem(app, 'View', 'Show hidden files'))?.checked;
      await expect.poll(checked).toBe(false);
      const key = brainKey({ host: 'device', brainId });
      const settings = personalSettingsPath(home);
      const endpoint = LOCAL_DEVICE_BRAIN_SETTINGS_PATH.replace(
        '{brainKey}',
        encodeURIComponent(key),
      );
      const writeHeld = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      await page.route(
        (url) => url.pathname === endpoint,
        async (route) => {
          if (route.request().method() === 'PATCH') {
            writeHeld.resolve();
            await releaseWrite.promise;
            const document = parseDocument(
              existsSync(settings) ? readFileSync(settings, 'utf8') : '{}',
            );
            document.setIn(['brains', key, 'files'], 'blocked');
            mkdirSync(dirname(settings), { recursive: true });
            writeFileSync(settings, document.toString());
          }
          await route.continue();
        },
      );
      const refusal = page.waitForResponse(
        (reply) =>
          new URL(reply.url()).pathname === endpoint && reply.request().method() === 'PATCH',
      );
      await clickAppMenuItem(app, page, { label: 'Show hidden files', accelerator: null });
      await writeHeld.promise;
      await expect.poll(checked).toBe(true);
      releaseWrite.resolve();
      const response = await refusal;
      expect(response.status()).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'SETTINGS_UNREADABLE' });
      await expect(page.getByText('Not saved', { exact: true })).toBeVisible();
      await expect.poll(checked).toBe(false);
    });
  });
});
