import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { brainThreadServer } from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { forgetAgentOffersForTests } from '@/lib/acp/agent-offers';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { openBrainWindow } from './brain-window.test-helper';
import { paneButton, paneUnit, runPaneCommand } from './pane-window.test-helper';

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
const NARROW = { width: 767, height: 800 };

const documentText = (path: string) => `The page called ${path}.`;
const editorCard = () => page.elementLocator(paneUnit('editor'));
const agentsCard = () => page.elementLocator(paneUnit('agents'));
const onlyChatTab = () => agentsCard().getByRole('tab', { includeHidden: true });

function chat(threadId: string, title: string): ThreadInfo {
  return {
    threadId,
    agent: CLAUDE,
    title,
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    archived: false,
  };
}

function threadServerHoldingCreates(threads: readonly ThreadInfo[]) {
  const server = brainThreadServer({
    threads,
    maxThreads: 8,
    attachmentCapabilities: {
      pathOnly: true,
      maxFrameBytes: 1024 * 1024,
      submissionScope: 'this-host',
      repeatRefusedAfterDelete: true,
    },
    createThread: () => chat('seeded', 'Seeded chat'),
  });
  const creates: (() => void)[] = [];
  let arrival = Promise.withResolvers<void>();
  const open = new Set<{ drop: () => void }>();
  class HoldingSocket extends server.WebSocket {
    constructor(url: string | URL) {
      super(url);
      open.add(this);
    }

    override send(data: string): void {
      if ((JSON.parse(data) as { op: string }).op !== 'create') {
        super.send(data);
        return;
      }
      creates.push(() => super.send(data));
      arrival.resolve();
      arrival = Promise.withResolvers<void>();
    }

    drop(): void {
      open.delete(this);
      this.close();
      this.onclose?.(new CloseEvent('close', { code: 1006 }));
    }
  }
  return {
    server: { ...server, WebSocket: HoldingSocket },
    async heldCreate(position: number) {
      while (creates[position] === undefined) await arrival.promise;
      return { answer: creates[position] };
    },
    createsSent: () => creates.length,
    dropConnections: () => {
      for (const socket of open) socket.drop();
    },
  };
}

async function openWithAgent(threads: readonly ThreadInfo[]) {
  localStorage.clear();
  forgetAgentOffersForTests();
  reloadRegisteredAgentsFromStorage();
  registerAgent(CLAUDE);
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
  const stand = threadServerHoldingCreates(threads);
  await openBrainWindow({
    viewport: { width: 1440, height: 800 },
    documents: ['note.md', 'plan.md'],
    documentText,
    threadServer: stand.server,
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
  await expect.element(page.getByText(documentText('note.md'), { exact: true })).toBeVisible();
  await page.viewport(NARROW.width, NARROW.height);
  return stand;
}

async function goToPlan() {
  window.location.hash = '#/plan.md';
  const plan = page.getByText(documentText('plan.md'), { exact: true });
  await expect.element(plan).toBeVisible();
  await expect.element(agentsCard()).not.toBeVisible();
  return plan;
}

test('a first chat that starts after the person went to a page stays behind it, and their typing goes on', async () => {
  const { heldCreate } = await openWithAgent([]);
  await paneButton('Agents').click();
  const seed = await heldCreate(0);

  const plan = await goToPlan();
  await plan.click();
  await userEvent.keyboard('{End} Typed before');
  seed.answer();
  await expect.element(onlyChatTab()).toHaveAttribute('data-tab-id', 'seeded');
  await userEvent.keyboard(' and after.');
  await expect
    .element(page.getByText(`${documentText('plan.md')} Typed before and after.`, { exact: true }))
    .toBeVisible();
  await expect.element(agentsCard()).not.toBeVisible();
});

test("a chat started elsewhere comes to the front even when this window's own first chat waits for its lost connection", async () => {
  const { server, heldCreate, dropConnections } = await openWithAgent([]);
  await paneButton('Agents').click();
  await heldCreate(0);

  await goToPlan();
  server.startedElsewhere(chat('elsewhere', 'Started elsewhere'));
  dropConnections();
  await expect.element(agentsCard()).toBeVisible();
  await expect
    .element(agentsCard().getByRole('tab', { selected: true }))
    .toHaveAttribute('data-tab-id', 'elsewhere');
  await heldCreate(1);
  await expect.element(editorCard()).not.toBeVisible();
});

test('an unsent message and its chat survive every way of leaving Agents in a narrow window', async () => {
  const { server, createsSent } = await openWithAgent([chat('weekly', 'Weekly notes')]);
  await paneButton('Agents').click();
  const message = agentsCard().getByRole('textbox', { name: 'Message Claude' });
  await message.click();
  await userEvent.keyboard('half-written reply');
  const composer = message.element();
  const expectSameChat = async () => {
    await expect.element(message).toBeVisible();
    await expect.element(message).toHaveTextContent('half-written reply');
    expect(message.element()).toBe(composer);
    await expect.element(editorCard()).not.toBeVisible();
  };

  await paneButton('Agents').click();
  await paneButton('Agents').click();
  await expectSameChat();
  server.emit('weekly', {
    kind: 'session_update',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'It is in [the note](#/note.md).' },
    },
    ts: 2,
  });

  for (const leave of [
    () => paneButton('Editor').click(),
    () => runPaneCommand('Hide Agents', 'toggle-agent-panel'),
    () => agentsCard().getByRole('link', { name: 'the note' }).click(),
  ]) {
    await leave();
    await expect.element(editorCard()).toBeVisible();
    await expect.element(agentsCard()).not.toBeVisible();
    await paneButton('Agents').click();
    await expectSameChat();
  }
  expect(createsSent()).toBe(0);
});
