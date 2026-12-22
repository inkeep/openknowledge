import { randomUUID } from 'node:crypto';
import type { ThreadServerFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import { expect, NAMED_THREAD_SOCKET_URL, test } from './_helpers';
import { hideRegistryAgents } from './agent-thread-launch.test-helper';
import {
  registerEarlyStartAgent,
  stopFixtureAgents,
  useOnlyAgent,
} from './early-start-agent.test-helper';

const BOOT_TIMEOUT_MS = 30_000;
const PASSAGE = 'The quick brown fox jumps over the lazy dog.';
const NOTE = 'What does this sentence show?';

function createdChats(page: Page): string[] {
  const created: string[] = [];
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') created.push(frame.info.threadId);
    });
  });
  return created;
}

async function storedDraftPassages(page: Page, threadId: string): Promise<string[]> {
  return page.evaluate((id) => {
    const key = Object.keys(localStorage).find(
      (name) => name.includes('agent-chat-drafts-v1') && name.endsWith(id),
    );
    const saved = key === undefined ? null : localStorage.getItem(key);
    const draft: { passages?: { data: string }[] } = JSON.parse(saved ?? '{}');
    return (draft.passages ?? []).map((passage) => passage.data);
  }, threadId);
}

test('Ask AI with no chat open adds the passage to the new chat draft once', async ({
  page,
  api,
  workerServer,
}) => {
  const agent = registerEarlyStartAgent(workerServer);
  const created = createdChats(page);
  try {
    await hideRegistryAgents(page);
    await useOnlyAgent(page, agent);
    const documentPath = `ask-ai-new-chat-${randomUUID().slice(0, 8)}.md`;
    await api.seedDocs([{ name: documentPath, markdown: `# Notes\n\n${PASSAGE}\n` }]);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}`);
    const paragraph = page
      .locator('.ProseMirror:not(.composer-prosemirror) p')
      .filter({ hasText: PASSAGE });
    await expect(paragraph).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
    await expect(page.getByTestId('header-pane-button-agents')).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    await paragraph.selectText();
    await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
    await expect(
      page.getByTestId('ask-ai-box').getByRole('textbox', { name: 'Ask about this passage' }),
    ).toBeFocused();
    await page.keyboard.type(NOTE);
    await page.keyboard.press('Alt+Enter');

    const passages = page
      .locator('[data-agents-panel-mount]')
      .getByTestId('agent-thread-pending-passage');
    await expect(passages.first()).toContainText(NOTE, { timeout: BOOT_TIMEOUT_MS });
    await expect(passages).toHaveCount(1);
    await expect.poll(() => created.length).toBe(1);
    await expect.poll(() => storedDraftPassages(page, created[0] ?? '')).toEqual([PASSAGE]);
  } finally {
    await stopFixtureAgents(page, [agent], created);
  }
});
