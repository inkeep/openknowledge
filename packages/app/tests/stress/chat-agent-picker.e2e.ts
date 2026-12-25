import { randomUUID } from 'node:crypto';
import type { ThreadInfo, ThreadServerFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  acpCatalogBody,
  test as base,
  expect,
  setHeaderPane,
  type WorkerServer,
  waitForActiveProviderSynced,
} from './_helpers';
import { startHiddenChatAgent } from './hidden-chat-transport.test-helper';

type ChatAgent = Awaited<ReturnType<typeof startHiddenChatAgent>>;

const FIRST = 'Agent One';
const SECOND = 'Agent Two';
const DRAFT = 'Keep this draft';

async function hostChats(workerServer: WorkerServer): Promise<readonly ThreadInfo[]> {
  const socket = new WebSocket(`ws://127.0.0.1:${workerServer.port}/collab/thread`);
  try {
    return await new Promise((resolve, reject) => {
      socket.addEventListener('open', () => socket.send(JSON.stringify({ op: 'list' })));
      socket.addEventListener('error', () => reject(new Error('the agent host did not answer')));
      socket.addEventListener('close', () => reject(new Error('the agent host hung up')));
      socket.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data)) as ThreadServerFrame;
        if (frame.op === 'threads') resolve(frame.threads);
      });
    });
  } finally {
    socket.close();
  }
}

const test = base.extend<{ twoAgents: readonly [ChatAgent, ChatAgent] }>({
  twoAgents: async ({ page, workerServer }, provide) => {
    const started: ChatAgent[] = [];
    const failures: unknown[] = [];
    try {
      const first = await startHiddenChatAgent(workerServer, FIRST);
      started.push(first);
      const second = await startHiddenChatAgent(workerServer, SECOND);
      started.push(second);
      await second.closeThread(second.threadId);
      first.trackBrowserLaunches(page);
      second.trackBrowserLaunches(page);
      await provide([first, second]);
    } finally {
      for (const agent of started.reverse()) {
        await agent.close().catch((error: unknown) => failures.push(error));
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'agent picker cleanup failed');
  },
});

test('an unsent chat moves to another agent with its draft, which that agent then answers, and the first agent is let go', async ({
  page,
  api,
  workerServer,
  twoAgents: [first, second],
}) => {
  const agents = [
    { id: first.agentId, name: FIRST },
    { id: second.agentId, name: SECOND },
  ];
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({
      json: acpCatalogBody(
        agents.map((agent) => ({
          ...agent,
          version: 'custom',
          source: 'custom' as const,
          harness: undefined,
        })),
      ),
    }),
  );
  await page.addInitScript((registered) => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({
        agents: registered.map((agent) => ({ source: 'custom', ...agent })),
        defaultKey: `custom:${registered[0]?.id}`,
      }),
    );
  }, agents);
  const documentPath = `agent-picker-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Agent picker\n' }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await setHeaderPane(page, 'agents', true);
  const surface = page.locator('[data-slot="pane-card"][data-pane="agents"]');
  await surface.locator(`[role="tab"][data-tab-id="${first.threadId}"]`).click();
  await surface.getByRole('textbox', { name: `Message ${FIRST}` }).fill(DRAFT);

  await surface.getByTestId('agent-thread-settings').click();
  await page.getByTestId('agent-thread-agent-picker').click();
  await page
    .getByTestId('agent-thread-agent-menu')
    .getByRole('menuitemradio', { name: SECOND })
    .click();

  await expect(surface.getByRole('textbox', { name: `Message ${SECOND}` })).toHaveText(DRAFT);
  await expect(surface.getByRole('tab')).toHaveCount(1);
  await expect
    .poll(async () => {
      const live = (await hostChats(workerServer)).filter((thread) => thread.archived !== true);
      return {
        first: live.filter((thread) => thread.agent.id === first.agentId).length,
        second: live.filter((thread) => thread.agent.id === second.agentId).length,
      };
    })
    .toEqual({ first: 0, second: 1 });

  await surface.getByTestId('agent-thread-send').click();
  await expect(
    surface.getByTestId('agent-thread-user-message').filter({ hasText: DRAFT }),
  ).toBeVisible();
  await expect(surface.getByText('Streaming', { exact: true })).toBeVisible();
  second.release();
  second.finish();
});
