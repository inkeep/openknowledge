import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { parseAppState } from '../../src/main/state-store';
import {
  nextMainWindow,
  openFolderInWindow,
  waitForLocalBrainRoute,
} from './_helpers/brain-window';
import {
  appProcessIds,
  type CrashDumpWatch,
  collectAppCrashDumps,
  failIfEarlierAttemptFoundCrashDump,
  watchCrashDumps,
} from './_helpers/crash-dumps';
import {
  dockUnitWidth,
  expectStoredDockArrangementChanged,
  readTerminalHome,
  storedDockArrangement,
  TERMINAL_CARD,
} from './_helpers/dock-workspace';
import { processIsRunning, quitInItsOwnTask } from './_helpers/electron-cleanup';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  userDataDirFor,
} from './_helpers/platform-gate';
import {
  expectSettledReading,
  LAYOUT_SETTLE_TIMEOUT_MS,
  pollSettledReading,
  settleBudget,
} from './_helpers/settled-reading';
import { expect, test } from './_helpers/smoke-test';
import { waitForShellsFirstOutput } from './_helpers/terminal-ready';
import {
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
} from './_helpers/terminal-smoke-shell';
import {
  expectTerminalTabOrder,
  openBareTerminalTab,
  renameTerminalTab,
  terminalTabById,
  terminalTabIds,
  terminalTabs,
} from './_helpers/terminal-tabs.test-helper';

const TARGET = resolveDesktopTarget();
const ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const PRIMARY_MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';
const SECOND_TAB_LABEL = process.platform === 'win32' ? 'process second' : 'Terminal 2';
const TERMINAL_UNIT = '#dock-unit-terminal';
const AGENTS_UNIT = '#dock-unit-agents';

interface RestartSeed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function seedRestartProfile(): RestartSeed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-terminal-restart-home-')));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-terminal-restart-project-')));
  writeFileSync(join(brainDir, 'start.md'), '# Terminal restart\n');
  seedTerminalShellProfiles(tmpHome, { posixRestrictPath: true });
  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });
  return { tmpHome, userDataDir, projectDir: brainDir };
}

async function launchRestartProfile(seed: RestartSeed): Promise<ElectronApplication> {
  return electron.launch(
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${seed.userDataDir}`],
      env: {
        ...process.env,
        ...terminalSmokeEnvironment(seed.tmpHome, {
          restrictPath: true,
          pinPosixZsh: true,
        }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
        ...pickedFoldersEnv(seed.projectDir),
      },
    }),
  );
}

async function showBrain(app: ElectronApplication, seed: RestartSeed): Promise<Page> {
  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, seed.projectDir, storedDocumentPath('start.md'));
  return page;
}

async function setWindowSize(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
): Promise<void> {
  const editorWindow = await app.browserWindow(page);
  await editorWindow.evaluate(
    (handle: unknown, size) => {
      (handle as { setSize: (w: number, h: number, animate: boolean) => void }).setSize(
        size.width,
        size.height,
        false,
      );
    },
    { width, height },
  );
  await pollSettledReading(() => page.evaluate(() => window.innerWidth), {
    reading: 'viewport width',
    of: 'editor window',
    timeout: 10_000 satisfies typeof LAYOUT_SETTLE_TIMEOUT_MS,
  }).toBeGreaterThanOrEqual(width - 100);
}

async function dispatchRendererMenuAction(
  page: Page,
  action: 'move-terminal' | 'toggle-agent-panel' | 'toggle-terminal',
): Promise<void> {
  await page.evaluate(async (menuAction) => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'menu-action', action: menuAction });
  }, action);
}

async function openTerminal(page: Page): Promise<void> {
  const terminal = page.locator('section[aria-label="Terminal"]:visible');
  await expect(async () => {
    if (await terminal.isVisible()) return;
    await dispatchRendererMenuAction(page, 'toggle-terminal');
    await expect(terminal).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 15_000 });
  await expect(terminal.locator('[data-terminal-status]')).toHaveAttribute(
    'data-terminal-status',
    'running',
    { timeout: 25_000 },
  );
}

const headerPaneButton = (page: Page, pane: 'Agents' | 'Terminal') =>
  page.locator('header[data-app-header]').getByRole('button', { name: pane, exact: true });

async function expectAgentsPaneShown(page: Page): Promise<void> {
  await expect(page.locator(AGENTS_UNIT)).toBeVisible({ timeout: 25_000 });
  await expect(headerPaneButton(page, 'Agents')).toHaveAttribute('aria-pressed', 'true');
}

async function expectViewMenuNames(
  page: Page,
  shown: { terminalVisible: boolean; agentPanelVisible: boolean },
): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          async () => (await window.okDesktop?.menu.dispatch({ kind: 'query' }))?.viewMenuState,
        ),
      { message: 'the panes the View menu takes for shown', timeout: 10_000 },
    )
    .toMatchObject(shown);
}

async function openBareTab(page: Page): Promise<void> {
  await openBareTerminalTab(page, async () => {
    await expect(
      page.locator('section[aria-label="Terminal"]:visible [data-terminal-status]'),
    ).toHaveAttribute('data-terminal-status', 'running', { timeout: 25_000 });
  });
}

async function expectArrangedTabs(page: Page): Promise<void> {
  await expect(terminalTabs(page)).toHaveText([SECOND_TAB_LABEL, 'process first']);
  await expect(page.getByRole('tab', { name: SECOND_TAB_LABEL })).toHaveAttribute(
    'aria-selected',
    'true',
  );
}

async function arrangeTabsInRightTerminal(
  page: Page,
  firstTabId: string,
  secondTabId: string,
): Promise<void> {
  await renameTerminalTab(page, terminalTabById(page, firstTabId), 'process first');
  if (process.platform === 'win32') {
    await renameTerminalTab(page, terminalTabById(page, secondTabId), SECOND_TAB_LABEL);
  }
  await terminalTabById(page, secondTabId).click();
  await expect(terminalTabById(page, secondTabId)).toHaveAttribute('aria-selected', 'true');
  await page.locator('section[aria-label="Terminal"]:visible .xterm').click();
  await page.keyboard.press(`${PRIMARY_MODIFIER}+Shift+ArrowLeft`);
  await expectTerminalTabOrder(page, [secondTabId, firstTabId]);
  await expect(terminalTabById(page, secondTabId)).toHaveAttribute('aria-selected', 'true');
  await dispatchRendererMenuAction(page, 'move-terminal');
  await expect(page.locator(TERMINAL_CARD)).toHaveAttribute('data-placement', 'right', {
    timeout: 10_000,
  });
  await expectArrangedTabs(page);
}

async function expectShellFolder(
  page: Page,
  enter: boolean,
  folder: 'last-stop' | 'first-stop' = 'last-stop',
): Promise<void> {
  const terminal = page.locator('section[aria-label="Terminal"]:visible .xterm');
  await terminal.click();
  const command = enter ? `cd ${folder} && ` : '';
  await page.keyboard.type(`${command}printf 'folder=[%s]\\n' "\${PWD##*/}"\r`);
  await expect(terminal.locator('.xterm-rows')).toContainText(`folder=[${folder}]`);
}

async function terminalRowShare(page: Page): Promise<number> {
  const editor = await dockUnitWidth(page, 'editor');
  const terminal = await dockUnitWidth(page, 'terminal');
  return terminal / (editor + terminal);
}

async function widenRightTerminalThenReload(page: Page): Promise<number> {
  const movedArrangement = await storedDockArrangement(page, { timeout: 10_000 });
  const before = await dockUnitWidth(page, 'terminal');
  await page.getByRole('separator', { name: 'Resize Terminal', exact: true }).focus();
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  const grow = settleBudget('right Terminal keyboard resize and its stored arrangement', {
    timeout: LAYOUT_SETTLE_TIMEOUT_MS,
  });
  await expectSettledReading(
    () => dockUnitWidth(page, 'terminal'),
    (width) => expect(width).toBeGreaterThan(before + 100),
    { reading: 'width', of: TERMINAL_UNIT, budget: grow },
  );
  const widened = await dockUnitWidth(page, 'terminal');
  await expectStoredDockArrangementChanged(page, movedArrangement, grow);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const restore = settleBudget('restored right Terminal width', { timeout: 20_000 });
  await expectSettledReading(
    () => readTerminalHome(page),
    (home) => expect(home).toMatchObject({ placement: 'right', geometry: 'right' }),
    { reading: 'terminal home', of: 'the reloaded editor window', budget: restore },
  );
  await expectSettledReading(
    () => dockUnitWidth(page, 'terminal'),
    (width) => expect(Math.abs(width - widened)).toBeLessThan(20),
    { reading: 'width', of: TERMINAL_UNIT, budget: restore },
  );
  return terminalRowShare(page);
}

async function quitAndWait(app: ElectronApplication, child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolveExit, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Electron process did not exit after app.quit()')),
      15_000,
    );
    child.once('exit', () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
  await quitInItsOwnTask(app);
  await exited;
  expect(child.exitCode ?? child.signalCode).not.toBeNull();
}

async function crashDumpsLeftByQuit(
  app: ElectronApplication,
  child: ChildProcess,
  dumps: CrashDumpWatch,
): Promise<string[]> {
  const processIds = await appProcessIds(app);
  await quitAndWait(app, child);
  await expect
    .configure({ soft: true })
    .poll(() => processIds.filter(processIsRunning), {
      message:
        'every process the app ran before quit has exited, so the crash-dump scan is complete',
      timeout: 15_000,
    })
    .toEqual([]);
  return collectAppCrashDumps(dumps, test.info());
}

test.describe('terminal process restart', () => {
  test.skip(!ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  for (const [mode, scenario] of [
    ['different', 'a closing shell cannot update a different tab set saved by another window'],
    ['independent', 'independently opened default tabs do not share folders across windows'],
    [
      'original',
      'a window that stays open keeps saving its shell folder after another restores its tabs and closes',
    ],
    [
      'selection',
      'selecting another restored tab does not block the original shell’s final folder',
    ],
    [
      'restored',
      'an unmoved shell cannot overwrite the changed folder saved by a window with identical tabs',
    ],
  ] as const) {
    test(scenario, async ({ captureStderrFor }) => {
      test.skip(
        process.platform === 'win32',
        'Final shell folders are available on Linux and macOS',
      );
      const seed = seedRestartProfile();
      const app = await launchRestartProfile(seed);
      captureStderrFor(app, { home: seed.tmpHome, cleanupDirs: [seed.tmpHome, seed.projectDir] });
      const first = await showBrain(app, seed);
      const brainId = await waitForLocalBrainRoute(first);
      const userDataDir = await app.evaluate(({ app }) => app.getPath('userData'));
      const savedTabs = () => {
        const state = parseAppState(
          JSON.parse(readFileSync(join(userDataDir, 'state.json'), 'utf8')),
        );
        if (!state) throw new Error('No saved desktop state');
        return Object.values(state.terminalDockStates).find(
          (dock) => dock.terminalSnapshot.tabs.length > 0,
        )?.terminalSnapshot;
      };
      const openSecond = async () => {
        const page = await nextMainWindow(app, () =>
          first.evaluate(async (id) => {
            await window.okDesktop?.landing?.openWindow({
              kind: 'brain',
              brain: { host: 'device', brainId: id },
            });
          }, brainId),
        );
        expect(await waitForLocalBrainRoute(page)).toBe(brainId);
        return page;
      };
      const independent = mode === 'independent' ? await openSecond() : null;
      if (independent) {
        await expect
          .poll(() => independent.evaluate(() => window.okDesktop?.terminal.getDockState()), {
            message:
              'the second window initialized an empty terminal dock before either shell opened',
            timeout: 15_000,
          })
          .toMatchObject({
            terminal: { order: [], activeKey: null },
            terminalSnapshot: { tabs: [] },
          });
      }
      await openTerminal(first);
      await waitForShellsFirstOutput(first, 1);
      if (!independent) {
        await renameTerminalTab(first, terminalTabs(first).first(), 'First window');
        await expect.poll(() => savedTabs()?.tabs[0]?.customLabel).toBe('First window');
      }
      if (mode === 'selection') {
        await openBareTab(first);
        await waitForShellsFirstOutput(first, 2);
        await expect.poll(() => savedTabs()?.activeOrdinal).toBe(2);
      }
      if (mode === 'different' || independent) {
        mkdirSync(join(seed.projectDir, 'first-stop'));
        await expectShellFolder(first, true, 'first-stop');
      }
      const second = independent ?? (await openSecond());
      if (independent) await openTerminal(second);
      else
        await expect(terminalTabs(second).first()).toHaveText('First window', { timeout: 25_000 });
      await waitForShellsFirstOutput(second, mode === 'selection' ? 2 : 1);
      if (mode === 'selection') {
        await terminalTabs(second).first().click();
        await expect.poll(() => savedTabs()?.activeOrdinal).toBe(1);
      }
      if (mode === 'different') {
        await renameTerminalTab(second, terminalTabs(second).first(), 'Other window');
        await expect.poll(() => savedTabs()?.tabs[0]?.customLabel).toBe('Other window');
      }
      const kept = join(seed.projectDir, 'last-stop');
      mkdirSync(kept);
      const movedAfterClosing = mode === 'original' || mode === 'selection';
      if (!movedAfterClosing) await expectShellFolder(second, true);
      const closing = second.waitForEvent('close');
      const secondWindow = await app.browserWindow(second);
      await secondWindow.evaluate((win) => win.close());
      await closing;
      const savedTab = () =>
        savedTabs()?.tabs.find((tab) => tab.ordinal === (mode === 'selection' ? 2 : 1));
      if (movedAfterClosing) await expectShellFolder(first, true);
      else await expect.poll(() => savedTab()?.cwd, { timeout: 15_000 }).toBe(kept);
      await quitAndWait(app, app.process());
      expect(savedTab()?.cwd).toBe(kept);
      if (mode === 'different') expect(savedTab()?.customLabel).toBe('Other window');
    });
  }

  test('restores the open Terminal, placement, relative width, tab order, and active tab in a separate Electron process, where Agents closed before the quit stays closed, and in the next the open Agents beside a Terminal hidden before the quit', async ({
    captureStderrFor,
  }) => {
    failIfEarlierAttemptFoundCrashDump(test.info());
    const seed = seedRestartProfile();
    const firstApp = await launchRestartProfile(seed);
    captureStderrFor(firstApp, {
      home: seed.tmpHome,
      cleanupDirs: [seed.tmpHome, seed.projectDir],
    });
    const firstProcess = firstApp.process();
    const firstDumps = await watchCrashDumps(firstApp);
    const firstPage = await showBrain(firstApp, seed);
    await setWindowSize(firstApp, firstPage, 1900, 900);
    await openTerminal(firstPage);
    const [firstTabId] = await terminalTabIds(firstPage);
    if (firstTabId === undefined) throw new Error('first terminal tab was not created');
    await openBareTab(firstPage);
    const [, secondTabId] = await terminalTabIds(firstPage);
    if (secondTabId === undefined) throw new Error('second terminal tab was not created');
    await arrangeTabsInRightTerminal(firstPage, firstTabId, secondTabId);
    const retainedShare = await widenRightTerminalThenReload(firstPage);
    await expectArrangedTabs(firstPage);
    await waitForShellsFirstOutput(firstPage, 2);
    await dispatchRendererMenuAction(firstPage, 'toggle-agent-panel');
    await expectAgentsPaneShown(firstPage);
    await dispatchRendererMenuAction(firstPage, 'toggle-agent-panel');
    await expect(firstPage.locator(AGENTS_UNIT)).toBeHidden();
    await expect(headerPaneButton(firstPage, 'Agents')).toHaveAttribute('aria-pressed', 'false');
    await expect
      .poll(() => firstPage.evaluate(() => window.okDesktop?.terminal.getDockState()), {
        message: 'the app has the closed Agents pane to restore',
      })
      .toMatchObject({ agentPanelVisible: false });
    if (process.platform === 'darwin' || process.platform === 'linux') {
      mkdirSync(join(seed.projectDir, 'last-stop'));
      await expectShellFolder(firstPage, true);
    }
    expect
      .soft(
        await crashDumpsLeftByQuit(firstApp, firstProcess, firstDumps),
        'crash dumps the first quit left, each attached to this report',
      )
      .toEqual([]);

    const secondApp = await launchRestartProfile(seed);
    captureStderrFor(secondApp, { home: seed.tmpHome });
    const secondProcess = secondApp.process();
    const secondDumps = await watchCrashDumps(secondApp);
    const secondPage = await showBrain(secondApp, seed);
    await setWindowSize(secondApp, secondPage, 1900, 900);
    await expect(secondPage.locator(TERMINAL_CARD)).toHaveAttribute('data-placement', 'right', {
      timeout: 25_000,
    });
    await expect(terminalTabs(secondPage)).toHaveText([SECOND_TAB_LABEL, 'process first'], {
      timeout: 25_000,
    });
    const restoredTail = settleBudget('restored active tab and right Terminal share', {
      timeout: LAYOUT_SETTLE_TIMEOUT_MS,
    });
    await expect(secondPage.getByRole('tab', { name: SECOND_TAB_LABEL })).toHaveAttribute(
      'aria-selected',
      'true',
      { timeout: restoredTail.remainingMs() },
    );
    await expectSettledReading(
      () => readTerminalHome(secondPage),
      (home) => expect(home).toMatchObject({ placement: 'right', geometry: 'right' }),
      { reading: 'terminal home', of: 'the relaunched editor window', budget: restoredTail },
    );
    await expectSettledReading(
      () => terminalRowShare(secondPage),
      (share) => expect(Math.abs(share - retainedShare)).toBeLessThan(0.01),
      { reading: 'terminal share', of: 'the right dock row', budget: restoredTail },
    );
    await expect(
      secondPage.locator(AGENTS_UNIT),
      'Agents closed before a quit stays closed in the next start',
    ).toBeHidden();
    await expect(headerPaneButton(secondPage, 'Agents')).toHaveAttribute('aria-pressed', 'false');
    await waitForShellsFirstOutput(secondPage, 2);
    if (process.platform === 'darwin' || process.platform === 'linux')
      await expectShellFolder(secondPage, false);
    await expectViewMenuNames(secondPage, { terminalVisible: true, agentPanelVisible: false });

    await dispatchRendererMenuAction(secondPage, 'toggle-agent-panel');
    await expectAgentsPaneShown(secondPage);
    await dispatchRendererMenuAction(secondPage, 'toggle-terminal');
    await expect(secondPage.locator(TERMINAL_UNIT)).toBeHidden();
    await secondPage.reload({ waitUntil: 'domcontentloaded' });
    await expectAgentsPaneShown(secondPage);
    await expect(
      secondPage.locator(TERMINAL_UNIT),
      'a Terminal hidden before a reload stays hidden once the saved panes are back',
    ).toBeHidden();
    expect
      .soft(
        await crashDumpsLeftByQuit(secondApp, secondProcess, secondDumps),
        'crash dumps the second quit left, each attached to this report',
      )
      .toEqual([]);

    const thirdApp = await launchRestartProfile(seed);
    captureStderrFor(thirdApp, { home: seed.tmpHome });
    const thirdPage = await showBrain(thirdApp, seed);
    await expectAgentsPaneShown(thirdPage);
    await expect(
      thirdPage.locator(TERMINAL_UNIT),
      'a Terminal hidden before a quit stays hidden in the next start',
    ).toBeHidden();
    await expect(headerPaneButton(thirdPage, 'Terminal')).toHaveAttribute('aria-pressed', 'false');
    await expectViewMenuNames(thirdPage, { terminalVisible: false, agentPanelVisible: true });
  });
});
