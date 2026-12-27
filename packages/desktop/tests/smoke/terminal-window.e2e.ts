import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  LOCAL_BRAINS_PATH,
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LocalBrainsSchema,
} from '@inkeep/openknowledge-core/local-api';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import {
  sendNativeWindowsCtrlW,
  windowsInteractiveSession,
} from '../support/windows-native-shortcut.test-helper.ts';
import {
  APP_WINDOW_FOCUS_BOUND_MS,
  clickAppMenuItem,
  focusAppWindow,
  focusWindowInMain,
} from './_helpers/app-menu';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { openFolderInWindow, openNewMainWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  reportedWorkingDirectory,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
} from './_helpers/terminal-smoke-shell';
import {
  openBareTerminalTab,
  terminalTabById,
  terminalTabIds,
  terminalTabs,
} from './_helpers/terminal-tabs.test-helper';

const TARGET = resolveDesktopTarget();
const WINDOWS = process.platform === 'win32';

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const SHELL_COMMANDS = terminalSmokeShellCommands();

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function seed(prefix: string): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-termwin-${prefix}-home-`)));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-termwin-${prefix}-proj-`)));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  seedTerminalShellProfiles(tmpHome, { posixRestrictPath: true });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });
  return { tmpHome, userDataDir, projectDir: brainDir };
}

async function launchApp(s: Seed): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...process.env,
        ...terminalSmokeEnvironment(s.tmpHome, { restrictPath: true }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        ...pickedFoldersEnv(s.projectDir),
      },
    }),
  );
}

async function showBrain(app: ElectronApplication, s: Seed): Promise<Page> {
  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));
  return page;
}

async function findTerminalWindow(app: ElectronApplication): Promise<Page> {
  return waitForWindowByMode(app, 'terminal', { liveness: 'none' });
}

async function waitForRendererResponsive(page: Page): Promise<void> {
  await expect(async () => {
    for (let probe = 0; probe < 3; probe += 1) {
      const startedAt = Date.now();
      await page.evaluate(() => performance.now());
      expect(Date.now() - startedAt).toBeLessThan(100);
    }
  }).toPass({ timeout: 15_000, intervals: [250] });
}

async function clickNewTerminalWindow(app: ElectronApplication, source: Page): Promise<void> {
  await clickAppMenuItem(app, source, { label: 'New Terminal Window', accelerator: null });
}

async function canOpenTerminalWindowFrom(page: Page): Promise<boolean | undefined> {
  return page.evaluate(async () => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    const snapshot = await menu.dispatch({ kind: 'query' });
    return snapshot?.canOpenTerminalWindow;
  });
}

async function readRecordedVisit(page: Page, brainId: string) {
  const list: unknown = await page.evaluate(
    async ({ path, header }) => {
      const local = window.okDesktop?.shellWindow?.localEndpoint.current();
      if (local?.state !== 'available') throw new Error('The device list endpoint is unavailable.');
      const response = await fetch(new URL(path, local.endpoint.origin), {
        headers: { [header]: local.endpoint.capability },
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`The device list answered ${response.status}.`);
      return response.json();
    },
    { path: LOCAL_BRAINS_PATH, header: LOCAL_ENDPOINT_CAPABILITY_HEADER },
  );
  return LocalBrainsSchema.parse(list).items.find((brain) => brain.id === brainId)?.lastOpenedAt;
}

async function dispatchNewTerminalWindow(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'command', command: 'new-terminal-window' });
  });
}

async function menuItemsEnabled(app: ElectronApplication, windowId: number, labels: string[]) {
  if ((await app.evaluate(focusWindowInMain, windowId)) !== 'focused') return null;
  return app.evaluate(
    ({ BrowserWindow, Menu }, { windowId, labels }) => {
      if (BrowserWindow.getFocusedWindow()?.id !== windowId) return null;
      const items = Menu.getApplicationMenu()?.items.flatMap((item) => item.submenu?.items ?? []);
      return labels.map((label) => items?.find((item) => item.label === label)?.enabled ?? null);
    },
    { windowId, labels },
  );
}

async function terminalWindowCount(app: ElectronApplication): Promise<number> {
  let count = 0;
  for (const p of app.windows()) {
    const kind = await p.evaluate(() => window.okDesktop?.windowKind).catch(() => undefined);
    if (kind === 'terminal') count += 1;
  }
  return count;
}

async function readTerminalText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const sec = document.querySelector('section[aria-label="Terminal"]');
    const a11y = sec?.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = sec?.querySelector('.xterm-rows')?.textContent ?? '';
    return `${a11y}\n${rows}`;
  });
}

async function typeInTerminal(page: Page, text: string): Promise<void> {
  await page.locator('section[aria-label="Terminal"] .xterm').first().click();
  await page.keyboard.type(text);
}

async function expectShellAtProjectRoot(page: Page, s: Seed, marker: string): Promise<void> {
  await waitForShellReady(
    () => readTerminalText(page),
    (command) => typeInTerminal(page, `${command}\r`),
  );
  await typeInTerminal(page, `${SHELL_COMMANDS.workingDirectory(marker)}\r`);
  await expect(async () => {
    const text = await readTerminalText(page);
    expect(reportedWorkingDirectory(marker, text), text).toEqual(
      expect.stringContaining(basename(s.projectDir)),
    );
  }).toPass({ timeout: 15_000 });
}

type AppMenuTarget =
  | { label: 'New Terminal'; accelerator: null; action: 'new-terminal' }
  | { label: 'Kill Terminal'; accelerator: null; action: 'kill-terminal' }
  | { label: null; accelerator: 'CmdOrCtrl+W'; action: 'close-active-tab-or-window' };

const NEW_TERMINAL: AppMenuTarget = {
  label: 'New Terminal',
  accelerator: null,
  action: 'new-terminal',
};
const KILL_TERMINAL: AppMenuTarget = {
  label: 'Kill Terminal',
  accelerator: null,
  action: 'kill-terminal',
};
const CLOSE_TAB: AppMenuTarget = {
  label: null,
  accelerator: 'CmdOrCtrl+W',
  action: 'close-active-tab-or-window',
};

async function clickAppMenuItemFor(
  app: ElectronApplication,
  page: Page,
  target: AppMenuTarget,
): Promise<void> {
  if (process.platform !== 'darwin') {
    await page.evaluate(async (action) => {
      const menu = window.okDesktop?.menu;
      if (!menu) throw new Error('renderer menu bridge is unavailable');
      await menu.dispatch({ kind: 'menu-action', action });
    }, target.action);
    return;
  }
  await clickAppMenuItem(app, page, target);
}

async function expectRunningShells(page: Page, count: number): Promise<void> {
  await expect(terminalTabs(page)).toHaveCount(count, { timeout: 15_000 });
  await expect(page.locator('[data-terminal-status="running"]')).toHaveCount(count, {
    timeout: 25_000,
  });
}

async function expectShortcutClosesOneTab(
  app: ElectronApplication,
  editor: Page,
  closedTab: string,
  deadlineAt: number,
): Promise<void> {
  const tabs = editor.locator('[data-editor-pane-tabs] [data-editor-tab-id]');
  await expect(tabs).toHaveCount(3);
  await editor.keyboard.press('Escape');
  await expect(tabs).toHaveCount(3);
  await focusAppWindow(app, editor);

  if (WINDOWS) {
    const receipt = await sendNativeWindowsCtrlW(app, editor, {
      deadlineAt,
      workers: test.info().config.workers,
    });
    await test.info().attach('native-ctrl-w-delivery', {
      body: receipt,
      contentType: 'application/json',
    });
  } else {
    const input = await editor.context().newCDPSession(editor);
    const shortcut = {
      key: 'w',
      code: 'KeyW',
      windowsVirtualKeyCode: 87,
      nativeVirtualKeyCode: process.platform === 'darwin' ? 13 : 87,
      modifiers: process.platform === 'darwin' ? 4 : 2,
      text: 'w',
      unmodifiedText: 'w',
    };
    await input.send('Input.dispatchKeyEvent', { ...shortcut, type: 'rawKeyDown' });
    await input.send('Input.dispatchKeyEvent', { ...shortcut, type: 'keyUp' });
    await input.detach();
    await editor.keyboard.up('ControlOrMeta');
  }
  expect(editor.isClosed(), 'the project window stays open').toBe(false);
  await expect(tabs).toHaveCount(2);
  await expect(tabs.filter({ hasText: closedTab })).toHaveCount(0);
}

async function closeWindowWithItsLastTab(
  term: Page,
  closeLastTab: () => Promise<void>,
): Promise<void> {
  const closeError = await closeLastTab().then(
    () => 'none',
    (error: unknown) => String(error),
  );
  await expect
    .poll(() => term.isClosed(), {
      timeout: 15_000,
      message: `the window outlived its last tab; error from closing the tab: ${closeError}`,
    })
    .toBe(true);
}

const cleanup = new Set<string>();
function track(...paths: string[]): void {
  for (const path of paths) cleanup.add(path);
}

function registerAppCleanup(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  app: ElectronApplication,
  s: Seed,
): void {
  captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
  cleanup.delete(s.tmpHome);
  cleanup.delete(s.projectDir);
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Standalone terminal window — live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const targets = [...cleanup];
    cleanup.clear();
    await stopBackgroundHostsBeforeRemoving(targets);
    for (const target of targets) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {}
    }
  });

  test('New Terminal Window opens a window of its own on the project, where tabs open, switch and close from its bar, the keyboard and the menu, and closing the last one closes only that window', async ({
    captureStderrFor,
  }) => {
    const s = seed('own-tabs');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const editor = await showBrain(app, s);
    await waitForRendererResponsive(editor);

    const term = await test.step('it opens with one live shell at the project root', async () => {
      await clickNewTerminalWindow(app, editor);
      const opened = await findTerminalWindow(app);
      await expectRunningShells(opened, 1);
      await expectShellAtProjectRoot(opened, s, 'WINDOW_CWD');
      return opened;
    });

    await test.step('its tabs open and switch from its bar and the keyboard', async () => {
      const termId = await focusAppWindow(app, term);
      await expect
        .poll(() =>
          menuItemsEnabled(app, termId, [
            'Show Terminal',
            'Move Terminal to right',
            'New Terminal',
          ]),
        )
        .toEqual([false, false, true]);
      const [firstId] = await terminalTabIds(term);
      if (firstId === undefined) throw new Error('the terminal window has no first tab');
      const secondId = await openBareTerminalTab(term, () => expectRunningShells(term, 2));

      await term.keyboard.press('ControlOrMeta+1');
      await expect(terminalTabById(term, firstId)).toHaveAttribute('aria-selected', 'true');
      await term.keyboard.press('ControlOrMeta+2');
      await expect(terminalTabById(term, secondId)).toHaveAttribute('aria-selected', 'true');
      await term.keyboard.press('Control+Meta+1');
      await term.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => resolve(null))),
      );
      await expect(terminalTabById(term, secondId)).toHaveAttribute('aria-selected', 'true');
    });

    await test.step('the menu opens and ends shells in it, not in the project window', async () => {
      await clickAppMenuItemFor(app, term, NEW_TERMINAL);
      await expectRunningShells(term, 3);
      await expect(terminalTabs(editor)).toHaveCount(0);
      await clickAppMenuItemFor(app, term, KILL_TERMINAL);
      await expectRunningShells(term, 2);
    });

    const other = await test.step('a second one is a window of its own', async () => {
      const opened = app.waitForEvent('window', { timeout: 20_000 });
      await clickNewTerminalWindow(app, editor);
      const second = await opened;
      await expect.poll(() => terminalWindowCount(app), { timeout: 20_000 }).toBe(2);
      await expectRunningShells(second, 1);
      await expectRunningShells(term, 2);
      return second;
    });

    await test.step('closing the last tab closes its window and leaves the others', async () => {
      await clickAppMenuItemFor(app, term, CLOSE_TAB);
      await expectRunningShells(term, 1);
      expect(await terminalWindowCount(app)).toBe(2);
      await closeWindowWithItsLastTab(term, () => clickAppMenuItemFor(app, term, CLOSE_TAB));
      await expect.poll(() => terminalWindowCount(app), { timeout: 15_000 }).toBe(1);

      await closeWindowWithItsLastTab(other, () =>
        other.getByRole('button', { name: /^Close / }).click(),
      );
      await expect.poll(() => terminalWindowCount(app), { timeout: 15_000 }).toBe(0);
      expect(app.windows()).toContain(editor);
    });
  });

  test("the drawn menu bar's New Terminal Window request opens a terminal for the sending window's project, not the focused window's", async ({
    captureStderrFor,
  }) => {
    const s = seed('drawn-bar');
    track(s.tmpHome, s.projectDir);
    const app = await launchApp(s);
    registerAppCleanup(captureStderrFor, app, s);
    const editor = await waitForWindowByMode(app, 'main');
    const { brainId } = await openFolderInWindow(
      editor,
      s.projectDir,
      storedDocumentPath('start.md'),
    );
    await expect
      .poll(
        async () => ({
          visit: await readRecordedVisit(editor, brainId),
          capability: await canOpenTerminalWindowFrom(editor),
        }),
        {
          timeout: 15_000,
          message: "the device list records the editor's visit before opening a new window",
        },
      )
      .toEqual({ visit: expect.any(String), capability: true });

    const blank = await openNewMainWindow(app, editor);
    await expect
      .poll(() => new URL(blank.url()).pathname, {
        timeout: 20_000,
        message: 'a new window lands on the brain this computer opened last',
      })
      .toBe(`/this-device/${brainId}/`);
    await blank.goto(new URL('/this-device/', blank.url()).toString(), {
      waitUntil: 'commit',
    });
    await expect
      .poll(
        async () => ({
          route: new URL(blank.url()).pathname,
          capability: await canOpenTerminalWindowFrom(blank),
        }),
        {
          timeout: 20_000,
          message: 'the new window reaches Home and can open a terminal before menu dispatch',
        },
      )
      .toEqual({ route: '/this-device/', capability: true });

    expect(await terminalWindowCount(app)).toBe(0);
    const blankWindow = await app.browserWindow(blank);
    const blankId = await blankWindow.evaluate((win: Electron.BrowserWindow) => win.id);
    await expect
      .poll(() => app.evaluate(focusWindowInMain, blankId), {
        timeout: APP_WINDOW_FOCUS_BOUND_MS,
        message: `window ${blankId} takes native focus before menu dispatch`,
      })
      .toBe('focused');
    await expect
      .poll(() => menuItemsEnabled(app, blankId, ['Show Terminal', 'Move Terminal to right']), {
        timeout: 20_000,
        message: `main builds Home's View menu for window ${blankId} before menu dispatch`,
      })
      .toEqual([true, false]);

    await dispatchNewTerminalWindow(editor);
    await expect.poll(() => terminalWindowCount(app), { timeout: 20_000 }).toBe(1);
    const term = await findTerminalWindow(app);

    await expectShellAtProjectRoot(term, s, 'BAR_WINDOW_CWD');
  });

  test.describe('Native project-tab shortcut', () => {
    test.skip(
      WINDOWS && !windowsInteractiveSession(),
      'Native Windows shortcut input needs an interactive user session, and this runner has none.',
    );

    test('the close-tab shortcut closes one project tab after Find dismissal and one with a folder active', async ({
      captureStderrFor,
    }) => {
      const deadlineAt = performance.now() + test.info().timeout;
      const s = seed('close-project-tab');
      track(s.tmpHome, s.projectDir);
      writeFileSync(join(s.projectDir, 'second.md'), '# Second\n\nSecond document.\n');
      writeFileSync(join(s.projectDir, 'third.md'), '# Third\n\nThird document.\n');
      mkdirSync(join(s.projectDir, 'folder'));
      writeFileSync(join(s.projectDir, 'folder', 'inside.md'), '# Inside\n');
      const app = await launchApp(s);
      registerAppCleanup(captureStderrFor, app, s);
      const editor = await showBrain(app, s);
      const openInNewTab = async (name: string, closeLabel: string) => {
        await editor
          .getByRole('navigation', { name: 'File sidebar' })
          .getByRole('treeitem', { name, exact: true })
          .dblclick();
        await expect(editor.getByRole('button', { name: closeLabel, exact: true })).toBeVisible();
      };
      await expect(
        editor.getByRole('button', { name: 'Close start.md', exact: true }),
      ).toBeVisible();
      await openInNewTab('second.md', 'Close second.md');

      await test.step('after Find dismissal', async () => {
        await openInNewTab('third.md', 'Close third.md');
        await editor.keyboard.press('ControlOrMeta+f');
        const find = editor.getByPlaceholder('Find', { exact: true });
        await expect(find).toBeVisible();
        await find.press('Escape');
        await expect(find).toBeHidden();
        await expectShortcutClosesOneTab(app, editor, 'third.md', deadlineAt);
      });

      await test.step('with a folder active', async () => {
        await openInNewTab('folder', 'Close folder/');
        await expectShortcutClosesOneTab(app, editor, 'folder/', deadlineAt);
      });
    });
  });
});
