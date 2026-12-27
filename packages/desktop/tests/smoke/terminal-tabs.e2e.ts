import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication, Page } from '@playwright/test';
import { _electron as electron } from '@playwright/test';
import { clickAppMenuItem } from './_helpers/app-menu';
import { openFolderInWindow } from './_helpers/brain-window';
import { processIsRunning } from './_helpers/electron-cleanup';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopApp, waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import {
  PTY_PLATFORM_SKIP_REASON,
  PTY_PLATFORM_SUPPORTED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';
import { waitForShellReady } from './_helpers/terminal-ready';
import {
  buildInputReadyProbe,
  buildProcessIdProbe,
  readTerminalProcessId,
  reportedWorkingDirectory,
  seedTerminalShellProfiles,
  terminalSmokeEnvironment,
  terminalSmokeShellCommands,
} from './_helpers/terminal-smoke-shell';
import {
  expectTerminalTabOrder,
  openBareTerminalTab,
  renameTerminalTab,
  terminalTabById,
  terminalTabIds,
  terminalTabRow,
  terminalTabs,
} from './_helpers/terminal-tabs.test-helper';

const TARGET = resolveDesktopTarget();

const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';
const WINDOWS = process.platform === 'win32';
const SHELL_COMMANDS = terminalSmokeShellCommands();

interface Seed {
  tmpHome: string;
  userDataDir: string;
  projectDir: string;
}

function seed(): Seed {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-tabs-home-')));
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-tabs-proj-')));
  writeFileSync(join(brainDir, 'start.md'), '# Start\n\nSeed document.\n');
  seedTerminalShellProfiles(tmpHome, { posixRestrictPath: true });

  const userDataDir = userDataDirFor(tmpHome);
  mkdirSync(userDataDir, { recursive: true });
  return { tmpHome, userDataDir, projectDir: brainDir };
}

async function launchApp(s: Seed): Promise<ElectronApplication> {
  return launchDesktopApp(
    electron,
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

const activeTerminal = (page: Page) =>
  page.locator('[data-terminal-session]:not([inert]) section[aria-label="Terminal"]:visible');

async function readActiveText(page: Page): Promise<string> {
  return activeTerminal(page).evaluate((root) => {
    const a11y = root.querySelector('.xterm-accessibility')?.textContent ?? '';
    const rows = root.querySelector('.xterm-rows')?.textContent ?? '';
    return `${a11y}\n${rows}`;
  });
}

async function typeInActive(page: Page, command: string): Promise<void> {
  await activeTerminal(page).locator('.xterm').click();
  await page.keyboard.type(`${command}\r`);
}

async function expectActiveText(page: Page, text: string): Promise<void> {
  await expect.poll(() => readActiveText(page), { timeout: 15_000 }).toContain(text);
}

async function expectPromptBeforeAnyKey(page: Page): Promise<void> {
  await expect(activeTerminal(page)).toBeVisible();
  await expect
    .poll(async () => (await readActiveText(page)).trim(), { timeout: 25_000 })
    .not.toBe('');
  await expect(activeTerminal(page).getByTestId('terminal-starting-notice')).toHaveCount(0);
}

async function expectShellReady(page: Page): Promise<void> {
  await waitForShellReady(
    () => readActiveText(page),
    (command) => typeInActive(page, command),
  );
}

async function expectShellAnswers(page: Page): Promise<void> {
  const probe = buildInputReadyProbe();
  await typeInActive(page, probe.command);
  await expectActiveText(page, probe.marker);
}

async function activeShellProcessId(page: Page): Promise<number> {
  const probe = buildProcessIdProbe('TAB_SHELL');
  await typeInActive(page, probe.command);
  let processId = 0;
  await expect
    .poll(
      async () => {
        processId = readTerminalProcessId(probe.marker, await readActiveText(page));
        return processId;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThan(0);
  return processId;
}

async function dragTabOnto(page: Page, fromTabId: string, toTabId: string): Promise<void> {
  const from = await terminalTabById(page, fromTabId).boundingBox();
  const to = await terminalTabById(page, toTabId).boundingBox();
  if (!from || !to) throw new Error('terminal tab bounding box missing');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 14, from.y + from.height / 2, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
}

async function refuseFirstOpenExternal(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    Object.assign(globalThis, { __openedExternal: opened });
    let refused = false;
    shell.openExternal = async (url: string) => {
      if (!refused) {
        refused = true;
        throw new Error('no browser');
      }
      opened.push(url);
    };
  });
}

function readOpenedExternal(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(
    () => (globalThis as unknown as { __openedExternal: string[] }).__openedExternal,
  );
}

async function clickPrintedLink(page: Page, text: string): Promise<void> {
  const printed = activeTerminal(page).locator('.xterm-rows span', { hasText: text }).last();
  const box = await printed.boundingBox();
  if (box === null) throw new Error(`the printed link ${text} has no box`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y + box.height * 2);
  await page.mouse.move(x, y);
  await expect(
    activeTerminal(page).locator('.xterm-screen'),
    'the printed link reacts to the pointer',
  ).toHaveCSS('cursor', 'pointer', { timeout: 15_000 });
  await page.mouse.click(x, y);
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Terminal tabs — live Electron', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PTY_PLATFORM_SUPPORTED, PTY_PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('each tab runs its own shell, comes back as it was after a reload, ends only its own shell when closed, and opens a link it printed', async ({
    captureStderrFor,
  }) => {
    const s = seed();
    const app = await launchApp(s);
    captureStderrFor(app, { home: s.tmpHome, cleanupDirs: [s.tmpHome, s.projectDir] });
    const page = await waitForWindowByMode(app, 'main', { capMs: 25_000 });
    await openFolderInWindow(page, s.projectDir, storedDocumentPath('start.md'));

    await test.step('each tab shows its prompt before any key is pressed', async () => {
      await clickAppMenuItem(app, page, { label: 'Show Terminal', accelerator: null });
      await expectPromptBeforeAnyKey(page);
      await openBareTerminalTab(page, () => expectPromptBeforeAnyKey(page));
    });
    const [firstId = '', secondId = ''] = await terminalTabIds(page);
    await expectTerminalTabOrder(page, [firstId, secondId]);

    const shells =
      await test.step('each tab has a shell of its own, at the project root', async () => {
        await expectShellReady(page);
        await typeInActive(page, SHELL_COMMANDS.workingDirectory('TAB_CWD'));
        await expect
          .poll(async () => reportedWorkingDirectory('TAB_CWD', await readActiveText(page)), {
            timeout: 15_000,
          })
          .toContain(basename(s.projectDir));
        const second = await activeShellProcessId(page);
        await terminalTabById(page, firstId).click();
        await expectShellReady(page);
        await typeInActive(page, SHELL_COMMANDS.workingDirectory('FIRST_CWD'));
        await expect
          .poll(async () => reportedWorkingDirectory('FIRST_CWD', await readActiveText(page)), {
            timeout: 15_000,
          })
          .toContain(basename(s.projectDir));
        const first = await activeShellProcessId(page);
        expect(first).not.toBe(second);
        expect(await readActiveText(page), 'the other tab’s output').not.toContain(`=${second};`);
        return { first, second };
      });

    await test.step('a program names its tab until the person names it', async () => {
      await typeInActive(page, SHELL_COMMANDS.oscTitle('PROGRAM_TITLE', 'TITLE_SENT'));
      await expect(terminalTabById(page, firstId)).toHaveText('PROGRAM_TITLE', { timeout: 15_000 });
      await renameTerminalTab(page, terminalTabById(page, firstId), 'build');
      await typeInActive(page, SHELL_COMMANDS.oscTitle('LATER_TITLE', 'LATER_TITLE_SENT'));
      await expectShellAnswers(page);
      await expect(terminalTabById(page, firstId)).toHaveText('build');
    });

    const secondLabel = WINDOWS ? 'shell' : 'Terminal 2';
    await test.step('a reload brings back the names, the order, the active tab and its shell', async () => {
      if (WINDOWS) {
        await renameTerminalTab(page, terminalTabById(page, secondId), secondLabel);
        await terminalTabById(page, firstId).click();
      }
      await dragTabOnto(page, firstId, secondId);
      await expectTerminalTabOrder(page, [secondId, firstId]);
      await expect(terminalTabById(page, firstId)).toHaveAttribute('aria-selected', 'true');

      await page.reload();

      await expect(terminalTabs(page)).toHaveText([secondLabel, 'build'], { timeout: 25_000 });
      await expect(page.getByRole('tab', { name: 'build' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(activeTerminal(page).locator('[data-terminal-status="running"]')).toBeVisible({
        timeout: 25_000,
      });
      expect(await activeShellProcessId(page)).toBe(shells.first);
    });

    await test.step('closing a tab ends its shell and no other', async () => {
      expect(processIsRunning(shells.second)).toBe(true);
      await terminalTabRow(page)
        .getByRole('button', { name: `Close ${secondLabel}` })
        .click();
      await expect(terminalTabs(page)).toHaveText(['build']);
      await expect.poll(() => processIsRunning(shells.second), { timeout: 15_000 }).toBe(false);
      await expectShellAnswers(page);
      expect(await activeShellProcessId(page)).toBe(shells.first);
    });

    await test.step('a printed link the system refused says so, and Try again opens it', async () => {
      await refuseFirstOpenExternal(app);
      const url = 'https://ok-smoke.example/refused';
      await typeInActive(page, SHELL_COMMANDS.output(url));
      await expectShellAnswers(page);
      await clickPrintedLink(page, 'ok-smoke.example');
      await expect(page.getByText("Couldn't open the link.")).toBeVisible({ timeout: 20_000 });
      expect(await readOpenedExternal(app)).toEqual([]);
      await page.getByRole('button', { name: 'Try again', exact: true }).click();
      await expect.poll(() => readOpenedExternal(app), { timeout: 20_000 }).toEqual([url]);
    });
  });
});
