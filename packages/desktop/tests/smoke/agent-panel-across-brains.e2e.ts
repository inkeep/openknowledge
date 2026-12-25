import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  localBrainShownAt,
  openBrainFromHome,
  openBrainOfFolder,
  openFolderInWindow,
  waitForLocalBrainRoute,
} from './_helpers/brain-window';
import {
  ATTACHMENT_AGENT_ID,
  attachmentReceipts,
  registerAttachmentAgent,
  seedAttachmentAgent,
} from './_helpers/chat-attachments.test-helper';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  desktopLaunchOptions,
  resolveDesktopTarget,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { closeAppForRelaunch } from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const FULL_PATH_CHAT_LINKS = process.platform !== 'win32';
const P_FOLDER = 'panel-brain-p';
const Q_FOLDER = 'panel-brain-q';
const P_QUESTION = 'Remember this chat in P';
const Q_QUESTION = 'Start a chat in Q';
const HOME_QUESTION = 'Keep this chat on Home';
const ANSWER = 'chat-answered';
const ANSWER_PAGE = 'the start page';
const ANSWER_REPORT = 'the migration report';
const REPLY_FROM_Q = 'a reply typed on P and sent on Q';
const REPLY_AFTER_RELAUNCH = 'a reply to Q after the relaunch';
const unregisteredSeeds = new Set<{ root: string; home: string }>();

function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-agent-panel-brains-')));
  const home = join(root, 'home');
  const brainP = join(root, P_FOLDER);
  const brainQ = join(root, Q_FOLDER);
  const backup = join(root, 'OK backup');
  for (const folder of [home, brainP, brainQ, backup]) mkdirSync(folder);
  writeFileSync(join(brainP, 'start.md'), '# Brain P\n');
  writeFileSync(join(brainQ, 'start.md'), '# Brain Q\n');
  const report = join(backup, 'migration-report.md');
  writeFileSync(report, '# Migration report\n\nEvery page moved.\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  const receipts = seedAttachmentAgent(
    agentDefinitionsDir,
    join(root, 'outside'),
    `${ANSWER} [${ANSWER_PAGE}](start.md) [${ANSWER_REPORT}](<${report}>)`,
  );
  seedMcpConsentComplete(home);
  return {
    root,
    home,
    brainP,
    brainQ,
    receipts,
    agentsFile: join(agentDefinitionsDir, 'acp-agents.json'),
  };
}

function chat(page: Page, question: string) {
  return page.getByRole('tabpanel').filter({ hasText: question });
}

function answers(page: Page, question: string) {
  return chat(page, question).getByRole('region', { name: 'Agent transcript' }).getByText(ANSWER);
}

function chatTab(page: Page, question: string) {
  return page.getByRole('tab', { name: new RegExp(`^${question}\\b`) });
}

interface PanelReading {
  readonly side: 'left' | 'right' | null;
  readonly width: number;
  readonly sidebarWidth: number;
  readonly tabs: readonly (readonly [string, string | null])[];
}

function readPanel(page: Page): Promise<PanelReading | null> {
  return page.evaluate(
    (questions) => {
      const reachable = (element: Element) =>
        element.checkVisibility({ visibilityProperty: true }) &&
        element.closest('[inert],[aria-hidden="true"]') === null;
      const moving = document
        .getAnimations()
        .some(
          (animation) =>
            animation.playState === 'running' &&
            animation.timeline === document.timeline &&
            animation.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY,
        );
      if (moving) return null;
      const mounts = Array.from(document.querySelectorAll('[data-agents-panel-mount]'));
      const box = mounts
        .find(reachable)
        ?.closest('[data-slot="pane-card"]')
        ?.getBoundingClientRect();
      const sidebar = document.querySelector('[data-slot="shell-sidebar-slot"]');
      return {
        side:
          box === undefined || box.width === 0
            ? null
            : box.left + box.width / 2 < window.innerWidth / 2
              ? ('left' as const)
              : ('right' as const),
        width: Math.round(box?.width ?? 0),
        sidebarWidth: Math.round(sidebar?.getBoundingClientRect().width ?? 0),
        tabs: mounts
          .flatMap((mount) => Array.from(mount.querySelectorAll('[role="tab"]')))
          .filter(reachable)
          .map((tab) => {
            const text = tab.textContent?.trim() ?? '';
            return [
              questions.find((question) => text.startsWith(question)) ?? text,
              tab.querySelector('[data-tab-brain]')?.textContent?.trim() ?? null,
            ] as const;
          }),
      };
    },
    [P_QUESTION, Q_QUESTION, HOME_QUESTION],
  );
}

async function panelShowing(page: Page, tabs: PanelReading['tabs']): Promise<PanelReading> {
  let reading: PanelReading | null = null;
  await expect
    .poll(
      async () => {
        reading = await readPanel(page);
        return { shown: reading?.side != null, tabs: reading?.tabs };
      },
      { timeout: 30_000 },
    )
    .toEqual({ shown: true, tabs });
  if (reading === null) throw new Error('The agent panel gave no reading');
  return reading;
}

async function askAi(page: Page, question: string): Promise<void> {
  await page.keyboard.press('ControlOrMeta+Shift+L');
  await page.getByTestId('ask-ai-agent-trigger').click();
  await page.getByTestId(`ask-ai-agent-option-thread-custom:${ATTACHMENT_AGENT_ID}`).click();
  await page.getByRole('textbox', { name: 'Ask AI', exact: true }).fill(question);
  await page.getByTestId('ask-ai-send').click();
}

async function moveAgentsToLeftEdge(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette
    .getByRole('combobox', { name: 'Search files, folders, or commands' })
    .fill('Move Agents to the left edge');
  await palette.getByTestId('command-palette-move-agents-left').click();
  await expect(palette).toBeHidden({ timeout: 10_000 });
}

function brainMainKnowsIsShown(page: Page) {
  return page.evaluate(async () => (await window.okDesktop?.agents?.endpoint())?.brainId);
}

async function goHome(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await expect(page.getByTestId('home-composer')).toBeVisible({ timeout: 60_000 });
}

async function switchToOpenBrainByOpenFolder(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const bridge = window.okDesktop;
    if (bridge === undefined) throw new Error('This page has no desktop menu bridge');
    await bridge.menu.dispatch({ kind: 'command', command: 'open-folder-dialog' });
  });
  const dialog = page.getByRole('dialog', { name: 'Open a folder' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Browse' }).click();
}

test.describe('Chats of two brains and Home in one window', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test("chats of P, Q and Home stay the window's tabs through a switch and a reload, and Q's opens from history after a relaunch that shows P", async ({
    captureStderrFor,
  }) => {
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const launchOptions = (...folders: readonly [string, ...string[]]) =>
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
        env: {
          OK_TEST_ACP_AGENTS_FILE: seeded.agentsFile,
          ...(FULL_PATH_CHAT_LINKS ? { TMPDIR: seeded.root } : {}),
          ...pickedFoldersEnv(...folders),
        },
        timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
      });
    const app = await launchDesktopInHome(
      seeded.home,
      launchOptions(seeded.brainQ, seeded.brainP, seeded.brainQ),
    );
    captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
    unregisteredSeeds.delete(seeded);
    const page = await waitForWindowByMode(app, 'main');
    await test.step('a chat asked for on Home before any brain was opened is answered', async () => {
      const composer = page.getByTestId('home-composer');
      await expect(composer).toBeVisible({ timeout: 60_000 });
      await registerAttachmentAgent(page);
      await composer.getByRole('textbox').fill(HOME_QUESTION);
      await composer.getByRole('textbox').press('Enter');
      await expect(answers(page, HOME_QUESTION)).toBeVisible({ timeout: 30_000 });
    });
    const brainQ = await openBrainOfFolder(page, seeded.brainQ);
    const brainP = await openFolderInWindow(page, seeded.brainP, storedDocumentPath('start.md'));
    await registerAttachmentAgent(page);

    const everyTab = [
      [HOME_QUESTION, 'Home'],
      [P_QUESTION, P_FOLDER],
      [Q_QUESTION, Q_FOLDER],
    ] as const;

    await test.step("P's chat is still the window's tab on Q, with the reply typed on P", async () => {
      await askAi(page, P_QUESTION);
      await expect(answers(page, P_QUESTION)).toBeVisible({ timeout: 120_000 });
      const composer = chat(page, P_QUESTION).getByRole('textbox', { name: /^Message / });
      await composer.click();
      await page.keyboard.type(REPLY_FROM_Q);
      await expect(composer).toHaveText(REPLY_FROM_Q);

      await switchToOpenBrainByOpenFolder(page);
      await expect
        .poll(() => localBrainShownAt(page.url()), { timeout: 30_000 })
        .toBe(brainQ.brainId);
      await panelShowing(page, everyTab.slice(0, 2));
      await expect(composer).toHaveText(REPLY_FROM_Q);
    });

    await test.step("a reply sent from P's tab on Q is answered in P's chat", async () => {
      const composer = chat(page, P_QUESTION).getByRole('textbox', { name: /^Message / });
      await composer.click();
      await page.keyboard.press('Enter');
      await expect(composer).toHaveText('');
      await expect(answers(page, P_QUESTION)).toHaveCount(2, { timeout: 60_000 });
      await expect(chat(page, P_QUESTION).getByText(REPLY_FROM_Q)).toBeVisible();
      expect(localBrainShownAt(page.url()), 'the window still shows Q').toBe(brainQ.brainId);
    });

    const beside =
      await test.step('new chats on Q and on Home sit beside it, each named for its brain', async () => {
        const onQ = page.getByTestId('create-prompt-card');
        await onQ.getByRole('textbox').fill(Q_QUESTION);
        await onQ.getByTestId('create-with-agent').click();
        await expect(answers(page, Q_QUESTION)).toBeVisible({ timeout: 120_000 });
        await panelShowing(page, everyTab);

        await goHome(page);
        return panelShowing(page, everyTab);
      });

    const moved =
      await test.step('moved to the left on P, the panel is on the left on Home, and the sidebar keeps its width', async () => {
        expect(beside.side).toBe('right');
        expect(await openBrainFromHome(page, { justLeft: Q_FOLDER, next: P_FOLDER })).toBe(
          brainP.brainId,
        );
        await moveAgentsToLeftEdge(page);
        await expect
          .poll(async () => (await readPanel(page))?.side, { timeout: 30_000 })
          .toBe('left');
        await goHome(page);
        const onHome = await panelShowing(page, everyTab);
        expect(onHome.side).toBe('left');
        expect(onHome.sidebarWidth, "Home's sidebar is docked").toBeGreaterThan(0);
        expect(onHome.sidebarWidth).toBe(beside.sidebarWidth);
        return onHome;
      });

    await test.step("a reload on Home brings back every tab, Home's chat and the panel's side and width", async () => {
      await chatTab(page, HOME_QUESTION).click();
      await page.reload({ timeout: 30_000 });
      await expect(page.getByTestId('home-composer')).toBeVisible({ timeout: 60_000 });
      const reloaded = await panelShowing(page, everyTab);
      expect(reloaded.side).toBe('left');
      expect(Math.abs(reloaded.width - moved.width)).toBeLessThanOrEqual(1);
      expect(reloaded.sidebarWidth).toBe(moved.sidebarWidth);
      await expect(answers(page, HOME_QUESTION)).toBeVisible({ timeout: 30_000 });
    });

    if (FULL_PATH_CHAT_LINKS)
      await test.step("a link in Home's chat to a Markdown file outside every brain opens it in its own window", async () => {
        await chat(page, HOME_QUESTION).getByRole('link', { name: ANSWER_REPORT }).click();
        const report = await waitForWindowByMode(app, 'lone-file', { capMs: 45_000 });
        await expect(report.getByRole('heading', { name: 'Migration report' })).toBeVisible({
          timeout: 45_000,
        });
        await report.close();
      });

    await test.step("a page link in P's restored chat opens P, which the reloaded window had not shown", async () => {
      await chatTab(page, P_QUESTION).click();
      await chat(page, P_QUESTION).getByRole('link', { name: ANSWER_PAGE }).first().click();
      await expect
        .poll(() => localBrainShownAt(page.url()), { timeout: 30_000 })
        .toBe(brainP.brainId);
      await expect.poll(() => new URL(page.url()).hash, { timeout: 30_000 }).toBe('#/start.md');
      await expect
        .poll(() => brainMainKnowsIsShown(page), {
          message: 'main knows the window shows P, which is what it saves when the app quits',
        })
        .toBe(brainP.brainId);
    });

    await closeAppForRelaunch(app);
    const relaunched = await launchDesktopInHome(seeded.home, launchOptions(seeded.brainP));
    captureStderrFor(relaunched, { home: seeded.home });
    const again = await waitForWindowByMode(relaunched, 'main');

    await test.step('after a relaunch on P, the chat of Q, not opened since, opens from history and is answered, and the window stays on P', async () => {
      expect(await waitForLocalBrainRoute(again)).toBe(brainP.brainId);
      await expect(chatTab(again, P_QUESTION)).toBeVisible({ timeout: 30_000 });
      await expect(chatTab(again, Q_QUESTION)).toHaveCount(0);
      const promptsBefore = attachmentReceipts(seeded.receipts).length;
      await again.getByRole('button', { name: 'Chat history', exact: true }).click();
      const history = again.getByTestId('agent-thread-history-panel');
      await expect(history.getByRole('heading', { name: new RegExp(`^${Q_FOLDER}`) })).toBeVisible({
        timeout: 30_000,
      });
      await history.getByRole('button', { name: new RegExp(`^${Q_QUESTION}`) }).click();
      await expect(chatTab(again, Q_QUESTION)).toHaveAttribute('aria-selected', 'true', {
        timeout: 30_000,
      });
      await expect(answers(again, Q_QUESTION)).toHaveCount(1, { timeout: 30_000 });
      expect(
        attachmentReceipts(seeded.receipts),
        "listing and opening Q's chat reached no agent",
      ).toHaveLength(promptsBefore);

      const composer = chat(again, Q_QUESTION).getByRole('textbox', { name: /^Message / });
      await composer.click();
      await again.keyboard.type(REPLY_AFTER_RELAUNCH);
      await again.keyboard.press('Enter');
      await expect(answers(again, Q_QUESTION)).toHaveCount(2, { timeout: 120_000 });
      const prompt = JSON.stringify(
        attachmentReceipts(seeded.receipts).findLast(({ method }) => method === 'session/prompt'),
      );
      expect(prompt).toContain(REPLY_AFTER_RELAUNCH);
      expect(prompt, "nothing of P's page went with it").not.toContain(P_FOLDER);
      expect(localBrainShownAt(again.url())).toBe(brainP.brainId);
    });
  });
});
