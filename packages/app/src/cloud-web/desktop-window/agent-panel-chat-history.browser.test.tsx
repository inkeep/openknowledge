import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkAgentChat, OkAgentPanelTabs } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { paneButton } from '@/components/pane-window.test-helper';
import { recordNoticeAttachments, shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { chooseChatScope, DEFAULT_CHAT_SCOPE } from '@/lib/acp/chat-history-filter';
import { getShownBrain } from '@/lib/brain-scope';
import type { BrainThreadServer } from './brain-thread-server.test-helper';
import { agentSays, forgetAgentsBetweenTests, promptsTo, withTabs } from './held-chats.test-helper';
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
} from './two-brains-and-home.test-helper';

forgetAgentsBetweenTests();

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

let reportWithQPlansOpen: OkAgentPanelTabs | undefined;

async function rememberedWithQChats(...threadIds: readonly string[]): Promise<OkAgentPanelTabs> {
  if (reportWithQPlansOpen === undefined) {
    const window = await openHistoryOnP();
    await row('Q plans').click();
    await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');
    await expect
      .poll(() => window.reportedTabs().at(-1))
      .toMatchObject({ record: { guest: `${Q_HOST}\nq-plans` } });
    reportWithQPlansOpen = structuredClone(window.reportedTabs().at(-1));
    await window.close();
  }
  if (reportWithQPlansOpen === undefined) throw new Error('The window reported no tabs');
  const ofQ = threadIds.map((threadId) => ({ host: Q_HOST, threadId }));
  return withTabs(
    structuredClone(reportWithQPlansOpen),
    [{ host: P_HOST, threadId: 'p-chat' }, ...ofQ],
    ofQ.at(-1),
  );
}

function framesTo(server: BrainThreadServer, ...ops: readonly string[]) {
  return server.received().filter((frame) => ops.includes(frame.op));
}

function expectStillOnP(path: string) {
  expect(window.location.pathname).toBe(path);
  const shown = getShownBrain();
  expect(shown?.kind === 'local' ? shown.brain.brainId : null).toBe(P_HOST.slice('local/'.length));
}

async function rename(from: string, to: string) {
  await row(from).hover();
  await history()
    .getByRole('button', { name: `Rename ${from}` })
    .click();
  await userEvent.fill(page.getByTestId('agent-thread-history-rename-input'), to);
  await userEvent.keyboard('{Enter}');
}

async function deleteAfterAsking(title: string) {
  await row(title).hover();
  await history()
    .getByRole('button', { name: `Delete ${title}` })
    .click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete chat?' });
  await confirm.getByRole('button', { name: 'Delete' }).click();
  return confirm;
}

const LINKING_CHAT = thread('q-linking', 'Q linking', 'open');

test("a chat of a brain this window never showed, given up while its brain was being reached and then chosen again, opens beside P's as the one tab of its brain, takes a reply and leaves the window on P until a link in it goes to its brain's page", async () => {
  const q = chats(...WORLD.q.threads, LINKING_CHAT);
  const opened = await openHistoryOnP(
    {},
    {
      ...WORLD,
      q: {
        ...q,
        transcripts: {
          ...q.transcripts,
          [LINKING_CHAT.threadId]: [
            { kind: 'user_message', content: 'Asked in Q linking', ts: 10 },
            agentSays('See [Q page](Q%20roadmap.md) and [P page](P%20doc.md).', 11),
          ],
        },
      },
    },
  );
  const release = opened.holdPlaces();
  await row('Q linking').click();
  await expect.poll(() => opened.openedPlaces()).toEqual([Q_HOST]);
  await row('P notes').click();
  await expect.element(history()).not.toBeInTheDocument();
  await release();
  expect(opened.servers.q.openSocketUrls()).toEqual([]);
  expect(shownTabs()).toEqual(['P notes']);
  expect(opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);

  await page.getByRole('link', { name: /^P doc/ }).click();
  await expect.poll(() => window.location.hash).toContain('P%20doc');
  const documentShown = window.location.href;
  const path = window.location.pathname;
  const pushState = vi.spyOn(window.history, 'pushState');
  const replaceState = vi.spyOn(window.history, 'replaceState');
  onTestFinished(() => {
    pushState.mockRestore();
    replaceState.mockRestore();
  });
  await openHistory();
  await row('Q linking').click();

  const link = panel('Q linking').getByRole('link', { name: 'Q page' });
  await expect.element(link).toBeVisible();
  await expect
    .element(panel('Q linking').getByRole('link', { name: 'P page' }))
    .not.toBeInTheDocument();
  await expect.element(tab('Q linking')).toHaveAttribute('aria-selected', 'true');
  expect(shownTabs()).toEqual(['P notes', 'Q linking']);
  await expect.element(composer('Q linking')).toHaveFocus();
  await userEvent.keyboard('hello Q from P{Enter}');
  await expect
    .poll(() => framesTo(opened.servers.q, 'prompt'))
    .toMatchObject([{ threadId: 'q-linking', content: 'hello Q from P' }]);
  expect(
    opened.servers.q
      .received()
      .flatMap((frame) => (frame.op === 'prompt' ? (frame.attachments ?? []) : [])),
  ).toEqual([]);
  expect(framesTo(opened.servers.p, 'prompt')).toEqual([]);
  const pathsMovedTo = [pushState, replaceState].flatMap(({ mock }) =>
    mock.calls.map(([, , url]) => new URL(String(url ?? ''), location.href).pathname),
  );
  expect(pathsMovedTo.filter((moved) => moved !== path)).toEqual([]);
  expect(window.location.href).toBe(documentShown);
  expectStillOnP(path);

  await link.click();
  await opened.desktop.shownAt(opened.paths.q);
  await expect.poll(() => window.location.hash).toBe('#/Q%20roadmap.md');
  await opened.arrived('q');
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

const agentsButton = (name: string) => page.getByRole('button', { name, exact: true });

test("a chat open as a tab is selected, marked and kept from deletion, whether it is P's or Q's, a closed one and Home's open the same way, and closing Q's only tab lets Q go though Q has saved tabs of its own", async () => {
  const opened = await openHistoryOnP(
    {},
    {
      ...WORLD,
      q: {
        ...chats(...WORLD.q.threads, thread('q-saved', 'Q saved', 'closed')),
        savedTabs: ['q-saved'],
      },
    },
  );
  const path = window.location.pathname;
  await expect
    .element(history().getByRole('button', { name: 'Delete Q plans' }))
    .toHaveAccessibleDescription('Open this chat, then close its tab to delete it');
  await row('Q old').click();
  await expect.element(panel('Q old').getByText('Answered in Q old')).toBeVisible();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');

  await openHistory();
  await expect.element(row('Q old')).toHaveAttribute('aria-current', 'true');
  expect(row('P notes').element().getAttribute('aria-current')).toBeNull();
  await row('P notes').click();
  await expect.element(tab('P notes')).toHaveAttribute('aria-selected', 'true');
  await openHistory();
  await expect.element(row('P notes')).toHaveAttribute('aria-current', 'true');
  expect(row('Q old').element().getAttribute('aria-current')).toBeNull();
  for (const title of ['Q old', 'P notes'])
    await expect
      .element(history().getByRole('button', { name: `Delete ${title}` }))
      .toHaveAttribute('aria-disabled', 'true');
  await row('Q old').click();
  await expect.element(tab('Q old')).toHaveAttribute('aria-selected', 'true');
  expect(shownTabs()).toEqual(['P notes', 'Q old']);
  expect(opened.openedPlaces()).toEqual([Q_HOST]);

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
  await openHistory();
  await expect
    .element(history().getByRole('button', { name: 'Delete Q old' }))
    .not.toHaveAttribute('aria-disabled');
});

test("renaming and deleting Q's chat from P's Chat history reach Q alone, and open no tab and start no chat", async () => {
  const opened = await openHistoryOnP();

  await rename('Q old', 'Q renamed');
  await expect.element(row('Q renamed')).toBeVisible();
  await expect
    .poll(() => framesTo(opened.servers.q, 'rename'))
    .toEqual([{ op: 'rename', threadId: 'q-old', title: 'Q renamed' }]);
  mainListsChats(
    listOf(WORLD).map((chat) =>
      chat.threadId === 'q-old' ? { ...chat, title: 'Q renamed' } : chat,
    ),
  );

  await expect.element(await deleteAfterAsking('Q renamed')).not.toBeInTheDocument();
  expect(opened.servers.q.threads.map(({ threadId }) => threadId)).toEqual(['q-plans', 'q-other']);

  await expect.poll(() => opened.servers.q.openSockets()).toBe(0);
  expect(framesTo(opened.servers.q, 'create', 'resume', 'prompt', 'intent')).toEqual([]);
  expect(framesTo(opened.servers.p, 'rename', 'delete')).toEqual([]);
  await leaveHistory();
  expect(shownTabs()).toEqual(['P notes']);
  expect(opened.reportedTabs().at(-1)?.held).toEqual([P_HOST]);
});

const COULD_NOT_OPEN = "Couldn't open the chat. Try again.";

test("a chat Q no longer has, and any chat of Q while main refuses, fails or has lost Q's place, say what could not be done, leave the panel as it was and let Q go", async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const opened = await openHistoryOnP();
  const notices = recordNoticeAttachments();
  const noticesSaying = (text: string) => notices().filter((title) => title === text).length;
  const expectPanelAsItWas = async () => {
    await expect.element(row('Q old')).toBeVisible();
    await expect
      .poll(() => opened.reportedTabs().at(-1))
      .toMatchObject({ held: [P_HOST], chats: [{ host: P_HOST, threadId: 'p-chat' }] });
  };

  opened.answerPlaces('refused');
  await row('Q old').click();
  await expect.poll(() => noticesSaying(COULD_NOT_OPEN)).toBe(1);
  await expectPanelAsItWas();

  opened.answerPlaces('failed');
  await rename('Q old', 'Q renamed');
  await expect.poll(() => noticesSaying("Couldn't rename the chat. Try again.")).toBe(1);
  await expectPanelAsItWas();

  opened.answerPlaces('refused');
  const confirm = await deleteAfterAsking('Q old');
  await expect.element(confirm.getByRole('alert')).toMatchTextContent(/Couldn't delete the chat/);
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expectPanelAsItWas();
  expect(opened.servers.q.received()).toEqual([]);

  opened.answerPlaces('reached');
  mainListsChats([
    ...listOf(WORLD),
    ...listOf({ ...WORLD, q: chats(thread('q-gone', 'Q gone', 'closed')) }).filter(
      ({ threadId }) => threadId === 'q-gone',
    ),
  ]);
  await row('Q gone').click();
  await expect.poll(() => noticesSaying(COULD_NOT_OPEN)).toBe(2);
  await expectPanelAsItWas();

  opened.answerPlaces('host-gone');
  await row('Q old').click();
  await expect.poll(() => noticesSaying(COULD_NOT_OPEN)).toBe(3);
  await expectPanelAsItWas();
  await leaveHistory();
  expect(shownTabs()).toEqual(['P notes']);
  await expect.element(tab('P notes')).toHaveAttribute('aria-selected', 'true');
});

test("chats started in Q by another window open and are renamed here when this window already holds Q, and Q's tabs stay when its agent host restarts", async () => {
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
  await rename('Q ended', 'Q renamed');
  await expect
    .poll(() => opened.servers.q.threads.find(({ threadId }) => threadId === 'q-ended')?.title)
    .toBe('Q renamed');
  await expect.element(row('Q renamed')).toBeVisible();
  expect(opened.openedPlaces()).toEqual([Q_HOST]);
  await leaveHistory();

  await opened.restartAgentHost('q');
  await expect
    .poll(() => opened.servers.q.openSocketUrls())
    .toEqual([expect.stringContaining('token=fixture-1')]);
  await expect.element(tab('Q elsewhere')).toHaveAttribute('aria-selected', 'true');
  await tab('Q old').click();
  await expect.element(panel('Q old').getByText('Answered in Q old')).toBeVisible();
  expect(shownTabs()).toEqual(['P notes', 'Q old', 'Q elsewhere']);
  expect(shownNoticeCards()).toEqual([]);
});

test("Q's chats open again from Chat history after Q's address could not be found once", async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const agentTabs = await rememberedWithQChats('q-plans');
  mainListsChats(listOf(WORLD));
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

test('a reload brings back only the chat opened from Chat history, and going to Q then shows every open chat of Q', async () => {
  const after = await openTwoBrainsAndHome(WORLD, {
    agentTabs: await rememberedWithQChats('q-plans'),
    listsEveryBrain: true,
  });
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
  await openTwoBrainsAndHome(
    {
      ...WORLD,
      p: {
        ...chats(thread('p-chat', 'P notes', 'closed')),
        savedTabs: ['p-chat'],
        panelOpen: true,
      },
    },
    { agentTabs: await rememberedWithQChats('q-plans'), listsEveryBrain: true },
  );
  await expect.poll(shownTabs).toEqual(['P notes', 'Q plans']);
  await expect.element(tab('Q plans')).toHaveAttribute('aria-selected', 'true');
  await expect.element(panel('Q plans').getByText('Answered in Q plans')).toBeVisible();
});

test("a closed chat of Q opened from Chat history comes back after a reload, and Q's saved tabs neither open beside it nor keep Q held once it closes", async () => {
  const after = await openTwoBrainsAndHome(
    {
      ...WORLD,
      q: {
        ...chats(
          thread('q-old', 'Q old', 'closed'),
          thread('q-saved', 'Q saved', 'closed'),
          thread('q-other', 'Q other', 'open'),
        ),
        savedTabs: ['q-saved', 'q-other'],
        reachedTabs: ['q-old'],
      },
    },
    { agentTabs: await rememberedWithQChats('q-old'), listsEveryBrain: true },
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

test('a picked chat of Q closed after a reload stays closed when the window goes to Q, which has no tabs of its own', async () => {
  const after = await openTwoBrainsAndHome(
    {
      ...WORLD,
      q: {
        ...chats(thread('q-old', 'Q old', 'closed'), thread('q-saved', 'Q saved', 'closed')),
        reachedTabs: ['q-old', 'q-saved'],
      },
    },
    { agentTabs: await rememberedWithQChats('q-old', 'q-saved'), listsEveryBrain: true },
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

test("two of Q's chats renamed one right after the other both reach Q", async () => {
  const opened = await openHistoryOnP(
    {},
    {
      ...WORLD,
      q: chats(thread('q-old', 'Q old', 'closed'), thread('q-saved', 'Q saved', 'closed')),
    },
  );
  const release = opened.holdPlaces();
  for (const title of ['Q old', 'Q saved']) {
    await rename(title, `${title} renamed`);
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

test("a name too long for Q's chat ends up as the name Q gave it, given twice while the chat is closed and once while it is open as a tab here", async () => {
  const opened = await openHistoryOnP();
  await rename('Q old', LONG_NAME);
  await expect.element(row(NAME_Q_KEEPS)).toBeVisible();
  mainListsChats(listOf({ ...WORLD, q: chats(...opened.servers.q.threads) }));

  await rename(NAME_Q_KEEPS, LONG_NAME);
  await expect.poll(() => framesTo(opened.servers.q, 'rename')).toHaveLength(2);
  await expect.element(row(NAME_Q_KEEPS)).toBeVisible();

  await row(NAME_Q_KEEPS).click();
  await expect.element(tab(NAME_Q_KEEPS.slice(0, -1))).toHaveAttribute('aria-selected', 'true');
  await openHistory();
  await rename(NAME_Q_KEEPS, LONG_NAME);
  await expect.poll(() => framesTo(opened.servers.q, 'rename')).toHaveLength(3);
  await expect.element(row(NAME_Q_KEEPS)).toBeVisible();
  expect(shownNoticeCards()).toEqual([]);
});

test("a closed chat of P renamed and then deleted here shows its new name, then stays gone, before the computer's list catches up, and the list follows what another window does to P's chats", async () => {
  const p = [
    ...WORLD.p.threads,
    thread('p-old', 'P old', 'closed'),
    thread('p-kept', 'P kept', 'closed'),
    thread('p-gone', 'P gone', 'closed'),
  ];
  const opened = await openHistoryOnP({}, { ...WORLD, p: chats(...p) });
  await rename('P old', 'P renamed');
  await expect.element(row('P renamed')).toBeVisible();

  await expect.element(await deleteAfterAsking('P renamed')).not.toBeInTheDocument();
  await expect.element(row('P gone')).toBeVisible();
  await expect.element(row('P (old|renamed)')).not.toBeInTheDocument();

  const elsewhere = thread('p-elsewhere', 'P elsewhere', 'closed');
  opened.servers.p.startedElsewhere(elsewhere);
  mainListsChats(
    listOf({
      ...WORLD,
      p: chats(...WORLD.p.threads, thread('p-kept', 'P called this there', 'closed'), elsewhere),
    }),
  );
  await expect.element(row('P called this there')).toBeVisible();
  await expect.element(row('P gone')).not.toBeInTheDocument();
  await row('P elsewhere').click();
  await expect.element(tab('P elsewhere')).toHaveAttribute('aria-selected', 'true');
  await expect.element(history()).not.toBeInTheDocument();
  expect(shownNoticeCards()).toEqual([]);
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

test('from a Cloud workspace, showing all workspaces lists the brains on this computer, and a chat of one opens beside the page and takes a reply', async () => {
  const listed = listOf(WORLD).map(
    (chat): OkAgentChat =>
      chat.brain === BRAIN_OF.p ? { ...chat, brain: { kind: 'cloud', brainId: CLOUD_P_ID } } : chat,
  );
  mainListsChats(listed);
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
    .poll(() => promptsTo(opened.servers.q))
    .toEqual([{ threadId: 'q-plans', content: 'hello Q from Cloud' }]);
  expect(promptsTo(opened.servers.p)).toEqual([]);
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
    .poll(() => promptsTo(opened.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'hello P from this computer' }]);
  expect(promptsTo(opened.servers.q)).toEqual([]);
  expect(window.location.pathname).toBe(path);

  await link.click();
  await opened.arrived('p');
  await expect
    .element(page.getByRole('treeitem', { name: 'P doc.md' }))
    .toHaveAttribute('aria-selected', 'true');
});

test("choosing This brain lists only the shown brain's chats, and still counts a chat of Q that needs you", async () => {
  mainListsChats(
    listOf(WORLD).map((chat) =>
      chat.threadId === 'q-plans' ? { ...chat, status: 'awaiting_permission' as const } : chat,
    ),
  );
  await openTwoBrainsAndHome(WORLD, { listsEveryBrain: true });
  await agentsButton('Agents, 1 chat needs you').click();
  await openHistory();
  await expect.element(row('Q plans')).toBeVisible();

  await showChatsFrom('This brain');

  await expect.element(row('Q plans')).not.toBeInTheDocument();
  await expect.element(row('P notes')).toBeVisible();
  await expect.element(agentsButton('Agents, 1 chat needs you')).toBeVisible();
});
