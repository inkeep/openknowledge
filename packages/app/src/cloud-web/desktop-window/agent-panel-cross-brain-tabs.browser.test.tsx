import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { requestPreferredSession } from '@/components/handoff/preferred-session-events';
import { requestActiveTerminalInput } from '@/components/handoff/terminal-input-events';
import { paneButton } from '@/components/pane-window.test-helper';
import { registerAgent } from '@/lib/acp/registered-agents';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { accessFromCapabilities, setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { textMeasurement } from '../../../tests/foundation/theme-contrast.test-helper';
import type { BrainThreadServer } from './brain-thread-server.test-helper';
import { DESKTOP_WINDOW_PLATFORM } from './desktop-window.test-helper';
import {
  asksForPermission,
  brainNameOf,
  chatComposer,
  chatOf,
  chatPanel,
  chatsWith,
  chatTab,
  dropFileOnChat,
  EVERY_PLACE,
  forgetAgentsBetweenTests,
  newChatTab,
  openOnQWithPHeld,
  opsTo,
  promptsTo,
  reportedWindowTabs,
  shownTabOrder,
  subscribedThreads,
  threadOf,
  uploadThatHoldsTheWindow,
} from './held-chats.test-helper';
import {
  CHAT_AGENT,
  openTwoBrainsAndHome,
  P_HOST,
  Q_HOST,
  type TwoBrainsAndHome,
} from './two-brains-and-home.test-helper';

forgetAgentsBetweenTests();

function brainOf(place: 'p' | 'q'): Element {
  const brain = chatTab(place).element().querySelector('[data-tab-brain]');
  if (brain === null) throw new Error(`The ${place} tab names no brain`);
  return brain;
}

function tabBoxes() {
  const tab = chatTab('p').element();
  const { width, height } = tab.getBoundingClientRect();
  const strip = tab.closest('[data-terminal-tab-row]')?.getBoundingClientRect().height;
  return { width, height, strip };
}

const PRIMARY = DESKTOP_WINDOW_PLATFORM === 'darwin' ? 'Meta' : 'Control';

function pressWithPrimary(keys: string) {
  return userEvent.keyboard(`{${PRIMARY}>}${keys}{/${PRIMARY}}`);
}

test("P's chat stays a tab on Q and on Home, named after its brain on the tab's one line and in its tooltip, while main is told which chats the window holds and which tab is active", async () => {
  const window = await openTwoBrainsAndHome(EVERY_PLACE);
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  expect(brainNameOf('p')).toBeNull();
  const alone = tabBoxes();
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
  await expect.poll(() => brainNameOf('p')).toBe('P');
  expect(brainNameOf('q')).toBe('Q');
  await expect.element(chatTab('p')).toHaveAccessibleName(/^P notes ?, P ?, Ready/);
  await expect.element(chatTab('q')).toHaveAccessibleName(/^Q plans ?, Q ?, Ready/);
  expect(tabBoxes()).toEqual(alone);
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(textMeasurement(brainOf('q')).ratio).toBeGreaterThanOrEqual(4.5);
  expect(textMeasurement(brainOf('p')).ratio).toBeGreaterThanOrEqual(4.5);
  await expect
    .poll(() => reportedWindowTabs(window))
    .toEqual({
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
    });
  await chatTab('p').hover();
  await expect
    .poll(() => document.querySelector('[role="tooltip"]')?.textContent)
    .toMatch(/^P notesPReady/);

  await window.goTo('home');
  await expect.element(chatTab('home')).toBeVisible();
  await expect
    .poll(() => [brainNameOf('p'), brainNameOf('q'), brainNameOf('home')])
    .toEqual(['P', 'Q', 'Home']);
  const ids = Array.from(document.querySelectorAll('[role="tab"][id]'), (tab) => tab.id);
  expect(ids.length).toBeGreaterThanOrEqual(3);
  expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);

  await userEvent.dblClick(chatTab('p'));
  await userEvent.fill(page.getByTestId('terminal-tab-rename-input'), 'P renamed');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('tab', { name: /^P renamed\b/ })).toHaveFocus();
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

test("a message, rename and close from P's tab while Q is shown reach P's chat and never Q's, and closing it, P's last, lets P go", async () => {
  const window = await openOnQWithPHeld();
  const placesInThePanel = () => document.querySelectorAll('[data-agent-panel-place]').length;
  expect(placesInThePanel()).toBe(2);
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
  await expect.poll(placesInThePanel).toBe(1);
  await expect.poll(() => reportedWindowTabs(window)?.held).toEqual([Q_HOST]);
  expect(brainNameOf('q')).toBeNull();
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

function attachedPathsTo(server: BrainThreadServer) {
  return server
    .received()
    .flatMap((frame) =>
      frame.op === 'prompt'
        ? [{ threadId: frame.threadId, paths: (frame.attachments ?? []).map((part) => part.path) }]
        : [],
    );
}

function mentionMenus(): readonly string[] {
  return Array.from(
    document.querySelectorAll('[data-suggestion-popup="composer-mention"]'),
    (menu) => menu.textContent?.trim() ?? '',
  );
}

test("while Q shows a page, a message from P's tab carries none of it and P's tab offers none of Q's pages to mention, while Q's own tab does both", async () => {
  const window = await openOnQWithPHeld();
  await page.getByRole('link', { name: /^Q roadmap/ }).click();
  await chatTab('q').click();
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
  await expect.poll(() => chatComposer('q').element().textContent).toBe('');
  await userEvent.keyboard('@roadm');
  await expect.poll(mentionMenus).toEqual([expect.stringMatching(/^Q roadmap/)]);
  await userEvent.keyboard('{Escape}');
  await expect.poll(mentionMenus).toEqual([]);

  await chatTab('p').click();
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  expect(chatPanel('p').getByTestId('agent-thread-open-file').query()).toBeNull();
  await chatComposer('p').click();
  await userEvent.keyboard('hello P from Q{Enter}');
  await expect
    .poll(() => promptsTo(window.servers.p))
    .toEqual([{ threadId: 'p-chat', content: 'hello P from Q' }]);
  expect(attachedPathsTo(window.servers.p)).toEqual([{ threadId: 'p-chat', paths: [] }]);
  await expect.poll(() => chatComposer('p').element().textContent).toBe('');
  await userEvent.keyboard('@roadm');
  await expect.poll(() => chatComposer('p').element().textContent).toBe('@roadm');
  expect(mentionMenus()).toEqual([]);
});

test("a permission, a form question and a stop answered in P's tab while Q is shown reach P's chat and never Q's", async () => {
  const window = await openOnQWithPHeld({
    p: chatOf('p', 'awaiting_permission', [
      { kind: 'user_message', content: 'p question', ts: 10 },
      { kind: 'turn_started', ts: 11 },
      asksForPermission('p', 12),
    ]),
  });
  await chatTab('p').click();

  await chatPanel('p').getByRole('button', { name: 'Allow' }).click();
  await expect.poll(() => opsTo(window.servers.p, 'permission_response')).toHaveLength(1);

  window.servers.p.emit('p-chat', {
    kind: 'elicitation_request',
    requestId: 'p-form',
    message: 'Pick a P option',
    fields: [{ key: 'confirm', label: 'Go ahead in P?', required: true, kind: 'boolean' }],
    ts: 13,
  });
  await chatPanel('p').getByRole('button', { name: 'Submit', exact: true }).click();
  await expect.poll(() => opsTo(window.servers.p, 'elicitation_response')).toHaveLength(1);

  await chatPanel('p').getByRole('button', { name: /^Stop/ }).click();
  await expect.poll(() => opsTo(window.servers.p, 'cancel')).toEqual(['cancel']);
  expect(
    window.servers.p
      .received()
      .flatMap((frame) =>
        frame.op === 'permission_response' || frame.op === 'elicitation_response'
          ? [frame.requestId]
          : [],
      ),
  ).toEqual(['p-request', 'p-form']);
  expect(opsTo(window.servers.q, 'permission_response', 'elicitation_response', 'cancel')).toEqual(
    [],
  );
});

test("the new-tab button, Ask AI and a new-chat request on Q reach Q alone, whichever brain's tab is selected", async () => {
  const window = await openOnQWithPHeld();
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  const heldComposer = await chatComposer('p').findElement();

  await page
    .getByRole('button', { name: /^New .*chat$/ })
    .first()
    .click();
  await expect.element(newChatTab()).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => opsTo(window.servers.q, 'create')).toHaveLength(1);

  await chatTab('p').click();
  requestActiveTerminalInput('explain this Q passage', { target: 'agents', submit: true });
  await expect.element(newChatTab()).toHaveLength(2);
  await expect.poll(() => opsTo(window.servers.q, 'create')).toHaveLength(2);

  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();
  const composer = chatComposer('q').element();
  requestActiveTerminalInput('send from Q', { target: 'agents', submit: true });
  await expect
    .poll(() => promptsTo(window.servers.q).filter(({ threadId }) => threadId === 'q-chat'))
    .toEqual([{ threadId: 'q-chat', content: 'send from Q' }]);
  await expect.poll(() => composer.textContent).toBe('');
  requestActiveTerminalInput('stage from Q', { target: 'agents' });
  await expect.poll(() => composer.textContent).toBe('stage from Q');

  requestPreferredSession();
  await expect
    .element(page.getByRole('tab', { name: new RegExp(`^${CHAT_AGENT.name}\\b`), selected: true }))
    .toBeVisible();
  await expect.poll(() => opsTo(window.servers.q, 'create')).toHaveLength(3);

  expect(heldComposer.isConnected).toBe(true);
  expect(heldComposer.textContent).toBe('');
  expect(opsTo(window.servers.p, 'create', 'prompt')).toEqual([]);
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
  const window = await openOnQWithPHeld();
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

  await expect.element(newChatTab()).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => opsTo(window.servers.p, 'create')).toEqual(['create']);
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'false');
  expect(opsTo(window.servers.q, 'create')).toEqual([]);
});

test("closing Q's last tab while P's tab is still open on Q selects P's tab and shows its chat", async () => {
  await openOnQWithPHeld();
  await chatTab('q').click();
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('button', { name: /^Close Q plans/ }).click();

  await expect.element(chatTab('q')).not.toBeInTheDocument();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatPanel('p').getByText('p answer')).toBeVisible();
  await expect.element(chatTab('p')).toHaveFocus();
});

test("closing P's tab while Q's second chat is selected on Q keeps Q's second chat selected", async () => {
  const window = await openOnQWithPHeld({
    q: chatsWith(
      chatOf('q'),
      threadOf('q', { threadId: 'q-second', title: 'Q second', createdAt: 2, lastActivityAt: 2 }),
    ),
  });
  const secondTab = page.getByRole('tab', { name: /^Q second\b/ });
  await secondTab.click();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');

  await page.getByRole('button', { name: /^Close P notes/ }).click();

  await expect.poll(() => opsTo(window.servers.p, 'close')).toEqual(['close']);
  await expect.element(chatTab('p')).not.toBeInTheDocument();
  await expect.element(secondTab).toHaveAttribute('aria-selected', 'true');
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'false');
});

test("P's unsent first message and its typed reply stay in P's tab while Q is shown and after coming back, and sending the message in a new chat from Q starts that chat on P", async () => {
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
  const unsent = page.getByTestId('agent-thread-unsent-first-message');
  const words = () => ({
    unsent: unsent.query()?.textContent?.includes('first for P') ?? false,
    typed: page.getByRole('textbox', { name: /^Message Claude/ }).query()?.textContent,
  });
  await expect.poll(words).toEqual({ unsent: true, typed: '' });
  await page.getByRole('textbox', { name: /^Message Claude/ }).click();
  await userEvent.keyboard('typed for P');

  await window.goTo('q');
  await expect.element(chatTab('q')).toBeVisible();
  await newChatTab().click();
  await expect.poll(words).toEqual({ unsent: true, typed: 'typed for P' });
  await window.goTo('p');
  await expect.poll(words).toEqual({ unsent: true, typed: 'typed for P' });

  window.servers.p.emit('p-new-1', {
    kind: 'status',
    status: 'exited',
    detail: 'agent exited (1)',
    ts: 3,
  });
  await expect.element(unsent.getByRole('button', { name: 'Send in new chat' })).toBeVisible();
  await window.goTo('q');
  await newChatTab().click();
  await unsent.getByRole('button', { name: 'Send in new chat' }).click();
  await expect.poll(() => opsTo(window.servers.p, 'create')).toEqual(['create', 'create']);
  expect(opsTo(window.servers.q, 'create', 'prompt')).toEqual([]);
});

test("following P's agent pauses in P's tab while Q is shown: the agent's edit after a send there opens nothing on Q", async () => {
  const window = await openOnQWithPHeld();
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

test("Cmd+1 and Cmd+2 on Q select the first and second tabs the strip shows, P's chat and then Q's, and each tab announces the shortcut that selected it", async () => {
  await openOnQWithPHeld();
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

test("a keyboard move on Q puts Q's tab before P's as dragging does, and moves P's selected tab, which stays selected, the same way", async () => {
  const window = await openOnQWithPHeld();
  await chatTab('q').click();
  await expect.poll(shownTabOrder).toEqual(['p', 'q']);
  chatTab('q').element().focus();

  await pressWithPrimary('{Shift>}{ArrowLeft}{/Shift}');

  await expect.poll(shownTabOrder).toEqual(['q', 'p']);
  await expect
    .poll(() => reportedWindowTabs(window)?.order)
    .toEqual([`${Q_HOST}\nq-chat`, `${P_HOST}\np-chat`]);
  await chatTab('p').click();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  chatTab('p').element().focus();

  await pressWithPrimary('{Shift>}{ArrowLeft}{/Shift}');

  await expect.poll(shownTabOrder).toEqual(['p', 'q']);
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect
    .poll(() => reportedWindowTabs(window)?.order)
    .toEqual([`${P_HOST}\np-chat`, `${Q_HOST}\nq-chat`]);
});

test("a banner from P's chat names P, and opening it on Q with the Agents panel closed shows the panel on P's tab without leaving Q", async () => {
  const window = await openOnQWithPHeld();
  const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  onTestFinished(() => hasFocus.mockRestore());
  await chatTab('q').click();
  await expect.element(chatTab('q')).toHaveAttribute('aria-selected', 'true');
  await paneButton('Agents').click();
  await expect.element(chatTab('q')).not.toBeInTheDocument();

  window.servers.p.emit('p-chat', { kind: 'turn_started', ts: 20 });
  window.servers.p.emit('p-chat', asksForPermission('p', 21));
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

test("opening P's closed chat while Q is shown leaves it closed when the move to P is declined, and otherwise goes to P and opens it there", async () => {
  const window = await openOnQWithPHeld({
    p: chatsWith(
      chatOf('p'),
      threadOf('p', { threadId: 'p-drafts', title: 'P drafts', createdAt: 2, lastActivityAt: 2 }),
    ),
  });
  const draftsTab = page.getByRole('tab', { name: /^P drafts\b/ });
  await page.getByRole('button', { name: /^Close P drafts/ }).click();
  await expect.element(draftsTab).not.toBeInTheDocument();
  await expect.element(chatTab('p')).toBeVisible();
  const upload = uploadThatHoldsTheWindow();

  window.openHeldChat({ host: P_HOST, threadId: 'p-drafts' });
  await page.getByRole('dialog').getByRole('button', { name: 'Keep uploading' }).click();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(globalThis.location.pathname).toBe(window.paths.q);

  upload.finish();
  await window.goTo('p');
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  expect(draftsTab.query()).toBeNull();
  await expect
    .poll(() => reportedWindowTabs(window))
    .toMatchObject({
      held: [P_HOST, Q_HOST],
      guest: null,
      places: [
        [P_HOST, 'P'],
        [Q_HOST, 'Q'],
      ],
    });

  await window.goTo('q');
  window.openHeldChat({ host: P_HOST, threadId: 'p-drafts' });
  await expect.element(draftsTab).toHaveAttribute('aria-selected', 'true');
  expect(globalThis.location.pathname).toBe(window.paths.p);
});

function approvalPrompts(): readonly ('inline' | 'dialog')[] {
  return [...document.querySelectorAll('[data-testid="agent-thread-binary-consent"]')].map(
    (prompt) => (prompt.closest('[role="alertdialog"]') === null ? 'inline' : 'dialog'),
  );
}

function refusePrompt(server: BrainThreadServer, message: string): void {
  server.push({
    op: 'error',
    code: 'internal',
    message,
    reqId: `prompt-${message}`,
    threadId: 'p-chat',
  });
}

test("on Q, an approval P's agent asks for waits inline and a refusal of P's chat says nothing while Q's own tab is shown, and each shows itself once P's tab is the one shown", async () => {
  const window = await openOnQWithPHeld();
  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();

  refusePrompt(window.servers.p, 'refused while hidden');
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
      window.pClient
        .getThread('p-chat')
        ?.events.some((event) => event.kind === 'binary_consent_request'),
    )
    .toBe(true);
  await expect.poll(approvalPrompts).toEqual(['inline']);

  await chatTab('p').click();
  await expect
    .element(page.getByRole('alertdialog', { name: 'Run Cursor 1.0.0 without verification?' }))
    .toBeVisible();
  expect(approvalPrompts()).toEqual(['dialog']);
  expect(opsTo(window.servers.p, 'binary_consent_response')).toEqual([]);

  refusePrompt(window.servers.p, 'refused while shown');
  await expect.element(page.getByText('Message not sent: refused while shown')).toBeVisible();
  expect(page.getByText('Message not sent: refused while hidden').elements()).toEqual([]);
});

test("on Q, a reply is read in the chat on screen and stays unread in one that is not, whether Chat history covers it or the other brain's tab is shown until the window goes back to P", async () => {
  const { servers, pClient, goTo } = await openOnQWithPHeld();
  const qClient = getAgentThreadClient();
  await expect.element(chatComposer('p')).toBeVisible();
  const unread = () => ({
    p: pClient.getThreadUnread('p-chat'),
    q: qClient.getThreadUnread('q-chat'),
  });
  let repliedAt = Date.now();
  const reply = async (place: 'p' | 'q') => {
    repliedAt += 1;
    const lastActivityAt = repliedAt;
    servers[place].push({ op: 'info', info: threadOf(place, { lastActivityAt }) });
    const client = place === 'p' ? pClient : qClient;
    await expect
      .poll(() => client.getThread(`${place}-chat`)?.info.lastActivityAt)
      .toBe(lastActivityAt);
  };

  await expect.poll(() => qClient.getThread('q-chat')?.lastSeq).toBe(1);
  expect(unread()).toEqual({ p: false, q: false });
  await reply('p');
  await reply('q');
  await expect.poll(unread).toEqual({ p: false, q: true });

  const composer = chatComposer('p').element();
  if (!(composer instanceof HTMLElement)) throw new Error("P's composer is not an element");
  await chatComposer('p').click();
  await page.getByRole('button', { name: 'Chat history' }).click();
  const history = page.getByTestId('agent-thread-history-surface');
  await expect.element(history).toHaveClass(/absolute/);
  composer.focus();
  expect(composer.isConnected).toBe(true);
  expect(composer.closest('[inert]')).not.toBeNull();
  expect(document.activeElement).not.toBe(composer);
  await reply('p');
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  expect(unread()).toEqual({ p: true, q: true });
  await userEvent.click(page.getByRole('searchbox', { name: 'Search chat history' }));
  await userEvent.keyboard('{Escape}');
  await expect.element(history).not.toBeInTheDocument();
  await expect.element(chatComposer('p')).toBeVisible();
  expect(chatComposer('p').element()).toBe(composer);
  await expect.poll(unread).toEqual({ p: false, q: true });

  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();
  await reply('p');
  await expect.poll(unread).toEqual({ p: true, q: false });
  await goTo('p');
  await chatTab('p').click();
  await expect.element(chatComposer('p')).toBeVisible();
  await expect.poll(unread).toEqual({ p: false, q: false });
});

test("after the agent host restarts while Q's own tab is shown and lists P's chat as ended, P's tab comes back on Q and reaches P's chat", async () => {
  const window = await openOnQWithPHeld();
  await chatTab('q').click();
  await expect.element(chatComposer('q')).toBeVisible();
  const tokens = () =>
    window.servers.p.openSocketUrls().map((url) => new URL(url).searchParams.get('token'));
  expect(tokens()).toEqual(['fixture-0']);

  window.servers.p.endThreads();
  await window.restartAgentHost('p');
  await expect.poll(tokens).toEqual(['fixture-1']);
  await expect.poll(() => subscribedThreads(window.servers.p)).toEqual(['p-chat', 'p-chat']);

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
  const window = await openOnQWithPHeld({
    p: {
      ...EVERY_PLACE.p,
      threads: [threadOf('p', { promptCapabilities: { image: true } })],
    },
  });
  await chatTab('p').click();
  await expect.element(chatComposer('p')).toBeVisible();

  dropFileOnChat('p', 'p-shot.png');
  await expect
    .element(chatPanel('p').getByRole('button', { name: 'Remove p-shot.png' }))
    .toBeVisible();
  expect(window.attachmentDrafts()).toMatchObject([{ place: 'p', files: ['p-shot.png'] }]);

  await window.goTo('p');
  await page.getByRole('button', { name: /^Close P notes/ }).click();
  await expect.element(chatTab('p')).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Chat history' }).click();
  await page.getByTestId('agent-thread-history-open-p-chat').hover();
  await page.getByTestId('agent-thread-history-delete-p-chat').click();
  await page
    .getByRole('alertdialog', { name: 'Delete chat?' })
    .getByRole('button', { name: 'Delete' })
    .click();
  await expect.poll(() => window.attachmentDrafts()).toEqual([]);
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
