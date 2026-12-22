import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { baseWithTail } from '../../src/lib/browser-storage/scoped-names';
import {
  type ApiHelpers,
  centerOf,
  expect,
  selectAllAndWaitForSelection,
  stubAgentCatalog,
  test,
  threadRosterDelivered,
} from './_helpers';
import { browserBrainStorageName } from './_helpers/tab-session-storage-key.ts';

const BOOT_TIMEOUT_MS = 30_000;
const RICH_EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const AGENTS_PANEL_MOUNT = '[data-agents-panel-mount]';

const SETUP_PAGE = `# Setup

| Step | Command | Notes |
| --- | --- | --- |
| Install | \`pnpm install\` | Needs Node 24 |
| Build | \`pnpm build\` | |
| Start | \`pnpm start\` | Opens port 5173 |
`;

const SELECTED_CELLS = ['Install', 'pnpm install', 'Build', 'pnpm build'];

function richEditor(page: Page): Locator {
  return page.locator(RICH_EDITOR).first();
}

function cell(page: Page, text: string): Locator {
  return richEditor(page).getByRole('cell', { name: text, exact: true });
}

function cellInRow(page: Page, rowText: string, column: number): Locator {
  return richEditor(page)
    .getByRole('row')
    .filter({ hasText: rowText })
    .getByRole('cell')
    .nth(column);
}

function selectedCells(page: Page): Locator {
  return richEditor(page).locator('.selectedCell');
}

function askAiButton(page: Page): Locator {
  return page.getByRole('button', { name: 'Ask AI', exact: true });
}

function footnoteButton(page: Page): Locator {
  return page.getByTestId('footnote-bubble-button');
}

function askAiField(page: Page): Locator {
  return page.getByTestId('ask-ai-box').getByRole('textbox', { name: 'Ask about this passage' });
}

async function dragAcrossCells(
  page: Page,
  first: Locator,
  ...rest: [Locator, ...Locator[]]
): Promise<void> {
  const start = await centerOf(first);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const target of rest) {
    const point = await centerOf(target);
    await page.mouse.move(point.x, point.y, { steps: 8 });
  }
  await page.mouse.up();
}

function chatDraftKey(baseURL: string, threadId: string): Promise<string> {
  return browserBrainStorageName(baseURL, baseWithTail('agent-chat-drafts-v1', [threadId]));
}

async function draftPassages(page: Page, draftKey: string): Promise<string[]> {
  return page.evaluate((key) => {
    const draft: { passages?: { data: string }[] } = JSON.parse(localStorage.getItem(key) ?? '{}');
    return (draft.passages ?? []).map((passage) => passage.data);
  }, draftKey);
}

async function seedSetupPage(api: ApiHelpers): Promise<string> {
  const documentPath = `setup-${randomUUID().slice(0, 8)}.md`;
  await api.seedDocs([{ name: documentPath, markdown: SETUP_PAGE }]);
  return documentPath;
}

async function openSetupPageBesideChat(
  page: Page,
  api: ApiHelpers,
): Promise<{ panel: Locator; threadId: string }> {
  const documentPath = await seedSetupPage(api);
  await page.setViewportSize({ width: 1600, height: 900 });
  await stubAgentCatalog(page);
  const roster = threadRosterDelivered(page);
  await page.goto(`/#/${documentPath}`);
  await page.waitForFunction(() => Boolean(window.__acpThreadHarness), null, {
    timeout: BOOT_TIMEOUT_MS,
  });
  await roster;
  await page.getByTestId('header-pane-button-agents').click();
  const panel = page.locator(AGENTS_PANEL_MOUNT);
  await expect(panel).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
  const threadId = await page.evaluate(() => {
    const harness = window.__acpThreadHarness;
    if (harness === undefined) throw new Error('ACP thread harness is not installed');
    return harness.openThread({
      agent: { id: 'claude-acp', name: 'Claude', source: 'registry' },
      title: 'Setup questions',
    });
  });
  await expect(panel.getByTestId('agent-thread-composer')).toBeVisible({
    timeout: BOOT_TIMEOUT_MS,
  });
  await expect(cell(page, 'Install')).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
  return { panel, threadId };
}

test.afterEach(async ({ page }) => {
  await page.evaluate(() => window.__acpThreadHarness?.reset());
});

test('Ask AI on cells dragged across a table opens the box on those cells and adds them to the chat draft, with Footnote off for cell selections', async ({
  page,
  api,
  workerServer,
}) => {
  const { panel, threadId } = await openSetupPageBesideChat(page, api);
  const draftKey = await chatDraftKey(workerServer.baseURL, threadId);

  await dragAcrossCells(page, cell(page, 'Install'), cell(page, 'pnpm build'));
  await expect(selectedCells(page)).toHaveText(SELECTED_CELLS);
  await expect(footnoteButton(page)).toBeDisabled();
  await askAiButton(page).click();

  await expect(askAiField(page)).toBeFocused();
  await expect(richEditor(page).locator('[data-ask-ai-passage]')).toHaveText(SELECTED_CELLS);
  await page.keyboard.type('What does each step do?');
  await page.keyboard.press('Alt+Enter');

  await expect(page.getByTestId('ask-ai-box')).toBeHidden();
  const passage = panel.getByTestId('agent-thread-pending-passage');
  await expect(passage).toContainText('Install | pnpm install Build | pnpm build');
  await expect(passage).toContainText('What does each step do?');
  await expect
    .poll(() => draftPassages(page, draftKey))
    .toEqual(['| Install | `pnpm install` |\n| - | - |\n| Build | `pnpm build` |']);

  await dragAcrossCells(page, cell(page, 'Start'), cell(page, 'pnpm start'), cell(page, 'Start'));
  await expect(selectedCells(page)).toHaveText(['Start']);
  await expect(footnoteButton(page)).toBeDisabled();
});

test('a cell drag that ends on an empty cell still offers Ask AI', async ({ page, api }) => {
  await openSetupPageBesideChat(page, api);

  await dragAcrossCells(page, cell(page, 'Install'), cellInRow(page, 'Build', 2));
  await expect(selectedCells(page)).toHaveCount(6);
  await expect(footnoteButton(page)).toBeDisabled();
  await expect(askAiButton(page)).toBeVisible();
  await askAiButton(page).click();

  await expect(askAiField(page)).toBeFocused();
});

test('Footnote is off for Select all, which selects whole blocks', async ({ page, api }) => {
  await page.goto(`/#/${await seedSetupPage(api)}`);
  await expect(cell(page, 'Install')).toBeVisible({ timeout: BOOT_TIMEOUT_MS });

  await selectAllAndWaitForSelection(page, RICH_EDITOR);
  await expect(askAiButton(page)).toBeVisible();

  await expect(footnoteButton(page)).toBeDisabled();
});
