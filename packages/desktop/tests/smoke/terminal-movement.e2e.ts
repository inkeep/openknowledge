import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, ElementHandle, JSHandle, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { openFolderInWindow } from './_helpers/brain-window';
import {
  readTerminalHome,
  TERMINAL_CARD,
  type TerminalHome,
  terminalHomeProbe,
} from './_helpers/dock-workspace';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';
import { waitForShellReady, waitForTerminalOutput } from './_helpers/terminal-ready';
import {
  numberedScrollLine,
  readScrollbackUpward,
  type ScrollbackExpectation,
} from './_helpers/terminal-scrollback';
import {
  buildInputReadyProbe,
  buildProcessIdProbe,
  readTerminalProcessId,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
} from './_helpers/terminal-smoke-shell';
import {
  expectTerminalTabOrder,
  openBareTerminalTab,
  terminalTabById,
  terminalTabIds,
} from './_helpers/terminal-tabs.test-helper';

const TARGET = resolveDesktopTarget();
const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const SHELL_COMMANDS = terminalSmokeShellCommands();
const SCROLLBACK_PAGE_LIMIT = 40;
const SCROLL_SETTLE_FRAME_LIMIT = 60;

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function seed(): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-terminal-movement-home-')));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-terminal-movement-project-')));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nTerminal movement smoke.\n');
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
        ...terminalSmokeEnvironment(s.tmpHome, {
          restrictPath: true,
          pinPosixZsh: true,
        }),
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

async function dispatchRendererMenuAction(
  action: 'move-terminal' | 'toggle-terminal',
  editorPage: Page,
): Promise<void> {
  await editorPage.evaluate(async (menuAction) => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'menu-action', action: menuAction });
  }, action);
}

async function clickViewTerminalItem(app: ElectronApplication, editorPage: Page): Promise<void> {
  if (process.platform !== 'darwin') {
    await dispatchRendererMenuAction('toggle-terminal', editorPage);
    return;
  }
  await app.evaluate(async ({ Menu }) => {
    const view = Menu.getApplicationMenu()?.items.find((item) => item.label === 'View');
    const terminal = view?.submenu?.items.find(
      (item) => item.label === 'Show Terminal' || item.label === 'Hide Terminal',
    );
    if (!terminal) throw new Error('View menu is missing the required Terminal visibility item');
    terminal.click();
  });
}

async function clickTerminalPlacementItem(
  app: ElectronApplication,
  editorPage: Page,
): Promise<void> {
  if (process.platform !== 'darwin') {
    await dispatchRendererMenuAction('move-terminal', editorPage);
    return;
  }
  await app.evaluate(async ({ Menu }) => {
    const terminal = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Terminal');
    const placement = terminal?.submenu?.items.find(
      (item) => item.label === 'Move Terminal to right' || item.label === 'Move Terminal to bottom',
    );
    if (!placement) throw new Error('Terminal menu is missing the required placement item');
    placement.click();
  });
}

async function clickTerminalPlacementItemRapidly(
  app: ElectronApplication,
  count: number,
  editorPage: Page,
): Promise<void> {
  if (process.platform !== 'darwin') {
    for (let index = 0; index < count; index += 1) {
      await dispatchRendererMenuAction('move-terminal', editorPage);
    }
    return;
  }
  await app.evaluate(async ({ Menu }, clickCount) => {
    const terminal = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Terminal');
    const placement = terminal?.submenu?.items.find(
      (item) => item.label === 'Move Terminal to right' || item.label === 'Move Terminal to bottom',
    );
    if (!placement) throw new Error('Terminal menu is missing the required placement item');
    for (let index = 0; index < clickCount; index += 1) placement.click();
  }, count);
}

const visibleTerminal = (page: Page) => page.locator('section[aria-label="Terminal"]:visible');

async function widenEditorWindow(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
): Promise<void> {
  const editorWindow = await app.browserWindow(page);
  await editorWindow.evaluate(
    (windowHandle: unknown, size) => {
      (windowHandle as { setSize: (w: number, h: number, animate: boolean) => void }).setSize(
        size.width,
        size.height,
        false,
      );
    },
    { width, height },
  );

  let settled = 0;
  let previous = Number.NaN;
  await expect(async () => {
    const inner = await page.evaluate(() => window.innerWidth);
    settled = inner === previous ? settled + 1 : 0;
    previous = inner;
    expect(settled).toBeGreaterThanOrEqual(3);
  }).toPass({ timeout: 10_000, intervals: [100] });

  if (previous < width - 100) {
    const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize);
    if (workArea.width < width) {
      test.skip(
        true,
        `Window settled at ${previous}px after asking for ${width}px. The primary display's work area is ${workArea.width}x${workArea.height} and cannot hold it, and this test asserts a layout the app only owes at ${width}px.`,
      );
    }
    throw new Error(
      `Window settled at ${previous}px after asking for ${width}px, on a display whose work area is ${workArea.width}x${workArea.height} and could have held it. That is a window-sizing bug, not a display limit.`,
    );
  }
}

async function openTerminal(app: ElectronApplication, page: Page): Promise<void> {
  const terminal = visibleTerminal(page);
  await expect(async () => {
    if (await terminal.isVisible()) return;
    await clickViewTerminalItem(app, page);
    await expect(terminal).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 15_000 });
  await expect(terminal.locator('[data-terminal-status]')).toHaveAttribute(
    'data-terminal-status',
    'running',
    { timeout: 25_000 },
  );
  await waitForShellReady(
    () => readActiveTerminal(page),
    (command) => pasteTerminalCommand(page, command),
  );
}

async function openBareTab(page: Page): Promise<void> {
  await openBareTerminalTab(page, async () => {
    await expect(visibleTerminal(page).locator('[data-terminal-status]')).toHaveAttribute(
      'data-terminal-status',
      'running',
      { timeout: 25_000 },
    );
    await waitForShellReady(
      () => readActiveTerminal(page),
      (command) => pasteTerminalCommand(page, command),
    );
  });
}

async function pasteTerminalCommand(page: Page, command: string): Promise<void> {
  const terminal = visibleTerminal(page);
  await terminal.locator('.xterm').click();
  await terminal.locator('.xterm-helper-textarea').evaluate((input, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    input.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }, command);
  await page.keyboard.press('Enter');
}

async function expectTypedInput(page: Page): Promise<void> {
  const probe = buildInputReadyProbe();
  await visibleTerminal(page).locator('.xterm').click();
  await page.keyboard.type(`${probe.command}\r`);
  await expect.poll(() => readTerminalRows(page), { timeout: 15_000 }).toContain(probe.marker);
}

function readTerminalRows(page: Page): Promise<string> {
  return visibleTerminal(page).evaluate(
    (section) => section.querySelector('.xterm-rows')?.textContent ?? '',
  );
}

async function readActiveTerminal(page: Page): Promise<string> {
  return visibleTerminal(page).evaluate((section) => {
    const accessibility = section.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = section.querySelector('.xterm-rows')?.textContent ?? '';
    return `${accessibility}\n${rows}`;
  });
}

async function expectScrollbackRetains(
  page: Page,
  expectation: ScrollbackExpectation,
): Promise<void> {
  await visibleTerminal(page).locator('.xterm-helper-textarea').focus();
  const verdict = await readScrollbackUpward(
    {
      readSettledView: () => settleScrollPosition(page),
      pageUpFrom: async (settledView) => {
        await page.keyboard.press('Shift+PageUp');
        return settleScrollPosition(page, settledView);
      },
      pageDownFrom: async (settledView) => {
        await page.keyboard.press('Shift+PageDown');
        return settleScrollPosition(page, settledView);
      },
    },
    expectation,
    SCROLLBACK_PAGE_LIMIT,
  );
  expect(verdict, 'terminal scrollback no longer holds every line the shell printed').toEqual({
    kind: 'complete',
  });
}

async function settleScrollPosition(page: Page, departFrom?: string): Promise<string> {
  let previous = '';
  let stable = 0;
  let departed = departFrom === undefined;
  for (let step = 0; step < SCROLL_SETTLE_FRAME_LIMIT && !(departed && stable >= 2); step += 1) {
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    const current = await readTerminalRows(page);
    departed ||= current !== departFrom;
    stable = current === previous ? stable + 1 : 0;
    previous = current;
  }
  return previous;
}

async function moveTerminal(
  app: ElectronApplication,
  page: Page,
  home: TerminalHome,
): Promise<void> {
  const settlement = page
    .waitForFunction(terminalHomeProbe, home, { polling: 'raf', timeout: 5_000 })
    .then(
      () => null,
      (error: unknown) => error,
    );
  await clickTerminalPlacementItem(app, page);
  const failure = await settlement;
  if (failure !== null) {
    throw new Error(
      `the terminal did not settle at ${home}; it last read ${JSON.stringify(await readTerminalHome(page))}`,
      { cause: failure },
    );
  }
}

async function captureLiveTerminal(page: Page): Promise<ElementHandle<Element>> {
  const handle = await visibleTerminal(page).locator('.xterm').elementHandle();
  if (!handle) throw new Error('no visible Terminal surface to follow across the move');
  return handle;
}

async function captureTerminalMount(page: Page): Promise<ElementHandle<Element>> {
  const handle = await page.locator('[data-terminal-panel-mount]').elementHandle();
  if (!handle) throw new Error('no terminal mount to follow across the move');
  return handle;
}

async function expectTerminalMovedNotRebuilt(
  surface: ElementHandle<Element>,
  mount: ElementHandle<Element>,
  home: TerminalHome,
): Promise<void> {
  const placement = await surface.evaluate(
    (element, { terminalMount, card }) => ({
      connected: element.isConnected,
      inMount: terminalMount.isConnected && terminalMount.contains(element),
      placement: element.closest(card)?.getAttribute('data-placement') ?? null,
    }),
    { terminalMount: mount, card: TERMINAL_CARD },
  );
  expect(placement, `the live terminal surface did not survive the move to ${home}`).toEqual({
    connected: true,
    inMount: true,
    placement: home,
  });
}

interface MenuActionTally {
  count: number;
  stop: () => void;
}

function tallyMenuActionDeliveries(
  page: Page,
  action: 'move-terminal',
): Promise<JSHandle<MenuActionTally>> {
  return page.evaluateHandle((counted) => {
    const bridge = window.okDesktop;
    if (!bridge) throw new Error('renderer desktop bridge is unavailable');
    const tally: MenuActionTally = { count: 0, stop: () => {} };
    tally.stop = bridge.onMenuAction((delivered) => {
      if (delivered === counted) tally.count += 1;
    });
    return tally;
  }, action);
}

function readBurstOutcome(
  surface: ElementHandle<Element>,
  mount: ElementHandle<Element>,
  deliveries: JSHandle<MenuActionTally>,
) {
  return surface.evaluate(
    (element, { tally, terminalMount, card }) => ({
      delivered: tally.count,
      connected: element.isConnected,
      inMount: terminalMount.isConnected && terminalMount.contains(element),
      placement: element.closest(card)?.getAttribute('data-placement') ?? null,
    }),
    { tally: deliveries, terminalMount: mount, card: TERMINAL_CARD },
  );
}

async function readShellPid(page: Page, marker: string): Promise<number> {
  const probe = buildProcessIdProbe(marker);
  await pasteTerminalCommand(page, probe.command);
  let processId = 0;
  await expect
    .poll(
      async () => {
        processId = readTerminalProcessId(probe.marker, await readTerminalRows(page));
        return processId;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThan(0);
  return processId;
}

async function expectSameShell(page: Page, marker: string, processId: number): Promise<void> {
  await expectTypedInput(page);
  expect(await readShellPid(page, marker)).toBe(processId);
}

async function expectStillScrolledBack(page: Page, newestLine: string): Promise<void> {
  expect(
    await readTerminalRows(page),
    'the move left a scrolled-back reader at the bottom of the buffer',
  ).not.toContain(newestLine);
}

test.describe('Terminal placement continuity — live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('moving a populated terminal preserves every live session', async ({ captureStderrFor }) => {
    const s = seed();
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await showBrain(app, s);
    await widenEditorWindow(app, page, 1900, 900);

    await openTerminal(app, page);
    const [firstTabId] = await terminalTabIds(page);
    if (firstTabId === undefined) throw new Error('first terminal tab was not created');
    await openBareTab(page);
    const [, secondTabId] = await terminalTabIds(page);
    if (secondTabId === undefined) throw new Error('second terminal tab was not created');
    await expectTerminalTabOrder(page, [firstTabId, secondTabId]);
    await expect(terminalTabById(page, secondTabId)).toHaveAttribute('aria-selected', 'true');

    const token = randomUUID().replaceAll('-', '');
    const processMarker = `PROCESS_${token}`;
    const sentinel = `SENTINEL_${token}`;
    const scrollStart = `SCROLL_START_${token}`;
    const scrollback: ScrollbackExpectation = {
      markers: [sentinel, scrollStart],
      linePrefix: `SCROLL_${token}_`,
      lineCount: 120,
    };
    const newestScrollLine = numberedScrollLine(scrollback.linePrefix, scrollback.lineCount);
    const processId = await readShellPid(page, processMarker);
    await pasteTerminalCommand(
      page,
      SHELL_COMMANDS.scroll(sentinel, scrollStart, scrollback.linePrefix, scrollback.lineCount),
    );
    await waitForTerminalOutput(() => readActiveTerminal(page), newestScrollLine, {
      stallMs: 15_000,
    });
    await expectScrollbackRetains(page, scrollback);

    const liveSurface = await captureLiveTerminal(page);
    const liveMount = await captureTerminalMount(page);
    await moveTerminal(app, page, 'right');
    await expectTerminalMovedNotRebuilt(liveSurface, liveMount, 'right');
    await expectStillScrolledBack(page, newestScrollLine);
    await expectTerminalTabOrder(page, [firstTabId, secondTabId]);
    await expect(terminalTabById(page, secondTabId)).toHaveAttribute('aria-selected', 'true');
    await expectScrollbackRetains(page, scrollback);
    await expectSameShell(page, processMarker, processId);

    await expectScrollbackRetains(page, scrollback);
    await moveTerminal(app, page, 'bottom');
    await expectTerminalMovedNotRebuilt(liveSurface, liveMount, 'bottom');
    await expectStillScrolledBack(page, newestScrollLine);
    await expectTerminalTabOrder(page, [firstTabId, secondTabId]);
    await expect(terminalTabById(page, secondTabId)).toHaveAttribute('aria-selected', 'true');
    await expectScrollbackRetains(page, scrollback);
    await expectSameShell(page, processMarker, processId);

    const rapidToggles = 7;
    const rapidDeliveries = await tallyMenuActionDeliveries(page, 'move-terminal');
    await clickTerminalPlacementItemRapidly(app, rapidToggles, page);
    await expect
      .poll(() => readBurstOutcome(liveSurface, liveMount, rapidDeliveries), {
        message: 'the rapid placement burst never settled at its final placement',
      })
      .toEqual({ delivered: rapidToggles, connected: true, inMount: true, placement: 'right' });
    await rapidDeliveries.evaluate((tally) => tally.stop());
    await rapidDeliveries.dispose();
    await expectTerminalMovedNotRebuilt(liveSurface, liveMount, 'right');
    await expect
      .poll(() => readTerminalHome(page), { timeout: 5_000 })
      .toEqual({ placement: 'right', geometry: 'right', painted: true });
    await expect(page.locator('[data-terminal-panel-mount]')).toHaveCount(1);
    await expect(page.locator('section[aria-label="Terminal"]')).toHaveCount(2);
    await expect(visibleTerminal(page)).toHaveCount(1);
    await expect(
      page.locator(`${TERMINAL_CARD} [data-terminal-panel-mount] section[aria-label="Terminal"]`),
    ).toHaveCount(2);
    await expectTerminalTabOrder(page, [firstTabId, secondTabId]);
    await expect(terminalTabById(page, secondTabId)).toHaveAttribute('aria-selected', 'true');
    await expectSameShell(page, processMarker, processId);
    await expectScrollbackRetains(page, scrollback);
  });
});
