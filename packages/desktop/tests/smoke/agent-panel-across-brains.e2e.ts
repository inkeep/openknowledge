import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { localBrainShownAt, openBrainOfFolder, openFolderInWindow } from './_helpers/brain-window';
import {
  ATTACHMENT_AGENT_ID,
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
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const P_FOLDER = 'panel-brain-p';
const Q_FOLDER = 'panel-brain-q';
const QUESTION = 'Remember this chat in P';
const ANSWER = 'p-chat-answered';
const ANSWER_PAGE = 'the start page';
const LATER_PAGE = 'the later page';
const UNSENT = 'an unsent reply to P';
const Q_QUESTION = 'Start a chat in Q';
const TAG = 'prd15522Tag';
const HOME_PLACE = 'home:this-computer';
const unregisteredSeeds = new Set<{ root: string; home: string }>();

function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-agent-panel-brains-')));
  const home = join(root, 'home');
  const brainP = join(root, P_FOLDER);
  const brainQ = join(root, Q_FOLDER);
  for (const folder of [home, brainP, brainQ]) mkdirSync(folder);
  writeFileSync(join(brainP, 'start.md'), '# Brain P\n');
  writeFileSync(join(brainQ, 'start.md'), '# Brain Q\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  seedAttachmentAgent(
    agentDefinitionsDir,
    join(root, 'outside'),
    `${ANSWER} [${ANSWER_PAGE}](start.md) [${LATER_PAGE}](later.md)`,
  );
  seedMcpConsentComplete(home);
  return {
    root,
    home,
    brainP,
    brainQ,
    agentsFile: join(agentDefinitionsDir, 'acp-agents.json'),
  };
}

interface PanelReading {
  readonly shown: boolean;
  readonly left: number;
  readonly width: number;
  readonly side: 'left' | 'right' | null;
  readonly sidebarWidth: number;
  readonly settled: boolean;
  readonly windowPanelKept: boolean;
  readonly composerKept: boolean;
  readonly tabs: readonly string[];
  readonly tabBrains: readonly (string | null)[];
  readonly tabPlaces: readonly string[];
}

function readPanel(page: Page): Promise<PanelReading> {
  return page.evaluate((tag) => {
    const reachable = (element: Element) =>
      element.checkVisibility({ visibilityProperty: true }) &&
      element.closest('[inert],[aria-hidden="true"]') === null;
    const tabs = Array.from(
      document.querySelectorAll('[data-agents-panel-mount] [role="tab"]'),
    ).filter(reachable);
    const mount = Array.from(document.querySelectorAll('[data-agents-panel-mount]')).find(
      (candidate) =>
        reachable(candidate) &&
        Array.from(candidate.querySelectorAll('[data-testid="agent-panel-layout"]')).some(
          (layout) => reachable(layout) && layout.getBoundingClientRect().width > 0,
        ),
    );
    const box = mount?.closest('[data-slot="pane-card"]')?.getBoundingClientRect();
    const tagged = (selector: string, value: string) =>
      Array.from(document.querySelectorAll(selector)).some(
        (element) => reachable(element) && Reflect.get(element, tag) === value,
      );
    return {
      shown: box !== undefined && box.width > 0 && box.height > 0,
      left: Math.round(box?.left ?? -1),
      width: Math.round(box?.width ?? -1),
      side:
        box === undefined
          ? null
          : box.left + box.width / 2 < window.innerWidth / 2
            ? 'left'
            : 'right',
      sidebarWidth: Math.round(
        document.querySelector('[data-slot="shell-sidebar-slot"]')?.getBoundingClientRect().width ??
          -1,
      ),
      settled: document
        .getAnimations()
        .every(
          (animation) =>
            animation.playState !== 'running' ||
            animation.timeline !== document.timeline ||
            animation.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY,
        ),
      windowPanelKept: tagged('[data-window-agent-panel]', 'panel'),
      composerKept: tagged('[role="textbox"]', 'composer'),
      tabs: tabs.map((tab) => tab.textContent?.trim() ?? ''),
      tabBrains: tabs.map(
        (tab) => tab.querySelector('[data-tab-brain]')?.textContent?.trim() ?? null,
      ),
      tabPlaces: Array.from(
        new Set(
          tabs.map(
            (tab) =>
              tab.closest('[data-agent-panel-place]')?.getAttribute('data-agent-panel-place') ?? '',
          ),
        ),
      ),
    };
  }, TAG);
}

async function capture(page: Page, name: string, reading: PanelReading): Promise<void> {
  const shot = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path: shot });
  await test.info().attach(`${name}.png`, { path: shot, contentType: 'image/png' });
  const read = test.info().outputPath(`${name}.json`);
  writeFileSync(read, JSON.stringify({ url: page.url(), ...reading }, null, 2));
  await test.info().attach(`${name}.json`, { path: read, contentType: 'application/json' });
}

interface PanelPlacement {
  readonly side: PanelReading['side'];
  readonly width: number;
}

function samePlacement(reading: PanelPlacement, expected: PanelPlacement): boolean {
  return reading.side === expected.side && Math.abs(reading.width - expected.width) <= 1;
}

async function panelWithChatAt(
  page: Page,
  place: string,
  owner: string,
  placed?: PanelPlacement,
): Promise<PanelReading> {
  let matched: PanelReading | undefined;
  await expect
    .poll(
      async () => {
        const reading = await readPanel(page);
        const matches =
          reading.shown &&
          reading.settled &&
          reading.tabPlaces.includes(owner) &&
          (placed === undefined || samePlacement(reading, placed));
        if (matches) matched = reading;
        return matches;
      },
      {
        timeout: 30_000,
        message:
          placed === undefined
            ? `the agent panel is open on ${place}, showing a chat tab of ${owner}`
            : `the agent panel is open on ${place}, showing a chat tab of ${owner}, on the ${placed.side} side at width ${placed.width}`,
      },
    )
    .toBe(true);
  if (matched === undefined) throw new Error(`No settled agent panel reading on ${place}`);
  await capture(page, place, matched);
  return matched;
}

function chatsOfP(reading: PanelReading): readonly string[] {
  return reading.tabs.filter((tab) => tab.startsWith(QUESTION));
}

function brainLines(reading: PanelReading): readonly (readonly [string, string | null])[] {
  return reading.tabs.map((tab, index) => [
    tab.startsWith(QUESTION) ? 'P chat' : tab.startsWith(Q_QUESTION) ? 'Q chat' : tab,
    reading.tabBrains[index] ?? null,
  ]);
}

async function askAi(page: Page, question: string): Promise<void> {
  await page.keyboard.press('ControlOrMeta+Shift+L');
  await page.getByTestId('ask-ai-agent-trigger').click();
  await page.getByTestId(`ask-ai-agent-option-thread-custom:${ATTACHMENT_AGENT_ID}`).click();
  await page.getByRole('textbox', { name: 'Ask AI', exact: true }).fill(question);
  await page.getByTestId('ask-ai-send').click();
}

function brainTreeItem(page: Page, folder: string) {
  return page.getByRole('treeitem', { name: new RegExp(`^${folder}\\b`) });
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

test.describe('The agent panel across brains and Home', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test("the open agent panel keeps P's chat as a labelled tab through brain Q and Home, sends from it on Q into P's chat, keeps a side moved on P, keeps both brains' tabs through a reload on Home, and opens a page P's restored chat links in P", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const app = await launchDesktopInHome(
      seeded.home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
        env: {
          OK_TEST_ACP_AGENTS_FILE: seeded.agentsFile,
          ...pickedFoldersEnv(seeded.brainQ, seeded.brainP, seeded.brainQ),
        },
        timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
      }),
    );
    captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
    unregisteredSeeds.delete(seeded);
    const page = await waitForWindowByMode(app, 'main');
    const brainQ = await openBrainOfFolder(page, seeded.brainQ);
    const brainP = await openFolderInWindow(page, seeded.brainP, storedDocumentPath('start.md'));
    await registerAttachmentAgent(page);

    await askAi(page, QUESTION);
    const pChat = page.getByRole('tabpanel').filter({ hasText: QUESTION });
    await expect(pChat.getByText(ANSWER)).toBeVisible({ timeout: 120_000 });
    const composer = pChat.getByRole('textbox', { name: /^Message / });
    await composer.click();
    await page.keyboard.type(UNSENT);
    await expect(composer).toHaveText(UNSENT, { timeout: 10_000 });
    await composer.evaluate((element, tag) => Reflect.set(element, tag, 'composer'), TAG);
    await page.evaluate((tag) => {
      for (const panel of document.querySelectorAll('[data-window-agent-panel]'))
        Reflect.set(panel, tag, 'panel');
    }, TAG);
    const onP = await panelWithChatAt(page, '1-brain-p', `local/${brainP.brainId}`);
    expect(chatsOfP(onP), "P's chat is the tab the panel shows on P").toHaveLength(1);

    await switchToOpenBrainByOpenFolder(page);
    await expect
      .poll(() => localBrainShownAt(page.url()), { timeout: 30_000 })
      .toBe(brainQ.brainId);
    const onQ = await panelWithChatAt(page, '2-brain-q', `local/${brainQ.brainId}`);
    expect(onQ.windowPanelKept, 'Q shows the same agent panel element P showed').toBe(true);
    expect(Math.abs(onQ.width - onP.width), 'the panel keeps its width on Q').toBeLessThanOrEqual(
      1,
    );
    expect(
      brainLines(onQ),
      "P's chat stays as the one tab on Q, with no brain line while only P has chats",
    ).toEqual([['P chat', null]]);
    expect(onQ.composerKept, "P's composer on Q is the element it was on P").toBe(true);
    await expect(composer, "the unsent reply is in P's composer on Q").toHaveText(UNSENT, {
      timeout: 10_000,
    });

    writeFileSync(join(seeded.brainP, 'later.md'), '# Written after leaving P\n');
    await composer.click();
    await page.keyboard.press('Enter');
    await expect(composer, "the reply left P's composer when sent on Q").toHaveText('', {
      timeout: 10_000,
    });
    await expect(
      pChat.getByText(ANSWER),
      "P's chat answered the reply sent from its tab on Q",
    ).toHaveCount(2, { timeout: 60_000 });
    await expect(pChat.getByText(UNSENT), "the reply sent on Q is in P's chat").toBeVisible();
    await expect(
      pChat.getByRole('link', { name: LATER_PAGE }).first(),
      "P's chat on Q links a page added to P after the window left it",
    ).toBeVisible({ timeout: 30_000 });
    expect(localBrainShownAt(page.url()), 'the window still shows Q').toBe(brainQ.brainId);

    const qComposer = page.getByTestId('create-prompt-card');
    await expect(qComposer, "Q's empty state offers its composer").toBeVisible({ timeout: 30_000 });
    await expect(qComposer.getByTestId('create-with-agent')).toHaveText(/Attachment Echo/);
    await qComposer.getByRole('textbox').fill(Q_QUESTION);
    await qComposer.getByTestId('create-with-agent').click();
    const qChat = page.getByRole('tabpanel').filter({ hasText: Q_QUESTION });
    await expect(qChat.getByText(ANSWER), 'a new chat started on Q answers').toBeVisible({
      timeout: 120_000,
    });
    const withQChat = await panelWithChatAt(page, '2b-brain-q-new-chat', `local/${brainQ.brainId}`);
    expect(brainLines(withQChat), "Q's new chat is Q's, beside P's tab").toEqual([
      ['P chat', P_FOLDER],
      ['Q chat', Q_FOLDER],
    ]);

    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await expect(page.getByTestId('home-composer')).toBeVisible({ timeout: 30_000 });
    const onHome = await panelWithChatAt(page, '3-home', HOME_PLACE);
    expect(onHome.windowPanelKept, 'Home shows the same agent panel element P showed').toBe(true);
    expect(onHome.sidebarWidth, "Home's sidebar is docked").toBeGreaterThan(0);
    expect(
      Math.abs(onHome.width - onP.width),
      'the panel keeps its width on Home',
    ).toBeLessThanOrEqual(1);
    expect(
      brainLines(onHome),
      "P's and Q's chats stay as tabs on Home, named for their brain",
    ).toEqual([
      ['P chat', P_FOLDER],
      ['Q chat', Q_FOLDER],
    ]);

    await brainTreeItem(page, P_FOLDER).click();
    await expect
      .poll(() => localBrainShownAt(page.url()), { timeout: 30_000 })
      .toBe(brainP.brainId);
    await expect(
      page.getByRole('tab', { name: new RegExp(`^${QUESTION}\\b`) }),
      "P's chat tab is back on P",
    ).toBeVisible({ timeout: 30_000 });
    await page.getByRole('tab', { name: new RegExp(`^${QUESTION}\\b`) }).click();
    await expect(pChat.getByText(UNSENT), "the reply sent on Q is in P's chat on P").toBeVisible({
      timeout: 10_000,
    });
    const backOnP = await panelWithChatAt(page, '4-brain-p-again', `local/${brainP.brainId}`);
    expect(backOnP.windowPanelKept, 'P shows the agent panel element it showed before').toBe(true);
    expect(backOnP.composerKept, "P's composer is the element it was before").toBe(true);
    expect(
      Math.abs(backOnP.width - onP.width),
      'the panel keeps its width on P',
    ).toBeLessThanOrEqual(1);

    expect(backOnP.side, 'the panel starts on the right of the window on P').toBe('right');
    await moveAgentsToLeftEdge(page);
    await expect
      .poll(
        async () => {
          const reading = await readPanel(page);
          return reading.shown && reading.side === 'left';
        },
        { timeout: 30_000, message: 'the agent panel moves to the left edge of the window on P' },
      )
      .toBe(true);
    const moved = await panelWithChatAt(page, '5-brain-p-moved-left', `local/${brainP.brainId}`);

    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await expect(page.getByTestId('home-composer')).toBeVisible({ timeout: 30_000 });
    const movedOnHome = await panelWithChatAt(page, '6-home-moved', HOME_PLACE, moved);
    expect(brainLines(movedOnHome), "P's and Q's chats are still the tabs on Home").toEqual([
      ['P chat', P_FOLDER],
      ['Q chat', Q_FOLDER],
    ]);
    expect(
      movedOnHome.sidebarWidth,
      "Home's sidebar keeps the width it had with the panel on the right",
    ).toBe(onHome.sidebarWidth);

    await page.reload({ timeout: 30_000 });
    await expect(page.getByTestId('home-composer')).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => brainLines(await readPanel(page)), {
        timeout: 30_000,
        message: "both brains' tabs are back after the reload on Home",
      })
      .toEqual([
        ['P chat', P_FOLDER],
        ['Q chat', Q_FOLDER],
      ]);
    const reloaded = await panelWithChatAt(page, '7-home-reloaded', HOME_PLACE, moved);
    expect(
      reloaded.side,
      'the panel keeps the side it was moved to on P across a reload on Home',
    ).toBe('left');
    expect(
      Math.abs(reloaded.width - moved.width),
      'the panel keeps its width across a reload on Home',
    ).toBeLessThanOrEqual(1);
    expect(
      reloaded.sidebarWidth,
      "Home's sidebar keeps its width across a reload with the panel on the left",
    ).toBe(onHome.sidebarWidth);

    await page.getByRole('tab', { name: new RegExp(`^${QUESTION}\\b`) }).click();
    const pageLink = pChat.getByRole('link', { name: ANSWER_PAGE }).first();
    await expect(
      pageLink,
      "P's restored chat links P's page before the reloaded window has shown P",
    ).toBeVisible({ timeout: 30_000 });
    await pageLink.click();
    await expect
      .poll(() => localBrainShownAt(page.url()), { timeout: 30_000 })
      .toBe(brainP.brainId);
    await expect.poll(() => new URL(page.url()).hash, { timeout: 30_000 }).toBe('#/start.md');
  });
});
