import {
  parseThreadClientFrame,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { assert, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import {
  type BrainThreadServer,
  brainThreadServer,
} from '@/cloud-web/desktop-window/brain-thread-server.test-helper';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { forgetAgentOffersForTests } from '@/lib/acp/agent-offers';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';
import { requestAgentThreadLaunch } from './handoff/thread-launch-events';
import { dispatchNoteWindowMainAction } from './NoteWindowMainActionReceiver';
import { openPaneDocument, paneButton } from './pane-window.test-helper';

const CLAUDE = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' } as const;
const CODEX = { source: 'registry', id: 'codex-acp', name: 'Codex' } as const;
const OPEN_CHAT_DRAFT = 'half-written reply';
const COMPOSER_PROMPT = 'Draft a launch checklist';

const openChat: ThreadInfo = {
  threadId: 'open-chat',
  agent: CLAUDE,
  title: 'Weekly notes',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: 1,
  archived: false,
};

const openChatTranscript: readonly ThreadEvent[] = [
  { kind: 'user_message', content: 'Summarize the weekly notes', ts: 2 },
  {
    kind: 'session_update',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'The notes cover three launches.' },
    },
    ts: 3,
  },
];

function chatStartedFromComposer(threadId: string): ThreadInfo {
  return {
    threadId,
    agent: CLAUDE,
    title: CLAUDE.name,
    status: 'spawning',
    createdAt: 4,
    lastActivityAt: 4,
    lastSeq: -1,
    archived: false,
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetAgentOffersForTests();
  reloadRegisteredAgentsFromStorage();
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

async function openBrainWithChatOpen(
  threads: readonly ThreadInfo[] = [openChat],
  prepare?: BrainWindowOptions['prepare'],
): Promise<BrainThreadServer> {
  registerAgent(CLAUDE);
  let created = 0;
  const server = brainThreadServer({
    threads,
    maxThreads: 8,
    transcripts: { [openChat.threadId]: openChatTranscript },
    createThread: () => {
      created += 1;
      return chatStartedFromComposer(`composer-chat-${created}`);
    },
  });
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md', 'plans/roadmap.md'],
    threadServer: server,
    prepare,
  });
  return server;
}

function agentPanel() {
  return page.getByRole('region', { name: 'Agent panel', exact: true });
}

function openChatPanel() {
  return page.getByRole('tabpanel', { name: /^Weekly notes\b/ });
}

async function leaveDraftInOpenChat(): Promise<void> {
  const agents = paneButton('Agents');
  if (agents.element().getAttribute('aria-pressed') !== 'true') await agents.click();
  await expect.element(openChatPanel().getByText('The notes cover three launches.')).toBeVisible();
  const chatComposer = openChatPanel().getByRole('textbox', { name: 'Message Claude' });
  await chatComposer.click();
  await userEvent.keyboard(OPEN_CHAT_DRAFT);
  await expect.element(chatComposer).toHaveTextContent(OPEN_CHAT_DRAFT);
}

function askComposer() {
  return page.getByTestId('ask-ai-composer-card');
}

async function sendFromAskComposer(): Promise<void> {
  const ask = askComposer().getByRole('textbox', { name: 'Ask AI' });
  await ask.click();
  await userEvent.keyboard(COMPOSER_PROMPT);
  await userEvent.keyboard('{Enter}');
  await expect.element(ask).toHaveTextContent('');
}

async function sendFromNewTabComposer(): Promise<void> {
  const card = page.getByTestId('create-prompt-card');
  await card.getByRole('textbox').click();
  await userEvent.keyboard(COMPOSER_PROMPT);
  await card.getByTestId('create-with-agent').click();
}

function createFrames(server: BrainThreadServer) {
  return server.received().filter((frame) => frame.op === 'create');
}

async function expectSelectedChat(threadId: string): Promise<void> {
  await expect
    .element(agentPanel().getByRole('tab', { selected: true }))
    .toHaveAttribute('data-tab-id', threadId);
}

async function expectOpenChatUnchanged(server: BrainThreadServer): Promise<void> {
  await agentPanel()
    .getByRole('tab', { name: /^Weekly notes\b/ })
    .click();
  const panel = openChatPanel();
  await expect.element(panel.getByText('Summarize the weekly notes')).toBeVisible();
  await expect.element(panel.getByText('The notes cover three launches.')).toBeVisible();
  await expect
    .element(panel.getByRole('textbox', { name: 'Message Claude' }))
    .toHaveTextContent(OPEN_CHAT_DRAFT);
  expect(panel.getByText(COMPOSER_PROMPT).elements()).toHaveLength(0);
  const sentToOpenChat = server
    .received()
    .filter((frame) => 'threadId' in frame && frame.threadId === openChat.threadId)
    .map((frame) => frame.op);
  expect(sentToOpenChat).toContain('subscribe');
  expect(sentToOpenChat.filter((op) => op !== 'subscribe' && op !== 'unsubscribe')).toEqual([]);
}

test('returning to a tab after drafting in Agents keeps the next words out of the page', async () => {
  await openBrainWithChatOpen();
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
  window.location.hash = '#/plans/roadmap.md';
  const tab = (name: string) => page.getByRole('button', { name, exact: true });
  await expect.element(tab('plans/roadmap.md')).toBeVisible();
  await tab('note.md').click();
  const text = page.getByRole('textbox', { name: 'Page content', exact: true });
  await text.click();
  await userEvent.keyboard('{End} Send');
  await expect.element(text).toMatchTextContent(/Send$/);
  await leaveDraftInOpenChat();

  await tab('plans/roadmap.md').click();
  await expect.element(text).not.toMatchTextContent(/Send/);
  await tab('note.md').click();
  await expect.element(text).toMatchTextContent(/Send$/);
  const port = text.element().closest('.editor-doc-scroll');
  assert(port);
  await expect.poll(() => port.contains(document.activeElement)).toBe(true);
  await userEvent.keyboard(' the price');
  expect(text.element()).toMatchTextContent(/Send$/);
  expect(document.activeElement).toBe(port);
});

test('a prompt sent from the new tab, page or folder composer opens a chat tab of its own and leaves the open chat as it was', async () => {
  const server = await openBrainWithChatOpen();
  await leaveDraftInOpenChat();
  const openFolder = async () => {
    await page.getByRole('treeitem', { name: 'plans', exact: true }).click();
    await expect.element(page.getByRole('heading', { level: 1, name: /^plans$/i })).toBeVisible();
  };
  const sends = [
    { composer: 'new tab', send: sendFromNewTabComposer },
    { composer: 'page', open: openPaneDocument, send: sendFromAskComposer },
    { composer: 'folder', open: openFolder, send: sendFromAskComposer },
  ];

  for (const [index, { composer, open, send }] of sends.entries()) {
    await open?.();
    await send();
    await expectSelectedChat(`composer-chat-${index + 1}`);
    const creates = createFrames(server);
    expect(creates, composer).toHaveLength(index + 1);
    expect(creates.at(-1), composer).toMatchObject({
      agent: { source: CLAUDE.source, id: CLAUDE.id },
      clickLead: { msToCreateCall: expect.any(Number), msToCreateFrame: expect.any(Number) },
    });
    expect(creates.at(-1)?.prompt, composer).toContain(COMPOSER_PROMPT);
    expect(agentPanel().getByRole('tab').elements(), composer).toHaveLength(index + 2);
  }
  await expectOpenChatUnchanged(server);
});

test.each([
  {
    scenario: 'reopening Agents',
    outcome: 'focuses its composer',
    closeOldChat: false,
    resumeEditing: false,
  },
  {
    scenario: 'reopening Agents',
    outcome: 'respects a return to Ask AI',
    closeOldChat: false,
    resumeEditing: true,
  },
  {
    scenario: 'closing the other chat and reopening Agents',
    outcome: 'focuses its composer',
    closeOldChat: true,
    resumeEditing: false,
  },
  {
    scenario: 'closing the other chat and reopening Agents',
    outcome: 'respects a return to Ask AI',
    closeOldChat: true,
    resumeEditing: true,
  },
])('New Chat after $scenario $outcome', async ({ closeOldChat, resumeEditing }) => {
  registerAgent(CLAUDE);
  const chat = { ...chatStartedFromComposer('chat-through-reopen'), status: 'ready' } as const;
  const threadServer = brainThreadServer({
    threads: closeOldChat ? [openChat] : [],
    maxThreads: 8,
    transcripts: { [openChat.threadId]: openChatTranscript },
    createThread: () => chat,
  });
  const heldCreates: Array<{ requestId: string; deliver: () => void }> = [];
  const closedThreadIds: string[] = [];
  class HeldCreateSocket extends threadServer.WebSocket {
    override send(raw: string) {
      const frame = parseThreadClientFrame(raw);
      if (frame?.op === 'create') {
        heldCreates.push({ requestId: frame.reqId, deliver: () => super.send(raw) });
      } else if (frame?.op === 'close') {
        closedThreadIds.push(frame.threadId);
        const roster: ThreadServerFrame = {
          op: 'threads',
          threads: [{ ...openChat, status: 'exited', archived: true }],
        };
        queueMicrotask(() =>
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(roster) })),
        );
      } else {
        super.send(raw);
      }
    }
  }
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md'],
    terminal: terminalPaneAnswers(),
    threadServer: { ...threadServer, WebSocket: HeldCreateSocket },
  });
  await openPaneDocument();

  const agents = paneButton('Agents');
  const panel = agentPanel();
  const ask = askComposer().getByRole('textbox', { name: 'Ask AI' });
  const selected = panel.getByRole('tab', { selected: true });
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  if (closeOldChat) {
    await agents.click();
    await expect.element(selected).toHaveAttribute('data-tab-id', openChat.threadId);
    await expect.element(panel.getByRole('tab')).toHaveLength(1);
  }
  const documentUrl = window.location.href;
  const leftEdge = { x: 5, y: 10 };
  await ask.click({ position: leftEdge });
  const originalEditor = ask.element();
  await expect.element(ask).toHaveFocus();
  await userEvent.keyboard('Draft');
  await expect.element(ask).toHaveTextContent('Draft');
  expect(window.getSelection()?.isCollapsed).toBe(true);

  const modifier = primaryModifierKey();
  await userEvent.keyboard(`{${modifier}>}{Shift>}j{/Shift}{/${modifier}}`);
  await expect.element(panel).toBeVisible();
  await expect.poll(() => heldCreates.length).toBe(1);
  const [create] = heldCreates;
  assert(create);

  if (closeOldChat) {
    await panel.getByRole('button', { name: 'Close Weekly notes', exact: true }).click();
    expect(closedThreadIds).toEqual([openChat.threadId]);
    await expect.element(panel.getByRole('tab')).toHaveLength(1);
  }
  await agents.click();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.element(panel).not.toBeInTheDocument();
  await agents.click();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  const composer = panel.getByRole('tabpanel').getByRole('textbox', { name: 'Message Claude' });
  await expect.element(composer).toHaveFocus();

  if (resumeEditing) {
    await ask.click();
    expect(originalEditor).toHaveFocus();
    await userEvent.keyboard('{End} before');
    await expect.element(ask).toHaveTextContent('Draft before');
  }

  expect(heldCreates).toHaveLength(1);
  expect(threadServer.received().filter((frame) => frame.op === 'create')).toHaveLength(0);
  create.deliver();

  await expect.element(selected).toHaveAttribute('data-tab-id', chat.threadId);
  await expect.element(composer).toBeVisible();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  expect(window.location.href).toBe(documentUrl);
  expect(ask.element()).toBe(originalEditor);
  expect(threadServer.received().filter((frame) => frame.op === 'create')).toMatchObject([
    { reqId: create.requestId },
  ]);

  const destination = resumeEditing ? originalEditor : composer.element();
  expect.soft(destination).toHaveFocus();
  await userEvent.keyboard(resumeEditing ? ' after' : 'New prompt');
  expect(destination).toHaveTextContent(resumeEditing ? 'Draft before after' : 'New prompt');
});

test('a closed chat picked in Chat history takes the keyboard', async () => {
  const closed = { ...openChat, threadId: 'closed-chat', title: 'Launch plan', archived: true };
  await openBrainWithChatOpen([openChat, closed]);
  await openPaneDocument();
  await paneButton('Agents').click();
  await expectSelectedChat(openChat.threadId);
  await agentPanel().getByRole('button', { name: 'Chat history', exact: true }).click();
  await page.getByTestId(`agent-thread-history-open-${closed.threadId}`).click();

  await expectSelectedChat(closed.threadId);
  await expect.element(agentPanel().getByRole('tabpanel').getByRole('textbox')).toHaveFocus();
});

test.each([
  { place: 'the page', meanwhile: '' },
  { place: 'Ask AI', meanwhile: '' },
  { place: 'the page', meanwhile: ' and a chat with another agent still opens' },
])(
  'a chat asked for from Ask AI leaves the keyboard in $place when it is ready$meanwhile',
  async ({ place, meanwhile }) => {
    registerAgent(CODEX);
    registerAgent(CLAUDE);
    let chats = 0;
    const threadServer = brainThreadServer({
      threads: [],
      maxThreads: 8,
      createThread: ({ agent }) => {
        chats += 1;
        return {
          ...chatStartedFromComposer(`chat-${chats}`),
          agent: agent.id === CODEX.id ? CODEX : CLAUDE,
          status: 'ready',
        };
      },
    });
    const heldCreates: Array<() => void> = [];
    let holdsCreates = false;
    class HeldCreateSocket extends threadServer.WebSocket {
      override send(raw: string) {
        if (holdsCreates && parseThreadClientFrame(raw)?.op === 'create')
          heldCreates.push(() => super.send(raw));
        else super.send(raw);
      }
    }
    await openBrainWindow({
      viewport: { width: 1600, height: 900 },
      documents: ['note.md'],
      threadServer: { ...threadServer, WebSocket: HeldCreateSocket },
    });
    await openPaneDocument();
    await paneButton('Agents').click();
    await expectSelectedChat('chat-1');
    const message = agentPanel().getByRole('tabpanel').getByRole('textbox');
    await expect.element(message).toHaveFocus();
    holdsCreates = true;
    if (meanwhile) {
      await agentPanel().getByRole('button', { name: 'New chat', exact: true }).click();
      await expect.poll(() => heldCreates).toHaveLength(1);
    }
    const ask = askComposer().getByRole('textbox', { name: 'Ask AI' });
    if (meanwhile) {
      await page.getByTestId('ask-ai-agent-trigger').click();
      await page.getByTestId(`ask-ai-agent-option-thread-registry:${CODEX.id}`).click();
    }
    await ask.click();
    await userEvent.keyboard('Summarize{Enter}');
    await expect.poll(() => heldCreates).toHaveLength(meanwhile ? 2 : 1);
    const target =
      place === 'Ask AI' ? ask : page.getByRole('textbox', { name: 'Page content', exact: true });
    if (place === 'the page') await target.click();
    await userEvent.keyboard('{End} Send');

    heldCreates.at(-1)?.();
    await expectSelectedChat('chat-2');
    await expect.element(message).toBeVisible();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await userEvent.keyboard(' the price');

    await expect.element(target).toMatchTextContent(/ Send the price$/);
    expect(message.element()).toHaveTextContent('');
  },
);

const openChatWithChoices: ThreadInfo = {
  ...openChat,
  configOptions: [
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'medium',
      options: [
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ],
};

const settingsMenu = () => page.getByTestId('create-chat-settings-menu');

async function openGear(card: Locator): Promise<void> {
  await card.getByRole('button', { name: /^New Claude Agent chat settings — / }).click();
  await expect.element(settingsMenu()).toBeVisible();
}

async function pickHighEffort(card: Locator): Promise<void> {
  await openGear(card);
  const effort = settingsMenu().getByRole('menuitem', { name: /^Effort\b/ });
  await expect.element(effort).toBeEnabled();
  effort.element().focus();
  await userEvent.keyboard('{ArrowRight}');
  await page.getByRole('menuitemradio', { name: 'High', exact: true }).click();
  await expect.element(settingsMenu()).not.toBeInTheDocument();
}

async function expectGearStartsWithHigh(card: Locator): Promise<void> {
  await openGear(card);
  await expect
    .element(settingsMenu().getByTestId('agent-thread-config-effort'))
    .toHaveTextContent('EffortHigh');
  const reset = settingsMenu().getByRole('menuitem', { name: "Reset to Claude Agent's defaults" });
  await expect.element(reset).toBeVisible();
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  await expect.poll(() => settingsMenu().element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard('{ArrowUp}');
  await expect.element(reset).toHaveFocus();
  await expect
    .element(reset)
    .toHaveAccessibleDescription('New Claude Agent chats start with High.');
  await userEvent.keyboard('{Escape}');
  await expect.element(settingsMenu()).not.toBeInTheDocument();
}

const HIGH_EFFORT = { newChatSettings: { configOptions: { effort: 'high' } } };

describe("a composer's chat settings gear", () => {
  test('a chat sent from a page while the pick is still being saved starts with it, and the gear then shows what new chats start with', async () => {
    const saveReached = Promise.withResolvers<void>();
    const saveAnswered = Promise.withResolvers<void>();
    onTestFinished(() => saveAnswered.resolve());
    const server = await openBrainWithChatOpen([openChatWithChoices], (endpoint) => {
      endpoint.answerLocal('me.settings.update', async (request) => {
        saveReached.resolve();
        await saveAnswered.promise;
        const answer = await endpoint.personalSettings.change(request);
        return answer instanceof Response ? answer : Response.json(answer);
      });
    });
    await openPaneDocument();

    await pickHighEffort(askComposer());
    await saveReached.promise;
    await sendFromAskComposer();

    await expectSelectedChat('composer-chat-1');
    expect(createFrames(server)).toMatchObject([HIGH_EFFORT]);
    saveAnswered.resolve();
    await expectGearStartsWithHigh(askComposer());
  });

  test("a chat sent from a new tab starts with the pick, and one a note window sends starts with that window's choice instead", async () => {
    const server = await openBrainWithChatOpen([openChatWithChoices]);
    const card = page.getByTestId('create-prompt-card');
    await pickHighEffort(card);

    await sendFromNewTabComposer();

    await expectSelectedChat('composer-chat-1');
    expect(createFrames(server)).toMatchObject([HIGH_EFFORT]);
    await expectGearStartsWithHigh(card);

    dispatchNoteWindowMainAction(
      {
        kind: 'agent-thread',
        agentSource: CLAUDE.source,
        agentId: CLAUDE.id,
        prompt: COMPOSER_PROMPT,
        documentPath: null,
        titleHint: null,
        newChatSettings: { configOptions: { effort: 'medium' } },
      },
      window,
    );
    await expectSelectedChat('composer-chat-2');
    expect(createFrames(server)).toMatchObject([
      HIGH_EFFORT,
      { newChatSettings: { configOptions: { effort: 'medium' } } },
    ]);
  });
});

test('a chat sent to the editor while its saved chat settings are still being read starts alone with the saved choice, and counts that wait in the time since the click', async () => {
  const heldForMs = 60;
  const settingsRead = Promise.withResolvers<void>();
  onTestFinished(() => settingsRead.resolve());
  const server = await openBrainWithChatOpen([], (endpoint) => {
    void endpoint.personalSettings.set({
      'agents.newChats': { 'claude-acp': { configOptions: { effort: 'high' } } },
    });
    endpoint.answerLocal('me.settings.get', async () => {
      await settingsRead.promise;
      return Response.json(await endpoint.personalSettings.read());
    });
  });
  await expect
    .poll(() => server.received().some((frame) => frame.op === 'list'), { timeout: 15_000 })
    .toBe(true);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');

  requestAgentThreadLaunch({
    agent: { source: CLAUDE.source, id: CLAUDE.id },
    prompt: COMPOSER_PROMPT,
    documentPath: null,
    titleHint: null,
    attachments: null,
  });
  const requestedAt = performance.now();
  await expect.element(agentPanel().getByRole('status')).toHaveTextContent('Starting the agent…');
  expect(createFrames(server)).toEqual([]);
  await expect.poll(() => performance.now() - requestedAt).toBeGreaterThanOrEqual(heldForMs);
  settingsRead.resolve();

  await expectSelectedChat('composer-chat-1');
  const [create, ...others] = createFrames(server);
  expect(others).toEqual([]);
  expect(create).toMatchObject({ prompt: COMPOSER_PROMPT, ...HIGH_EFFORT });
  expect(create?.clickLead?.msToCreateCall).toBeGreaterThanOrEqual(heldForMs);
  expect(create?.clickLead?.msToCreateFrame).toBeGreaterThanOrEqual(
    create?.clickLead?.msToCreateCall ?? Number.NaN,
  );
  expect(agentPanel().getByRole('tab').elements()).toHaveLength(1);
});
