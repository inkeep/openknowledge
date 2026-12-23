import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { localBrainShownAt, openFolderInWindow } from './_helpers/brain-window';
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
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { closeAppForRelaunch } from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const P_FOLDER = 'Field notes';
const Q_FOLDER = 'Recipes';
const P_QUESTION = 'Summarize the field notes';
const Q_QUESTION = 'Plan the bread recipe';
const Q_OTHER_QUESTION = 'List the soups';
const Q_KEPT_QUESTION = 'Price the flour';
const Q_RENAMED = 'Soups for winter';
const REPLY = 'Make it a sourdough';
const ANSWER = 'chat-answered';
const unregisteredSeeds = new Set<{ root: string; home: string }>();

function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-chat-history-brains-')));
  const home = join(root, 'home');
  const brainP = join(root, P_FOLDER);
  const brainQ = join(root, Q_FOLDER);
  for (const folder of [home, brainP, brainQ]) mkdirSync(folder);
  writeFileSync(join(brainP, 'start.md'), '# Field notes\n\nThe page on screen.\n');
  writeFileSync(join(brainQ, 'start.md'), '# Recipes\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  const receipts = seedAttachmentAgent(agentDefinitionsDir, join(root, 'outside'), ANSWER);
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

async function startChat(page: Page, question: string): Promise<void> {
  await page.keyboard.press('ControlOrMeta+Shift+L');
  await page.getByTestId('ask-ai-agent-trigger').click();
  await page.getByTestId(`ask-ai-agent-option-thread-custom:${ATTACHMENT_AGENT_ID}`).click();
  await page.getByRole('textbox', { name: 'Ask AI', exact: true }).fill(question);
  await page.getByTestId('ask-ai-send').click();
  await expect(transcript(page, question).getByText(ANSWER)).toBeVisible({ timeout: 120_000 });
}

function chat(page: Page, question: string) {
  return page.getByRole('tabpanel').filter({ hasText: question });
}

function transcript(page: Page, question: string) {
  return chat(page, question).getByRole('region', { name: 'Agent transcript' });
}

function chatTab(page: Page, title: string) {
  return page.getByRole('tab', { name: new RegExp(`^${title}\\b`) });
}

function historyRow(page: Page, title: string) {
  return page
    .getByTestId('agent-thread-history-panel')
    .getByRole('button', { name: new RegExp(`^${title}`) });
}

async function openHistory(page: Page): Promise<void> {
  const panel = page.getByTestId('agent-thread-history-panel');
  if (await panel.isVisible()) return;
  await page.getByRole('button', { name: 'Chat history', exact: true }).click();
  await expect(panel).toBeVisible({ timeout: 15_000 });
}

async function capture(page: Page, name: string): Promise<void> {
  const shot = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path: shot });
  await test.info().attach(`${name}.png`, { path: shot, contentType: 'image/png' });
}

test.describe("Chat history across a workspace's brains", () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test("with P shown, a chat of Q, a brain not opened since the app started, is listed under Q, opens in the panel, takes a reply and comes back after a reload, Q's own saved tabs return on Q, and renaming and deleting Q's other chat starts no agent, while P's page stays on screen", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const launchOptions = (...folders: readonly [string, ...string[]]) =>
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
        env: { OK_TEST_ACP_AGENTS_FILE: seeded.agentsFile, ...pickedFoldersEnv(...folders) },
        timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
      });
    const first = await launchDesktopInHome(
      seeded.home,
      launchOptions(seeded.brainQ, seeded.brainP),
    );
    captureStderrFor(first, { home: seeded.home, cleanupDirs: [seeded.root] });
    unregisteredSeeds.delete(seeded);
    const before = await waitForWindowByMode(first, 'main');
    await openFolderInWindow(before, seeded.brainQ, storedDocumentPath('start.md'));
    await registerAttachmentAgent(before);
    await startChat(before, Q_QUESTION);
    await startChat(before, Q_OTHER_QUESTION);
    await startChat(before, Q_KEPT_QUESTION);
    await openFolderInWindow(before, seeded.brainP, storedDocumentPath('start.md'));
    await startChat(before, P_QUESTION);
    await closeAppForRelaunch(first);

    const app = await launchDesktopInHome(seeded.home, launchOptions(seeded.brainP, seeded.brainQ));
    captureStderrFor(app, { home: seeded.home });
    const page = await waitForWindowByMode(app, 'main');
    const brainP = await openFolderInWindow(page, seeded.brainP, storedDocumentPath('start.md'));
    const pageOfP = page.getByText('The page on screen.');
    await expect(pageOfP).toBeVisible({ timeout: 30_000 });
    const address = page.url();
    const visited: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) visited.push(frame.url());
    });
    const agents = page.getByRole('button', { name: /^Agents/ });
    if ((await agents.getAttribute('aria-pressed')) !== 'true') await agents.click();
    await expect(chatTab(page, P_QUESTION)).toBeVisible({ timeout: 30_000 });
    const receiptsBefore = attachmentReceipts(seeded.receipts).length;
    await openHistory(page);
    await expect(page.getByRole('heading', { name: new RegExp(`^${Q_FOLDER}`) })).toBeVisible({
      timeout: 30_000,
    });
    await expect(historyRow(page, Q_QUESTION)).toBeVisible();
    await expect(historyRow(page, P_QUESTION)).toBeVisible();
    await capture(page, '1-history-on-p');

    await page.getByRole('searchbox', { name: 'Search chat history' }).fill('soups');
    await expect(historyRow(page, Q_QUESTION)).toBeHidden();
    await historyRow(page, Q_OTHER_QUESTION).hover();
    await page.getByRole('button', { name: `Rename ${Q_OTHER_QUESTION}` }).click();
    await page.getByTestId('agent-thread-history-rename-input').fill(Q_RENAMED);
    await page.keyboard.press('Enter');
    await expect(historyRow(page, Q_RENAMED)).toBeVisible();
    await page.getByRole('searchbox', { name: 'Search chat history' }).fill('');
    await historyRow(page, Q_RENAMED).hover();
    await page.getByRole('button', { name: `Delete ${Q_RENAMED}` }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Delete chat?' });
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(confirm).toBeHidden({ timeout: 30_000 });
    await expect(historyRow(page, Q_RENAMED)).toBeHidden({ timeout: 15_000 });
    await expect(historyRow(page, Q_QUESTION)).toBeVisible();
    expect(
      attachmentReceipts(seeded.receipts),
      'listing, searching, renaming and deleting reached no agent',
    ).toHaveLength(receiptsBefore);

    await historyRow(page, Q_QUESTION).click();
    await expect(chatTab(page, Q_QUESTION)).toHaveAttribute('aria-selected', 'true', {
      timeout: 30_000,
    });
    await expect(transcript(page, Q_QUESTION).getByText(ANSWER)).toBeVisible({ timeout: 30_000 });
    await expect(pageOfP).toBeVisible();
    await capture(page, '2-q-chat-on-p');

    const composer = chat(page, Q_QUESTION).getByRole('textbox', { name: /^Message / });
    await composer.click();
    await page.keyboard.type(REPLY);
    await page.keyboard.press('Enter');
    await expect(transcript(page, Q_QUESTION).getByText(REPLY)).toBeVisible({ timeout: 60_000 });
    await expect(transcript(page, Q_QUESTION).getByText(ANSWER)).toHaveCount(2, {
      timeout: 120_000,
    });
    const prompt = attachmentReceipts(seeded.receipts).findLast(
      ({ method }) => method === 'session/prompt',
    );
    expect(JSON.stringify(prompt), "the reply reached Q's agent").toContain(REPLY);
    expect(JSON.stringify(prompt), "nothing of P's page went with it").not.toContain(P_FOLDER);
    await capture(page, '3-q-replied-on-p');

    expect(
      visited.filter((url) => url !== address),
      'the window never left the page of P',
    ).toEqual([]);
    expect(page.url()).toBe(address);
    expect(localBrainShownAt(page.url())).toBe(brainP.brainId);
    await expect(pageOfP).toBeVisible();

    await page.reload({ timeout: 30_000 });
    await expect(pageOfP).toBeVisible({ timeout: 30_000 });
    await expect(chatTab(page, Q_QUESTION), "Q's tab comes back after a reload").toBeVisible({
      timeout: 30_000,
    });
    await expect(transcript(page, Q_QUESTION).getByText(REPLY)).toBeVisible({ timeout: 30_000 });
    expect(localBrainShownAt(page.url())).toBe(brainP.brainId);
    await expect(chatTab(page, Q_KEPT_QUESTION), "Q's own saved tab waits for Q").toHaveCount(0);

    await openFolderInWindow(page, seeded.brainQ, storedDocumentPath('start.md'));
    await expect(chatTab(page, Q_KEPT_QUESTION), "Q's own saved tab returns on Q").toHaveCount(1, {
      timeout: 30_000,
    });
    await expect(chatTab(page, Q_QUESTION)).toHaveCount(1);
  });
});
