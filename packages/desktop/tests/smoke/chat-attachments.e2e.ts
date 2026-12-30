import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { openFolderInWindow, waitForLocalBrainRoute } from './_helpers/brain-window';
import {
  ATTACHMENT_AGENT_ID,
  attachmentReceipts,
  dropPathFile,
  isChatContextGrant,
  pasteNativeFile,
  pasteScreenshot,
  preservingClipboard,
  registerAttachmentAgent,
  SCREENSHOT_BYTES,
  seedAttachmentAgent,
  sessionAttachmentDirectory,
  stagedCopyIn,
  stagedCopyOf,
} from './_helpers/chat-attachments.test-helper';
import { captureAppProcess, closeAppBounded, quitInItsOwnTask } from './_helpers/electron-cleanup';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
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
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-chat-attachments-')));
  const home = join(root, 'home');
  const brain = join(root, 'project');
  const fixtures = join(root, 'outside');
  mkdirSync(home);
  mkdirSync(brain);
  mkdirSync(fixtures);
  writeFileSync(join(brain, 'start.md'), '# Attachment smoke\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  const receiptPath = seedAttachmentAgent(agentDefinitionsDir, fixtures);
  const pdf = join(fixtures, 'outside-report.pdf');
  const png = join(fixtures, 'outside-image.png');
  const txt = join(fixtures, 'outside-notes.txt');
  const picked = join(fixtures, 'home-notes.txt');
  writeFileSync(pdf, '%PDF-1.4\nattachment smoke\n%%EOF\n');
  writeFileSync(png, SCREENSHOT_BYTES);
  writeFileSync(txt, 'Outside text attachment\n');
  writeFileSync(picked, 'Notes picked on Home\n');
  seedMcpConsentComplete(home);
  const agentsFile = join(agentDefinitionsDir, 'acp-agents.json');
  return { root, home, project: brain, receiptPath, agentsFile, pdf, png, txt, picked };
}

type Seed = ReturnType<typeof seed>;

async function launchApp(seed: Seed, capture: SmokeFixtures['captureStderrFor']) {
  const app = await launchDesktopInHome(
    seed.home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(seed.home)}`],
      env: { OK_TEST_ACP_AGENTS_FILE: seed.agentsFile, ...pickedFoldersEnv(seed.project) },
    }),
  );
  capture(app, { home: seed.home, cleanupDirs: [seed.root] });
  return { app, page: await waitForWindowByMode(app, 'main') };
}

async function expectDesktopAgentHost(page: Page) {
  const answer = await page.evaluate(() => window.okDesktop?.agents?.endpoint());
  expect(answer?.endpoint).toMatchObject({
    threadUrl: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/collab\/thread\?/),
    apiBase: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+/),
  });
  const catalog = await page.evaluate(() => window.okDesktop?.agents?.catalog());
  expect(catalog?.agents).toContainEqual(
    expect.objectContaining({ id: ATTACHMENT_AGENT_ID, source: 'custom' }),
  );
}

async function launch(seed: Seed, capture: SmokeFixtures['captureStderrFor']) {
  const { app, page } = await launchApp(seed, capture);
  const { brainId } = await openFolderInWindow(page, seed.project, storedDocumentPath('start.md'));
  await expectDesktopAgentHost(page);
  return { app, page, brainId };
}

async function relaunch(
  seed: Seed,
  capture: SmokeFixtures['captureStderrFor'],
  brainId: DeviceBrainId,
) {
  const { app, page } = await launchApp(seed, capture);
  expect(await waitForLocalBrainRoute(page)).toBe(brainId);
  return { app, page };
}

async function startChat(page: Page) {
  await registerAttachmentAgent(page);
  await page.keyboard.press('ControlOrMeta+Shift+L');
  await page.getByTestId('ask-ai-agent-trigger').click();
  await page.getByTestId(`ask-ai-agent-option-thread-custom:${ATTACHMENT_AGENT_ID}`).click();
  const composer = page.getByRole('textbox', { name: 'Ask AI', exact: true });
  await composer.fill('Attachment smoke');
  await page.getByTestId('ask-ai-send').click();
  await expect(page.getByTestId('agent-thread-composer')).toBeVisible();
  await expect(page.getByTestId('agent-thread-transcript')).toContainText('attachment-received');
}

async function focusAskAi(page: Page) {
  await registerAttachmentAgent(page);
  await page.keyboard.press('ControlOrMeta+Shift+L');
  const composer = page.getByRole('textbox', { name: 'Ask AI', exact: true });
  await composer.click();
  return composer;
}

function sessionsStarted(receiptPath: string) {
  return attachmentReceipts(receiptPath).filter((row) => row.method === 'session/new');
}

function prompts(receiptPath: string) {
  return attachmentReceipts(receiptPath).filter((row) => row.method === 'session/prompt');
}

function grantOfNewestSession(receiptPath: string): string {
  const grant = (sessionsStarted(receiptPath).at(-1)?.params.additionalDirectories ?? []).filter(
    (directory) => !isChatContextGrant(directory),
  );
  const [directory] = grant;
  if (grant.length !== 1 || directory === undefined)
    throw new Error(`The newest agent session has ${grant.length} attachment directories`);
  return directory;
}

function filesNamed(directory: string, name: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(
    (path) => basename(path) === name,
  );
}

async function pickFile(page: Page, addToPrompt: Locator, path: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await addToPrompt.press('Enter');
  await page.getByRole('menuitem', { name: 'Attach files', exact: true }).click();
  await (await chooser).setFiles(path);
}

async function send(scope: Page | Locator, receiptPath: string) {
  const before = prompts(receiptPath).length;
  const sendButton = scope.getByTestId('agent-thread-send');
  await expect(sendButton).toBeEnabled();
  await scope.getByTestId('agent-thread-composer').press('Enter');
  await expect.poll(() => prompts(receiptPath)).toHaveLength(before + 1);
  await expect(sendButton).not.toHaveAttribute('aria-busy', 'true');
  await expect(scope.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await expect(scope.getByTestId('agent-thread-composer')).toBeEmpty();
  return prompts(receiptPath).at(-1);
}

async function quit(app: ElectronApplication) {
  const held = captureAppProcess(app);
  void quitInItsOwnTask(app).catch(() => undefined);
  await closeAppBounded(held);
}

async function waitForRestoredChatPanel(page: Page) {
  const panel = page
    .getByRole('region', { name: 'Agent panel', exact: true })
    .getByRole('tabpanel', { name: /^Attachment smoke\b/ });
  await expect(
    panel,
    "the saved chat did not reopen in the Agent panel within the app's timeout for one agent host request",
  ).not.toHaveAttribute('inert', { timeout: PUBLIC_API_CLIENT_TIMEOUT_MS });
  await expect(panel).toBeVisible();
  return panel;
}

const DAY = 24 * 60 * 60 * 1000;
const AGENT_HOST_WAIT = { timeout: 30_000 };

function addExpiredFolderBeside(directory: string): string {
  const expired = join(dirname(directory), randomUUID());
  const record = JSON.parse(readFileSync(join(directory, '.record.json'), 'utf8'));
  mkdirSync(expired, { mode: 0o700 });
  writeFileSync(
    join(expired, '.record.json'),
    JSON.stringify({ ...record, threadId: randomUUID(), touchedAt: Date.now() - 31 * DAY }),
    { mode: 0o600 },
  );
  return expired;
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Desktop chat attachments', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('files dropped, pasted from a file manager and pasted as a screenshot reach the agent as copies, show again after a relaunch, and the reopened chat takes another', async ({
    captureStderrFor,
  }) => {
    const seeded = seed();
    const { app, page, brainId } = await launch(seeded, captureStderrFor);
    await startChat(page);
    const composer = page.getByTestId('agent-thread-composer');
    const directory = sessionAttachmentDirectory(seeded.receiptPath);
    expect(dirname(directory)).toBe(join(smokeUserHomeDir(seeded.home), 'uploads'));
    const removeButton = (scope: Page | Locator, name: string) =>
      scope.getByRole('button', { name: `Remove ${name}`, exact: true });

    await test.step('a dropped file is delivered as a copy', async () => {
      await dropPathFile(page, composer, seeded.pdf);
      await expect(removeButton(page, basename(seeded.pdf))).toBeVisible();
      const delivered = await send(page, seeded.receiptPath);
      stagedCopyOf(directory, delivered?.params.prompt, seeded.pdf);
    });

    await test.step('a click into an answer right after its Copy leaves the window running', async () => {
      const answers = page.getByTestId('agent-thread-agent-message');
      await expect(answers).toHaveCount(2);
      const answer = answers.last();
      await answer.hover();
      await preservingClipboard(app, async () => {
        await answer.getByRole('button', { name: 'Copy reply', exact: true }).click();
        await expect
          .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
          .toBe('attachment-received');
      });
      await answer.getByText('attachment-received').click();
      await expect(composer).toBeVisible();
    });

    const screenshot =
      await test.step('a pasted screenshot, which has no path, is saved and delivered as an image', async () => {
        const source = await pasteScreenshot(app, page, composer);
        expect(source.path).toBeNull();
        expect(source.bytes.length).toBeGreaterThan(0);
        await expect(removeButton(page, source.name)).toBeVisible();
        const delivered = await send(page, seeded.receiptPath);
        const copy = stagedCopyIn(directory, delivered?.params.prompt?.[0]?.text);
        expect(readFileSync(copy)).toEqual(Buffer.from(source.bytes));
        expect(delivered?.params.prompt?.some((block) => block.type === 'image')).toBe(true);
        return { name: source.name, bytes: source.bytes, copy };
      });

    await test.step('files copied in a file manager are delivered as copies', async () => {
      await preservingClipboard(app, async () => {
        for (const path of [seeded.pdf, seeded.png, seeded.txt]) {
          await pasteNativeFile(app, page, composer, path);
          await expect(removeButton(page, basename(path))).toBeVisible();
          await expect(composer).toBeEmpty();
          await expect(composer.locator('img')).toHaveCount(0);
          const delivered = await send(page, seeded.receiptPath);
          stagedCopyOf(directory, delivered?.params.prompt, path);
        }
      });
      await expect(page.getByTestId('agent-thread-transcript')).toContainText(basename(seeded.txt));
    });

    await quit(app);
    const expired = addExpiredFolderBeside(directory);
    const reopened = await relaunch(seeded, captureStderrFor, brainId);
    const savedPanel = await waitForRestoredChatPanel(reopened.page);

    await test.step('after a relaunch the chat shows its files, and only the expired folder is gone', async () => {
      const transcript = savedPanel.getByTestId('agent-thread-transcript');
      await expect(transcript).toContainText(basename(seeded.pdf));
      const thumbnail = transcript.getByRole('img', { name: screenshot.name, exact: true });
      await expect(thumbnail).toBeVisible();
      await expect
        .poll(() =>
          thumbnail.evaluate(
            (image) =>
              image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
          ),
        )
        .toBe(true);
      await expect.poll(() => existsSync(expired), AGENT_HOST_WAIT).toBe(false);
      expect(readFileSync(screenshot.copy)).toEqual(Buffer.from(screenshot.bytes));
    });

    await test.step('a screenshot pasted into the reopened chat lands in the folder its agent is granted again', async () => {
      rmSync(directory, { recursive: true });
      const receiptsBefore = attachmentReceipts(seeded.receiptPath).length;
      const later = await pasteScreenshot(
        reopened.app,
        reopened.page,
        savedPanel.getByTestId('agent-thread-composer'),
      );
      await expect(removeButton(savedPanel, later.name)).toBeVisible();
      const delivered = await send(savedPanel, seeded.receiptPath);
      const reestablished = attachmentReceipts(seeded.receiptPath)
        .slice(receiptsBefore)
        .findLast(({ method }) => method !== 'session/prompt');
      const reestablishedDirs = (reestablished?.params.additionalDirectories ?? []).filter(
        (dir) => !isChatContextGrant(dir),
      );
      expect(reestablishedDirs).toEqual([directory]);
      const copy = stagedCopyIn(directory, delivered?.params.prompt?.[0]?.text);
      expect(readFileSync(copy)).toEqual(Buffer.from(later.bytes));
    });
  });

  test('files put in a composer before its chat starts go with that chat alone: from Ask AI, not from one that closed, and from Home', async ({
    captureStderrFor,
  }) => {
    const seeded = seed();
    const { page, brainId } = await launch(seeded, captureStderrFor);
    const uploads = join(smokeUserHomeDir(seeded.home), 'uploads');
    const composer = await focusAskAi(page);
    await expect.poll(() => sessionsStarted(seeded.receiptPath), AGENT_HOST_WAIT).toHaveLength(1);
    const leftBehind = grantOfNewestSession(seeded.receiptPath);

    await test.step('a file dropped in Ask AI goes with its folder when Ask AI closes', async () => {
      await dropPathFile(page, composer, seeded.pdf);
      await expect(
        page.getByRole('button', { name: 'Remove outside-report.pdf', exact: true }),
      ).toBeVisible();
      await page.getByRole('main').getByTestId('editor-new-tab-button').click();
      await expect(composer).toHaveCount(0);
      await expect.poll(() => existsSync(leftBehind), AGENT_HOST_WAIT).toBe(false);
    });

    await test.step('a file dropped after Ask AI opens again reaches the agent that started early for it, alone', async () => {
      await page.evaluate(
        (hash) => {
          window.location.hash = hash;
        },
        documentLinkHash(storedDocumentPath('start.md')),
      );
      await composer.click();
      await expect.poll(() => sessionsStarted(seeded.receiptPath), AGENT_HOST_WAIT).toHaveLength(2);
      const directory = grantOfNewestSession(seeded.receiptPath);
      expect(directory).not.toBe(leftBehind);
      await dropPathFile(page, composer, seeded.txt);
      await expect(
        page.getByRole('button', { name: 'Remove outside-notes.txt', exact: true }),
      ).toBeVisible();
      await composer.pressSequentially('After the composer closed');
      await page.getByTestId('ask-ai-send').click();
      await expect(page.getByTestId('agent-thread-transcript')).toContainText(
        'attachment-received',
      );

      expect(sessionsStarted(seeded.receiptPath), 'Send used the early agent').toHaveLength(2);
      expect(prompts(seeded.receiptPath)).toHaveLength(1);
      stagedCopyOf(directory, prompts(seeded.receiptPath)[0]?.params.prompt, seeded.txt);
      expect(filesNamed(uploads, 'outside-report.pdf')).toEqual([]);
    });

    await test.step('a file picked on Home reaches the chat the chosen brain starts, and Home keeps no copy', async () => {
      await page.getByRole('link', { name: 'Home', exact: true }).click();
      const home = page.getByTestId('home-composer');
      await expect(home).toBeVisible({ timeout: 60_000 });
      await home.getByTestId('home-brain-picker').click();
      await page
        .getByRole('menuitemradio', { name: basename(seeded.project), exact: true })
        .click();
      await pickFile(page, home.getByTestId('create-add-to-prompt'), seeded.picked);
      await expect(
        home.getByRole('button', { name: `Remove ${basename(seeded.picked)}`, exact: true }),
      ).toBeVisible({ timeout: 20_000 });
      await home.getByRole('textbox').fill('Summarize the attached notes');
      await home.getByRole('textbox').press('Enter');
      expect(await waitForLocalBrainRoute(page)).toBe(brainId);

      await expect.poll(() => prompts(seeded.receiptPath), { timeout: 120_000 }).toHaveLength(2);
      stagedCopyOf(
        grantOfNewestSession(seeded.receiptPath),
        prompts(seeded.receiptPath)[1]?.params.prompt,
        seeded.picked,
      );
      await expect.poll(() => filesNamed(uploads, basename(seeded.picked))).toHaveLength(1);
    });
  });
});
