import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CLIENT_RUNTIME_VERSION_FALLBACK,
  clientVersionHeaders,
} from '@inkeep/openknowledge-core/client-version';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openFolderInWindow } from './_helpers/brain-window';
import { SCREENSHOT_BYTES } from './_helpers/chat-attachments.test-helper';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { SMOKE_ENABLED, userDataDirFor } from './_helpers/platform-gate';
import { editorBody } from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
let endedByFixture: ChildProcess | undefined;

test.describe('the app page in a window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test.afterAll('the app quits when the fixture asks, before the fixture would kill it', () => {
    if (endedByFixture === undefined) return;
    const { exitCode, signalCode } = endedByFixture;
    expect({ exitCode, signalCode }).toEqual({ exitCode: 0, signalCode: null });
  });

  test('keeps the page inside the app, hands a web address to the browser, and lifts background throttling only while typed words are unsent', async ({
    captureStderrFor,
  }) => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'ok-app-page-home-'));
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-app-page-'));
    writeFileSync(join(brainDir, 'chart.png'), SCREENSHOT_BYTES);
    writeFileSync(
      join(brainDir, 'note.md'),
      [
        '# Note',
        '',
        'Seed paragraph. [Guide](https://example.com/field)',
        '',
        '```html preview',
        '<div id="probe">before</div>',
        "<script>document.getElementById('probe').textContent = 'ran';</script>",
        '```',
        '',
        ...Array.from({ length: 100 }, (_, i) => `Observation ${i + 1}.\n`),
        '![Chart](/chart.png)',
        '',
      ].join('\n'),
    );
    const outsideFile = join(brainDir, 'outside.html');
    writeFileSync(outsideFile, '<!doctype html><p id="outside">outside</p>');

    const app = await launchDesktopInHome(
      tmpHome,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
        env: pickedFoldersEnv(brainDir),
      }),
    );
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });
    endedByFixture = app.process();
    const page = await waitForWindowByMode(app, 'main');
    const { origin } = await openFolderInWindow(page, brainDir, storedDocumentPath('note.md'));

    await test.step('an HTML preview runs its script', async () => {
      await expect(page.locator('iframe[title="HTML preview"]')).toBeVisible({ timeout: 30_000 });
      await expect(page.frameLocator('iframe[title="HTML preview"]').locator('#probe')).toHaveText(
        'ran',
      );
    });

    await test.step('Export as PDF saves just the page, including its picture and link, in a home without a Downloads folder', async () => {
      expect(existsSync(join(tmpHome, 'Downloads'))).toBe(false);
      const target = join(tmpHome, 'Export.pdf');
      const saved = await app.evaluateHandle(({ dialog, shell }, filePath) => {
        const names: string[] = [];
        const revealed: string[] = [];
        dialog.showSaveDialog = async (
          ...args: (Electron.BaseWindow | Electron.SaveDialogOptions)[]
        ) => {
          const options = args.at(-1);
          if (options && 'defaultPath' in options && options.defaultPath)
            names.push(options.defaultPath);
          return { canceled: false, filePath };
        };
        shell.showItemInFolder = (path) => revealed.push(path);
        return { names, revealed };
      }, target);
      await expect(page.locator('img[alt="Chart"]')).toBeAttached({ timeout: 15_000 });
      await expect(page.locator('img[alt="Chart"]')).not.toBeInViewport();
      await page.getByRole('button', { name: 'Copy page', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Export as PDF' }).click();
      await expect(page.getByRole('heading', { name: 'PDF saved' })).toBeVisible({
        timeout: 30_000,
      });
      expect((await saved.jsonValue()).names.map((name) => basename(name))).toEqual(['Note.pdf']);
      const pdf = readFileSync(target, 'latin1');
      expect(pdf).toMatch(/^%PDF-/);
      expect(pdf).toContain('/Subtype /Image');
      expect(pdf).toContain('/URI (https://example.com/field)');
      expect(pdf).toContain('/ToUnicode');
      expect(pdf).toContain('/StructTreeRoot');
      expect(pdf).not.toContain('/S /Form');
      expect(pdf).toContain('/S /H1');
      expect(pdf).toContain('/Alt (Chart)');
      expect(pdf.match(/\/Type \/Page\b/g)?.length).toBeGreaterThan(1);
      await page
        .getByRole('button', {
          name: /Reveal in Finder|Reveal in File Explorer|Open containing folder/,
        })
        .click();
      await expect.poll(async () => (await saved.jsonValue()).revealed).toEqual([target]);
    });

    await test.step('the page may call its brain, and an image load may not', async () => {
      const localApiUrl = new URL('/v1/local/metrics/reconciliation', origin).href;
      expect(
        await page.evaluate(async ({ url, headers }) => (await fetch(url, { headers })).status, {
          url: localApiUrl,
          headers: clientVersionHeaders({
            connectionType: 'desktop',
            runtimeVersion: CLIENT_RUNTIME_VERSION_FALLBACK,
          }),
        }),
      ).toBe(200);
      const network = await page.context().newCDPSession(page);
      const imageRequestIds = new Set<string>();
      const answeredStatuses = new Map<string, number>();
      network.on('Network.requestWillBeSent', (event) => {
        if (event.request.url === localApiUrl && event.type === 'Image')
          imageRequestIds.add(event.requestId);
      });
      network.on('Network.responseReceivedExtraInfo', (event) => {
        answeredStatuses.set(event.requestId, event.statusCode);
      });
      await network.send('Network.enable');
      await page.evaluate((url) => {
        const image = new Image();
        image.id = 'local-api-image-probe';
        image.src = url;
        document.body.append(image);
      }, localApiUrl);
      await expect
        .poll(
          () =>
            [...imageRequestIds]
              .map((requestId) => answeredStatuses.get(requestId))
              .find((status) => status !== undefined),
          {
            timeout: 30_000,
            message: "the brain's server refuses an image load from the app's page with 403",
          },
        )
        .toBe(403);
      await network.detach();
      await page.evaluate(() => document.getElementById('local-api-image-probe')?.remove());
    });

    await test.step('an injected handler does not run', async () => {
      const handler = await page.evaluate(
        () =>
          new Promise<{ ran: boolean; directive: string }>((settle) => {
            const probe = window as Window & { injectedHandlerRan?: boolean };
            const timer = setTimeout(
              () => settle({ ran: Boolean(probe.injectedHandlerRan), directive: '' }),
              5_000,
            );
            document.addEventListener(
              'securitypolicyviolation',
              (event) => {
                clearTimeout(timer);
                settle({
                  ran: Boolean(probe.injectedHandlerRan),
                  directive: event.effectiveDirective,
                });
              },
              { once: true },
            );
            const host = document.createElement('div');
            host.innerHTML = '<img src="data:," alt="" onerror="window.injectedHandlerRan = true">';
            document.body.append(host);
          }),
      );
      expect(handler.ran).toBe(false);
      expect(handler.directive).toMatch(/^script-src/);
    });

    await test.step('a file outside the app cannot be read', async () => {
      const outside = await page.evaluate(async (url) => {
        try {
          const response = await fetch(url);
          return `status ${response.status}`;
        } catch {
          return 'refused';
        }
      }, pathToFileURL(outsideFile).href);
      expect(outside).toBe('refused');
    });

    await test.step('the app document keeps its policy under another spelling of its name', async () => {
      const mainDocument = await page.evaluate(async () => {
        const response = await fetch(new URL('/INDEX.HTML', window.location.origin));
        return {
          status: response.status,
          policy: response.headers.get('content-security-policy') ?? '',
        };
      });
      expect(mainDocument.status).toBe(200);
      expect(mainDocument.policy).toMatch(/^script-src 'self'/);
    });

    await test.step('a web address opened from the page goes to the browser and opens no window', async () => {
      const windowCount = () =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
      const windowsBefore = await windowCount();
      const handedToBrowser = await app.evaluateHandle(({ shell }) => {
        const urls: string[] = [];
        shell.openExternal = (url) => {
          urls.push(url);
          return Promise.resolve();
        };
        return urls;
      });
      await page.evaluate(() => {
        window.open('https://example.com/new-window', '_blank', 'noopener,noreferrer');
      });
      await expect
        .poll(() => handedToBrowser.jsonValue(), { timeout: 15_000 })
        .toEqual(['https://example.com/new-window']);
      await page.evaluate(() => window.okDesktop?.shell.openExternal('https://example.com/bridge'));
      expect(await handedToBrowser.jsonValue()).toEqual([
        'https://example.com/new-window',
        'https://example.com/bridge',
      ]);
      expect(await windowCount()).toBe(windowsBefore);
    });

    await test.step('background throttling goes off while a typed character is unsent, then on again', async () => {
      const nativeWindow = await app.browserWindow(page);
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
      const editor = editorBody(page);
      await editor.getByText('Seed paragraph.').click();
      await expect(editor).not.toContainText('q');
      await page.keyboard.press('q');
      await expect(editor).toContainText('q');
      await expect
        .poll(async () => {
          const seen = await throttling.jsonValue();
          return { before: seen[0], wentOff: seen.includes(false), now: seen.at(-1) };
        })
        .toEqual({ before: true, wentOff: true, now: true });
    });
  });
});
