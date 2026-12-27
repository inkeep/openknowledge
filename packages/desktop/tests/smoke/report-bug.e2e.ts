import { mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { clickAppMenuItem } from './_helpers/app-menu';
import { smokeUserHomeDir } from './_helpers/app-product.ts';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  homeEnv,
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

async function bootEditorWindow(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<{ app: ElectronApplication; page: Page; tmpHome: string }> {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-report-bug-home-')));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-report-bug-project-')));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');

  const app = await electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${join(tmpHome, 'electron-userdata')}`],
      timeout: 30_000,
      env: {
        ...process.env,
        ...homeEnv(tmpHome),
        OK_DESKTOP_E2E_SMOKE: '1',
        ...pickedFoldersEnv(brainDir),
      },
    }),
  );
  captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome, brainDir] });

  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, brainDir, storedDocumentPath('start.md'));
  await expect(
    page.getByTestId('sidebar-toolbar').getByRole('button', { name: 'New file' }),
  ).toBeVisible({ timeout: 30_000 });

  return { app, page, tmpHome };
}

const MENU_PAINT_CSS =
  '[role="menu"], [role="menu"] * { animation: none !important; transition: none !important; }\n' +
  '[role="menu"] { background: rgb(255, 0, 255) !important; opacity: 1 !important; ' +
  'transform: none !important; }\n' +
  '[role="menu"] * { opacity: 0 !important; }\n';

async function attachPreview(name: string, dataUrl: string): Promise<void> {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  await test.info().attach(name, {
    body: Buffer.from(base64, 'base64'),
    contentType: 'image/png',
  });
}

async function screenshotIn(dialog: Locator, name: string): Promise<string> {
  const image = dialog.getByRole('img', { name: 'Preview of the screenshot' });
  await expect(image, "main's capture of the window came back empty").toBeVisible();
  const source = await image.getAttribute('src');
  if (source === null) throw new Error('the screenshot preview has no image');
  await attachPreview(name, source);
  return source;
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Report-a-bug entry points', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('the menus and the palette open their dialogs, and a report holds the window as it was, an open menu included', async ({
    captureStderrFor,
  }) => {
    const { app, page, tmpHome } = await bootEditorWindow(captureStderrFor);
    const composeDialog = page.getByRole('dialog', { name: 'Report a bug' });
    const openFromHelpMenu = async () => {
      await clickAppMenuItem(app, page, { label: 'Report a bug…', accelerator: null });
      await expect(composeDialog).toBeVisible({ timeout: 10_000 });
    };

    await test.step('Help > Send feedback and File > New brain open their dialogs', async () => {
      await clickAppMenuItem(app, page, { label: 'Send feedback…', accelerator: null });
      const feedback = page.getByRole('dialog', { name: 'How do you like OpenKnowledge?' });
      await expect(feedback).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press('Escape');
      await expect(feedback).toBeHidden();

      await clickAppMenuItem(app, page, { label: 'New brain…', accelerator: null });
      const newBrain = page.getByTestId('create-project-dialog');
      await expect(newBrain).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press('Escape');
      await expect(newBrain).toBeHidden();
    });

    await test.step('the palette opens the dialog, and Create report lands one zip shown in review', async () => {
      await page.keyboard.press('ControlOrMeta+k');
      const paletteRow = page.getByTestId('command-palette-report-bug');
      await expect(paletteRow).toBeVisible({ timeout: 10_000 });
      await paletteRow.click();
      await expect(composeDialog).toBeVisible({ timeout: 10_000 });

      await composeDialog
        .getByRole('textbox', { name: /What happened/ })
        .fill('Report-a-bug smoke note');
      await composeDialog.getByRole('button', { name: 'Create report' }).click();

      const reviewDialog = page.getByRole('dialog', { name: 'Review your report' });
      await expect(reviewDialog).toBeVisible({ timeout: 30_000 });
      await expect(reviewDialog.getByText(/secrets redacted/)).toBeVisible();
      await expect(reviewDialog.getByRole('button', { name: 'Send report' })).toBeVisible();

      const reportsDir = join(smokeUserHomeDir(tmpHome), 'bug-reports');
      const zips = readdirSync(reportsDir).filter((name) => name.endsWith('.zip'));
      expect(zips).toEqual([expect.stringMatching(/-bugreport\.zip$/)]);
      const [zipName = ''] = zips;
      expect(statSync(join(reportsDir, zipName)).size).toBeGreaterThan(0);
      await expect(reviewDialog.getByTitle(zipName)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(reviewDialog).toBeHidden();
    });

    await test.step('a report opened from the Help menu over an open context menu shows that menu', async () => {
      const row = page.getByRole('treeitem', { name: /start\.md/ });
      await expect(row).toBeVisible({ timeout: 15_000 });
      await row.hover();
      await openFromHelpMenu();
      const withoutMenu = await screenshotIn(composeDialog, 'preview-without-menu');
      await page.keyboard.press('Escape');
      await expect(composeDialog).toBeHidden();

      await row.click({ button: 'right' });
      const contextMenu = page
        .getByRole('menu')
        .filter({ has: page.getByRole('menuitem', { name: /rename/i }) });
      await expect(contextMenu).toBeVisible({ timeout: 10_000 });
      await page.addStyleTag({ content: MENU_PAINT_CSS });
      await expect(contextMenu).toHaveCSS('background-color', 'rgb(255, 0, 255)');
      await expect(contextMenu).toHaveCSS('opacity', '1');
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      const menuBox = await contextMenu.boundingBox();
      if (!menuBox) throw new Error('context menu reported no bounding box');

      await openFromHelpMenu();
      const withMenu = await screenshotIn(composeDialog, 'preview-with-menu');

      const painted = await app.evaluate(
        ({ nativeImage }, images) => {
          const fraction = (dataUrl: string): number => {
            const bitmap = nativeImage.createFromDataURL(dataUrl).toBitmap();
            let matched = 0;
            for (let i = 0; i < bitmap.length; i += 4) {
              if (bitmap[i] > 200 && bitmap[i + 1] < 80 && bitmap[i + 2] > 200) matched += 1;
            }
            return bitmap.length === 0 ? 0 : matched / (bitmap.length / 4);
          };
          return { without: fraction(images.without), with: fraction(images.with) };
        },
        { without: withoutMenu, with: withMenu },
      );

      const viewport = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }));
      const menuFraction = (menuBox.width * menuBox.height) / (viewport.width * viewport.height);
      const detail =
        `the menu covers ${(menuFraction * 100).toFixed(3)}% of the viewport; its paint covers ` +
        `${(painted.with * 100).toFixed(3)}% of the preview with it open and ` +
        `${(painted.without * 100).toFixed(3)}% without`;
      expect(painted.without, detail).toBeLessThan(menuFraction * 0.1);
      expect(painted.with, detail).toBeGreaterThan(menuFraction * 0.5);
      expect(painted.with, detail).toBeLessThan(menuFraction * 1.1);
    });
  });
});
