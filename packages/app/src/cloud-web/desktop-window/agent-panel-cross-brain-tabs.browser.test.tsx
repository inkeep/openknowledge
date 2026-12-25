import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkAgentPanelTabs } from '@inkeep/openknowledge-core/desktop-bridge';
import { act } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { paneButton } from '@/components/pane-window.test-helper';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { accessFromCapabilities, setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { type PaneVisibilityRequest, paneVisibilityStore } from '@/lib/pane-visibility-store';
import type { PinnedPlace } from '@/lib/pinned-place';
import { textMeasurement } from '../../../tests/foundation/theme-contrast.test-helper';
import type { BrainThreadServer } from './brain-thread-server.test-helper';
import { DESKTOP_WINDOW_PLATFORM } from './desktop-window.test-helper';
import {
  CHAT_AGENT,
  type ChatPlace,
  CLOUD_P_ID,
  openTwoBrainsAndHome,
  P_HOST,
  P_ID,
  type PlaceChats,
  Q_HOST,
  type TwoBrainsAndHome,
  type TwoBrainsAndHomeOptions,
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

const TITLES: Readonly<Record<ChatPlace, string>> = {
  p: 'P notes',
  q: 'Q plans',
  home: 'Home ideas',
};

function chatOf(
  place: ChatPlace,
  status: ThreadInfo['status'] = 'ready',
  transcript: readonly ThreadEvent[] = [
    { kind: 'user_message', content: `${place} question`, ts: 10 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `${place} answer` },
      },
      ts: 11,
    },
  ],
): PlaceChats {
  const thread: ThreadInfo = {
    threadId: `${place}-chat`,
    agent: CHAT_AGENT,
    title: TITLES[place],
    status,
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: transcript.length - 1,
    archived: false,
  };
  return { threads: [thread], transcripts: { [thread.threadId]: transcript } };
}

const EVERY_PLACE = { p: chatOf('p'), q: chatOf('q'), home: chatOf('home') };

function chatTab(place: ChatPlace) {
  return page.getByRole('tab', { name: new RegExp(`^${TITLES[place]}\\b`) });
}

function chatPanel(place: ChatPlace) {
  return page.getByRole('tabpanel', { name: new RegExp(`^${TITLES[place]}\\b`) });
}

function chatComposer(place: ChatPlace) {
  return chatPanel(place).getByRole('textbox', { name: /^Message Claude/ });
}

function brainNameOf(place: ChatPlace): string | null {
  return chatTab(place).element().querySelector('[data-tab-brain]')?.textContent?.trim() ?? null;
}

function brainOf(place: ChatPlace): Element {
  const brain = chatTab(place).element().querySelector('[data-tab-brain]');
  if (brain === null) throw new Error(`The ${place} tab names no brain`);
  return brain;
}

interface ReportedRecord {
  readonly order: readonly string[];
  readonly guest: string | null;
  readonly places: readonly {
    readonly host: string;
    readonly label: { readonly brain: string };
    readonly pin: Omit<PinnedPlace, 'live'>;
  }[];
}

function recordOf(tabs: OkAgentPanelTabs): ReportedRecord {
  return tabs.record as ReportedRecord;
}

function reportedWindowTabs(window: { reportedTabs: () => readonly OkAgentPanelTabs[] }) {
  const last = window.reportedTabs().at(-1);
  if (last === undefined) return null;
  const record = recordOf(last);
  return {
    held: last.held,
    chats: last.chats,
    order: record.order,
    guest: record.guest,
    places: record.places.map((place) => [place.host, place.label.brain]),
  };
}

function lastReport(window: TwoBrainsAndHome): OkAgentPanelTabs {
  return window.reportedTabs().at(-1) ?? expect.unreachable('The window reported no tabs');
}

const reportsOfRealWindows = new Map<string, OkAgentPanelTabs>();

async function tabsRememberedAfterLeaving(
  left: 'p' | 'q',
  { pInCloud = false }: Pick<TwoBrainsAndHomeOptions, 'pInCloud'> = {},
): Promise<OkAgentPanelTabs> {
  const scene = `${left}, P in the Cloud: ${pInCloud}`;
  const reported = reportsOfRealWindows.get(scene);
  if (reported !== undefined) return structuredClone(reported);
  const shown = left === 'p' ? 'q' : 'p';
  const window = await openTwoBrainsAndHome(EVERY_PLACE, { start: left, pInCloud });
  await paneButton('Agents').click();
  await expect.element(chatTab(left)).toBeVisible();
  await window.goTo(shown);
  await expect.element(chatTab(shown)).toBeVisible();
  await expect
    .poll(() =>
      window
        .reportedTabs()
        .at(-1)
        ?.chats.map((chat) => chat.threadId),
    )
    .toEqual([`${left}-chat`, `${shown}-chat`]);
  await expect
    .poll(() => reportedWindowTabs(window)?.guest)
    .toMatch(new RegExp(`\\n${left}-chat$`));
  const tabs = structuredClone(lastReport(window));
  await window.close();
  reportsOfRealWindows.set(scene, tabs);
  return structuredClone(tabs);
}

function withNoGuest(tabs: OkAgentPanelTabs): OkAgentPanelTabs {
  return { ...tabs, record: { ...recordOf(tabs), guest: null } };
}

function withTabsOfP(tabs: OkAgentPanelTabs, threadIds: readonly string[]): OkAgentPanelTabs {
  const chats = [
    ...threadIds.map((threadId) => ({ host: P_HOST, threadId })),
    { host: Q_HOST, threadId: 'q-chat' },
  ];
  const order = chats.map(({ host, threadId }) => `${host}\n${threadId}`);
  return { ...tabs, chats, record: { ...recordOf(tabs), order, guest: order[0] } };
}

function withNoFolders(tabs: OkAgentPanelTabs): OkAgentPanelTabs {
  const record = recordOf(tabs);
  return {
    ...tabs,
    record: {
      ...record,
      places: record.places.map((place) => ({ ...place, pin: { ...place.pin, brain: null } })),
    },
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

function shownTabOrder(): readonly (ChatPlace | null)[] {
  return Array.from(document.querySelectorAll('[role="tab"]'))
    .filter((tab) => tab.checkVisibility() && tab.closest('[inert],[aria-hidden="true"]') === null)
    .map((tab) => {
      const text = tab.textContent ?? '';
      return text.includes(TITLES.p) ? 'p' : text.includes(TITLES.q) ? 'q' : null;
    });
}

const PRIMARY = DESKTOP_WINDOW_PLATFORM === 'darwin' ? 'Meta' : 'Control';

function pressWithPrimary(keys: string) {
  return userEvent.keyboard(`{${PRIMARY}>}${keys}{/${PRIMARY}}`);
}

function stripRowHeight(): number | undefined {
  return chatTab('p').element().closest('[data-terminal-tab-row]')?.getBoundingClientRect().height;
}

function promptsTo(
  server: BrainThreadServer,
): readonly { readonly threadId: string; readonly content: string }[] {
  return server
    .received()
    .flatMap((frame) =>
      frame.op === 'prompt' ? [{ threadId: frame.threadId, content: frame.content }] : [],
    );
}

function attachedPathsTo(
  server: BrainThreadServer,
): readonly { readonly threadId: string; readonly paths: readonly (string | undefined)[] }[] {
  return server.received().flatMap((frame) =>
    frame.op === 'prompt'
      ? [
          {
            threadId: frame.threadId,
            paths: (frame.attachments ?? []).map((part) => part.path),
          },
        ]
      : [],
  );
}

function opsTo(server: BrainThreadServer, ...ops: readonly string[]): readonly string[] {
  return server.received().flatMap((frame) => (ops.includes(frame.op) ? [frame.op] : []));
}

test("brain P's chat stays a tab on Q, with the brain named after the title on the tab's one line and in its tooltip, and on Home", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  expect(brainNameOf('p')).toBeNull();
  const stripHeight = stripRowHeight();
  const { width: tabWidth, height: tabHeight } = chatTab('p').element().getBoundingClientRect();

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.poll(() => brainNameOf('p')).toBe('P');
  expect(brainNameOf('q')).toBe('Q');
  await expect.element(chatTab('p')).toHaveAccessibleName(/^P notes ?, P ?, Ready/);
  await expect.element(chatTab('q')).toHaveAccessibleName(/^Q plans ?, Q ?, Ready/);
  expect(chatTab('p').element().getBoundingClientRect().width).toBe(tabWidth);
  expect(chatTab('p').element().getBoundingClientRect().height).toBe(tabHeight);
  expect(stripRowHeight()).toBe(stripHeight);
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(textMeasurement(brainOf('q')).ratio).toBeGreaterThanOrEqual(4.5);
  expect(textMeasurement(brainOf('p')).ratio).toBeGreaterThanOrEqual(4.5);
  await chatTab('p').hover();
  await expect
    .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
    .toMatch(/^P notesPReady/);

  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expect
    .poll(() => [brainNameOf('p'), brainNameOf('q'), brainNameOf('home')])
    .toEqual(['P', 'Q', 'Home']);
});

test("P's tab gets its brain's name when this computer's list of brains arrives after the window has gone to Q", async () => {
  const listed = Promise.withResolvers<void>();
  onTestFinished(() => listed.resolve());
  const window = await openTwoBrainsAndHome(EVERY_PLACE, { brainsListed: listed.promise });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  expect(brainNameOf('p')).toBe('');

  listed.resolve();

  await expect.poll(() => [brainNameOf('p'), brainNameOf('q')]).toEqual(['P', 'Q']);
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

test('on Home with P and Q held, every tab element id in the window names one tab, and renaming P from the strip returns focus to the tab on screen', async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expect.element(chatTab('p')).toBeVisible();

  const ids = Array.from(document.querySelectorAll('[role="tab"][id]'), (tab) => tab.id);
  expect(ids.length).toBeGreaterThanOrEqual(3);
  expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);

  await userEvent.dblClick(chatTab('p'));
  await userEvent.fill(page.getByTestId('terminal-tab-rename-input'), 'P renamed');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('tab', { name: /^P renamed\b/ })).toHaveFocus();
});

test("a message, rename and close from P's tab while Q is shown reach P's chat and never Q's", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();

  await chatComposer('p').click();
  await userEvent.keyboard('hello P from Q{Enter}');
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'hello P from Q' }]);

  await userEvent.dblClick(chatTab('p'));
  await userEvent.fill(page.getByTestId('terminal-tab-rename-input'), 'P renamed');
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() =>
      window.servers.p.received().flatMap((frame) => (frame.op === 'rename' ? [frame.title] : [])),
    )
    .toEqual(['P renamed']);

  await page.getByRole('button', { name: /^Close P renamed/ }).click();
  await expect.poll(() => opsTo(window.servers.p, 'close')).toEqual(['close']);
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
  expect(promptsTo(window.servers.q)).toEqual([]);
  expect(opsTo(window.servers.q, 'rename', 'close')).toEqual([]);
});

test("a problem report begun in P's chat keeps its text while the window moves to Q and after it is closed there", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  const reportFromP = async () => {
    await chatPanel('p')
      .getByRole('button', { name: /^Agent settings/ })
      .click();
    await page.getByTestId('agent-thread-report-problem').click();
  };
  const note = page.getByRole('textbox', { name: /what happened/i });
  await reportFromP();
  await note.fill('The P chat stopped answering');

  await window.goTo('q');
  await expect.element(note).toHaveValue('The P chat stopped answering');
  await userEvent.keyboard('{Escape}');
  await expect.element(note).not.toBeInTheDocument();

  await chatTab('p').click();
  await reportFromP();
  await expect.element(note).toHaveValue('The P chat stopped answering');
});

test("a message from P's tab while Q shows a page carries none of that page, while Q's own tab sends it", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await page.getByRole('link', { name: /^Q roadmap/ }).click();
  await chatTab('q').click();
  await expect.element(chatPanel('q').getByText('q answer')).toBeVisible();
  await expect.element(chatPanel('q').getByTestId('agent-thread-open-file')).toBeVisible();
  await expect
    .poll(() =>
      chatPanel('q')
        .getByTestId('agent-thread-open-file')
        .elements()
        .map((chip) => chip.textContent),
    )
    .toEqual(['Q roadmapCurrent page']);

  await chatComposer('q').click();
  await userEvent.keyboard('hello Q{Enter}');
  await expect
    .poll(() => attachedPathsTo(window.servers.q))
    .toEqual([{ threadId: 'q-chat', paths: ['Q roadmap.md'] }]);

  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  expect(chatPanel('p').getByTestId('agent-thread-open-file').query()).toBeNull();
  await chatComposer('p').click();
  await userEvent.keyboard('hello P from Q{Enter}');
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'hello P from Q' }]);
  expect(attachedPathsTo(window.servers.p)).toEqual([{ threadId: 'p-chat', paths: [] }]);
});

test("a permission answer and a stop from P's tab while Q is shown resolve P's turn", async () => {
  const asking = chatOf('p', 'awaiting_permission', [
    { kind: 'user_message', content: 'p question', ts: 10 },
    { kind: 'turn_started', ts: 11 },
    {
      kind: 'permission_request',
      requestId: 'p-request',
      toolCall: { toolCallId: 'p-call', title: 'Edit P notes', kind: 'edit' } as never,
      options: [{ optionId: 'p-allow', name: 'Allow', kind: 'allow_once' }],
      ts: 12,
    },
  ]);
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, p: asking });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();

  await chatPanel('p').getByRole('button', { name: 'Allow' }).click();
  await expect
    .poll(() =>
      window.servers.p
        .received()
        .flatMap((frame) => (frame.op === 'permission_response' ? [frame.requestId] : [])),
    )
    .toEqual(['p-request']);
  await chatPanel('p').getByRole('button', { name: /^Stop/ }).click();
  await expect.poll(() => opsTo(window.servers.p, 'cancel')).toEqual(['cancel']);
  expect(opsTo(window.servers.q, 'permission_response', 'cancel')).toEqual([]);
});

test("a form question P's chat asks while Q is shown is answered to P's chat", async () => {
  const working = chatOf('p', 'running', [
    { kind: 'user_message', content: 'p question', ts: 10 },
    { kind: 'turn_started', ts: 11 },
  ]);
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, p: working });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  window.servers.p.emit('p-chat', {
    kind: 'elicitation_request',
    requestId: 'p-form',
    message: 'Pick a P option',
    fields: [{ key: 'confirm', label: 'Go ahead in P?', required: true, kind: 'boolean' }],
    ts: 12,
  });

  await chatPanel('p').getByRole('button', { name: 'Submit', exact: true }).click();
  await expect
    .poll(() =>
      window.servers.p
        .received()
        .flatMap((frame) => (frame.op === 'elicitation_response' ? [frame.requestId] : [])),
    )
    .toEqual(['p-form']);
  expect(opsTo(window.servers.q, 'elicitation_response')).toEqual([]);
});

test("the new-tab button and Ask AI start chats on Q while P's tab is the active one", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');

  await page
    .getByRole('button', { name: /^New .*chat$/ })
    .first()
    .click();
  await expect.poll(() => opsTo(window.servers.q, 'create')).toEqual(['create']);
  await expect
    .element(page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`) }))
    .toHaveAttribute('aria-selected', 'true');

  await chatTab('p').click();
  requestActiveTerminalInput('explain this Q passage', { target: 'agents', submit: true });
  await expect.poll(() => opsTo(window.servers.q, 'create')).toEqual(['create', 'create']);
  expect(promptsTo(window.servers.p)).toEqual([]);
  expect(opsTo(window.servers.p, 'create')).toEqual([]);
});

async function selectQPage(window: TwoBrainsAndHome): Promise<void> {
  await window.goTo('q');
  await page.getByRole('link', { name: /^Q roadmap/ }).click();
  await page.getByText('The text of Q roadmap.md').tripleClick();
}

test("a question about Q's page that can't start a chat while only P's tab is open is back in its box, and gone once sent", async () => {
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, q: { threads: [] } });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await selectQPage(window);
  for (let started = 0; started < window.servers.q.maxThreads; started += 1)
    window.servers.q.startedElsewhere({
      ...chatOf('q').threads[0],
      threadId: `elsewhere-${started}`,
    });
  const box = page.getByRole('textbox', { name: 'Ask about this passage' });
  const askAi = () => window.desktop.sendMenuAction('toggle-agent-panel');

  askAi();
  await expect.element(box).toHaveFocus();
  await userEvent.keyboard('why this plan{Enter}');
  await expect.poll(() => opsTo(window.servers.q, 'create')).toEqual(['create']);
  await expect.element(page.getByText(/^Couldn't start the agent thread/)).toBeVisible();
  expect(page.getByRole('button', { name: 'Try again' }).query()).toBeNull();
  askAi();
  await expect.element(box).toHaveTextContent('why this plan');

  window.servers.q.endThreads();
  await box.click();
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`) }))
    .toHaveAttribute('aria-selected', 'true');
  askAi();
  await expect.element(box).toHaveTextContent('');
});

test('the Ask AI shortcut of someone who can only view the page adds the passage to the chat, with no box', async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await selectQPage(window);
  await chatTab('q').click();
  onTestFinished(() => act(() => setBrowserBrainEntryAccess(null)));
  act(() =>
    setBrowserBrainEntryAccess(accessFromCapabilities(brainPrincipalFor('viewer').capabilities)),
  );
  const passage = page.getByText('The text of Q roadmap.md');
  await expect
    .poll(() => passage.element().closest('.ProseMirror')?.getAttribute('contenteditable'))
    .toBe('false');
  await passage.tripleClick();

  window.desktop.sendMenuAction('toggle-agent-panel');

  await expect.element(chatPanel('q').getByText('The text of Q roadmap.md')).toBeVisible();
  expect(page.getByTestId('ask-ai-box').query()).toBeNull();
  expect(promptsTo(window.servers.q)).toEqual([]);
});

test("a chat with another agent started from P's tab while Q is shown opens on P and stays the selected tab", async () => {
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');

  await chatPanel('p')
    .getByRole('button', { name: /^Agent settings/ })
    .click();
  await page.getByTestId('agent-thread-agent-picker').click();
  await page
    .getByTestId('agent-thread-agent-menu')
    .getByRole('menuitemradio', { name: 'Codex' })
    .click();

  await expect.poll(() => opsTo(window.servers.p, 'create')).toEqual(['create']);
  const created = page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`) });
  await expect.element(created).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'false');
  expect(opsTo(window.servers.q, 'create')).toEqual([]);
});

test("closing Q's last tab while P's tab is still open on Q selects P's tab and shows its chat", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('q').click();
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('button', { name: /^Close Q plans/ }).click();

  await expect.element(chatTab('q')).not.toBeInTheDocument();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  await expect.element(chatTab('p')).toHaveFocus();
});

test("closing P's tab while Q's second chat is selected on Q keeps Q's second chat selected", async () => {
  const q = chatOf('q');
  const second = {
    ...chatOf('q').threads[0],
    threadId: 'q-second',
    title: 'Q second',
    createdAt: 2,
    lastActivityAt: 2,
  } as ThreadInfo;
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    q: { threads: [...q.threads, second], transcripts: { ...q.transcripts, 'q-second': [] } },
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  const secondTab = page.getByRole('tab', { name: /^Q second\b/ });
  await secondTab.click();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('button', { name: new RegExp(`^Close ${TITLES.p}`) }).click();

  await expect.poll(() => opsTo(window.servers.p, 'close')).toEqual(['close']);
  await expect.element(chatTab('p')).not.toBeInTheDocument();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'false');
});

test("closing brain P's last tab while Q is shown releases P from the window", async () => {
  const debug = vi.spyOn(console, 'debug');
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(chatTab('p')).toBeVisible();
  const places = () =>
    Array.from(
      document.querySelectorAll('[data-agent-panel-place]'),
      (group) => group.getAttribute('data-agent-panel-place')?.split('/')[0],
    );
  expect(places()).toEqual(['local', 'local']);

  await chatTab('p').hover();
  await page.getByRole('button', { name: /^Close P notes/ }).click();
  await expect.poll(() => opsTo(window.servers.p, 'close')).toEqual(['close']);
  await expect.poll(places).toEqual(['local']);
  await expect.element(chatTab('q')).toBeVisible();
  expect(brainNameOf('q')).toBeNull();
  const heldLines = debug.mock.calls
    .filter(([label]) => label === '[agent-panel] held brains')
    .map(([, line]) => line as { shown: string; held: readonly { host: string }[] })
    .map(({ shown, held }) => ({ shown, held: held.map(({ host }) => host) }));
  expect(heldLines.slice(-2)).toEqual([
    { shown: Q_HOST, held: [P_HOST, Q_HOST] },
    { shown: Q_HOST, held: [Q_HOST] },
  ]);
  expect(JSON.stringify(debug.mock.calls)).not.toMatch(/P doc|The text of/);
});

test("P's unsent first message and its typed reply stay in P's tab while Q is shown and after coming back", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  requestActiveTerminalInput('first for P', { target: 'agents', submit: true, newTab: true });
  await expect.poll(() => opsTo(window.servers.p, 'create')).toEqual(['create']);
  window.servers.p.emit('p-new-1', {
    kind: 'status',
    status: 'auth_required',
    detail: 'sign in required',
    failure: {
      reason: 'auth-required',
      agentMessage: 'Authentication required',
      authMethods: [{ id: 'login', name: 'Log in' }],
    },
    ts: 2,
  });
  const unsentText = () =>
    page.getByTestId('agent-thread-unsent-first-message').query()?.textContent ?? '';
  await expect.poll(unsentText).toContain('first for P');
  await page.getByRole('textbox', { name: /^Message Claude/ }).click();
  await userEvent.keyboard('typed for P');

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`) }).click();
  await expect.poll(unsentText).toContain('first for P');

  await window.goTo('p');
  await expect.poll(unsentText).toContain('first for P');
  await expect
    .poll(() => page.getByRole('textbox', { name: /^Message Claude/ }).element().textContent)
    .toBe('typed for P');
  expect(opsTo(window.servers.q, 'create', 'prompt')).toEqual([]);
});

test("P's tab while Q is shown offers none of Q's pages to mention, while Q's own tab does", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(page.getByRole('link', { name: /^Q roadmap/ })).toBeVisible();
  const mentionMenus = () =>
    Array.from(
      document.querySelectorAll('[data-suggestion-popup="composer-mention"]'),
      (menu) => menu.textContent?.trim() ?? '',
    );

  await chatTab('q').click();
  await chatComposer('q').click();
  await userEvent.keyboard('@roadm');
  await expect.poll(mentionMenus).toEqual([expect.stringMatching(/^Q roadmap/)]);
  await userEvent.keyboard('{Escape}');
  await expect.poll(mentionMenus).toEqual([]);

  await chatTab('p').click();
  await chatComposer('p').click();
  await userEvent.keyboard('@roadm');
  await expect.poll(() => chatComposer('p').element().textContent).toBe('@roadm');
  expect(mentionMenus()).toEqual([]);
});

test("commands P's agent announces while Q is shown are offered to a new chat on P, and to none on Q or Home", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const commands = page.getByRole('menuitem', { name: 'Commands', exact: true });
  const openAddMenu = async (composer: 'create-prompt-card' | 'home-composer') => {
    await page.getByTestId(composer).getByTestId('create-add-to-prompt').click();
    await expect
      .element(page.getByRole('menuitem', { name: 'Attach files', exact: true }))
      .toBeVisible();
  };
  const [chatOfP] = window.servers.p.threads;
  if (chatOfP === undefined) throw new Error('P has no chat');

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  window.servers.p.push({
    op: 'info',
    info: {
      ...chatOfP,
      availableCommands: [{ name: 'review', description: 'Review the page', input: null }],
    },
  });

  await window.goTo('p');
  await openAddMenu('create-prompt-card');
  await commands.click();
  await expect.element(page.getByTestId('composer-slash-menu')).toMatchTextContent('review');
  await userEvent.keyboard('{Escape}');

  await window.goTo('q');
  await openAddMenu('create-prompt-card');
  await expect.element(commands).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');

  await window.goTo('home');
  await openAddMenu('home-composer');
  await expect.element(commands).not.toBeInTheDocument();
});

test("a reply in P's tab while Q is shown links P's pages it names and none of Q's", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(page.getByRole('link', { name: /^Q roadmap/ })).toBeVisible();
  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();

  window.servers.p.emit('p-chat', {
    kind: 'session_update',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: ' See `P doc.md` and `Q roadmap.md` for more.' },
    },
    ts: 12,
  });

  await expect.element(chatPanel('p').getByText(/See/)).toBeVisible();
  await expect
    .element(chatPanel('p').getByTestId('agent-thread-doc-link').filter({ hasText: 'P doc.md' }))
    .toBeVisible();
  expect(
    Array.from(
      chatPanel('p').element().querySelectorAll('[data-testid="agent-thread-doc-link"]'),
      (link) => link.textContent,
    ),
  ).toEqual(['P doc.md']);
});

function chatLinkingPages(place: 'p' | 'q' = 'p'): PlaceChats {
  return chatOf(place, 'ready', [
    {
      kind: 'user_message',
      content: `${place} question`,
      attachments: ['P doc.md', 'Q roadmap.md'].map((path) => ({
        kind: 'project-file' as const,
        path,
        name: path,
      })),
      ts: 10,
    },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'See [P page](P%20doc.md) and [Q page](Q%20roadmap.md).' },
      },
      ts: 11,
    },
  ]);
}

function pageLinksInP(): readonly (string | null)[] {
  return Array.from(
    chatPanel('p')
      .element()
      .querySelectorAll('[data-testid="agent-thread-doc-link"], a[data-attachment-kind]'),
    (link) => link.textContent,
  );
}

function pageListingsOf(brainId: string) {
  return queryClient.getQueryCache().findAll({
    predicate: ({ queryKey }) =>
      queryKey.at(-1) === 'place-pages' && JSON.stringify(queryKey).includes(brainId),
  });
}

function pageListingReadsOf(brainId: string): readonly string[] {
  return [...new Set(pageListingsOf(brainId).map((query) => query.state.fetchStatus))];
}

function failedPageListingReadsOf(brainId: string): number {
  return pageListingsOf(brainId).reduce(
    (failures, query) => failures + query.state.fetchFailureCount,
    0,
  );
}

async function expectPShowsItsPage(window: TwoBrainsAndHome): Promise<void> {
  const { pathname } = new URL(window.paths.p, globalThis.location.origin);
  await expect
    .poll(() => decodeURIComponent(`${globalThis.location.pathname}${globalThis.location.hash}`))
    .toBe(pathname.startsWith('/acme/') ? `${pathname}~/P doc.md` : `${pathname}#/P doc.md`);
  await window.arrived('p');
}

async function expectPLinksItsPagesOnQ(window: TwoBrainsAndHome): Promise<void> {
  await expect.element(page.getByRole('link', { name: /^Q roadmap/ })).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByRole('link', { name: 'P page' })).toBeVisible();
  expect(pageLinksInP()).toEqual(['@P doc.md', 'P page']);
  expect(globalThis.location.pathname).toBe(window.paths.q);
}

async function expectPLinksItsOwnPageFromQ(window: TwoBrainsAndHome): Promise<void> {
  await expectPLinksItsPagesOnQ(window);

  await chatPanel('p').getByRole('link', { name: 'P page' }).click();
  await expectPShowsItsPage(window);

  await window.goTo('q');
  await chatTab('p').click();
  await chatPanel('p').getByRole('link', { name: '@P doc.md' }).click();
  await expectPShowsItsPage(window);
}

test("page links in a Cloud brain P's chat stay links to P's pages after the window goes to Q", async () => {
  const window = await openTwoBrainsAndHome(
    { ...EVERY_PLACE, p: chatLinkingPages() },
    { pInCloud: true },
  );
  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByRole('link', { name: 'P page' })).toBeVisible();

  await window.goTo('q');

  await expectPLinksItsPagesOnQ(window);
});

test.each([
  { where: 'on this computer', pInCloud: false },
  { where: 'in the Cloud', pInCloud: true },
])(
  "after a reload on Q, page links in the restored chat of brain P $where link P's pages before P is opened again, and one opens its page in P",
  async ({ pInCloud }) => {
    const remembered = await tabsRememberedAfterLeaving('p', { pInCloud });
    const after = await openTwoBrainsAndHome(
      { ...EVERY_PLACE, p: chatLinkingPages() },
      { start: 'q', agentTabs: remembered, pInCloud },
    );
    await paneButton('Agents').click();
    await expect.element(chatTab('p')).toBeVisible();

    await expectPLinksItsOwnPageFromQ(after);
  },
);

test('after a reload on Q, the restored chat of a Cloud brain P opened by another account asks nothing of P as that account', async () => {
  const remembered = JSON.stringify(await tabsRememberedAfterLeaving('p', { pInCloud: true }));
  const signedIn = `"accountId":"${SETTINGS_API_ACCOUNT.id}"`;
  expect(remembered).toContain(signedIn);

  const after = await openTwoBrainsAndHome(
    { ...EVERY_PLACE, p: chatLinkingPages() },
    {
      start: 'q',
      agentTabs: JSON.parse(remembered.replaceAll(signedIn, '"accountId":"user_before"')),
      pInCloud: true,
    },
  );
  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByText(/See/)).toBeVisible();
  await expect.poll(() => pageListingReadsOf(CLOUD_P_ID)).toEqual(['idle']);

  expect(pageLinksInP()).toEqual([]);
  expect(
    after.desktop.endpoint.requests
      .map((request) => request.url.pathname)
      .filter((path) => path.endsWith('/files')),
  ).toEqual([]);
});

async function reloadedOnQ(options: TwoBrainsAndHomeOptions = {}): Promise<TwoBrainsAndHome> {
  const agentTabs = options.agentTabs ?? (await tabsRememberedAfterLeaving('p'));
  return openTwoBrainsAndHome(
    { ...EVERY_PLACE, p: chatLinkingPages() },
    { ...options, start: 'q', agentTabs },
  );
}

test("after a reload on Q with the Agents panel closed, P's selected tab does not open brain P until the panel is shown", async () => {
  const window = await reloadedOnQ();
  await expect.poll(() => subscribedThreads(window.servers.p)).toContain('p-chat');
  await expect.poll(() => document.querySelector('[data-agent-guest-outlet]')).not.toBeNull();
  await expect.poll(() => pageListingReadsOf(P_ID)).toEqual(['idle']);
  expect(window.openedBrains()).toEqual(['q']);

  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByRole('link', { name: 'P page' })).toBeVisible();
  expect(window.openedBrains()).toEqual(['q', 'p']);
});

test("page links in P's restored chat appear after one failed answer to P's page listing", async () => {
  retryReadsAtOnce();
  await reloadedOnQ({ refusePListingOnce: true });
  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByRole('link', { name: 'P page' })).toBeVisible();
});

test("closing the Agents panel while P's failed page listing waits to be read again does not open brain P again", async () => {
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retryDelay: 60_000 },
  });
  onTestFinished(() => queryClient.setDefaultOptions(defaults));
  const window = await reloadedOnQ({ refusePListingOnce: true });
  await paneButton('Agents').click();
  await expect.poll(() => failedPageListingReadsOf(P_ID)).toBe(1);
  expect(window.openedBrains()).toEqual(['q', 'p']);

  await paneButton('Agents').click();
  await expect.poll(() => pageListingReadsOf(P_ID)).toEqual(['idle']);
  expect(window.openedBrains()).toEqual(['q', 'p']);

  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByRole('link', { name: 'P page' })).toBeVisible();
});

async function pWorksWhileQIsShown(
  options: TwoBrainsAndHomeOptions = {},
): Promise<TwoBrainsAndHome> {
  const working = chatOf('p', 'running', [
    { kind: 'user_message', content: 'p question', ts: 10 },
    { kind: 'turn_started', ts: 11 },
  ]);
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, p: working }, options);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(page.getByRole('link', { name: /^P doc/ })).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  return window;
}

function pSays(window: TwoBrainsAndHome, text: string): void {
  window.servers.p.emit('p-chat', {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts: Date.now(),
  });
}

const STOPS = {
  'finishes its turn with another message queued': () => ({
    kind: 'turn_ended',
    stopReason: 'end_turn',
    ts: Date.now(),
  }),
  'asks for permission': () => ({
    kind: 'permission_request',
    requestId: 'p-request',
    toolCall: { toolCallId: 'p-call', title: 'Edit P notes', kind: 'edit' } as never,
    options: [{ optionId: 'p-allow', name: 'Allow', kind: 'allow_once' }],
    ts: Date.now(),
  }),
} as const satisfies Record<string, () => ThreadEvent>;

test.each([
  { where: 'on this computer', pInCloud: false },
  { where: 'in the Cloud', pInCloud: true },
])(
  "a page P's agent creates while Q is shown is linked in the chat of brain P $where once the agent finishes its turn with another message queued",
  async ({ pInCloud }) => {
    const window = await pWorksWhileQIsShown({ pInCloud });
    window.createPageInP('P new.md');
    pSays(window, 'I wrote [New page](P%20new.md) beside [P page](P%20doc.md).');
    await expect.element(chatPanel('p').getByText(/I wrote/)).toBeVisible();

    window.servers.p.emit('p-chat', STOPS['finishes its turn with another message queued']());

    await expect.element(chatPanel('p').getByRole('link', { name: 'New page' })).toBeVisible();
    expect(pageLinksInP()).toEqual(['New page', 'P page']);
    expect(globalThis.location.pathname).toBe(window.paths.q);
  },
);

const LONGER_THAN_THE_FOLLOW_UP_MS = 3_000;

function holdFollowUpReads(): { readonly pass: () => void } {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return { pass: () => vi.advanceTimersByTime(LONGER_THAN_THE_FOLLOW_UP_MS) };
}

async function expectPListingsRead(window: TwoBrainsAndHome, opened: number): Promise<void> {
  await expect
    .poll(() => ({ opened: window.openedBrains().length, reading: pageListingReadsOf(P_ID) }))
    .toEqual({ opened, reading: ['idle'] });
}

test("P's page list is read twice for P's agent stopping on Q, and not for what the agent streams before or after", async () => {
  const window = await pWorksWhileQIsShown();
  const openedBefore = window.openedBrains().length;
  for (const word of ['one', 'two', 'three']) pSays(window, ` ${word}`);
  await expect.element(chatPanel('p').getByText(/one two three/)).toBeVisible();
  expect(window.openedBrains().length).toBe(openedBefore);

  const followUps = holdFollowUpReads();
  window.servers.p.emit('p-chat', STOPS['asks for permission']());
  await expectPListingsRead(window, openedBefore + 1);
  followUps.pass();
  await expectPListingsRead(window, openedBefore + 2);

  for (const word of ['four', 'five', 'six']) pSays(window, ` ${word}`);
  await expect.element(chatPanel('p').getByText(/four five six/)).toBeVisible();
  followUps.pass();
  await expectPListingsRead(window, openedBefore + 2);
});

test("a second read of P's page list that fails is retried once and then left alone", async () => {
  retryReadsAtOnce();
  const window = await pWorksWhileQIsShown();
  const openedBefore = window.openedBrains().length;
  window.createPageInP('P new.md');
  pSays(window, 'I wrote [New page](P%20new.md).');
  const followUps = holdFollowUpReads();
  window.servers.p.emit('p-chat', STOPS['asks for permission']());
  await expect.element(chatPanel('p').getByRole('link', { name: 'New page' })).toBeVisible();
  await expectPListingsRead(window, openedBefore + 1);
  window.refusePListings();

  followUps.pass();
  await expectPListingsRead(window, openedBefore + 3);
  followUps.pass();
  await expectPListingsRead(window, openedBefore + 3);
  await expect.element(chatPanel('p').getByRole('link', { name: 'New page' })).toBeVisible();
});

test("a page that reaches P's page list just after P's agent stops on Q is linked without another turn", async () => {
  const window = await pWorksWhileQIsShown();
  const openedBefore = window.openedBrains().length;
  pSays(window, 'I wrote [New page](P%20new.md) beside [P page](P%20doc.md).');
  window.createPageInPAfterNextListing('P new.md');
  const followUps = holdFollowUpReads();
  window.servers.p.emit('p-chat', STOPS['finishes its turn with another message queued']());
  await expectPListingsRead(window, openedBefore + 1);

  followUps.pass();
  await expect.element(chatPanel('p').getByRole('link', { name: 'New page' })).toBeVisible();
});

test("a link to a heading in a Cloud brain P's chat opens its page at that heading once P can be reached again", async () => {
  const chats = {
    ...EVERY_PLACE,
    p: chatOf('p', 'ready', [
      { kind: 'user_message', content: 'p question', ts: 10 },
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'See [P page](P%20doc.md#plans).' },
        },
        ts: 11,
      },
    ]),
  };
  const window = await openTwoBrainsAndHome(chats, {
    start: 'q',
    agentTabs: await tabsRememberedAfterLeaving('p', { pInCloud: true }),
    pInCloud: true,
  });
  await paneButton('Agents').click();
  const reconnect = window.cutOffCloudP({ retryAfter: '3600' });

  await chatPanel('p').getByRole('link', { name: 'P page' }).click();
  await expect
    .element(page.getByRole('heading', { name: "Couldn't open this brain" }))
    .toBeVisible();
  reconnect();
  const panes: PaneVisibilityRequest[] = [];
  onTestFinished(paneVisibilityStore.subscribeRequests((request) => panes.push(request)));
  await page.getByRole('button', { name: 'Try again' }).click();

  await window.arrived('p');
  await expect
    .element(page.getByRole('treeitem', { name: 'P doc.md' }))
    .toHaveAttribute('aria-selected', 'true');
  expect(decodeURIComponent(`${globalThis.location.pathname}${globalThis.location.hash}`)).toBe(
    `${window.paths.p}#/P doc.md#plans`,
  );
  expect(panes).toContainEqual({ pane: 'editor', open: true });
});

test("page links in P's restored chat work when the window left P before it knew P's folder", async () => {
  const remembered = await tabsRememberedAfterLeaving('p');
  expect(recordOf(remembered).places.map((place) => place.pin.brain)).not.toContain(null);
  await reloadedOnQ({ agentTabs: withNoFolders(remembered) });
  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByRole('link', { name: 'P page' })).toBeVisible();
});

test("page links in Q's restored chat go to Q while a Cloud brain is on screen", async () => {
  const chats = { ...EVERY_PLACE, q: chatLinkingPages('q') };
  const window = await openTwoBrainsAndHome(chats, {
    pInCloud: true,
    agentTabs: await tabsRememberedAfterLeaving('q', { pInCloud: true }),
  });
  await paneButton('Agents').click();
  for (const name of ['Q page', '@Q roadmap.md']) {
    await chatTab('q').click();
    await chatPanel('q').getByRole('link', { name }).click();
    await window.desktop.shownAt(window.paths.q);
    await expect.poll(() => globalThis.location.hash).toBe('#/Q%20roadmap.md');
    await window.arrived('q');
    await window.goTo('p');
  }
});

test("page links in Q's restored chat work while a Cloud brain is on screen when the window left Q before it knew Q's folder", async () => {
  const chats = { ...EVERY_PLACE, q: chatLinkingPages('q') };
  const remembered = await tabsRememberedAfterLeaving('q', { pInCloud: true });

  await openTwoBrainsAndHome(chats, { pInCloud: true, agentTabs: withNoFolders(remembered) });
  await paneButton('Agents').click();
  await expect.element(chatPanel('q').getByRole('link', { name: 'Q page' })).toBeVisible();
});

test("following P's agent pauses in P's tab while Q is shown: the agent's edit after a send there opens nothing on Q", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  const hashOnQ = globalThis.location.hash;

  await chatComposer('p').click();
  await userEvent.keyboard('edit P doc{Enter}');
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'edit P doc' }]);
  await expect.poll(() => chatComposer('p').element().textContent).toBe('');
  window.servers.p.emit('p-chat', { kind: 'turn_started', ts: 20 });
  window.servers.p.emit('p-chat', {
    kind: 'session_update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'p-write',
      title: 'Write',
      kind: 'edit',
      status: 'completed',
      rawInput: { docName: 'P doc.md' },
      _meta: { claudeCode: { toolName: 'mcp__open-knowledge__write' } },
    },
    ts: 21,
  });
  await expect.element(chatPanel('p').getByText('OpenKnowledge wrote a document')).toBeVisible();

  expect(globalThis.location.hash).toBe(hashOnQ);
  expect(globalThis.location.pathname).toBe(window.paths.q);
});

test("a doc link and a file link in P's chat while Q is shown switch the window to P, then open as they do while P is shown", async () => {
  const linking = chatOf('p', 'ready', [
    { kind: 'user_message', content: 'p question', ts: 10 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'See [P doc](#/P%20doc.md) and [P data](/fixture/P%20data.csv).',
        },
      },
      ts: 11,
    },
  ]);
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, p: linking });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await chatPanel('p').getByRole('link', { name: 'P data' }).click();
  const revealedWhileShown = 'p: outside /fixture/P data.csv';
  await expect.poll(window.revealedFiles).toEqual([revealedWhileShown]);
  await window.goTo('q');

  await chatTab('p').click();
  await chatPanel('p').getByRole('link', { name: 'P data' }).click();
  await expect.poll(window.revealedFiles).toEqual([revealedWhileShown, revealedWhileShown]);
  expect(globalThis.location.pathname).toBe(window.paths.p);

  await window.goTo('q');
  await chatTab('p').click();
  await chatPanel('p').getByRole('link', { name: 'P doc' }).click();
  await window.desktop.shownAt(window.paths.p);
  await expect.poll(() => globalThis.location.hash).toBe('#/P%20doc.md');
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('The text of P doc.md', { exact: true })).toBeVisible();
});

test("a file link in P's chat while Q is shown opens nothing when the switch to P is declined", async () => {
  const linking = chatOf('p', 'ready', [
    { kind: 'user_message', content: 'p question', ts: 10 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'See [P data](/fixture/P%20data.csv).' },
      },
      ts: 11,
    },
  ]);
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, p: linking });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => new Promise<Response>(() => {})),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => __resetCloudUploadQueueForTests());
  queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), { parentPath: 'notes' });

  await chatPanel('p').getByRole('link', { name: 'P data' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Keep uploading' }).click();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(globalThis.location.pathname).toBe(window.paths.q);

  __resetCloudUploadQueueForTests();
  await chatPanel('p').getByRole('link', { name: 'P data' }).click();
  await window.desktop.shownAt(window.paths.p);
  await expect.poll(window.revealedFiles).toContain('p: outside /fixture/P data.csv');
  expect(window.revealedFiles()).toEqual(['p: outside /fixture/P data.csv']);
});

test("a file link in P's chat while Q is shown opens once P has finished opening, even when P opens slowly", async () => {
  const linking = chatOf('p', 'ready', [
    { kind: 'user_message', content: 'p question', ts: 10 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'See [P data](/fixture/P%20data.csv).' },
      },
      ts: 11,
    },
  ]);
  const window = await openTwoBrainsAndHome({ ...EVERY_PLACE, p: linking });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  const releaseP = window.holdOpen('p');

  await chatPanel('p').getByRole('link', { name: 'P data' }).click();
  await expect.poll(() => globalThis.location.pathname).toBe(window.paths.p);
  await expect.poll(() => document.querySelector('[data-slot="project-skeleton"]')).not.toBeNull();
  expect(window.revealedFiles()).toEqual([]);
  releaseP();

  await window.desktop.shownAt(window.paths.p);
  await expect.poll(window.revealedFiles).toEqual(['p: outside /fixture/P data.csv']);
});

test("sending P's unsent first message in a new chat from P's tab while Q is shown starts that chat on P", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  requestActiveTerminalInput('first for P', { target: 'agents', submit: true, newTab: true });
  await expect.poll(() => opsTo(window.servers.p, 'create')).toEqual(['create']);
  window.servers.p.emit('p-new-1', {
    kind: 'status',
    status: 'exited',
    detail: 'agent exited (1)',
    ts: 2,
  });
  const unsent = page.getByTestId('agent-thread-unsent-first-message');
  await expect.element(unsent.getByRole('button', { name: 'Send in new chat' })).toBeVisible();

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`) }).click();
  await unsent.getByRole('button', { name: 'Send in new chat' }).click();

  await expect.poll(() => opsTo(window.servers.p, 'create')).toEqual(['create', 'create']);
  expect(opsTo(window.servers.q, 'create')).toEqual([]);
});

test("the window tells main it holds P's chat while Q is shown, and which tab is active, there and back on P", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect
    .poll(() => reportedWindowTabs(window))
    .toEqual({
      held: [P_HOST],
      chats: [{ host: P_HOST, threadId: 'p-chat' }],
      order: [`${P_HOST}\np-chat`],
      guest: null,
      places: [[P_HOST, 'P']],
    });

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  const onQ = {
    held: [P_HOST, Q_HOST],
    chats: [
      { host: P_HOST, threadId: 'p-chat' },
      { host: Q_HOST, threadId: 'q-chat' },
    ],
    order: [`${P_HOST}\np-chat`, `${Q_HOST}\nq-chat`],
    guest: `${P_HOST}\np-chat`,
    places: [
      [P_HOST, 'P'],
      [Q_HOST, 'Q'],
    ],
  };
  await expect.poll(() => reportedWindowTabs(window)).toEqual(onQ);

  await window.goTo('p');
  await expect.poll(() => reportedWindowTabs(window)).toEqual({ ...onQ, guest: null });
});

test("after a reload on Q, P's tab is back, labelled and active, and reaches P's chat through P's own address", async () => {
  const remembered = await tabsRememberedAfterLeaving('p');

  const after = await openTwoBrainsAndHome(EVERY_PLACE, { start: 'q', agentTabs: remembered });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.poll(() => [brainNameOf('p'), brainNameOf('q')]).toEqual(['P', 'Q']);
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  expect(new Set(after.chatAddressRequests().filter((host) => host !== 'shown'))).toEqual(
    new Set([P_HOST]),
  );

  await chatComposer('p').click();
  await userEvent.keyboard('hello P after reload{Enter}');
  await expect
    .poll(() => promptsTo(after.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'hello P after reload' }]);
  expect(promptsTo(after.servers.q)).toEqual([]);
});

function subscribedThreads(server: BrainThreadServer): readonly string[] {
  return server.received().flatMap((frame) => (frame.op === 'subscribe' ? [frame.threadId] : []));
}

test("after a sign-out reload lands on This Mac's Home, P's and Q's chats are watched again and their tabs come back", async () => {
  const remembered = await tabsRememberedAfterLeaving('p');

  const after = await openTwoBrainsAndHome(EVERY_PLACE, {
    start: 'doorway',
    agentTabs: remembered,
  });
  await expect.poll(() => subscribedThreads(after.servers.p)).toContain('p-chat');
  await expect.poll(() => subscribedThreads(after.servers.q)).toContain('q-chat');

  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(chatTab('q')).toBeVisible();
  expect(opsTo(after.servers.p, 'unsubscribe', 'close')).toEqual([]);
  expect(opsTo(after.servers.q, 'unsubscribe', 'close')).toEqual([]);
});

test("after a reload on Q, P's archived chat that was open as a tab comes back from P's own saved tabs", async () => {
  const p = chatOf('p');
  const archived = {
    ...chatOf('p').threads[0],
    threadId: 'p-archived',
    title: 'P archived',
    createdAt: 2,
    lastActivityAt: 2,
    archived: true,
  } as ThreadInfo;
  const chats = {
    ...EVERY_PLACE,
    p: {
      threads: [...p.threads, archived],
      transcripts: { ...p.transcripts, 'p-archived': [] },
      savedTabs: ['p-chat', 'p-archived'],
    },
    q: { ...chatOf('q'), savedTabs: ['q-chat'] },
  };
  const archivedTab = page.getByRole('tab', { name: /^P archived\b/ });
  const remembered = withTabsOfP(await tabsRememberedAfterLeaving('p'), ['p-chat', 'p-archived']);

  await openTwoBrainsAndHome(chats, { start: 'q', agentTabs: remembered });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(archivedTab).toBeVisible();
});

test("closing P's archived tab while Q is shown saves P's tabs without it, so a reload on Q does not reopen it", async () => {
  const p = chatOf('p');
  const archived = {
    ...chatOf('p').threads[0],
    threadId: 'p-archived',
    title: 'P archived',
    createdAt: 2,
    lastActivityAt: 2,
    archived: true,
  } as ThreadInfo;
  const chatsWithSaved = (savedTabs: readonly string[]) => ({
    ...EVERY_PLACE,
    p: {
      threads: [...p.threads, archived],
      transcripts: { ...p.transcripts, 'p-archived': [] },
      savedTabs,
    },
    q: { ...chatOf('q'), savedTabs: ['q-chat'] },
  });
  const archivedTab = page.getByRole('tab', { name: /^P archived\b/ });
  const bothOpen = withTabsOfP(await tabsRememberedAfterLeaving('p'), ['p-chat', 'p-archived']);
  const before = await openTwoBrainsAndHome(chatsWithSaved(['p-chat', 'p-archived']));
  await paneButton('Agents').click();
  await expect.element(archivedTab).toBeVisible();
  await before.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => before.reportedTabs().at(-1)).toEqual(bothOpen);

  await page.getByRole('button', { name: /^Close P archived/ }).click();

  await expect.element(archivedTab).not.toBeInTheDocument();
  await expect.poll(() => before.savedTabOrders('p').at(-1)).toEqual(['p-chat']);
  await expect.poll(() => reportedWindowTabs(before)?.order).not.toContain(`${P_HOST}\np-archived`);
  const remembered = before.reportedTabs().at(-1);
  const rememberedOrder = reportedWindowTabs(before)?.order;
  const savedForP = before.savedTabOrders('p').at(-1) ?? [];
  await before.close();

  const after = await openTwoBrainsAndHome(chatsWithSaved(savedForP), {
    start: 'q',
    agentTabs: remembered,
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.poll(() => after.answeredDockReads('p')).toBeGreaterThan(0);
  await expect.poll(() => reportedWindowTabs(after)?.order).toEqual(rememberedOrder);
  expect(archivedTab.query()).toBeNull();
});

test("after a reload on Q, P's only tab, an archived chat, comes back when P's chat list arrives before P's saved tabs are read", async () => {
  const archived = {
    ...chatOf('p').threads[0],
    threadId: 'p-archived',
    title: 'P archived',
    archived: true,
  } as ThreadInfo;
  const chats = {
    ...EVERY_PLACE,
    p: {
      threads: [archived],
      transcripts: { 'p-archived': [] },
      savedTabs: ['p-archived'],
      dockReads: 'held' as const,
    },
    q: { ...chatOf('q'), savedTabs: ['q-chat'] },
  };
  const archivedTab = page.getByRole('tab', { name: /^P archived\b/ });
  const remembered = withTabsOfP(await tabsRememberedAfterLeaving('p'), ['p-archived']);

  const after = await openTwoBrainsAndHome(chats, { start: 'q', agentTabs: remembered });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => opsTo(after.servers.p, 'list').length).toBeGreaterThan(0);
  const pinOfP =
    recordOf(remembered).places.find(({ host }) => host === P_HOST)?.pin ??
    expect.unreachable('The window remembered no place of P');
  const pClient = getAgentThreadClient(pinOfP.shown, pinOfP.view);
  await expect
    .poll(() => pClient.getListStatus() === 'loaded' || pClient.getThreadScope() === null)
    .toBe(true);

  after.releaseDockReads();

  await expect.element(archivedTab).toBeVisible();
  await expect.poll(() => reportedWindowTabs(after)?.held).toEqual([P_HOST, Q_HOST]);
  expect(reportedWindowTabs(after)?.order).toContain(`${P_HOST}\np-archived`);
  expect(after.reportedTabs().every((tabs) => tabs.held.includes(P_HOST))).toBe(true);
});

test("a reload on Q while P's tab is still reconnecting keeps P's tab, its place in the order and its selection in what the window remembers", async () => {
  const remembered = await tabsRememberedAfterLeaving('p');

  const after = await openTwoBrainsAndHome(EVERY_PLACE, {
    start: 'q',
    agentTabs: remembered,
    holdChatAddress: 'p',
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => after.chatAddressRequests()).toContain(P_HOST);
  after.releaseChatAddress();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => reportedWindowTabs(after)?.guest).toBe(`${P_HOST}\np-chat`);

  expect(after.reportedTabs().map((tabs) => tabs.chats.map((chat) => chat.threadId))).toEqual(
    after.reportedTabs().map(() => ['p-chat', 'q-chat']),
  );
});

test("a chat started on Q after a reload, while P's chat address has not answered, is remembered with P's chat still in what the window remembers", async () => {
  const remembered = await tabsRememberedAfterLeaving('p');

  const after = await openTwoBrainsAndHome(EVERY_PLACE, {
    start: 'q',
    agentTabs: remembered,
    holdChatAddress: 'p',
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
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
});

test("a reload on Q while P's chat address is refused keeps P's chat in what the window remembers, and P's tab returns once P's address answers", async () => {
  const remembered = await tabsRememberedAfterLeaving('p');

  const after = await openTwoBrainsAndHome(EVERY_PLACE, {
    start: 'q',
    agentTabs: remembered,
    refuseHeldChatAddress: 'p',
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => after.chatAddressRequests()).toContain(P_HOST);
  await expect.poll(() => after.reportedTabs().length).toBeGreaterThan(0);
  expect(reportedWindowTabs(after)?.held).toEqual([P_HOST, Q_HOST]);
  expect(reportedWindowTabs(after)?.chats).toEqual([
    { host: P_HOST, threadId: 'p-chat' },
    { host: Q_HOST, threadId: 'q-chat' },
  ]);

  after.answerHeldChatAddress();
  after.restartAgentHost('p');

  await expect.element(chatTab('p')).toBeVisible();
  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
});

test("after a reload on Q, a file sent from P's restored tab is filed under P's chat", async () => {
  const pChat = chatOf('p');
  const chats = {
    ...EVERY_PLACE,
    p: {
      ...pChat,
      threads: pChat.threads.map((thread) => ({ ...thread, promptCapabilities: { image: true } })),
    },
  };
  const remembered = await tabsRememberedAfterLeaving('p');

  const after = await openTwoBrainsAndHome(chats, { start: 'q', agentTabs: remembered });
  await paneButton('Agents').click();
  await userEvent.click(chatTab('p'));
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  await expect.element(chatComposer('p')).toBeVisible();

  const root = chatPanel('p').element().querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error("P's restored tab has no place to drop a file");
  const dropped = new DataTransfer();
  dropped.items.add(
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'p-shot.png', { type: 'image/png' }),
  );
  root.dispatchEvent(
    new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dropped }),
  );

  await expect
    .element(chatPanel('p').getByRole('button', { name: 'Remove p-shot.png' }))
    .toBeVisible();
  await chatComposer('p').click();
  await userEvent.keyboard('look at this{Enter}');
  await expect.poll(() => promptsTo(after.servers.p)).toHaveLength(1);
  await expect
    .poll(() => after.attachmentDrafts())
    .toContainEqual({ place: 'p', threadId: 'p-chat', files: ['p-shot.png'] });
});

test("after a reload on P, the window's tabs come back in the order they had, P's before Q's", async () => {
  await openTwoBrainsAndHome(EVERY_PLACE, {
    agentTabs: withNoGuest(await tabsRememberedAfterLeaving('p')),
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => [brainNameOf('p'), brainNameOf('q')]).toEqual(['P', 'Q']);
  expect(shownTabOrder()).toEqual(['p', 'q']);
});

test("Cmd+1 and Cmd+2 on Q select the first and second tabs the strip shows, P's chat and then Q's, and each tab announces the shortcut that selected it", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('q').click();
  await expect.poll(shownTabOrder).toEqual(['p', 'q']);
  await expect.element(chatComposer('q')).toHaveFocus();

  await pressWithPrimary('1');

  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  await expect.element(chatComposer('p')).toHaveFocus();
  expect(chatTab('p').element().getAttribute('aria-keyshortcuts')).toMatch(/\+1$/);

  await pressWithPrimary('2');

  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('q').getByText('q answer')).toBeVisible();
  await expect.element(chatComposer('q')).toHaveFocus();
  expect(chatTab('q').element().getAttribute('aria-keyshortcuts')).toMatch(/\+2$/);
});

test("a keyboard move on Q puts Q's tab before P's as dragging does, the order survives a reload, and P's selected tab moves back first the same way", async () => {
  const before = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await before.goTo('q');
  await chatTab('q').click();
  await expect.poll(shownTabOrder).toEqual(['p', 'q']);
  chatTab('q').element().focus();

  await pressWithPrimary('{Shift>}{ArrowLeft}{/Shift}');

  await expect.poll(shownTabOrder).toEqual(['q', 'p']);
  await expect
    .poll(() => reportedWindowTabs(before)?.order)
    .toEqual([`${Q_HOST}\nq-chat`, `${P_HOST}\np-chat`]);
  const remembered = before.reportedTabs().at(-1);
  await before.close();

  const after = await openTwoBrainsAndHome(EVERY_PLACE, { start: 'q', agentTabs: remembered });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.poll(shownTabOrder).toEqual(['q', 'p']);
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  chatTab('p').element().focus();

  await pressWithPrimary('{Shift>}{ArrowLeft}{/Shift}');

  await expect.poll(shownTabOrder).toEqual(['p', 'q']);
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(() => reportedWindowTabs(after)?.order)
    .toEqual([`${P_HOST}\np-chat`, `${Q_HOST}\nq-chat`]);
});

test("a banner from P's chat while Q is shown names P, and opening it selects P's tab without leaving Q", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  onTestFinished(() => hasFocus.mockRestore());
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('q').click();
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');

  window.servers.p.emit('p-chat', { kind: 'turn_started', ts: 20 });
  window.servers.p.emit('p-chat', {
    kind: 'permission_request',
    requestId: 'p-request',
    toolCall: { toolCallId: 'p-call', title: 'Edit P notes', kind: 'edit' } as never,
    options: [{ optionId: 'p-allow', name: 'Allow', kind: 'allow_once' }],
    ts: 21,
  });
  await expect.poll(window.bannersShown).toEqual([
    {
      subject: 'agent-session:p-chat',
      content: { kind: 'agent-session', state: 'needs-input', session: 'p-chat' },
      host: P_HOST,
    },
  ]);

  window.openHeldChat({ host: P_HOST, threadId: 'p-chat' });
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByRole('button', { name: 'Allow' })).toBeVisible();
  expect(globalThis.location.pathname).toBe(window.paths.q);
});

test("opening P's chat after a reload on Q while P's tab is still reconnecting selects P's tab once it returns, without leaving Q", async () => {
  const after = await openTwoBrainsAndHome(EVERY_PLACE, {
    start: 'q',
    agentTabs: withNoGuest(await tabsRememberedAfterLeaving('p')),
    holdChatAddress: 'p',
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).toBeVisible();
  await expect.poll(() => after.chatAddressRequests()).toContain(P_HOST);

  after.openHeldChat({ host: P_HOST, threadId: 'p-chat' });
  after.releaseChatAddress();

  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(globalThis.location.pathname).toBe(after.paths.q);
});

test("opening P's chat from a link while the Agents panel is closed on Q shows the panel on P's tab", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).not.toBeInTheDocument();

  window.openHeldChat({ host: P_HOST, threadId: 'p-chat' });
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(globalThis.location.pathname).toBe(window.paths.q);
});

test("opening P's chat whose tab was closed while Q is shown goes to P and opens it there", async () => {
  const p = chatOf('p');
  const drafts: ThreadInfo = {
    ...chatOf('p').threads[0],
    threadId: 'p-drafts',
    title: 'P drafts',
    createdAt: 2,
    lastActivityAt: 2,
  } as ThreadInfo;
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: { threads: [...p.threads, drafts], transcripts: { ...p.transcripts, 'p-drafts': [] } },
  });
  await paneButton('Agents').click();
  const draftsTab = page.getByRole('tab', { name: /^P drafts\b/ });
  await expect.element(draftsTab).toBeVisible();
  await window.goTo('q');
  await expect.element(draftsTab).toBeVisible();
  await page.getByRole('button', { name: /^Close P drafts/ }).click();
  await expect.element(draftsTab).not.toBeInTheDocument();
  await expect.element(chatTab('p')).toBeVisible();

  window.openHeldChat({ host: P_HOST, threadId: 'p-drafts' });

  await expect.poll(() => globalThis.location.pathname).toBe(window.paths.p);
  await expect.element(draftsTab).toHaveAttribute('aria-selected', 'true');
});

test("opening P's closed chat while Q is shown and then keeping uploading leaves it closed when the window later goes to P", async () => {
  const p = chatOf('p');
  const drafts: ThreadInfo = {
    ...chatOf('p').threads[0],
    threadId: 'p-drafts',
    title: 'P drafts',
    createdAt: 2,
    lastActivityAt: 2,
  } as ThreadInfo;
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: { threads: [...p.threads, drafts], transcripts: { ...p.transcripts, 'p-drafts': [] } },
  });
  await paneButton('Agents').click();
  const draftsTab = page.getByRole('tab', { name: /^P drafts\b/ });
  await expect.element(draftsTab).toBeVisible();
  await window.goTo('q');
  await page.getByRole('button', { name: /^Close P drafts/ }).click();
  await expect.element(draftsTab).not.toBeInTheDocument();
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => new Promise<Response>(() => {})),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => __resetCloudUploadQueueForTests());
  queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), { parentPath: 'notes' });

  window.openHeldChat({ host: P_HOST, threadId: 'p-drafts' });
  await page.getByRole('dialog').getByRole('button', { name: 'Keep uploading' }).click();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(globalThis.location.pathname).toBe(window.paths.q);

  __resetCloudUploadQueueForTests();
  await window.goTo('p');
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(draftsTab.query()).toBeNull();
});

function tokensOf(server: BrainThreadServer): readonly (string | null)[] {
  return server.openSocketUrls().map((url) => new URL(url).searchParams.get('token'));
}

test("after the agent host restarts while Q is shown, P's tab moves to P's new address and still reaches P's chat", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  expect(tokensOf(window.servers.p)).toEqual(['fixture-0']);

  window.restartAgentHost('p');
  await expect.poll(() => tokensOf(window.servers.p)).toEqual(['fixture-1']);

  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  await chatComposer('p').click();
  await userEvent.keyboard('hello P after a restart{Enter}');
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'hello P after a restart' }]);
  expect(promptsTo(window.servers.q)).toEqual([]);
});

function approvalPrompts(): readonly ('inline' | 'dialog')[] {
  return [...document.querySelectorAll('[data-testid="agent-thread-binary-consent"]')].map(
    (prompt) => (prompt.closest('[role="alertdialog"]') === null ? 'inline' : 'dialog'),
  );
}

test("an approval P's agent asks for waits inline while Q's own tab is shown, and opens its dialog once P's tab is the one shown on Q", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const pClient = getAgentThreadClient();
  await window.goTo('q');
  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();

  window.servers.p.emit('p-chat', {
    kind: 'binary_consent_request',
    requestId: 'p-approval',
    agentName: 'Cursor',
    version: '1.0.0',
    archive: 'https://downloads.example.com/agent.tar.gz',
    ts: 20,
  });
  await expect
    .poll(() =>
      pClient.getThread('p-chat')?.events.some((event) => event.kind === 'binary_consent_request'),
    )
    .toBe(true);
  await expect.poll(approvalPrompts).toEqual(['inline']);

  await chatTab('p').click();
  await expect
    .element(page.getByRole('alertdialog', { name: 'Run Cursor 1.0.0 without verification?' }))
    .toBeVisible();

  expect(approvalPrompts()).toEqual(['dialog']);
  expect(opsTo(window.servers.p, 'binary_consent_response')).toEqual([]);
});

test("on Q, a reply in the chat whose tab is shown is read and one in the other brain's chat stays unread, until Q's tab is shown", async () => {
  const pThread = chatOf('p').threads[0] as ThreadInfo;
  const qThread = chatOf('q').threads[0] as ThreadInfo;
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatComposer('p')).toBeVisible();
  const pClient = getAgentThreadClient();
  await window.goTo('q');
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');

  window.servers.p.push({ op: 'info', info: { ...pThread, lastActivityAt: 500 } });
  await expect.poll(() => pClient.getThread('p-chat')?.info.lastActivityAt).toBe(500);
  await expect.poll(() => pClient.getThreadUnread('p-chat')).toBe(false);
  const qClient = getAgentThreadClient();
  expect(qClient.getThreadUnread('q-chat')).toBe(false);
  window.servers.q.push({ op: 'info', info: { ...qThread, lastActivityAt: 600 } });
  await expect.poll(() => qClient.getThread('q-chat')?.info.lastActivityAt).toBe(600);
  await expect.poll(() => qClient.getThreadUnread('q-chat')).toBe(true);

  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();
  await expect.poll(() => qClient.getThreadUnread('q-chat')).toBe(false);
  window.servers.p.push({ op: 'info', info: { ...pThread, lastActivityAt: 600 } });
  await expect.poll(() => pClient.getThread('p-chat')?.info.lastActivityAt).toBe(600);
  await expect.poll(() => pClient.getThreadUnread('p-chat')).toBe(true);
});

test("chat history covering the panel on Q leaves P's selected chat out of reach under it, and a reply there unread", async () => {
  const pThread = chatOf('p').threads[0] as ThreadInfo;
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  const pClient = getAgentThreadClient();
  await window.goTo('q');
  await chatTab('p').click();
  await expect.element(chatComposer('p')).toBeVisible();
  const composer = chatComposer('p').element();
  if (!(composer instanceof HTMLElement)) throw new Error("P's composer is not an element");

  await page.getByRole('button', { name: 'Chat history' }).click();
  const history = page.getByTestId('agent-thread-history-surface');
  await expect.element(history).toBeVisible();
  await expect.element(history).toHaveClass(/absolute/);

  composer.focus();
  expect(composer.isConnected).toBe(true);
  expect(composer.closest('[inert]')).not.toBeNull();
  expect(document.activeElement).not.toBe(composer);

  window.servers.p.push({ op: 'info', info: { ...pThread, lastActivityAt: 500 } });
  await expect.poll(() => pClient.getThread('p-chat')?.info.lastActivityAt).toBe(500);
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  expect(pClient.getThreadUnread('p-chat')).toBe(true);

  await userEvent.click(page.getByRole('searchbox', { name: 'Search chat history' }));
  await userEvent.keyboard('{Escape}');
  await expect.element(history).not.toBeInTheDocument();
  await expect.element(chatComposer('p')).toBeVisible();
  expect(chatComposer('p').element()).toBe(composer);
});

test("a refusal of P's chat toasts while P's tab is the one shown on Q, and not while Q's own tab is", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();

  window.servers.p.push({
    op: 'error',
    code: 'internal',
    message: 'P refused while hidden',
    reqId: 'prompt-900',
    threadId: 'p-chat',
  });
  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  window.servers.p.push({
    op: 'error',
    code: 'internal',
    message: 'P refused while shown',
    reqId: 'prompt-901',
    threadId: 'p-chat',
  });

  await expect.element(page.getByText('Message not sent: P refused while shown')).toBeVisible();
  expect(page.getByText('Message not sent: P refused while hidden').elements()).toEqual([]);
});

test("after the agent host restarts while Q's own tab is shown and lists P's chat as ended, P's tab comes back on Q and reaches P's chat", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();
  expect(tokensOf(window.servers.p)).toEqual(['fixture-0']);

  window.servers.p.endThreads();
  window.restartAgentHost('p');
  await expect.poll(() => tokensOf(window.servers.p)).toEqual(['fixture-1']);
  await expect
    .poll(() =>
      window.servers.p
        .received()
        .flatMap((frame) => (frame.op === 'subscribe' ? [frame.threadId] : [])),
    )
    .toEqual(['p-chat', 'p-chat']);

  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  await chatComposer('p').click();
  await userEvent.keyboard('hello P after its chat ended{Enter}');
  await expect
    .poll(() =>
      window.servers.p
        .received()
        .flatMap((frame) =>
          frame.op === 'resume' ? [{ threadId: frame.threadId, prompt: frame.prompt }] : [],
        ),
    )
    .toEqual([{ threadId: 'p-chat', prompt: 'hello P after its chat ended' }]);
  expect(opsTo(window.servers.q, 'prompt', 'resume')).toEqual([]);
});

test("a file left on a message in brain P's tab on Q belongs to P, and deleting that chat on P removes it", async () => {
  const pChat = chatOf('p');
  const window = await openTwoBrainsAndHome({
    ...EVERY_PLACE,
    p: {
      ...pChat,
      threads: pChat.threads.map((thread) => ({ ...thread, promptCapabilities: { image: true } })),
    },
  });
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await window.goTo('q');
  await userEvent.click(chatTab('p'));
  await expect.element(chatComposer('p')).toBeVisible();

  const root = chatPanel('p').element().querySelector('[data-agent-thread-root]');
  if (root === null) throw new Error("P's tab has no place to drop a file");
  const dropped = new DataTransfer();
  dropped.items.add(
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'p-shot.png', { type: 'image/png' }),
  );
  root.dispatchEvent(
    new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dropped }),
  );
  await expect
    .element(chatPanel('p').getByRole('button', { name: 'Remove p-shot.png' }))
    .toBeVisible();
  expect(window.attachmentDrafts()).toMatchObject([{ place: 'p', files: ['p-shot.png'] }]);

  await window.goTo('p');
  await page.getByRole('button', { name: /^Close P notes/ }).click();
  await expect.element(chatTab('p')).not.toBeInTheDocument();
  await userEvent.click(page.getByRole('button', { name: 'Chat history' }));
  await userEvent.hover(page.getByTestId('agent-thread-history-open-p-chat'));
  await userEvent.click(page.getByTestId('agent-thread-history-delete-p-chat'));
  await userEvent.click(
    page.getByRole('alertdialog', { name: 'Delete chat?' }).getByRole('button', { name: 'Delete' }),
  );
  await expect.poll(() => window.attachmentDrafts()).toEqual([]);
});
