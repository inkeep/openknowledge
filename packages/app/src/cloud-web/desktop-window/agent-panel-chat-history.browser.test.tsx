import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { configure, getConfig } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { paneButton } from '@/components/pane-window.test-helper';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { chooseChatScope, DEFAULT_CHAT_SCOPE } from '@/lib/acp/chat-history-filter';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getShownBrain } from '@/lib/brain-scope';
import type { BrainThreadServer } from './brain-thread-server.test-helper';
import {
  CHAT_AGENT,
  type ChatPlace,
  CLOUD_P_ID,
  HOME_HOST,
  mainListsChats,
  openTwoBrainsAndHome,
  P_HOST,
  type PlaceChats,
  Q_HOST,
  type TwoBrainsAndHome,
} from './two-brains-and-home.test-helper';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  reloadRegisteredAgentsFromStorage();
  registerAgent(CHAT_AGENT);
  onTestFinished(() => {
    localStorage.clear();
    reloadRegisteredAgentsFromStorage();
  });
});

afterEach(() => {
  mainListsChats(null);
  chooseChatScope(DEFAULT_CHAT_SCOPE);
});

const BRAIN_OF: Readonly<Record<ChatPlace, OkAgentChat['brain']>> = {
  p: { kind: 'folder', projectId: P_HOST.slice('local/'.length) },
  q: { kind: 'folder', projectId: Q_HOST.slice('local/'.length) },
  home: { kind: 'home', place: { host: 'device' } },
};

function thread(threadId: string, title: string, state: 'open' | 'closed'): ThreadInfo {
  return {
    threadId,
    agent: CHAT_AGENT,
    title,
    status: state === 'open' ? 'ready' : 'exited',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 1,
    archived: state === 'closed',
  };
}

function chats(...threads: readonly ThreadInfo[]): PlaceChats {
  return {
    threads,
    transcripts: Object.fromEntries(
      threads.map(({ threadId, title }) => [
        threadId,
        [
          { kind: 'user_message' as const, content: `Asked in ${title}`, ts: 10 },
          {
            kind: 'session_update' as const,
            update: {
              sessionUpdate: 'agent_message_chunk' as const,
              content: { type: 'text' as const, text: `Answered in ${title}` },
            },
            ts: 11,
          },
        ],
      ]),
    ),
  };
}

const WORLD = {
  p: chats(thread('p-chat', 'P notes', 'open')),
  q: chats(
    thread('q-plans', 'Q plans', 'open'),
    thread('q-other', 'Q other', 'open'),
    thread('q-old', 'Q old', 'closed'),
  ),
  home: chats(thread('home-chat', 'Home ideas', 'closed')),
};

type World = Readonly<Record<ChatPlace, PlaceChats>>;

function linkingBothBrains(place: PlaceChats, threadId: string): PlaceChats {
  return {
    ...place,
    transcripts: {
      [threadId]: [
        { kind: 'user_message', content: 'Asked for the pages', ts: 10 },
        {
          kind: 'session_update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'See [Q page](Q%20roadmap.md) and [P page](P%20doc.md).',
            },
          },
          ts: 11,
        },
      ],
    },
  };
}

function listOf(world: World): OkAgentChat[] {
  return (['p', 'q', 'home'] as const).flatMap((place) =>
    world[place].threads.map(
      ({ threadId, title, agent, status, archived, lastActivityAt }): OkAgentChat => ({
        threadId,
        title,
        agent,
        status,
        archived,
        lastActivityAt,
        brain: BRAIN_OF[place],
      }),
    ),
  );
}

async function openHistoryOnP(
  options: Parameters<typeof openTwoBrainsAndHome>[1] = {},
  world: World = WORLD,
) {
  mainListsChats(listOf(world));
  const window = await openTwoBrainsAndHome(world, { ...options, listsEveryBrain: true });
  await paneButton('Agents').click();
  await expect.element(tab('P notes')).toBeVisible();
  await openHistory();
  await expect.element(row('Q old')).toBeVisible();
  return window;
}

async function openHistory() {
  await page.getByRole('button', { name: 'Chat history' }).click();
  await expect.element(history()).toBeVisible();
}

async function leaveHistory() {
  await history().getByRole('button', { name: 'Back' }).click();
  await expect.element(history()).not.toBeInTheDocument();
}

const tab = (title: string) => page.getByRole('tab', { name: new RegExp(`^${title}\\b`) });
const panel = (title: string) => page.getByRole('tabpanel', { name: new RegExp(`^${title}\\b`) });
const composer = (title: string) => panel(title).getByRole('textbox', { name: /^Message Claude/ });
const history = () => page.getByTestId('agent-thread-history-panel');
const row = (title: string) => history().getByRole('button', { name: new RegExp(`^${title}`) });

function shownTabs(): readonly string[] {
  return Array.from(document.querySelectorAll('[data-window-agent-panel] [role="tab"]'))
    .filter((shown) => shown.checkVisibility() && shown.closest('[inert]') === null)
    .map((shown) => /icon(.*?)[·,]/.exec(shown.textContent ?? '')?.[1] ?? '');
}

async function tabsWithSelected(
  { reportedTabs }: Pick<TwoBrainsAndHome, 'reportedTabs'>,
  threadId: string,
) {
  await expect
    .poll(() => reportedTabs().at(-1))
    .toMatchObject({ record: { guest: expect.stringMatching(new RegExp(`\\n${threadId}$`)) } });
  return reportedTabs().at(-1);
}

function framesTo(server: BrainThreadServer, ...ops: readonly string[]) {
  return server.received().filter((frame) => ops.includes(frame.op));
}

function expectStillOnP(path: string) {
  expect(window.location.pathname).toBe(path);
  const shown = getShownBrain();
  expect(shown?.kind === 'local' ? shown.brain.brainId : null).toBe(P_HOST.slice('local/'.length));
}

test("a chat of a brain this window never showed opens beside P's as the one tab of its brain, takes a reply, and leaves the window on P", async () => {
  const opened = await openHistoryOnP();
  await page.getByRole('link', { name: /^P doc/ }).click();
  await expect.poll(() => window.location.hash).toContain('P%20doc');
  const documentShown = window.location.href;
  const paths: string[] = [];
  const pushState = vi.spyOn(window.history, 'pushState');
  const replaceState = vi.spyOn(window.history, 'replaceState');
  onTestFinished(() => {
    pushState.mockRestore();
    replaceState.mockRestore();
  });
  const path = window.location.pathname;

  await row('Q plans').click();

  await expect.element(panel('Q plans').getByText('Answered in Q plans')).toBeVisible();
  await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');
  expect(shownTabs()).toEqual(['P notes', 'Q plans']);
  await expect.element(composer('Q plans')).toHaveFocus();
  await userEvent.keyboard('hello Q from P{Enter}');
  await expect
    .poll(() =>
      opened.servers.q
        .received()
        .flatMap((frame) =>
          frame.op === 'prompt'
            ? [{ threadId: frame.threadId, content: frame.content, sent: frame.attachments ?? [] }]
            : [],
        ),
    )
    .toEqual([{ threadId: 'q-plans', content: 'hello Q from P', sent: [] }]);
  expect(framesTo(opened.servers.p, 'prompt')).toEqual([]);
  for (const { mock } of [pushState, replaceState])
    paths.push(
      ...mock.calls.map(([, , url]) => new URL(String(url ?? ''), location.href).pathname),
    );
  expect(paths.filter((moved) => moved !== path)).toEqual([]);
  expect(window.location.href).toBe(documentShown);
  expectStillOnP(path);
});

test("Q's row shows the indicator its tab shows when Q's agent answers and when it stops waiting for approval", async () => {
  const opened = await openHistoryOnP();
  await row('Q plans').click();
  await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');
  await tab('P notes').click();
  await openHistory();
  const indicatorOf = (within: Element) => {
    const dot = within.querySelector('[data-thread-state]');
    return {
      state: dot?.getAttribute('data-thread-state'),
      attention: dot?.getAttribute('data-thread-attention'),
      pulsing: dot?.classList.contains('motion-safe:animate-pulse'),
    };
  };
  const shown = () => ({
    tab: indicatorOf(tab('Q plans').element()),
    row: indicatorOf(row('Q plans').element()),
  });
  const quiet = { state: 'ready', attention: null, pulsing: false };
  await expect.poll(shown).toEqual({ tab: quiet, row: quiet });

  opened.servers.q.emit('q-plans', {
    kind: 'session_update',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'One more thing' },
    },
    ts: 50,
  });
  const unread = { state: 'ready', attention: null, pulsing: true };
  await expect.poll(shown).toEqual({ tab: unread, row: unread });
  await expect.element(row('Q plans')).toHaveAccessibleName(/new activity/);

  opened.servers.q.emit('q-plans', {
    kind: 'permission_request',
    requestId: 'ask-1',
    toolCall: { toolCallId: 'tool-1', title: 'Write' },
    options: [],
    ts: 60,
  });
  opened.servers.q.emit('q-plans', {
    kind: 'permission_resolved',
    requestId: 'ask-1',
    optionId: null,
    auto: true,
    reason: 'timeout',
    ts: 600_060,
  });
  const stopped = { state: 'ready', attention: 'stopped-waiting', pulsing: true };
  await expect.poll(shown).toEqual({ tab: stopped, row: stopped });
});

test("a page link in Q's chat opened from Chat history goes to Q's page", async () => {
  const opened = await openHistoryOnP({}, { ...WORLD, q: linkingBothBrains(WORLD.q, 'q-plans') });

  await row('Q plans').click();
  const link = panel('Q plans').getByRole('link', { name: 'Q page' });
  await expect.element(link).toBeVisible();
  await expect
    .element(panel('Q plans').getByRole('link', { name: 'P page' }))
    .not.toBeInTheDocument();
  expectStillOnP(opened.paths.p);

  await link.click();
  await opened.desktop.shownAt(opened.paths.q);
  await expect.poll(() => window.location.hash).toBe('#/Q%20roadmap.md');
  await opened.arrived('q');
});

test("a closed chat, and Home's chat, open the same way, and closing Q's only tab lets Q go", async () => {
  const opened = await openHistoryOnP();
  const path = window.location.pathname;

  await row('Q old').click();
  await expect.element(panel('Q old').getByText('Answered in Q old')).toBeVisible();
  await openHistory();
  await row('Home ideas').click();
  await expect.element(panel('Home ideas').getByText('Answered in Home ideas')).toBeVisible();
  expect(shownTabs()).toEqual(['P notes', 'Q old', 'Home ideas']);
  expect(opened.openedPlaces()).toEqual([Q_HOST, HOME_HOST]);
  expectStillOnP(path);

  await page.getByRole('button', { name: /^Close Q old/ }).click();
  await expect.poll(shownTabs).toEqual(['P notes', 'Home ideas']);
  await expect.poll(() => opened.reportedTabs().at(-1)?.held).toEqual([P_HOST, HOME_HOST]);
  expect(framesTo(opened.servers.q, 'close')).toEqual([]);
});

test("a chat already open as a tab is selected, marked and kept from deletion, whether it is P's or Q's, and an open chat of Q without a tab here says to open it first", async () => {
  const opened = await openHistoryOnP();
  await expect
    .element(history().getByRole('button', { name: 'Delete Q plans' }))
    .toHaveAccessibleDescription('Open this chat, then close its tab to delete it');
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');

  await openHistory();
  await expect.element(row('Q old')).toHaveAttribute('aria-current', 'true');
  expect(row('P notes').element().getAttribute('aria-current')).toBeNull();
  await row('P notes').click();
  await expect.element(tab('P notes')).toHaveAttribute('aria-selected', 'true');
  await openHistory();
  await expect.element(row('P notes')).toHaveAttribute('aria-current', 'true');
  expect(row('Q old').element().getAttribute('aria-current')).toBeNull();
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  expect(shownTabs()).toEqual(['P notes', 'Q old']);
  expect(opened.openedPlaces()).toEqual([Q_HOST]);

  await openHistory();
  for (const title of ['Q old', 'P notes'])
    await expect
      .element(history().getByRole('button', { name: `Delete ${title}` }))
      .toHaveAttribute('aria-disabled', 'true');
  await leaveHistory();
  await page.getByRole('button', { name: /^Close Q old/ }).click();
  await openHistory();
  await expect
    .element(history().getByRole('button', { name: 'Delete Q old' }))
    .not.toHaveAttribute('aria-disabled');
});

test("renaming and deleting Q's chat from P's Chat history reach Q alone, and open no tab and start no chat", async () => {
  const opened = await openHistoryOnP();

  await row('Q old').hover();
  await history().getByRole('button', { name: 'Rename Q old' }).click();
  await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), 'Q renamed');
  await userEvent.keyboard('{Enter}');
  await expect.element(row('Q renamed')).toBeVisible();
  await expect
    .poll(() => framesTo(opened.servers.q, 'rename'))
    .toEqual([{ op: 'rename', threadId: 'q-old', title: 'Q renamed' }]);
  mainListsChats(
    listOf(WORLD).map((chat) =>
      chat.threadId === 'q-old' ? { ...chat, title: 'Q renamed' } : chat,
    ),
  );

  await row('Q renamed').hover();
  await history().getByRole('button', { name: 'Delete Q renamed' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete chat?' });
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.element(confirm).not.toBeInTheDocument();
  expect(opened.servers.q.threads.map(({ threadId }) => threadId)).toEqual(['q-plans', 'q-other']);

  await expect.poll(() => opened.servers.q.openSockets()).toBe(0);
  expect(framesTo(opened.servers.q, 'create', 'resume', 'prompt', 'intent')).toEqual([]);
  expect(framesTo(opened.servers.p, 'rename', 'delete')).toEqual([]);
  await leaveHistory();
  expect(shownTabs()).toEqual(['P notes']);
  expect(opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

test("when main has refused or failed Q's place, opening, renaming and deleting Q's chat each say so and leave the panel as it was", async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const opened = await openHistoryOnP();
  opened.answerPlaces('refused');

  await row('Q old').click();
  await expect
    .poll(() => shownNoticeCards().map((card) => card.textContent))
    .toEqual([expect.stringContaining("Couldn't open the chat. Try again.")]);
  await expect.element(row('Q old')).toBeVisible();

  opened.answerPlaces('failed');
  await row('Q old').hover();
  await history().getByRole('button', { name: 'Rename Q old' }).click();
  await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), 'Q renamed');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText("Couldn't rename the chat. Try again.")).toBeVisible();
  await expect.element(row('Q old')).toBeVisible();

  opened.answerPlaces('refused');
  await row('Q old').hover();
  await history().getByRole('button', { name: 'Delete Q old' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete chat?' });
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.element(confirm.getByRole('alert')).toMatchTextContent(/Couldn't delete the chat/);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await leaveHistory();
  expect(shownTabs()).toEqual(['P notes']);
  await expect.element(tab('P notes')).toHaveAttribute('aria-selected', 'true');
  expect(opened.servers.q.received()).toEqual([]);
  expect(opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

test('a chat of Q whose agent host is gone says it could not open, and Q is let go', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const opened = await openHistoryOnP();
  opened.answerPlaces('host-gone');

  await row('Q old').click();

  await expect.element(page.getByText("Couldn't open the chat. Try again.")).toBeVisible();
  await expect.element(row('Q old')).toBeVisible();
  await leaveHistory();
  expect(shownTabs()).toEqual(['P notes']);
  await expect.element(tab('P notes')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

test('chats started in Q by another window open and are renamed here when this window already holds Q', async () => {
  const opened = await openHistoryOnP();
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  const startElsewhere = (started: ThreadInfo) => {
    opened.servers.q.startedElsewhere(started);
    mainListsChats(listOf({ ...WORLD, q: chats(...opened.servers.q.threads) }));
  };
  startElsewhere(thread('q-elsewhere', 'Q elsewhere', 'open'));

  await openHistory();
  await row('Q elsewhere').click();
  await expect.element(tab('Q elsewhere')).toHaveAttribute('aria-selected', 'true');
  expect(shownTabs()).toEqual(['P notes', 'Q old', 'Q elsewhere']);

  startElsewhere(thread('q-ended', 'Q ended', 'closed'));
  await openHistory();
  await row('Q ended').hover();
  await history().getByRole('button', { name: 'Rename Q ended' }).click();
  await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), 'Q renamed');
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => opened.servers.q.threads.find(({ threadId }) => threadId === 'q-ended')?.title)
    .toBe('Q renamed');
  await expect.element(row('Q renamed')).toBeVisible();
  expect(shownNoticeCards()).toEqual([]);
  expect(opened.openedPlaces()).toEqual([Q_HOST]);
});

test("Q's chats open again from Chat history after Q's address could not be found once", async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const before = await openHistoryOnP();
  await row('Q plans').click();
  await expect.element(tab('Q plans')).toBeVisible();
  const agentTabs = await tabsWithSelected(before, 'q-plans');
  await before.close();
  const opened = await openTwoBrainsAndHome(WORLD, {
    agentTabs,
    listsEveryBrain: true,
    refuseHeldChatAddress: 'q',
  });
  await paneButton('Agents').click();
  await expect
    .poll(() => warn.mock.calls.map(([line]) => line))
    .toContain('[agent-panel] reaching a held brain failed:');
  await expect.poll(shownTabs).toEqual(['P notes']);

  await openHistory();
  await row('Q old').click();

  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  await expect.element(panel('Q old').getByText('Answered in Q old')).toBeVisible();
  expect(opened.openedPlaces()).toEqual([Q_HOST]);
  expect(shownNoticeCards()).toEqual([]);
});

test('a chat Q no longer has says it could not open, and Q is let go', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const opened = await openHistoryOnP({}, WORLD);
  mainListsChats([
    ...listOf(WORLD),
    ...listOf({ ...WORLD, q: chats(thread('q-gone', 'Q gone', 'closed')) }).filter(
      ({ threadId }) => threadId === 'q-gone',
    ),
  ]);

  await row('Q gone').click();

  await expect.element(page.getByText("Couldn't open the chat. Try again.")).toBeVisible();
  await expect.element(row('Q old')).toBeVisible();
  await leaveHistory();
  expect(shownTabs()).toEqual(['P notes']);
  await expect.poll(() => opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

test('a reload brings back only the chat opened from Chat history, and going to Q then shows every open chat of Q', async () => {
  const before = await openHistoryOnP();
  await row('Q plans').click();
  await expect.element(tab('Q plans')).toBeVisible();
  const agentTabs = await tabsWithSelected(before, 'q-plans');
  await before.close();

  const after = await openTwoBrainsAndHome(WORLD, { agentTabs, listsEveryBrain: true });
  await paneButton('Agents').click();
  await expect.element(tab('Q plans')).toBeVisible();
  await expect.poll(shownTabs).toEqual(['P notes', 'Q plans']);
  await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');

  await after.goTo('q');
  await expect.element(tab('Q other')).toBeVisible();
  expect(shownTabs()).toEqual(['P notes', 'Q plans', 'Q other']);
  await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');
});

test("a reload keeps Q's tab selected when P's own tab is a closed chat that comes back from P's saved tabs", async () => {
  const world = {
    ...WORLD,
    p: { ...chats(thread('p-chat', 'P notes', 'closed')), savedTabs: ['p-chat'] },
  };
  const before = await openHistoryOnP({}, world);
  await row('Q plans').click();
  await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');
  const agentTabs = await tabsWithSelected(before, 'q-plans');
  await before.close();

  await openTwoBrainsAndHome(
    { ...world, p: { ...world.p, panelOpen: true } },
    { agentTabs, listsEveryBrain: true },
  );
  await expect.poll(shownTabs).toEqual(['P notes', 'Q plans']);
  await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');
  await expect.element(panel('Q plans').getByText('Answered in Q plans')).toBeVisible();
});

test("a closed chat of Q opened from Chat history comes back after a reload, and Q's saved tabs neither open beside it nor keep Q held once it closes", async () => {
  const world = {
    ...WORLD,
    q: {
      ...chats(
        thread('q-old', 'Q old', 'closed'),
        thread('q-saved', 'Q saved', 'closed'),
        thread('q-other', 'Q other', 'open'),
      ),
      savedTabs: ['q-saved', 'q-other'],
    },
  };
  const before = await openHistoryOnP({}, world);
  await row('Q old').click();
  await expect.element(panel('Q old').getByText('Answered in Q old')).toBeVisible();
  expect(shownTabs()).toEqual(['P notes', 'Q old']);
  const agentTabs = await tabsWithSelected(before, 'q-old');
  await before.close();

  const after = await openTwoBrainsAndHome(
    { ...world, q: { ...world.q, reachedTabs: ['q-old'] } },
    { agentTabs, listsEveryBrain: true },
  );
  await paneButton('Agents').click();
  await expect.element(tab('Q old')).toBeVisible();
  await expect.poll(shownTabs).toEqual(['P notes', 'Q old']);
  await page.getByRole('button', { name: /^Close Q old/ }).click();
  await expect.poll(() => after.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

test('going to Q after opening one of its chats from P brings back the closed chats Q had as tabs, beside that chat', async () => {
  const opened = await openHistoryOnP(
    {},
    {
      ...WORLD,
      q: {
        ...chats(
          thread('q-old', 'Q old', 'closed'),
          thread('q-saved', 'Q saved', 'closed'),
          thread('q-second', 'Q second', 'closed'),
        ),
        savedTabs: ['q-saved', 'q-second'],
      },
    },
  );
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  expect(shownTabs()).toEqual(['P notes', 'Q old']);

  await opened.goTo('q');

  await expect.element(tab('Q second')).toBeVisible();
  expect(shownTabs()).toEqual(['P notes', 'Q saved', 'Q second', 'Q old']);
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(() => opened.savedTabOrders('q').at(-1))
    .toEqual(['q-saved', 'q-second', 'q-old']);
  expect(opened.savedTabOrders('q')).not.toContainEqual(['q-old']);
});

test('a chat of Q opened from P, then closed in Q, stays closed when another chat of Q opens from P', async () => {
  const opened = await openHistoryOnP(
    {},
    {
      ...WORLD,
      q: chats(thread('q-old', 'Q old', 'closed'), thread('q-saved', 'Q saved', 'closed')),
    },
  );
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  await opened.goTo('q');
  await page.getByRole('button', { name: /^Close Q old/ }).click();
  await expect.element(tab('Q old')).not.toBeInTheDocument();
  await opened.goTo('p');
  await expect.poll(() => opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
  const reads = opened.answeredDockReads('q');

  await openHistory();
  await row('Q saved').click();

  await expect.element(tab('Q saved')).toHaveAttribute('aria-selected', 'true');
  await expect.element(panel('Q saved').getByText('Answered in Q saved')).toBeVisible();
  expect(opened.answeredDockReads('q')).toBeGreaterThan(reads);
  expect(shownTabs()).toEqual(['P notes', 'Q saved']);
  await opened.goTo('q');
  await expect.element(tab('Q saved')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => opened.savedTabOrders('q').at(-1)).toEqual(['q-saved']);
  expect(shownTabs()).toEqual(['P notes', 'Q saved']);
});

test("a closed chat of Q opened from P's Chat history keeps its tab when Q's agent host restarts", async () => {
  const opened = await openHistoryOnP();
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');

  opened.restartAgentHost('q');

  await expect
    .poll(() => opened.servers.q.openSocketUrls())
    .toEqual([expect.stringContaining('token=fixture-1')]);
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  await expect.element(panel('Q old').getByText('Answered in Q old')).toBeVisible();
  expect(shownTabs()).toEqual(['P notes', 'Q old']);
});

test('a picked chat of Q closed after a reload stays closed when the window goes to Q, which has no tabs of its own', async () => {
  const world = {
    ...WORLD,
    q: chats(thread('q-old', 'Q old', 'closed'), thread('q-saved', 'Q saved', 'closed')),
  };
  const before = await openHistoryOnP({}, world);
  for (const title of ['Q old', 'Q saved']) {
    await row(title).click();
    await expect.element(tab(title)).toHaveAttribute('aria-selected', 'true');
    if (title === 'Q old') await openHistory();
  }
  const agentTabs = await tabsWithSelected(before, 'q-saved');
  await before.close();
  const after = await openTwoBrainsAndHome(
    { ...world, q: { ...world.q, reachedTabs: ['q-old', 'q-saved'] } },
    { agentTabs, listsEveryBrain: true },
  );
  await paneButton('Agents').click();
  await expect.poll(shownTabs).toEqual(['P notes', 'Q old', 'Q saved']);
  await page.getByRole('button', { name: /^Close Q old/ }).click();
  await expect.poll(shownTabs).toEqual(['P notes', 'Q saved']);

  await after.goTo('q');

  await expect.poll(() => after.savedTabOrders('q').length).toBeGreaterThan(0);
  expect(after.savedTabOrders('q')).toEqual([['q-saved']]);
  expect(shownTabs()).toEqual(['P notes', 'Q saved']);
});

test("Q's failures are still reported when Q's address arrives after the window went to Q", async () => {
  const opened = await openHistoryOnP();
  const release = opened.holdPlaces();
  await row('Q old').click();
  await expect.poll(() => opened.openedPlaces()).toEqual([Q_HOST]);
  await opened.goTo('q');

  await release();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  opened.servers.q.push({
    op: 'error',
    code: 'internal',
    message: 'Q is busy',
    reqId: 'prompt-late',
    threadId: 'q-other',
  });

  await expect.element(page.getByText('Message not sent: Q is busy')).toBeVisible();
});

test("closing Q's chat lets Q go when Q also has saved tabs of its own", async () => {
  const world = {
    ...WORLD,
    q: {
      ...chats(thread('q-old', 'Q old', 'closed'), thread('q-saved', 'Q saved', 'closed')),
      savedTabs: ['q-saved'],
    },
  };
  const opened = await openHistoryOnP({}, world);
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  expect(shownTabs()).toEqual(['P notes', 'Q old']);
  await page.getByRole('button', { name: /^Close Q old/ }).click();
  await expect.poll(() => opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

test("two of Q's chats renamed one right after the other both reach Q", async () => {
  const world = {
    ...WORLD,
    q: chats(thread('q-old', 'Q old', 'closed'), thread('q-saved', 'Q saved', 'closed')),
  };
  const opened = await openHistoryOnP({}, world);
  const release = opened.holdPlaces();
  for (const title of ['Q old', 'Q saved']) {
    await row(title).hover();
    await history()
      .getByRole('button', { name: `Rename ${title}` })
      .click();
    await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), `${title} renamed`);
    await userEvent.keyboard('{Enter}');
    await expect.element(row(`${title} renamed`)).toBeVisible();
  }
  await release();
  await expect
    .poll(() => opened.servers.q.threads.map(({ title }) => title))
    .toEqual(['Q old renamed', 'Q saved renamed']);
  await expect.poll(() => opened.servers.q.openSockets()).toBe(0);
  expect(shownNoticeCards()).toEqual([]);
});

const LONG_NAME = 'Plan the launch of the new editor for every team in the company';
const NAME_Q_KEEPS = 'Plan the launch of the new editor for every…';

test.for(['closed', 'open as a tab here'] as const)(
  "a name too long for Q's chat ends up as the name Q gave it, when that chat is %s",
  async (state) => {
    const opened = await openHistoryOnP();
    if (state === 'open as a tab here') {
      await row('Q old').click();
      await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
      await openHistory();
    }
    const rename = async (from: string) => {
      await row(from).hover();
      await history()
        .getByRole('button', { name: `Rename ${from}` })
        .click();
      await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), LONG_NAME);
      await userEvent.keyboard('{Enter}');
    };
    await rename('Q old');
    await expect.element(row(NAME_Q_KEEPS)).toBeVisible();
    mainListsChats(listOf({ ...WORLD, q: chats(...opened.servers.q.threads) }));

    await rename(NAME_Q_KEEPS);
    await expect.poll(() => framesTo(opened.servers.q, 'rename')).toHaveLength(2);
    await expect.element(row(NAME_Q_KEEPS)).toBeVisible();
    expect(shownNoticeCards()).toEqual([]);
  },
);

test("P's list follows what another window does to P's closed chats, and a chat started there opens", async () => {
  const p = [
    thread('p-chat', 'P notes', 'open'),
    thread('p-old', 'P old', 'closed'),
    thread('p-gone', 'P gone', 'closed'),
  ];
  const opened = await openHistoryOnP({}, { ...WORLD, p: chats(...p) });
  await expect.element(row('P old')).toBeVisible();
  const elsewhere = thread('p-elsewhere', 'P elsewhere', 'closed');
  opened.servers.p.startedElsewhere(elsewhere);

  mainListsChats(
    listOf({
      ...WORLD,
      p: chats(
        thread('p-chat', 'P notes', 'open'),
        thread('p-old', 'P renamed there', 'closed'),
        elsewhere,
      ),
    }),
  );

  await expect.element(row('P renamed there')).toBeVisible();
  await expect.element(row('P gone')).not.toBeInTheDocument();
  await row('P elsewhere').click();
  await expect.element(tab('P elsewhere')).toHaveAttribute('aria-selected', 'true');
  await expect.element(history()).not.toBeInTheDocument();
  expect(shownNoticeCards()).toEqual([]);
});

test("a closed chat of P renamed and then deleted here shows its new name, then stays gone, before the computer's list catches up", async () => {
  await openHistoryOnP(
    {},
    { ...WORLD, p: chats(...WORLD.p.threads, thread('p-old', 'P old', 'closed')) },
  );
  await row('P old').hover();
  await history().getByRole('button', { name: 'Rename P old' }).click();
  await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), 'P renamed');
  await userEvent.keyboard('{Enter}');
  await expect.element(row('P renamed')).toBeVisible();

  await row('P renamed').hover();
  await history().getByRole('button', { name: 'Delete P renamed' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete chat?' });
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.element(confirm).not.toBeInTheDocument();
  await expect.element(row('P notes')).toBeVisible();
  await expect.element(row('P (old|renamed)')).not.toBeInTheDocument();
});

test("choosing P's chat while Q's is still opening leaves Q's chat unopened", async () => {
  const opened = await openHistoryOnP();
  const release = opened.holdPlaces();
  await row('Q plans').click();
  await expect.poll(() => opened.openedPlaces()).toEqual([Q_HOST]);
  await row('P notes').click();
  await expect.element(history()).not.toBeInTheDocument();

  await release();

  expect(opened.servers.q.openSocketUrls()).toEqual([]);
  expect(shownTabs()).toEqual(['P notes']);
  expect(opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

async function showChatsFrom(name: string) {
  await history()
    .getByRole('button', { name: /^Filter chats/ })
    .click();
  await page
    .getByRole('group', { name: 'Chats from' })
    .getByRole('menuitemradio', { name, exact: true })
    .click();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
}

test("choosing This brain lists only the shown brain's chats, and still counts a chat of Q that needs you", async () => {
  mainListsChats(
    listOf(WORLD).map((chat) =>
      chat.threadId === 'q-plans' ? { ...chat, status: 'awaiting_permission' as const } : chat,
    ),
  );
  await openTwoBrainsAndHome(WORLD, { listsEveryBrain: true });
  await paneButton('Agents, 1 chat needs you').click();
  await openHistory();
  await expect.element(row('Q plans')).toBeVisible();

  await showChatsFrom('This brain');

  await expect.element(row('Q plans')).not.toBeInTheDocument();
  await expect.element(row('P notes')).toBeVisible();
  await expect.element(paneButton('Agents, 1 chat needs you')).toBeVisible();
});

test('from a Cloud workspace, showing all workspaces lists the brains on this computer, and a chat of one opens beside the page and takes a reply', async () => {
  mainListsChats(
    listOf(WORLD).map((chat) =>
      chat.brain === BRAIN_OF.p ? { ...chat, brain: { kind: 'cloud', brainId: CLOUD_P_ID } } : chat,
    ),
  );
  const opened = await openTwoBrainsAndHome(WORLD, { pInCloud: true, listsEveryBrain: true });
  await paneButton('Agents').click();
  await expect.element(tab('P notes')).toBeVisible();
  await openHistory();
  await expect.element(row('P notes')).toBeVisible();
  await expect.element(row('Q plans')).not.toBeInTheDocument();
  const path = window.location.pathname;

  await showChatsFrom('All');
  await expect
    .element(history().getByRole('heading', { name: 'Q · This Mac', exact: true }))
    .toBeVisible();
  await row('Q plans').click();

  await expect.element(panel('Q plans').getByText('Answered in Q plans')).toBeVisible();
  await expect.element(tab('Q plans')).toHaveAccessibleName(/This Mac · Q/);
  await expect.element(composer('Q plans')).toHaveFocus();
  await userEvent.keyboard('hello Q from Cloud{Enter}');
  await expect
    .poll(() => framesTo(opened.servers.q, 'prompt'))
    .toMatchObject([{ threadId: 'q-plans', content: 'hello Q from Cloud' }]);
  expect(framesTo(opened.servers.p, 'prompt')).toEqual([]);
  expect(window.location.pathname).toBe(path);
});

test('from a brain on this computer, showing all workspaces lists a Cloud brain, and its chat opens beside the page, takes a reply and links to its own pages', async () => {
  mainListsChats(
    listOf(WORLD).map((chat) =>
      chat.brain === BRAIN_OF.p ? { ...chat, brain: { kind: 'cloud', brainId: CLOUD_P_ID } } : chat,
    ),
  );
  const opened = await openTwoBrainsAndHome(
    { ...WORLD, p: linkingBothBrains(WORLD.p, 'p-chat') },
    { start: 'q', pInCloud: true, listsEveryBrain: true },
  );
  await paneButton('Agents').click();
  await expect.element(tab('Q plans')).toBeVisible();
  await openHistory();
  await expect.element(row('Q plans')).toBeVisible();
  await expect.element(row('P notes')).not.toBeInTheDocument();
  const path = window.location.pathname;

  await showChatsFrom('All');
  await expect.element(history().getByRole('heading', { name: /^P · / })).toBeVisible();
  await row('P notes').click();

  const link = panel('P notes').getByRole('link', { name: 'P page' });
  await expect.element(link).toBeVisible();
  await expect
    .element(panel('P notes').getByRole('link', { name: 'Q page' }))
    .not.toBeInTheDocument();
  await expect.element(tab('P notes')).toHaveAccessibleName(/acme · P/);
  await expect.element(composer('P notes')).toHaveFocus();
  await userEvent.keyboard('hello P from this computer{Enter}');
  await expect
    .poll(() => framesTo(opened.servers.p, 'prompt'))
    .toMatchObject([{ threadId: 'p-chat', content: 'hello P from this computer' }]);
  expect(framesTo(opened.servers.q, 'prompt')).toEqual([]);
  expect(window.location.pathname).toBe(path);

  await link.click();
  await opened.arrived('p');
  await expect
    .element(page.getByRole('treeitem', { name: 'P doc.md' }))
    .toHaveAttribute('aria-selected', 'true');
});

test('a chat of Q opens where React mounts everything twice, as a development build does', async () => {
  const previous = getConfig().reactStrictMode;
  configure({ reactStrictMode: true });
  onTestFinished(() => configure({ reactStrictMode: previous }));
  await openHistoryOnP();

  await row('Q plans').click();

  await expect.element(panel('Q plans').getByText('Answered in Q plans')).toBeVisible();
});
