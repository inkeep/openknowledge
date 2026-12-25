import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_SKILL_ROOTS, CLOUD_USER_SKILL_HOST_DIR } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { BUNDLE_SKILL_NAME } from '@inkeep/openknowledge-server';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { editorWindowMinSize } from '../../src/main/window-min-size.ts';
import { clickAppMenuItem, focusAppWindow } from './_helpers/app-menu';
import { smokeDesktopProduct } from './_helpers/app-product.ts';
import {
  openFolderInWindow,
  openNewMainWindow,
  showLocalBrain,
  waitForLocalBrainRoute,
} from './_helpers/brain-window';
import { dockUnitWidth, readTerminalHome } from './_helpers/dock-workspace';
import { attachDomState, describeDomState } from './_helpers/dom-state';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopApp, waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentSkipped } from './_helpers/mcp-consent.ts';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  buildInputReadyProbe,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
  writeFakeClaudeShim,
} from './_helpers/terminal-smoke-shell';
import { terminalTabs } from './_helpers/terminal-tabs.test-helper';

const TARGET = resolveDesktopTarget();
const OK_SERVER_NAME = smokeDesktopProduct(TARGET).mcpServerName;
const CLAUDE_SETUP = {
  dialogName: 'Claude',
  introduction:
    'Choose what OpenKnowledge sets up for Claude. Covers the Claude Code terminal and the Claude app Code tab.',
};

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const SHELL_COMMANDS = terminalSmokeShellCommands();

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
  claudeFolder: string | undefined;
}

function seed(prefix: string, { claudeToConnect = false } = {}): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `ok-term-${prefix}-home-`)));
  const projectDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-term-${prefix}-proj-`)));
  writeFileSync(join(projectDir, 'start.md'), '# Start\n\nSeed document.\n');

  let claudeFolder: string | undefined;
  if (claudeToConnect) {
    writeFileSync(
      join(tmpHome, '.claude.json'),
      JSON.stringify({ mcpServers: { 'some-other': { command: 'noop' } } }, null, 2),
    );
    mkdirSync(join(tmpHome, CLOUD_USER_SKILL_HOST_DIR.claude), { recursive: true });
    claudeFolder = join(tmpHome, 'fakebin');
    writeFakeClaudeShim(claudeFolder);
    seedMcpConsentSkipped(tmpHome);
  }
  seedTerminalShellProfiles(tmpHome, {
    posixPathPrefix: claudeFolder,
    posixRestrictPath: !claudeToConnect,
  });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });
  return { tmpHome, userDataDir, projectDir, claudeFolder };
}

async function launchApp(s: Seed): Promise<ElectronApplication> {
  const claudeToConnect = s.claudeFolder !== undefined;
  return launchDesktopApp(
    electron,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${s.userDataDir}`],
      timeout: 30_000,
      env: {
        ...process.env,
        ...terminalSmokeEnvironment(s.tmpHome, { pathPrefix: s.claudeFolder, restrictPath: true }),
        OK_DESKTOP_E2E_SMOKE: '1',
        OPENKNOWLEDGE_RECLAIM_DISABLE: claudeToConnect ? '0' : '1',
        OK_M6B_FORCE: claudeToConnect ? '1' : '0',
        ...pickedFoldersEnv(s.projectDir),
      },
    }),
    { home: s.tmpHome },
  ).catch((error) => {
    for (const target of [s.tmpHome, s.projectDir]) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {}
    }
    throw error;
  });
}

async function showBrain(app: ElectronApplication, s: Seed): Promise<Page> {
  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));
  return page;
}

type HeaderPane = 'Agents' | 'Terminal';

const headerPaneButton = (page: Page, pane: HeaderPane | 'Editor') =>
  page.locator('header[data-app-header]').getByRole('button', { name: pane, exact: true });

async function expectHeaderPanes(
  page: Page,
  pressed: Readonly<Record<HeaderPane, boolean>>,
  timeout = 10_000,
): Promise<void> {
  for (const pane of ['Agents', 'Terminal'] as const) {
    await expect(headerPaneButton(page, pane)).toHaveAttribute(
      'aria-pressed',
      String(pressed[pane]),
      { timeout },
    );
  }
}

const terminalSection = (page: Page) =>
  page.locator('section[aria-label="Terminal"]').filter({ visible: true });
const agentsUnit = (page: Page) => page.locator('#dock-unit-agents');
const readinessBanner = (page: Page) =>
  page.getByRole('tabpanel').getByTestId('terminal-readiness-banner');

const MENU_ACTIONS = {
  'Show Terminal': 'toggle-terminal',
  'Hide Terminal': 'toggle-terminal',
  'Show Agents': 'toggle-agent-panel',
  'Hide Agents': 'toggle-agent-panel',
  'Move Terminal to right': 'move-terminal',
  'Move Terminal to bottom': 'move-terminal',
  'New Terminal': 'new-terminal',
  'Kill Terminal': 'kill-terminal',
} as const;

type MenuItem = keyof typeof MENU_ACTIONS;

async function useMenuItem(app: ElectronApplication, page: Page, item: MenuItem): Promise<void> {
  if (process.platform === 'darwin') {
    await clickAppMenuItem(app, page, { label: item, accelerator: null });
    return;
  }
  await page.evaluate(async (action) => {
    const menu = window.okDesktop?.menu;
    if (!menu) throw new Error('renderer menu bridge is unavailable');
    await menu.dispatch({ kind: 'menu-action', action });
  }, MENU_ACTIONS[item]);
}

async function expectAppMenuOffers(
  app: ElectronApplication,
  page: Page,
  offered: readonly [
    terminal: MenuItem,
    agents: MenuItem | 'Ask AI About Selection',
    placement: MenuItem,
  ],
): Promise<void> {
  await focusAppWindow(app, page);
  await expect
    .poll(
      () =>
        app.evaluate(({ Menu }) => {
          const labels = (Menu.getApplicationMenu()?.items ?? []).flatMap(
            (top) => top.submenu?.items.map((item) => item.label) ?? [],
          );
          return [
            /^(Show|Hide) Terminal$/,
            /^((Show|Hide) Agents|Ask AI About Selection)$/,
            /^Move Terminal to /,
          ].map((item) => labels.find((label) => item.test(label)));
        }),
      { timeout: 8_000, message: 'the items the app menu offers for the focused window' },
    )
    .toEqual(offered);
}

async function readTerminalText(page: Page): Promise<string> {
  return terminalSection(page).evaluate((section) => {
    const a11y = section.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = section.querySelector('.xterm-rows')?.textContent ?? '';
    return `${a11y}\n${rows}`;
  });
}

async function readTerminalRows(page: Page): Promise<string> {
  return terminalSection(page).evaluate(
    (section) => section.querySelector('.xterm-rows')?.textContent ?? '',
  );
}

async function typeCommand(page: Page, command: string): Promise<void> {
  await terminalSection(page).locator('.xterm').click();
  await page.keyboard.type(`${command}\r`);
}

async function expectTerminalText(page: Page, text: string): Promise<void> {
  await expect.poll(() => readTerminalText(page), { timeout: 15_000 }).toContain(text);
}

async function expectTerminalStatus(page: Page, status: 'running' | 'exited'): Promise<void> {
  await expect(terminalSection(page).locator('[data-terminal-status]')).toHaveAttribute(
    'data-terminal-status',
    status,
    { timeout: 25_000 },
  );
}

async function expectShellReady(page: Page): Promise<void> {
  await expectTerminalStatus(page, 'running');
  await waitForShellReady(
    () => readTerminalText(page),
    (command) => typeCommand(page, command),
  );
}

async function expectShellAnswers(page: Page): Promise<void> {
  const probe = buildInputReadyProbe();
  await typeCommand(page, probe.command);
  await expectTerminalText(page, probe.marker);
}

async function readColumns(page: Page, marker: string): Promise<number | undefined> {
  const answer = new RegExp(`${marker}=(\\d+)`).exec(await readTerminalText(page));
  return answer === null ? undefined : Number(answer[1]);
}

async function shellColumns(page: Page, marker: string): Promise<number> {
  await typeCommand(page, SHELL_COMMANDS.columns(marker));
  let columns = 0;
  await expect
    .poll(
      async () => {
        columns = (await readColumns(page, marker)) ?? 0;
        return columns;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThan(0);
  return columns;
}

async function onlyShellId(page: Page): Promise<string> {
  const sessions = await page.evaluate(() => window.okDesktop?.terminal.list());
  expect(sessions).toHaveLength(1);
  const ptyId = sessions?.[0]?.ptyId;
  if (!ptyId) throw new Error('the only terminal session has no id');
  return ptyId;
}

function restoredDockState(page: Page) {
  return page.evaluate(() => window.okDesktop?.terminal.getDockState());
}

async function askForClaude(page: Page, passage = ''): Promise<void> {
  await page.evaluate((prompt) => {
    window.dispatchEvent(
      new CustomEvent('openknowledge:terminal-launch', {
        detail: { kind: 'cli', prompt, cli: 'claude', stage: prompt !== '' },
      }),
    );
  }, passage);
}

async function widenEditorWindow(
  app: ElectronApplication,
  page: Page,
  width: number,
  height: number,
): Promise<void> {
  const editorWindow = await app.browserWindow(page);
  await editorWindow.evaluate(
    (win: unknown, size) => {
      (win as { setSize: (w: number, h: number, animate: boolean) => void }).setSize(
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

const IN_WINDOW_MENU_RECOVERY = 'in-window-menu-recovery';

function describeCoveringLayer(state: string): string {
  try {
    const parsed = JSON.parse(state) as { crashInviteDialog?: boolean; dialogs?: number };
    if (parsed.crashInviteDialog === true)
      return 'the crash-invite bug report dialog was covering the page';
    if ((parsed.dialogs ?? 0) > 0) return 'a dialog was covering the page';
  } catch {}
  return 'no dialog was observed, but the header pane buttons were unreachable';
}

async function recordInWindowMenuRecovery(page: Page, moment: string): Promise<void> {
  const info = test.info();
  const ordinal =
    info.annotations.filter((annotation) => annotation.type === IN_WINDOW_MENU_RECOVERY).length + 1;
  const state = await describeDomState(page);
  const layer = describeCoveringLayer(state);
  info.annotations.push({
    type: IN_WINDOW_MENU_RECOVERY,
    description: `#${ordinal} ${moment}: ${layer}; Escape pressed. ${state}`,
  });
  await attachDomState(info, page, `${IN_WINDOW_MENU_RECOVERY}-${ordinal}`);
  console.log(
    `[smoke] ${IN_WINDOW_MENU_RECOVERY} #${ordinal} ${moment}: ${layer}; pressing Escape: ${state}`,
  );
}

async function dismissCrashInviteIfShown(page: Page, moment: string): Promise<boolean> {
  const invite = page.getByTestId('report-bug-crash-invite');
  if (!(await invite.isVisible())) return false;
  await recordInWindowMenuRecovery(page, moment);
  await page.keyboard.press('Escape');
  await expect(invite).toBeHidden({ timeout: 5_000 });
  return true;
}

async function clickInWindowViewTerminalItem(page: Page): Promise<void> {
  const trigger = page
    .getByTestId('app-menubar')
    .getByRole('menuitem', { name: 'View', exact: true });
  const item = page.getByRole('menuitem', { name: /^(Show|Hide) Terminal/ });
  try {
    await expect(async () => {
      await dismissCrashInviteIfShown(page, 'before opening the View menu');
      if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
        await trigger.focus();
        await page.keyboard.press('Enter');
      }
      await expect(item).toBeVisible({ timeout: 2_000 });
      await item.click({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  } catch (error) {
    throw new Error(
      `the in-window View menu did not open and select its Terminal item: ${await describeDomState(page)}`,
      { cause: error },
    );
  }
  await expect(page.getByRole('menu')).toHaveCount(0, { timeout: 5_000 });
  await settleHeaderAfterInWindowMenu(page);
}

async function settleHeaderAfterInWindowMenu(page: Page): Promise<void> {
  const agentsButton = headerPaneButton(page, 'Agents');
  try {
    await expect(agentsButton).toBeVisible({ timeout: 3_000 });
    return;
  } catch {}
  if (!(await dismissCrashInviteIfShown(page, 'after the View menu closed'))) {
    await recordInWindowMenuRecovery(page, 'after the View menu closed');
    await page.keyboard.press('Escape');
  }
  try {
    await expect(agentsButton).toBeVisible({ timeout: 5_000 });
  } catch (error) {
    throw new Error(
      `the header pane buttons stayed unreachable after Escape: ${await describeDomState(page)}`,
      { cause: error },
    );
  }
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Docked terminal — live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('the View and Terminal menus show, move, open and end terminals and Agents in the window they are used for, name what that window shows next, and leave another window of the brain as it was', async ({
    captureStderrFor,
  }) => {
    const s = seed('menus');
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await showBrain(app, s);
    await expectHeaderPanes(page, { Agents: false, Terminal: false }, 20_000);
    const other = await openNewMainWindow(app, page);
    await showLocalBrain(other, await waitForLocalBrainRoute(page));

    const expectOtherWindowUnchanged = async () => {
      await expectHeaderPanes(other, { Agents: true, Terminal: false });
      await expect(terminalTabs(other)).toHaveCount(0);
    };
    const useWhileOtherHasFocus = async (item: MenuItem) => {
      await focusAppWindow(app, other);
      await useMenuItem(app, page, item);
    };

    await test.step('the other window shows Agents, this one neither pane', async () => {
      await expectHeaderPanes(other, { Agents: false, Terminal: false }, 20_000);
      await headerPaneButton(other, 'Agents').click();
      await expectOtherWindowUnchanged();
      await expectHeaderPanes(page, { Agents: false, Terminal: false });
      await expectAppMenuOffers(app, page, [
        'Show Terminal',
        'Show Agents',
        'Move Terminal to right',
      ]);
    });

    await test.step('Show Terminal', async () => {
      await expect(terminalTabs(page)).toHaveCount(0);
      await useWhileOtherHasFocus('Show Terminal');
      await expectHeaderPanes(page, { Agents: false, Terminal: true });
      await expect(terminalSection(page)).toBeVisible({ timeout: 15_000 });
      await expectShellReady(page);
      await expect(terminalTabs(page)).toHaveCount(1);
      await expectOtherWindowUnchanged();
      await expectAppMenuOffers(app, page, [
        'Hide Terminal',
        'Show Agents',
        'Move Terminal to right',
      ]);
    });

    await test.step('Move Terminal to right, and back to the bottom', async () => {
      const home = expect.configure({ timeout: 10_000 });
      await home
        .poll(() => readTerminalHome(page))
        .toMatchObject({ placement: 'bottom', geometry: 'bottom' });
      await useWhileOtherHasFocus('Move Terminal to right');
      await home
        .poll(() => readTerminalHome(page))
        .toMatchObject({ placement: 'right', geometry: 'right' });
      await expectOtherWindowUnchanged();
      await expectAppMenuOffers(app, page, [
        'Hide Terminal',
        'Show Agents',
        'Move Terminal to bottom',
      ]);
      await expectAppMenuOffers(app, other, [
        'Show Terminal',
        'Hide Agents',
        'Move Terminal to right',
      ]);
      await useWhileOtherHasFocus('Move Terminal to bottom');
      await home
        .poll(() => readTerminalHome(page))
        .toMatchObject({ placement: 'bottom', geometry: 'bottom' });
      await expectAppMenuOffers(app, page, [
        'Hide Terminal',
        'Show Agents',
        'Move Terminal to right',
      ]);
    });

    await test.step('Hide Terminal', async () => {
      await useWhileOtherHasFocus('Hide Terminal');
      await expectHeaderPanes(page, { Agents: false, Terminal: false });
      await expect(terminalSection(page)).toBeHidden();
      await expectOtherWindowUnchanged();
      await expectAppMenuOffers(app, page, [
        'Show Terminal',
        'Show Agents',
        'Move Terminal to right',
      ]);
    });

    await test.step('New Terminal, with the terminal hidden and with it shown', async () => {
      await useWhileOtherHasFocus('New Terminal');
      await expectHeaderPanes(page, { Agents: false, Terminal: true });
      await expect(terminalTabs(page)).toHaveCount(2, { timeout: 15_000 });
      await useWhileOtherHasFocus('New Terminal');
      await expect(terminalTabs(page)).toHaveCount(3, { timeout: 15_000 });
      await expectHeaderPanes(page, { Agents: false, Terminal: true });
      await expectOtherWindowUnchanged();
    });

    await test.step('Kill Terminal ends one shell at a time and hides the pane with the last', async () => {
      for (const left of [2, 1]) {
        await useWhileOtherHasFocus('Kill Terminal');
        await expect(terminalTabs(page)).toHaveCount(left, { timeout: 15_000 });
        await expectHeaderPanes(page, { Agents: false, Terminal: true });
      }
      await useWhileOtherHasFocus('Kill Terminal');
      await expectHeaderPanes(page, { Agents: false, Terminal: false });
      await expect(terminalSection(page)).toBeHidden();
      await expect
        .poll(() => page.evaluate(() => window.okDesktop?.terminal.list()), { timeout: 15_000 })
        .toEqual([]);
      await expectOtherWindowUnchanged();
    });

    await test.step('Show Agents and Hide Agents', async () => {
      await expect(agentsUnit(page)).toBeHidden();
      await useWhileOtherHasFocus('Show Agents');
      await expectHeaderPanes(page, { Agents: true, Terminal: false });
      await expect(agentsUnit(page)).toBeVisible({ timeout: 10_000 });
      await expectOtherWindowUnchanged();
      await expectAppMenuOffers(app, page, [
        'Show Terminal',
        'Hide Agents',
        'Move Terminal to right',
      ]);
      await useWhileOtherHasFocus('Hide Agents');
      await expectHeaderPanes(page, { Agents: false, Terminal: false });
      await expectOtherWindowUnchanged();
    });

    await test.step('text selected in the page turns the Agents item into asking about it', async () => {
      await focusAppWindow(app, page);
      await page.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)').click();
      await page.keyboard.press('ControlOrMeta+a');
      await expectAppMenuOffers(app, page, [
        'Show Terminal',
        'Ask AI About Selection',
        'Move Terminal to right',
      ]);
      await page.keyboard.press('ArrowRight');
      await expectAppMenuOffers(app, page, [
        'Show Terminal',
        'Show Agents',
        'Move Terminal to right',
      ]);
    });

    if (process.platform !== 'darwin') {
      await test.step('the drawn View menu shows and hides the terminal too', async () => {
        await focusAppWindow(app, page);
        await clickInWindowViewTerminalItem(page);
        await expectHeaderPanes(page, { Agents: false, Terminal: true });
        await expect(terminalSection(page)).toBeVisible({ timeout: 15_000 });
        await expectAppMenuOffers(app, page, [
          'Hide Terminal',
          'Show Agents',
          'Move Terminal to right',
        ]);
        await clickInWindowViewTerminalItem(page);
        await expectHeaderPanes(page, { Agents: false, Terminal: false });
        await expectOtherWindowUnchanged();
      });
    }
  });

  test('one shell started from the header takes focus, runs on through hiding, a resize storm and the narrowest window, and can be restarted once it exits; Claude asked for where it is missing says how to get it', async ({
    captureStderrFor,
  }) => {
    const s = seed('shell');
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await showBrain(app, s);
    const terminalButton = headerPaneButton(page, 'Terminal');
    const terminalInput = page.getByRole('textbox', { name: 'Terminal input' });

    const shell = await test.step('the header button starts it with focus', async () => {
      await expect(terminalButton).toHaveAttribute('aria-pressed', 'false', { timeout: 20_000 });
      await expect(terminalSection(page)).toBeHidden();
      await terminalButton.click();
      await expect(terminalButton).toHaveAttribute('aria-pressed', 'true');
      await expect(terminalInput).toBeFocused({ timeout: 15_000 });
      await expectShellReady(page);
      await typeCommand(page, SHELL_COMMANDS.setEnvironment('OK_SHELL_MARKER', 'OKSHELL_KEPT_418'));
      await typeCommand(page, SHELL_COMMANDS.readEnvironment('OK_SHELL_MARKER', 'before'));
      await expectTerminalText(page, 'before=[OKSHELL_KEPT_418]');
      return onlyShellId(page);
    });

    await test.step('hidden and shown again from the button, it is the same shell and takes focus', async () => {
      await terminalButton.click();
      await expect(terminalButton).toHaveAttribute('aria-pressed', 'false');
      await expect(terminalSection(page)).toBeHidden();
      await expect(terminalButton).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(terminalButton).toHaveAttribute('aria-pressed', 'true');
      await expect(terminalInput).toBeFocused({ timeout: 15_000 });
      await expectTerminalStatus(page, 'running');
      await expectTerminalText(page, 'before=[OKSHELL_KEPT_418]');
      await typeCommand(page, SHELL_COMMANDS.readEnvironment('OK_SHELL_MARKER', 'reshown'));
      await expectTerminalText(page, 'reshown=[OKSHELL_KEPT_418]');
      expect(await onlyShellId(page)).toBe(shell);
    });

    await test.step('after a window-resize storm it answers at the width of its pane', async () => {
      const beforeColumns = await shellColumns(page, 'BEFORE_COLS');
      const beforeWidth = await dockUnitWidth(page, 'terminal');
      const editorWindow = await app.browserWindow(page);
      await editorWindow.evaluate(async (win: Electron.BrowserWindow) => {
        const [w, h] = win.getSize();
        for (let i = 0; i < 24; i++) {
          const dw = (i % 2 === 0 ? -1 : 1) * (8 + (i % 5) * 6);
          win.setSize(w + dw, h, false);
          await new Promise((r) => setTimeout(r, 40));
        }
        win.setSize(w, h, false);
      });
      await expect
        .poll(() => dockUnitWidth(page, 'terminal'), { timeout: 15_000 })
        .toBe(beforeWidth);
      let probes = 0;
      let pendingProbe: string | undefined;
      await expect
        .poll(
          async () => {
            if (pendingProbe === undefined) {
              probes += 1;
              pendingProbe = `AFTER_COLS_${probes}`;
              await typeCommand(page, SHELL_COMMANDS.columns(pendingProbe));
            }
            const afterColumns = await readColumns(page, pendingProbe);
            if (afterColumns === undefined) return Number.POSITIVE_INFINITY;
            pendingProbe = undefined;
            return Math.abs(afterColumns - beforeColumns);
          },
          {
            timeout: 10_000,
            message: `the PTY returns to its pre-storm width of ${beforeColumns} columns`,
          },
        )
        .toBeLessThanOrEqual(2);
    });

    await test.step('hidden at the smallest window size it finishes its output, shown once when it is back', async () => {
      await widenEditorWindow(app, page, 1000, 700);
      await expect(terminalSection(page)).toBeVisible();
      const minimum = editorWindowMinSize(process.platform);
      await widenEditorWindow(app, page, minimum.width, minimum.height);
      await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThan(768);
      await expect
        .poll(() => app.browserWindow(page).then((win) => win.evaluate((w) => w.getSize())))
        .toEqual([minimum.width, minimum.height]);
      await expect(terminalButton).toHaveAttribute('aria-pressed', 'true');
      await expect(terminalSection(page)).toBeVisible();
      const narrowColumns = await shellColumns(page, 'NARROW_COLS');

      await headerPaneButton(page, 'Agents').click();
      await expectAppMenuOffers(app, page, [
        'Show Terminal',
        'Hide Agents',
        'Move Terminal to right',
      ]);
      expect(
        await restoredDockState(page),
        'a look at Agents while narrow leaves the wide layout as it was',
      ).toMatchObject({ terminalVisible: true, agentPanelVisible: false });
      await terminalButton.click();
      await expect(terminalSection(page)).toBeVisible();

      const waitingPath = join(s.projectDir, 'terminal-waiting');
      const releasePath = join(s.projectDir, 'terminal-release');
      const acknowledgementPath = join(s.projectDir, 'terminal-completed');
      await typeCommand(
        page,
        SHELL_COMMANDS.waitForFileThenOutput(
          releasePath,
          waitingPath,
          acknowledgementPath,
          'OK_TERMINAL_WAITING_628',
        ),
      );
      await expect.poll(() => existsSync(waitingPath), { timeout: 15_000 }).toBe(true);
      await headerPaneButton(page, 'Editor').click();
      await expect(terminalSection(page)).toBeHidden();
      await expect(headerPaneButton(page, 'Editor')).toHaveAttribute('aria-pressed', 'true');
      writeFileSync(`${releasePath}.partial`, 'OK_TERMINAL_COMPLETED_628\n');
      renameSync(`${releasePath}.partial`, releasePath);
      await expect(() => {
        expect(readFileSync(acknowledgementPath, 'utf8')).toContain('OK_TERMINAL_COMPLETED_628');
      }).toPass({ timeout: 15_000 });
      expect(await onlyShellId(page)).toBe(shell);

      await terminalButton.click();
      await expect(terminalSection(page)).toBeVisible();
      await expectTerminalText(page, 'OK_TERMINAL_COMPLETED_628');
      expect((await readTerminalRows(page)).split('OK_TERMINAL_COMPLETED_628')).toHaveLength(2);
      await typeCommand(page, SHELL_COMMANDS.readEnvironment('OK_SHELL_MARKER', 'narrow'));
      await expectTerminalText(page, 'narrow=[OKSHELL_KEPT_418]');

      await useMenuItem(app, page, 'Hide Terminal');
      await expect(terminalSection(page)).toBeHidden();
      expect(await onlyShellId(page)).toBe(shell);
      await terminalButton.click();
      await expect(terminalSection(page)).toBeVisible();
      await widenEditorWindow(app, page, 1000, 700);
      await expect(terminalSection(page)).toBeVisible();
      await expect.poll(() => restoredDockState(page)).toMatchObject({ terminalVisible: true });
      expect(await onlyShellId(page)).toBe(shell);
      expect((await readTerminalRows(page)).split('OK_TERMINAL_COMPLETED_628')).toHaveLength(2);
      expect(await shellColumns(page, 'WIDE_COLS')).toBeGreaterThan(narrowColumns);
    });

    await test.step('once it exits it says so, and Restart terminal starts another', async () => {
      await expect(page.getByRole('alert')).toHaveCount(0);
      await typeCommand(page, 'exit');
      await expectTerminalStatus(page, 'exited');
      await expect(page.getByRole('alert')).toBeVisible();
      await expect(readinessBanner(page)).toHaveCount(0);
      await page.getByRole('button', { name: /Restart terminal/i }).click();
      await expectShellReady(page);
      await expectShellAnswers(page);
      expect(await onlyShellId(page)).not.toBe(shell);
    });

    await test.step('Claude asked for where it is missing opens a plain shell that says how to get it', async () => {
      const missing = page.getByRole('tabpanel').getByTestId('terminal-cli-missing-banner');
      await expect(missing).toHaveCount(0);
      await expect(readinessBanner(page)).toHaveCount(0);
      await expect(terminalTabs(page)).toHaveCount(1);
      await askForClaude(page);
      await expect(terminalTabs(page)).toHaveCount(2);
      await expect(missing).toBeVisible({ timeout: 15_000 });
      await expect(missing).toContainText('installed or on your PATH');
      await expect(missing.getByRole('button', { name: 'Get Claude Code' })).toBeVisible();
      await expectShellReady(page);
      await expectShellAnswers(page);
    });
  });

  test('Claude gets the whole passage sent to it, and Connect tools opens its setup and can restart the terminal afterward', async ({
    captureStderrFor,
  }) => {
    const s = seed('mcp-rewire', { claudeToConnect: true });
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await showBrain(app, s);
    await headerPaneButton(page, 'Terminal').click();
    await expectShellReady(page);

    await expect(readinessBanner(page)).toHaveCount(0);
    const initialSessions = await page.evaluate(() => window.okDesktop?.terminal.list());
    expect(initialSessions).toHaveLength(1);

    const terminalOutput = page
      .getByRole('tabpanel')
      .getByRole('region', { name: 'Terminal', exact: true })
      .locator('.xterm-accessibility');
    await askForClaude(
      page,
      `${'Plan the launch with the field team. '.repeat(6)}OK_PASSAGE_END_742`,
    );
    await expect(terminalOutput).toContainText('OK_PASSAGE_END_742', { timeout: 25_000 });

    const banner = readinessBanner(page);
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText('OpenKnowledge tools');
    await page.getByRole('button', { name: 'Connect tools' }).click();
    const setup = page.getByRole('dialog', { name: CLAUDE_SETUP.dialogName, exact: true });
    await expect(setup).toContainText(CLAUDE_SETUP.introduction);
    await expect(page.getByText('Welcome to OpenKnowledge', { exact: true })).toHaveCount(0);
    await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(banner).toBeVisible();

    await page.getByRole('button', { name: 'Connect tools' }).click();
    await expect(
      setup.getByRole('checkbox', { name: 'Global MCP server', exact: true }),
    ).toBeChecked();
    await expect(setup.getByRole('checkbox', { name: 'Skill', exact: true })).toBeChecked();
    await setup.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(setup).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    const restartNotice = page.getByTestId('terminal-restart-banner');
    await expect(restartNotice).toContainText(
      'Restart this terminal session to use the newly installed OpenKnowledge tools.',
    );
    const beforeRestart = await page.evaluate(() => window.okDesktop?.terminal.list());
    expect(beforeRestart).toHaveLength(2);
    await expect(terminalOutput).toContainText('FAKE_CLAUDE_TUI_READY');
    await restartNotice.getByRole('button', { name: 'Restart terminal' }).click();
    await expect(restartNotice).toHaveCount(0);
    await expect
      .poll(async () => {
        const sessions = await page.evaluate(() => window.okDesktop?.terminal.list());
        return sessions?.filter(
          (session) => !beforeRestart?.some((old) => old.ptyId === session.ptyId),
        ).length;
      })
      .toBe(1);
    const afterRestart = await page.evaluate(() => window.okDesktop?.terminal.list());
    expect(afterRestart).toHaveLength(2);
    expect(afterRestart).toEqual(expect.arrayContaining(initialSessions ?? []));
    await expect(terminalOutput).toContainText('FAKE_CLAUDE_TUI_READY');
    await expect(banner).toHaveCount(0);
    expect(
      JSON.parse(readFileSync(join(s.tmpHome, '.claude.json'), 'utf8')).mcpServers[OK_SERVER_NAME],
    ).toBeDefined();
    expect(
      existsSync(
        join(
          s.tmpHome,
          ...CLOUD_SKILL_ROOTS.user.claude.split('/'),
          BUNDLE_SKILL_NAME.discovery,
          'SKILL.md',
        ),
      ),
    ).toBe(true);
  });
});
