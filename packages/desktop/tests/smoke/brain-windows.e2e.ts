import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLIENT_RUNTIME_VERSION_FALLBACK,
  clientVersionHeaders,
} from '@inkeep/openknowledge-core/client-version';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { JSHandle, Locator, Page } from '@playwright/test';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import {
  localBrainShownAt,
  openFolderInWindow,
  openNewMainWindow,
  showLocalBrain,
} from './_helpers/brain-window';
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
import { editorBody } from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';
import { routeShape } from './_helpers/window-evidence';

const TARGET = resolveDesktopTarget();

const START = storedDocumentPath('start.md');
const TARGET_PAGE = storedDocumentPath('target.md');

const servedDocumentSchema = z.object({
  document: z.object({ id: z.string() }),
  content: z.string(),
});

async function servedDocument(origin: string, path: string) {
  const response = await fetch(
    `${origin}/v1/brains/local/documents/content?path=${encodeURIComponent(path)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return servedDocumentSchema.parse(await response.json());
}

function appendRequest(url: string, content: string) {
  return {
    url,
    headers: {
      'content-type': 'application/json',
      ...clientVersionHeaders({
        connectionType: 'desktop',
        runtimeVersion: CLIENT_RUNTIME_VERSION_FALLBACK,
      }),
    },
    body: JSON.stringify({ content, mode: 'append' }),
  };
}

async function appendFromSandboxedFrame(page: Page, request: { url: string; body: string }) {
  const element = await page.evaluateHandle(async () => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.srcdoc = '<p>A frame that no preview policy covers</p>';
    const loaded = new Promise((settle) => frame.addEventListener('load', settle, { once: true }));
    document.body.append(frame);
    await loaded;
    return frame;
  });
  const frame = await element.asElement()?.contentFrame();
  if (!frame) throw new Error('the sandboxed frame has no document');
  const answered = page.waitForResponse(
    (response) => response.url() === request.url && response.frame() === frame,
    { timeout: 15_000 },
  );
  const origin = await frame.evaluate(async ({ url, body }) => {
    await fetch(url, { method: 'POST', mode: 'no-cors', body });
    return window.origin;
  }, request);
  const status = (await answered).status();
  await element.evaluate((frame) => frame.remove());
  return { origin, status };
}

interface DocumentSocket {
  readonly route: string;
  closed: boolean;
}

function recordDocumentSockets(page: Page): DocumentSocket[] {
  const sockets: DocumentSocket[] = [];
  page.on('websocket', (socket) => {
    const route = routeShape(socket.url());
    if (route === null || !route.endsWith('/collab')) return;
    const entry: DocumentSocket = { route, closed: false };
    sockets.push(entry);
    socket.on('close', () => {
      entry.closed = true;
    });
  });
  return sockets;
}

function movedToOneNewSocket(sockets: readonly DocumentSocket[], openedBefore: number): boolean {
  return (
    sockets.slice(0, openedBefore).every((socket) => socket.closed) &&
    sockets.slice(openedBefore).filter((socket) => !socket.closed).length === 1
  );
}

const RECOVERY_PANEL = '[data-slot="server-restart-recovery"]';

function watchForRecoveryPanel(page: Page): Promise<JSHandle<{ shown: boolean }>> {
  return page.evaluateHandle((panel) => {
    const seen = { shown: false };
    new MutationObserver((mutations) => {
      for (const { addedNodes } of mutations)
        for (const node of addedNodes)
          if (node instanceof Element && (node.matches(panel) || node.querySelector(panel)))
            seen.shown = true;
    }).observe(document, { childList: true, subtree: true });
    return seen;
  }, RECOVERY_PANEL);
}

async function expectFollowedToRestartedServer(
  page: Page,
  sockets: readonly DocumentSocket[],
  openedBefore: number,
  panel: JSHandle<{ shown: boolean }>,
): Promise<void> {
  await expect
    .poll(
      async () => ({
        movedToNewSocket: movedToOneNewSocket(sockets, openedBefore),
        recoveryShown: await panel.evaluate(({ shown }) => shown),
      }),
      {
        timeout: 60_000,
        message: 'the window never moved its document connection to the restarted server',
      },
    )
    .toEqual({ movedToNewSocket: true, recoveryShown: true });
  await expect(page.locator(RECOVERY_PANEL)).toHaveCount(0, { timeout: 60_000 });
}

function timesInFile(path: string, text: string): number {
  return existsSync(path) ? readFileSync(path, 'utf8').split(text).length - 1 : 0;
}

const STYLES_WERE_READ = 'data-test-styles-were-read';

function readStylesAfterEveryEdit(hiddenSide: Locator): Promise<JSHandle<MutationObserver>> {
  return hiddenSide.evaluateHandle((element, marker) => {
    const read = () => {
      for (const block of element.children) void getComputedStyle(block).display;
      document.documentElement.setAttribute(marker, '');
    };
    const edits = new MutationObserver(() =>
      requestAnimationFrame(() => requestAnimationFrame(read)),
    );
    edits.observe(element, { childList: true, characterData: true, subtree: true });
    return edits;
  }, STYLES_WERE_READ);
}

async function rightPressDuring(
  page: Page,
  text: Locator,
  change: { readonly on: Locator; readonly by: 'click' | 'Enter' },
): Promise<void> {
  const box = await text.boundingBox();
  if (box === null) throw new Error('the text to press has no box');
  await change.on.evaluate((element, by) => {
    delete document.documentElement.dataset.changedInPress;
    window.addEventListener('contextmenu', (event) => event.preventDefault(), { once: true });
    window.addEventListener(
      'mousedown',
      () => {
        if (by === 'click' && element instanceof HTMLElement) element.click();
        else
          element.dispatchEvent(
            new KeyboardEvent('keydown', { key: by, bubbles: true, cancelable: true }),
          );
        document.documentElement.dataset.changedInPress = by;
      },
      { capture: true, once: true },
    );
  }, change.by);
  await page.mouse.move(box.x + Math.min(24, box.width / 2), box.y + box.height / 2);
  await page.mouse.down({ button: 'right' });
  await page.mouse.up({ button: 'right' });
  await expect(page.locator('html')).toHaveAttribute('data-changed-in-press', change.by);
}

test.describe('Two windows on one brain', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('share its Files choices, follow its server through Restart Server with the next key still going into the page, and keep the page through typing in Markdown and a press that lands mid-change', async ({
    captureStderrFor,
  }) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-brain-windows-home-')));
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-brain-windows-')));
    writeFileSync(
      join(brainDir, START),
      '# Start\n\nSeed document.\n\nA middle paragraph.\n\nThe last paragraph.\n',
    );
    writeFileSync(join(brainDir, TARGET_PAGE), '# Target\n\nUntouched.\n');
    writeFileSync(join(brainDir, '.outline.md'), '# Outline\n');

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
    const sockets = recordDocumentSockets(page);
    const { brainId, origin } = await openFolderInWindow(page, brainDir, START);
    const editor = editorBody(page);
    await expect(editor).toContainText('Seed document.', { timeout: 30_000 });

    let otherSockets: DocumentSocket[] = [];
    app.once('window', (opened) => {
      otherSockets = recordDocumentSockets(opened);
    });
    const other = await openNewMainWindow(app, page);
    await showLocalBrain(other, brainId, START);
    const otherEditor = editorBody(other);
    await expect(otherEditor).toContainText('Seed document.', { timeout: 30_000 });

    await test.step('a hidden-files choice is saved for the brain and reaches the other window', async () => {
      const outline = { name: '.outline.md', exact: true };
      const options = { name: 'Tree view options' };
      await expect(other.getByRole('treeitem', { name: 'start.md', exact: true })).toBeVisible();
      await expect(other.getByRole('treeitem', outline)).toHaveCount(0);
      await other.getByRole('button', options).click();
      const otherChoice = other.getByTestId('tree-options-show-hidden-files');
      await expect(otherChoice).toBeEnabled();
      await expect(otherChoice).toHaveAttribute('aria-checked', 'false');
      await otherChoice.press('Escape');

      await page.getByRole('button', options).click();
      await page.getByTestId('tree-options-show-hidden-files').click();
      const settings = personalSettingsPath(home);
      await expect
        .poll(() =>
          existsSync(settings)
            ? parseDocument(readFileSync(settings, 'utf8')).getIn([
                'brains',
                `local/${brainId}`,
                'files',
                'showHidden',
              ])
            : undefined,
        )
        .toBe(true);
      await expect(other.getByRole('treeitem', outline)).toBeVisible();
      await page.keyboard.press('Escape');
    });

    await test.step("the brain's server takes a write from the app's own page and refuses one from a sandboxed frame in it", async () => {
      const { id } = (await servedDocument(origin, TARGET_PAGE)).document;
      const url = `${origin}/v1/brains/local/documents/${encodeURIComponent(id)}/content/write`;
      const fromPage = await page.evaluate(
        async ({ url, headers, body }) =>
          (await fetch(url, { method: 'POST', headers, body })).status,
        appendRequest(url, 'Written by the app page.'),
      );
      expect(fromPage).toBe(200);
      expect(
        await appendFromSandboxedFrame(page, appendRequest(url, 'Written from a frame.')),
      ).toEqual({ origin: 'null', status: 403 });
      await expect
        .poll(async () => (await servedDocument(origin, TARGET_PAGE)).content, { timeout: 15_000 })
        .toContain('Written by the app page.');
      expect((await servedDocument(origin, TARGET_PAGE)).content).not.toContain(
        'Written from a frame.',
      );
    });

    await test.step('Restart Server', async () => {
      const file = join(brainDir, START);
      const typedBefore = 'typed-before-restart';
      const typedLast = 'typed-as-it-restarts';
      const typedAfter = 'typed-after-restart';
      await editor.getByText('Seed document.').click();
      await page.keyboard.press('End');
      await page.keyboard.type(` ${typedBefore}`);
      await expect(otherEditor).toContainText(typedBefore, { timeout: 30_000 });
      await expect.poll(() => movedToOneNewSocket(sockets, 0), { timeout: 30_000 }).toBe(true);
      await expect.poll(() => movedToOneNewSocket(otherSockets, 0), { timeout: 30_000 }).toBe(true);
      const openedBefore = { page: sockets.length, other: otherSockets.length };
      const panels = {
        page: await watchForRecoveryPanel(page),
        other: await watchForRecoveryPanel(other),
      };
      await expect(editor).toBeFocused();

      await page.keyboard.type(` ${typedLast}`);
      expect(await page.evaluate(() => window.okDesktop?.restartServer())).toMatchObject({
        ok: true,
      });
      await expectFollowedToRestartedServer(page, sockets, openedBefore.page, panels.page);
      await expectFollowedToRestartedServer(other, otherSockets, openedBefore.other, panels.other);
      expect(localBrainShownAt(page.url())).toBe(brainId);
      expect(localBrainShownAt(other.url())).toBe(brainId);

      await expect(editor).toBeFocused();
      await page.keyboard.type(` ${typedAfter} `);
      await expect(editor).toContainText(typedAfter, { timeout: 5_000 });
      await expect(otherEditor).toContainText(typedAfter, { timeout: 30_000 });
      await expect
        .poll(() => [typedBefore, typedLast, typedAfter].map((text) => timesInFile(file, text)), {
          timeout: 30_000,
          message: 'the text typed on either side of the restart is not in the file exactly once',
        })
        .toEqual([1, 1, 1]);
    });

    const middle = editor.getByText('A middle paragraph.');
    const markdown = page.locator('button[aria-label="Markdown editor"]');
    const source = page.locator('.source-editor .cm-content[contenteditable="true"]');
    await test.step('the window survives typing in Markdown after the page was shown as rich text', async () => {
      const file = join(brainDir, START);
      const line = source.getByText('A middle paragraph.', { exact: true });
      await expect(middle).toBeVisible();
      await markdown.click();
      const hiddenSide = page.locator('.ok-mode-hidden .ProseMirror');
      const reading = await readStylesAfterEveryEdit(hiddenSide);
      await line.click();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await expect.poll(() => timesInFile(file, 'A middle paragraph.\n\n\n')).toBe(1);
      await line.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' typed after Enter', { delay: 40 });
      await expect
        .poll(() => timesInFile(file, 'A middle paragraph. typed after Enter\n\n\n'))
        .toBe(1);
      await expect(hiddenSide).toContainText('A middle paragraph. typed after Enter', {
        timeout: 30_000,
      });
      await expect(page.locator('html')).toHaveAttribute(STYLES_WERE_READ);
      await reading.evaluate((edits) => edits.disconnect());
      await markdown.click();
      await expect(middle).toBeVisible();
    });

    await test.step('the window survives a press in a paragraph as Enter takes the caret out of it', async () => {
      const paragraphs = await editor.locator('p').count();
      await middle.click();
      await page.keyboard.press('End');
      await rightPressDuring(page, middle, { on: editor, by: 'Enter' });
      await expect(editor.locator('p')).toHaveCount(paragraphs + 1);
    });

    await test.step('the window survives a press in the page as it switches between rich text and Markdown', async () => {
      await rightPressDuring(page, middle, { on: markdown, by: 'click' });
      await expect(source).toBeVisible();
      await rightPressDuring(page, source.getByText('A middle paragraph.'), {
        on: markdown,
        by: 'click',
      });
      await expect(middle).toBeVisible();
    });
  });
});
