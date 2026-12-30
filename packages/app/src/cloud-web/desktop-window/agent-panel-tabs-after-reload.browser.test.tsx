import type { OkAgentPanelTabs } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { paneButton } from '@/components/pane-window.test-helper';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { queryClient } from '@/lib/data/query-client';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import type { BrainThreadServer } from './brain-thread-server.test-helper';
import {
  brainNameOf,
  chatComposer,
  chatOf,
  chatPanel,
  chatsWith,
  chatTab,
  dropFileOnChat,
  EVERY_PLACE,
  forgetAgentsBetweenTests,
  holdRestoreDeadlines,
  newChatTab,
  opsTo,
  promptsTo,
  recordOf,
  reportedWindowTabs,
  shownTabOrder,
  subscribedThreads,
  tabsRememberedAfterLeaving,
  threadOf,
  withNoGuest,
  withTabs,
} from './held-chats.test-helper';
import {
  HOME_HOST,
  openTwoBrainsAndHome,
  P_HOST,
  Q_HOST,
  type TwoBrainsAndHomeOptions,
} from './two-brains-and-home.test-helper';

forgetAgentsBetweenTests();

const P_ARCHIVED = threadOf('p', {
  threadId: 'p-archived',
  title: 'P archived',
  createdAt: 2,
  lastActivityAt: 2,
  archived: true,
});

function archivedTab() {
  return page.getByRole('tab', { name: /^P archived\b/ });
}

function withTabsOfP(tabs: OkAgentPanelTabs, threadIds: readonly string[]): OkAgentPanelTabs {
  const chats = [
    ...threadIds.map((threadId) => ({ host: P_HOST, threadId })),
    { host: Q_HOST, threadId: 'q-chat' },
  ];
  return withTabs(tabs, chats, chats[0]);
}

function withSavedTabs(savedTabsOfP: readonly string[]) {
  return {
    ...EVERY_PLACE,
    p: { ...chatsWith(chatOf('p'), P_ARCHIVED), savedTabs: savedTabsOfP },
    q: { ...chatOf('q'), savedTabs: ['q-chat'] },
  };
}

function withEveryBrainNamed(tabs: OkAgentPanelTabs, brain: string): OkAgentPanelTabs {
  const record = recordOf(tabs);
  return {
    ...tabs,
    record: {
      ...record,
      places: record.places.map((place) => ({ ...place, label: { ...place.label, brain } })),
    },
  };
}

async function reloadedOnQ(
  options: TwoBrainsAndHomeOptions,
  chats: Parameters<typeof openTwoBrainsAndHome>[0] = EVERY_PLACE,
) {
  const after = await openTwoBrainsAndHome(chats, {
    agentTabs: await tabsRememberedAfterLeaving('p'),
    ...options,
    start: 'q',
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  return after;
}

test("after a reload on Q, P's tab is back in its place, labelled and active, and a message with a file sent from it reaches P's chat through P's own address", async () => {
  const window = await reloadedOnQ(
    {},
    {
      ...EVERY_PLACE,
      p: { ...EVERY_PLACE.p, threads: [threadOf('p', { promptCapabilities: { image: true } })] },
    },
  );
  await expect.poll(shownTabOrder).toEqual(['p', 'q']);
  await expect.poll(() => [brainNameOf('p'), brainNameOf('q')]).toEqual(['P', 'Q']);
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  expect(new Set(window.chatAddressRequests().filter((host) => host !== 'shown'))).toEqual(
    new Set([P_HOST]),
  );

  dropFileOnChat('p', 'p-shot.png');
  await expect
    .element(chatPanel('p').getByRole('button', { name: 'Remove p-shot.png' }))
    .toBeVisible();
  await chatComposer('p').click();
  await userEvent.keyboard('look at this{Enter}');
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'look at this' }]);
  expect(window.servers.p.received().filter((frame) => frame.op === 'prompt')).toMatchObject([
    { attachments: [{ kind: 'image', mimeType: 'image/png', name: 'p-shot.png' }] },
  ]);
  await expect
    .poll(() => window.attachmentDrafts())
    .toContainEqual({ place: 'p', threadId: 'p-chat', files: ['p-shot.png'] });
  expect(promptsTo(window.servers.q)).toEqual([]);
});

test("after a reload on a Cloud brain P, Q's tab changes from its remembered name to the one in this computer's list of brains", async () => {
  const remembered = await tabsRememberedAfterLeaving('q', { pInCloud: true });
  const listed = Promise.withResolvers<void>();
  onTestFinished(() => listed.resolve());
  await openTwoBrainsAndHome(EVERY_PLACE, {
    start: 'p',
    agentTabs: withEveryBrainNamed(remembered, 'Old name'),
    pInCloud: true,
    brainsListed: listed.promise,
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => brainNameOf('q')).toBe('Old name');

  listed.resolve();

  await expect.poll(() => brainNameOf('q')).toBe('Q');
});

test("after a reload on P, the window's tabs come back in the order they had, P's between two of Q's", async () => {
  const remembered = withTabs(
    await tabsRememberedAfterLeaving('p'),
    [
      { host: Q_HOST, threadId: 'q-chat' },
      { host: P_HOST, threadId: 'p-chat' },
      { host: Q_HOST, threadId: 'q-second' },
    ],
    undefined,
  );
  await openTwoBrainsAndHome(
    {
      ...EVERY_PLACE,
      q: chatsWith(chatOf('q'), threadOf('q', { threadId: 'q-second', title: 'Q plans, second' })),
    },
    { agentTabs: remembered },
  );
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.poll(shownTabOrder).toEqual(['q', 'p', 'q']);
  expect(brainNameOf('p')).toBe('P');
});

test("after a sign-out reload lands on This Mac's Home, P's and Q's chats are watched again and their tabs come back", async () => {
  const after = await openTwoBrainsAndHome(EVERY_PLACE, {
    start: 'doorway',
    agentTabs: await tabsRememberedAfterLeaving('p'),
  });
  await expect.poll(() => subscribedThreads(after.servers.p)).toContain('p-chat');
  await expect.poll(() => subscribedThreads(after.servers.q)).toContain('q-chat');

  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(chatTab('q')).toBeVisible();
  expect(opsTo(after.servers.p, 'unsubscribe', 'close')).toEqual([]);
  expect(opsTo(after.servers.q, 'unsubscribe', 'close')).toEqual([]);
});

test("closing P's archived tab while Q is shown saves P's tabs without it, and the window no longer remembers it", async () => {
  const bothOpen = withTabsOfP(await tabsRememberedAfterLeaving('p'), ['p-chat', 'p-archived']);
  const window = await openTwoBrainsAndHome(withSavedTabs(['p-chat', 'p-archived']));
  await paneButton('Agents').click();
  await expect.element(archivedTab()).toBeVisible();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => window.reportedTabs().at(-1)).toEqual(bothOpen);

  await page.getByRole('button', { name: /^Close P archived/ }).click();

  await expect.element(archivedTab()).not.toBeInTheDocument();
  await expect.poll(() => window.savedTabOrders('p').at(-1)).toEqual(['p-chat']);
  await expect
    .poll(() => reportedWindowTabs(window)?.order)
    .toEqual([`${P_HOST}\np-chat`, `${Q_HOST}\nq-chat`]);
});

test("after a reload on Q, P's archived chat that was open as a tab comes back from P's own saved tabs", async () => {
  await reloadedOnQ(
    {
      agentTabs: withTabsOfP(await tabsRememberedAfterLeaving('p'), ['p-chat', 'p-archived']),
    },
    withSavedTabs(['p-chat', 'p-archived']),
  );
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(archivedTab()).toBeVisible();
});

test("after a reload on Q, P's only tab, an archived chat, comes back when P's chat list arrives before P's saved tabs are read", async () => {
  const remembered = withTabsOfP(await tabsRememberedAfterLeaving('p'), ['p-archived']);
  const after = await reloadedOnQ(
    { agentTabs: remembered },
    {
      ...EVERY_PLACE,
      p: {
        threads: [P_ARCHIVED],
        transcripts: { 'p-archived': [] },
        savedTabs: ['p-archived'],
        dockReads: 'held',
      },
    },
  );
  await expect.poll(() => opsTo(after.servers.p, 'list').length).toBeGreaterThan(0);
  const pinOfP =
    recordOf(remembered).places.find(({ host }) => host === P_HOST)?.pin ??
    expect.unreachable('The window remembered no place of P');
  const pClient = getAgentThreadClient(pinOfP.shown, pinOfP.view);
  await expect
    .poll(() => pClient.getListStatus() === 'loaded' || pClient.getThreadScope() === null)
    .toBe(true);

  after.releaseDockReads();

  await expect.element(archivedTab()).toBeVisible();
  await expect.poll(() => reportedWindowTabs(after)?.held).toEqual([P_HOST, Q_HOST]);
  expect(reportedWindowTabs(after)?.order).toContain(`${P_HOST}\np-archived`);
  expect(after.reportedTabs().every((tabs) => tabs.held.includes(P_HOST))).toBe(true);
});

async function emptyQWaitingForP() {
  const saved = await tabsRememberedAfterLeaving('p');
  const chat = { host: P_HOST, threadId: 'p-chat' };
  const { count, expire } = holdRestoreDeadlines();
  const after = await openTwoBrainsAndHome(
    { ...EVERY_PLACE, q: { threads: [], panelOpen: true } },
    { start: 'q', agentTabs: withTabs(saved, [chat], chat), holdChatAddress: 'p' },
  );
  await expect.poll(() => after.chatAddressRequests()).toContain(P_HOST);
  await expect.poll(() => getAgentThreadClient().getListStatus()).toBe('loaded');
  await expect.poll(() => queryClient.getQueryData(DEVICE_SETTINGS_KEY)).toBeDefined();
  const startChat = page.getByRole('button', { name: 'New chat', exact: true });
  await expect.element(startChat).toBeVisible();
  await expect.poll(() => [count() > 0, count(9_000) > 0]).toEqual([true, true]);
  return { after, expire, startChat };
}

function fillWithChats(server: BrainThreadServer): void {
  for (let id = 0; id < server.maxThreads; id++)
    server.startedElsewhere(threadOf('q', { threadId: `elsewhere-${id}` }));
}

test("empty Q shows progress until P's chat returns without opening another", async () => {
  const { after, expire } = await emptyQWaitingForP();
  expect(opsTo(after.servers.q, 'create')).toEqual([]);
  expire(RESTORE_SETTLE_TIMEOUT_MS);
  await expect
    .element(page.getByRole('status').filter({ hasText: 'Loading agents' }))
    .toBeVisible();

  after.releaseChatAddress();

  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  expect(opsTo(after.servers.q, 'create')).toEqual([]);
});

test('if P stays silent, Q opens one chat without taking the keyboard from the page', async () => {
  const { after, expire } = await emptyQWaitingForP();
  await page.getByRole('link', { name: /^Q roadmap/ }).click();
  await page.getByText('The text of Q roadmap.md').click();
  await userEvent.keyboard('first');
  const editor = document.activeElement;
  expect(editor?.textContent).toContain('first');
  expire(RESTORE_SETTLE_TIMEOUT_MS);
  expect(opsTo(after.servers.q, 'create')).toEqual([]);

  expire(9_000);
  await expect.element(newChatTab()).toBeVisible();
  expect(opsTo(after.servers.q, 'create')).toEqual(['create']);
  expect(editor).toHaveFocus();
  await userEvent.keyboard(' second');
  expect(editor?.textContent).toContain('first second');
});

test('a failed New chat while P reconnects offers an immediate retry on Q', async () => {
  const { after, startChat } = await emptyQWaitingForP();
  const server = after.servers.q;
  fillWithChats(server);
  await startChat.click();
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect.element(retry).toBeVisible();
  expect(opsTo(server, 'create')).toEqual(['create']);
  server.endThreads();
  await retry.click();
  await expect.element(newChatTab()).toBeVisible();
  expect(opsTo(server, 'create')).toEqual(['create', 'create']);
});

test.for(['manual', 'automatic'] as const)(
  "P is selected on return and the draft in Q's %s chat survives",
  async (opening) => {
    const { after, expire, startChat } = await emptyQWaitingForP();
    if (opening === 'manual') await startChat.click();
    else {
      expire(RESTORE_SETTLE_TIMEOUT_MS);
      expire(9_000);
    }
    const composer = page.getByRole('textbox', { name: /^Message Claude/ });
    await composer.click();
    await userEvent.keyboard('unfinished');

    after.releaseChatAddress();
    await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
    await newChatTab().click();
    await expect.element(composer).toHaveTextContent('unfinished');
  },
);

test("P's surviving chat stays selected from empty Q to Home when the remembered chat is gone", async () => {
  const saved = await tabsRememberedAfterLeaving('p');
  const gone = { host: P_HOST, threadId: 'gone' };
  const agentTabs = withTabs(saved, [gone, { host: P_HOST, threadId: 'p-chat' }], gone);
  const after = await openTwoBrainsAndHome(
    { ...EVERY_PLACE, q: { threads: [] } },
    { start: 'q', agentTabs },
  );
  await expect.poll(() => reportedWindowTabs(after)?.order).toEqual([`${P_HOST}\np-chat`]);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  expect(opsTo(after.servers.q, 'create')).toEqual([]);
  await chatComposer('p').fill('still here');
  await after.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatComposer('p')).toHaveTextContent('still here');
});

test('a returned tab and the reason of a failed New chat are there while the selected Home chat stays silent past the deadline', async () => {
  const before = await openTwoBrainsAndHome(EVERY_PLACE, { start: 'p' });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await before.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await before.goTo('q');
  await expect.poll(() => reportedWindowTabs(before)?.chats.length).toBe(3);
  const saved = before.reportedTabs().at(-1) ?? expect.unreachable('No tabs saved');
  await before.close();

  const home = { host: HOME_HOST, threadId: 'home-chat' };
  const agentTabs = withTabs(saved, [home, { host: P_HOST, threadId: 'p-chat' }], home);
  const { expire } = holdRestoreDeadlines();
  const after = await openTwoBrainsAndHome(
    { ...EVERY_PLACE, q: { threads: [], panelOpen: true } },
    { start: 'q', agentTabs, holdChatAddress: 'home' },
  );
  await expect.element(chatTab('p')).toBeVisible();
  expire(9_000);
  await expect
    .element(page.getByRole('status').filter({ hasText: 'Loading agents' }))
    .toBeVisible();
  expect(opsTo(after.servers.q, 'create')).toEqual([]);
  fillWithChats(after.servers.q);
  await page
    .getByRole('button', { name: /^New .*chat$/ })
    .first()
    .click();
  await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
});

test("empty Q waits for both of P's tabs before choosing the first one", async () => {
  const agentTabs = withNoGuest(
    withTabsOfP(await tabsRememberedAfterLeaving('p'), ['p-chat', 'p-archived']),
  );
  const chats = withSavedTabs(['p-archived', 'p-chat']);
  const { count } = holdRestoreDeadlines();
  const after = await openTwoBrainsAndHome(
    { ...chats, p: { ...chats.p, dockReads: 'held' }, q: { threads: [], panelOpen: true } },
    { start: 'q', agentTabs },
  );
  await expect.element(chatTab('p')).toBeVisible();
  expect(count()).toBeGreaterThan(0);
  await expect
    .element(page.getByRole('status').filter({ hasText: 'Loading agents' }))
    .toBeVisible();
  after.releaseDockReads();
  await expect.element(archivedTab()).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByRole('tabpanel', { name: /^P archived/ })).toBeVisible();
});

test("a reload on Q while P's tab is still reconnecting keeps P's tab, its place in the order and its selection in what the window remembers", async () => {
  const { expire } = holdRestoreDeadlines();
  const after = await reloadedOnQ({ holdChatAddress: 'p' });
  await expect.poll(() => after.chatAddressRequests()).toContain(P_HOST);
  expire(9_000);
  expect(reportedWindowTabs(after)?.guest).toBe(`${P_HOST}\np-chat`);
  after.releaseChatAddress();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => reportedWindowTabs(after)?.guest).toBe(`${P_HOST}\np-chat`);

  expect(after.reportedTabs().map((tabs) => tabs.chats.map((chat) => chat.threadId))).toEqual(
    after.reportedTabs().map(() => ['p-chat', 'q-chat']),
  );
});

test("a chat started on Q after a reload, while P's chat address has not answered, is remembered with P's chat still in what the window remembers, and P's chat asked for meanwhile is selected once it returns", async () => {
  const after = await reloadedOnQ({
    agentTabs: withNoGuest(await tabsRememberedAfterLeaving('p')),
    holdChatAddress: 'p',
  });
  await expect.poll(() => after.chatAddressRequests()).toContain(P_HOST);

  await page
    .getByRole('button', { name: /^New .*chat$/ })
    .first()
    .click();
  await expect.poll(() => opsTo(after.servers.q, 'create')).toEqual(['create']);

  await expect
    .poll(() => reportedWindowTabs(after)?.chats.map((chat) => chat.host))
    .toEqual([P_HOST, Q_HOST, Q_HOST]);
  expect(reportedWindowTabs(after)?.chats.slice(0, 2)).toEqual([
    { host: P_HOST, threadId: 'p-chat' },
    { host: Q_HOST, threadId: 'q-chat' },
  ]);
  expect(reportedWindowTabs(after)?.held).toEqual([P_HOST, Q_HOST]);

  after.openHeldChat({ host: P_HOST, threadId: 'p-chat' });
  after.releaseChatAddress();

  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(globalThis.location.pathname).toBe(after.paths.q);
});

test("a reload on Q while P's chat address is refused keeps P's chat in what the window remembers, and P's tab returns once P's address answers", async () => {
  const after = await reloadedOnQ({ refuseHeldChatAddress: 'p' });
  await expect.poll(() => after.chatAddressRequests()).toContain(P_HOST);
  await expect.poll(() => after.reportedTabs().length).toBeGreaterThan(0);
  expect(reportedWindowTabs(after)?.held).toEqual([P_HOST, Q_HOST]);
  expect(reportedWindowTabs(after)?.chats).toEqual([
    { host: P_HOST, threadId: 'p-chat' },
    { host: Q_HOST, threadId: 'q-chat' },
  ]);

  after.answerHeldChatAddress();
  await after.restartAgentHost('p');

  await expect.element(chatTab('p')).toBeVisible();
  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
});
