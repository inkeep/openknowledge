import { randomUUID } from 'node:crypto';
import type { ThreadServerFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import {
  dockUnit,
  expect,
  headerPaneButton,
  NAMED_THREAD_SOCKET_URL,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { hideRegistryAgents } from './agent-thread-launch.test-helper';
import { withHiddenChatAgent } from './hidden-chat-transport.test-helper';

function watchServerChats(page: Page) {
  const created: string[] = [];
  let open: string[] | null = null;
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    open = null;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'created') created.push(frame.info.threadId);
      if (frame.op === 'threads')
        open = frame.threads.flatMap((chat) => (chat.archived === true ? [] : [chat.threadId]));
    });
  });
  return { created, open: () => open };
}

test('Agents opens on one real chat that keeps its draft and finishes its reply while hidden, and a reload brings back the panel as it was left, open or closed', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `agents-panel-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Agents panel\n' }]);
  await withHiddenChatAgent(workerServer, async (agent) => {
    await agent.closeThread(agent.threadId);
    agent.trackBrowserLaunches(page);
    const server = watchServerChats(page);
    await hideRegistryAgents(page);
    await page.addInitScript((id) => {
      localStorage.setItem(
        'ok-acp-registered-agents-v1',
        JSON.stringify({
          agents: [{ source: 'custom', id, name: 'Hidden activity fixture' }],
          defaultKey: `custom:${id}`,
        }),
      );
    }, agent.agentId);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    const button = headerPaneButton(page, 'agents');
    const panel = dockUnit(page, 'agents');
    const chats = panel.getByRole('tab');
    const composer = panel.getByRole('textbox', { name: 'Message Hidden activity fixture' });
    await expect.poll(server.open).toEqual([]);
    await expect(button).toHaveAttribute('aria-pressed', 'false');
    await button.click();
    await expect(panel).toBeVisible();
    await composer.click();
    await page.keyboard.insertText('Start the response');

    await button.click();
    await expect(panel).toBeHidden();
    await expect(button).toBeFocused();
    await button.click();
    await expect(chats).toHaveCount(1);
    await expect(panel.getByTestId('agent-thread-send')).toBeEnabled();
    expect(server.created).toHaveLength(1);
    await expect(composer).toHaveText('Start the response');

    await composer.click();
    await page.keyboard.press('Enter');
    await expect(panel.getByText('Streaming', { exact: true })).toBeVisible();
    await button.click();
    await expect(panel).toBeHidden();
    agent.release();
    agent.finish();
    const chat = panel.locator(`[data-tab-id="${server.created[0]}"]`);
    await expect(chat).toContainText('new activity');
    await button.click();
    const reply = panel.getByText('Streaming and completed while hidden');
    await expect(reply).toBeVisible();
    await expect(chat).not.toContainText('new activity');

    await page.reload();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(reply).toBeVisible();
    await expect(chats).toHaveCount(1);
    expect(server.open()).toEqual(server.created);

    await button.click();
    await expect(panel).toBeHidden();
    await page.reload();
    await expect.poll(server.open).toEqual(server.created);
    await expect(chat).toBeAttached();
    await expect(panel).toBeHidden();
    await expect(button).toHaveAttribute('aria-pressed', 'false');

    await button.click();
    await expect(reply).toBeVisible();
    expect(server.created).toHaveLength(1);
  });
});
