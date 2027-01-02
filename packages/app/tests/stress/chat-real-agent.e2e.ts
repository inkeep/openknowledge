import { randomUUID } from 'node:crypto';
import type { ThreadServerFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import { expect, NAMED_THREAD_SOCKET_URL, test, waitForActiveProviderSynced } from './_helpers';
import { hideRegistryAgents } from './agent-thread-launch.test-helper';
import {
  type EarlyStartAgent,
  registerEarlyStartAgent,
  useOnlyAgent,
} from './early-start-agent.test-helper';

const AGENT_WAIT = { timeout: 30_000 };

function createdChats(page: Page) {
  const created: Extract<ThreadServerFrame, { op: 'created' }>[] = [];
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') created.push(frame);
    });
  });
  return created;
}

async function closeFromAnotherWindow(port: number, threadId: string): Promise<void> {
  const otherWindow = new WebSocket(`ws://127.0.0.1:${port}/collab/thread`);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the chat was not saved in time')), 20_000);
      otherWindow.addEventListener('open', () => {
        otherWindow.send(JSON.stringify({ op: 'close', threadId }));
      });
      otherWindow.addEventListener('message', ({ data }) => {
        const frame = JSON.parse(String(data)) as ThreadServerFrame;
        if (
          frame.op === 'threads' &&
          frame.threads.some((info) => info.threadId === threadId && info.archived === true)
        ) {
          clearTimeout(timer);
          resolve();
        }
      });
      otherWindow.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('the close socket failed'));
      });
    });
  } finally {
    otherWindow.close();
  }
}

function eventNames(agent: EarlyStartAgent) {
  return agent.events().map(({ event }) => event);
}

test.beforeEach(async ({ page }) => {
  await hideRegistryAgents(page);
  await page.setViewportSize({ width: 1600, height: 900 });
});

test('focus on Ask AI starts the agent, and Send gives that same agent the first message once, on screen while it still starts', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-first-message-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# First message\n' }]);
  const agent = registerEarlyStartAgent(workerServer, { holdSessions: true });
  const created = createdChats(page);
  try {
    await useOnlyAgent(page, agent);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    expect(agent.events()).toEqual([]);

    await page.getByTestId('ask-ai-composer-card').getByRole('textbox', { name: 'Ask AI' }).click();
    await expect.poll(() => eventNames(agent), AGENT_WAIT).toEqual(['start']);
    const [early] = agent.events();
    expect(created).toEqual([]);

    await page.keyboard.type('Summarize this page');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => created, AGENT_WAIT)
      .toEqual([
        expect.objectContaining({
          earlyStart: 'claimed',
          info: expect.objectContaining({ threadId: early?.threadId }),
        }),
      ]);
    const messages = page.getByTestId('agent-thread-user-message');
    await expect(messages).toContainText(['Summarize this page'], AGENT_WAIT);
    expect(eventNames(agent)).toEqual(['start']);

    agent.releaseSessions();
    await expect(page.getByText('Answered', { exact: true })).toBeVisible(AGENT_WAIT);
    expect(eventNames(agent)).toEqual(['start', 'session', 'prompt']);
    expect(new Set(agent.events().map(({ pid }) => pid))).toEqual(new Set([early?.pid]));
    await expect(messages).toContainText(['Summarize this page']);
    await expect(page.getByTestId('agent-thread-unsent-first-message')).toHaveCount(0);
    await expect(page.locator(`[role="tab"][data-tab-id="${early?.threadId}"]`)).toHaveCount(1);
  } finally {
    try {
      await agent.closeChats(created.map((frame) => frame.info.threadId));
    } finally {
      agent.unregister();
    }
  }
});

test('a chat closed from another window comes back from Chat history with its messages, and goes on', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-reopen-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Reopen\n' }]);
  const agent = registerEarlyStartAgent(workerServer, { resumable: true });
  const created = createdChats(page);
  try {
    await useOnlyAgent(page, agent);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await page.getByTestId('header-pane-button-agents').click();
    await expect.poll(() => created.length, AGENT_WAIT).toBe(1);
    const threadId = created[0]?.info.threadId;
    if (threadId === undefined) throw new Error('the Agents pane opened no chat');

    const panel = page.locator('[data-agents-panel-mount]');
    const composer = panel.getByTestId('agent-thread-composer');
    const messages = panel.getByTestId('agent-thread-user-message');
    const answers = panel.getByText('Answered', { exact: true });
    await composer.fill('Start the chat');
    await expect(panel.getByTestId('agent-thread-send')).toBeEnabled(AGENT_WAIT);
    await composer.press('Enter');
    await expect(answers).toBeVisible(AGENT_WAIT);

    await closeFromAnotherWindow(workerServer.port, threadId);
    await expect(panel.getByRole('tab')).toHaveCount(0);
    await panel.getByRole('button', { name: 'Chat history' }).click();
    await page.getByTestId(`agent-thread-history-open-${threadId}`).click();
    await expect(messages).toContainText(['Start the chat']);
    await expect(answers).toBeVisible();

    await composer.fill('Continue the saved chat');
    await composer.press('Enter');
    await expect(answers).toHaveCount(2, AGENT_WAIT);
    await expect(messages).toContainText(['Start the chat', 'Continue the saved chat']);
    expect(eventNames(agent).filter((event) => event === 'prompt')).toHaveLength(2);
    expect(created).toHaveLength(1);
  } finally {
    try {
      await agent.closeChats(created.map((frame) => frame.info.threadId));
    } finally {
      agent.unregister();
    }
  }
});
